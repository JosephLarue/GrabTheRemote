import type { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { FALLBACK_VIDEOS, PRESENCE_WINDOW_S } from '@/config/app';
import type { LiveEvent } from '@/lib/types';
import { holderTag } from '@/server/couch';
import { keepCouchRemote, withLock } from '@/server/engine';
import { K } from '@/server/keys';
import { addVote } from '@/server/pool';
import { redis } from '@/server/redis';
import { bus } from '@/server/state';
import { couchPlay, iphOf, me, playNext, playsOf, seedVideo, skip, state, veto, vid, vote, watching } from './helpers';

// The parents' couch: no queue, one remote. The server hands it to someone watching and passes it on when they leave.

const COUCH = 'parents-couch';

/** What the ticker does every second in the couch room. */
const tickRemote = () => withLock(COUCH, () => keepCouchRemote(COUCH));

/** The viewer's last presence ping is older than the window: they left the couch. */
const left = (viewer: number) => redis().zadd(K.online(COUCH), Date.now() - (PRESENCE_WINDOW_S + 5) * 1000, iphOf(viewer));

/** Events the room's live stream sends while `fn` runs. */
async function liveEvents(fn: () => Promise<unknown>) {
  const events: LiveEvent[] = [];
  const on = (msg: string) => events.push(JSON.parse(msg));
  bus().on(COUCH, on);
  await new Promise((r) => setTimeout(r, 100)); // let the subscription settle
  try {
    await fn();
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    bus().off(COUCH, on);
  }
  return events;
}

/** `remote` events the room's live stream sends while `fn` runs. */
const remoteEvents = async (fn: () => Promise<unknown>) => (await liveEvents(fn)).filter((e) => e.type === 'remote');

/** Something on screen (a fallback), and viewer 1 holding the remote. */
async function couchWithHolder() {
  for (const id of FALLBACK_VIDEOS) await seedVideo({ id });
  const before = await playNext(COUCH);
  await watching(COUCH, 1);
  await tickRemote();
  expect(await redis().get(K.couchHolder(COUCH))).toBe(iphOf(1));
  return before!;
}

afterAll(async () => {
  // Listening to the bus subscribed this process; setup.ts only closes the command connection.
  const g = globalThis as unknown as { __redisSub?: Redis };
  await g.__redisSub?.quit();
  delete g.__redisSub;
});

describe("the parents' couch remote", () => {
  it('goes to the first viewer on the couch, and stays with them while they watch', async () => {
    expect(await tickRemote()).toBeNull(); // nobody on the couch, nothing to tell
    expect((await state(COUCH)).body.remote).toEqual({ holder: null });

    await watching(COUCH, 1);
    const events = await remoteEvents(tickRemote);
    expect(await redis().get(K.couchHolder(COUCH))).toBe(iphOf(1));
    const tag = holderTag(COUCH, iphOf(1));
    expect(events).toEqual([{ type: 'remote', data: { holder: tag } }]);
    expect((await state(COUCH)).body.remote).toEqual({ holder: tag });
    // The live picture never carries the IP hash itself.
    expect(tag).not.toContain(iphOf(1));

    // The holder's page finds its own tag in the live picture; anyone else's doesn't.
    expect((await me(COUCH, 1)).body.couchTag).toBe(tag);
    expect((await me(COUCH, 2)).body.couchTag).not.toBe(tag);

    // Someone else sits down: the remote stays put, and nobody hears about it.
    await watching(COUCH, 2);
    expect(await remoteEvents(tickRemote)).toEqual([]);
    expect(await redis().get(K.couchHolder(COUCH))).toBe(iphOf(1));
  });

  it('goes to another viewer still on the couch when the holder leaves, and the room hears about it', async () => {
    await watching(COUCH, 1);
    await tickRemote();
    await watching(COUCH, 2);
    await left(1);

    const events = await remoteEvents(tickRemote);
    expect(await redis().get(K.couchHolder(COUCH))).toBe(iphOf(2));
    expect(events).toEqual([{ type: 'remote', data: { holder: holderTag(COUCH, iphOf(2)) } }]);
    expect((await state(COUCH)).body.remote).toEqual({ holder: holderTag(COUCH, iphOf(2)) });
    expect((await me(COUCH, 1)).body.couchTag).not.toBe(holderTag(COUCH, iphOf(2)));
    expect((await me(COUCH, 2)).body.couchTag).toBe(holderTag(COUCH, iphOf(2)));
    // Whoever left is off the couch for good: they can't be drawn again.
    expect(await redis().zscore(K.online(COUCH), iphOf(1))).toBeNull();

    // The last one leaves: nobody holds it, and the room is told so once.
    await left(2);
    expect(await remoteEvents(tickRemote)).toEqual([{ type: 'remote', data: { holder: null } }]);
    expect(await redis().exists(K.couchHolder(COUCH))).toBe(0);
    expect(await remoteEvents(tickRemote)).toEqual([]);
    expect((await state(COUCH)).body.remote).toEqual({ holder: null });
    expect((await me(COUCH, 2)).body.couchTag).not.toBeNull(); // still theirs to compare, but nobody is named
  });

  it("tells each viewer their own tag, so the page knows at once when the live picture names them", async () => {
    await watching(COUCH, 1);
    await tickRemote();
    const holder = (await state(COUCH)).body.remote?.holder;
    const [one, two] = [(await me(COUCH, 1)).body, (await me(COUCH, 2)).body];
    expect(one.couchTag).toBe(holder);
    // Someone else's tag is never the holder's: they only ever learn their own.
    expect(two.couchTag).toBe(holderTag(COUCH, iphOf(2)));
    expect(two.couchTag).not.toBe(holder);
    expect(two.couchTag).not.toContain(iphOf(2));

    // The remote changes hands: the live picture names viewer 2, whose tag hasn't changed.
    await watching(COUCH, 2);
    await left(1);
    await tickRemote();
    expect((await state(COUCH)).body.remote?.holder).toBe(two.couchTag);
    expect((await me(COUCH, 2)).body.couchTag).toBe(two.couchTag);
  });

  it('is drawn among the viewers present only', async () => {
    for (const v of [1, 2, 3, 4]) await watching(COUCH, v);
    await left(1);
    await left(3);
    await tickRemote();
    expect([iphOf(2), iphOf(4)]).toContain(await redis().get(K.couchHolder(COUCH)));
  });

  it('belongs to the couch room only', async () => {
    expect((await state('en')).body.remote).toBeNull();
    expect((await me('en', 1)).body.couchTag).toBeNull();
    expect((await me('jungle', 1)).body.couchTag).toBeNull();
    expect((await me('twitch', 1)).body.couchTag).toBeNull();
    // The flag the page no longer reads is gone: the tag is all it needs.
    expect((await me(COUCH, 1)).body).not.toHaveProperty('couchRemote');
  });
});

describe("the parents' couch has no queue", () => {
  it('refuses votes, skips and vetoes', async () => {
    await seedVideo({ id: vid(1) });
    expect(await vote(COUCH, vid(1))).toMatchObject({ status: 400, body: { error: 'couch_room' } });
    expect(await skip(COUCH)).toMatchObject({ status: 400, body: { error: 'couch_room' } });
    expect(await veto(COUCH)).toMatchObject({ status: 400, body: { error: 'couch_room' } });
    expect(await redis().zcard(K.pool(COUCH))).toBe(0);
    expect(await redis().exists(K.voteCd(COUCH, iphOf(1)))).toBe(0);
  });

  it('plays fallback videos, never a candidate from the pool', async () => {
    for (const id of FALLBACK_VIDEOS) await seedVideo({ id });
    // Whatever made it into the pool (it can't through the routes) is ignored.
    await seedVideo({ id: vid(1) });
    await addVote(COUCH, vid(1));

    const first = await playNext(COUCH);
    expect(FALLBACK_VIDEOS).toContain(first?.video.id);
    const second = await playNext(COUCH);
    expect(FALLBACK_VIDEOS).toContain(second?.video.id);
    expect(second?.video.id).not.toBe(first?.video.id);

    expect(await playsOf(vid(1))).toEqual([]);
    expect(await playsOf(first!.video.id)).toEqual([expect.objectContaining({ source: 'fallback', room: COUCH })]);
    expect(await redis().zscore(K.pool(COUCH), vid(1))).not.toBeNull();
  });

  it("serves the room in English, in the look it borrows", async () => {
    const { status, body } = await state(COUCH);
    expect(status).toBe(200);
    expect(body.room).toMatchObject({ name: "Parents' Couch", private: false, locale: 'en', decor: 'alliance' });
  });
});

describe("the parents' couch remote plays what its holder picks", () => {
  it('puts the video on screen at once, cutting what was playing', async () => {
    const before = await couchWithHolder();
    await seedVideo({ id: vid(1) });

    let res: Awaited<ReturnType<typeof couchPlay>> | undefined;
    const events = await liveEvents(async () => (res = await couchPlay(COUCH, vid(1))));
    expect(res).toEqual({ status: 200, body: { ok: true, videoId: vid(1) } });

    const { nowPlaying } = (await state(COUCH)).body;
    expect(nowPlaying).toMatchObject({ state: 'playing', video: { id: vid(1) } });
    expect(nowPlaying?.playId).not.toBe(before.playId);
    // The room hears about the new picture first, then the rest of it.
    expect(events[0]).toEqual({ type: 'nowplaying', data: nowPlaying });

    expect(await playsOf(before.video.id)).toEqual([
      expect.objectContaining({ id: before.playId, endReason: 'skipped', endedAt: expect.any(Date) }),
    ]);
    expect(await playsOf(vid(1))).toEqual([
      expect.objectContaining({ id: nowPlaying!.playId, room: COUCH, source: 'pool', votesAtPick: 0, endedAt: null }),
    ]);
    // The holder keeps the remote and can zap again, no cooldown.
    await seedVideo({ id: vid(2) });
    expect(await couchPlay(COUCH, vid(2))).toMatchObject({ status: 200 });
    expect((await state(COUCH)).body.nowPlaying?.video.id).toBe(vid(2));
    expect(await playsOf(vid(1))).toEqual([expect.objectContaining({ endReason: 'skipped' })]);
  });

  it("refuses anyone who doesn't hold the remote", async () => {
    await seedVideo({ id: vid(1) });
    // Nobody holds it yet.
    expect(await couchPlay(COUCH, vid(1))).toMatchObject({ status: 403, body: { error: 'not_holder' } });

    const before = await couchWithHolder();
    await watching(COUCH, 2);
    expect(await couchPlay(COUCH, vid(1), { viewer: 2 })).toMatchObject({ status: 403, body: { error: 'not_holder' } });
    expect((await state(COUCH)).body.nowPlaying?.playId).toBe(before.playId);
    expect(await playsOf(vid(1))).toEqual([]);

    // The holder left the couch and the remote moved on: their old grip on it is gone.
    await left(1);
    await tickRemote();
    expect(await couchPlay(COUCH, vid(1))).toMatchObject({ status: 403, body: { error: 'not_holder' } });
    expect(await couchPlay(COUCH, vid(1), { viewer: 2 })).toMatchObject({ status: 200 });
  });

  it("says the remote is busy, not broken, while the room's lock is taken, and works once it's free", async () => {
    const before = await couchWithHolder();
    await seedVideo({ id: vid(1) });
    // The ticker (or another instance) is in the middle of changing the room.
    await redis().set(K.lockAdvance(COUCH), 'someone-else', 'PX', 10_000);

    expect(await couchPlay(COUCH, vid(1))).toMatchObject({ status: 503, body: { error: 'busy' } });
    expect((await state(COUCH)).body.nowPlaying?.playId).toBe(before.playId);
    expect(await playsOf(vid(1))).toEqual([]);
    expect(await redis().get(K.lockAdvance(COUCH))).toBe('someone-else');

    await redis().del(K.lockAdvance(COUCH));
    expect(await couchPlay(COUCH, vid(1))).toMatchObject({ status: 200, body: { ok: true, videoId: vid(1) } });
  });

  it('refuses a banned video, and leaves the screen alone', async () => {
    const before = await couchWithHolder();
    await seedVideo({ id: vid(1), banned: true });
    expect(await couchPlay(COUCH, vid(1))).toMatchObject({ status: 422, body: { error: 'banned' } });
    expect((await state(COUCH)).body.nowPlaying?.playId).toBe(before.playId);
    expect(await playsOf(vid(1))).toEqual([]);
    expect((await playsOf(before.video.id))[0]).toMatchObject({ endedAt: null, endReason: null });
  });

  it('refuses other rooms, bad links, the video already on screen and robots', async () => {
    const before = await couchWithHolder();
    await seedVideo({ id: vid(1) });
    expect(await couchPlay('en', vid(1))).toMatchObject({ status: 400, body: { error: 'bad_room' } });
    expect(await couchPlay(COUCH, vid(1), { url: 'https://example.com/nope' })).toMatchObject({
      status: 400,
      body: { error: 'bad_url' },
    });
    expect(await couchPlay(COUCH, before.video.id)).toMatchObject({ status: 409, body: { error: 'now_playing' } });
    expect(await couchPlay(COUCH, vid(1), { token: 'nope' })).toMatchObject({ status: 403, body: { error: 'captcha' } });
    expect((await state(COUCH)).body.nowPlaying?.playId).toBe(before.playId);
  });
});
