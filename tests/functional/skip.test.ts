import { describe, expect, it } from 'vitest';
import { FALLBACK_VIDEOS, SKIP_COOLDOWN_S } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import { tickVotes, withLock } from '@/server/engine';
import { hall, shameEntry } from '@/server/hall';
import { K } from '@/server/keys';
import { redis } from '@/server/redis';
import { getNowPlaying, voterBase } from '@/server/state';
import { addViewers, iphOf, me, openTabs, playNext, playsOf, seedVideo, skip, state, vid, vote, watching } from './helpers';

/** Puts `vid(1)` on screen in each room with `vid(2)` queued behind it. */
async function playing(...rooms: ('en' | 'fr')[]) {
  const a = await seedVideo({ id: vid(1) });
  const b = await seedVideo({ id: vid(2) });
  for (const room of rooms) await queueAndPlay(room, a, b);
  return { a, b };
}

async function queueAndPlay(room: 'en' | 'fr', a: string, b: string) {
  await vote(room, a, { viewer: 101 });
  await vote(room, a, { viewer: 102 });
  await vote(room, b, { viewer: 103 });
  await playNext(room);
}

/** The ticker's look at the skip and report bars (every 4 ticks), under the room's lock like the real one. */
const tickerPass = (room: RoomId) =>
  withLock(room, async () => {
    const np = await getNowPlaying(room);
    return np && tickVotes(room, np, await voterBase(room));
  });

/** Someone else (the ticker, another instance) holds the room's lock: the routes give up after ~2s. */
const holdLock = (room: RoomId) => redis().set(K.lockAdvance(room), 'someone-else', 'PX', 10_000);
const releaseLock = (room: RoomId) => redis().del(K.lockAdvance(room));

