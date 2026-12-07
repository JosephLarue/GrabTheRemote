import { POLL_EVERY_MS, RECONNECT_JITTER, SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '@/config/app';

// A deploy drops every page of every room at the same instant. Any delay they then wait before coming back must be
// random, or they all come back on the same tick, again and again. Each function takes its random source so tests
// can pin it.

/** A reconnect backoff spread ±`RECONNECT_JITTER` around its nominal value: 3 s becomes anywhere in 1.5–4.5 s. */
export const jittered = (ms: number, random: () => number = Math.random): number =>
  Math.round(ms * (1 - RECONNECT_JITTER + 2 * RECONNECT_JITTER * random()));

/** How long a page that falls back to polling waits before its first poll: anywhere in one polling period. */
export const firstPollDelay = (random: () => number = Math.random): number => Math.floor(random() * POLL_EVERY_MS);

/** The `retry:` an SSE stream hands its browser, so their own reconnections spread too. */
export const sseRetry = (random: () => number = Math.random): number =>
  SSE_RETRY_MIN_MS + Math.floor(random() * (SSE_RETRY_MAX_MS - SSE_RETRY_MIN_MS + 1));
