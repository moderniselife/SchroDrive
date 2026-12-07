/**
 * Turns "this file won't read" into something Plex can act on.
 *
 * When a file Plex lists can't be read (removed or replaced at the source, a
 * dead debrid link), pressing Play fails with an error. Asking Plex to rescan
 * that one folder makes it notice: a removed file is marked unavailable, a
 * replacement shows up, and the other versions of the title keep playing.
 * Folder rescans are cheap, but each folder is asked at most once per
 * REPAIR_COOLDOWN_MS so a persistently broken folder can't flood Plex.
 */
import * as path from "path";
import axios from "axios";
import { config } from "../core/config";

export const REPAIR_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const SECTIONS_TTL_MS = 60 * 60 * 1000;

interface SectionLocations { key: string; paths: string[] }
let sectionsCache: { at: number; sections: SectionLocations[] } | null = null;
const lastAsked = new Map<string, number>();

export interface RepairRecord { at: string; file: string; reason: string; rescanned: boolean }
const recent: RepairRecord[] = [];

/** The library section whose folder contains this Plex path (longest match). */
export function sectionForPath(plexPath: string, sections: SectionLocations[]): string | null {
  let best: { key: string; len: number } | null = null;
  for (const s of sections) {
    for (const p of s.paths) {
      const root = p.replace(/\/+$/, "");
      if ((plexPath === root || plexPath.startsWith(root + "/")) && (!best || root.length > best.len)) {
        best = { key: s.key, len: root.length };
      }
    }
  }
  return best?.key ?? null;
}

async function plexSections(now: number): Promise<SectionLocations[]> {
  if (sectionsCache && now - sectionsCache.at < SECTIONS_TTL_MS) return sectionsCache.sections;
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}/library/sections`, {
    headers: { "X-Plex-Token": config.plexToken, Accept: "application/json" },
    timeout: 10000,
  });
  const sections = (res.data?.MediaContainer?.Directory || []).map((d: any) => ({
    key: String(d.key),
    paths: (d.Location || []).map((l: any) => String(l.path)),
  }));
  sectionsCache = { at: now, sections };
  return sections;
}

/**
 * Asks Plex to rescan the folder holding a file it couldn't read. Returns
 * whether a rescan was requested (false: cooling down, not in a library, or
 * Plex not configured). Never throws.
 */
export async function repairPlexFile(
  plexFile: string,
  reason: string,
  now = Date.now(),
  request: (url: string) => Promise<unknown> = (url) => axios.get(url, { headers: { "X-Plex-Token": config.plexToken }, timeout: 10000 }),
  sections: (now: number) => Promise<SectionLocations[]> = plexSections,
): Promise<boolean> {
  const folder = path.posix.dirname(plexFile);
  let rescanned = false;
  try {
    if (!config.plexUrl || !config.plexToken) return false;
    const last = lastAsked.get(folder);
    if (last && now - last < REPAIR_COOLDOWN_MS) return false;
    const key = sectionForPath(plexFile, await sections(now));
    if (!key) return false;
    lastAsked.set(folder, now);
    await request(`${config.plexUrl.replace(/\/$/, "")}/library/sections/${key}/refresh?path=${encodeURIComponent(folder)}`);
    rescanned = true;
    console.log(`[${new Date(now).toISOString()}][plex-repair] ${path.posix.basename(plexFile)} couldn't be read (${reason}); asked Plex to rescan its folder`);
    return true;
  } catch {
    return false;
  } finally {
    recent.unshift({ at: new Date(now).toISOString(), file: plexFile, reason, rescanned });
    recent.length = Math.min(recent.length, 50);
  }
}

/** The most recent unreadable files, newest first. */
export function recentRepairs(): RepairRecord[] {
  return [...recent];
}

/** Test hook. */
export function resetPlexRepair(): void {
  sectionsCache = null;
  lastAsked.clear();
  recent.length = 0;
}
