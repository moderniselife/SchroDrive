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
 * Plex analyses one file at a time and kills an analysis after 30 seconds.
 * On a source answering in 2–9 s per read, an analysis takes 20–30 s, so many
 * are killed and the file stays unanalysed. Plex only trusts its own analysis,
 * so Plex still does it, but SchroDrive does the slow part first: it reads
 * the parts of the file Plex's analysis reads (the first 32 MB, about 64 MB
 * around the middle and the last 2 MB) into rclone's cache, the three parts
 * in parallel, several files at once and a few dozen ahead
 * (PLEX_ANALYZE_WARM_CONCURRENCY, default 4). Plex then analyses from local
 * disk: about 2 s per file instead of 20–30 s. A file that can't be read at
 * all is sent to Plex to rescan instead of waiting for Plex to time out on it.
 *
 * Episodes of shows someone has watched go first, then movies, then
 * everything else, newest first. It pauses while anyone is watching, while
 * Plex is scanning and while a mount is down. Items that fail are retried a
 * day later. PLEX_ANALYZE_BACKFILL=off turns it off. As a side effect every
 * analysed title has its start cached, so its first play opens from disk.
 */
import * as fs from "fs";
import * as path from "path";
import axios from "axios";
import { config } from "../core/config";
import { isAnyMediaServerStreaming, plexScanActivity } from "../integrations/plex";
import { plexPathToLocal, withTimeout, isUnreadable, WARM_FILE_TIMEOUT_MS } from "./cacheWarmer";
import { cacheHasRoom } from "./startWarmer";
import { repairPlexFile } from "./plexRepair";

export const ANALYZE_CONCURRENCY = Number(process.env.PLEX_ANALYZE_CONCURRENCY) || 2;
/** Files read into the cache at once, ahead of Plex's analysis. */
export const ANALYZE_WARM_CONCURRENCY = Number(process.env.PLEX_ANALYZE_WARM_CONCURRENCY) || 4;
/** How far the cache reads may run ahead of Plex, in items. */
const WARM_LEAD = 24;
/** How long to wait for Plex to finish one item before counting it as failed. */
export const ANALYZE_TIMEOUT_MS = Number(process.env.PLEX_ANALYZE_TIMEOUT_MS) || 5 * 60_000;
const RETRY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
const POLL_MS = 4000;

/** Errors that mean Plex itself couldn't be reached, as opposed to it answering badly. */
const NETWORK_ERRORS = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"]);

/** Whether the configured Plex answers. No Plex configured counts as up (nothing to wait for). */
async function plexAnswering(): Promise<boolean> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return true;
  try {
    await axios.get(`${plexUrl.replace(/\/$/, "")}/identity`, { headers: { "X-Plex-Token": token, Accept: "application/json" }, timeout: 5000 });
    return true;
  } catch (err: any) {
    // an answer of any kind means Plex is there
    return Boolean(err?.response);
  }
}

export function backfillEnabled(value = process.env.PLEX_ANALYZE_BACKFILL): boolean {
  return !/^(off|false|0|no)$/i.test(String(value ?? "on").trim());
}

/** An item Plex hasn't analysed: it has a file, but no version has a running time. */
export function needsAnalysis(m: any): boolean {
  const media: any[] = Array.isArray(m?.Media) ? m.Media : [];
  if (!media.some((x) => Array.isArray(x?.Part) && x.Part.some((p: any) => p?.file))) return false;
  return !media.some((x) => Number(x?.duration) > 0);
}

function firstFile(m: any): string | undefined {
  for (const media of m?.Media || []) for (const part of media?.Part || []) if (part?.file) return String(part.file);
  return undefined;
}

const MB = 1024 * 1024;

/**
 * The byte ranges Plex's analysis reads: the start, a stretch around the
 * middle (it seeks to half the running time) and the end. Measured on the
 * cache after a cold analysis of a 2.2 GB episode: 0–32 MB, 1134–1181 MB and
 * the last 0.7 MB.
 */
export function analysisRanges(size: number): Array<[number, number]> {
  if (size <= 96 * MB) return [[0, size]];
  const mid = Math.floor(size / 2);
  // It seeks by time, not bytes, so on variable-bitrate files the spot can be ~30 MB either side of halfway
  return [[0, 32 * MB], [mid - 32 * MB, mid + 32 * MB], [size - 2 * MB, size]];
}

