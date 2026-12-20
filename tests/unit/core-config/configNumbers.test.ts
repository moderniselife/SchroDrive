/**
 * Unit tests for numeric env parsing in src/core/config.ts
 *
 * Every numeric config value must go through asNumber() so a malformed env
 * value (e.g. REPAIR_MAX_ATTEMPTS=abc) falls back to the default instead of
 * becoming NaN. `config` is a module-level singleton read once at import, so
 * we test the asNumber() mechanism directly and assert the previously-broken
 * fields are finite numbers at their defaults (the values seen when the env
 * vars are unset).
 *
 * Run: bun test tests/unit/core-config/configNumbers.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { config } from '../../../src/core/config';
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

describe('numeric config values (asNumber regression)', () => {
  // These fields previously used raw Number(process.env.X || default), which
  // produced NaN for a malformed env value. They must now be finite numbers.
  const fields: [string, number][] = [
    ['providerReconciliationRecentIntervalMs', 900000],
    ['providerReconciliationFullIntervalMs', 21600000],
    ['providerReconciliationRecentLimit', 30],
    ['arrBridgePort', 8282],
    ['stremioAddonPort', 7000],
    ['repairMaxAttempts', 3],
    ['preemptiveRepairStallMinutes', 30],
    ['cloudLinksBridgePort', 9121],
  ];

  for (const [key, fallback] of fields) {
    test(`${key} is a finite number at its default`, () => {
      const value = (config as any)[key];
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBe(fallback);
    });
  }
});
