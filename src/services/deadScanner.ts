import { magnetFromHash } from "../core/magnet";
import { config } from "../core/config";
import { searchIndexer, pickBestResult, getMagnet, getMagnetOrResolve } from "../indexers/index";
import { registry, type TorrentInfo } from "../providers";
import { getActiveBridges } from "./mount";
import { isAnyMediaServerStreaming } from "../integrations/plex";
import { addToBlacklist, isBlacklisted, loadBlacklist } from "../core/blacklist";
import type { DeadTorrentInfo } from "./webdavBridge";

// ===========================================================================
// Title Cleaning — extract searchable terms from torrent names
// ===========================================================================

/**
 * Strips scene tags, resolution, codec info, and infohashes from torrent names
 * to extract a meaningful search query.
 *
 * Examples:
 *   "The.Big.Bang.Theory.S01.720p.AMZN.WEBRip.x264-GalaxyTV" → "The Big Bang Theory S01"
 *   "5990e29607c45d2027fb614bc621218b1ae706c6" → "" (pure hash — needs fallback)
 *   "Arrested.Development.S05.1080p.NF.WEB.DD5.1.x264-NTb[rartv]" → "Arrested Development S05"
 */
function cleanTorrentTitle(raw: string): string {
  // If it looks like a bare infohash (40 hex chars), it's unsearchable
  if (/^[a-f0-9]{40}$/i.test(raw.trim())) return '';

  let title = raw;

  // Replace dots and underscores with spaces
  title = title.replace(/[._]/g, ' ');

  // Remove content in square brackets (scene tags like [rartv], [EZTVx.to])
  title = title.replace(/\[[^\]]*\]/g, '');

  // Remove content in parentheses (group tags)
  title = title.replace(/\([^)]*\)/g, '');

  // Remove everything after resolution/codec markers
  // Keep the season/episode pattern (S01, S01E01) but strip quality info
  title = title.replace(
    /\s+(2160p|1080p|720p|480p|4K|UHD|HEVC|x265|x264|AVC|AAC|DTS|DD5|DDP5|WEB|WEBRip|WEB-DL|BluRay|BDRip|HDTV|REMUX|NF|AMZN|DSNP|HMAX|ATVP)\b.*/i,
    ''
  );

  // Remove release group suffix (-GroupName)
  title = title.replace(/\s*-\s*[A-Za-z0-9]+\s*$/, '');

  // Collapse multiple spaces and trim
  title = title.replace(/\s+/g, ' ').trim();

  return title;
}

/**
 * SchroDrive — Dead Torrent Scanner
 *
 * Two-phase scanner that detects and replaces dead torrents:
 *
 * 1. **Provider scan** — Checks each provider's torrent list for dead
 *    status (error/failed/stalled). These are torrents that never completed.
 *
 * 2. **Bridge scan** — Checks WebDAV bridges for torrents flagged as dead
 *    due to persistent download failures (423 Locked, timeouts, etc.).
 *    These are torrents that *were* completed but can no longer be accessed.
 *
 * Dead torrents are deleted from the provider, blacklisted (to prevent
 * re-adding the same broken torrent), and a replacement search is queued.
 *
 * @module deadScanner
 */

// ===========================================================================
// Helpers
// ===========================================================================

/**
 * Extracts a meaningful title from a torrent object.
 */
function torrentTitleLike(t: TorrentInfo): string {
  return t?.name || t?.filename || '';
}

/**
 * Extracts the infohash from a magnet URI.
 * `magnet:?xt=urn:btih:HASH&dn=...` → `hash` (lowercase)
 */