/** Reads the parts of a Plex file that Plex's analysis needs into rclone's cache, in parallel. */
export async function warmForAnalysis(plexFile: string): Promise<void> {
  const local = await plexPathToLocal(plexFile);
  if (!local) return; // not on a SchroDrive mount (or the mount is down): leave it to Plex
  const fh = await fs.promises.open(local, "r");
  try {
    const { size } = await fh.stat();
    const readRange = async ([from, to]: [number, number]) => {
      const buf = Buffer.alloc(MB);
      for (let pos = from; pos < to; pos += MB) await fh.read(buf, 0, Math.min(MB, to - pos), pos);
    };
    await withTimeout(Promise.all(analysisRanges(size).map(readRange)), WARM_FILE_TIMEOUT_MS);
  } finally {
    await fh.close();
  }
}

export interface Candidate { key: string; title: string; tier: number; addedAt: number; file?: string }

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
        for (const m of page) if (needsAnalysis(m)) out.push({ key: String(m.ratingKey), title: m.title, tier: 1, addedAt: Number(m.addedAt) || 0, file: firstFile(m) });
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
          out.push({ key: String(e.ratingKey), title: `${e.grandparentTitle} S${e.parentIndex}E${e.index}`, tier, addedAt: Number(e.addedAt) || 0, file: firstFile(e) });
        }
      });
    }
  }
  return prioritise(out);
}

/**
 * How one item ended: analysed; still waiting in Plex's queue when we stopped
 * watching (Plex usually finishes it later); gone from Plex; or failed.
 */
export type Outcome = true | false | "timeout" | "gone";

