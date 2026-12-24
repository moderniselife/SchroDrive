/**
 * SchroDrive — Plex Media Server Integration
 *
 * Provides watchlist polling and library refresh for Plex Media Server.
 * Polls the user's Plex watchlist at a configurable interval and triggers
 * torrent searches for new items via the indexer (Prowlarr/Jackett).
 *
 * @module plex
 */

import axios from "axios";
import { config } from "../core/config";

// =============================================================================
// Types
// =============================================================================

/** A single item from a Plex watchlist or library section. */
export interface PlexWatchlistItem {
  /** Plex rating key (unique identifier). */
  ratingKey: string;
  /** Title of the media item. */
  title: string;
  /** Release year (may be undefined for upcoming content). */
  year?: number;
  /** Media type: 'movie' or 'show'. */
  type: "movie" | "show";
  /** GUID string from Plex (e.g. 'tmdb://12345' or 'tvdb://67890'). */
  guid?: string;
  /** Alternative GUIDs provided by Plex. */
  guids?: Array<{ id: string }>;
  /** Poster thumbnail URL. */
  thumb?: string;
}

/** A Plex library section (e.g. "Movies", "TV Shows"). */
export interface PlexLibrarySection {
  /** Section key identifier. */
  key: string;
  /** Section title. */
  title: string;
  /** Section type (e.g. 'movie', 'show'). */
  type: string;
}

// =============================================================================
// Plex API Client
// =============================================================================

const PLEX_DISCOVER_URL = "https://discover.provider.plex.tv";

/**
 * Fetches the current user's Plex watchlist.
 *
 * Uses the Plex Discover API at discover.provider.plex.tv which
 * requires a valid Plex authentication token.
 *
 * @returns Array of watchlist items with title, year, type, and GUID info
 */
export async function getPlexWatchlist(): Promise<PlexWatchlistItem[]> {
  const token = config.plexToken;
  if (!token) {
    console.warn(`[${new Date().toISOString()}][plex] No PLEX_TOKEN configured — skipping watchlist fetch`);
    return [];
  }

  const url = `${PLEX_DISCOVER_URL}/library/sections/watchlist/all`;
  console.log(`[${new Date().toISOString()}][plex] GET ${url}`);

  try {
    const res = await axios.get(url, {
      headers: {
        "X-Plex-Token": token,
        "X-Plex-Client-Identifier": "schrodrive",
        "X-Plex-Product": "SchroDrive",
        "X-Plex-Version": "0.2.0",
        Accept: "application/json",
      },
      timeout: 15000,
    });

    const items = res.data?.MediaContainer?.Metadata || [];
    const mapped: PlexWatchlistItem[] = items.map((item: any) => ({
      ratingKey: item.ratingKey,
      title: item.title,
      year: item.year ?? undefined,
      type: item.type === "movie" ? "movie" : "show",
      guid: item.guid,
      guids: item.Guid || [],
      thumb: item.thumb,
    }));

    console.log(`[${new Date().toISOString()}][plex] Watchlist: ${mapped.length} items`);
    return mapped;
  } catch (err: any) {
    console.error(`[${new Date().toISOString()}][plex] Watchlist fetch failed:`, err?.message || String(err));
    return [];
  }
}

/**
 * Lists all library sections from the configured Plex server.
 *
 * @returns Array of library sections with key, title, and type
 */
export async function getPlexLibrarySections(): Promise<PlexLibrarySection[]> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return [];

  const url = `${plexUrl}/library/sections`;
  console.log(`[${new Date().toISOString()}][plex] GET ${url}`);

  try {
    const res = await axios.get(url, {
      headers: {
        "X-Plex-Token": token,
        Accept: "application/json",
      },
      timeout: 10000,
    });

    const sections = res.data?.MediaContainer?.Directory || [];
    return sections.map((s: any) => ({
      key: s.key,
      title: s.title,
      type: s.type,
    }));
  } catch (err: any) {
    console.error(`[${new Date().toISOString()}][plex] Library sections fetch failed:`, err?.message || String(err));
    return [];
  }
}

/**
 * Triggers a library scan/refresh on the Plex server.
 *
 * If a section key is provided, only that section is refreshed.
 * Otherwise, all sections are refreshed.
 *
 * @param sectionKey - Optional specific library section to refresh
 */
