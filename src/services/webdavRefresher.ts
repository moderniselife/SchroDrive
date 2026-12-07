/**
 * Keeps external WebDAV mount listings fresh without making browsing slow.
 *
 * WebDAV mounts use a long directory cache so Plex scans and browsing never
 * wait on a slow server. The catch: when the source adds, upgrades or removes
 * a file, the mount keeps showing the old listing until the cache expires,
 * and playing a file that is gone fails. This walks every folder of the mount
 * at a gentle, fixed pace and asks rclone to re-read each one (one request per
 * folder), so listings are never more than one sweep old. Plex's periodic
 * scan then picks up whatever changed.
 *
 * WEBDAV_REFRESH_PER_SEC (default 2, 0 turns it off) sets the pace; keep it
 * well under the mount's tpslimit so playback always has room.
 */
import * as fs from "fs";
import * as path from "path";
import { sleep } from "../core/utils";

export interface RefreshTarget {
  name: string;
  /** Local mount path. */
  mountPath: string;
  /** Asks rclone to re-read one folder (path relative to the mount, "" = root). */
  refreshDir: (rel: string) => Promise<boolean>;
  /** Called with a folder (relative) whose contents changed at the source. */
  onChanged?: (rel: string) => void;
}

export const REFRESH_PER_SEC = Number(process.env.WEBDAV_REFRESH_PER_SEC ?? 2);
/** Deep enough for movies/<title>, tvs/<show>/<season> and nested anime packs. */
export const MAX_DEPTH = Number(process.env.WEBDAV_REFRESH_MAX_DEPTH) || 5;
/** Pause between sweeps. */
const SWEEP_PAUSE_MS = 30 * 60 * 1000;

type Readdir = (p: string) => Promise<fs.Dirent[]>;

/** A listing as one comparable string. */
const names = (entries: fs.Dirent[]) => entries.map((e) => e.name).sort().join("\n");

/**
 * One full sweep: refresh a folder, then list it (now fresh, from cache) to
 * find its subfolders. Returns the number of folders refreshed.
 */
export async function sweepOnce(
  target: RefreshTarget,
  opts: { perSec?: number; maxDepth?: number; readdir?: Readdir; wait?: (ms: number) => Promise<void>; shouldStop?: () => boolean } = {},
): Promise<number> {
  const perSec = opts.perSec ?? REFRESH_PER_SEC;
  const maxDepth = opts.maxDepth ?? MAX_DEPTH;
  const readdir: Readdir = opts.readdir ?? ((p) => fs.promises.readdir(p, { withFileTypes: true }));
  const wait = opts.wait ?? sleep;
  const gap = perSec > 0 ? 1000 / perSec : 0;
  const queue: Array<{ rel: string; depth: number }> = [{ rel: "", depth: 0 }];
  let refreshed = 0;
  while (queue.length) {
    if (opts.shouldStop?.()) break;
    const { rel, depth } = queue.shift()!;
    const started = Date.now();
    const dir = path.join(target.mountPath, rel);
    // The cached listing before the refresh, to tell whether anything changed
    const before = target.onChanged ? await readdir(dir).then(names, () => null) : null;
    let ok = false;
    try {
      ok = await target.refreshDir(rel);
      if (ok) refreshed++;
    } catch {
      // Server busy or folder gone; the next sweep tries again
    }
    let after: fs.Dirent[] | null = null;
    try {
      after = await readdir(dir);
      if (depth < maxDepth) {
        for (const e of after) if (e.isDirectory()) queue.push({ rel: rel ? `${rel}/${e.name}` : e.name, depth: depth + 1 });
      }
    } catch {
      // Unreadable right now; skip its subfolders this sweep
    }
    if (ok && before && after && before !== names(after)) {
      try { target.onChanged?.(rel); } catch { /* best effort */ }
    }
    const spent = Date.now() - started;
    if (gap > spent) await wait(gap - spent);
  }
  return refreshed;
}

/** Runs sweeps forever in the background, one target after another. */
export function startWebdavRefresher(targets: RefreshTarget[]): void {
  if (!targets.length || !(REFRESH_PER_SEC > 0)) return;
  console.log(`[${new Date().toISOString()}][webdav-refresh] keeping ${targets.map((t) => t.name).join(", ")} listings fresh at ${REFRESH_PER_SEC} folder(s)/s`);
  void (async () => {
    // Let mounts and the first Plex scan settle
    await sleep(10 * 60 * 1000);
    for (;;) {
      for (const t of targets) {
        const started = Date.now();
        const n = await sweepOnce(t).catch(() => 0);
        console.log(`[${new Date().toISOString()}][webdav-refresh] ${t.name}: re-read ${n} folder(s) in ${Math.round((Date.now() - started) / 60000)} min`);
      }
      await sleep(SWEEP_PAUSE_MS);
    }
  })();
}
