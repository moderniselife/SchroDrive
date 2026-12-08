/**
 * Analysis backfill — Plex knows the running time and codecs of every file.
 *
 * Plex reads a file's details (duration, codecs, streams) when it adds it, but
 * that read fails when the source is slow or briefly down, and Plex never
 * tries again on its own. On a library added over debrid and WebDAV mounts,
 * most items end up never analysed. Those items:
 *
 * - start slowly: before Plex can play or transcode one it has to analyse it
 *   on the spot, which on a source answering in 2–9 s per read adds a whole
 *   extra round of reads (often 20–30 s) before the video starts;
 * - show no running time, and tools that schedule by duration (Tunarr) skip them.
 *
 * This works through them in the background, PLEX_ANALYZE_CONCURRENCY at a
 * time (default 2): it asks Plex to analyse each one and waits until Plex has
 * the duration. Episodes of shows someone has watched go first, then movies,
 * then everything else, newest first. It pauses while anyone is watching,
 * while Plex is scanning and while a mount is down. Items that fail are
 * retried a day later. PLEX_ANALYZE_BACKFILL=off turns it off.
 *
 * Plex's reads go through rclone's cache, so analysing a file also caches its
 * start and end: the next play opens from local disk.
 */
import * as fs from "fs";
import * as path from "path";
import axios from "axios";
import { config } from "../core/config";
import { isAnyMediaServerStreaming, plexScanActivity } from "../integrations/plex";

export const ANALYZE_CONCURRENCY = Number(process.env.PLEX_ANALYZE_CONCURRENCY) || 2;
/** How long to wait for Plex to finish one item before counting it as failed. */
export const ANALYZE_TIMEOUT_MS = Number(process.env.PLEX_ANALYZE_TIMEOUT_MS) || 5 * 60_000;
const RETRY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
const POLL_MS = 4000;

export function backfillEnabled(value = process.env.PLEX_ANALYZE_BACKFILL): boolean {
  return !/^(off|false|0|no)$/i.test(String(value ?? "on").trim());
}

/** An item Plex hasn't analysed: it has a file, but no version has a running time. */
export function needsAnalysis(m: any): boolean {
  const media: any[] = Array.isArray(m?.Media) ? m.Media : [];
  if (!media.some((x) => Array.isArray(x?.Part) && x.Part.some((p: any) => p?.file))) return false;
  return !media.some((x) => Number(x?.duration) > 0);
}

export interface Candidate { key: string; title: string; tier: number; addedAt: number }

/** Shows someone has watched first (tier 0), then movies (1), then the rest (2); newest first within each. */
export function prioritise(items: Candidate[]): Candidate[] {
  return [...items].sort((a, b) => a.tier - b.tier || b.addedAt - a.addedAt);
}

