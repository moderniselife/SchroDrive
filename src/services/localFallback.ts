/**
 * SchroDrive — Debrid first, local when it's stuck
 *
 * Remembers what was handed to debrid. When a torrent sits there for LOCAL_FALLBACK_MINUTES
 * without getting any further, it is downloaded locally instead.
 *
 * @module services/localFallback
 */

import { config } from '../core/config';
import { getDb } from '../core/db';
import { nonOverlapping } from '../core/utils';
import type { DebridProvider } from '../providers';
import { addLocal, localTorrentsOn } from './localTorrents';

const LOG = '[local-fallback]';
const CHECK_EVERY_MS = 60_000;
const DONE = new Set(['downloaded', 'seeding', 'finished', 'cached', 'completed']);

interface Submission { provider: string; id: string }
interface Row { hash: string; magnet: string; name: string | null; submissions: string; progress: number }

export const fallbackOn = () => localTorrentsOn() && config.localFallbackMinutes > 0;

/** Starts watching a torrent that debrid accepted. */
export function watchDebrid(hash: string, magnet: string, name: string | undefined, submissions: Submission[]): void {
  if (!fallbackOn() || submissions.length === 0) return;
  try {
    getDb().prepare(`INSERT OR REPLACE INTO local_fallback (hash, magnet, name, submissions, progress, check_at)
      VALUES (?, ?, ?, ?, 0, ?)`)
      .run(hash.toUpperCase(), magnet, name ?? null, JSON.stringify(submissions), Date.now() + config.localFallbackMinutes * 60_000);
  } catch (err: any) {
    console.warn(`${LOG} Could not watch ${hash.slice(0, 8)}: ${err?.message}`);
  }
}

export function forgetDebrid(hash: string): void {
  try { getDb().prepare('DELETE FROM local_fallback WHERE hash = ?').run(hash.toUpperCase()); } catch { /* nothing to forget */ }
}

/** A service it was handed to gave up on it. With no other left, it is downloaded locally next. */
export function handOver(hash: string, provider: string, now = Date.now()): void {
  if (!fallbackOn()) return;
  try {
    const row = getDb().prepare('SELECT submissions FROM local_fallback WHERE hash = ?').get(hash.toUpperCase()) as { submissions: string } | null | undefined;
    if (!row) return;
    const left = (JSON.parse(row.submissions) as Submission[]).filter((s) => s.provider !== provider);
    getDb().prepare('UPDATE local_fallback SET submissions = ?, check_at = CASE WHEN ? THEN ? ELSE check_at END WHERE hash = ?')
      .run(JSON.stringify(left), left.length ? 0 : 1, now, hash.toUpperCase());
  } catch (err: any) {
    console.warn(`${LOG} Could not hand over ${hash.slice(0, 8)}: ${err?.message}`);
  }
}

interface Verdict { kind: 'done' | 'gone' | 'unknown' | 'waiting'; progress: number }

/** Where a torrent stands on the services it was handed to. */
export async function debridVerdict(submissions: Submission[], provider: (id: string) => DebridProvider | undefined): Promise<Verdict> {
  // Every service gave up on it
  if (submissions.length === 0) return { kind: 'waiting', progress: 0 };
  let progress = -1;
  let unknown = false;
  for (const s of submissions) {
    const p = provider(s.provider);
    if (!p) continue;
    try {
      if (p.isRateLimited()) { unknown = true; continue; }
      let torrent;
      if (p.getTorrentStatus) {
        const r = await p.getTorrentStatus(s.id);
        if (r.status === 'unknown') { unknown = true; continue; }
        torrent = r.status === 'present' ? r.torrent : undefined;
      } else {
        torrent = (await p.listTorrents()).find((t) => String(t.id) === String(s.id));
        // A plain listing may be partial, so absence proves nothing
        if (!torrent) { unknown = true; continue; }
      }
      if (!torrent) continue;
      if (torrent.progress >= 100 || DONE.has(torrent.status.toLowerCase())) return { kind: 'done', progress: 100 };
      progress = Math.max(progress, torrent.progress);
    } catch { unknown = true; }
  }
  if (progress >= 0 && !unknown) return { kind: 'waiting', progress };
  // Removed everywhere: someone deleted it or it was replaced, so don't bring it back
  return { kind: unknown ? 'unknown' : 'gone', progress: 0 };
}

/** Checks the torrents whose time is up. */
export async function checkStuck(provider: (id: string) => DebridProvider | undefined, now = Date.now()): Promise<void> {
  if (!fallbackOn()) return;
  const db = getDb();
  const rows = db.prepare('SELECT hash, magnet, name, submissions, progress FROM local_fallback WHERE check_at <= ? ORDER BY check_at LIMIT 20').all(now) as Row[];
  const later = (hash: string, minutes: number, progress: number) =>
    db.prepare('UPDATE local_fallback SET check_at = ?, progress = ? WHERE hash = ?').run(now + minutes * 60_000, progress, hash);
  for (const row of rows) {
    const verdict = await debridVerdict(JSON.parse(row.submissions), provider);
    if (verdict.kind === 'done' || verdict.kind === 'gone') { forgetDebrid(row.hash); continue; }
    if (verdict.kind === 'unknown') { later(row.hash, 5, row.progress); continue; }
    if (verdict.progress > row.progress) { later(row.hash, config.localFallbackMinutes, verdict.progress); continue; }
    try {
      await addLocal(row.magnet, { name: row.name ?? undefined });
      forgetDebrid(row.hash);
      console.log(`${LOG} "${row.name || row.hash}" is stuck at ${Math.round(verdict.progress)}% on debrid; downloading it locally`);
    } catch (err: any) {
      console.warn(`${LOG} Could not download "${row.name || row.hash}" locally: ${err?.message}`);
      later(row.hash, 5, row.progress);
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startLocalFallback(provider: (id: string) => DebridProvider | undefined): void {
  if (!fallbackOn() || timer) return;
  timer = setInterval(nonOverlapping(() => checkStuck(provider)), CHECK_EVERY_MS);
}

export function stopLocalFallback(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
