import 'server-only';
import { EventEmitter } from 'node:events';
import { PRESENCE_WINDOW_S, reportThreshold, skipThreshold } from '@/config/app';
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

/** Trims the presence set to the window and counts it, in one round trip: the ticker asks every other second. */
export async function viewerCount(room: RoomId): Promise<number> {
  const key = K.presence(room);
  const replies = await redis()
    .multi()
    .zremrangebyscore(key, '-inf', Date.now() - PRESENCE_WINDOW_S * 1000)
    .zcard(key)
    .exec();
  const [err, count] = replies?.[1] ?? [new Error('viewerCount: transaction aborted'), 0];
  if (err) throw err;
  return count as number;
}

export async function skipState(
  room: RoomId,
  playId: number | undefined,
  viewers: number,
): Promise<LiveSnapshot['skip']> {
  const [votes, pttl] = await Promise.all([
    playId ? redis().scard(K.skipVotes(playId)) : 0,
    redis().pttl(K.skipCd(room)),
  ]);
  return { votes, needed: skipThreshold(viewers), cooldownEndsAt: pttl > 0 ? Date.now() + pttl : null };
}

export async function reportState(playId: number | undefined, viewers: number): Promise<LiveSnapshot['report']> {
  const votes = playId ? await redis().scard(K.reportVotes(playId)) : 0;
  return { votes, needed: reportThreshold(viewers) };
}

export async function stealState(room: RoomId): Promise<LiveSnapshot['steal']> {
  const pttl = await redis().pttl(K.steal(room));
  return pttl > 0 ? { endsAt: Date.now() + pttl } : null;
}

export async function poolForClients(room: RoomId) {
  return topPool(room, POOL_SIZE, await themeFor(room));
}

export async function snapshot(room: RoomId): Promise<LiveSnapshot> {
  // Routes check the room exists first; the fallback only covers a private room closing mid-request.
  const settings = (await roomSettings(room)) ?? publicSettings('en');
  const [nowPlaying, theme, viewers] = await Promise.all([getNowPlaying(room), themeFor(room, settings), viewerCount(room)]);
  const [pool, skip, report, steal, twitch, remote] = await Promise.all([
    topPool(room, POOL_SIZE, theme),
    skipState(room, nowPlaying?.playId, viewers),
    reportState(nowPlaying?.playId, viewers),
    stealState(room),
    isTwitchRoom(room) ? twitchLive(room) : null,
    isCouchRoom(room) ? couchRemote(room) : null,
  ]);
  return {
    serverNow: Date.now(),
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
  await redis().publish(K.events, `${room}|${JSON.stringify(event)}`);
}

/** Pool changes are coalesced: routes mark dirty, the ticker publishes at most once per second. */
export async function markPoolDirty(room: RoomId) {
  await redis().set(K.poolDirty(room), '1');
}

// One Redis subscription per process, fanned out to every open SSE stream. The emitter's event name
// is the room id, so each stream only listens to its own room.
const g = globalThis as unknown as { __bus?: EventEmitter };

export function bus() {
  if (!g.__bus) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    const sub = redisSub();
    sub.subscribe(K.events).catch((e) => console.error('[bus] subscribe failed', e));
    sub.on('message', (_ch, msg: string) => {
      const sep = msg.indexOf('|');
      emitter.emit(msg.slice(0, sep), msg.slice(sep + 1));
    });
    g.__bus = emitter;
  }
  return g.__bus;
}
