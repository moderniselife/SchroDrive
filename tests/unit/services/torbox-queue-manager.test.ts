/** The queue manager for TorBox: who goes out, who comes in. */

import { describe, expect, test } from 'bun:test';
import { manageQueue, planQueue, type Running, type Waiting } from '../../../src/services/torboxQueue';

const T0 = Date.parse('2026-12-24T06:00:00Z');
const MIN = 60_000;
const run = (hash: string, o: Partial<Running> = {}): Running => ({ id: 1, hash, name: hash, active: true, seeds: 0, progress: 0, download_speed: 0, download_finished: false, created_at: new Date(T0).toISOString(), ...o });
const wait = (hash: string, o: Partial<Waiting> = {}): Waiting => ({ id: 2, hash, name: `Name ${hash}`, created_at: new Date(T0).toISOString(), ...o });
const names = (l: { hash: string }[]) => l.map((t) => t.hash);
const at = (min: number, slots = 3) => ({ slots, patience: 20, starts: 40, now: T0 + min * MIN });

describe('planQueue', () => {
  test('one nobody seeds is out after its time, and the next comes in', () => {
    const seen = new Map();
    const all = [run('dead'), run('good', { seeds: 3 })];
    expect(planQueue(all, [], seen, at(19)).drop).toEqual([]);
    const p = planQueue(all, [wait('next'), wait('later', { created_at: new Date(T0 + MIN).toISOString() }), wait('last', { created_at: new Date(T0 + 2 * MIN).toISOString() })], seen, at(21));
    expect(names(p.drop)).toEqual(['dead']);
    expect(names(p.start)).toEqual(['next', 'later']);
  });

  test('a slow one with a seeder is never touched', () => {
    const seen = new Map();
    for (let m = 0; m < 600; m += 2) {
      const p = planQueue([run('slow', { seeds: 1 })], [], seen, at(m));
      expect([...p.drop, ...p.requeue]).toEqual([]);
    }
  });

  test('one that stopped goes to the back once, and is out the second time', () => {
    const seen = new Map();
    planQueue([run('a', { seeds: 1, progress: 0.01 })], [], seen, at(0));
    const stopped = run('a', { progress: 0.01 });
    expect(names(planQueue([stopped], [], seen, at(22)).requeue)).toEqual(['a']);
    planQueue([], [wait('a')], seen, at(24, 0)); // waits in the queue
    const back = run('a', { created_at: new Date(T0 + 300 * MIN).toISOString() });
    expect(planQueue([back], [], seen, at(302)).drop).toEqual([]);
    expect(names(planQueue([back], [], seen, at(322)).drop)).toEqual(['a']);
  });

  test('one that is well on its way gets two hours', () => {
    const seen = new Map();
    const t = run('film', { progress: 0.9 });
    planQueue([t], [], seen, at(0));
    expect(planQueue([t], [], seen, at(60)).requeue).toEqual([]);
    expect(names(planQueue([t], [], seen, at(121)).requeue)).toEqual(['film']);
  });

  test('finished ones hold no slot, copies leave the queue, bare hashes come last', () => {
    const done = run('done', { download_finished: true, active: false, progress: 1 });
    const p = planQueue([done], [wait('hash', { name: 'a'.repeat(40) }), wait('done'), wait('unknown', { name: 'Unknown Torrent Name' }), wait('named', { created_at: new Date(T0 + 9 * MIN).toISOString() })], new Map(), at(0));
    expect(names(p.twice)).toEqual(['done']);
    expect(names(p.start)).toEqual(['named', 'hash', 'unknown']);
  });

  test('never more than are allowed', () => {
    const queue = Array.from({ length: 20 }, (_, i) => wait(`q${i}`));
    expect(planQueue([run('x', { seeds: 1 })], queue, new Map(), at(0)).start.length).toBe(2);
    expect(planQueue([], queue, new Map(), { ...at(0, 10), starts: 0 }).start).toEqual([]);
  });
});

test('a round does what was decided, and stops asking when TorBox has no slot', async () => {
  const calls: string[] = [];
  const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await manageQueue({
    isRateLimited: () => false,
    queueState: async () => ({ all: [run('dead', { id: 5, created_at: old })], queue: [wait('a', { id: 6 }), wait('b', { id: 7 })], slots: 3 }),
    deleteTorrent: async (id) => { calls.push(`delete ${id}`); },
    requeue: async () => { calls.push('requeue'); },
    dropWaiting: async () => { calls.push('drop'); },
    startWaiting: async (id) => { calls.push(`start ${id}`); throw new Error('You have reached your active download limit.'); },
  });
  expect(calls).toEqual(['delete 5', 'start 6']);
});
