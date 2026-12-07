import { SKIP_COOLDOWN_S, VOTE_SETS_TTL_S, skipThreshold } from '@/config/app';
import { advance, withLock } from '@/server/engine';
import { ApiError, handle, ok, openRoom } from '@/server/http';
import { ipHash } from '@/server/ip';
import { K } from '@/server/keys';
import { rateLimit } from '@/server/ratelimit';
import { redis } from '@/server/redis';
import { getNowPlaying, publish, skipState, voterBase } from '@/server/state';
import { verifyTurnstile } from '@/server/turnstile';

export const dynamic = 'force-dynamic';

export const POST = handle(async (req: Request) => {
  const iph = ipHash(req.headers);
  await rateLimit('skip', iph, 10, 60);
  const body = (await req.json().catch(() => ({}))) as { room?: string; token?: string };
  const { room, settings } = await openRoom(req, body.room, { kind: 'pool' });
  if (!settings.rules.skip) throw new ApiError(403, 'skip_off', 'The streamer turned the skip button off 🔴');

  const np = await getNowPlaying(room);
  if (!np || np.state !== 'playing') throw new ApiError(409, 'nothing', 'Nothing to skip right now 🤷');
  const cd = await redis().pttl(K.skipCd(room));
  if (cd > 0) {
    throw new ApiError(423, 'skip_cooldown', 'The skip button is overheating 🔥 Wait for it to cool down.', {
      cooldownEndsAt: Date.now() + cd,
    });
  }
  await verifyTurnstile(body.token, req.headers);

  if (!(await redis().sadd(K.skipVotes(np.playId), iph))) {
    throw new ApiError(409, 'already', 'You already smashed skip on this one 🔴');
  }
  // One vote per IP hash, so the bar counts people watching, not their open tabs.
  const [voters, votes] = await Promise.all([voterBase(room), redis().scard(K.skipVotes(np.playId))]);
  // The set normally dies with the play (advance deletes it); the TTL covers a room that is closed or
  // expires with the video still on screen.
  if (votes === 1) await redis().expire(K.skipVotes(np.playId), VOTE_SETS_TTL_S);

  let skipped = false;
  if (votes >= skipThreshold(voters)) {
    await withLock(room, async () => {
      const cur = await getNowPlaying(room);
      if (cur?.playId !== np.playId || cur.state !== 'playing') return;
      if ((await redis().pttl(K.skipCd(room))) > 0) return;
      await advance(room, 'skipped');
      // Only a skip that happened starts the cooldown: a failed advance must not lock the button for 30 min.
      await redis().set(K.skipCd(room), '1', 'EX', SKIP_COOLDOWN_S);
      skipped = true;
    });
  }
  const cur = await getNowPlaying(room);
  await publish(room, { type: 'skip', data: await skipState(room, cur?.playId, voters) });
  return ok({ ok: true, skipped });
});
