/**
 * Unit tests for numeric env parsing in src/core/config.ts
 *
 * Every numeric config value must go through asNumber() so a malformed env
 * value (e.g. REPAIR_MAX_ATTEMPTS=abc) falls back to the default instead of
 * becoming NaN.
 *
 * The config-level tests import config *after* setting the env var, which
 * proves the regression: with the old code (raw Number(process.env.X ||
 * default)) a malformed value yields NaN, which these assertions reject.
 * bun test isolates module state per file, so the fresh import reads the
 * env vars set here.
 *
 * Run: bun test tests/unit/core-config/configNumbers.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { asNumber } from '../../../src/core/utils';

describe('asNumber', () => {
  test('returns the fallback for null/undefined/empty', () => {
    expect(asNumber(undefined, 30)).toBe(30);
    expect(asNumber(null, 30)).toBe(30);
    expect(asNumber('', 30)).toBe(30);
    expect(asNumber('   ', 30)).toBe(30);
  });

  test('returns the fallback for a non-numeric string (the NaN case)', () => {
    expect(asNumber('abc', 30)).toBe(30);
    expect(asNumber('30.5.1', 30)).toBe(30);
    expect(asNumber('Infinity', 30)).toBe(30);
  });

  test('parses a valid numeric string and trims whitespace', () => {
    expect(asNumber('42', 30)).toBe(42);
    expect(asNumber('  42  ', 30)).toBe(42);
    expect(asNumber('1.5', 30)).toBe(1.5);
  });
});

describe('numeric config values fall back on malformed env (asNumber regression)', () => {
  // Set every one of the formerly-raw-Number fields to a malformed value, then
  // import config fresh. With the old code these would be NaN; with asNumber()
  // they must be the finite default.
  const malformed: Record<string, string> = {
    PROVIDER_RECONCILIATION_RECENT_INTERVAL_MS: 'abc',
    PROVIDER_RECONCILIATION_FULL_INTERVAL_MS: 'abc',
    PROVIDER_RECONCILIATION_RECENT_LIMIT: 'abc',
    ARR_BRIDGE_PORT: 'abc',
    STREMIO_ADDON_PORT: 'abc',
    REPAIR_MAX_ATTEMPTS: 'abc',
    PREEMPTIVE_REPAIR_STALL_MIN: 'abc',
    CLOUD_LINKS_PORT: 'abc',
  };

  const defaults: [string, number][] = [
    ['providerReconciliationRecentIntervalMs', 900000],
    ['providerReconciliationFullIntervalMs', 21600000],
    ['providerReconciliationRecentLimit', 30],
    ['arrBridgePort', 8282],
    ['stremioAddonPort', 7000],
    ['repairMaxAttempts', 3],
    ['preemptiveRepairStallMinutes', 30],
    ['cloudLinksBridgePort', 9121],
  ];

  test('malformed env values fall back to the default instead of NaN', async () => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(malformed)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const { config } = await import('../../../src/core/config');
      for (const [key, fallback] of defaults) {
        const value = (config as any)[key];
        expect(Number.isFinite(value), `${key} should be finite, got ${value}`).toBe(true);
        expect(value, `${key} should be the default ${fallback}`).toBe(fallback);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
