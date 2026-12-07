import type { Redis } from 'ioredis';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { GET as getStream } from '@/app/api/stream/route';
import { MAX_STREAMS_PER_IP, PRESENCE_WINDOW_S } from '@/config/app';
import { K } from '@/server/keys';
import { addVote } from '@/server/pool';
import { redis } from '@/server/redis';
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
});
