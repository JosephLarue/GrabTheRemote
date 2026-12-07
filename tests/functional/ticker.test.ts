import type { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { CANDIDATE_TTL_MIN, PRIVATE_IDLE_TTL_S } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import { defaultInput } from '@/lib/private-room';
import type { LiveEvent } from '@/lib/types';
import { holderTag } from '@/server/couch';
import { ACCT_MAX_ELAPSED_MS, ADVANCE_RETRY_MS, advance, runTickForTests, withLock } from '@/server/engine';
import { K } from '@/server/keys';
import { poolIds } from '@/server/pool';
import { redis } from '@/server/redis';
import { bus, getNowPlaying } from '@/server/state';
import { getMeta } from '@/server/youtube';
import { addViewers, control, createRoom, iphOf, playNext, playsOf, seedVideo, vid, vote, watching } from './helpers';

// The ticker itself, driven one tick at a time with an injected clock: `runTickForTests(now, { n })` runs every
// room's tick as the n-th one (which periodic branches it takes) at time `now`.

const EN = 'en';
const COUCH = 'parents-couch';
const STREAMER = 1;

/** Events `room`'s live stream sends while `fn` runs. */
async function liveEvents(room: RoomId, fn: () => Promise<unknown>) {
  const events: LiveEvent[] = [];
  const on = (msg: string) => events.push(JSON.parse(msg));
  bus().on(room, on);
  await new Promise((r) => setTimeout(r, 100)); // let the subscription settle
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    bus().off(room, on);
  }
  return events;
}

/** A private room made by STREAMER. */
async function privateRoom() {
  const { body } = await createRoom({ ...defaultInput('en'), name: 'Ticker test' }, { viewer: STREAMER });
  return body.id as RoomId;
}

/** `vid(1)` on screen in `room`, voted by viewer 1. */
async function playing(room: RoomId) {
  await seedVideo({ id: vid(1) });
  await vote(room, vid(1), { viewer: STREAMER });
  const np = await playNext(room);
  expect(np?.video.id).toBe(vid(1));
  return np!;
}

const playOf = async (videoId: string) => (await playsOf(videoId))[0];

afterAll(async () => {
  // Listening to the bus subscribed this process; setup.ts only closes the command connection.
  const g = globalThis as unknown as { __redisSub?: Redis };
  await g.__redisSub?.quit();
  delete g.__redisSub;
});

