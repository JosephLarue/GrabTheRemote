import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { FALLBACK_CACHE_TTL_S, FALLBACK_VIDEOS, REPORT_CARD_S, SKIP_COOLDOWN_S, STATIC_TRANSITION_MS } from '@/config/app';
import { ROOMS, type RoomId, isCouchRoom, isTwitchRoom } from '@/config/rooms';
import { shuffle } from '@/lib/shuffle';
import type { LiveSnapshot, NowPlaying, RoomRules, VideoMeta } from '@/lib/types';
import { passCouchRemote } from './couch';
import { db, schema } from './db/client';
import { ApiError } from './http';
import { K } from './keys';
import { assertAllowed, assertFitsRoom } from './moderation';
import { popBest, poolIds, removeCandidate, sweepPool } from './pool';
import { delIfEquals, pexpireIfEquals, redis } from './redis';
import {
  audience,
  getNowPlaying,
  poolForClients,
  publish,
  reportState,
  setNowPlaying,
  skipState,
  viewerCount,
  voterBase,
} from './state';
import { maybeStealRemote, resetStealPlanForTests } from './steal';
import { forgetPrivateRoom, privateRoomIds, touchPrivateRoom } from './private-rooms';
import { roomSettings, themeFor } from './room-settings';
import { slotEndsAt, slotId, toTheme } from './themes';
import { tickTwitch, twitchLive } from './twitch';
import { getMeta, getMetas, invalidateMeta, refreshStale, toCard } from './youtube';

type EndReason = 'finished' | 'skipped' | 'reported' | 'admin' | 'vetoed';

const LOCK_TTL_MS = 10_000;
const LOCK_RENEW_MS = 3000;

/**
 * Serializes a room's playback changes across requests, the ticker and multiple instances. The lock is
 * renewed while `fn` runs (a slow YouTube call must not let another instance advance the same room), but
 * only while it still holds our token: once the TTL has lapsed and someone else took it, we leave it alone.
 */
