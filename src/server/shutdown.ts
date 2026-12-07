import 'server-only';

const g = globalThis as unknown as { __shutdownHooked?: boolean };

const SHUTDOWN_TIMEOUT_MS = 8000;

/**
 * SIGTERM (Railway redeploy) / SIGINT (ctrl-c): stop ticking and let in-flight room ticks finish, close the open SSE
 * streams (each gives back its presence and per-IP slot, then its browser reconnects elsewhere after its own random
 * `retry:`), then close Redis and Postgres cleanly so no play is left half-written and no lock lingers. Registered
 * once per process.
 *
 * In this order on purpose: `next start` handles the signal too, waits for every open connection to end, then exits.
 * The SSE streams used to hold it until this hook was done; now the streams close last of what matters, once the
 * ticker is stopped and their Redis state is released. Ticker (≤ 5 s) + streams (≤ `STREAMS_CLOSE_TIMEOUT_MS`) stay
 * under `SHUTDOWN_TIMEOUT_MS`.
 */
export function hookShutdown(close: {
  stopTicker: () => Promise<void>;
  closeStreams: () => Promise<number>;
  closeRedis: () => Promise<void>;
  closeDb: () => Promise<void>;
}) {
  if (g.__shutdownHooked) return;
  g.__shutdownHooked = true;
  const { stopTicker, closeStreams, closeRedis, closeDb } = close;

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal}: stopping`);
    // Whatever happens below, the process does not outlive the platform's patience.
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    try {
      await stopTicker();
      const streams = await closeStreams();
      console.log(`[shutdown] closed ${streams} SSE stream(s), closing Redis`);
      await closeRedis();
      await closeDb();
      console.log('[shutdown] clean');
      process.exit(0);
    } catch (e) {
      console.error('[shutdown] failed', e);
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
