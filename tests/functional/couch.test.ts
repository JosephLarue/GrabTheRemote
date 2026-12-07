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
import { iphOf, me, playNext, playsOf, seedVideo, skip, state, veto, vid, vote, watching } from './helpers';

// The parents' couch: no queue, one remote. The server hands it to someone watching and passes it on when they leave.

const COUCH = 'parents-couch';

/** What the ticker does every second in the couch room. */
const tickRemote = () => withLock(COUCH, () => keepCouchRemote(COUCH));

/** The viewer's last presence ping is older than the window: they left the couch. */
const left = (viewer: number) => redis().zadd(K.online(COUCH), Date.now() - (PRESENCE_WINDOW_S + 5) * 1000, iphOf(viewer));

/** `remote` events the room's live stream sends while `fn` runs. */
async function remoteEvents(fn: () => Promise<unknown>) {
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
  return events.filter((e) => e.type === 'remote');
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

    expect((await me(COUCH, 1)).body.couchRemote).toBe(true);
    expect((await me(COUCH, 2)).body.couchRemote).toBe(false);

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
    expect((await me(COUCH, 1)).body.couchRemote).toBe(false);
    expect((await me(COUCH, 2)).body.couchRemote).toBe(true);
    // Whoever left is off the couch for good: they can't be drawn again.
    expect(await redis().zscore(K.online(COUCH), iphOf(1))).toBeNull();

    // The last one leaves: nobody holds it, and the room is told so once.
    await left(2);
    expect(await remoteEvents(tickRemote)).toEqual([{ type: 'remote', data: { holder: null } }]);
    expect(await redis().exists(K.couchHolder(COUCH))).toBe(0);
    expect(await remoteEvents(tickRemote)).toEqual([]);
    expect((await me(COUCH, 2)).body.couchRemote).toBe(false);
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
    expect((await me('en', 1)).body.couchRemote).toBe(false);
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