async function plexGet(pathAndQuery: string, timeout = 60_000): Promise<any> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}${pathAndQuery}`, {
    headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
    timeout,
  });
  return res.data?.MediaContainer;
}

async function listSection(sectionKey: string, type: number, onPage: (items: any[]) => void): Promise<void> {
  for (let start = 0; ; start += PAGE_SIZE) {
    const mc = await plexGet(`/library/sections/${sectionKey}/all?type=${type}&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`);
    const page: any[] = mc?.Metadata || [];
    onPage(page);
    if (page.length < PAGE_SIZE) break;
  }
}

/** Every movie and episode Plex hasn't analysed, in priority order. */
export async function plexCandidates(): Promise<Candidate[]> {
  const sections: any[] = (await plexGet("/library/sections"))?.Directory || [];
  const out: Candidate[] = [];
  for (const s of sections) {
    const key = String(s.key);
    if (s.type === "movie") {
      await listSection(key, 1, (page) => {
        for (const m of page) if (needsAnalysis(m)) out.push({ key: String(m.ratingKey), title: m.title, tier: 1, addedAt: Number(m.addedAt) || 0 });
      });
    } else if (s.type === "show") {
      const watched = new Set<string>();
      await listSection(key, 2, (page) => {
        for (const sh of page) if (Number(sh.lastViewedAt) > 0 || Number(sh.viewedLeafCount) > 0) watched.add(String(sh.ratingKey));
      });
      await listSection(key, 4, (page) => {
        for (const e of page) {
          if (!needsAnalysis(e)) continue;
          const tier = watched.has(String(e.grandparentRatingKey)) ? 0 : 2;
          out.push({ key: String(e.ratingKey), title: `${e.grandparentTitle} S${e.parentIndex}E${e.index}`, tier, addedAt: Number(e.addedAt) || 0 });
        }
      });
    }
  }
  return prioritise(out);
}

/** Asks Plex to analyse one item and waits until it has a running time. */
export async function analyseInPlex(key: string, timeoutMs = ANALYZE_TIMEOUT_MS): Promise<boolean> {
  const base = config.plexUrl.replace(/\/$/, "");
  const item = async () => (await plexGet(`/library/metadata/${key}`, 30_000))?.Metadata?.[0];
  const before = await item();
  if (!before) return false; // gone from Plex
  if (!needsAnalysis(before)) return true; // done meanwhile (Plex analysed it on play)
  await axios.put(`${base}/library/metadata/${key}/analyze`, null, { headers: { "X-Plex-Token": config.plexToken }, timeout: 30_000 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const m = await item().catch(() => undefined);
    if (m && !needsAnalysis(m)) return true;
  }
  return false;
}

interface Progress { failedAt: Record<string, number> }

function progressFile(): string {
  return path.join(config.dataDir || "./data", "analysis-backfill.json");
}

function loadProgress(): Progress {
  try {
    return JSON.parse(fs.readFileSync(progressFile(), "utf8"));
  } catch {
    return { failedAt: {} };
  }
}

function saveProgress(p: Progress): void {
  try {
    fs.writeFileSync(progressFile() + ".tmp", JSON.stringify(p));
    fs.renameSync(progressFile() + ".tmp", progressFile());
  } catch { /* best effort */ }
}

export interface AnalysisStatus {
  enabled: boolean;
  remaining: number;
  done: number;
  failed: number;
  paused: "playback" | "scan" | "mounts" | null;
  lastTitle: string | null;
  startedAt: string | null;
}
const status: AnalysisStatus = { enabled: false, remaining: 0, done: 0, failed: 0, paused: null, lastTitle: null, startedAt: null };

export function getAnalysisStatus(): AnalysisStatus {
  return { ...status };
}

/** One pass through everything Plex hasn't analysed. Returns how many were analysed. */
export async function analysisPass(opts: {
  candidates?: () => Promise<Candidate[]>;
  analyse?: (key: string) => Promise<boolean>;
  streaming?: () => Promise<boolean>;
  scanning?: () => Promise<boolean>;
  mountsReady?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  progress?: Progress;
  save?: (p: Progress) => void;
  concurrency?: number;
} = {}): Promise<number> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const progress = opts.progress ?? loadProgress();
  const save = opts.save ?? saveProgress;
  const analyse = opts.analyse ?? ((k: string) => analyseInPlex(k));
  const streaming = opts.streaming ?? (() => isAnyMediaServerStreaming().catch(() => false));
  const scanning = opts.scanning ?? (async () => (await plexScanActivity().catch(() => null)) !== null);
  const mountsReady = opts.mountsReady ?? (async () => true);

  // Check what's going on at most every 30 s; while anything says wait, wait a minute
  let checkedAt = 0;
  let blocker: AnalysisStatus["paused"] = null;
  const waitUntilQuiet = async () => {
    for (;;) {
      if (now() - checkedAt > 30_000) {
        blocker = (await streaming()) ? "playback" : (await scanning()) ? "scan" : !(await mountsReady()) ? "mounts" : null;
        checkedAt = now();
      }
      status.paused = blocker;
      if (!blocker) return;
      await sleep(60_000);
      checkedAt = 0;
    }
  };

  const items = (await (opts.candidates ?? plexCandidates)()).filter((c) => now() - (progress.failedAt[c.key] || 0) >= RETRY_MS);
  status.remaining = items.length;
  status.startedAt = new Date(now()).toISOString();
  let analysed = 0, sinceSave = 0, next = 0, failStreak = 0;
  const worker = async () => {
    while (next < items.length) {
      const c = items[next++];
      await waitUntilQuiet();
      let ok = false;
      try {
        ok = await analyse(c.key);
      } catch {
        ok = false;
      }
      status.remaining--;
      if (ok) {
        analysed++;
        status.done++;
        status.lastTitle = c.title;
        delete progress.failedAt[c.key];
        failStreak = 0;
        if (analysed % 250 === 0) console.log(`[${new Date().toISOString()}][analyse] ${analysed} analysed this pass, ${status.remaining} to go`);
      } else {
        status.failed++;
        progress.failedAt[c.key] = now();
        // A run of failures usually means a source is down rather than bad files: back off
        if (++failStreak >= 10) {
          console.warn(`[${new Date().toISOString()}][analyse] ${failStreak} items in a row failed; pausing 15 min`);
          failStreak = 0;
          await sleep(15 * 60_000);
          checkedAt = 0;
        }
      }
      if (++sinceSave >= 25) { save(progress); sinceSave = 0; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? ANALYZE_CONCURRENCY) }, worker));
  status.paused = null;
  save(progress);
  return analysed;
}

let started = false;

/** Runs a pass after the mounts settle, then again every 6 hours for newly added items. */
export function startAnalysisBackfill(mountsReady?: () => Promise<boolean>): void {
  if (started || !backfillEnabled() || !config.plexUrl || !config.plexToken) return;
  started = true;
  status.enabled = true;
  console.log(`[${new Date().toISOString()}][analyse] analysing items Plex hasn't read yet, ${ANALYZE_CONCURRENCY} at a time, pausing while anyone watches`);
  const loop = async () => {
    try {
      const n = await analysisPass({ mountsReady });
      console.log(`[${new Date().toISOString()}][analyse] pass done: ${n} analysed, ${status.failed} failed (retried tomorrow)`);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][analyse] pass failed: ${err?.message || String(err)}`);
    }
    setTimeout(loop, 6 * 60 * 60 * 1000);
  };
  setTimeout(loop, 20 * 60 * 1000);
}