function extractHashFromMagnet(magnet: string): string | null {
  const match = magnet.match(/btih:([a-f0-9]{40}|[a-z2-7]{32,})/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Extracts the infohash from a Prowlarr/Jackett result object.
 * Checks the result's hash fields AND any embedded magnet URLs.
 */
function extractHashFromResult(r: any): string | null {
  // Direct hash fields
  const directHash = (r?.infoHash || r?.infohash || r?.hash || '').toString().trim().toLowerCase();
  if (/^[a-f0-9]{40}$/.test(directHash)) return directHash;

  // From embedded magnet URL
  const magnetUrl = r?.magnetUrl || r?.guid || r?.link || '';
  if (typeof magnetUrl === 'string' && magnetUrl.startsWith('magnet:')) {
    return extractHashFromMagnet(magnetUrl);
  }

  return null;
}

/**
 * Adds a magnet unless the account already holds that hash, so repeated scans
 * cannot pile up copies of the same torrent.
 */
export async function addMagnetOnce(
  provider: { listTorrents(): Promise<TorrentInfo[]>; addMagnet(magnet: string, name?: string): Promise<unknown>; addMagnetIfCached?(magnet: string, name?: string): Promise<unknown> },
  magnet: string,
  name?: string,
  /** Nobody seeds it: only worth adding where it is there already. */
  dead = false,
): Promise<void> {
  const hash = extractHashFromMagnet(magnet);
  if (hash) {
    const existing = await provider.listTorrents().catch(() => [] as TorrentInfo[]);
    if (existing.some(t => String(t.raw?.hash || '').toLowerCase() === hash)) return;
  }
  if (dead && config.repairCachedOnly && provider.addMagnetIfCached) await provider.addMagnetIfCached(magnet, name);
  else await provider.addMagnet(magnet, name);
}

/**
 * Search queries for a torrent name, most specific first. Season packs are written many ways
 * ("SEASON 11 S11 COMPLETE", "Season 1-5 S01-S05 + Extras"); indexers match "Show S11" best.
 *
 *   "The.Big.Bang.Theory.SEASON.11.S11.COMPLETE.720p…" → ["The Big Bang Theory SEASON 11 S11 COMPLETE", "The Big Bang Theory S11"]
 *   "F Is for Family (2015) Season 1-5 S01-S05 + Extras (1080p…)" → […, "F Is for Family S01-S05", "F Is for Family complete series"]
 */
export function searchQueriesFor(raw: string): string[] {
  const first = cleanTorrentTitle(raw);
  if (!first) return [];
  const out = [first];
  const words = first.replace(/\+\s*extras?/ig, ' ').replace(/\bcomplete\b/ig, ' ').replace(/\s+/g, ' ').trim();
  // The show: everything before the first season marker
  const show = words.split(/\s+(?:S\d{1,2}\b|season\s+\d)/i)[0].trim();
  const range = words.match(/\bS(\d{1,2})\s*-\s*S(\d{1,2})\b/i) || words.match(/\bseasons?\s+(\d{1,2})\s*-\s*(\d{1,2})\b/i);
  const single = words.match(/\bS(\d{1,2})\b(?!\s*-\s*S?\d)/i) || words.match(/\bseason\s+(\d{1,2})\b(?!\s*-)/i);
  const pad = (n: string) => n.padStart(2, '0');
  if (show && show !== words) {
    if (range) {
      out.push(`${show} S${pad(range[1])}-S${pad(range[2])}`, `${show} complete series`);
    } else if (single) {
      out.push(`${show} S${pad(single[1])}`);
    }
  }
  return [...new Set(out.filter(q => q.length > 2))];
}

/**
 * Attempts to re-add a dead torrent by searching the indexer and
 * adding the magnet to all configured providers.
 *
 * Ensures we don't re-add the same broken torrent by:
 * 1. Blacklist check (name-based, bidirectional substring match)
 * 2. Infohash exclusion (exact match against the dead torrent's hash)
 *
 * @param rawTitle - Original torrent name (will be cleaned for search).
 * @param excludeProvider - Provider to skip when adding (optional).
 * @param excludeHashes - Set of infohashes to exclude from results.
 */
async function tryReaddViaIndexer(
  rawTitle: string,
  excludeProvider?: string,
  excludeHashes?: Set<string>,
): Promise<boolean> {
  // Clean the torrent name into searchable queries, most specific first
  const queries = searchQueriesFor(rawTitle);
  if (queries.length === 0) {
    console.warn(`[${new Date().toISOString()}][dead-scan] unsearchable title (raw hash or garbage)`, { rawTitle });
    return false;
  }

  let searchTitle = queries[0];
  let results: any[] = [];
  let filteredResults: any[] = [];
  for (const q of queries) {
    searchTitle = q;
    console.log(`[${new Date().toISOString()}][dead-scan] searching for replacement: "${searchTitle}" (from: "${rawTitle}", excluding ${excludeHashes?.size || 0} hash(es))`);
    results = await searchIndexer(searchTitle);
    filteredResults = results.filter((r: any) => viable(r, excludeHashes));
    if (filteredResults.length > 0) break;
  }

  if (filteredResults.length === 0) {
    console.warn(`[${new Date().toISOString()}][dead-scan] no viable results for "${searchTitle}" (${results.length} total, all blacklisted or hash-excluded)`);
    return false;
  }
  return addBest(filteredResults, searchTitle, excludeProvider, excludeHashes);
}

/** Not blacklisted and not the dead torrent itself. */
function viable(r: any, excludeHashes?: Set<string>): boolean {
  const resultTitle = r?.title || r?.name || '';

  // Check blacklist (name-based)
  if (isBlacklisted(resultTitle)) return false;

  // Check infohash exclusion (exact match)
  if (excludeHashes && excludeHashes.size > 0) {
    const resultHash = extractHashFromResult(r);
    if (resultHash && excludeHashes.has(resultHash)) {
      console.log(`[${new Date().toISOString()}][dead-scan] skipping result with matching hash: ${resultTitle} (${resultHash})`);
      return false;
    }
  }

  return true;
}

/**
 * Searches the indexer for a viable replacement of `rawTitle` (excluding
 * `excludeHashes`) and adds the best result to the providers.
 *
 * Reusable from anywhere a torrent is known to be dead or legally blocked:
 * the dead scanner's Phase C, a 451 at add-time, a 451 during repair.
 */
export async function findAndAddReplacement(
  rawTitle: string,
  excludeProvider?: string,
  excludeHashes?: Set<string>,
): Promise<boolean> {
  return tryReaddViaIndexer(rawTitle, excludeProvider, excludeHashes);
}

async function addBest(filteredResults: any[], searchTitle: string, excludeProvider?: string, excludeHashes?: Set<string>): Promise<boolean> {
  const best = pickBestResult(filteredResults);
  let magnet = getMagnet(best);
  if (!magnet) {
    try { magnet = await getMagnetOrResolve(best); } catch {}
  }
  if (!magnet) {
    console.warn(`[${new Date().toISOString()}][dead-scan] no magnet for`, { searchTitle });
    return false;
  }

  // Double-check: ensure the chosen result's hash doesn't match an excluded hash
  const chosenHash = extractHashFromMagnet(magnet);
  if (chosenHash && excludeHashes?.has(chosenHash)) {
    console.warn(`[${new Date().toISOString()}][dead-scan] chosen result's magnet hash matches excluded hash — skipping`, { searchTitle, hash: chosenHash });
    return false;
  }

  // Try to add to any configured provider except the one it failed on
  const providers = registry.ordered().filter(p => p.id !== excludeProvider);
  for (const p of providers) {
    try {
      await addMagnetOnce(p, magnet, searchTitle);
      console.log(`[${new Date().toISOString()}][dead-scan] re-added to ${p.displayName}`, { searchTitle, hash: chosenHash });
      return true;
    } catch (e: any) {
      console.warn(`[${new Date().toISOString()}][dead-scan] ${p.id} add failed`, { searchTitle, err: e?.message || String(e) });
    }
  }
  return false;
}

// ===========================================================================
// Phase 1: Provider-based Dead Scan (status = error/failed/stalled)
// ===========================================================================

/** Torrents already repaired once by this process. */
const repairedOnce = new Set<string>();

/** Last progress seen for each unfinished torrent, and when it last moved. */
const progressSeen = new Map<string, { progress: number; since: number; repaired: boolean }>();

/**
 * Picks the torrents whose progress has not moved for `stallMinutes`.
 *
 * Age alone is not enough: a large download that is still advancing must not be
 * deleted and restarted. Each stalled torrent is returned once, so a re-add that
 * does not help is not repeated on every following scan.
 */
export function findStalledTorrents<T extends { id: string; progress: number; raw?: any }>(
  providerId: string,
  torrents: T[],
  stallMinutes: number,
  now: number = Date.now(),
): T[] {
  return torrents.filter(t => {
    // Keyed by info hash where known, because a repair gives the torrent a new ID
    const key = `${providerId}:${t.raw?.hash || t.id}`;
    // Finished torrent: not stalled. A 0% torrent is tracked too — the stall window below
    // already keeps a freshly-queued torrent (still within the window) from being flagged,
    // while catching one stuck at 0% that never started downloading.
    if (t.progress >= 100) return false;

    const seen = progressSeen.get(key);
    if (!seen || t.progress > seen.progress) {
      progressSeen.set(key, { progress: t.progress, since: now, repaired: false });
      return false;
    }
    if (seen.repaired || (now - seen.since) / 60000 < stallMinutes) return false;

    seen.repaired = true;
    return true;
  });
}

/**
 * Scans all providers for torrents with dead status and attempts
 * a 3-phase recovery process (repair → cross-provider → replace).
 *
 * This is SchröDrive's 1-up on Zurg's `enable_repair`:
 * - Phase A: Repair on same provider (re-add same magnet)
 * - Phase B: Cross-provider repair (try adding to a different provider)
 * - Phase C: Delete, blacklist, and search for replacement (existing flow)
 *
 * Pre-emptive repair: Also detects stalling torrents (stuck progress
 * for longer than the configured stall threshold) and attempts repair
 * BEFORE they're flagged as dead.
 */
async function scanProviderDead(): Promise<Record<string, any>> {
  const summary: Record<string, any> = { scanned: {}, repaired: [], crossRepaired: [], readded: [], preemptive: [] };

  for (const provider of registry.enabled()) {
    try {
      const list = await provider.listTorrents();
      const dead = list.filter(t => provider.isTorrentDead(t));

      // Pre-emptive repair: detect stalling torrents (not dead yet, but stuck)
      const stalling = config.preemptiveRepairEnabled
        ? findStalledTorrents(
            provider.id,
            list.filter(t => !provider.isTorrentDead(t)),   // Dead ones are handled separately
            config.preemptiveRepairStallMinutes,
          )
        : [];

      console.log(`[${new Date().toISOString()}][dead-scan] ${provider.displayName}`, {
        total: list.length,
        dead: dead.length,
        stalling: stalling.length,
      });
      summary.scanned[provider.id] = { total: list.length, dead: dead.length, stalling: stalling.length };

      // Pre-emptive repair for stalling torrents
      for (const t of stalling) {
        const title = torrentTitleLike(t);
        if (provider.repairTorrent) {
          try {
            const result = await provider.repairTorrent(t.id, title);
            if (result.repaired) {
              summary.preemptive.push({ provider: provider.id, title });
              console.log(`[${new Date().toISOString()}][dead-scan] pre-emptive repair succeeded`, { provider: provider.id, title });
              continue;
            }
          } catch (e: any) {
            console.warn(`[${new Date().toISOString()}][dead-scan] pre-emptive repair failed`, { provider: provider.id, title, err: e?.message });
          }
        }
      }

      // Process dead torrents with 3-phase recovery
      for (const t of dead) {
        // Mid-scan rate limits make every repair step fail; leave the rest for next time
        if (provider.isRateLimited()) break;

        const title = torrentTitleLike(t);

        // Look the hash up first: a failed repair leaves nothing to look it up from
        let infoHash: string | null = null;
        if (provider.getInfoHash) {
          try { infoHash = await provider.getInfoHash(t.id); } catch {}
        }
        const repairKey = `${provider.id}:${(infoHash || t.id).toLowerCase()}`;

        // Phase A: Try repair on the same provider (like Zurg's enable_repair)
        // A torrent that died again after a repair moves on to replacement.
        // If the provider answers 451 (legally blocked), repairing the same
        // hash is pointless — skip cross-provider repair and replace it.
        let legallyBlocked = false;
        if (config.enableRepair && provider.repairTorrent && !repairedOnce.has(repairKey)) {
          let repairAttempts = 0;
          let repaired = false;

          while (repairAttempts < config.repairMaxAttempts && !repaired) {
            repairAttempts++;
            try {
              const result = await provider.repairTorrent(t.id, title);
              repaired = result.repaired;
              if (!repaired && result.reason === 'legally-blocked') {
                legallyBlocked = true;
                break; // No point re-adding a legally-blocked hash
              }
            } catch (e: any) {
              console.warn(`[${new Date().toISOString()}][dead-scan] repair attempt ${repairAttempts} failed`, {
                provider: provider.id, title, err: e?.message,
              });
            }
          }

          if (repaired) {
            repairedOnce.add(repairKey);
            summary.repaired.push({ provider: provider.id, title, attempts: repairAttempts });
            console.log(`[${new Date().toISOString()}][dead-scan] repaired on same provider`, {
              provider: provider.id, title, attempts: repairAttempts,
            });
            continue; // Skip delete/blacklist/replace — torrent is alive again
          }
        }

        // Phase B: Cross-provider repair — try adding the magnet to OTHER providers
        // This is unique to SchröDrive and goes beyond what Zurg can do.
        // Skipped for legally-blocked (451) torrents: the same hash is blocked
        // everywhere, so re-adding it elsewhere is a wasted, futile request.
        let crossRepaired = false;
        if (config.enableRepair && !legallyBlocked) {
          if (infoHash) {
            const magnet = magnetFromHash(infoHash, title);
    const otherProviders = registry.enabled().filter(p => p.id !== provider.id);

            for (const other of otherProviders) {
              try {
                await addMagnetOnce(other, magnet, title, true);
                crossRepaired = true;
                summary.crossRepaired.push({ from: provider.id, to: other.id, title });
                console.log(`[${new Date().toISOString()}][dead-scan] cross-provider repair: ${provider.id} → ${other.id}`, { title });
                break;
              } catch (e: any) {
                console.warn(`[${new Date().toISOString()}][dead-scan] cross-provider add to ${other.id} failed`, { title, err: e?.message });
              }
            }
          }
        }

        // Phase C: Delete, blacklist, and search for replacement
        // (only if repair and cross-repair both failed, or the torrent is
        //  legally blocked — in which case we must replace it, not re-add it)
        const excludeHashes = new Set<string>(infoHash ? [infoHash.toLowerCase()] : []);

        try {
          await provider.deleteTorrent(t.id);
          console.log(`[${new Date().toISOString()}][dead-scan] deleted dead torrent from ${provider.id}`, { title, id: t.id });
        } catch (e: any) {
          console.warn(`[${new Date().toISOString()}][dead-scan] failed to delete ${t.id} from ${provider.id}`, { err: e?.message });
        }

        if (!crossRepaired) {
          // Blacklist and search for replacement (excluding the dead hash)
          const reason = legallyBlocked
            ? 'Dead torrent (HTTP 451 — Unavailable For Legal Reasons)'
            : `Dead torrent (status: ${t.status})`;
          addToBlacklist(title, reason, provider.id);
          const ok = await tryReaddViaIndexer(title, provider.id, excludeHashes);
          if (ok) summary.readded.push({ from: provider.id, title });
        }
      }
    } catch (e: any) {
      console.error(`[${new Date().toISOString()}][dead-scan] ${provider.id} scan failed`, { err: e?.message || String(e) });
    }
  }

  return summary;
}

// ===========================================================================
// Phase 2: Bridge-detected Dead Torrents (persistent download failures)
// ===========================================================================

/**
 * Processes torrents flagged as dead by the WebDAV bridge due to
 * persistent download failures (423 Locked, timeouts, etc.).
 *
 * For each dead torrent:
 * 1. Searches for and adds a replacement
 * 2. Clears the dead flag from the bridge
 * 3. Only if a replacement was added: deletes and blacklists the original
 */
export async function scanBridgeDead(): Promise<Record<string, any>> {
  const summary: Record<string, any> = { processed: 0, deleted: 0, replaced: 0, repaired: 0, crossRepaired: 0 };
  const bridges = getActiveBridges();

  for (const [providerName, bridge] of bridges) {
    const deadTorrents = bridge.getDeadTorrents();

    if (deadTorrents.size === 0) continue;

    console.log(`[${new Date().toISOString()}][dead-scan] bridge ${providerName} has ${deadTorrents.size} dead torrent(s)`);

    const provider = registry.get(providerName);
    if (!provider) {
      console.warn(`[${new Date().toISOString()}][dead-scan] no provider registered for ${providerName}`);
      continue;
    }

    for (const [torrentId, info] of deadTorrents) {
      summary.processed++;

      console.log(`[${new Date().toISOString()}][dead-scan] processing bridge-dead torrent`, {
        provider: providerName,
        name: info.name,
        id: torrentId,
        failures: info.failureCount,
      });

      // 0. Extract infohash BEFORE deletion so we can exclude it from replacement
      const excludeHashes = new Set<string>();
      // The torrent ID itself might be the infohash (e.g. TorBox uses raw hashes)
      if (/^[a-f0-9]{40}$/i.test(torrentId)) {
        excludeHashes.add(torrentId.toLowerCase());
      }
      // Also try the provider API
      if (provider.getInfoHash) {
        try {
          const hash = await provider.getInfoHash(torrentId);
          if (hash) excludeHashes.add(hash.toLowerCase());
        } catch {}
      }

      // Without the hash the search could pick this same torrent, which the delete would then remove
      if (excludeHashes.size === 0) {
        console.warn(`[${new Date().toISOString()}][dead-scan] no info hash, keeping torrent`, { name: info.name, id: torrentId });
        bridge.clearDeadTorrent(torrentId);
        continue;
      }

      // With BRIDGE_DEAD_REPAIR: the same repair provider-dead torrents get, before searching
      // for a different release. A torrent the debrid lost often comes back when its magnet is
      // added again, and another provider may still have the very same files.
      if (config.enableRepair && config.bridgeDeadRepair) {
        const hash = [...excludeHashes][0];
        const key = `${providerName}:${hash}`;
        let legallyBlocked = false;
        if (provider.repairTorrent && !repairedOnce.has(key)) {
          let repaired = false;
          for (let i = 0; i < config.repairMaxAttempts && !repaired; i++) {
            try {
              const result = await provider.repairTorrent(torrentId, info.name);
              repaired = result.repaired;
              if (!repaired && result.reason === 'legally-blocked') {
                legallyBlocked = true;
                break; // No point re-adding a legally-blocked hash
              }
            } catch (e: any) {
              console.warn(`[${new Date().toISOString()}][dead-scan] bridge-dead repair attempt ${i + 1} failed`, { name: info.name, err: e?.message });
            }
          }
          if (repaired) {
            repairedOnce.add(key);
            bridge.clearDeadTorrent(torrentId);
            summary.repaired++;
            console.log(`[${new Date().toISOString()}][dead-scan] repaired bridge-dead torrent on ${providerName}`, { name: info.name });
            continue;
          }
        }
        // The same magnet on another provider (Real-Debrid refusing it is
        // no reason TorBox can't serve it). Skipped for legally-blocked
        // (451) torrents: the same hash is blocked everywhere, so replace it.
        const magnet = magnetFromHash(hash, info.name);
        let moved = false;
        if (!legallyBlocked) {
          for (const other of registry.enabled().filter(p => p.id !== provider.id)) {
            try {
              await addMagnetOnce(other, magnet, info.name);
              moved = true;
              summary.crossRepaired++;
              console.log(`[${new Date().toISOString()}][dead-scan] bridge-dead torrent moved: ${providerName} → ${other.id}`, { name: info.name });
              break;
            } catch (e: any) {
              console.warn(`[${new Date().toISOString()}][dead-scan] cross-provider add to ${other.id} failed`, { name: info.name, err: e?.message });
            }
          }
        }
        if (moved) {
          bridge.clearDeadTorrent(torrentId);
          // The dead copy goes; the name is not blacklisted (the new copy has the same one)
          try { await provider.deleteTorrent(torrentId); summary.deleted++; } catch (e: any) {
            console.warn(`[${new Date().toISOString()}][dead-scan] failed to delete bridge-dead ${torrentId} from ${providerName}`, { err: e?.message });
          }
          continue;
        }
      }

      // 1. Add a replacement first. The original stays until one exists.
      let replaced = false;
      try {
        replaced = await tryReaddViaIndexer(info.name, undefined, excludeHashes);
      } catch (e: any) {
        console.warn(`[${new Date().toISOString()}][dead-scan] replacement search failed for bridge-dead torrent`, {
          name: info.name,
          err: e?.message,
        });
      }

      // 2. Clear the flag either way; further failed plays will raise it again
      bridge.clearDeadTorrent(torrentId);

      if (!replaced) {
        console.warn(`[${new Date().toISOString()}][dead-scan] no replacement found, keeping torrent`, { name: info.name });
        continue;
      }
      summary.replaced++;

      // 3. Delete the broken original and blacklist it
      try {
        await provider.deleteTorrent(torrentId);
        summary.deleted++;
        console.log(`[${new Date().toISOString()}][dead-scan] replaced bridge-dead torrent on ${providerName}`, {
          name: info.name,
          id: torrentId,
        });
      } catch (e: any) {
        console.warn(`[${new Date().toISOString()}][dead-scan] failed to delete bridge-dead ${torrentId} from ${providerName}`, {
          err: e?.message,
        });
      }
      const reason = `Bridge-detected dead (${info.failureCount} consecutive download failures)`;
      addToBlacklist(info.name, reason, providerName);
      for (const h of excludeHashes) addToBlacklist(h, reason, providerName);
    }
  }

  return summary;
}

// ===========================================================================
// Public API
// ===========================================================================

/**
 * Runs a complete dead torrent scan — both provider-status and bridge-detected.
 */
export async function scanDeadOnce() {
  const providerSummary = await scanProviderDead();
  const bridgeSummary = await scanBridgeDead();

  return {
    provider: providerSummary,
    bridge: bridgeSummary,
  };
}

/**
 * Starts the dead torrent scanner on a recurring interval.
 * Also loads the blacklist from disk on startup.
 */
export function startDeadScanner() {
  // Load the blacklist from disk
  loadBlacklist();

  const intervalMs = Math.max(60, config.deadScanIntervalSeconds || 600) * 1000;
  console.log(`[${new Date().toISOString()}][dead-scan] starting`, { everySeconds: Math.round(intervalMs / 1000) });
  let running = false;
  const run = async () => {
    if (running) return;   // A long scan must not overlap the next one
    running = true;
    try {
      const isStreaming = await isAnyMediaServerStreaming();
      const bridgeEntries = [...getActiveBridges().entries()];
      const hasBridgeDead = bridgeEntries.some(([, bridge]) => bridge.getDeadTorrents().size > 0);

      if (isStreaming && !hasBridgeDead) {
        // Only skip if streaming AND there are no bridge-dead torrents.
        // If there ARE bridge-dead torrents, we MUST run — otherwise the dead
        // file causes Plex to "stream" the error video, which blocks this scanner,
        // which never replaces the dead torrent. Deadlock!
        console.log(`[${new Date().toISOString()}][dead-scan] Active media stream detected and no bridge-dead torrents. Skipping scan.`);
        return;
      } else if (isStreaming && hasBridgeDead) {
        console.log(`[${new Date().toISOString()}][dead-scan] Active stream detected BUT bridge has dead torrents — running scan to break deadlock`);
      }

      const configuredProviders = registry.enabled();
      const allRateLimited = configuredProviders.every(p => p.isRateLimited());
      if (allRateLimited && configuredProviders.length > 0) {
        console.warn(`[${new Date().toISOString()}][dead-scan] All debrid providers are rate-limited. Skipping scan to avoid API spam.`);
        return;
      }

      await scanDeadOnce();
    } catch (e: any) {
      console.error(`[${new Date().toISOString()}][dead-scan] error`, e?.message || String(e));
    } finally {
      running = false;
    }
  };
  run();
  setInterval(run, intervalMs);
}
