import type { Redis } from 'ioredis';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GET as getStream } from '@/app/api/stream/route';
import { MAX_STREAMS_PER_IP, PRESENCE_WINDOW_S, SNAPSHOT_CACHE_MS, SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import { K } from '@/server/keys';
import { addVote } from '@/server/pool';
import { redis } from '@/server/redis';
import { bus, closeStreams, forgetSnapshot, publish, RESYNC, snapshot } from '@/server/state';
import { getMeta } from '@/server/youtube';
import { iphOf, seedVideo, state, tick, vid } from './helpers';

// The live picture is rebuilt all the time (every pool change, every snapshot, the viewer count every other
// second): these pin down what it shows while it is read in as few Redis round trips as possible.

afterAll(async () => {
  // The SSE route subscribed this process to the event bus; setup.ts only closes the command connection.
  const g = globalThis as unknown as { __redisSub?: Redis };
  await g.__redisSub?.quit();
  delete g.__redisSub;
});

describe('pool display', () => {
  it('shows the top ten in vote order, from cached and uncached metadata, leaving out what it must not show', async () => {
    const ids = Array.from({ length: 14 }, (_, i) => vid(i + 1));
    // vid(2) banned, vid(5) mass-reported, vid(3) known nowhere.
    for (let n = 1; n <= 14; n++) if (n !== 3) await seedVideo({ id: vid(n), banned: n === 2, flagged: n === 5 });
    // Some already in the Redis cache, the others only in Postgres.
    for (const id of [vid(1), vid(6), vid(12)]) await getMeta(id, { allowFetch: false });
    for (const id of ids) {
      await addVote('en', id);
      await tick();
    }

    const { body } = await state('en');
    // Three of the first ten are hidden, so the display reads on into the next candidates for its ten.
    expect(body.pool.map((p) => p.id)).toEqual([1, 4, 6, 7, 8, 9, 10, 11, 12, 13].map(vid));
    expect(body.pool[0]).toMatchObject({ id: vid(1), title: `Video ${vid(1)}`, votes: 1, matchesTheme: true });
    // What came from Postgres is cached for the next pool event.
    expect(await redis().exists(K.ytCache(vid(4)))).toBe(1);
  });
});

describe('video metadata cache', () => {
  it('serves a cache hit without writing it back', async () => {
    const id = await seedVideo({ id: vid(1), title: 'From Postgres' });
    const cached = await getMeta(id, { allowFetch: false });
    await redis().set(K.ytCache(id), JSON.stringify({ ...cached, title: 'From Redis' }), 'EX', 100);

    expect((await getMeta(id, { allowFetch: false }))?.title).toBe('From Redis');
    expect(await redis().ttl(K.ytCache(id))).toBeLessThanOrEqual(100);
  });
});

describe('viewer count', () => {
  it('counts the viewers seen within the presence window and forgets the others', async () => {
    const now = Date.now();
    const old = now - (PRESENCE_WINDOW_S + 5) * 1000;
    for (const [member, seen] of [['a', now], ['b', now], ['c', now], ['gone-1', old], ['gone-2', old]] as const) {
      await redis().zadd(K.presence('en'), seen, member);
    }

    expect((await state('en')).body.viewers).toBe(3);
    expect((await redis().zrangebyscore(K.presence('en'), '-inf', '+inf')).sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('Redis connection', () => {
  it('sends the commands issued together in one pipeline', async () => {
    const r = redis();
    const pending = [r.get('a'), r.get('b'), r.get('c')];
    expect(r.autoPipelineQueueSize).toBe(3);
    expect(await Promise.all(pending)).toEqual([null, null, null]);
  });
});

describe('room snapshot', () => {
  const g = globalThis as unknown as { __busListening?: boolean };
  afterEach(() => vi.restoreAllMocks());
  /** Builds of the room's snapshot so far: each one reads what's playing once. */
  function countBuilds() {
    const get = vi.spyOn(redis(), 'get');
    return { builds: (room: RoomId = 'en') => get.mock.calls.filter(([key]) => key === K.nowPlaying(room)).length };
  }
  async function listening() {
    bus();
    await vi.waitFor(() => expect(g.__busListening).toBe(true));
  }
  /** Resolves once this process's bus has delivered an event for the room (and so dropped its picture). */
  const hear = (room: 'en' | 'fr') => new Promise((r) => bus().once(room, r));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const withoutClock = (snap: Awaited<ReturnType<typeof snapshot>>) => ({ ...snap, serverNow: 0 });

  it('builds once for fifty concurrent callers, each stamped with its own clock', async () => {
    await addVote('en', vid(1));
    const spy = countBuilds();
    const snaps = await Promise.all(Array.from({ length: 50 }, () => snapshot('en')));
    expect(spy.builds()).toBe(1);
    expect(new Set(snaps.map((s) => JSON.stringify(withoutClock(s)))).size).toBe(1);
    // Another room is another picture.
    await snapshot('fr');
    expect(spy.builds()).toBe(1);
    expect(spy.builds('fr')).toBe(1);
  });

  it('serves a recent picture from memory while the bus is heard, with a fresh serverNow', async () => {
    await listening();
    const spy = countBuilds();
    const first = await snapshot('en');
    await sleep(5);
    const second = await snapshot('en');
    expect(spy.builds()).toBe(1);
    expect(second.serverNow).toBeGreaterThan(first.serverNow);
    expect(withoutClock(second)).toEqual(withoutClock(first));

    await sleep(SNAPSHOT_CACHE_MS + 50);
    await snapshot('en');
    expect(spy.builds()).toBe(2);
  });

  it('keeps nothing when the bus is not heard: concurrent callers share a build, the next one rebuilds', async () => {
    await listening();
    g.__busListening = false;
    try {
      const spy = countBuilds();
      await Promise.all([snapshot('en'), snapshot('en')]);
      await snapshot('en');
      expect(spy.builds()).toBe(2);
    } finally {
      g.__busListening = true;
    }
  });

  it('drops the picture on any event for the room, published here or by another process', async () => {
    await listening();
    const spy = countBuilds();
    expect((await snapshot('en')).viewers).toBe(0);

    // Another process: only the bus tells this one.
    await redis().zadd(K.presence('en'), Date.now(), 'stream-1');
    let heard = hear('en');
    await redis().publish(K.events, `en|${JSON.stringify({ type: 'viewers', data: 1 })}`);
    await heard;
    expect((await snapshot('en')).viewers).toBe(1);
    expect(spy.builds()).toBe(2);

    // This process: dropped at once, even a build still in flight, which then answers only those already waiting.
    // (The bus echoes the event back a moment later and drops whatever is kept then too: wait for it.)
    await redis().zadd(K.presence('en'), Date.now(), 'stream-2');
    forgetSnapshot('en');
    const before = snapshot('en');
    heard = hear('en');
    await publish('en', { type: 'viewers', data: 2 });
    const after = snapshot('en');
    await heard;
    expect((await after).viewers).toBe(2);
    await before;
    expect(spy.builds()).toBe(4);

    // An event for another room leaves this one alone.
    await snapshot('en');
    const builds = spy.builds();
    heard = hear('fr');
    await publish('fr', { type: 'viewers', data: 0 });
    await heard;
    await snapshot('en');
    expect(spy.builds()).toBe(builds);
  });
});

describe('GET /api/stream', () => {
  const open = (signal: AbortSignal) =>
    getStream(new Request('http://gtr.test/api/stream?room=en', { headers: { 'x-forwarded-for': '203.0.113.1' }, signal }));

  it('opens with a snapshot, caps the screens one IP holds open, and counts them down as they close', async () => {
    const key = K.streams(iphOf(1));
    const screens: AbortController[] = [];
    for (let i = 0; i < MAX_STREAMS_PER_IP; i++) {
      const ctl = new AbortController();
      screens.push(ctl);
      const res = await open(ctl.signal);
      expect(res.status).toBe(200);
      const { value } = await res.body!.getReader().read();
      expect(new TextDecoder().decode(value)).toContain('"type":"snapshot"');
    }
    // The counter dies on its own if this process does: it always carries an expiry.
    expect(await redis().ttl(key)).toBeGreaterThan(0);

    const refused = await open(new AbortController().signal);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: 'rate_limited' });
    expect(await redis().get(key)).toBe(String(MAX_STREAMS_PER_IP));

    for (const ctl of screens) ctl.abort();
    await vi.waitFor(async () => expect(await redis().get(key)).toBe('0'));
  });

  it('tells each browser its own reconnection delay', async () => {
    const retries = new Set<number>();
    for (let i = 0; i < 8; i++) {
      const ctl = new AbortController();
      const res = await open(ctl.signal);
      const { value } = await res.body!.getReader().read();
      const retry = Number(/^retry: (\d+)$/m.exec(new TextDecoder().decode(value))?.[1]);
      expect(retry).toBeGreaterThanOrEqual(SSE_RETRY_MIN_MS);
      expect(retry).toBeLessThanOrEqual(SSE_RETRY_MAX_MS);
      retries.add(retry);
      ctl.abort();
    }
    // 8 draws out of 4001 values all equal: not by chance.
    expect(retries.size).toBeGreaterThan(1);
  });

  /** Reads the stream until it has sent `count` snapshots; returns the last one. */
  async function nthSnapshot(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
    const snaps: { type: string; data: { pool: { id: string }[] } }[] = [];
    let text = '';
    while (snaps.length < count) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended after ${snaps.length} snapshot(s)`);
      text += new TextDecoder().decode(value);
      const frames = text.split('\n\n');
      text = frames.pop()!;
      for (const frame of frames) {
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (data && JSON.parse(data).type === 'snapshot') snaps.push(JSON.parse(data));
      }
    }
    return snaps[count - 1];
  }
  const listeners = () => [bus().listenerCount('en'), bus().listenerCount(RESYNC)];

  it('sends the room afresh when the bus says it lost events, and leaves no listener behind once closed', async () => {
    const before = listeners();
    const ctl = new AbortController();
    const reader = (await open(ctl.signal)).body!.getReader();
    await nthSnapshot(reader, 1);
    expect(listeners()).toEqual(before.map((n) => n + 1));

    bus().emit(RESYNC);
    expect(await nthSnapshot(reader, 1)).toMatchObject({ type: 'snapshot' });

    ctl.abort();
    await vi.waitFor(() => expect(listeners()).toEqual(before));
  });

  it('resyncs open streams once the Redis subscriber is back from a dropped connection', async () => {
    const g = globalThis as unknown as { __redisSub?: Redis; __busListening?: boolean };
    const ctl = new AbortController();
    const reader = (await open(ctl.signal)).body!.getReader();
    expect((await nthSnapshot(reader, 1)).data.pool).toEqual([]);
    await vi.waitFor(() => expect(g.__busListening).toBe(true));

    // Changed while the stream is open, with no event for it: only a new picture of the room shows it.
    await seedVideo({ id: vid(1) });
    await addVote('en', vid(1));
    g.__redisSub!.disconnect(true);

    const fresh = await nthSnapshot(reader, 1);
    expect(fresh.data.pool.map((p) => p.id)).toEqual([vid(1)]);
    expect(g.__busListening).toBe(true);
    ctl.abort();
  });

  it('closes every open stream on shutdown, giving back presence and per-IP slots, and refuses new ones', async () => {
    const g = globalThis as unknown as { __streamsClosed?: boolean };
    const readers = [];
    for (const viewer of [1, 2]) {
      const res = await getStream(
        new Request('http://gtr.test/api/stream?room=en', {
          headers: { 'x-forwarded-for': `203.0.113.${viewer}` },
          signal: new AbortController().signal,
        }),
      );
      const reader = res.body!.getReader();
      await reader.read();
      readers.push(reader);
    }
    expect(await redis().zcard(K.presence('en'))).toBe(2);
    expect(await redis().mget(K.streams(iphOf(1)), K.streams(iphOf(2)))).toEqual(['1', '1']);

    try {
      // Redis is still up when it resolves: the streams cleaned up behind themselves.
      expect(await closeStreams()).toBe(2);
      expect(await redis().zcard(K.presence('en'))).toBe(0);
      expect(await redis().mget(K.streams(iphOf(1)), K.streams(iphOf(2)))).toEqual(['0', '0']);
      // The browsers see their stream end, and reconnect after their own retry.
      for (const reader of readers) expect((await reader.read()).done).toBe(true);

      const late = await open(new AbortController().signal);
      expect(late.status).toBe(503);
      expect(await late.json()).toMatchObject({ error: 'busy' });
      // Nothing left to close a second time.
      expect(await closeStreams()).toBe(0);
    } finally {
      g.__streamsClosed = false;
    }
  });
});
