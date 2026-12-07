import { describe, expect, it } from 'vitest';
import { delIfEquals, pexpireIfEquals, redis } from '@/server/redis';

describe('lock scripts', () => {
  it('delete or extend a key only while it holds the expected value', async () => {
    const r = redis();
    await r.set('t:lock', 'mine', 'PX', 1000);
    expect(await pexpireIfEquals('t:lock', 'theirs', 60_000)).toBe(false);
    expect(await r.pttl('t:lock')).toBeLessThanOrEqual(1000);
    expect(await pexpireIfEquals('t:lock', 'mine', 60_000)).toBe(true);
    expect(await r.pttl('t:lock')).toBeGreaterThan(1000);
    expect(await delIfEquals('t:lock', 'theirs')).toBe(false);
    expect(await r.get('t:lock')).toBe('mine');
    expect(await delIfEquals('t:lock', 'mine')).toBe(true);
    expect(await r.exists('t:lock')).toBe(0);
    expect(await delIfEquals('t:lock', 'mine')).toBe(false);
    expect(await pexpireIfEquals('t:lock', 'mine', 60_000)).toBe(false);
  });

  it('run in the same auto-pipelined batch as other commands', async () => {
    const r = redis();
    await r.mset('t:a', '1', 't:b', '2');
    const [a, b, c] = await Promise.all([delIfEquals('t:a', '1'), delIfEquals('t:b', 'x'), r.get('t:b')]);
    expect([a, b, c]).toEqual([true, false, '2']);
    expect(await r.exists('t:a', 't:b')).toBe(1);
  });
});
