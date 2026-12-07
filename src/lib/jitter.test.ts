import { describe, expect, it } from 'vitest';
import { POLL_EVERY_MS, SSE_RETRY_MAX_MS, SSE_RETRY_MIN_MS } from '@/config/app';
import { firstPollDelay, jittered, sseRetry } from './jitter';

describe('jittered', () => {
  it('spreads a delay ±50% around its value', () => {
    expect(jittered(3000, () => 0)).toBe(1500);
    expect(jittered(3000, () => 0.5)).toBe(3000);
    expect(jittered(3000, () => 0.999999)).toBe(4500);
  });

  it('is not a constant', () => {
    const seen = new Set(Array.from({ length: 50 }, () => jittered(3000)));
    expect(seen.size).toBeGreaterThan(1);
    for (const ms of seen) {
      expect(ms).toBeGreaterThanOrEqual(1500);
      expect(ms).toBeLessThanOrEqual(4500);
    }
  });
});

describe('firstPollDelay', () => {
  it('lands anywhere in one polling period', () => {
    expect(POLL_EVERY_MS).toBe(5000);
    expect(firstPollDelay(() => 0)).toBe(0);
    expect(firstPollDelay(() => 0.5)).toBe(2500);
    expect(firstPollDelay(() => 0.999999)).toBeLessThan(POLL_EVERY_MS);
  });
});

describe('sseRetry', () => {
  it('lands between 2 and 6 s, both ends included', () => {
    expect([SSE_RETRY_MIN_MS, SSE_RETRY_MAX_MS]).toEqual([2000, 6000]);
    expect(sseRetry(() => 0)).toBe(2000);
    expect(sseRetry(() => 0.999999)).toBe(6000);
    expect(sseRetry(() => 0.5)).toBe(4000);
  });
});
