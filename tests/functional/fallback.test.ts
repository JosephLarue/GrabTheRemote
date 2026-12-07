import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { FALLBACK_CACHE_TTL_S, FALLBACK_VIDEOS } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import { db, schema } from '@/server/db/client';
import { K } from '@/server/keys';
import { redis } from '@/server/redis';
import { invalidateMeta } from '@/server/youtube';
import { playNext, seedVideo, vid } from './helpers';

// What goes on screen when nobody picked anything: on the couch, at the end of every video.

const COUCH = 'parents-couch';

/** Videos the room already watched (finished plays), so they make its fallback candidates. */
async function watched(room: RoomId, ids: string[]) {
  for (const [i, id] of ids.entries()) {
    await seedVideo({ id });
    const startedAt = new Date(Date.now() - (i + 2) * 3600_000);
    await db()
      .insert(schema.plays)
      .values({
        room,
        videoId: id,
        source: 'fallback',
        startedAt,
        endedAt: new Date(startedAt.getTime() + 180_000),
        endReason: 'finished',
        viewerSeconds: 1000 - i,
      });
  }
}

/** Every network call made while the test runs (the stub still answers them the usual way). */
function recordFetch() {
  const real = globalThis.fetch;
  const urls: string[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return real(input, init);
  });
  return urls;
}

/** How many times the room's candidates were computed (each aggregation stores its result once). */
function countAggregations(room: RoomId) {
  const set = vi.spyOn(redis(), 'set');
  return {
    count: () => set.mock.calls.filter(([key]) => key === K.fallbackCache(room)).length,
    restore: () => set.mockRestore(),
  };
}

const cached = async (room: RoomId) => JSON.parse((await redis().get(K.fallbackCache(room))) ?? 'null');

describe('fallback', () => {
  it('runs the aggregation over the plays once for fallbacks in a row', async () => {
    const hall = [vid(1), vid(2), vid(3)];
    await watched(COUCH, hall);
    const agg = countAggregations(COUCH);
    try {
      const first = await playNext(COUCH);
      const second = await playNext(COUCH);
      expect(hall).toContain(first?.video.id);
      expect(hall).toContain(second?.video.id);
      expect(second?.video.id).not.toBe(first?.video.id);
      expect(agg.count()).toBe(1);
    } finally {
      agg.restore();
    }
    // Most-watched first, the one just played included: it is only left out when picking.
    expect(await cached(COUCH)).toEqual(hall);
    const ttl = await redis().ttl(K.fallbackCache(COUCH));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(FALLBACK_CACHE_TTL_S);
  });

  it('asks Postgres again once the list has expired', async () => {
    await watched(COUCH, [vid(1), vid(2)]);
    await playNext(COUCH);
    await redis().del(K.fallbackCache(COUCH));
    await watched(COUCH, [vid(3)]);

    await playNext(COUCH);
    expect(await cached(COUCH)).toEqual(expect.arrayContaining([vid(1), vid(2), vid(3)]));
  });

  it('never picks a video banned or reported after the list was cached', async () => {
    await watched(COUCH, [vid(1), vid(2), vid(3), vid(4)]);
    await playNext(COUCH);
    expect(await cached(COUCH)).toContain(vid(1));

    // What the admin's ban and a mass report do to the video: the flag in Postgres, its cached metadata dropped.
    await db().update(schema.videos).set({ banned: true }).where(eq(schema.videos.id, vid(1)));
    await invalidateMeta(vid(1));
    await db().update(schema.videos).set({ flagged: true }).where(eq(schema.videos.id, vid(2)));
    await invalidateMeta(vid(2));

    for (let i = 0; i < 20; i++) {
      const np = await playNext(COUCH);
      expect([vid(3), vid(4)]).toContain(np?.video.id);
    }
    // The list itself was left alone: the fresh metadata is what kept them off screen.
    expect(await cached(COUCH)).toEqual(expect.arrayContaining([vid(1), vid(2)]));
  });

  it('spends no YouTube call on videos already known', async () => {
    for (const id of FALLBACK_VIDEOS) await seedVideo({ id });
    const urls = recordFetch();

    // Nothing watched yet: the config fallbacks, all in Postgres.
    const first = await playNext(COUCH);
    expect(FALLBACK_VIDEOS).toContain(first?.video.id);
    await redis().del(K.fallbackCache(COUCH));
    await watched(COUCH, [vid(1), vid(2)]);
    for (let i = 0; i < 5; i++) expect(await playNext(COUCH)).not.toBeNull();

    expect(urls).toEqual([]);
  });

  it('looks up the unknown config fallbacks only when nothing the room watched will do', async () => {
    await watched(COUCH, [vid(1)]);
    await seedVideo({ id: FALLBACK_VIDEOS[0] });
    const urls = recordFetch();

    expect((await playNext(COUCH))?.video.id).toBe(vid(1));
    expect(urls).toEqual([]);

    // vid(1) just played, so the room has nothing else: the known config fallback goes on, and the unknown
    // ones may be looked up on the way (oEmbed, which knows none of them here).
    expect((await playNext(COUCH))?.video.id).toBe(FALLBACK_VIDEOS[0]);
    expect(urls.every((u) => u.startsWith('https://www.youtube.com/oembed'))).toBe(true);
    expect(urls.some((u) => u.includes(FALLBACK_VIDEOS[0]))).toBe(false);
  });

  it('falls back to the config videos when every video the room watched is refused', async () => {
    // Clean in Postgres, so the aggregation keeps it, but the room can't play it any more.
    await watched('en', [vid(1)]);
    await db().update(schema.videos).set({ embeddable: false }).where(eq(schema.videos.id, vid(1)));
    await invalidateMeta(vid(1));
    for (const id of FALLBACK_VIDEOS) await seedVideo({ id });

    expect(FALLBACK_VIDEOS).toContain((await playNext('en'))?.video.id);
    expect(await cached('en')).toEqual([vid(1)]);
  });
});
