/**
 * Plex recovery after mount outages.
 *
 * When Plex scans while a mount is down or still empty (after a reboot, a
 * crash or a remount), it marks every file under that mount as unavailable.
 * Those items only come back when Plex scans again with the mount working.
 * This asks Plex for that scan as soon as every mount is healthy again.
 */
import { config } from "../core/config";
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

/** Test hook. */
export function resetPlexHeal(): void {
  lastHealAt = 0;
}