describe('the ticker', () => {
  it('closes a video that reached its end as finished and starts the next one', async () => {
    const first = await playing(EN);
    await seedVideo({ id: vid(2) });
    await vote(EN, vid(2), { viewer: 2 });

    // One millisecond early: nothing moves.
    await runTickForTests(first.endsAt - 1, { n: 1 });
    expect((await getNowPlaying(EN))?.playId).toBe(first.playId);
    expect((await playOf(vid(1))).endedAt).toBeNull();

    await runTickForTests(first.endsAt, { n: 1 });
    const next = await getNowPlaying(EN);
    expect(next?.video.id).toBe(vid(2));
    expect(next?.state).toBe('playing');
    expect(await playOf(vid(1))).toMatchObject({ endReason: 'finished' });
    expect((await playOf(vid(1))).endedAt).not.toBeNull();
    expect(await playOf(vid(2))).toMatchObject({ source: 'pool', endedAt: null });
    expect(await poolIds(EN)).toEqual([]);
  });

  it('credits viewer-seconds for the time elapsed, capped per tick', async () => {
    const np = await playing(EN);
    await addViewers(EN, 3);

    // The play's clock starts at startedAt: 10 s later, 3 viewers earned 30 viewer-seconds.
    await runTickForTests(np.startedAt + 10_000, { n: 6 });
    expect(await playOf(vid(1))).toMatchObject({ viewerSeconds: 30, peakViewers: 3 });

    // Only every 6th tick counts.
    await runTickForTests(np.startedAt + 20_000, { n: 8 });
    expect((await playOf(vid(1))).viewerSeconds).toBe(30);

    // A long gap since the last credit (an instance asleep, a missing timestamp) counts as the cap, not hours.
    const later = np.startedAt + 10_000 + 5 * ACCT_MAX_ELAPSED_MS;
    expect(later).toBeLessThan(np.endsAt);
    await runTickForTests(later, { n: 12 });
    expect((await playOf(vid(1))).viewerSeconds).toBe(30 + (3 * ACCT_MAX_ELAPSED_MS) / 1000);
  });

  it('lets nothing end and credits nobody while a private room is paused', async () => {
    const id = await privateRoom();
    const np = await playing(id);
    await addViewers(id, 3);
    expect((await control(id, 'pause', { viewer: STREAMER })).status).toBe(200);

    // Well past its end, on the ticks that would credit viewer-seconds and settle votes.
    for (const n of [6, 12]) await runTickForTests(np.endsAt + n * 10_000, { n });

    const now = await getNowPlaying(id);
    expect(now).toMatchObject({ playId: np.playId, state: 'playing', endsAt: np.endsAt });
    expect(now?.pausedAt).toBeGreaterThan(0);
    expect(await playOf(vid(1))).toMatchObject({ endedAt: null, endReason: null, viewerSeconds: 0, peakViewers: 0 });
  });

  it('leaves a room alone for a while after an advance found nothing to play', async () => {
    const t = Date.now();
    await runTickForTests(t, { n: 1 }); // empty pool, no fallback known: nothing to put on
    expect(await getNowPlaying(EN)).toBeNull();

    await seedVideo({ id: vid(1) });
    await vote(EN, vid(1));
    await runTickForTests(t + ADVANCE_RETRY_MS - 1, { n: 1 });
    expect(await getNowPlaying(EN)).toBeNull();
    expect(await poolIds(EN)).toEqual([vid(1)]);

    await runTickForTests(t + ADVANCE_RETRY_MS, { n: 1 });
    expect((await getNowPlaying(EN))?.video.id).toBe(vid(1));
  });

  it('sweeps a candidate nobody voted for in CANDIDATE_TTL_MIN', async () => {
    // A long video on screen, so the ticker doesn't pop the candidate an hour later.
    await seedVideo({ id: vid(1), durationS: 3 * 3600 });
    const long = (await getMeta(vid(1), { allowFetch: false }))!;
    await withLock(EN, () => advance(EN, null, long));
    await seedVideo({ id: vid(2) });
    await vote(EN, vid(2), { viewer: 2 });
    const votedAt = Number(await redis().zscore(K.poolLast(EN), vid(2)));
    const ttl = CANDIDATE_TTL_MIN * 60_000;

    await runTickForTests(votedAt + ttl - 1000, { n: 30 });
    expect(await poolIds(EN)).toEqual([vid(2)]);
    // Stale now, but the sweep only runs every 30 ticks.
    await runTickForTests(votedAt + ttl + 1000, { n: 31 });
    expect(await poolIds(EN)).toEqual([vid(2)]);

    const events = await liveEvents(EN, () => runTickForTests(votedAt + ttl + 1000, { n: 60 }));
    expect(await poolIds(EN)).toEqual([]);
    expect(await redis().hexists(K.poolFirst(EN), vid(2))).toBe(0);
    expect(events).toContainEqual({ type: 'pool', data: [] });
    expect((await getNowPlaying(EN))?.video.id).toBe(vid(1));
  });

  it('closes a private room whose key expired, and keeps a watched one alive', async () => {
    const gone = await privateRoom();
    const alive = await privateRoom();
    await redis().del(K.privateRoom(gone)); // a day with nobody watching
    await addViewers(alive, 1);
    await redis().expire(K.privateRoom(alive), 100);

    // The check runs once a minute.
    await runTickForTests(Date.now(), { n: 59 });
    expect(await redis().sismember(K.privateRooms, gone)).toBe(1);

    const events = await liveEvents(gone, () => runTickForTests(Date.now(), { n: 60 }));
    expect(events).toContainEqual({ type: 'closed', data: null });
    expect(await redis().sismember(K.privateRooms, gone)).toBe(0);
    expect(await redis().sismember(K.privateRooms, alive)).toBe(1);
    expect(await redis().ttl(K.privateRoom(alive))).toBeGreaterThan(PRIVATE_IDLE_TTL_S - 10);
  });

  it("hands the parents' couch remote to a viewer on the couch", async () => {
    await runTickForTests(Date.now(), { n: 1 });
    expect(await redis().exists(K.couchHolder(COUCH))).toBe(0); // nobody on the couch yet

    await watching(COUCH, 1);
    const events = await liveEvents(COUCH, () => runTickForTests(Date.now(), { n: 2 }));
    expect(await redis().get(K.couchHolder(COUCH))).toBe(iphOf(1));
    expect(events).toContainEqual({ type: 'remote', data: { holder: holderTag(COUCH, iphOf(1)) } });
  });
});
