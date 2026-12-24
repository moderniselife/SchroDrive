/**
 * SchroDrive — How many people really seed a torrent
 *
 * The number an indexer shows can be months old. This asks large public trackers instead (a
 * "scrape", BEP 15): it says which torrent, and gets the numbers of seeders and downloaders. It
 * doesn't join the torrent, so nobody sees us as a peer, but the trackers do see our address.
 * Off unless CHECK_SEEDERS=true. A private tracker's torrent is never asked about.
 *
 * @module services/seeders
 */

import { randomBytes } from 'crypto';
import dgram from 'dgram';
import { config } from '../core/config';
import { readTorrentFile } from '../core/torrentFile';
import { isIndexerLink, resolveIndexerLink } from '../indexers/download';

const TRACKERS = ['tracker.opentrackr.org:1337', 'open.stealth.si:80', 'tracker.torrent.eu.org:451', 'exodus.desync.com:6969', 'open.demonii.com:1337', 'explodie.org:6969', 'tracker.dler.org:6969'];
/** Fewer answers than this and "nobody" could be bad luck. */
const ENOUGH = 3;
const ANSWER_MS = 4_000;
const RESOLVE_MS = 25_000;
const AT_ONCE = 6;
const KEEP_MS = 10 * 60_000;
export const MAX_LINKS = 40;

interface Target { hash: string; trackers: string[] }
interface Count { seeders: number | null; at: number }

/** Asks one tracker about up to 70 torrents. Null when it doesn't answer. */
export function scrape(tracker: string, hashes: string[], timeoutMs = ANSWER_MS): Promise<Map<string, number> | null> {
  const at = tracker.lastIndexOf(':');
  const [host, port] = [tracker.slice(0, at), Number(tracker.slice(at + 1))];
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const id = randomBytes(4);
    let done = false;
    const end = (r: Map<string, number> | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* never opened */ }
      resolve(r);
    };
    const timer = setTimeout(() => end(null), timeoutMs);
    socket.on('error', () => end(null));
    socket.on('message', (m) => {
      if (m.length < 8 || !m.subarray(4, 8).equals(id)) return;
      const action = m.readUInt32BE(0);
      if (action === 0 && m.length >= 16) {
        const head = Buffer.alloc(16);
        m.copy(head, 0, 8, 16);
        head.writeUInt32BE(2, 8);
        id.copy(head, 12);
        socket.send(Buffer.concat([head, ...hashes.map((h) => Buffer.from(h, 'hex'))]), (err) => { if (err) end(null); });
      } else if (action === 2 && m.length >= 8 + 12 * hashes.length) {
        end(new Map(hashes.map((h, i) => [h, m.readUInt32BE(8 + 12 * i)])));
      } else end(null);
    });
    socket.connect(port, host, (err?: Error) => {
      if (err) return end(null);
      const hello = Buffer.alloc(16);
      hello.writeBigUInt64BE(0x41727101980n, 0);
      id.copy(hello, 12);
      socket.send(hello, (e) => { if (e) end(null); });
    });
  });
}

/**
 * What the trackers' answers come down to: the highest count, 0 when enough of them know of
 * nobody, or null when that can't be said. A torrent that only names other trackers can have its
 * seeders there.
 */
export function verdict(t: Target, answers: { tracker: string; seeders: number }[]): number | null {
  const most = Math.max(0, ...answers.map((a) => a.seeders));
  if (most > 0) return most;
  const own = !t.trackers.length || t.trackers.some((x) => answers.some((a) => x === a.tracker));
  return own && answers.length >= ENOUGH ? 0 : null;
}

const trackerName = (url: string): string | null => {
  try { const u = new URL(url.replace(/^udp:/i, 'http:')); return `${u.hostname}:${u.port || 80}`.toLowerCase(); } catch { return null; }
};
const named = (urls: string[]) => urls.map(trackerName).filter((x): x is string => x !== null);

/** The torrent behind a magnet. Null when there is no usable hash in it. */
export function fromMagnet(magnet: string): Target | null {
  const hash = /btih:([a-f0-9]{40})(?![a-z0-9])/i.exec(magnet)?.[1]?.toLowerCase();
  return hash ? { hash, trackers: named(new URL(magnet).searchParams.getAll('tr')) } : null;
}

const targets = new Map<string, Target | null>();
const counts = new Map<string, Count>();

async function target(link: string): Promise<Target | null> {
  if (link.startsWith('magnet:')) return fromMagnet(link);
  if (targets.has(link)) return targets.get(link)!;
  if (!isIndexerLink(link)) return null;
  const got = await resolveIndexerLink(link);
  let t: Target | null = null;
  if (!got.private) {
    if ('magnet' in got) t = fromMagnet(got.magnet);
    else {
      const file = readTorrentFile(got.torrent);
      if (!file.private) t = { hash: file.hash.toLowerCase(), trackers: named(file.trackers) };
    }
  }
  if (targets.size > 5000) targets.clear();
  targets.set(link, t);
  return t;
}

/** Real seeder counts for search results, by their link, in order. Null: not known. */
export async function realSeeders(links: string[], ask: typeof scrape = scrape, now = Date.now()): Promise<(number | null)[]> {
  const found: (Target | null)[] = links.map(() => null);
  const queue = links.map((link, i) => ({ link, i }));
  const deadline = new Promise<void>((r) => setTimeout(r, RESOLVE_MS).unref());
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { link, i } = job;
      try { found[i] = await target(link); } catch { /* its site doesn't answer: not known */ }
    }
  };
  await Promise.race([Promise.all(Array.from({ length: AT_ONCE }, worker)), deadline]);
  queue.length = 0;
  const known = [...found];
  const open = [...new Map(known.filter((t): t is Target => !!t && now - (counts.get(t.hash)?.at ?? 0) > KEEP_MS).map((t) => [t.hash, t])).values()].slice(0, 70);
  if (open.length) {
    const answers = await Promise.all(TRACKERS.map(async (tracker) => ({ tracker, by: await ask(tracker, open.map((t) => t.hash)) })));
    if (counts.size > 5000) counts.clear();
    for (const t of open) {
      const heard = answers.flatMap(({ tracker, by }) => (by?.has(t.hash) ? [{ tracker, seeders: by.get(t.hash)! }] : []));
      counts.set(t.hash, { seeders: verdict(t, heard), at: now });
    }
  }
  return known.map((t) => (t ? counts.get(t.hash)?.seeders ?? null : null));
}

export const seederCheckOn = () => config.checkSeeders;
