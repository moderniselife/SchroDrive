import { describe, expect, test } from 'bun:test';
import { rateLimiter } from '../../../src/core/rateLimiter';

const RL = rateLimiter as any;
const fresh = (p: string, base: number) => {
  RL.minRequestDelayMs.set(p, base); RL.baseDelayMs.set(p, base);
  RL.nextSlotAt.delete(p); RL.lastPushback.delete(p); RL.states.delete(p);
};

describe('rate limiter', () => {
  test('requests arriving together are spaced out, not burst', async () => {
    fresh('t-burst', 100);
    const times: number[] = [];
    const t0 = Date.now();
    await Promise.all([0, 1, 2, 3].map(async () => { await rateLimiter.throttle('t-burst'); times.push(Date.now() - t0); }));
    times.sort((a, b) => a - b);
    // Each request waits for its own slot, so the i-th can't start before i x 100 ms (late wake-ups on a busy machine only push them later)
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThanOrEqual(i * 100 - 10);
  });

  test('a learned slowdown is capped', () => {
    fresh('t-cap', 300);
    rateLimiter.setThrottleDelay('t-cap', 72000);
    expect(rateLimiter.getThrottleDelay('t-cap')).toBe(2500);
  });

  test('it relaxes back to normal once the provider is happy again', () => {
    fresh('t-relax', 300);
    rateLimiter.setThrottleDelay('t-relax', 2000);
    rateLimiter.recordSuccess('t-relax');
    expect(rateLimiter.getThrottleDelay('t-relax')).toBe(2000); // too soon after the pushback
    RL.lastPushback.set('t-relax', Date.now() - 11 * 60 * 1000);
    for (let i = 0; i < 20; i++) rateLimiter.recordSuccess('t-relax');
    expect(rateLimiter.getThrottleDelay('t-relax')).toBe(300);
  });

  test('TorBox starts quick', () => {
    expect(RL.baseDelayMs.get('torbox')).toBe(300);
  });
});
