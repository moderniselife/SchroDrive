/**
 * Cache warmer — makes the titles you're about to watch start instantly.
 *
 * Remote files take seconds per request to start (a slow WebDAV server or a
 * debrid CDN), but once rclone's VFS cache holds a file's start and end,
 * playback starts from local disk. This asks Plex what is likely to be played
 * next (Continue Watching / On Deck, then each library's newest movies and
 * episodes) and reads the start
 * and end of each file through the mount, so the cache is ready before Play.
 *
 * Needs PLEX_URL and PLEX_TOKEN and a VFS cache mode other than "off".
 * CACHE_WARM_ENABLED=false turns it off.
 */
import * as fs from "fs";
import * as path from "path";
import axios from "axios";
import { config } from "../core/config";
import { getPlexViewers } from "../integrations/plexUsers";
import { repairPlexFile } from "./plexRepair";

/** How often to look for titles to warm. */
export const CACHE_WARM_INTERVAL_MS = Number(process.env.CACHE_WARM_INTERVAL_MS) || 20 * 60 * 1000;
/** Most files warmed per pass. */
export const CACHE_WARM_MAX_FILES = Number(process.env.CACHE_WARM_MAX_FILES) || 150;
/** Bytes read from the start (headers, first minutes) and the end (MKV/MP4 indexes). */
export const WARM_HEAD_BYTES = 16 * 1024 * 1024;
export const WARM_TAIL_BYTES = 4 * 1024 * 1024;
/** Don't warm the same file again within this time; the cache keeps it for weeks. */
const REWARM_AFTER_MS = 24 * 60 * 60 * 1000;

const warmedAt = new Map<string, number>();
let running = false;

/** Plex prefix → SchroDrive mount base, learned from the first match. */
const prefixCache = new Map<string, string>();

/**
 * Whether a path exists, without blocking. A synchronous check on a debrid
 * mount deadlocks SchroDrive: rclone asks this same process's WebDAV bridge
 * for the folder, and the bridge can't answer while the check holds the event
 * loop. On 7 Dec that froze SchroDrive, its mounts and Plex itself.
 */
export async function existsAsync(p: string, timeoutMs = 15000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    fs.promises.access(p).then(() => true, () => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Maps a path as Plex sees it to the same file on SchroDrive's mount. Plex
 * often sees the mount under another prefix (e.g. /all/home/me/schrodrive),
 * so this tries PLEX_MOUNT_DIR first, then matches the longest trailing part
 * of the path that exists under the mount base. Once a prefix has matched,
 * later paths under it are mapped without touching the mount.
 */
export async function plexPathToLocal(
  plexPath: string,
  mountBase = config.mountBase,
  plexMountDir = config.plexMountDir,
  exists: (p: string) => boolean | Promise<boolean> = (p) => existsAsync(p),
): Promise<string | null> {
  if (!plexPath) return null;
  if (plexMountDir && plexPath.startsWith(plexMountDir.replace(/\/+$/, "") + "/")) {
    const local = path.join(mountBase, plexPath.slice(plexMountDir.replace(/\/+$/, "").length));
    if (await exists(local)) return local;
  }
  if (plexPath.startsWith(mountBase + "/") && await exists(plexPath)) return plexPath;
  for (const [plexPrefix, base] of prefixCache) {
    if (base === mountBase && plexPath.startsWith(plexPrefix + "/")) return base + plexPath.slice(plexPrefix.length);
  }
  const parts = plexPath.split("/").filter(Boolean);
  // Need at least provider/category/file below the mount base
  for (let i = 1; i <= parts.length - 2; i++) {
    const local = path.join(mountBase, ...parts.slice(i));
    if (await exists(local)) {
      prefixCache.set("/" + parts.slice(0, i).join("/"), mountBase);
      return local;
    }
  }
  return null;
}

/**
 * File paths of a Plex metadata list, in order. Plex picks which version to
 * play, so allVersions warms each of them (used for On Deck, which is short).
 */
export function filesFromPlexItems(items: any[], allVersions = false): string[] {
  const out: string[] = [];
  for (const item of items || []) {
    const media = allVersions ? item?.Media || [] : (item?.Media || []).slice(0, 1);
    for (const m of media) {
      const file = m?.Part?.[0]?.file;
      if (typeof file === "string" && file) {
        out.push(file);
        const d = Number(m?.duration ?? item?.duration);
        if (d > 0) {
          if (seenDurations.size > 5000) seenDurations.clear();
          seenDurations.set(file, d);
        }
      }
    }
  }
  return out;
}

/** Running times of files seen in Plex listings, to size how much to warm. */
const seenDurations = new Map<string, number>();

async function plexGet(pathAndQuery: string, token = config.plexToken): Promise<any[]> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}${pathAndQuery}`, {
    headers: { "X-Plex-Token": token, Accept: "application/json" },
    timeout: 20000,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

async function plexDirectories(pathAndQuery: string): Promise<any[]> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}${pathAndQuery}`, {
    headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
    timeout: 20000,
  });
  return res.data?.MediaContainer?.Directory || [];
}

