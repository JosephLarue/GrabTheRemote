import 'server-only';
import { EventEmitter } from 'node:events';
import { PRESENCE_WINDOW_S, reportThreshold, SNAPSHOT_CACHE_MS, skipThreshold, STREAMS_CLOSE_TIMEOUT_MS } from '@/config/app';
import { isCouchRoom, isTwitchRoom, type RoomId } from '@/config/rooms';
import type { LiveEvent, LiveSnapshot, NowPlaying } from '@/lib/types';
import { couchRemote } from './couch';
import { K } from './keys';
import { topPool } from './pool';
import { redis, redisSub } from './redis';
import { publicSettings, roomSettings, themeFor } from './room-settings';
import { slotEndsAt, slotId, toTheme } from './themes';
import { twitchLive } from './twitch';

export const POOL_SIZE = 10;

export async function getNowPlaying(room: RoomId): Promise<NowPlaying | null> {
  const raw = await redis().get(K.nowPlaying(room));
  return raw ? (JSON.parse(raw) as NowPlaying) : null;
}

export async function setNowPlaying(room: RoomId, np: NowPlaying) {
  await redis().set(K.nowPlaying(room), JSON.stringify(np));
}

export async function touchPresence(room: RoomId, clientId: string) {
  await redis().zadd(K.presence(room), Date.now(), clientId);
}

export async function dropPresence(room: RoomId, clientId: string) {
  await redis().zrem(K.presence(room), clientId);
}

/**
 * How many people are in the room, two ways, in one round trip (the ticker asks every other second):
 * `viewers` counts open live streams (`K.presence`, trimmed to the window here), the number the room sees;
 * `voters` counts distinct IP hashes seen in the window (`K.online`), the base for the skip and report
 * thresholds, since those votes are one per IP hash: opening more tabs must not raise the bar.
 * `K.online` is only counted, never trimmed here: its owners trim it (the stolen remote, the couch remote).
 */
export async function audience(room: RoomId): Promise<{ viewers: number; voters: number }> {
  const key = K.presence(room);
  const since = Date.now() - PRESENCE_WINDOW_S * 1000;
  const replies = await redis()
    .multi()
    .zremrangebyscore(key, '-inf', since)
    .zcard(key)
    .zcount(K.online(room), `(${since}`, '+inf')
    .exec();
  const aborted: [Error, number] = [new Error('audience: transaction aborted'), 0];
  const [errViewers, viewers] = replies?.[1] ?? aborted;
  const [errVoters, voters] = replies?.[2] ?? aborted;
  if (errViewers) throw errViewers;
  if (errVoters) throw errVoters;
  return { viewers: viewers as number, voters: voters as number };
}

/** Open live streams in the room: what the viewer counter shows. One IP may hold several. */
export async function viewerCount(room: RoomId): Promise<number> {
  return (await audience(room)).viewers;
}

/** Distinct people (IP hashes) watching the room: the base of the skip and report thresholds. */
export async function voterBase(room: RoomId): Promise<number> {
  return redis().zcount(K.online(room), `(${Date.now() - PRESENCE_WINDOW_S * 1000}`, '+inf');
}

export async function skipState(
  room: RoomId,
  playId: number | undefined,
  voters: number,
): Promise<LiveSnapshot['skip']> {
  const [votes, pttl] = await Promise.all([
    playId ? redis().scard(K.skipVotes(playId)) : 0,
    redis().pttl(K.skipCd(room)),
  ]);
  return { votes, needed: skipThreshold(voters), cooldownEndsAt: pttl > 0 ? Date.now() + pttl : null };
}

export async function reportState(playId: number | undefined, voters: number): Promise<LiveSnapshot['report']> {
  const votes = playId ? await redis().scard(K.reportVotes(playId)) : 0;
  return { votes, needed: reportThreshold(voters) };
}

export async function stealState(room: RoomId): Promise<LiveSnapshot['steal']> {
  const pttl = await redis().pttl(K.steal(room));
  return pttl > 0 ? { endsAt: Date.now() + pttl } : null;
}

export async function poolForClients(room: RoomId) {
  return topPool(room, POOL_SIZE, await themeFor(room));
}

/** A snapshot minus the clock: what callers may share. `serverNow` is stamped per caller, on the way out. */
type RoomPicture = Omit<LiveSnapshot, 'serverNow'>;
/** One room's picture, being built or built: whoever asks meanwhile gets this very one. */
type SharedPicture = { picture: Promise<RoomPicture>; startedAt: number; settled: boolean };

// Kept on globalThis next to the bus, whose handler drops them: a dev hot reload must not split the two.
const g = globalThis as unknown as {
  __bus?: EventEmitter;
  /** The bus is subscribed: a room's events reach this process, so a built picture can be kept a moment. */
  __busListening?: boolean;
  __snapshots?: Map<RoomId, SharedPicture>;
  /** How to close each SSE stream this process holds open, for the shutdown. */
  __streams?: Set<() => Promise<void>>;
  /** The process is shutting down: no new stream may open. */
  __streamsClosed?: boolean;
};

function pictures() {
  return (g.__snapshots ??= new Map());
}

/**
 * Drops the room's shared picture, built or still being built, so the next caller builds afresh (every room
 * without one). A build that was dropped still answers the callers already waiting on it, it just isn't kept.
 */
export function forgetSnapshot(room?: RoomId) {
  if (room) pictures().delete(room);
  else pictures().clear();
}

/**
 * The room as a newcomer must see it. Concurrent callers share one build (a deploy reconnects the whole room at
 * once), and while this process hears the room's events the result is reused for `SNAPSHOT_CACHE_MS`. Any event
 * published for the room drops it (`publish`, `bus`), so a stream subscribed to the bus before asking never starts
 * from a picture older than an event it missed. Nothing in it depends on who asks (no viewer's cooldown, vote or
 * tag: that is /api/me); only `serverNow` is per caller. The nested objects are shared: read them, don't mutate.
 */
