import 'server-only';
import { Redis } from 'ioredis';
import { env } from './env';

const DEL_IF_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const PEXPIRE_IF_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

/** The command connection, with the lock scripts defined on it (see `withLockScripts`). */
type CommandRedis = Redis & {
  delIfEquals(key: string, value: string): Promise<number>;
  pexpireIfEquals(key: string, value: string, ttlMs: number): Promise<number>;
};

const g = globalThis as unknown as { __redis?: CommandRedis; __redisSub?: Redis };

/**
 * The room lock runs these on every tick for every room, so they go as EVALSHA (40-byte hash) instead of EVAL
 * with the whole script. ioredis sends the script once per socket, then the hash, and replays a NOSCRIPT (Redis
 * restarted or SCRIPT FLUSH) as EVAL. Auto-pipelined batches handle them too. Defined once per connection.
 */
function withLockScripts(r: Redis) {
  r.defineCommand('delIfEquals', { numberOfKeys: 1, lua: DEL_IF_LUA });
  r.defineCommand('pexpireIfEquals', { numberOfKeys: 1, lua: PEXPIRE_IF_LUA });
  return r as CommandRedis;
}

// Commands. Survives Next.js dev hot reloads via globalThis. Auto-pipelining sends every command issued in the
// same event-loop turn as one write: the ticker's rooms, the Promise.all of a snapshot and the crowd's presence
// pings share round trips instead of queueing one by one. MULTI and SUBSCRIBE are left out by ioredis itself.
export function redis() {
  g.__redis ??= withLockScripts(new Redis(env().REDIS_URL, { maxRetriesPerRequest: 3, enableAutoPipelining: true }));
  return g.__redis;
}

// Dedicated connection for SUBSCRIBE (a subscribed connection can't run other commands).
export function redisSub() {
  g.__redisSub ??= new Redis(env().REDIS_URL);
  return g.__redisSub;
}

/** Deletes `key` only if it still holds `value` (atomic). True when it did. */
export async function delIfEquals(key: string, value: string) {
  return (await redis().delIfEquals(key, value)) === 1;
}

/** Extends `key` by `ttlMs` only if it still holds `value` (atomic). True when it did. */
export async function pexpireIfEquals(key: string, value: string, ttlMs: number) {
  return (await redis().pexpireIfEquals(key, value, ttlMs)) === 1;
}

/** Graceful shutdown: flushes pending commands, then closes both connections. */
export async function closeRedis() {
  const clients = [g.__redis, g.__redisSub].filter((c): c is Redis => Boolean(c));
  delete g.__redis;
  delete g.__redisSub;
  await Promise.all(clients.map((c) => c.quit().catch(() => c.disconnect())));
}
