import { ME_REFRESH_JITTER_MS } from '@/config/app';
import type { LiveEvent } from './types';

// Every viewer of a room hears the same live event at the same second: one that sends them all to /api/me is a burst
// of requests on the server. Only the events that change something the live picture can't tell a viewer about
// themselves do; the rest is worked out on the page (`meAfter`).

/** Per-viewer state the live stream doesn't carry (`/api/me`). */
export type Me = {
  voteCooldownEndsAt: number | null;
  skipped: boolean;
  reported: boolean;
  /** This viewer holds the stolen remote. */
  remote: boolean;
  /**
   * Couch rooms: how the live picture names this viewer when they hold the remote. The remote is theirs when
   * `state.remote.holder` is this tag (`isRemoteMine` in lib/couch), so it changing hands needs no call here. Null elsewhere.
   */
  couchTag: string | null;
  /** Invite a friend: this viewer's code and progress in this room. Null in Twitch rooms. */
  invite: { code: string; friends: number; need: number; boostEndsAt: number | null } | null;
  /** Twitch rooms: this viewer's keep/change vote and pick in the current round. */
  decided: 'keep' | 'change' | null;
  picked: string | null;
  /** Private rooms: this viewer is the streamer who made the room, and the password to show their chat. */
  owner: boolean;
  password: string | null;
};

/** The play a live event shows on screen: undefined when the event doesn't say. */
export const playIdOf = (e: LiveEvent): number | null | undefined =>
  e.type === 'nowplaying' ? (e.data?.playId ?? null) : e.type === 'snapshot' ? (e.data.nowPlaying?.playId ?? null) : undefined;

/**
 * This viewer's state after a live event, without asking the server. A new play wipes the skip/report marks: the
 * server keeps them per play, so nobody has any on a play that just started. `before` is the play on screen before the
 * event; undefined until the first snapshot, when there is nothing to wipe yet (and /api/me may already have answered
 * for that very play). The stolen remote ending (`steal` null: the veto was spent) means nobody holds it. Returns `me`
 * itself when nothing changed, so the page doesn't re-render.
 */
export function meAfter(me: Me, e: LiveEvent, before: number | null | undefined): Me {
  const after = playIdOf(e);
  if (after !== undefined && before !== undefined && after !== before && (me.skipped || me.reported)) {
    return { ...me, skipped: false, reported: false };
  }
  if (e.type === 'steal' && e.data === null && me.remote) return { ...me, remote: false };
  return me;
}

/**
 * Whether a live event may have changed this viewer's own state in a way only `/api/me` can tell: the stolen remote
 * handed to someone the live picture doesn't name. A new video doesn't (`meAfter` wipes the marks), nor does a couch
 * remote changing hands: the picture names the holder by their tag, and the page compares it with its own.
 */
export const refreshesMe = (e: LiveEvent): boolean => e.type === 'steal' && e.data !== null;

/** How long a page waits before calling /api/me after something the whole room heard: anywhere in the jitter window. */
export const refreshDelay = (random: () => number = Math.random): number => Math.floor(random() * ME_REFRESH_JITTER_MS);