export async function withLock<T>(room: RoomId, fn: () => Promise<T>, { wait = true } = {}): Promise<T | undefined> {
  const token = randomUUID();
  const key = K.lockAdvance(room);
  for (let i = 0; i < (wait ? 40 : 1); i++) {
    if (await redis().set(key, token, 'PX', LOCK_TTL_MS, 'NX')) {
      const renew = setInterval(() => void pexpireIfEquals(key, token, LOCK_TTL_MS).catch(() => {}), LOCK_RENEW_MS);
      try {
        return await fn();
      } finally {
        clearInterval(renew);
        await delIfEquals(key, token);
      }
    }
    if (wait) await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

/**
 * False when the room's rules refuse the video (an ApiError from moderation). Anything else (Postgres down,
 * blocklist unreadable) propagates: a candidate must not be thrown away because we couldn't judge it.
 */
const isPlayable = (rules: RoomRules) => async (m: VideoMeta) => {
  try {
    await assertAllowed(m, rules);
    assertFitsRoom(rules, m);
    return true;
  } catch (e) {
    if (e instanceof ApiError) return false;
    throw e;
  }
};

/** Writes the end of a play. Called inside the lock. */
export async function closePlay(np: NowPlaying, reason: EndReason) {
  const [skips, reports] = await Promise.all([
    redis().scard(K.skipVotes(np.playId)),
    redis().scard(K.reportVotes(np.playId)),
  ]);
  await db()
    .update(schema.plays)
    .set({ endedAt: new Date(), endReason: reason, skipVotes: skips, reportVotes: reports })
    .where(and(eq(schema.plays.id, np.playId), sql`${schema.plays.endedAt} is null`));
}

/**
 * The room's 50 most-watched clean videos, kept `FALLBACK_CACHE_TTL_S` in Redis: the aggregation over every play
 * of the room runs once per period, not at every fallback (on the couch, that is every video's end). The list may
 * be stale: a video banned or mass-reported since is filtered out by the caller from its fresh metadata
 * (`banned`/`flagged`, `isPlayable`), so the admin actions need not drop the cache.
 */
async function fallbackCandidates(room: RoomId): Promise<string[]> {
  const key = K.fallbackCache(room);
  const hit = await redis().get(key);
  if (hit) return JSON.parse(hit) as string[];
  const hall = await db()
    .select({ id: schema.plays.videoId })
    .from(schema.plays)
    .innerJoin(schema.videos, eq(schema.videos.id, schema.plays.videoId))
    .where(
      and(
        eq(schema.plays.room, room),
        eq(schema.videos.banned, false),
        eq(schema.videos.flagged, false),
        ne(schema.plays.endReason, 'reported'),
      ),
    )
    .groupBy(schema.plays.videoId)
    .orderBy(desc(sql`sum(${schema.plays.viewerSeconds})`))
    .limit(50);
  const ids = hall.map((h) => h.id);
  await redis().set(key, JSON.stringify(ids), 'EX', FALLBACK_CACHE_TTL_S);
  return ids;
}

/**
 * Random pick among the room's most-watched clean videos (other than the one that just ended), else the config
 * fallbacks. Metadata is read in one batch without quota; only the config fallbacks, when nothing from the room
 * will do, may be fetched from YouTube (they may never have been played anywhere).
 */
async function fallbackPick(room: RoomId, rules: RoomRules, excludeId?: string): Promise<VideoMeta | null> {
  const playable = isPlayable(rules);
  const hall = (await fallbackCandidates(room)).filter((id) => id !== excludeId);
  const metas = await getMetas(hall);
  for (const id of shuffle(hall)) {
    const meta = metas.get(id);
    if (meta && !meta.banned && !meta.flagged && (await playable(meta))) return meta;
  }

  const config = FALLBACK_VIDEOS.filter((id) => id !== excludeId);
  const known = await getMetas(config);
  for (const id of shuffle(config)) {
    const meta = known.get(id) ?? (await getMeta(id, { allowFetch: true }).catch(() => null));
    if (meta && (await playable(meta))) return meta;
  }
  return null;
}

/**
 * Ends the current play (if `reason` is given) and starts the next one: `chosen` when given (the couch remote's
 * holder picked it, the caller already judged it), else pool #1, else fallback. The couch room has no pool, so
 * without a pick it goes straight to the fallback. Must run inside withLock.
 */
export async function advance(room: RoomId, reason: EndReason | null, chosen?: VideoMeta) {
  const prev = await getNowPlaying(room);
  if (prev && reason) await closePlay(prev, reason);
  if (prev) await redis().del(K.skipVotes(prev.playId), K.reportVotes(prev.playId));

  const settings = await roomSettings(room);
  if (!settings) return null;
  // A hand-picked video counts as a pool pick with no votes: someone chose it, the fallback didn't.
  const picked = chosen
    ? { meta: chosen, votes: 0 }
    : isCouchRoom(room)
      ? null
      : await popBest(room, isPlayable(settings.rules));
  const meta = picked?.meta ?? (await fallbackPick(room, settings.rules, prev?.video.id));
  if (!meta) {
    await redis().del(K.nowPlaying(room));
    await publish(room, { type: 'nowplaying', data: null });
    return null;
  }

  const theme = await themeFor(room, settings);
  const startedAt = Date.now() + STATIC_TRANSITION_MS;
  const [row] = await db()
    .insert(schema.plays)
    .values({
      room,
      videoId: meta.id,
      votesAtPick: picked?.votes ?? 0,
      source: picked ? 'pool' : 'fallback',
      themeId: theme?.id ?? null,
      startedAt: new Date(startedAt),
    })
    .returning({ id: schema.plays.id });

  const np: NowPlaying = {
    playId: row.id,
    video: toCard(meta),
    startedAt,
    endsAt: startedAt + meta.durationS * 1000,
    state: 'playing',
    pausedAt: null,
  };
  await Promise.all([
    setNowPlaying(room, np),
    // Viewer-seconds for the new play count from its start, not from the previous play's last credit.
    redis().set(K.acct(room), String(startedAt)),
  ]);
  await publish(room, { type: 'nowplaying', data: np });
  // The rest of the new picture is read in parallel (we hold the room's lock), then sent in the usual order.
  const voters = await voterBase(room);
  const [pool, skip, report] = await Promise.all([
    poolForClients(room),
    skipState(room, np.playId, voters),
    reportState(np.playId, voters),
  ]);
  await publish(room, { type: 'pool', data: pool });
  await publish(room, { type: 'skip', data: skip });
  await publish(room, { type: 'report', data: report });
  return np;
}

/**
 * Skips play `playId` if it is still on screen and the skip button isn't cooling down. The cooldown only starts
 * when another video actually went on: a failed advance must not lock the button for half an hour. The threshold
 * is the caller's business (the route on the deciding vote, the ticker for one the route couldn't apply).
 * Must run inside withLock. True when the room moved on.
 */
export async function applySkip(room: RoomId, playId: number) {
  const cur = await getNowPlaying(room);
  if (cur?.playId !== playId || cur.state !== 'playing') return false;
  if ((await redis().pttl(K.skipCd(room))) > 0) return false;
  if (!(await advance(room, 'skipped'))) return false;
  await redis().set(K.skipCd(room), '1', 'EX', SKIP_COOLDOWN_S);
  return true;
}

/**
 * Takes play `playId` off screen for a few seconds of "mass reported" card, flags the video for the admin and
 * drops it from the room's queue. The threshold is the caller's business. Must run inside withLock. True when
 * the card went up.
 */
export async function applyReport(room: RoomId, playId: number) {
  const cur = await getNowPlaying(room);
  if (cur?.playId !== playId || cur.state !== 'playing') return false;
  await closePlay(cur, 'reported');
  // Blocked from re-submission until an admin clears or bans it.
  await db().update(schema.videos).set({ flagged: true }).where(eq(schema.videos.id, cur.video.id));
  await invalidateMeta(cur.video.id);
  await removeCandidate(room, cur.video.id);
  const card = { ...cur, state: 'reported_card' as const, endsAt: Date.now() + REPORT_CARD_S * 1000 };
  await setNowPlaying(room, card);
  await publish(room, { type: 'nowplaying', data: card });
  return true;
}

/**
 * The ticker's look at the skip and report bars of play `np`, every 4 ticks. A vote that reached its threshold
 * while the room was locked (the route gave up waiting for the lock) is applied here rather than lost: a report
 * first (it also flags the video), else a skip (never on the couch, never while the skip button cools down).
 * Nothing ends while the streamer has paused. Otherwise both bars go out to the room.
 * Must run inside withLock. Returns what it did.
 */
export async function tickVotes(room: RoomId, np: NowPlaying, voters: number): Promise<'reported' | 'skipped' | null> {
  const [skip, report] = await Promise.all([skipState(room, np.playId, voters), reportState(np.playId, voters)]);
  const settled = np.state === 'playing' && !np.pausedAt ? await settleVotes(room, np.playId, skip, report) : null;
  // A skip put a new play on screen, and advance already sent its (empty) bars.
  if (settled !== 'skipped') {
    await publish(room, { type: 'skip', data: skip });
    await publish(room, { type: 'report', data: report });
  }
  return settled;
}

async function settleVotes(
  room: RoomId,
  playId: number,
  skip: LiveSnapshot['skip'],
  report: LiveSnapshot['report'],
): Promise<'reported' | 'skipped' | null> {
  const reportDue = report.votes >= report.needed;
  const skipDue = !isCouchRoom(room) && skip.votes >= skip.needed && !skip.cooldownEndsAt;
  if (!reportDue && !skipDue) return null;
  // A streamer may have switched the button off since the votes came in.
  const settings = await roomSettings(room);
  if (!settings) return null;
  if (reportDue && settings.rules.report && (await applyReport(room, playId))) return 'reported';
  if (skipDue && settings.rules.skip && (await applySkip(room, playId))) return 'skipped';
  return null;
}

/** Private rooms: the streamer freezes everyone's screen. Must run inside withLock. */
export async function pausePlayback(room: RoomId, now = Date.now()) {
  const np = await getNowPlaying(room);
  if (!np || np.state !== 'playing' || np.pausedAt) return null;
  const paused = { ...np, pausedAt: Math.max(now, np.startedAt) };
  await setNowPlaying(room, paused);
  await publish(room, { type: 'nowplaying', data: paused });
  return paused;
}

/** Picks up where the pause left off: the video's timeline shifts by however long it was paused. */
export async function resumePlayback(room: RoomId, now = Date.now()) {
  const np = await getNowPlaying(room);
  if (!np?.pausedAt) return null;
  // Paused during the channel-change static (pausedAt = startedAt, still ahead): resuming early shifts nothing.
  const d = Math.max(0, now - np.pausedAt);
  const resumed = { ...np, startedAt: np.startedAt + d, endsAt: np.endsAt + d, pausedAt: null };
  await setNowPlaying(room, resumed);
  await redis().set(K.acct(room), String(now)); // the pause earned nobody any viewer-seconds
  await publish(room, { type: 'nowplaying', data: resumed });
  return resumed;
}

/**
 * Closes a private room: ends whatever is on screen (so no `plays` row stays open forever), drops its
 * state and tells the viewers. Takes the room's lock itself.
 */
export async function closePrivateRoom(room: RoomId) {
  await withLock(room, async () => {
    const np = await getNowPlaying(room);
    if (np && np.state === 'playing') await closePlay(np, 'admin');
    await forgetPrivateRoom(room);
  });
  await publish(room, { type: 'closed', data: null });
}

/**
 * Couch rooms: once the remote's holder has left the couch, hands it to someone still on it and tells the room.
 * Must run inside withLock.
 */
export async function keepCouchRemote(room: RoomId, now = Date.now()) {
  const passed = await passCouchRemote(room, now);
  if (passed) await publish(room, { type: 'remote', data: passed });
  return passed;
}

// ---------------------------------------------------------------- ticker

const g = globalThis as unknown as { __ticker?: NodeJS.Timeout; __lastTickAt?: number };
let tickN = 0;
const lastSlot = new Map<RoomId, number>();
const nextAdvanceTry = new Map<RoomId, number>();
const lastAdvanceError = new Map<RoomId, number>();
/** Rooms whose previous tick is still running: each room skips its own late ticks, without blocking the others. */
const ticking = new Set<RoomId>();
/** After an advance that put nothing on screen, the ticker leaves the room alone this long. */
export const ADVANCE_RETRY_MS = 10_000;
const ADVANCE_ERROR_LOG_EVERY_MS = 60_000;
/** Viewer-seconds credit per tick is capped: a missing or ancient timestamp must not credit hours at once. */
export const ACCT_MAX_ELAPSED_MS = 30_000;

/** Twitch rooms: the keep/change/pick state machine, plus the viewer count. No queue, no themes. */
async function tickTwitchRoom(room: RoomId, now: number) {
  await withLock(
    room,
    async () => {
      const changed = await tickTwitch(room, now);
      // Votes are coalesced like the pool: routes mark dirty, at most one event per second goes out.
      if ((await redis().getdel(K.twitchDirty(room))) || changed) {
        await publish(room, { type: 'twitch', data: await twitchLive(room) });
      }
      if (tickN % 2 === 0) await publish(room, { type: 'viewers', data: await viewerCount(room) });
    },
    { wait: false },
  );
}

async function tickRoom(room: RoomId, now: number) {
  if (isTwitchRoom(room)) return tickTwitchRoom(room, now);
  // No queue and no stolen remote on the couch: one viewer holds the remote.
  const couch = isCouchRoom(room);
  await withLock(
    room,
    async () => {
      const np = await getNowPlaying(room);
      if (np?.pausedAt) {
        // Paused by the streamer: nothing ends, nothing gets stolen, no watch time counts.
      } else if ((!np || now >= np.endsAt) && now >= (nextAdvanceTry.get(room) ?? 0)) {
        // A reported card was already closed as 'reported' when the threshold was hit.
        const reason = np && np.state === 'playing' ? 'finished' : null;
        let next: NowPlaying | null = null;
        try {
          next = await advance(room, reason);
        } catch (e) {
          // Postgres/Redis/YouTube trouble: the pool is intact (popBest judges before removing), so retry
          // later rather than hammering a sick dependency every second. Logged once a minute per room.
          if (now - (lastAdvanceError.get(room) ?? 0) >= ADVANCE_ERROR_LOG_EVERY_MS) {
            lastAdvanceError.set(room, now);
            console.error(`[ticker:${room}] advance failed`, e);
          }
        }
        if (!next) nextAdvanceTry.set(room, now + ADVANCE_RETRY_MS);
      } else if (np?.state === 'playing' && !couch) {
        await maybeStealRemote(room, now);
      }
      if (couch) await keepCouchRemote(room, now);

      const slot = slotId(now);
      if (slot !== lastSlot.get(room)) {
        lastSlot.set(room, slot);
        const theme = await themeFor(room);
        await publish(room, {
          type: 'theme',
          data: { theme: toTheme(theme), themeEndsAt: slotEndsAt(slot), pool: await poolForClients(room) },
        });
      }

      if (!couch) {
        if (tickN % 30 === 0 && (await sweepPool(room, now)) > 0) await redis().set(K.poolDirty(room), '1');
        if (await redis().getdel(K.poolDirty(room))) {
          await publish(room, { type: 'pool', data: await poolForClients(room) });
        }
      }

      if (tickN % 2 === 0) {
        // The counter shows open streams; the skip and report thresholds count people (one vote per IP hash).
        const { viewers, voters } = await audience(room);
        await publish(room, { type: 'viewers', data: viewers });
        let cur = await getNowPlaying(room);
        // A skip or report that landed here changed the picture: account for the new one, not the old.
        if (cur && tickN % 4 === 0 && (await tickVotes(room, cur, voters))) cur = await getNowPlaying(room);
        if (cur && cur.state === 'playing' && !cur.pausedAt && tickN % 6 === 0 && now >= cur.startedAt) {
          // Elapsed time comes from a shared Redis timestamp, so N instances credit the wall clock once,
          // not N times. GETSET is atomic: two instances can't both read the same previous value.
          const prev = Number(await redis().getset(K.acct(room), String(now)));
          const elapsedMs = Math.min(ACCT_MAX_ELAPSED_MS, Math.max(0, now - (prev || now)));
          const credit = Math.round((viewers * elapsedMs) / 1000);
          if (viewers > 0) {
            await db()
              .update(schema.plays)
              .set({
                viewerSeconds: sql`${schema.plays.viewerSeconds} + ${credit}`,
                peakViewers: sql`greatest(${schema.plays.peakViewers}, ${viewers})`,
              })
              .where(eq(schema.plays.id, cur.playId));
          }
        }
      }
    },
    { wait: false },
  );
}

/**
 * Private rooms that still exist. Once a minute, rooms with viewers get another day, and rooms that expired
 * (a day with nobody watching) are cleaned up and told they're closed.
 */
async function livePrivateRooms(): Promise<RoomId[]> {
  const ids = await privateRoomIds();
  if (tickN % 60 !== 0) return ids;
  const alive: RoomId[] = [];
  for (const room of ids) {
    if (!(await roomSettings(room))) {
      await closePrivateRoom(room);
      continue;
    }
    if ((await viewerCount(room)) > 0) await touchPrivateRoom(room);
    alive.push(room);
  }
  return alive;
}

/** One room's tick, unless its previous one is still running: a stuck room never freezes the others. */
async function tickRoomOnce(room: RoomId, now: number) {
  if (ticking.has(room)) return;
  ticking.add(room);
  try {
    await tickRoom(room, now);
  } catch (e) {
    console.error(`[ticker:${room}]`, e);
  } finally {
    ticking.delete(room);
  }
}

async function tick(now = Date.now()) {
  g.__lastTickAt = now;
  try {
    tickN++;
    const rooms: RoomId[] = [...ROOMS, ...(await livePrivateRooms())];
    await Promise.all(rooms.map((room) => tickRoomOnce(room, now)));
    if (tickN % 600 === 0) await refreshStale((await Promise.all(rooms.map(poolIds))).flat());
  } catch (e) {
    console.error('[ticker]', e);
  }
}

/**
 * Tests only: runs one tick of every room as if the clock read `now`. With `n`, the tick is the `n`-th one, which
 * picks the periodic branches it takes (`n % 2`: viewers, `% 4`: skip/report bars, `% 6`: viewer-seconds,
 * `% 30`: pool sweep, `% 60`: private room expiry, `% 600`: stale metadata refresh); without it, the count goes on.
 * Never called in production: `startTicker` keeps the real clock.
 */
export async function runTickForTests(now: number, { n }: { n?: number } = {}) {
  if (n !== undefined) tickN = n - 1; // tick() counts itself first
  await tick(now);
}

/**
 * Tests only: forgets what this process remembers between ticks (tick count, theme slot sent, advance retry
 * times, error log times, the stolen remote's plan), so one test's clock doesn't leak into the next.
 */
export function resetTickerForTests() {
  tickN = 0;
  lastSlot.clear();
  nextAdvanceTry.clear();
  lastAdvanceError.clear();
  resetStealPlanForTests();
}

export function startTicker() {
  if (g.__ticker) return;
  g.__lastTickAt = Date.now();
  g.__ticker = setInterval(tick, 1000);
  console.log('[ticker] started');
}

/** For the health check: whether this process ticks, and when it last did. */
export function tickerStatus() {
  return { started: Boolean(g.__ticker), lastTickAt: g.__lastTickAt ?? 0 };
}

/** Stops scheduling ticks and waits (up to `maxWaitMs`) for the rooms still mid-tick to finish. */
export async function stopTicker(maxWaitMs = 5000) {
  if (!g.__ticker) return;
  clearInterval(g.__ticker);
  delete g.__ticker;
  const deadline = Date.now() + maxWaitMs;
  while (ticking.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (ticking.size > 0) console.error(`[ticker] stopped with ${ticking.size} room tick(s) still running`);
  else console.log('[ticker] stopped');
}
