/**
 * Says whether restarting SchroDrive now would interrupt anyone.
 *
 * A restart takes the mounts away for a minute: playback stops, and a Plex
 * scan running at that moment marks every file it can't see as unavailable.
 * Container updaters (Watchtower's pre-update hook, see
 * scripts/watchtower-pre-update.sh) ask before restarting and try again later
 * when the answer is no. After UPDATE_GUARD_MAX_HOLD_H hours of "no" the update
 * is allowed anyway, so a library that is always scanning still gets updates.
 */
import { isAnyMediaServerStreaming, plexScanActivity } from "../integrations/plex";

const MAX_HOLD_MS = (Number(process.env.UPDATE_GUARD_MAX_HOLD_H) || 6) * 60 * 60 * 1000;
let heldSince: number | null = null;

export interface UpdateSafety {
  safe: boolean;
  reason: string;
}

export async function checkUpdateSafety(
  now = Date.now(),
  streaming: () => Promise<boolean> = isAnyMediaServerStreaming,
  scanning: () => Promise<boolean | string | null> = plexScanActivity,
): Promise<UpdateSafety> {
  const [isStreaming, isScanning] = await Promise.all([streaming().catch(() => false), scanning().catch(() => false)]);
  if (!isStreaming && !isScanning) {
    heldSince = null;
    return { safe: true, reason: "idle" };
  }
  const reason = isStreaming ? "someone is watching" : typeof isScanning === "string" ? `Plex is busy: ${isScanning}` : "Plex is scanning the library";
  heldSince ??= now;
  if (now - heldSince >= MAX_HOLD_MS) {
    heldSince = null;
    return { safe: true, reason: `${reason}, but updates have waited ${Math.round(MAX_HOLD_MS / 3600000)}h` };
  }
  return { safe: false, reason };
}

/** Test hook. */
export function resetUpdateGuard(): void {
  heldSince = null;
}
