/**
 * SchroDrive — Unified Media Server Watchlist Poller
 *
 * Polls watchlists from all configured media servers (Plex, Jellyfin, Emby)
 * at a configurable interval. When new items are detected, they are searched
 * via the indexer (Prowlarr/Jackett) and the best torrent is added to the
 * configured debrid providers (RealDebrid/TorBox).
 *
 * After a successful torrent add, the relevant media server library is
 * refreshed to pick up the new content.
 *
 * @module mediaServerWatchlist
 */

import { nonOverlapping } from "../core/utils";
import { config } from "../core/config";
import { isWatchlistProcessed, markWatchlistProcessed, getProcessedWatchlistKeys } from "../core/db";
import { getPlexWatchlist, extractTmdbId, refreshPlexLibrary, isAnyMediaServerStreaming, type PlexWatchlistItem } from "../integrations/plex";
import { getJellyfinWatchlist, refreshJellyfinLibrary, type JellyfinWatchlistItem } from "../integrations/jellyfin";
import { getEmbyWatchlist, refreshEmbyLibrary, type EmbyWatchlistItem } from "../integrations/emby";
import { getTraktWatchlist, isTraktConfigured, type TraktWatchlistItem } from "../integrations/trakt";
import { getMdblistWatchlist, isMdblistConfigured, type MdblistWatchlistItem } from "../integrations/mdblist";
import { getListrrWatchlist, isListrrConfigured, type ListrrWatchlistItem } from "../integrations/listrr";
import { searchIndexer, pickBestResult, getMagnet, getMagnetOrResolve, getProviderName, isIndexerConfigured } from "../indexers/index";
import { registry } from "../providers";

// =============================================================================
// Types
// =============================================================================

/** Normalised watchlist item from any media server or list service. */
interface UnifiedWatchlistItem {
  /** Unique key for deduplication (source:id). */
  key: string;
  /** Source service. */
  source: "plex" | "jellyfin" | "emby" | "trakt" | "mdblist" | "listrr";
  /** Title of the media item. */
  title: string;
  /** Release year. */
  year?: number;
  /** Media type. */
  type: "movie" | "show";
  /** TMDB ID if available. */
  tmdbId?: number;
  /** IMDB ID if available (used for scraper searches). */
  imdbId?: string;
}

// =============================================================================
// Normalisation
// =============================================================================

/**
 * Normalises watchlist items from all configured media servers into a
 * unified format for processing.
 */