describe('POST /api/skip', () => {
  it('needs something on screen', async () => {
    expect(await skip('en')).toMatchObject({ status: 409, body: { error: 'nothing' } });
  });

  it('skips after 3 viewers smash it, then locks the button for the whole room', async () => {
    const { a, b } = await playing('en');

    expect(await skip('en', { viewer: 1 })).toMatchObject({ status: 200, body: { skipped: false } });
    expect((await state('en')).body.skip).toMatchObject({ votes: 1, needed: 3, cooldownEndsAt: null });
    expect((await me('en', 1)).body.skipped).toBe(true);
    expect(await skip('en', { viewer: 1 })).toMatchObject({ status: 409, body: { error: 'already' } });
    expect(await skip('en', { viewer: 2 })).toMatchObject({ status: 200, body: { skipped: false } });
    expect(await skip('en', { viewer: 3 })).toMatchObject({ status: 200, body: { skipped: true } });

    expect((await getNowPlaying('en'))?.video.id).toBe(b);
    expect(await playsOf(a)).toEqual([expect.objectContaining({ endReason: 'skipped', skipVotes: 3 })]);

    const s = (await state('en')).body.skip;
    expect(s.votes).toBe(0);
    expect(s.cooldownEndsAt).toBeGreaterThan(Date.now() + (SKIP_COOLDOWN_S - 5) * 1000);
    const locked = await skip('en', { viewer: 4 });
    expect(locked).toMatchObject({ status: 423, body: { error: 'skip_cooldown' } });
    expect((await me('en', 1)).body.skipped).toBe(false);
  });

  it('needs half of the viewers once the room is big enough', async () => {
    await playing('en');
    await addViewers('en', 10);
    expect((await state('en')).body.skip.needed).toBe(5);

    for (let v = 1; v <= 4; v++) expect((await skip('en', { viewer: v })).body.skipped).toBe(false);
    expect((await skip('en', { viewer: 5 })).body.skipped).toBe(true);
  });

  it('counts people, not their open tabs', async () => {
    await playing('en');
    await openTabs('en', 1, 6);
    for (let v = 2; v <= 5; v++) await openTabs('en', v, 1);

    const { viewers, skip: s } = (await state('en')).body;
    expect(viewers).toBe(10); // the counter still shows streams
    expect(s.needed).toBe(3); // half of 5 people, not 5 of 10 streams
    expect((await skip('en', { viewer: 1 })).body.skipped).toBe(false);
    expect((await skip('en', { viewer: 2 })).body.skipped).toBe(false);
    expect((await skip('en', { viewer: 3 })).body.skipped).toBe(true);
  });

  it('does not count a vote when the captcha fails', async () => {
    await playing('en');
    expect(await skip('en', { token: 'bot' })).toMatchObject({ status: 403, body: { error: 'captcha' } });
    expect((await state('en')).body.skip.votes).toBe(0);
  });

  it('lands in the Hall of Shame with its own share card', async () => {
    const { a } = await playing('en');
    for (let v = 1; v <= 3; v++) await skip('en', { viewer: v });
    const [play] = await playsOf(a);

    const row = { videoId: a, playId: play.id, reason: 'skipped', votes: 3, hidden: false };
    expect(await hall('en', 'shame')).toEqual([expect.objectContaining(row)]);
    expect(await shameEntry('en', play.id)).toMatchObject(row);
    expect(await shameEntry('fr', play.id)).toBeNull();
    expect(await shameEntry('en', play.id + 1)).toBeNull();
    expect(await shameEntry('en', Number('nope'))).toBeNull();
  });

  it('keeps the skip cooldown inside its room', async () => {
    await playing('en', 'fr');
    for (let v = 1; v <= 3; v++) await skip('en', { viewer: v });

    expect(await skip('fr', { viewer: 1 })).toMatchObject({ status: 200, body: { skipped: false } });
    expect((await state('fr')).body.skip).toMatchObject({ votes: 1, cooldownEndsAt: null });
  });

  it('leaves a skip it could not apply (room locked) to the ticker, which applies it once the lock is free', async () => {
    const { a, b } = await playing('en');
    await skip('en', { viewer: 1 });
    await skip('en', { viewer: 2 });
    expect(await tickerPass('en')).toBeNull(); // below the bar, the ticker leaves the video alone

    await holdLock('en');
    expect(await skip('en', { viewer: 3 })).toMatchObject({ status: 200, body: { skipped: false } });
    expect((await getNowPlaying('en'))?.video.id).toBe(a);
    expect((await state('en')).body.skip).toMatchObject({ votes: 3, needed: 3, cooldownEndsAt: null });

    await releaseLock('en');
    expect(await tickerPass('en')).toBe('skipped');
    expect((await getNowPlaying('en'))?.video.id).toBe(b);
    expect(await playsOf(a)).toEqual([expect.objectContaining({ endReason: 'skipped', skipVotes: 3 })]);
    const s = (await state('en')).body.skip;
    expect(s).toMatchObject({ votes: 0 });
    expect(s.cooldownEndsAt).toBeGreaterThan(Date.now() + (SKIP_COOLDOWN_S - 5) * 1000);
  });

  it('does not start the cooldown when nothing else can go on screen', async () => {
    // Nothing queued and no fallback the room can play: advance comes back empty-handed.
    const a = await seedVideo({ id: vid(1) });
    await vote('en', a, { viewer: 101 });
    await playNext('en');

    for (let v = 1; v <= 2; v++) await skip('en', { viewer: v });
    expect(await skip('en', { viewer: 3 })).toMatchObject({ status: 200, body: { skipped: false } });
    expect(await redis().exists(K.skipCd('en'))).toBe(0);
    expect((await state('en')).body.skip.cooldownEndsAt).toBeNull();
  });

  it('never skips on the couch from the ticker either', async () => {
    const room = 'parents-couch';
    for (const id of FALLBACK_VIDEOS) await seedVideo({ id });
    const before = await playNext(room);
    // Votes can't come in through the route (400 couch_room); even if some sat there, the ticker ignores them.
    for (let v = 1; v <= 3; v++) {
      await watching(room, v);
      await redis().sadd(K.skipVotes(before!.playId), iphOf(v));
    }
    expect(await skip(room, { viewer: 4 })).toMatchObject({ status: 400, body: { error: 'couch_room' } });

    expect(await tickerPass(room)).toBeNull();
    expect((await getNowPlaying(room))?.playId).toBe(before!.playId);
    expect(await redis().exists(K.skipCd(room))).toBe(0);
  });

  it('lets the cooldown hold back a skip the ticker finds', async () => {
    const { a } = await playing('en');
    await redis().set(K.skipCd('en'), '1', 'EX', SKIP_COOLDOWN_S);
    for (let v = 1; v <= 3; v++) await redis().sadd(K.skipVotes((await getNowPlaying('en'))!.playId), iphOf(v));

    expect(await tickerPass('en')).toBeNull();
    expect((await getNowPlaying('en'))?.video.id).toBe(a);
  });
});
