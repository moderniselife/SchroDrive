/**
 * SchroDrive — Moving over from Deluge
 *
 * Reads Deluge's config folder and hands its finished torrents to our own client, which seeds the
 * files where they already are. Nothing in Deluge's folder is changed.
 *
 * Deluge's list (torrents.state) is a Python pickle, which can run code when opened, so it is left
 * alone: torrents.fastresume beside it is plain data and holds everything needed.
 *
 * @module services/delugeImport
 */

import fs from 'fs/promises';
import path from 'path';
import { decode, readTorrentFile, text, withTrackers, type Value } from '../core/torrentFile';
import { LocalTorrentsError, addLocal, listLocal } from './localTorrents';

const LOG = '[deluge-import]';

export interface ImportOptions {
  /** Deluge's config folder, as SchroDrive sees it. */
  config: string;
  /** When Deluge knows its files under another path (it runs in its own container): that path… */
  from?: string;
  /** …and the same folder as SchroDrive sees it. */
  to?: string;
  /** Go ahead although Deluge seems to be running. */
  force?: boolean;
}

export interface ImportResult {
  hash: string;
  name: string;
  size: number;
  private: boolean;
  /** ready: a dry run would import it. already: we have it. */
  result: 'ready' | 'imported' | 'already' | 'unfinished' | 'missing' | 'failed';
  reason?: string;
}

export interface ImportStatus {
  running: boolean;
  total: number;
  results: ImportResult[];
  error?: string;
}

const isFile = async (p: string, size: number) => {
  const st = await fs.stat(p).catch(() => null);
  return Boolean(st?.isFile() && st.size === size);
};
const num = (v: Value | undefined) => (typeof v === 'number' && v > 0 ? v : 0);

/** The Label plugin's labels. Deluge writes two JSON objects one after the other. */
async function labels(config: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(path.join(config, 'label.conf'), 'utf8');
    const second = raw.indexOf('{', raw.indexOf('}'));
    return JSON.parse(raw.slice(second)).torrent_labels || {};
  } catch { return {}; }
}

async function resumeData(config: string): Promise<Map<string, Value>> {
  for (const name of ['torrents.fastresume', 'torrents.fastresume.bak']) {
    const raw = await fs.readFile(path.join(config, 'state', name)).catch(() => null);
    if (!raw) continue;
    try {
      const { root } = decode(raw);
      if (root instanceof Map) return root;
    } catch { /* damaged: try the backup */ }
  }
  throw new LocalTorrentsError(`No Deluge torrents found in ${config}. It should hold a "state" folder with torrents.fastresume in it`, 400);
}

/** `p` as SchroDrive sees it. */
export function mapPath(p: string, from = '', to = ''): string {
  if (!from || !to) return p;
  const rel = path.relative(from, p);
  return rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? p : path.join(to, rel);
}

/** Imports (or, on a dry run, only checks) every torrent Deluge has. */
export async function importDeluge(o: ImportOptions & { dryRun?: boolean }, progress?: (total: number, r?: ImportResult) => void): Promise<ImportResult[]> {
  const resume = await resumeData(o.config);
  // Deluge deletes this file when it stops. Two clients seeding one torrent confuses trackers,
  // and Deluge only writes its latest totals when it stops
  if (!o.dryRun && !o.force && (await fs.stat(path.join(o.config, 'deluged.pid')).catch(() => null))) {
    throw new LocalTorrentsError('Deluge is still running. Stop it first, so its totals are saved and nothing is seeded twice', 409);
  }
  const have = new Set((await listLocal()).map((t) => t.hash.toLowerCase()));
  const tags = await labels(o.config);
  progress?.(resume.size);
  const results: ImportResult[] = [];
  for (const [key, value] of resume) {
    const r = await importOne(key.toLowerCase(), value, o, have, tags);
    results.push(r);
    progress?.(resume.size, r);
  }
  return results;
}

