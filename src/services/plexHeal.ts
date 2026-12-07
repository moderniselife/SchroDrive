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
export async function requestPlexHeal(reason: string, now = Date.now(), refresh = refreshPlexLibrary): Promise<boolean> {
  if (!plexHealEnabled()) return false;
  if (lastHealAt && now - lastHealAt < PLEX_HEAL_MIN_INTERVAL_MS) return false;
  lastHealAt = now;
  console.log(`[${new Date(now).toISOString()}][plex-heal] All mounts healthy (${reason}) — asking Plex to rescan so files it marked unavailable come back`);
  await refresh();
  return true;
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

/** Test hook. */
export function resetPlexHeal(): void {
  lastHealAt = 0;
}
