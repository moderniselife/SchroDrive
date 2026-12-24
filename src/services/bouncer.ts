/**
 * SchroDrive — Out with downloads that get nowhere, on every debrid service
 *
 * A torrent nobody seeds stays on a debrid service until someone removes it, and whoever asked for
 * it keeps waiting. With DEBRID_BOUNCER=true, every two minutes the ones that get nothing are
 * removed, so another release can be tried. TorBox, which has a queue as well, is looked after by
 * `torboxQueue`.
 *
 * @module services/bouncer
 */

import { config } from '../core/config';
import { nonOverlapping } from '../core/utils';
import { registry, type DebridProvider, type TorrentInfo } from '../providers';
import { handOver } from './localFallback';
import { seedersIn, speedIn } from './progressFeed';

const LOG = '[bouncer]';
const EVERY_MS = 120_000;
const MINUTE = 60_000;

/** The service's own work or its own waiting line: nothing the torrent can help. */
const NOT_ITS_TURN = /queue|wait|pause|compress|upload|process|select|mov(e|ing)|seed|finish|complet|ready|done/i;

interface Seen { progress: number; since: number }

export type Stuck = TorrentInfo & { why: string; seeders: number | null };

const keyOf = (t: TorrentInfo) => String(t.raw?.hash || t.raw?.hashString || t.id).toLowerCase();

/**
 * The torrents that got nothing for too long. `seen` is what earlier rounds remembered, and is
 * updated. `patience` minutes when the service says there are no seeders; three times as long when
 * it doesn't say; six times for one that has part of its files.
 */
export function findStuck(list: TorrentInfo[], seen: Map<string, Seen>, patience: number, now: number): Stuck[] {
  const out: Stuck[] = [];
  const here = new Set<string>();
  for (const t of list) {
    if (t.progress >= 100 || NOT_ITS_TURN.test(t.status)) continue;
    const key = keyOf(t);
    here.add(key);
    const seeders = seedersIn(t.raw);
    const old = seen.get(key);
    if (!old || (seeders ?? 0) > 0 || speedIn(t.raw) > 0 || t.progress > old.progress) {
      seen.set(key, { progress: t.progress, since: now });
      continue;
    }
    old.progress = t.progress; // less than before: it was started over, which is no progress
    const limit = patience * (t.progress > 0 ? 6 : seeders === null ? 3 : 1);
    if (now - old.since < limit * MINUTE) continue;
    out.push({ ...t, seeders, why: seeders === null ? `nothing in ${limit} minutes` : `no seeders in ${limit} minutes` });
  }
  for (const key of seen.keys()) if (!here.has(key)) seen.delete(key);
  return out;
}

const seen = new Map<string, Map<string, Seen>>();

/** One round on one service. */
export async function bounce(p: Pick<DebridProvider, 'id' | 'displayName' | 'isRateLimited' | 'isTorrentDead' | 'listTorrents' | 'deleteTorrent'>, now = Date.now()): Promise<void> {
  if (p.isRateLimited()) return;
  const list = await p.listTorrents();
  // Rate limited halfway, it answers with an old list: decide nothing on that
  if (p.isRateLimited()) return;
  let mine = seen.get(p.id);
  if (!mine) seen.set(p.id, mine = new Map());
  // Ones with an error are the dead scanner's, which looks for a replacement
  for (const t of findStuck(list.filter((t) => !p.isTorrentDead(t)), mine, config.bouncerPatienceMinutes, now)) {
    try {
      await p.deleteTorrent(t.id);
      mine.delete(keyOf(t));
      console.log(`${LOG} removed from ${p.displayName}, ${t.why}: ${t.name}`);
      // Where nobody seeds it, our own client wouldn't find anyone either
      if (t.seeders === null) handOver(keyOf(t), p.id);
    } catch (err: any) {
      console.warn(`${LOG} could not remove ${t.name} from ${p.displayName}: ${err?.message}`);
      if (p.isRateLimited()) return;
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startBouncer(): void {
  if (!config.debridBouncer || timer) return;
  console.log(`${LOG} on: out after ${config.bouncerPatienceMinutes} minutes without a seeder or a byte`);
  timer = setInterval(nonOverlapping(async () => {
    for (const p of registry.enabled()) {
      if (p.id === 'torbox' || !p.isConfigured()) continue;
      await bounce(p).catch((err) => console.warn(`${LOG} ${p.displayName}: ${err?.message}`));
    }
  }), EVERY_MS);
}
