import { eq } from 'drizzle-orm';
import { REPORT_CARD_S, VOTE_SETS_TTL_S, reportThreshold } from '@/config/app';
import { db, schema } from '@/server/db/client';
import { closePlay, withLock } from '@/server/engine';
import { ApiError, handle, ok, openRoom } from '@/server/http';
import { ipHash } from '@/server/ip';
import { K } from '@/server/keys';
import { removeCandidate } from '@/server/pool';
import { rateLimit } from '@/server/ratelimit';
import { redis } from '@/server/redis';
import { getNowPlaying, publish, reportState, setNowPlaying, voterBase } from '@/server/state';
import { verifyTurnstile } from '@/server/turnstile';
import { invalidateMeta } from '@/server/youtube';

export const dynamic = 'force-dynamic';

export const POST = handle(async (req: Request) => {
  const iph = ipHash(req.headers);
  await rateLimit('report', iph, 10, 60);
  const body = (await req.json().catch(() => ({}))) as { room?: string; token?: string };
  const { room, settings } = await openRoom(req, body.room, { kind: 'youtube' });
  if (!settings.rules.report) throw new ApiError(403, 'report_off', 'The streamer turned reports off in this room 🚨');

  const np = await getNowPlaying(room);
  if (!np || np.state !== 'playing') throw new ApiError(409, 'nothing', 'Nothing to report right now 🤷');
  await verifyTurnstile(body.token, req.headers);

  if (!(await redis().sadd(K.reportVotes(np.playId), iph))) {
    throw new ApiError(409, 'already', 'Already reported. The crowd has been notified 🚨');
  }
  // One vote per IP hash, so the bar counts people watching, not their open tabs.
  const [voters, votes] = await Promise.all([voterBase(room), redis().scard(K.reportVotes(np.playId))]);
  // Same as the skip set: advance deletes it, the TTL covers a room that closes with the video on screen.
  if (votes === 1) await redis().expire(K.reportVotes(np.playId), VOTE_SETS_TTL_S);

  let hidden = false;
  if (votes >= reportThreshold(voters)) {
    await withLock(room, async () => {
      const cur = await getNowPlaying(room);
      if (cur?.playId !== np.playId || cur.state !== 'playing') return;
      await closePlay(cur, 'reported');
      // Blocked from re-submission until an admin clears or bans it.
      await db().update(schema.videos).set({ flagged: true }).where(eq(schema.videos.id, cur.video.id));
      await invalidateMeta(cur.video.id);
      await removeCandidate(room, cur.video.id);
      const card = { ...cur, state: 'reported_card' as const, endsAt: Date.now() + REPORT_CARD_S * 1000 };
      await setNowPlaying(room, card);
      await publish(room, { type: 'nowplaying', data: card });
      hidden = true;
    });
  }
  await publish(room, { type: 'report', data: await reportState(np.playId, voters) });
  return ok({ ok: true, hidden });
});