/** Takes one item from each list in turn, so every list gets its first items in early. */
export function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length) out.push(l[i]);
  }
  return out;
}

/** A viewer's On Deck, each episode followed by the one after it (autoplay). */
async function viewerOnDeck(token: string): Promise<string[]> {
  const deck = await plexGet("/library/onDeck?X-Plex-Container-Start=0&X-Plex-Container-Size=30", token);
  const files: string[] = [];
  for (const item of deck) {
    files.push(...filesFromPlexItems([item], true));
    if (item?.type === "episode" && item.parentRatingKey) {
      const season = await plexGet(`/library/metadata/${item.parentRatingKey}/children`, token).catch(() => []);
      const next = season.find((e: any) => Number(e.index) === Number(item.index) + 1);
      if (next) files.push(...filesFromPlexItems([next]));
    }
  }
  return files;
}

/**
 * Plex files most likely to be played next: everyone's On Deck (owner, family
 * profiles and shared friends, taken in turns), then each library's newest.
 */
export async function plexWarmCandidates(): Promise<string[]> {
  const viewers = await getPlexViewers();
  const decks = await Promise.allSettled(viewers.map((v) => viewerOnDeck(v.token)));
  const deckLists = decks.map((d) => (d.status === "fulfilled" ? d.value : []));
  const watching = deckLists.filter((d) => d.length).length;
  status.viewersWithOnDeck = watching;
  if (watching) console.log(`[${new Date().toISOString()}][cache-warm] On Deck from ${watching} of ${viewers.length} Plex user(s)`);

  // Plex's global recently-added list groups TV into seasons, which have no
  // files, so ask each library for its newest movies and episodes instead
  const sections = await plexDirectories("/library/sections").catch(() => []);
  const recent = await Promise.allSettled(sections
    .filter((s: any) => s?.type === "movie" || s?.type === "show")
    .map((s: any) => plexGet(`/library/sections/${s.key}/all?type=${s.type === "movie" ? 1 : 4}&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=40`)));
  const recentLists = recent.map((r) => (r.status === "fulfilled" ? filesFromPlexItems(r.value) : []));
  return [...new Set([...interleave(deckLists), ...interleave(recentLists)])];
}

/** Reads the start and end of a file so rclone caches them. */
/** Seconds of video to have cached: enough to cover a slow source's next request. */
export const WARM_HEAD_SECONDS = 30;
const MAX_HEAD_BYTES = 96 * 1024 * 1024;

/**
 * How much of the start to cache. 16 MB is half a minute of a typical 1080p
 * web release but under two seconds of a 4K remux, which would then stall
 * while the next part is fetched; so, with the duration known, cache about
 * WARM_HEAD_SECONDS of the file (16–96 MB).
 */
export function headBytesFor(size: number, durationMs?: number): number {
  if (!durationMs || durationMs <= 0 || !size) return WARM_HEAD_BYTES;
  const perSecond = size / (durationMs / 1000);
  return Math.round(Math.min(MAX_HEAD_BYTES, Math.max(WARM_HEAD_BYTES, perSecond * WARM_HEAD_SECONDS)));
}

export async function warmFile(file: string, durationMs?: number): Promise<void> {
  const fh = await fs.promises.open(file, "r");
  try {
    const { size } = await fh.stat();
    const head = headBytesFor(size, durationMs);
    const buf = Buffer.alloc(1024 * 1024);
    for (let pos = 0; pos < Math.min(size, head); pos += buf.length) {
      await fh.read(buf, 0, buf.length, pos);
    }
    if (size > head + WARM_TAIL_BYTES) {
      for (let pos = size - WARM_TAIL_BYTES; pos < size; pos += buf.length) {
        await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      }
    }
  } finally {
    await fh.close();
  }
}

/** A read that never finishes (hung mount) must not stall the warmer forever. */
export const WARM_FILE_TIMEOUT_MS = 3 * 60 * 1000;

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })), ms); }),
  ]);
}

/**
 * Errors that mean the file itself can't be read (gone, or the source returns
 * an error for it), as opposed to slowness. Only these trigger a Plex repair.
 */
export function isUnreadable(err: any): boolean {
  return ["ENOENT", "EIO", "ENXIO", "ESTALE"].includes(err?.code);
}

export interface WarmStatus {
  lastPassAt: string | null;
  warmed: number;
  checked: number;
  failed: number;
  repaired: number;
  viewersWithOnDeck: number;
}
const status: WarmStatus = { lastPassAt: null, warmed: 0, checked: 0, failed: 0, repaired: 0, viewersWithOnDeck: 0 };

/** Results of the most recent warm-up pass. */
export function getWarmStatus(): WarmStatus {
  return { ...status };
}