async function fetchAllWatchlists(): Promise<UnifiedWatchlistItem[]> {
  const items: UnifiedWatchlistItem[] = [];

  // Plex
  if (config.plexToken) {
    try {
      const plexItems = await getPlexWatchlist();
      for (const item of plexItems) {
        items.push({
          key: `plex:${item.ratingKey}`,
          source: "plex",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: extractTmdbId(item),
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Plex fetch error:`, err?.message || String(err));
    }
  }

  // Jellyfin
  if (config.jellyfinUrl && config.jellyfinApiKey) {
    try {
      const jfItems = await getJellyfinWatchlist();
      for (const item of jfItems) {
        items.push({
          key: `jellyfin:${item.id}`,
          source: "jellyfin",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: item.tmdbId,
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Jellyfin fetch error:`, err?.message || String(err));
    }
  }

  // Emby
  if (config.embyUrl && config.embyApiKey) {
    try {
      const embyItems = await getEmbyWatchlist();
      for (const item of embyItems) {
        items.push({
          key: `emby:${item.id}`,
          source: "emby",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: item.tmdbId,
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Emby fetch error:`, err?.message || String(err));
    }
  }

  // Trakt
  if (isTraktConfigured()) {
    try {
      const traktItems = await getTraktWatchlist();
      for (const item of traktItems) {
        items.push({
          key: `trakt:${item.id}`,
          source: "trakt",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: item.tmdbId,
          imdbId: item.imdbId,
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Trakt fetch error:`, err?.message || String(err));
    }
  }

  // Mdblist
  if (isMdblistConfigured()) {
    try {
      const mdbItems = await getMdblistWatchlist();
      for (const item of mdbItems) {
        items.push({
          key: `mdblist:${item.id}`,
          source: "mdblist",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: item.tmdbId,
          imdbId: item.imdbId,
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Mdblist fetch error:`, err?.message || String(err));
    }
  }

  // Listrr
  if (isListrrConfigured()) {
    try {
      const listrrItems = await getListrrWatchlist();
      for (const item of listrrItems) {
        items.push({
          key: `listrr:${item.tmdbId || item.id}`,
          source: "listrr",
          title: item.title,
          year: item.year,
          type: item.type,
          tmdbId: item.tmdbId,
        });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Listrr fetch error:`, err?.message || String(err));
    }
  }

  return items;
}

// =============================================================================
// Poller
// =============================================================================

/** In-memory cache of processed keys, hydrated from SQLite at startup. */
let processed = new Set<string>();

/** Whether the processed set has been hydrated from the database. */
let processedHydrated = false;

/**
 * Builds a search query string from a watchlist item.
 *
 * @param item - Normalised watchlist item
 * @returns Search query string or undefined if not enough info
 */
function buildSearchQuery(item: UnifiedWatchlistItem): string | undefined {
  let query = item.title;
  if (item.year) query += ` ${item.year}`;
  if (item.tmdbId) query += ` TMDB${item.tmdbId}`;
  return query || undefined;
}

/**
 * Determines the best torrent categories for the media type.
 */
function categoriesForType(type: "movie" | "show"): string[] {
  // Category 5000 covers both movies and TV on most indexers
  return ["5000"];
}

/**
 * Refreshes the library for the media server that sourced this item.
 */
async function refreshSourceLibrary(source: UnifiedWatchlistItem["source"]): Promise<void> {
  switch (source) {
    case "plex":
      // With SchroDrive's own mounts, new files trigger a scan of just their
      // folder when they appear. A full scan now would find nothing new (the
      // download has only just been added) and costs hours on big libraries.
      if (!config.runMount) await refreshPlexLibrary();
      break;
    case "jellyfin":
      await refreshJellyfinLibrary();
      break;
    case "emby":
      await refreshEmbyLibrary();
      break;
    case "trakt":
    case "mdblist":
    case "listrr":
      // List services don't have libraries to refresh
      break;
  }
}

/**
 * Processes a single watchlist item — searches, adds to debrid, refreshes library.
 *
 * @param item - Normalised watchlist item to process
 * @returns true if the item was successfully processed (torrent added)
 */
async function processWatchlistItem(item: UnifiedWatchlistItem): Promise<boolean> {
  const query = buildSearchQuery(item);
  if (!query) {
    console.warn(`[${new Date().toISOString()}][watchlist] Cannot build query for: ${item.key}`);
    return false;
  }

  const categories = categoriesForType(item.type);
  const indexerName = getProviderName();

  console.log(`[${new Date().toISOString()}][watchlist→${indexerName}] Searching: "${query}"`);
  const t0 = Date.now();
  const results = await searchIndexer(query, { categories });
  console.log(`[${new Date().toISOString()}][watchlist→${indexerName}] ${results.length} results (${Date.now() - t0}ms)`);

  const best = pickBestResult(results);
  if (!best) {
    console.warn(`[${new Date().toISOString()}][watchlist] No results for: "${query}"`);
    return false;
  }

  // Try to get a magnet URI — try best first, then scan other candidates
  let magnet: string | undefined = undefined;
  let chosenTitle: string = (best as any)?.title || query;
  const sorted = results
    .slice()
    .sort((a, b) => (Number(b.seeders) || 0) - (Number(a.seeders) || 0) || (Number(b.size) || 0) - (Number(a.size) || 0));

  for (const cand of [best, ...sorted.filter((x) => x !== best)]) {
    magnet = getMagnet(cand);
    if (!magnet) {
      try {
        magnet = await getMagnetOrResolve(cand);
      } catch (e: any) {
        console.warn(`[${new Date().toISOString()}][watchlist] Magnet resolve failed:`, e?.message || String(e));
      }
    }
    if (magnet) {
      chosenTitle = (cand as any)?.title || chosenTitle;
      break;
    }
  }

  if (!magnet) {
    console.warn(`[${new Date().toISOString()}][watchlist] No magnet found for: "${query}"`);
    return false;
  }

  // Check for duplicates
  const { exists: hasExisting, unknown } = await registry.checkExistingAcrossAll(chosenTitle);
  if (unknown) {
    // A provider couldn't be checked; throwing leaves the item for the next poll
    throw new Error("duplicate check incomplete (provider rate limited or unreachable)");
  }
  if (hasExisting) {
    console.log(`[${new Date().toISOString()}][watchlist] Skipping duplicate: "${chosenTitle}"`);
    return true; // Mark as processed since it already exists
  }

  // Add to all configured debrid providers
  const addStrategy = (config as any).addStrategy || 'all';
  const { results: addResults } = await registry.addMagnetWithStrategy(magnet, chosenTitle, addStrategy);
  const added = addResults.some(r => r.success);

  // Refresh the source media server library after successful add
  if (added) {
    try {
      await refreshSourceLibrary(item.source);
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][watchlist] Library refresh failed:`, err?.message || String(err));
    }
  }

  return added;
}

/**
 * Single tick of the watchlist poller — fetches all watchlists,
 * processes new items, and adds torrents.
 */
async function pollOnce(): Promise<void> {
  try {
    const isStreaming = await isAnyMediaServerStreaming();
    if (isStreaming) {
      console.log(`[${new Date().toISOString()}][watchlist] Active media stream detected. Skipping watchlist poll to avoid debrid rate limits.`);
      return;
    }

    console.log(`[${new Date().toISOString()}][watchlist] Polling all configured media servers...`);
    const items = await fetchAllWatchlists();
    console.log(`[${new Date().toISOString()}][watchlist] Total watchlist items: ${items.length}`);

    let newCount = 0;
    for (const item of items) {
      // Check in-memory cache first, then fall back to DB
      if (processed.has(item.key) || isWatchlistProcessed(item.key)) {
        // Ensure the in-memory cache stays in sync
        processed.add(item.key);
        continue;
      }

      try {
        const success = await processWatchlistItem(item);
        if (success) {
          processed.add(item.key);
          markWatchlistProcessed(item.key, item.source, item.title);
          newCount++;
        } else {
          // Still mark as processed to avoid hammering the indexer
          // Item will be retried if the user re-adds or if DB is pruned after 30 days
          processed.add(item.key);
          markWatchlistProcessed(item.key, item.source, item.title);
        }
      } catch (err: any) {
        console.error(`[${new Date().toISOString()}][watchlist] Error processing ${item.key}:`, err?.message || String(err));
        // Don't add to processed — will retry next tick
      }
    }

    if (newCount > 0) {
      console.log(`[${new Date().toISOString()}][watchlist] Processed ${newCount} new item(s)`);
    }
  } catch (err: any) {
    console.error(`[${new Date().toISOString()}][watchlist] Poll error:`, err?.message || String(err));
  }
}

/**
 * Starts the unified media server watchlist poller.
 *
 * Checks if at least one media server and one indexer are configured,
 * then polls at the configured interval.
 *
 * @throws Error if no indexer or media server is configured
 */
export function startWatchlistPoller(): void {
  // Verify at least one media server is configured
  const hasMediaServer =
    !!config.plexToken ||
    (!!config.jellyfinUrl && !!config.jellyfinApiKey) ||
    (!!config.embyUrl && !!config.embyApiKey);

  const hasWatchlistSource =
    hasMediaServer ||
    isTraktConfigured() ||
    isMdblistConfigured() ||
    isListrrConfigured();

  if (!hasWatchlistSource) {
    console.warn(`[${new Date().toISOString()}][watchlist] No media server or watchlist source configured — watchlist poller disabled`);
    console.warn(`[${new Date().toISOString()}][watchlist] Set PLEX_TOKEN, JELLYFIN_URL+JELLYFIN_API_KEY, or EMBY_URL+EMBY_API_KEY`);
    return;
  }

  if (!isIndexerConfigured()) {
    console.warn(`[${new Date().toISOString()}][watchlist] No indexer configured — watchlist poller disabled`);
    return;
  }

  const intervalMs = Math.max(30, config.watchlistPollIntervalSeconds) * 1000;

  const servers: string[] = [];
  if (config.plexToken) servers.push("Plex");
  if (config.jellyfinUrl) servers.push("Jellyfin");
  if (config.embyUrl) servers.push("Emby");
  if (isTraktConfigured()) servers.push("Trakt");
  if (isMdblistConfigured()) servers.push("Mdblist");
  if (isListrrConfigured()) servers.push("Listrr");

  console.log(`[${new Date().toISOString()}][watchlist] Starting poller — servers: ${servers.join(", ")}, interval: ${Math.round(intervalMs / 1000)}s`);

  // Hydrate processed set from SQLite on first start
  if (!processedHydrated) {
    try {
      processed = getProcessedWatchlistKeys();
      processedHydrated = true;
      console.log(`[${new Date().toISOString()}][watchlist] Hydrated ${processed.size} processed keys from database`);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][watchlist] Failed to hydrate from database: ${err?.message}`);
      processedHydrated = true; // Don't retry every tick
    }
  }

  // Initial poll after a short delay to let mounts stabilise
  const poll = nonOverlapping(pollOnce);
  setTimeout(() => {
    void poll();
    setInterval(poll, intervalMs);
  }, 10000);
}
