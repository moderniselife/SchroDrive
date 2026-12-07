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

/**
 * Maps a path as Plex sees it to the same file on SchroDrive's mount. Plex
 * often sees the mount under another prefix (e.g. /all/home/me/schrodrive),
 * so this tries PLEX_MOUNT_DIR first, then matches the longest trailing part
 * of the path that exists under the mount base.
 */
export function plexPathToLocal(
  plexPath: string,
  mountBase = config.mountBase,
  plexMountDir = config.plexMountDir,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  if (!plexPath) return null;
  if (plexMountDir && plexPath.startsWith(plexMountDir.replace(/\/+$/, "") + "/")) {
    const local = path.join(mountBase, plexPath.slice(plexMountDir.replace(/\/+$/, "").length));
    if (exists(local)) return local;
  }
  if (plexPath.startsWith(mountBase + "/") && exists(plexPath)) return plexPath;
  const parts = plexPath.split("/").filter(Boolean);
  // Need at least provider/category/file below the mount base
  for (let i = 1; i <= parts.length - 2; i++) {
    const local = path.join(mountBase, ...parts.slice(i));
    if (exists(local)) return local;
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
      if (typeof file === "string" && file) out.push(file);
    }
  }
  return out;
}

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
export async function warmFile(file: string): Promise<void> {
  const fh = await fs.promises.open(file, "r");
  try {
    const { size } = await fh.stat();
    const buf = Buffer.alloc(1024 * 1024);
    for (let pos = 0; pos < Math.min(size, WARM_HEAD_BYTES); pos += buf.length) {
      await fh.read(buf, 0, buf.length, pos);
    }
    if (size > WARM_HEAD_BYTES + WARM_TAIL_BYTES) {
      for (let pos = size - WARM_TAIL_BYTES; pos < size; pos += buf.length) {
        await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      }
    }
  } finally {
    await fh.close();
  }
}

/** One warming pass. Returns how many files were warmed. */
export async function warmOnce(
  candidates: () => Promise<string[]> = plexWarmCandidates,
  toLocal: (p: string) => string | null = (p) => plexPathToLocal(p),
  warm: (f: string) => Promise<void> = warmFile,
  now = () => Date.now(),
): Promise<number> {
  if (running) return 0;
  running = true;
  let warmed = 0;
  try {
    const files = await candidates();
    for (const plexFile of files) {
      if (warmed >= CACHE_WARM_MAX_FILES) break;
      const last = warmedAt.get(plexFile);
      if (last && now() - last < REWARM_AFTER_MS) continue;
      const local = toLocal(plexFile);
      if (!local) continue; // not on a SchroDrive mount (local disk etc.)
      try {
        await warm(local);
        warmedAt.set(plexFile, now());
        warmed++;
      } catch (err: any) {
        // Unavailable right now (dead link, rate limit); try again next pass
        console.warn(`[${new Date().toISOString()}][cache-warm] could not warm ${path.basename(local)}: ${err?.code || err?.message}`);
      }
    }
  } catch (err: any) {
    console.warn(`[${new Date().toISOString()}][cache-warm] pass failed: ${err?.message || String(err)}`);
  } finally {
    running = false;
  }
  if (warmed) console.log(`[${new Date().toISOString()}][cache-warm] warmed ${warmed} file(s) Plex is likely to play next`);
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
  running = false;
}
