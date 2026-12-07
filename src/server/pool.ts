import 'server-only';
import { CANDIDATE_TTL_MIN } from '@/config/app';
import type { Constraint } from '@/config/constraints';
import type { RoomId } from '@/config/rooms';
import type { PoolEntry, VideoMeta } from '@/lib/types';
import { K } from './keys';
import { redis } from './redis';
import { getMeta, getMetas, toCard } from './youtube';

type Ranked = { id: string; votes: number; first: number };

/** All candidates, best first. Ties: earliest first vote wins. */
async function ranked(room: RoomId): Promise<Ranked[]> {
  const r = redis();
  const flat = await r.zrevrange(K.pool(room), 0, -1, 'WITHSCORES');
  if (flat.length === 0) return [];
  const ids = flat.filter((_, i) => i % 2 === 0);
  const firsts = await r.hmget(K.poolFirst(room), ...ids);
  return ids
    .map((id, i) => ({ id, votes: Number(flat[i * 2 + 1]), first: Number(firsts[i] ?? Date.now()) }))
    .sort((a, b) => b.votes - a.votes || a.first - b.first);
}

export async function addVote(room: RoomId, id: string) {
  const now = Date.now();
  await redis()
    .multi()
    .zincrby(K.pool(room), 1, id)
    .hsetnx(K.poolFirst(room), id, now)
    .zadd(K.poolLast(room), now, id)
    .exec();
}

export async function removeCandidate(room: RoomId, id: string) {
  await redis().multi().zrem(K.pool(room), id).hdel(K.poolFirst(room), id).zrem(K.poolLast(room), id).exec();
}

export async function poolHas(room: RoomId, id: string) {
  return (await redis().zscore(K.pool(room), id)) !== null;
}

/** Drops candidates with no vote for CANDIDATE_TTL_MIN. Returns how many were removed. */
export async function sweepPool(room: RoomId, now = Date.now()) {
  const stale = await redis().zrangebyscore(K.poolLast(room), '-inf', now - CANDIDATE_TTL_MIN * 60_000);
  for (const id of stale) await removeCandidate(room, id);
  return stale.length;
}

export async function poolIds(room: RoomId) {
  return (await ranked(room)).map((r) => r.id);
}

/**
 * Top `n` candidates as client cards, flagged with whether they match the current theme. Every pool event and
 * every snapshot builds this, so the metadata is read `n` candidates at a time (one MGET) rather than one by one:
 * the first page is usually the whole answer, banned or flagged candidates make it read the next.
 */
export async function topPool(room: RoomId, n: number, theme: Constraint | null): Promise<PoolEntry[]> {
  const out: PoolEntry[] = [];
  const all = await ranked(room);
  const pageSize = Math.max(1, n);
  for (let i = 0; i < all.length && out.length < n; i += pageSize) {
    const page = all.slice(i, i + pageSize);
    const metas = await getMetas(page.map((r) => r.id));
    for (const r of page) {
      const meta = metas.get(r.id);
      if (!meta || meta.banned || meta.flagged) continue;
      out.push({ ...toCard(meta), votes: r.votes, matchesTheme: theme ? theme.check(meta) : true });
      if (out.length >= n) break;
    }
  }
  return out;
}

/**
 * Removes and returns the best playable candidate (its votes are consumed). Candidates are judged before
 * they're removed: a refusal (`isPlayable` false) or a vanished video drops them, but when Postgres, Redis
 * or YouTube is down `getMeta`/`isPlayable` throw, and the error propagates with the pool intact.
 */
export async function popBest(
  room: RoomId,
  isPlayable: (m: VideoMeta) => Promise<boolean>,
): Promise<{ meta: VideoMeta; votes: number } | null> {
  for (const r of await ranked(room)) {
    const meta = await getMeta(r.id, { allowFetch: true });
    const playable = meta ? await isPlayable(meta) : false;
    await removeCandidate(room, r.id);
    if (meta && playable) return { meta, votes: r.votes };
  }
  return null;
}