export async function snapshot(room: RoomId): Promise<LiveSnapshot> {
  const shared = pictures();
  const now = Date.now();
  let entry = shared.get(room);
  if (!entry || (entry.settled && now - entry.startedAt >= SNAPSHOT_CACHE_MS)) {
    const fresh: SharedPicture = { picture: buildSnapshot(room), startedAt: now, settled: false };
    const drop = () => {
      if (shared.get(room) === fresh) shared.delete(room);
    };
    shared.set(room, fresh);
    fresh.picture.then(() => {
      fresh.settled = true;
      // Without the bus, nothing would tell this process the picture went stale: share the build, keep nothing.
      if (!g.__busListening) return drop();
      setTimeout(drop, Math.max(0, fresh.startedAt + SNAPSHOT_CACHE_MS - Date.now())).unref();
    }, drop);
    entry = fresh;
  }
  return { serverNow: Date.now(), ...(await entry.picture) };
}

async function buildSnapshot(room: RoomId): Promise<RoomPicture> {
  // Routes check the room exists first; the fallback only covers a private room closing mid-request.
  const settings = (await roomSettings(room)) ?? publicSettings('en');
  const [nowPlaying, theme, { viewers, voters }] = await Promise.all([
    getNowPlaying(room),
    themeFor(room, settings),
    audience(room),
  ]);
  const [pool, skip, report, steal, twitch, remote] = await Promise.all([
    topPool(room, POOL_SIZE, theme),
    skipState(room, nowPlaying?.playId, voters),
    reportState(nowPlaying?.playId, voters),
    stealState(room),
    isTwitchRoom(room) ? twitchLive(room) : null,
    isCouchRoom(room) ? couchRemote(room) : null,
  ]);
  return {
    nowPlaying,
    pool,
    theme: toTheme(theme),
    themeEndsAt: slotEndsAt(slotId()),
    viewers,
    skip,
    report,
    steal,
    twitch,
    remote,
    room: settings,
  };
}

export async function publish(room: RoomId, event: LiveEvent) {
  // This process's callers see the change at once; other processes drop theirs when the bus delivers it.
  forgetSnapshot(room);
  await redis().publish(K.events, `${room}|${JSON.stringify(event)}`);
}

/** Pool changes are coalesced: routes mark dirty, the ticker publishes at most once per second. */
export async function markPoolDirty(room: RoomId) {
  await redis().set(K.poolDirty(room), '1');
}

/**
 * Bus event (not a room: no room id holds a NUL) emitted once the subscriber is back after losing its connection.
 * Whatever was published meanwhile never reached this process, so every open stream must send its room afresh.
 */
export const RESYNC = '\u0000resync';

// One Redis subscription per process, fanned out to every open SSE stream. The emitter's event name
// is the room id, so each stream only listens to its own room.
export function bus() {
  if (!g.__bus) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    const sub = redisSub();
    // The connection dropped since the last subscription: events were lost, streams must resync once back.
    let dropped = false;
    const listen = () =>
      sub.subscribe(K.events).then(
        () => {
          g.__busListening = true;
          // Only once subscribed again: a picture built before that could miss an event published in between.
          if (dropped) {
            dropped = false;
            emitter.emit(RESYNC);
          }
        },
        (e) => console.error('[bus] subscribe failed', e),
      );
    listen();
    // Events published while the connection is down never arrive: stop keeping pictures until subscribed again.
    // ioredis resubscribes on reconnect; subscribing once more is harmless and says when it's done.
    sub.on('close', () => {
      dropped = true;
      g.__busListening = false;
      forgetSnapshot();
    });
    sub.on('ready', () => {
      if (!g.__busListening) listen();
    });
    sub.on('message', (_ch, msg: string) => {
      const sep = msg.indexOf('|');
      const room = msg.slice(0, sep);
      // Before the streams hear it: one subscribing right after must not be handed the picture from before.
      forgetSnapshot(room as RoomId);
      emitter.emit(room, msg.slice(sep + 1));
    });
    g.__bus = emitter;
  }
  return g.__bus;
}

function streams() {
  return (g.__streams ??= new Set());
}

/**
 * Registers an open SSE stream so the shutdown can close it while Redis is still up. `close` ends the stream and
 * resolves once it gave back its presence and its per-IP slot. Returns the way to unregister it (the stream closed on
 * its own). After `closeStreams()`, nothing new is registered: `close` runs at once instead.
 */
export function trackStream(close: () => Promise<void>): () => void {
  if (g.__streamsClosed) {
    void close();
    return () => {};
  }
  streams().add(close);
  return () => void streams().delete(close);
}

/** Whether this process stopped taking streams: it's shutting down. */
export const streamsClosed = () => Boolean(g.__streamsClosed);

/**
 * Shutdown: closes every SSE stream this process holds and refuses new ones. Each browser then reconnects on its own
 * after its random `retry:` (to another instance), and the stream's Redis cleanup (presence, per-IP counter) runs while
 * the connection is still up, so the IP isn't left counted against `MAX_STREAMS_PER_IP` until the key expires.
 * Waits at most `timeoutMs`; returns how many streams there were.
 */
export async function closeStreams(timeoutMs = STREAMS_CLOSE_TIMEOUT_MS): Promise<number> {
  g.__streamsClosed = true;
  const open = [...streams()];
  streams().clear();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(open.map((close) => close())),
    new Promise((r) => (timer = setTimeout(r, timeoutMs))),
  ]);
  clearTimeout(timer);
  return open.length;
}