export async function refreshPlexLibrary(sectionKey?: string): Promise<void> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return;

  const sections = sectionKey
    ? [{ key: sectionKey }]
    : await getPlexLibrarySections();

  for (const section of sections) {
    const url = `${plexUrl}/library/sections/${section.key}/refresh`;
    console.log(`[${new Date().toISOString()}][plex] POST ${url}`);
    try {
      await axios.get(url, {
        headers: { "X-Plex-Token": token },
        timeout: 10000,
      });
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][plex] Refresh failed for section ${section.key}:`, err?.message || String(err));
    }
  }
}

/**
 * Extracts a TMDB ID from Plex GUID strings.
 *
 * Plex provides GUIDs like 'tmdb://12345' or 'com.plexapp.agents.themoviedb://12345'.
 *
 * @param item - Plex watchlist item with guid/guids fields
 * @returns TMDB ID as a number, or undefined if not found
 */
export function extractTmdbId(item: PlexWatchlistItem): number | undefined {
  // Check the main guid field
  const tmdbMatch = item.guid?.match(/tmdb:\/\/(\d+)/);
  if (tmdbMatch) return Number(tmdbMatch[1]);

  // Check alternative guids array
  for (const g of item.guids || []) {
    const match = g.id?.match(/tmdb:\/\/(\d+)/);
    if (match) return Number(match[1]);
  }

  return undefined;
}

/**
 * Extracts a TVDB ID from Plex GUID strings.
 *
 * @param item - Plex watchlist item with guid/guids fields
 * @returns TVDB ID as a number, or undefined if not found
 */
export function extractTvdbId(item: PlexWatchlistItem): number | undefined {
  const tvdbMatch = item.guid?.match(/tvdb:\/\/(\d+)/);
  if (tvdbMatch) return Number(tvdbMatch[1]);

  for (const g of item.guids || []) {
    const match = g.id?.match(/tvdb:\/\/(\d+)/);
    if (match) return Number(match[1]);
  }

  return undefined;
}

const PLEX_DOWN_MS = 5 * 60_000;
let plexDownSince = { asked: 0, said: false };

/**
 * Checks if there are any active streaming sessions on the Plex server.
 *
 * @returns `true` if Plex has active streaming sessions.
 */
export async function isPlexStreaming(): Promise<boolean> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return false;

  // Asked every few seconds from many places: one that is switched off is left alone for a while
  if (Date.now() - plexDownSince.asked < PLEX_DOWN_MS) return false;

  const url = `${plexUrl.replace(/\/$/, '')}/status/sessions`;
  try {
    const res = await axios.get(url, {
      headers: {
        "X-Plex-Token": token,
        Accept: "application/json",
      },
      timeout: 5000,
    });

    if (plexDownSince.said) console.log(`[${new Date().toISOString()}][plex] Plex answers again`);
    plexDownSince = { asked: 0, said: false };
    const size = Number(res.data?.MediaContainer?.size ?? 0);
    return size > 0;
  } catch (err: any) {
    // Nothing is listening there: a server that is off, not one that is slow
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/.test(`${err?.code} ${err?.message}`)) {
      if (!plexDownSince.said) console.warn(`[${new Date().toISOString()}][plex] Plex isn't running at ${plexUrl}; asking again every ${PLEX_DOWN_MS / 60_000} minutes. Clear PLEX_URL if you don't use it any more`);
      plexDownSince = { asked: Date.now(), said: true };
      return false;
    }
    console.error(`[${new Date().toISOString()}][plex] Failed to check Plex streaming sessions:`, err?.message || String(err));
    return false;
  }
}

/** True while Plex is scanning a library (finding new or removed files). */
export async function isPlexScanning(): Promise<boolean> {
  return (await plexScanActivity()) !== null;
}

/** What Plex is scanning right now ("Scanning Movies, 21%"), or null. */
export async function plexScanActivity(): Promise<string | null> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return null;
  const res = await axios.get(`${plexUrl.replace(/\/$/, '')}/activities`, {
    headers: { "X-Plex-Token": token, Accept: "application/json" },
    timeout: 5000,
  });
  const scans = (res.data?.MediaContainer?.Activity || []).filter((a: any) => a?.type === "library.update.section");
  if (!scans.length) return null;
  return scans.map((a: any) => `${a.title || "Scanning"}${typeof a.progress === "number" ? `, ${a.progress}%` : ""}`).join("; ");
}

/**
 * Stops any Plex library scan that is running. Used just before SchroDrive's
 * mounts go away (shutdown) and before they are back (startup): a scan that
 * runs while a mount is missing marks every file under it unavailable.
 * Returns how many sections were asked to stop. Never throws.
 */
export async function cancelPlexScans(timeoutMs = 4000): Promise<number> {
  const plexUrl = config.plexUrl;
  const token = config.plexToken;
  if (!plexUrl || !token) return 0;
  const base = plexUrl.replace(/\/$/, "");
  try {
    const res = await axios.get(`${base}/library/sections`, {
      headers: { "X-Plex-Token": token, Accept: "application/json" },
      timeout: timeoutMs,
    });
    const sections: any[] = res.data?.MediaContainer?.Directory || [];
    const results = await Promise.allSettled(sections.map((s) =>
      axios.delete(`${base}/library/sections/${s.key}/refresh`, { headers: { "X-Plex-Token": token }, timeout: timeoutMs })));
    return results.filter((r) => r.status === "fulfilled").length;
  } catch {
    return 0;
  }
}

/**
 * Concurrent check across all configured media servers (Plex, Jellyfin, Emby)
 * to determine if any active streaming sessions are running.
 *
 * @returns `true` if any media server has active playback.
 */
export async function isAnyMediaServerStreaming(): Promise<boolean> {
  // Use require inline to prevent import-time side effects
  const { isJellyfinStreaming } = require("./jellyfin");
  const { isEmbyStreaming } = require("./emby");

  try {
    const results = await Promise.all([
      isPlexStreaming().catch(() => false),
      isJellyfinStreaming().catch(() => false),
      isEmbyStreaming().catch(() => false),
    ]);
    return results.some(Boolean);
  } catch (err: any) {
    return false;
  }
}

