import { describe, expect, it } from 'vitest';
import { REPORT_CARD_S, REPORT_MIN } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import { tickVotes, withLock } from '@/server/engine';
import { hall } from '@/server/hall';
import { K } from '@/server/keys';
import { redis } from '@/server/redis';
import { getNowPlaying, voterBase } from '@/server/state';
import { addViewers, me, openTabs, playNext, playsOf, preview, report, seedVideo, state, vid, videoRow, vote } from './helpers';

async function playing() {
  const id = await seedVideo({ id: vid(1) });
  await vote('en', id, { viewer: 101 });
  await vote('jungle', id, { viewer: 101 });
  await playNext('en');
  return id;
}

/** The ticker's look at the skip and report bars (every 4 ticks), under the room's lock like the real one. */
const tickerPass = (room: RoomId) =>
  withLock(room, async () => {
    const np = await getNowPlaying(room);
    return np && tickVotes(room, np, await voterBase(room));
  });

describe('POST /api/report', () => {
  it('needs something on screen', async () => {
    expect(await report('en')).toMatchObject({ status: 409, body: { error: 'nothing' } });
  });

  it(`takes the video off screen after ${REPORT_MIN} reports and keeps it out everywhere`, async () => {
    const id = await playing();

    expect(await report('en', { viewer: 1 })).toMatchObject({ status: 200, body: { hidden: false } });
    expect((await me('en', 1)).body.reported).toBe(true);
    expect(await report('en', { viewer: 1 })).toMatchObject({ status: 409, body: { error: 'already' } });
    // The votes outlive a room that closes mid-play, but not for long.
    expect(await redis().ttl(K.reportVotes((await getNowPlaying('en'))!.playId))).toBeGreaterThan(0);
    for (let v = 2; v < REPORT_MIN; v++) {
      expect(await report('en', { viewer: v })).toMatchObject({ status: 200, body: { hidden: false } });
    }
    expect(await report('en', { viewer: REPORT_MIN })).toMatchObject({ status: 200, body: { hidden: true } });

    // A "mass reported" card replaces the video for a few seconds.
    const np = await getNowPlaying('en');
    expect(np).toMatchObject({ state: 'reported_card', video: { id } });
    expect(np!.endsAt).toBeLessThanOrEqual(Date.now() + REPORT_CARD_S * 1000);
    expect(await report('en', { viewer: REPORT_MIN + 1 })).toMatchObject({ status: 409, body: { error: 'nothing' } });

    // Flagged for the admin, out of this room's queue and refused in every room.
    expect((await videoRow(id)).flagged).toBe(true);
    expect(await playsOf(id)).toEqual([expect.objectContaining({ endReason: 'reported', reportVotes: REPORT_MIN })]);
    expect((await state('jungle')).body.pool).toEqual([]);
    expect(await vote('fr', id, { viewer: 9 })).toMatchObject({ status: 422, body: { error: 'flagged' } });
    expect((await preview('fr', id)).body.problemCode).toBe('flagged');
  });

  it('hides mass-reported videos in the Hall of Shame', async () => {
    const id = await playing();
    for (let v = 1; v <= REPORT_MIN; v++) await report('en', { viewer: v });

    expect(await hall('en', 'shame')).toEqual([expect.objectContaining({ videoId: id, reason: 'reported', hidden: true })]);
    expect(await hall('fr', 'shame')).toEqual([]);
  });

  it('needs 10% of the viewers once the room is big enough', async () => {
    await playing();
    await addViewers('en', 65);
    expect((await state('en')).body.report.needed).toBe(7);
    for (let v = 1; v <= 6; v++) expect((await report('en', { viewer: v })).body.hidden).toBe(false);
    expect((await report('en', { viewer: 7 })).body.hidden).toBe(true);
  });

  it('counts people, not their open tabs', async () => {
    await playing();
    // 10 people with 6 tabs each: 60 streams would need 6 reports, 10 people need the floor of 5.
    for (let v = 1; v <= 10; v++) await openTabs('en', v, 6);

    const { viewers, report: r } = (await state('en')).body;
    expect(viewers).toBe(60);
    expect(r.needed).toBe(REPORT_MIN);
    for (let v = 1; v < REPORT_MIN; v++) expect((await report('en', { viewer: v })).body.hidden).toBe(false);
    expect((await report('en', { viewer: REPORT_MIN })).body.hidden).toBe(true);
  });

  it('leaves a report it could not apply (room locked) to the ticker, which hides the video once the lock is free', async () => {
    const id = await playing();
    for (let v = 1; v < REPORT_MIN; v++) await report('en', { viewer: v });
    expect(await tickerPass('en')).toBeNull(); // below the bar, the ticker leaves the video alone

    // Someone else (the ticker, another instance) holds the room's lock: the route gives up after ~2s.
    await redis().set(K.lockAdvance('en'), 'someone-else', 'PX', 10_000);
    expect(await report('en', { viewer: REPORT_MIN })).toMatchObject({ status: 200, body: { hidden: false } });
    expect(await getNowPlaying('en')).toMatchObject({ state: 'playing', video: { id } });

    await redis().del(K.lockAdvance('en'));
    expect(await tickerPass('en')).toBe('reported');
    expect(await getNowPlaying('en')).toMatchObject({ state: 'reported_card', video: { id } });
    expect((await videoRow(id)).flagged).toBe(true);
    expect(await playsOf(id)).toEqual([expect.objectContaining({ endReason: 'reported', reportVotes: REPORT_MIN })]);
    expect((await state('jungle')).body.pool).toEqual([]);
    expect(await tickerPass('en')).toBeNull(); // the card is up, nothing more to do
  });
});