/** Asks Plex to analyse one item and waits until it has a running time. */
export async function analyseInPlex(key: string, timeoutMs = ANALYZE_TIMEOUT_MS): Promise<Outcome> {
  const base = config.plexUrl.replace(/\/$/, "");
  const item = async () => (await plexGet(`/library/metadata/${key}`, 30_000))?.Metadata?.[0];
  const before = await item();
  if (!before) return "gone";
  if (!needsAnalysis(before)) return true; // done meanwhile (Plex analysed it on play)
  await axios.put(`${base}/library/metadata/${key}/analyze`, null, { headers: { "X-Plex-Token": config.plexToken }, timeout: 30_000 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const m = await item().catch(() => undefined);
    if (m && !needsAnalysis(m)) return true;
  }
  // Plex analyses one file at a time, its own new additions included: the
  // request is queued, not lost
  return "timeout";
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
  /** Still queued in Plex when we stopped waiting (usually finished later). */
  queued: number;
  lastError: string | null;
  paused: "playback" | "scan" | "mounts" | "space" | "plex" | null;
  lastTitle: string | null;
  startedAt: string | null;
}
const status: AnalysisStatus = { enabled: false, remaining: 0, done: 0, failed: 0, queued: 0, lastError: null, paused: null, lastTitle: null, startedAt: null };

export function getAnalysisStatus(): AnalysisStatus {
  return { ...status };
}

/** One pass through everything Plex hasn't analysed. Returns how many were analysed. */
export async function analysisPass(opts: {
  candidates?: () => Promise<Candidate[]>;
  analyse?: (key: string) => Promise<Outcome>;
  warm?: (plexFile: string) => Promise<void>;
  repair?: (plexFile: string, reason: string) => Promise<boolean>;
  streaming?: () => Promise<boolean>;
  scanning?: () => Promise<boolean>;
  mountsReady?: () => Promise<boolean>;
  /** Whether Plex is answering at all. */
  plexUp?: () => Promise<boolean>;
  hasRoom?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  progress?: Progress;
  save?: (p: Progress) => void;
  concurrency?: number;
  warmConcurrency?: number;
  lead?: number;
} = {}): Promise<number> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const progress = opts.progress ?? loadProgress();
  const save = opts.save ?? saveProgress;
  const analyse = opts.analyse ?? ((k: string) => analyseInPlex(k));
  const warm = opts.warm ?? warmForAnalysis;
  const repair = opts.repair ?? ((f: string, r: string) => repairPlexFile(f, r));
  const streaming = opts.streaming ?? (() => isAnyMediaServerStreaming().catch(() => false));
  const scanning = opts.scanning ?? (async () => (await plexScanActivity().catch(() => null)) !== null);
  const mountsReady = opts.mountsReady ?? (async () => true);
  const plexUp = opts.plexUp ?? plexAnswering;
  const hasRoom = opts.hasRoom ?? (() => cacheHasRoom(config.mountCacheDir || path.join(config.dataDir || "./data", "rclone-cache")));
  const lead = Math.max(1, opts.lead ?? WARM_LEAD);

  // Check what's going on at most every 30 s; while anything says wait, wait a minute
  let checkedAt = 0;
  let blocker: AnalysisStatus["paused"] = null;
  const waitUntilQuiet = async () => {
    for (;;) {
      if (now() - checkedAt > 30_000) {
        // Plex down (stopped, restarting, or retired in favour of another server): reading files
        // for an analysis it can't run would only pull them through the mounts for nothing
        blocker = !(await plexUp()) ? "plex" : (await streaming()) ? "playback" : (await scanning()) ? "scan" : !(await mountsReady()) ? "mounts" : !hasRoom() ? "space" : null;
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

  // Cache reads run ahead of Plex: each item's read settles with the error code
  // that stopped it (or null), and the analysis of that item waits for it
  const readDone: Array<(code: string | null) => void> = [];
  const readResult = items.map((_, i) => new Promise<string | null>((r) => { readDone[i] = r; }));
  let nextRead = 0, nextAnalyse = 0;
  let leadWaiters: Array<() => void> = [];
  const wakeReaders = () => { const w = leadWaiters; leadWaiters = []; w.forEach((f) => f()); };
  const reader = async () => {
    while (nextRead < items.length) {
      const i = nextRead++;
      while (i - nextAnalyse >= lead) await new Promise<void>((r) => leadWaiters.push(r));
      const c = items[i];
      if (!c.file) { readDone[i](null); continue; }
      await waitUntilQuiet();
      try {
        await warm(c.file);
        readDone[i](null);
      } catch (err: any) {
        readDone[i](String(err?.code || "ERROR"));
      }
    }
  };

  let analysed = 0, sinceSave = 0, failStreak = 0;
  const analyser = async () => {
    while (nextAnalyse < items.length) {
      const i = nextAnalyse++;
      wakeReaders();
      const c = items[i];
      const readError = await readResult[i];
      await waitUntilQuiet();
      let outcome: Outcome = false;
      let reason = "";
      if (readError && isUnreadable({ code: readError })) {
        // The file itself can't be read: Plex would only time out on it
        reason = `can't read the file (${readError})`;
        if (c.file) await repair(c.file, readError).catch(() => false);
      } else {
        try {
          outcome = await analyse(c.key);
          if (outcome === false) reason = "Plex didn't analyse it";
        } catch (err: any) {
          if (!err?.response && NETWORK_ERRORS.has(String(err?.code))) {
            // Plex isn't answering: not this file's fault. Leave it for the next pass and
            // check on Plex before going on (the wait above pauses while it's down).
            status.remaining--;
            checkedAt = 0;
            continue;
          }
          outcome = false;
          reason = err?.response?.status ? `Plex answered ${err.response.status}` : (err?.message || String(err));
        }
      }
      status.remaining--;
      if (outcome === "timeout" || outcome === "gone") {
        // Not a failure of the source: Plex is busy, or the item was removed
        if (outcome === "timeout") {
          status.queued++;
          progress.failedAt[c.key] = now();
        }
        if (++sinceSave >= 25) { save(progress); sinceSave = 0; }
        continue;
      }
      const ok = outcome === true;
      if (ok) {
        analysed++;
        status.done++;
        status.lastTitle = c.title;
        delete progress.failedAt[c.key];
        failStreak = 0;
        if (analysed % 250 === 0) console.log(`[${new Date().toISOString()}][analyse] ${analysed} analysed this pass, ${status.remaining} to go`);
      } else {
        status.failed++;
        status.lastError = `${c.title}: ${reason}`;
        if (status.failed <= 20 || status.failed % 100 === 0) {
          console.warn(`[${new Date().toISOString()}][analyse] ${c.title}: ${reason}`);
        }
        progress.failedAt[c.key] = now();
        // A run of failures with a mount down means an outage: wait it out.
        // With every mount working they're just bad files, so keep going.
        if (++failStreak >= 10) {
          const down = !(await mountsReady().catch(() => false));
          console.warn(`[${new Date().toISOString()}][analyse] ${failStreak} items in a row failed (last: ${reason}); ${down ? "a mount is down, pausing 15 min" : "mounts are fine, pausing 1 min"}`);
          failStreak = 0;
          await sleep(down ? 15 * 60_000 : 60_000);
          checkedAt = 0;
        }
      }
      if (++sinceSave >= 25) { save(progress); sinceSave = 0; }
    }
    wakeReaders();
  };
  await Promise.all([
    ...Array.from({ length: Math.max(1, opts.warmConcurrency ?? ANALYZE_WARM_CONCURRENCY) }, reader),
    ...Array.from({ length: Math.max(1, opts.concurrency ?? ANALYZE_CONCURRENCY) }, analyser),
  ]);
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
  console.log(`[${new Date().toISOString()}][analyse] analysing items Plex hasn't read yet (cache reads ${ANALYZE_WARM_CONCURRENCY} at a time, Plex ${ANALYZE_CONCURRENCY}), pausing while anyone watches`);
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
