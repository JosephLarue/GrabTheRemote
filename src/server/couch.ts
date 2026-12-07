import 'server-only';
import { createHmac } from 'node:crypto';
import { PRESENCE_WINDOW_S } from '@/config/app';
import type { RoomId } from '@/config/rooms';
import type { CouchRemote } from '@/lib/types';
import { env } from './env';
import { K } from './keys';
import { redis } from './redis';

// The couch room has no queue: one viewer at a time holds the remote. The server hands it to someone on the couch
// (watching right now: the `online` presence set the live stream keeps fresh) at random, and hands it on once they
// have left. Clients never see an IP hash: the live picture names the holder by a tag derived from it, and /api/me
// tells each viewer whether the remote is theirs.

/** The holder as the live picture shows them: an HMAC of their IP hash, per room, so it says nothing about the IP. */
export function holderTag(room: RoomId, iph: string): string {
  return createHmac('sha256', env().IP_HASH_SECRET).update(`couch:${room}:${iph}`).digest('base64url').slice(0, 12);
}

/** IP hash of whoever holds the couch remote, null when nobody does. */
export const couchHolder = (room: RoomId) => redis().get(K.couchHolder(room));

/** For the snapshot. */
export async function couchRemote(room: RoomId): Promise<CouchRemote> {
  const iph = await couchHolder(room);
  return { holder: iph ? holderTag(room, iph) : null };
}

export async function holdsCouchRemote(room: RoomId, iph: string): Promise<boolean> {
  return (await couchHolder(room)) === iph;
}

/**
 * Keeps the remote on the couch. While its holder is within the presence window nothing changes (two cheap reads).
 * Once they have left, or while nobody holds it, it goes to a viewer drawn at random among those present, or to
 * nobody on an empty couch. Returns the remote when it changed hands, null when it didn't, so the caller tells the
 * room. Ticker only, inside the room's lock: two instances must not draw two holders.
 */
export async function passCouchRemote(room: RoomId, now = Date.now()): Promise<CouchRemote | null> {
  const r = redis();
  const since = now - PRESENCE_WINDOW_S * 1000;
  const holder = await r.get(K.couchHolder(room));
  if (holder) {
    const seen = await r.zscore(K.online(room), holder);
    if (seen !== null && Number(seen) >= since) return null;
  }

  // Whoever left is trimmed first (nobody else trims this set in a couch room), so the draw only sees the couch.
  const replies = await r.multi().zremrangebyscore(K.online(room), '-inf', `(${since}`).zrandmember(K.online(room)).exec();
  const [err, drawn] = replies?.[1] ?? [new Error('passCouchRemote: transaction aborted'), null];
  if (err) throw err;
  const next = (drawn as string | null) ?? null;
  if (next === holder) return null; // nobody held it, nobody to give it to

  if (next) await r.set(K.couchHolder(room), next);
  else await r.del(K.couchHolder(room));
  return { holder: next ? holderTag(room, next) : null };
}
