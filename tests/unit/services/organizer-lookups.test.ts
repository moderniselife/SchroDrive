import { afterEach, describe, expect, test } from 'bun:test';
import { cachedMeta, resetOrganizerLookups } from '../../../src/services/organizer';

afterEach(() => resetOrganizerLookups());
const uniq = () => `Title ${Date.now()} ${Math.random()}`;

describe('organizer title lookups', () => {
  test('each title is looked up once, however many files share it', async () => {
    let calls = 0;
    const t = uniq();
    const lookup = async () => { calls++; return { confirmedType: 'tv' as const, canonicalTitle: 'Bluey', canonicalYear: 2018 }; };
    for (let i = 0; i < 50; i++) expect((await cachedMeta('tv', t, 2018, lookup)).canonicalTitle).toBe('Bluey');
    expect(calls).toBe(1);
  });

  test('the answer survives a restart', async () => {
    const t = uniq();
    await cachedMeta('movie', t, undefined, async () => ({ canonicalTitle: 'Up', canonicalYear: 2009 }));
    resetOrganizerLookups();
    let calls = 0;
    expect((await cachedMeta('movie', t, undefined, async () => { calls++; return {}; })).canonicalTitle).toBe('Up');
    expect(calls).toBe(0);
  });

  test('a failed lookup is not remembered', async () => {
    const t = uniq();
    expect(await cachedMeta('movie', t, 1, async () => { throw new Error('ETIMEDOUT'); })).toEqual({});
    expect((await cachedMeta('movie', t, 1, async () => ({ canonicalTitle: 'Found' }))).canonicalTitle).toBe('Found');
  });
});
