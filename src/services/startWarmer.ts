/**
 * Start warmer — any title starts quickly, not just the ones on On Deck.
 *
 * A slow WebDAV source can take 5–10 seconds per request, and opening a video
 * takes several, so a title nobody has played before needs 15–20 seconds to
 * start. People browsing for something to watch read that as "broken". The
 * cache warmer only covers what's likely next (On Deck, newest); this works
 * through the rest of the library in the background, a few files at a time,
 * caching the start and end of every movie and the first episode of every
 * show (PREWARM_CONCURRENCY at a time, default 2), pausing while anyone is
 * watching. With those cached, Play starts from local disk and rclone fetches the
 * rest while the first minutes play.
 *
 * CACHE_PREWARM: "webdav" (default; external WebDAV mounts, the slow ones),
 * "all" (debrid too; costs debrid API calls) or "off". Pauses while the cache
 * disk is low on space. Progress is saved, so restarts continue where they
 * left off, and each file is re-read every PREWARM_REFRESH_DAYS so rclone
 * doesn't expire it.
 */
import * as fs from "fs";
import * as path from "path";
import axios from "axios";
import { config } from "../core/config";
import { plexPathToLocal, warmFile, isUnreadable, withTimeout, WARM_FILE_TIMEOUT_MS } from "./cacheWarmer";
import { repairPlexFile } from "./plexRepair";
import { isAnyMediaServerStreaming } from "../integrations/plex";

const PAGE_SIZE = 1000;
export const PREWARM_PAUSE_MS = Number(process.env.PREWARM_PAUSE_MS) || 3000;
/** Files warmed at once; each costs a couple of requests to the source. */
export const PREWARM_CONCURRENCY = Number(process.env.PREWARM_CONCURRENCY) || 2;
export const PREWARM_REFRESH_DAYS = Number(process.env.PREWARM_REFRESH_DAYS) || 20;
/** Stop when the cache disk has less free than this fraction, or 50 GB. */
const MIN_FREE_FRACTION = 0.15;
const MIN_FREE_BYTES = 50 * 1024 ** 3;

export type PrewarmScope = "off" | "webdav" | "all";

export function prewarmScope(value = process.env.CACHE_PREWARM): PrewarmScope {
  const v = String(value || "webdav").toLowerCase();
  return v === "off" || v === "false" ? "off" : v === "all" ? "all" : "webdav";
}

/** Whether a mount path is in scope ("webdav": only external WebDAV mounts). */
export function inScope(localPath: string, scope: PrewarmScope, mountBase = config.mountBase): boolean {
  if (scope === "off") return false;
  if (scope === "all") return true;
  const rel = path.relative(mountBase, localPath).split(path.sep);
  return rel[0] === "webdav";
}

/**
 * The starting point of each title: every movie's first version, and each
 * show's first regular episode (lowest season ≥ 1, then lowest episode).
 * Newest titles first, since they're the ones people browse to.
 */
export function startingFiles(movies: any[], episodes: any[]): string[] {
  const out: Array<{ file: string; added: number }> = [];
  for (const m of movies) {
    const file = m?.Media?.[0]?.Part?.[0]?.file;
    if (file) out.push({ file, added: Number(m.addedAt) || 0 });
  }
  const firstByShow = new Map<string, any>();
  for (const e of episodes) {
    const show = String(e?.grandparentRatingKey ?? "");
    const season = Number(e?.parentIndex), ep = Number(e?.index);
    if (!show || !(season >= 1) || !Number.isFinite(ep) || !e?.Media?.[0]?.Part?.[0]?.file) continue;
    const cur = firstByShow.get(show);
    if (!cur || season < Number(cur.parentIndex) || (season === Number(cur.parentIndex) && ep < Number(cur.index))) {
      firstByShow.set(show, e);
    }
  }
  for (const e of firstByShow.values()) {
    out.push({ file: e.Media[0].Part[0].file, added: Number(e.addedAt) || 0 });
  }
  return out.sort((a, b) => b.added - a.added).map((x) => x.file);
}

