/**
 * Unit tests for numeric env parsing in src/core/config.ts
 *
 * Every numeric config value must go through asNumber() so a malformed env
 * value (e.g. REPAIR_MAX_ATTEMPTS=abc) falls back to the default instead of
 * becoming NaN.
 *
 * The config-level test loads config in a process of its own with malformed
 * values set: with the old code (raw Number(process.env.X || default)) they
 * would be NaN, which it rejects.
 *
 * Run: bun test tests/unit/core-config/configNumbers.test.ts
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import path from 'path';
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

  test('malformed env values fall back to the default instead of NaN', () => {
    // In a process of its own: here the config is already loaded, and other test files change it
    const code = `import { config } from ${JSON.stringify(path.resolve(__dirname, '../../../src/core/config'))};
      console.log('RESULT' + JSON.stringify(${JSON.stringify(defaults.map(([k]) => k))}.map((k) => [k, config[k]])));`;
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, ...malformed }, encoding: 'utf8' });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
    // NaN would come back as null
    expect(JSON.parse(line?.slice(6) ?? 'null'), r.stderr).toEqual(defaults);
  });
});
