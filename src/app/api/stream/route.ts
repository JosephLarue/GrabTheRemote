import { randomUUID } from 'node:crypto';
import { MAX_STREAMS_PER_IP, PRESENCE_WINDOW_S } from '@/config/app';
import { ApiError, openRoom } from '@/server/http';
import { ipHash } from '@/server/ip';
import { K } from '@/server/keys';
import { rateLimit } from '@/server/ratelimit';
import { redis } from '@/server/redis';
import { sseRetry } from '@/lib/jitter';
import { bus, dropPresence, RESYNC, snapshot, streamsClosed, touchPresence, trackStream } from '@/server/state';
import { touchOnline } from '@/server/steal';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const PRESENCE_EVERY_MS = 10_000;
const HEARTBEAT_EVERY_MS = 15_000;
/** The per-IP stream counter dies with its last presence ping, so a crashed process can't pin it forever. */
const STREAMS_TTL_S = PRESENCE_WINDOW_S * 2;

export async function GET(req: Request) {
  // Shutting down: the browser comes back after its own backoff, to an instance that isn't.
  if (streamsClosed()) return Response.json({ error: 'busy', message: 'Changing the batteries, back in a sec 🔋' }, { status: 503 });
  const iph = ipHash(req.headers);
  let room;
  try {
    // Generous: a flapping connection retries every 2–6 s, and a few tabs may do it at once.
    await rateLimit('stream', iph, 120, 60);
    ({ room } = await openRoom(req, new URL(req.url).searchParams.get('room')));
  } catch (e) {
    if (e instanceof ApiError) return Response.json({ error: e.code, message: e.message }, { status: e.status });
    throw e;
  }

  // A few tabs are fine; a bot holding hundreds of streams open is not. Counted before the stream exists,
  // so a refused caller never costs a subscription.
  const streamsKey = K.streams(iph);
  const [[, open]] = (await redis().multi().incr(streamsKey).expire(streamsKey, STREAMS_TTL_S).exec()) as [[null, number]];
  if (open > MAX_STREAMS_PER_IP) {
    await redis().decr(streamsKey);
    return Response.json({ error: 'rate_limited', message: 'Too many screens open at once 📺📺📺' }, { status: 429 });
  }

  const clientId = randomUUID();
  const ping = () => Promise.all([touchPresence(room, clientId), touchOnline(room, iph), redis().expire(streamsKey, STREAMS_TTL_S)]);
  const enc = new TextEncoder();
  let cleanup: () => Promise<void> = async () => {};
  // Set once the stream is over (aborted, or closed by the shutdown) while it was still opening.
  let ended = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          void cleanup();
        }
      };
      // Subscribed before the snapshot is built: whatever changes meanwhile is buffered and sent right after
      // it, so the client never misses an event between "now" and its first picture of the room.
      let buffered: string[] | null = [];
      const onEvent = (msg: string) => {
        if (buffered) buffered.push(msg);
        else send(`data: ${msg}\n\n`);
      };
      const flush = () => {
        const missed = buffered ?? [];
        buffered = null;
        for (const msg of missed) send(`data: ${msg}\n\n`);
      };
      // The bus came back after losing its connection: events published meanwhile never came, so the browser gets
      // the room afresh. Built like the opening one (events buffered until it's sent), shared by the room's streams.
      let opening = true;
      let resyncing = false;
      let resyncAgain = false;
      const resync = async () => {
        if (ended) return;
        if (opening || resyncing) {
          resyncAgain = true;
          return;
        }
        resyncing = true;
        buffered = [];
        try {
          do {
            resyncAgain = false;
            const snap = await snapshot(room);
            if (ended) return;
            send(`data: ${JSON.stringify({ type: 'snapshot', data: snap })}\n\n`);
          } while (resyncAgain);
        } catch (e) {
          // Redis dropped again: its next return resyncs once more.
          console.error('[stream] resync failed', e);
        } finally {
          resyncing = false;
          if (!ended) flush();
        }
      };
      const onResync = () => void resync();
      bus().on(room, onEvent);
      bus().on(RESYNC, onResync);

      cleanup = async () => {
        bus().off(room, onEvent);
        bus().off(RESYNC, onResync);
        buffered = null;
        ended = true;
        cleanup = async () => {};
      };
      req.signal.addEventListener('abort', () => void cleanup());
      // The shutdown closes it through whatever `cleanup` is at that moment.
      const untrack = trackStream(() => cleanup());

      try {
        await ping();
        const snap = await snapshot(room);
        // Each browser gets its own reconnection delay: a deploy dropping a whole room must not bring it back at once.
        send(`retry: ${sseRetry()}\ndata: ${JSON.stringify({ type: 'snapshot', data: snap })}\n\n`);
      } catch (e) {
        untrack();
        await cleanup();
        redis().decr(streamsKey).catch(() => {});
        throw e;
      }
      flush();
      opening = false;
      // The bus dropped while the opening picture was being built: it may be older than what was missed.
      if (resyncAgain) void resync();

      const presence = setInterval(() => ping().catch(() => {}), PRESENCE_EVERY_MS);
      const heartbeat = setInterval(() => send(': ping\n\n'), HEARTBEAT_EVERY_MS);

      cleanup = async () => {
        cleanup = async () => {};
        untrack();
        clearInterval(presence);
        clearInterval(heartbeat);
        ended = true;
        bus().off(room, onEvent);
        bus().off(RESYNC, onResync);
        // Redis first: on shutdown, the last stream ending is what lets the server exit.
        await Promise.all([dropPresence(room, clientId).catch(() => {}), redis().decr(streamsKey).catch(() => {})]);
        try {
          controller.close();
        } catch {}
      };
      if (ended || req.signal.aborted) await cleanup();
    },
    cancel() {
      return cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