async function plexPage(pathAndQuery: string): Promise<any> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}${pathAndQuery}`, {
    headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
    timeout: 60000,
  });
  return res.data?.MediaContainer;
}

/** Each file's running time from the last listing, to size how much of it to cache. */
const durations = new Map<string, number>();

/** Just the fields startingFiles needs, so a 270k-episode library isn't held in memory whole. */
export function compactItem(m: any): any {
  const file = m?.Media?.[0]?.Part?.[0]?.file;
  if (!file) return null;
  const duration = Number(m?.Media?.[0]?.duration ?? m?.duration) || undefined;
  if (duration) durations.set(file, duration);
  return { addedAt: m.addedAt, grandparentRatingKey: m.grandparentRatingKey, parentIndex: m.parentIndex, index: m.index, Media: [{ Part: [{ file }] }] };
}

async function listAll(sectionKey: string, type: number): Promise<any[]> {
  const items: any[] = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    const mc = await plexPage(`/library/sections/${sectionKey}/all?type=${type}&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`);
    const page: any[] = mc?.Metadata || [];
    for (const m of page) {
      const c = compactItem(m);
      if (c) items.push(c);
    }
    if (page.length < PAGE_SIZE) break;
  }
  return items;
}

/** Plex's starting files across every movie and show library. */
export async function plexStartingFiles(): Promise<string[]> {
  durations.clear();
  const sections: any[] = (await plexPage("/library/sections"))?.Directory || [];
  const movies: any[] = [], episodes: any[] = [];
  for (const s of sections) {
    if (s.type === "movie") movies.push(...await listAll(String(s.key), 1));
    else if (s.type === "show") {
      // Keep only each show's earliest episode as we go
      const first = new Map<string, any>();
      for (const e of await listAll(String(s.key), 4)) {
        const key = String(e.grandparentRatingKey ?? "");
        const cur = first.get(key);
        if (Number(e.parentIndex) >= 1 && (!cur || Number(e.parentIndex) < Number(cur.parentIndex) || (Number(e.parentIndex) === Number(cur.parentIndex) && Number(e.index) < Number(cur.index)))) first.set(key, e);
      }
      episodes.push(...first.values());
    }
  }
  return startingFiles(movies, episodes);
}

/** Free space on the disk holding the cache; true when there's room to keep going. */
export function cacheHasRoom(dir: string, statfs: (p: string) => { bavail: number; blocks: number; bsize: number } = (p) => fs.statfsSync(p) as any): boolean {
  try {
    const s = statfs(dir);
    const free = s.bavail * s.bsize, total = s.blocks * s.bsize;
    return free > MIN_FREE_BYTES && free / total > MIN_FREE_FRACTION;
  } catch {
    return true; // can't tell (cache dir not created yet); rclone still enforces its own limit
  }
}

/** Roughly what one warmed title keeps in the cache (16 MB head, 4 MB tail, rclone's read-ahead). */
export const BYTES_PER_TITLE = 40 * 1024 * 1024;

/** rclone size strings ("50G", "2T", "512M") in bytes; null if unreadable. */
export function sizeToBytes(value: unknown): number | null {
  const m = String(value ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*([KMGTP]?)i?B?$/i);
  if (!m) return null;
  const pow = " KMGTP".indexOf((m[2] || " ").toUpperCase());
  return Math.round(parseFloat(m[1]) * 1024 ** Math.max(0, pow));
}

/** The mount a path is on: "webdav/<name>" or the provider folder. */
export function mountKey(localPath: string, mountBase = config.mountBase): string {
  const rel = path.relative(mountBase, localPath).split(path.sep);
  return rel[0] === "webdav" ? `webdav/${rel[1]}` : rel[0];
}

/**
 * How many titles each mount's cache can take without pushing out what people
 * actually watch: half of its vfs-cache-max-size. A 50G cache holds ~640;
 * Joe's 2T WebDAV cache holds all ~30k.
 */
export function titleBudgets(globalMax = config.mountVfsCacheMaxSize, webdavFile = config.webdavMountsFile): (key: string) => number {
  const perWebdav = new Map<string, number>();
  try {
    for (const e of JSON.parse(fs.readFileSync(webdavFile, "utf8"))) {
      const b = sizeToBytes(e?.mountOptions?.["vfs-cache-max-size"]);
      if (e?.name && b) perWebdav.set(`webdav/${e.name}`, b);
    }
  } catch { /* no webdav.json */ }
  const fallback = sizeToBytes(globalMax) ?? 50 * 1024 ** 3;
  return (key) => Math.floor(((perWebdav.get(key) ?? fallback) * 0.5) / BYTES_PER_TITLE);
}

interface Progress { warmedAt: Record<string, number>; mountOf?: Record<string, string> }

function progressFile(): string {
  return path.join(config.dataDir || "./data", "prewarm-progress.json");
}

function loadProgress(): Progress {
  try {
    return JSON.parse(fs.readFileSync(progressFile(), "utf8"));
  } catch {
    return { warmedAt: {} };
  }
}

function saveProgress(p: Progress): void {
  try {
    fs.writeFileSync(progressFile() + ".tmp", JSON.stringify(p));
    fs.renameSync(progressFile() + ".tmp", progressFile());
  } catch { /* best effort */ }
}

export interface PrewarmStatus { scope: PrewarmScope; total: number; done: number; failed: number; pausedForSpace: boolean; pausedForPlayback: boolean; lastFile: string | null; startedAt: string | null }
const status: PrewarmStatus = { scope: "off", total: 0, done: 0, failed: 0, pausedForSpace: false, pausedForPlayback: false, lastFile: null, startedAt: null };

export function getPrewarmStatus(): PrewarmStatus {
  return { ...status };
}

/**
 * One walk through the library. Files warmed within PREWARM_REFRESH_DAYS are
 * skipped. Returns how many files were warmed.
 */
export async function prewarmPass(opts: {
  files?: () => Promise<string[]>;
  toLocal?: (p: string) => string | null | Promise<string | null>;
  warm?: (f: string, plexFile?: string) => Promise<void>;
  hasRoom?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  repair?: (plexFile: string, reason: string) => Promise<boolean>;
  progress?: Progress;
  save?: (p: Progress) => void;
  now?: () => number;
  scope?: PrewarmScope;
  mountBase?: string;
  concurrency?: number;
  budget?: (mountKey: string) => number;
  streaming?: () => Promise<boolean>;
} = {}): Promise<number> {
  const scope = opts.scope ?? prewarmScope();
  const now = opts.now ?? Date.now;
  const progress = opts.progress ?? loadProgress();
  const save = opts.save ?? saveProgress;
  const toLocal = opts.toLocal ?? ((p: string) => plexPathToLocal(p));
  const warm = opts.warm ?? ((f: string, plexFile?: string) => warmFile(f, plexFile ? durations.get(plexFile) : undefined));
  const hasRoom = opts.hasRoom ?? (() => cacheHasRoom(config.mountCacheDir || path.join(config.dataDir || "./data", "rclone-cache")));
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const repair = opts.repair ?? ((f: string, r: string) => repairPlexFile(f, r));
  const refreshMs = PREWARM_REFRESH_DAYS * 24 * 60 * 60 * 1000;
  // Someone watching gets the bandwidth and disk: wait until they're done
  const streaming = opts.streaming ?? (() => isAnyMediaServerStreaming().catch(() => false));
  let streamCheckedAt = 0, streamingNow = false;
  const waitWhileStreaming = async () => {
    for (;;) {
      if (now() - streamCheckedAt > 30_000) { streamingNow = await streaming(); streamCheckedAt = now(); }
      if (!streamingNow) return;
      status.pausedForPlayback = true;
      await sleep(60_000);
      streamCheckedAt = 0;
    }
  };

  const files = await (opts.files ?? plexStartingFiles)();
  status.scope = scope;
  status.total = files.length;
  status.startedAt = new Date(now()).toISOString();
  status.done = files.filter((f) => now() - (progress.warmedAt[f] || 0) < refreshMs).length;
  const budget = opts.budget ?? titleBudgets();
  // Titles already held per mount (fresh entries in the saved progress)
  progress.mountOf ??= {};
  const held = new Map<string, number>();
  const used = (key: string) => held.get(key) ?? 0;
  for (const f of files) {
    const key = progress.mountOf[f];
    if (key && now() - (progress.warmedAt[f] || 0) < refreshMs) held.set(key, used(key) + 1);
  }
  const full = new Set<string>();
  let warmed = 0, sinceSave = 0, next = 0, stop = false;
  const worker = async () => {
    while (!stop && next < files.length) {
      const plexFile = files[next++];
      if (now() - (progress.warmedAt[plexFile] || 0) < refreshMs) continue;
      if (!hasRoom()) {
        if (!status.pausedForSpace) console.warn(`[${new Date().toISOString()}][prewarm] cache disk is nearly full; pausing`);
        status.pausedForSpace = true;
        stop = true;
        break;
      }
      status.pausedForSpace = false;
      await waitWhileStreaming();
      status.pausedForPlayback = false;
      const local = await toLocal(plexFile);
      if (!local || !inScope(local, scope, opts.mountBase)) continue;
      const key = mountKey(local, opts.mountBase);
      if (used(key) >= budget(key)) {
        if (!full.has(key)) console.log(`[${new Date().toISOString()}][prewarm] ${key}: cache budget reached (${budget(key)} titles, half its vfs-cache-max-size); raise the size to warm more`);
        full.add(key);
        continue;
      }
      held.set(key, used(key) + 1);
      try {
        await withTimeout(warm(local, plexFile), WARM_FILE_TIMEOUT_MS); // a hung read mustn't stall a worker for good
        progress.warmedAt[plexFile] = now();
        progress.mountOf![plexFile] = key;
        warmed++;
        status.done++;
        status.lastFile = path.basename(local);
      } catch (err: any) {
        held.set(key, used(key) - 1);
        status.failed++;
        if (isUnreadable(err)) await repair(plexFile, err.code).catch(() => false);
        progress.warmedAt[plexFile] = now() - refreshMs + 24 * 60 * 60 * 1000; // try again tomorrow
      }
      if (++sinceSave >= 25) { save(progress); sinceSave = 0; }
      await sleep(PREWARM_PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? PREWARM_CONCURRENCY) }, worker));
  // Forget files no longer in Plex
  const current = new Set(files);
  for (const f of Object.keys(progress.warmedAt)) if (!current.has(f)) { delete progress.warmedAt[f]; delete progress.mountOf![f]; }
  save(progress);
  return warmed;
}

let started = false;

/** Runs passes back to back, a few hours apart, after the mounts settle. */
export function startStartWarmer(): void {
  const scope = prewarmScope();
  if (started || scope === "off" || !config.plexUrl || !config.plexToken || config.mountVfsCacheMode !== "full") return;
  started = true;
  console.log(`[${new Date().toISOString()}][prewarm] caching the start of every movie and each show's first episode (${scope === "all" ? "all sources" : "WebDAV sources"}) in the background`);
  const loop = async () => {
    try {
      const n = await prewarmPass();
      if (n) console.log(`[${new Date().toISOString()}][prewarm] pass done: ${n} title(s) warmed, ${status.done}/${status.total} ready`);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][prewarm] pass failed: ${err?.message || String(err)}`);
    }
    setTimeout(loop, 6 * 60 * 60 * 1000);
  };
  setTimeout(loop, 15 * 60 * 1000);
}
