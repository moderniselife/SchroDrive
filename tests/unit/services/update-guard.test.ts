import { afterEach, describe, expect, test } from 'bun:test';
import { checkUpdateSafety, resetUpdateGuard } from '../../../src/services/updateGuard';

afterEach(() => resetUpdateGuard());
const yes = async () => true;
const no = async () => false;

describe('update guard', () => {
  test('allows a restart when nobody is watching and Plex is idle', async () => {
    expect((await checkUpdateSafety(0, no, no)).safe).toBe(true);
  });

  test('holds while someone watches or Plex scans', async () => {
    expect(await checkUpdateSafety(0, yes, no)).toEqual({ safe: false, reason: 'someone is watching' });
    expect((await checkUpdateSafety(0, no, yes)).safe).toBe(false);
  });

  test('lets the update through after waiting 6 hours', async () => {
    expect((await checkUpdateSafety(0, no, yes)).safe).toBe(false);
    expect((await checkUpdateSafety(5 * 3600_000, no, yes)).safe).toBe(false);
    expect((await checkUpdateSafety(6 * 3600_000, no, yes)).safe).toBe(true);
  });

  test('an unreachable Plex does not block updates', async () => {
    const fails = async () => { throw new Error('ECONNREFUSED'); };
    expect((await checkUpdateSafety(0, fails, fails)).safe).toBe(true);
  });
});