/** Reads a little from the start and middle of a file: does it play at all? */
export async function checkFile(file: string): Promise<void> {
  const fh = await fs.promises.open(file, "r");
  try {
    const { size } = await fh.stat();
    const buf = Buffer.alloc(256 * 1024);
    await fh.read(buf, 0, buf.length, 0);
    if (size > 2 * buf.length) await fh.read(buf, 0, buf.length, Math.floor(size / 2));
  } finally {
    await fh.close();
  }
}

/** Random titles from each movie/show library, to spot-check over time. */
export async function plexSpotCheckCandidates(perSection = Number(process.env.CACHE_SPOT_CHECKS) || 5): Promise<string[]> {
  if (perSection <= 0) return [];
  const sections = await plexDirectories("/library/sections").catch(() => []);
  const lists = await Promise.allSettled(sections
    .filter((s: any) => s?.type === "movie" || s?.type === "show")
    .map((s: any) => plexGet(`/library/sections/${s.key}/all?type=${s.type === "movie" ? 1 : 4}&sort=random&X-Plex-Container-Start=0&X-Plex-Container-Size=${perSection}`)));
  return lists.flatMap((l) => (l.status === "fulfilled" ? filesFromPlexItems(l.value, true) : []));
}

/**
 * One pass: warm what is likely to be played next, then spot-check a few
 * random titles. A file that can't be read gets its folder rescanned by Plex
 * (see plexRepair.ts). Returns how many files were warmed.
 */
export async function warmOnce(
  candidates: () => Promise<string[]> = plexWarmCandidates,
  toLocal: (p: string) => string | null | Promise<string | null> = (p) => plexPathToLocal(p),
  warm: (f: string, plexFile?: string) => Promise<void> = (f, plexFile) => warmFile(f, plexFile ? seenDurations.get(plexFile) : undefined),
  now = () => Date.now(),
  spotChecks: () => Promise<string[]> = plexSpotCheckCandidates,
  check: (f: string) => Promise<void> = checkFile,
  repair: (plexFile: string, reason: string) => Promise<boolean> = (f, r) => repairPlexFile(f, r),
): Promise<number> {
  if (running) return 0;
  running = true;
  let warmed = 0, checked = 0, failed = 0, repaired = 0;
  const onFailure = async (plexFile: string, local: string, err: any, what: string) => {
    failed++;
    console.warn(`[${new Date().toISOString()}][cache-warm] could not ${what} ${path.basename(local)}: ${err?.code || err?.message}`);
    if (isUnreadable(err) && await repair(plexFile, err.code)) repaired++;
  };
  try {
    const files = await candidates();
    for (const plexFile of files) {
      if (warmed >= CACHE_WARM_MAX_FILES) break;
      const last = warmedAt.get(plexFile);
      if (last && now() - last < REWARM_AFTER_MS) continue;
      const local = await toLocal(plexFile);
      if (!local) continue; // not on a SchroDrive mount (local disk etc.)
      try {
        await withTimeout(warm(local, plexFile), WARM_FILE_TIMEOUT_MS);
        warmedAt.set(plexFile, now());
        warmed++;
      } catch (err: any) {
        await onFailure(plexFile, local, err, "warm");
      }
    }
    for (const plexFile of await spotChecks().catch(() => [])) {
      const local = await toLocal(plexFile);
      if (!local) {
        // Plex lists it but it's not on any mount: gone at the source
        await onFailure(plexFile, plexFile, Object.assign(new Error("not found"), { code: "ENOENT" }), "check");
        continue;
      }
      try {
        await withTimeout(check(local), WARM_FILE_TIMEOUT_MS);
        checked++;
      } catch (err: any) {
        await onFailure(plexFile, local, err, "check");
      }
    }
  } catch (err: any) {
    console.warn(`[${new Date().toISOString()}][cache-warm] pass failed: ${err?.message || String(err)}`);
  } finally {
    running = false;
  }
  Object.assign(status, { lastPassAt: new Date(now()).toISOString(), warmed, checked, failed, repaired });
  if (warmed || checked || failed) {
    console.log(`[${new Date().toISOString()}][cache-warm] warmed ${warmed}, spot-checked ${checked} random title(s), ${failed} unreadable${repaired ? ` (${repaired} sent to Plex to rescan)` : ""}`);
  }
  return warmed;
}

export function cacheWarmEnabled(): boolean {
  return process.env.CACHE_WARM_ENABLED !== "false"
    && !!config.plexUrl && !!config.plexToken
    && config.mountVfsCacheMode !== "off";
}

/** Starts warming in the background (first pass after mounts settle). */
export function startCacheWarmer(): void {
  if (!cacheWarmEnabled()) return;
  console.log(`[${new Date().toISOString()}][cache-warm] warming every Plex user's On Deck and the newest titles every ${Math.round(CACHE_WARM_INTERVAL_MS / 60000)} min`);
  setTimeout(() => void warmOnce(), 2 * 60 * 1000);
  setInterval(() => void warmOnce(), CACHE_WARM_INTERVAL_MS);
}

/** Test hook. */
export function resetCacheWarmer(): void {
  warmedAt.clear();
  prefixCache.clear();
  running = false;
}
