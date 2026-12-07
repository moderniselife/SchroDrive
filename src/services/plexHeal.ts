/**
 * Plex recovery after mount outages.
 *
 * When Plex scans while a mount is down or still empty (after a reboot, a
 * crash or a remount), it marks every file under that mount as unavailable.
 * Those items only come back when Plex scans again with the mount working.
 * This asks Plex for that scan as soon as every mount is healthy again.
 */
import { config } from "../core/config";
import axios from "axios";
import * as path from "path";
import { refreshPlexLibrary } from "../integrations/plex";

/** Never ask Plex for a full scan more often than this. */
export const PLEX_HEAL_MIN_INTERVAL_MS = 30 * 60 * 1000;

let lastHealAt = 0;

/** Whether a Plex scan can be requested at all. */
export function plexHealEnabled(): boolean {
  return !!config.plexUrl && !!config.plexToken && process.env.PLEX_REFRESH_ON_MOUNT !== "false";
}

/**
 * Requests a scan of every Plex library. Returns false when skipped because
 * one ran recently or Plex isn't configured.
 */
export async function requestPlexHeal(reason: string, now = Date.now(), refresh: () => Promise<unknown> = () => healUnavailable()): Promise<boolean> {
  if (!plexHealEnabled()) return false;
  if (lastHealAt && now - lastHealAt < PLEX_HEAL_MIN_INTERVAL_MS) return false;
  lastHealAt = now;
  console.log(`[${new Date(now).toISOString()}][plex-heal] All mounts healthy (${reason}) — checking Plex for files it marked unavailable`);
  await refresh();
  return true;
}

export interface HealStatus { at: string | null; items: number; folders: number; full: boolean }
const healStatus: HealStatus = { at: null, items: 0, folders: 0, full: false };

/** What the last recovery check found: items Plex marked unavailable and folders rescanned. */
export function getHealStatus(): HealStatus {
  return { ...healStatus };
}

/** More unavailable folders than this and the whole library is rescanned instead. */
export const HEAL_MAX_FOLDERS = 300;
const PAGE_SIZE = 1000;

export interface UnavailableScan { sections: Map<string, Set<string>>; items: number }

/**
 * Lists the folders holding files Plex marks unavailable (Media deletedAt),
 * per library section. Reads Plex's own listing, so it costs no mount reads.
 */
export async function findUnavailableFolders(
  get: (url: string) => Promise<any> = plexGet,
): Promise<UnavailableScan> {
  const sections = new Map<string, Set<string>>();
  let items = 0;
  const dirs = (await get("/library/sections"))?.MediaContainer?.Directory || [];
  for (const d of dirs) {
    const type = d.type === "movie" ? 1 : d.type === "show" ? 4 : null;
    if (!type) continue;
    const key = String(d.key);
    for (let start = 0; ; start += PAGE_SIZE) {
      const mc = (await get(`/library/sections/${key}/all?type=${type}&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`))?.MediaContainer;
      const meta: any[] = mc?.Metadata || [];
      for (const m of meta) {
        for (const media of m.Media || []) {
          if (!media.deletedAt) continue;
          items++;
          for (const part of media.Part || []) {
            if (!part.file) continue;
            if (!sections.has(key)) sections.set(key, new Set());
            sections.get(key)!.add(path.posix.dirname(String(part.file)));
          }
        }
      }
      const total = Number(mc?.totalSize ?? mc?.size ?? 0);
      if (meta.length < PAGE_SIZE || (total && start + PAGE_SIZE >= total)) break;
    }
  }
  return { sections, items };
}

