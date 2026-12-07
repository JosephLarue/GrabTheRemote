import { parseYouTubeId } from '@/lib/youtube-id';
import { holdsCouchRemote } from '@/server/couch';
import { advance, withLock } from '@/server/engine';
import { ApiError, handle, ok, openRoom } from '@/server/http';
import { ipHash } from '@/server/ip';
import { assertAllowed, assertFitsRoom } from '@/server/moderation';
import { rateLimit } from '@/server/ratelimit';
import { getNowPlaying } from '@/server/state';
import { verifyTurnstile } from '@/server/turnstile';
import { QuotaExhaustedError, getMeta } from '@/server/youtube';

export const dynamic = 'force-dynamic';

const notHolder = () => new ApiError(403, 'not_holder', 'Nice try, but someone else is holding the remote 🛋️');
const nowPlaying = () => new ApiError(409, 'now_playing', "That's literally on screen right now 📺");

/**
 * The couch remote: whoever holds it puts a video on screen right now. No queue, no votes, no cooldown: what was
 * playing ends as skipped and the pick starts at once. The moderation rules still apply.
 */
export const POST = handle(async (req: Request) => {
  const iph = ipHash(req.headers);
  await rateLimit('couch-play', iph, 10, 60);

  const body = (await req.json().catch(() => ({}))) as { room?: string; url?: string; token?: string };
  const { room, settings } = await openRoom(req, body.room, { kind: 'couch' });
  const { rules } = settings;
  // Cheap checks before the captcha round-trip and any quota spend.
  if (!(await holdsCouchRemote(room, iph))) throw notHolder();
  const id = parseYouTubeId(body.url ?? '');
  if (!id) throw new ApiError(400, 'bad_url', "That's not a YouTube link we recognize 🤔");
  if ((await getNowPlaying(room))?.video.id === id) throw nowPlaying();

  await verifyTurnstile(body.token, req.headers);

  const meta = await getMeta(id, { allowFetch: true }).catch((e: unknown) => {
    if (e instanceof QuotaExhaustedError) {
      throw new ApiError(503, 'quota', "The remote's batteries are dying, try a link someone already posted 🔋");
    }
    throw e;
  });
  if (!meta) throw new ApiError(404, 'not_found', "Couldn't find that video. Private or deleted? 👻");
  await assertAllowed(meta, rules);
  assertFitsRoom(rules, meta);

  const outcome = await withLock(room, async () => {
    // The ticker passes the remote under this lock: whoever held it a moment ago may have left the couch since.
    if (!(await holdsCouchRemote(room, iph))) return 'gone';
    const np = await getNowPlaying(room);
    if (np?.video.id === id && np.state === 'playing') return 'same';
    // A reported card was already closed as 'reported' when the threshold was hit.
    return (await advance(room, np?.state === 'playing' ? 'skipped' : null, meta)) ? 'played' : null;
  });
  if (outcome === undefined) {
    // The room's lock stayed busy (the ticker or another request held it): nothing changed, a retry will do.
    throw new ApiError(503, 'busy', 'Someone else is fiddling with the TV right now. Try again in a sec 🫳');
  }
  if (outcome === 'gone') throw notHolder();
  if (outcome === 'same') throw nowPlaying();
  // advance() found no settings for the room: not something a retry fixes.
  if (outcome !== 'played') throw new ApiError(503, 'internal', 'The remote fell behind the couch. Try again in a sec.');
  return ok({ ok: true, videoId: id });
});