async function importOne(hash: string, value: Value, o: ImportOptions & { dryRun?: boolean }, have: Set<string>, tags: Record<string, string>): Promise<ImportResult> {
  const r: ImportResult = { hash, name: hash, size: 0, private: false, result: 'failed' };
  const end = (result: ImportResult['result'], reason?: string): ImportResult => ({ ...r, result, ...(reason ? { reason } : {}) });
  try {
    if (!/^[a-f0-9]{40}$/.test(hash)) return end('failed', 'Only v1 torrents are supported');
    const data = Buffer.isBuffer(value) ? decode(value).root : value;
    if (!(data instanceof Map)) return end('failed', "Deluge's record of it is damaged");
    r.name = text(data.get('name')) || hash;
    if (have.has(hash)) return end('already');

    const raw = await fs.readFile(path.join(o.config, 'state', `${hash}.torrent`)).catch(() => null);
    if (!raw) return end('failed', 'Deluge has no .torrent file for it');
    const t = readTorrentFile(raw);
    if (t.hash.toLowerCase() !== hash) return end('failed', 'Its .torrent file is for another torrent');
    r.size = t.files.reduce((n, f) => n + (f.padding ? 0 : f.size), 0);
    r.private = t.private;
    if (!num(data.get('completed_time'))) return end('unfinished', 'Still downloading in Deluge');

    // Where each file is. Deluge lists all of them once any was renamed
    const mapped = data.get('mapped_files');
    const priorities = data.get('file_priority');
    const folder = mapPath(text(data.get('save_path')), o.from, o.to);
    const names = t.files.map((f, i) => (Array.isArray(mapped) && text(mapped[i])) || f.path);
    const files: Array<string | null> = [];
    for (const [i, f] of t.files.entries()) {
      const at = path.resolve(folder, names[i]);
      if (f.padding) files.push(null);
      else if (await isFile(at, f.size)) files.push(at);
      else if (Array.isArray(priorities) && priorities[i] === 0) files.push(null); // skipped on purpose
      else return end('missing', `Can't find ${at} in full`);
    }
    if (!files.some(Boolean)) return end('missing', 'None of its files were downloaded');
    if (o.dryRun) return end('ready');

    // Trackers can be edited in Deluge, a new passkey for one, so its list wins over the file's
    const tiers = data.get('trackers');
    const trackers = Array.isArray(tiers) ? tiers.flatMap((x) => (Array.isArray(x) ? x.map(text) : [])).filter(Boolean) : [];
    const top = new Set(names.map((n) => n.split('/')[0]));
    await addLocal(trackers.length > 0 ? withTrackers(t, trackers) : raw, {
      name: r.name,
      category: tags[hash] || '',
      // Paused by a person. Deluge also pauses what is waiting in its queue, but leaves that "managed"
      paused: data.get('paused') === 1 && data.get('auto_managed') !== 1,
      existing: {
        files,
        path: top.size === 1 && !path.isAbsolute(names[0]) ? path.join(folder, [...top][0]) : folder,
        uploaded: num(data.get('total_uploaded')),
        downloaded: num(data.get('total_downloaded')),
        seeded_secs: num(data.get('seeding_time')),
        added_at: num(data.get('added_time')) || undefined,
        completed_at: num(data.get('completed_time')) || undefined,
      },
    });
    return end('imported');
  } catch (err: any) {
    return end('failed', err?.message || String(err));
  }
}

let current: ImportStatus | null = null;

export const delugeImportStatus = (): ImportStatus | null => current;

/** Runs an import in the background. Answers once it has begun, or fails if it can't. */
export function startDelugeImport(o: ImportOptions): Promise<ImportStatus> {
  if (current?.running) return Promise.reject(new LocalTorrentsError('An import is already running', 409));
  const status: ImportStatus = { running: true, total: 0, results: [] };
  const before = current;
  current = status;
  return new Promise((resolve, reject) => {
    importDeluge(o, (total, r) => {
      status.total = total;
      if (r) status.results.push(r);
      else resolve(status);
    }).then(() => {
      const n = status.results.filter((r) => r.result === 'imported').length;
      console.log(`${LOG} Imported ${n} of ${status.total} torrents from Deluge`);
    }).catch((err) => {
      status.error = err.message;
      if (status.total === 0) current = before;
      reject(err);
    }).finally(() => { status.running = false; });
  });
}
