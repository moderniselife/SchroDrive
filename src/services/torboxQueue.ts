/**
 * SchroDrive — TorBox's queue, kept flowing
 *
 * TorBox runs a few torrents at a time and keeps the rest in a queue. Torrents nobody seeds hold
 * a slot for as long as they are left there, and the queue doesn't always move by itself. With
 * TORBOX_QUEUE_MANAGER=true this does what a bouncer would, every two minutes: whoever isn't
 * getting anywhere goes out, and the next in line comes in.
 *
 * @module services/torboxQueue
 */

import { config } from '../core/config';
import { nonOverlapping } from '../core/utils';
import { noSlot, type TorBoxProvider } from '../providers/torbox';

const LOG = '[torbox-queue]';
const EVERY_MS = 120_000;
const MINUTE = 60_000;
/** TorBox allows 60 adds an hour, and other things add torrents too. */
const STARTS_AN_HOUR = 40;

/** What TorBox says about a torrent on the account. */
export interface Running {
  id: number; hash: string; name: string; active: boolean; seeds: number; progress: number; download_speed: number; download_finished: boolean; created_at: string;
}
export interface Waiting { id: number; hash: string; name: string; created_at: string }

/** What is remembered about a torrent that has been in a slot. */
interface Seen {
  progress: number;
  /** When it last got somewhere; 0 while it isn't in a slot. */
  since: number;
  /** It had a seeder or got something. */
  alive: boolean;
  /** It was sent to the back once already. */
  again: boolean;
}

const nameless = (n: string) => !n || /^unknown/i.test(n) || /^[a-f0-9]{40}$/i.test(n);
const hashOf = (t: { hash: string }) => String(t.hash || '').toLowerCase();

export interface Plan {
  /** Never got anything and nobody seeds them: removed. */
  drop: Running[];
  /** Did get something, or had a seeder: back to the end of the queue, once. */
  requeue: Running[];
  /** In the queue, but on the account already. */
  twice: Waiting[];
  /** Next in line. */
  start: Waiting[];
}

/**
 * Decides who goes out and who comes in. `seen` is what earlier rounds remembered, and is updated.
 * A torrent is stuck when for `patience` minutes nobody seeded it and it got nothing.
 */
export function planQueue(all: Running[], queue: Waiting[], seen: Map<string, Seen>, o: { slots: number; patience: number; starts: number; now: number }): Plan {
  const running = all.filter((t) => t.active && !t.download_finished);
  const plan: Plan = { drop: [], requeue: [], twice: [], start: [] };
  const slots = new Set(running.map(hashOf));
  for (const [key, s] of seen) {
    if (slots.has(key)) continue;
    // One that was sent to the back is remembered, so it gets only one more turn
    if (s.again) s.since = 0;
    else seen.delete(key);
  }
  for (const t of running) {
    const key = hashOf(t);
    const moving = t.seeds > 0 || t.download_speed > 0;
    const old = seen.get(key);
    if (!old || old.since === 0) {
      // How long an empty one has been in its slot is known; one with something in it starts from now
      const added = Date.parse(t.created_at);
      const since = moving || t.progress > 0 || !Number.isFinite(added) ? o.now : Math.min(added, o.now);
      seen.set(key, { progress: t.progress, since, alive: moving || t.progress > 0, again: old?.again ?? false });
    } else {
      if (moving || t.progress !== old.progress) old.since = o.now;
      old.progress = t.progress;
      old.alive ||= moving || t.progress > 0;
    }
    const s = seen.get(key)!;
    // One that is well on its way loses more by being thrown out, so it gets longer
    const patience = o.patience * MINUTE * (t.progress >= 0.05 ? 6 : 1);
    if (o.now - s.since < patience) continue;
    if (s.alive && !s.again) {
      seen.set(key, { progress: 0, since: 0, alive: false, again: true });
      plan.requeue.push(t);
    } else {
      seen.delete(key);
      plan.drop.push(t);
    }
  }
  const here = new Set(all.map(hashOf));
  const out = new Set([...plan.drop, ...plan.requeue].map(hashOf));
  plan.twice = queue.filter((q) => here.has(hashOf(q)) && !out.has(hashOf(q)));
  const free = o.slots - running.length + out.size;
  plan.start = queue
    .filter((q) => !here.has(hashOf(q)))
    // Ones with a name first: a bare hash is a leftover repair that rarely finds anyone
    .sort((a, b) => Number(nameless(a.name)) - Number(nameless(b.name)) || Date.parse(a.created_at) - Date.parse(b.created_at))
    .slice(0, Math.max(0, Math.min(free, o.starts)));
  return plan;
}

const seen = new Map<string, Seen>();
let started: number[] = [];

/** One round. */
export async function manageQueue(tb: Pick<TorBoxProvider, 'isRateLimited' | 'queueState' | 'startWaiting' | 'dropWaiting' | 'deleteTorrent' | 'requeue'>, now = Date.now()): Promise<void> {
  if (tb.isRateLimited()) return;
  const { all, queue, slots } = await tb.queueState();
  started = started.filter((t) => now - t < 60 * MINUTE);
  const plan = planQueue(all, queue, seen, { slots: config.torboxSlots || slots, patience: config.torboxQueuePatienceMinutes, starts: STARTS_AN_HOUR - started.length, now });
  const round = async (what: string, list: { name: string; hash: string }[], work: (t: any) => Promise<unknown>) => {
    let done = 0;
    for (const t of list) {
      try {
        await work(t);
        done++;
        console.log(`${LOG} ${what}: ${t.name || t.hash}`);
      } catch (err: any) {
        console.warn(`${LOG} not ${what}: ${t.name || t.hash}: ${err?.message}`);
        if (tb.isRateLimited() || noSlot(err)) break;
      }
    }
    return done;
  };
  await round('removed, nobody seeds it', plan.drop, (t) => tb.deleteTorrent(String(t.id)));
  await round('sent to the back, it stopped moving', plan.requeue, (t) => tb.requeue(t));
  await round('removed from the queue, it is here already', plan.twice.slice(0, 20), (t) => tb.dropWaiting(t.id));
  await round('started', plan.start, async (t) => { await tb.startWaiting(t.id); started.push(now); });
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startTorboxQueue(tb: TorBoxProvider): void {
  if (!config.torboxQueueManager || timer || !tb.isConfigured()) return;
  console.log(`${LOG} on: out after ${config.torboxQueuePatienceMinutes} minutes without a seeder or a byte`);
  timer = setInterval(nonOverlapping(() => manageQueue(tb).catch((err) => console.warn(`${LOG} ${err?.message}`))), EVERY_MS);
}