async function plexGet(pathAndQuery: string): Promise<any> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}${pathAndQuery}`, {
    headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
    timeout: 60000,
  });
  return res.data;
}

/**
 * Brings back what Plex marked unavailable: rescans just the folders involved
 * (minutes) instead of every library (hours on network mounts). A section with
 * more than HEAL_MAX_FOLDERS such folders gets one full rescan. If Plex's
 * listing can't be read, falls back to rescanning everything.
 */
export async function healUnavailable(
  get: (url: string) => Promise<any> = plexGet,
  scanFolder: (key: string, folder: string) => Promise<unknown> = (key, folder) =>
    axios.get(`${config.plexUrl.replace(/\/$/, "")}/library/sections/${key}/refresh?path=${encodeURIComponent(folder)}`, { headers: { "X-Plex-Token": config.plexToken }, timeout: 10000 }),
  scanSection: (key?: string) => Promise<unknown> = refreshPlexLibrary,
): Promise<{ folders: number; sections: number; items: number; full: boolean }> {
  let found: UnavailableScan;
  try {
    found = await findUnavailableFolders(get);
  } catch {
    await scanSection();
    return { folders: 0, sections: 0, items: 0, full: true };
  }
  let folders = 0;
  let full = 0;
  for (const [key, set] of found.sections) {
    if (set.size > HEAL_MAX_FOLDERS) {
      full++;
      await scanSection(key);
      continue;
    }
    for (const folder of set) {
      try { await scanFolder(key, folder); folders++; } catch { /* Plex busy; the next heal retries */ }
    }
  }
  const ts = new Date().toISOString();
  Object.assign(healStatus, { at: ts, items: found.items, folders, full: full > 0 });
  if (found.items === 0) console.log(`[${ts}][plex-heal] Nothing in Plex is marked unavailable; no rescan needed`);
  else console.log(`[${ts}][plex-heal] ${found.items} unavailable item(s): rescanning ${folders} folder(s)${full ? ` and ${full} whole librar${full === 1 ? "y" : "ies"}` : ""}`);
  return { folders, sections: found.sections.size, items: found.items, full: full > 0 };
}

/**
 * Plex's "Update my library automatically" watches folders for changes. A
 * network mount never reports changes, so the only event Plex sees is the
 * mount disappearing (SchroDrive restarting, a reboot), and the scan that
 * follows marks every file unavailable. Returns a warning when it is on.
 */
export function plexAutoUpdateWarning(prefs: any[]): string | null {
  const pref = (prefs || []).find((p: any) => p?.id === "FSEventLibraryUpdatesEnabled");
  const on = pref && (pref.value === true || pref.value === "1" || pref.value === 1 || pref.value === "true");
  if (!on) return null;
  return 'Plex "Update my library automatically" is on. Mounts never report changes, so it only reacts to them disappearing during a restart, '
    + "and the scan that follows marks every file unavailable. Turn it off in Plex (Settings > Library); "
    + "periodic scans and SchroDrive's library refresh still pick up new titles.";
}

/** Logs plexAutoUpdateWarning's advice once at startup when it applies. */
export async function checkPlexLibrarySettings(): Promise<void> {
  if (!config.plexUrl || !config.plexToken) return;
  try {
    const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}/:/prefs`, {
      headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
      timeout: 10000,
    });
    const warning = plexAutoUpdateWarning(res.data?.MediaContainer?.Setting || []);
    if (warning) console.warn(`[${new Date().toISOString()}][plex-heal] ${warning}`);
  } catch {
    // Plex unreachable or not the owner token; nothing to advise
  }
}

/**
 * Checks every few hours too: Plex's own scheduled scans can still catch a
 * mount mid-remount. Only runs when every mount is working, since a rescan
 * of a missing mount would mark more files unavailable, not fewer.
 */
export function schedulePeriodicHeal(mountsHealthy: () => Promise<boolean>, everyMs = 6 * 60 * 60 * 1000): void {
  if (!plexHealEnabled()) return;
  setInterval(async () => {
    try {
      if (await mountsHealthy()) await requestPlexHeal("periodic check");
    } catch { /* next time */ }
  }, everyMs);
}

/** Test hook. */
export function resetPlexHeal(): void {
  lastHealAt = 0;
}
