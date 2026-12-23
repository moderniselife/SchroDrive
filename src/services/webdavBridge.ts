/**
 * SchroDrive — WebDAV Translation Bridge
 *
 * A built-in WebDAV server that translates debrid provider REST APIs into a
 * virtual filesystem that rclone can mount. Each provider gets its own server
 * instance on a dedicated port.
 *
 * Architecture:
 * - RealDebrid: `http://localhost:9115`
 * - TorBox: `http://localhost:9116`
 *
 * The bridge implements only the WebDAV methods rclone requires:
 * OPTIONS, PROPFIND, GET, and HEAD. File downloads are served as 302 redirects
 * to the provider's CDN URLs, keeping bandwidth off the local machine.
 *
 * Caching strategy:
 * - Torrent/directory listing: cached for 30s (configurable)
 * - Download URLs: cached for 5min (configurable) since CDN URLs expire
 *
 * @module webdavBridge
 */

import { tachyonEvents, bridgeEventPath, type TachyonEvent } from "./tachyonEvents";
import express, { type Request, type Response, type NextFunction } from "express";
import http from "http";
import fs from "fs";
import nodePath from "path";
import { config } from "../core/config";
import { sanitiseName } from "../core/utils";
import { axiosIPv4 } from "../core/httpClient";
import { rateLimiter } from "../core/rateLimiter";
import { tokenRotator } from "../core/tokenRotator";
import { registry } from "../providers";
import {
  upsertDeadTorrent,
  removeDeadTorrent as removeDeadTorrentFromDb,
  getAllDeadTorrents,
  getDeadTorrent,
  getCacheEntry,
  setCacheEntry,
  deleteCacheEntry,
} from "../core/db";
import { listableRDFiles, rdLinkMismatch, noteArchivedTorrent, rememberRDLinks, knownRDLinks, forgetRDLinks, distrustStoredLink, distrustedStoredLink } from "../core/rdLinks";
import { UnplayableTorrentError, TransientResolutionError, isTransientResolutionFailure } from "../core/errors";
import {
  classifyTorrent,
  isMediaView,
  mediaViews,
  onlyBiggestFile,
  type MediaCategory,
  type MediaView,
} from "../core/mediaClassifier";



// ===========================================================================
// Types & Interfaces
// ===========================================================================

/** Configuration options for a WebDAV bridge instance. */
export interface WebDAVBridgeOptions {
  /** Which debrid provider this bridge serves. */
  provider: string;
  /** Local port to listen on. */
  port: number;
  /** How long (seconds) to cache the torrent/directory listing. Default: 30. */
  cacheTtlS?: number;
  /** How long (seconds) to cache resolved download URLs. Default: 300 (5 min). */
  downloadCacheTtlS?: number;
}

/** Runtime status snapshot for a bridge instance. */
export interface BridgeStatus {
  /** Provider name this bridge serves. */
  provider: string;
  /** Whether the HTTP server is currently listening. */
  running: boolean;
  /** Port the server is bound to. */
  port: number;
  /** Number of torrents currently cached in the directory listing. */
  cachedTorrents: number;
  /** Total number of individual files cached across all torrents. */
  cachedFiles: number;
  /** Number of download URLs currently cached. */
  cachedUrls: number;
  /** ISO timestamp of the last successful directory refresh, or null. */
  lastRefresh: string | null;
}

/** A virtual directory representing a single torrent. */
interface VirtualDirectory {
  /** Unique torrent identifier from the provider. */
  id: string;
  /** Sanitised torrent name, safe for filesystem paths. */
  name: string;
  /** Original unsanitised torrent name. */
  originalName: string;
  /** When the torrent was added (ms since epoch); keeps listing dates stable. */
  modified?: number;
  /** Files within this torrent. */
  files: VirtualFile[];
}

/** A virtual file within a torrent directory. */
interface VirtualFile {
  /** File identifier (provider-specific). */
  id: string;
  /** Sanitised filename, safe for filesystem paths. */
  name: string;
  /** File size in bytes. */
  size: number;
  /** Index of this file's corresponding link in the torrent's `links[]` array (RD only). */
  linkIndex?: number;
  /** The RD link itself, stored with the file list so Play needs no torrent lookup. */
  link?: string;
}

/** Generic cache entry with expiry tracking. */
interface CacheEntry<T> {
  /** The cached data. */
  data: T;
  /** Timestamp (ms since epoch) when this entry expires. */
  expiresAt: number;
}

/** Information about a torrent flagged as dead due to persistent download failures. */
export interface DeadTorrentInfo {
  /** Provider-side torrent identifier. */
  id: string;
  /** Original torrent name. */
  name: string;
  /** Which provider this torrent belongs to. */
  provider: string;
  /** Number of consecutive download failures. */
  failureCount: number;
  /** ISO timestamp when the torrent was flagged. */
  flaggedAt: string;
}

/**
 * Number of consecutive download failures before a torrent is flagged as dead.
 * Once flagged, the dead scanner can delete it from the provider, blacklist
 * the hash, and queue a replacement search.
 */
const DEAD_TORRENT_THRESHOLD = 10;
const LEGACY_FAILURE_REASON = "Download resolution failed after retries";
const LINK_FAILURE_REASON = "Provider returned no download link";
/** How long a fetched file list is kept in the database. */
const FILE_LIST_STORE_MS = 30 * 24 * 60 * 60 * 1000;
/** Dead torrent flags auto-expire after this TTL (6 hours). Gives providers time to process/seed. */
const DEAD_TORRENT_TTL_MS = 6 * 60 * 60 * 1000;
/** Suppress repetitive dead torrent log warnings — max once per 60s per torrent. */
const DEAD_LOG_DEDUP_MS = 60_000;

// ===========================================================================
// Logging Helper
// ===========================================================================

const LOG_PREFIX = "webdav-bridge";

/**
 * Emits a timestamped log message in the same format as other SchroDrive modules.
 *
 * @param provider - The provider identifier (appended to the prefix).
 * @param message - The log message.
 * @param data - Optional structured data to include.
 */
/**
 * Per-request lines (every PROPFIND and file open) are only logged with
 * WEBDAV_BRIDGE_VERBOSE=true: a Plex scan makes hundreds a minute.
 */
const VERBOSE = process.env.WEBDAV_BRIDGE_VERBOSE === "true";
function logRequest(provider: string, message: string): void {
  if (VERBOSE) log(provider, message);
}

function log(provider: string, message: string, data?: Record<string, unknown>): void {
  const prefix = `[${new Date().toISOString()}][${LOG_PREFIX}][${provider}]`;
  if (data) {
    console.log(prefix, message, data);
  } else {
    console.log(prefix, message);
  }
}

/**
 * Emits a timestamped warning message.
 *
 * @param provider - The provider identifier.
 * @param message - The warning message.
 * @param data - Optional structured data.
 */
function logWarn(provider: string, message: string, data?: Record<string, unknown>): void {
  const prefix = `[${new Date().toISOString()}][${LOG_PREFIX}][${provider}]`;
  if (data) {
    console.warn(prefix, message, data);
  } else {
    console.warn(prefix, message);
  }
}

/**
 * Emits a timestamped error message.
 *
 * @param provider - The provider identifier.
 * @param message - The error message.
 * @param data - Optional structured data.
 */
function logError(provider: string, message: string, data?: Record<string, unknown>): void {
  const prefix = `[${new Date().toISOString()}][${LOG_PREFIX}][${provider}]`;
  if (data) {
    console.error(prefix, message, data);
  } else {
    console.error(prefix, message);
  }
}



// ===========================================================================
// Retry Utility
// ===========================================================================

/** When each provider was last asked for a link during a rate-limit backoff. */
const lastPlaybackSlot = new Map<string, number>();
const PLAYBACK_SPACING_MS = 2000;

/**
 * A backoff is usually caused by bulk file listing, and lasts a minute or more.
 * Someone pressing play is one request, so let it through, spaced out.
 */
export async function playbackSlot(provider: string): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, (lastPlaybackSlot.get(provider) ?? 0) + PLAYBACK_SPACING_MS);
  lastPlaybackSlot.set(provider, at);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/**
 * Retries an async operation with exponential backoff.
 * Used to handle transient provider errors (423 Locked, 429 Rate Limit,
 * 503 Service Unavailable) that would otherwise cascade through rclone
 * and break FUSE mounts.
 *
 * @param fn - The async function to retry.
 * @param maxRetries - Maximum number of retry attempts.
 * @param baseDelayMs - Initial delay in milliseconds (doubles each retry).
 * @param label - Label for log messages.
 * @returns The result of the function, or null if all retries failed.
 */
async function retryWithBackoff<T>(
  fn: () => Promise<T | null>,
  maxRetries: number,
  baseDelayMs: number,
  label: string,
): Promise<T | null> {
  let lastError: string | null = null;
  let transient: TransientResolutionError | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const result = await fn();
      if (result !== null) return result;
      lastError = "returned null";
      transient = null;
    } catch (err: any) {
      lastError = err?.message || String(err);
      transient = err instanceof TransientResolutionError ? err : null;
      if (err instanceof UnplayableTorrentError || err?.name === "UnplayableTorrentError") {
        throw err;
      }
    }

    if (attempt < maxRetries) {
      const delay = baseDelayMs * Math.pow(2, attempt);
      logWarn("retry", `${label} attempt ${attempt + 1}/${maxRetries + 1} failed (${lastError}), retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  logError("retry", `${label} failed after ${maxRetries + 1} attempts: ${lastError}`);
  if (transient) throw transient;
  return null;
}

// ===========================================================================
// WebDAV XML Builders
// ===========================================================================

/**
 * Escapes special characters for safe inclusion in XML text content.
 *
 * @param str - The raw string to escape.
 * @returns The XML-safe string.
 */
function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Encode a WebDAV path while preserving its hierarchy. Provider file names
 * are relative paths for multi-file torrents, so encoding the whole value
 * with encodeURIComponent would turn each internal '/' into '%2F'.
 */
export function encodeWebDavPath(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

/** Remove a provider file-tree root when it is repeated in a file path. */
export function webDavRelativeFilePath(torrentName: string, fileName: string): string {
  const prefix = `${torrentName}/`;
  return fileName.startsWith(prefix) ? fileName.slice(prefix.length) : fileName;
}

/** Render only immediate children so WebDAV clients can walk nested trees. */
function buildNestedFileResponses(
  baseHref: string,
  torrentName: string,
  files: VirtualFile[],
  lastModified: string,
  parentPath = "",
): string[] {
  const responses: string[] = [];
  const childCollections = new Set<string>();
  const prefix = parentPath ? `${parentPath}/` : "";

  for (const file of files) {
    const relativePath = webDavRelativeFilePath(torrentName, file.name);
    if (!relativePath.startsWith(prefix)) continue;
    const childPath = relativePath.slice(prefix.length);
    const parts = childPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    const childName = parts[0];
    if (parts.length > 1) {
      if (!childCollections.has(childName)) {
        childCollections.add(childName);
        const collectionPath = parentPath ? `${parentPath}/${childName}` : childName;
        responses.push(buildCollectionResponse(
          `${baseHref}/${encodeWebDavPath(collectionPath)}/`,
          childName,
          lastModified,
        ));
      }
      continue;
    }

    const filePath = parentPath ? `${parentPath}/${childName}` : childName;
    responses.push(buildFileResponse(
      `${baseHref}/${encodeWebDavPath(filePath)}`,
      childName,
      file.size,
      lastModified,
    ));
  }

  return responses;
}

/**
 * Builds a WebDAV `<D:response>` element for a collection (directory).
 *
 * @param href - The URI path for this resource.
 * @param displayName - The human-readable directory name.
 * @returns An XML string representing the directory response.
 */
function buildCollectionResponse(href: string, displayName: string, lastModified?: string): string {
  return `  <D:response>
    <D:href>${xmlEscape(href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:displayname>${xmlEscape(displayName)}</D:displayname>${lastModified ? `
        <D:getlastmodified>${lastModified}</D:getlastmodified>` : ""}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

/**
 * Builds a WebDAV `<D:response>` element for a file resource.
 *
 * @param href - The URI path for this resource.
 * @param displayName - The human-readable filename.
 * @param size - The file size in bytes.
 * @param lastModified - The last-modified date string (RFC 2822 format).
 * @returns An XML string representing the file response.
 */
function buildFileResponse(href: string, displayName: string, size: number, lastModified: string): string {
  return `  <D:response>
    <D:href>${xmlEscape(href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <D:displayname>${xmlEscape(displayName)}</D:displayname>
        <D:getcontentlength>${size}</D:getcontentlength>
        <D:getlastmodified>${lastModified}</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

/**
 * Wraps an array of `<D:response>` elements in a `<D:multistatus>` envelope.
 *
 * @param responses - Array of XML response strings.
 * @returns The complete WebDAV multistatus XML document.
 */
function buildMultistatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${responses.join("\n")}
</D:multistatus>`;
}

// ===========================================================================
// Bridge Cache
// ===========================================================================

/**
 * In-memory cache for the WebDAV bridge.
 * Separates torrent listing, per-torrent file details, and download URLs
 * with independent TTLs to balance freshness against API rate limits.
 */
class BridgeCache {
  /** Cached virtual directory listing (all torrents). */
  private torrentListCache: CacheEntry<VirtualDirectory[]> | null = null;
  /** Stale virtual directory listing fallback. */
  private staleTorrentList: VirtualDirectory[] | null = null;

  /** Per-torrent file details, keyed by torrent ID. */
  private torrentInfoCache: Map<string, CacheEntry<VirtualFile[]>> = new Map();
  /** Stale per-torrent file details fallback. */
  private staleTorrentInfo: Map<string, VirtualFile[]> = new Map();

  /** Resolved download URLs, keyed by `{torrentId}:{fileId}`. */
  private downloadUrlCache: Map<string, CacheEntry<string>> = new Map();

  /**
   * Stale download URL cache — keeps expired URLs as a fallback.
   * RealDebrid CDN URLs typically live 6-12 hours, so expired cache entries
   * are very likely still valid. Used as a last resort when fresh resolution
   * fails (423 Locked, rate limited, network error).
   *
   * This is the "serve stale while locked" strategy.
   */
  private staleDownloadUrls: Map<string, string> = new Map();

  /** TTL for torrent/directory listing in milliseconds. */
  private readonly listTtlMs: number;

  /** TTL for download URLs in milliseconds. */
  private readonly urlTtlMs: number;

  /**
   * Creates a new BridgeCache instance.
   *
   * @param listTtlS - Torrent listing cache TTL in seconds.
   * @param urlTtlS - Download URL cache TTL in seconds.
   */
  constructor(listTtlS: number, urlTtlS: number) {
    this.listTtlMs = listTtlS * 1000;
    this.urlTtlMs = urlTtlS * 1000;
  }

  // -------------------------------------------------------------------------
  // Torrent List
  // -------------------------------------------------------------------------

  /**
   * Retrieves the cached torrent list if it hasn't expired.
   *
   * @returns The cached directories, or null if expired/missing.
   */
  getTorrentList(): VirtualDirectory[] | null {
    if (!this.torrentListCache) return null;
    if (Date.now() >= this.torrentListCache.expiresAt) {
      return null;
    }
    return this.torrentListCache.data;
  }

  /**
   * Returns the stale torrent list if available.
   */
  getStaleTorrentList(): VirtualDirectory[] | null {
    return this.staleTorrentList;
  }

  /**
   * Stores a torrent list in the cache.
   *
   * @param dirs - The virtual directory listing to cache.
   */
  setTorrentList(dirs: VirtualDirectory[]): void {
    if (dirs && dirs.length > 0) {
      this.staleTorrentList = dirs;
    }
    this.torrentListCache = {
      data: dirs,
      expiresAt: Date.now() + this.listTtlMs,
    };
  }

  // -------------------------------------------------------------------------
  // Torrent File Info
  // -------------------------------------------------------------------------

  /**
   * Retrieves cached file details for a specific torrent.
   *
   * @param torrentId - The torrent identifier.
   * @returns The cached files, or null if expired/missing.
   */
  getTorrentInfo(torrentId: string): VirtualFile[] | null {
    const entry = this.torrentInfoCache.get(torrentId);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      return null;
    }
    return entry.data;
  }

  /**
   * Returns stale file details for a specific torrent.
   */
  getStaleTorrentInfo(torrentId: string): VirtualFile[] | null {
    return this.staleTorrentInfo.get(torrentId) || null;
  }

  /**
   * Stores file details for a specific torrent.
   *
   * @param torrentId - The torrent identifier.
   * @param files - The virtual file listing to cache.
   */
  forgetTorrentInfo(torrentId: string): void {
    this.torrentInfoCache.delete(torrentId);
    // The stale copy too, or an empty answer would bring the old list back
    this.staleTorrentInfo.delete(torrentId);
  }

  setTorrentInfo(torrentId: string, files: VirtualFile[]): void {
    if (files && files.length > 0) {
      this.staleTorrentInfo.set(torrentId, files);
    }
    this.torrentInfoCache.set(torrentId, {
      data: files,
      expiresAt: Date.now() + this.listTtlMs,
    });
  }


  // -------------------------------------------------------------------------
  // Download URLs
  // -------------------------------------------------------------------------

  /**
   * Retrieves a cached download URL.
   *
   * @param key - The cache key (`{torrentId}:{fileId}`).
   * @returns The cached URL, or null if expired/missing.
   */
  getDownloadUrl(key: string): string | null {
    const entry = this.downloadUrlCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      // Move to stale cache instead of deleting — CDN URLs often live 6-12h
      this.staleDownloadUrls.set(key, entry.data);
      this.downloadUrlCache.delete(key);
      return null;
    }
    return entry.data;
  }

  /**
   * Retrieves a stale (expired) download URL as a fallback.
   * Used when fresh resolution fails due to provider lock/rate limit.
   * CDN URLs typically outlive our cache TTL by hours.
   *
   * @param key - The cache key (`{torrentId}:{fileId}`).
   * @returns The stale URL, or null if none available.
   */
  getStaleDownloadUrl(key: string): string | null {
    return this.staleDownloadUrls.get(key) ?? null;
  }

  /**
   * Stores a download URL in the cache.
   *
   * @param key - The cache key (`{torrentId}:{fileId}`).
   * @param url - The resolved download URL.
   */
  setDownloadUrl(key: string, url: string): void {
    this.downloadUrlCache.set(key, {
      data: url,
      expiresAt: Date.now() + this.urlTtlMs,
    });
  }

  // -------------------------------------------------------------------------
  // Statistics
  // -------------------------------------------------------------------------

  /** Returns the number of torrents in the listing cache, or 0. */
  get cachedTorrentCount(): number {
    return this.torrentListCache?.data?.length ?? 0;
  }

  /** Returns the total number of cached file entries across all torrents. */
  get cachedFileCount(): number {
    let count = 0;
    for (const entry of this.torrentInfoCache.values()) {
      if (Date.now() < entry.expiresAt) {
        count += entry.data.length;
      }
    }
    return count;
  }

  /** Returns the number of cached download URLs. */
  get cachedUrlCount(): number {
    let count = 0;
    for (const entry of this.downloadUrlCache.values()) {
      if (Date.now() < entry.expiresAt) {
        count++;
      }
    }
    return count;
  }

  /** Drops a download URL, fresh and stale (the CDN rejected it). */
  forgetDownloadUrl(key: string): void {
    this.downloadUrlCache.delete(key);
    this.staleDownloadUrls.delete(key);
    this.urlCheckedAt.delete(key);
  }

  /** Last time a cached URL was confirmed to work, keyed like the URL cache. */
  readonly urlCheckedAt: Map<string, number> = new Map();

  /** Clears all cached data. */
  clear(): void {
    this.torrentListCache = null;
    this.torrentInfoCache.clear();
    this.downloadUrlCache.clear();
  }
}

// ===========================================================================
// Provider-Specific API Methods
// ===========================================================================

// ---------------------------------------------------------------------------
// RealDebrid Helpers
// ---------------------------------------------------------------------------

/**
 * Builds authorisation headers for the Real-Debrid API.
 *
 * @returns Headers object with Bearer token.
 */
function rdHeaders(overrideToken?: string): Record<string, string> {
  return { Authorization: `Bearer ${overrideToken || config.rdAccessToken}` };
}

/**
 * Fetches the complete torrent list from Real-Debrid and converts it
 * into virtual directories. Only includes fully downloaded torrents
 * (progress >= 100).
 *
 * @returns Array of virtual directories representing completed RD torrents.
 */
async function fetchRDDirectories(): Promise<VirtualDirectory[]> {
  const providerName = "realdebrid";

  if (!config.rdAccessToken) return [];

  if (rateLimiter.isRateLimited(providerName)) {
    logWarn(providerName, "Rate limited, skipping directory fetch");
    return [];
  }

  await rateLimiter.throttle(providerName);

  const base = (config.rdApiBase || "https://api.real-debrid.com/rest/1.0").replace(/\/$/, "");
  const allTorrents: any[] = [];
  let page = 1;
  const limit = 2500;

  try {
    while (true) {
      const url = `${base}/torrents?limit=${limit}&page=${page}`;
      const res = await axiosIPv4.get(url, { headers: rdHeaders(), timeout: 30000 });
      rateLimiter.recordSuccess(providerName);

      const arr = Array.isArray(res?.data) ? res.data : [];
      allTorrents.push(...arr);

      if (arr.length < limit) break;
      page++;
      await rateLimiter.throttle(providerName);
    }

    // Only include fully downloaded torrents
    const completed = allTorrents.filter((t) => {
      const progress = typeof t.progress === "number" ? t.progress : 0;
      return progress >= 100;
    });

    log(providerName, `Fetched ${completed.length} completed torrents out of ${allTorrents.length} total`);

    return completed.map((t) => ({
      id: String(t.id),
      name: sanitiseName(t.filename || t.id),
      originalName: t.filename || t.id,
      files: [], // Files are fetched lazily via torrent info endpoint
    }));
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    if (rateLimiter.isRateLimitError(err) || err?.response?.status === 429) {
      rateLimiter.recordRateLimit(providerName, errorMsg);
    }
    logError(providerName, "Failed to fetch torrent list", { error: errorMsg });
    return [];
  }
}

/**
 * Fetches detailed file information for a single Real-Debrid torrent.
 * Uses the `/torrents/info/{id}` endpoint which returns file paths, sizes,
 * and selection state.
 *
 * @param torrentId - The RD torrent ID.
 * @returns Array of virtual files within the torrent.
 */
async function fetchRDTorrentFiles(torrentId: string): Promise<VirtualFile[]> {
  const providerName = "realdebrid";

  if (rateLimiter.isRateLimited(providerName)) {
    logWarn(providerName, `Rate limited, skipping file fetch for torrent ${torrentId}`);
    return [];
  }

  await rateLimiter.throttle(providerName);

  const base = (config.rdApiBase || "https://api.real-debrid.com/rest/1.0").replace(/\/$/, "");

  try {
    const url = `${base}/torrents/info/${encodeURIComponent(torrentId)}`;
    const res = await axiosIPv4.get(url, { headers: rdHeaders(), timeout: 30000 });
    rateLimiter.recordSuccess(providerName);

    const files: any[] = Array.isArray(res?.data?.files) ? res.data.files : [];
    const links: string[] = Array.isArray(res?.data?.links) ? res.data.links : [];
    rememberRDLinks(torrentId, links);

    // Build the virtual file list from selected files
    // The links[] array maps 1:1 to selected files (files with selected === 1)
    // IMPORTANT: Only include files that have a corresponding link.
    // If links.length < selectedFiles.length, RD didn't cache all files.
    const mapped = await listableRDFiles(torrentId, String(res?.data?.filename || torrentId), files, links, async (link) => {
      await rateLimiter.throttle(providerName);
      const params = new URLSearchParams();
      params.set("link", link);
      const r = await axiosIPv4.post(`${base}/unrestrict/check`, params, {
        headers: { ...rdHeaders(), "Content-Type": "application/x-www-form-urlencoded" },
        timeout: 20000,
      });
      rateLimiter.recordSuccess(providerName);
      return r.data || {};
    }, (msg) => logWarn(providerName, msg));

    return mapped.map(({ file: f, linkIndex }) => {
      const pathParts = String(f.path || '').split('/').filter(Boolean);
      const fileName = pathParts[pathParts.length - 1] || `file_${f.id}`;
      return {
        id: String(f.id),
        name: sanitiseName(fileName),
        size: typeof f.bytes === 'number' ? f.bytes : 0,
        linkIndex,
        link: links[linkIndex],
      };
    });
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    if (rateLimiter.isRateLimitError(err) || err?.response?.status === 429) {
      rateLimiter.recordRateLimit(providerName, errorMsg);
    }
    logError(providerName, `Failed to fetch files for torrent ${torrentId}`, { error: errorMsg });
    return [];
  }
}

/**
 * Resolves a download URL for a Real-Debrid file by unrestricting the
 * corresponding link from the torrent's `links[]` array.
 *
 * @param torrentId - The RD torrent ID.
 * @param linkIndex - The index into the torrent's `links[]` array.
 * @returns The direct download URL, or null on failure.
 */
export async function resolveRDDownloadUrl(torrentId: string, linkIndex: number, expected?: { name?: string; size?: number; link?: string }): Promise<string | null> {
  const providerName = "realdebrid";

  const downloadToken = tokenRotator.getDownloadToken(providerName) || config.rdAccessToken;
  const isRotated = downloadToken !== config.rdAccessToken;

  if (rateLimiter.isRateLimited(providerName) && !isRotated) {
    await playbackSlot(providerName);
  }

  const base = (config.rdApiBase || "https://api.real-debrid.com/rest/1.0").replace(/\/$/, "");

  try {
    // The link: stored with the file list, known from the listing, or ask RD
    let links = knownRDLinks(torrentId) ?? [];
    if (!links[linkIndex] && expected?.link && !distrustedStoredLink(torrentId)) {
      links = [];
      links[linkIndex] = expected.link;
    }
    if (linkIndex < 0 || linkIndex >= links.length || !links[linkIndex]) {
      await rateLimiter.throttle(providerName);
      const infoUrl = `${base}/torrents/info/${encodeURIComponent(torrentId)}`;
      const infoRes = await axiosIPv4.get(infoUrl, { headers: rdHeaders(downloadToken), timeout: 30000 });
      rateLimiter.recordSuccess(providerName);
      links = Array.isArray(infoRes?.data?.links) ? infoRes.data.links : [];
      rememberRDLinks(torrentId, links);
    }
    if (linkIndex < 0 || linkIndex >= links.length) {
      throw new UnplayableTorrentError(`Link index ${linkIndex} out of range (${links.length} links) for torrent ${torrentId}`);
    }

    const link = links[linkIndex];

    // Unrestrict the link to get the direct download URL
    await rateLimiter.throttle(providerName);
    const unrestrictUrl = `${base}/unrestrict/link`;
    const params = new URLSearchParams();
    params.set("link", link);

    const unrestrictRes = await axiosIPv4.post(unrestrictUrl, params, {
      headers: { ...rdHeaders(downloadToken), "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 20000,
    });
    rateLimiter.recordSuccess(providerName);

    const downloadUrl = unrestrictRes?.data?.download;
    if (!downloadUrl) {
      logError(providerName, `Unrestrict returned no download URL for torrent ${torrentId}, link ${linkIndex}`);
      return null;
    }
    const mismatch = rdLinkMismatch(expected?.name, expected?.size, unrestrictRes?.data || {});
    if (mismatch) {
      // An archive means the whole torrent is unusable; a wrong-sized file is one bad mapping
      throw new UnplayableTorrentError(mismatch.includes("archive") ? mismatch : `per-file: ${mismatch}`);
    }

    return downloadUrl;
  } catch (err: any) {
    if (err instanceof UnplayableTorrentError) throw err;
    forgetRDLinks(torrentId); // ask RD afresh next time, in case the links changed
    distrustStoredLink(torrentId);
    const errorMsg = err?.message || String(err);
    const status = err?.response?.status;
    const isRotated = downloadToken !== config.rdAccessToken;

    if (rateLimiter.isRateLimitError(err) || status === 429) {
      if (!isRotated) {
        rateLimiter.recordRateLimit(providerName, errorMsg);
      } else {
        const masked = downloadToken.length > 4 ? `***${downloadToken.slice(-4)}` : '****';
        logWarn(providerName, `Rotated download token ${masked} hit 429 rate limit — bypassing global rate limit`);
      }
    }
    if ((status === 503 || status === 429) && isRotated) {
      const duration = status === 429 ? 60 * 60 * 1000 : undefined; // 1 hour for 429
      tokenRotator.markTokenLimited(providerName, downloadToken, `${status} ${err?.response?.statusText || 'limit'}`, duration);
    }
    logError(providerName, `Failed to resolve download URL for torrent ${torrentId}`, { error: errorMsg });
    if (isTransientResolutionFailure(err)) throw new TransientResolutionError(errorMsg);
    return null;
  }
}

// ---------------------------------------------------------------------------
// TorBox Helpers
// ---------------------------------------------------------------------------

/**
 * Fetches the complete torrent list from TorBox and converts it into
 * virtual directories. Only includes torrents where `download_finished === true`.
 * TorBox embeds file details directly in the torrent listing, so no
 * additional API call is needed for file info.
 *
 * @returns Array of virtual directories representing completed TorBox torrents.
 */
async function fetchTBDirectories(): Promise<VirtualDirectory[]> {
  const providerName = "torbox";

  if (!config.torboxApiKey) return [];

  if (rateLimiter.isRateLimited(providerName)) {
    logWarn(providerName, "Rate limited, skipping directory fetch");
    return [];
  }

  await rateLimiter.throttle(providerName);

  const base = (config.torboxBaseUrl || "https://api.torbox.app").replace(/\/$/, "");

  try {
    const url = `${base}/v1/api/torrents/mylist`;
    const res = await axiosIPv4.get(url, {
      headers: { Authorization: `Bearer ${config.torboxApiKey}` },
      timeout: 30000,
    });
    rateLimiter.recordSuccess(providerName);

    // TorBox wraps data in { data: [...] }
    const rawList = Array.isArray(res?.data?.data) ? res.data.data : [];

    // Only include torrents that have finished downloading
    const completed = rawList.filter((t: any) => t.download_finished === true);

    log(providerName, `Fetched ${completed.length} completed torrents out of ${rawList.length} total`);

    return completed.map((t: any) => {
      const files: any[] = Array.isArray(t.files) ? t.files : [];
      return {
        id: String(t.id),
        name: sanitiseName(t.name || String(t.id)),
        originalName: t.name || String(t.id),
        files: files.map((f: any) => ({
          id: String(f.id),
          name: sanitiseName(f.short_name || f.name || `file_${f.id}`),
          size: typeof f.size === "number" ? f.size : 0,
        })),
      };
    });
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    if (rateLimiter.isRateLimitError(err) || err?.response?.status === 429) {
      rateLimiter.recordRateLimit(providerName, errorMsg);
    }
    logError(providerName, "Failed to fetch torrent list", { error: errorMsg });
    return [];
  }
}

/**
 * Resolves a download URL for a TorBox file using the `requestdl` endpoint.
 *
 * @param torrentId - The TorBox torrent ID.
 * @param fileId - The file ID within the torrent.
 * @returns The direct download URL, or null on failure.
 */
async function resolveTBDownloadUrl(torrentId: string, fileId: string): Promise<string | null> {
  const providerName = "torbox";

  const downloadToken = tokenRotator.getDownloadToken(providerName) || config.torboxApiKey;
  const isRotated = downloadToken !== config.torboxApiKey;

  if (rateLimiter.isRateLimited(providerName) && !isRotated) {
    await playbackSlot(providerName);
  }

  await rateLimiter.throttle(providerName);


  const base = (config.torboxBaseUrl || "https://api.torbox.app").replace(/\/$/, "");

  try {
    const params = new URLSearchParams({
      token: downloadToken,
      torrent_id: torrentId,
      file_id: fileId,
      zip_link: "false",
    });
    const url = `${base}/v1/api/torrents/requestdl?${params.toString()}`;
    const res = await axiosIPv4.get(url, { timeout: 30000 });
    rateLimiter.recordSuccess(providerName);

    const downloadUrl = res?.data?.data;
    if (!downloadUrl || typeof downloadUrl !== "string") {
      logError(providerName, `requestdl returned no URL for torrent ${torrentId}, file ${fileId}`);
      return null;
    }

    return downloadUrl;
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    const status = err?.response?.status;
    const isRotated = downloadToken !== config.torboxApiKey;

    if (rateLimiter.isRateLimitError(err) || status === 429) {
      if (!isRotated) {
        rateLimiter.recordRateLimit(providerName, errorMsg);
      } else {
        logWarn(providerName, "Rotated download token hit 429 rate limit — bypassing global rate limit");
      }
    }
    if ((status === 503 || status === 429) && isRotated) {
      const duration = status === 429 ? 60 * 60 * 1000 : undefined; // 1 hour for 429
      tokenRotator.markTokenLimited(providerName, downloadToken, `${status} ${err?.response?.statusText || 'limit'}`, duration);
    }
    logError(providerName, `Failed to resolve download URL for torrent ${torrentId}, file ${fileId}`, {
      error: errorMsg,
    });
    if (isTransientResolutionFailure(err)) throw new TransientResolutionError(errorMsg);
    return null;
  }
}

// ===========================================================================
// WebDAVBridge Class
// ===========================================================================

/**
 * WebDAV translation bridge that exposes debrid provider content as a
 * read-only WebDAV filesystem suitable for rclone mounting.
 *
 * Each instance manages one provider and runs its own HTTP server.
 * The virtual filesystem presents torrents as directories containing
 * their constituent files. File downloads are served as 302 redirects
 * to the provider's CDN.
 *
 * @example
 * ```typescript
 * const bridge = new WebDAVBridge({
 *   provider: 'realdebrid',
 *   port: 9115,
 * });
 * await bridge.start();
 * // rclone can now mount http://localhost:9115 as a WebDAV remote
 * ```
 */
/**
 * Fallback date for torrents whose provider gives none. Any fixed date works:
 * what matters is that it never changes, because rclone discards its cached
 * copy of a file whose date changes, and Plex re-checks every folder whose
 * date changes. (Listings used to report "now" for everything.)
 */
const FALLBACK_MODIFIED = Date.UTC(2000, 0, 1);

export function torrentModified(dir: { modified?: number }): string {
  return new Date(dir.modified || FALLBACK_MODIFIED).toUTCString();
}

/**
 * Date for a folder of torrents: its newest torrent, or the last time a
 * torrent was added or removed if that is later, so removals show up too.
 */
export function folderModified(dirs: Array<{ modified?: number }>, listingChangedAt = 0): string {
  let newest = listingChangedAt;
  for (const d of dirs) newest = Math.max(newest, d.modified || FALLBACK_MODIFIED);
  return new Date(newest || FALLBACK_MODIFIED).toUTCString();
}

/** How long a working download link is trusted before it is checked again. */
export const URL_RECHECK_MS = Number(process.env.WEBDAV_URL_RECHECK_S || 900) * 1000;

/**
 * Asks the CDN for the first byte of a download link. "dead" only for answers
 * that mean the link itself is gone (401/403/404/410); anything else,
 * including timeouts, counts as "ok" so a slow CDN never drops a good link.
 */
export async function probeDownloadUrl(url: string, timeoutMs = 5000): Promise<"ok" | "dead"> {
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return [401, 403, 404, 410].includes(res.status) ? "dead" : "ok";
  } catch {
    return "ok";
  }
}

/**
 * Waits while a fresh download link answers 503/429. Real-Debrid's local CDN
 * node (syd2-4 for Sydney) answers 503 for a few seconds while it fetches a
 * file it doesn't hold yet; handing that link to rclone straight away makes
 * the first read fail. A one-byte check from the same city costs ~50 ms.
 */
export async function waitUntilServing(
  url: string,
  tries = 8,
  gapMs = 1500,
  check: (u: string) => Promise<number> = async (u) => {
    const res = await fetch(u, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(5000) });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return res.status;
  },
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    let status = 0;
    try { status = await check(url); } catch { return true; } // can't tell; let rclone try
    if (status !== 503 && status !== 429) return true;
    if (i < tries - 1) await wait(gapMs);
  }
  return false;
}

/** True for requests from an rclone mount or for a byte range of the file. */
export function isRangeOrMountRead(req: { headers: Record<string, any> }): boolean {
  const ua = String(req.headers["user-agent"] || "").toLowerCase();
  const range = String(req.headers["range"] || "");
  return ua.includes("rclone") || (range !== "" && !/^bytes=0-$/i.test(range.trim()));
}

export class WebDAVBridge {
  private readonly provider: string;
  private readonly port: number;
  private readonly cache: BridgeCache;
  private server: http.Server | null = null;
  private lastRefresh: string | null = null;
  /** When torrents were last added or removed (0 = not since start). */
  private listingChangedAt = 0;
  /** Names in the last listing, used to notice torrents being added or removed. */
  private lastListing: Set<string> | null = null;
  /** The directories of the last listing, by name, for file events on removal. */
  private lastDirs: Map<string, VirtualDirectory> = new Map();
  /**
   * Called when torrents appear or disappear, so the FUSE mount can drop its
   * directory cache straight away instead of waiting for it to expire.
   */
  onListingChanged: (() => void) | null = null;
  /** Categories worked out from a torrent's files (see categoryOf). */
  private categoryMemo: Map<string, MediaCategory> = new Map();

  /** Per-torrent consecutive failure counter for dead torrent detection. */
  private torrentFailures: Map<string, number> = new Map();

  /** Torrents flagged as dead due to persistent download failures. */
  private deadTorrents: Map<string, DeadTorrentInfo> = new Map();
  /** Last time we logged a dead torrent warning, to suppress spam. */
  private deadLogTimestamps: Map<string, number> = new Map();

  /**
   * Creates a new WebDAVBridge instance.
   *
   * @param options - Configuration for this bridge instance.
   */
  constructor(options: WebDAVBridgeOptions) {
    this.provider = options.provider;
    this.port = options.port;
    this.cache = new BridgeCache(
      options.cacheTtlS ?? 30,
      options.downloadCacheTtlS ?? 300,
    );

    // Restore dead torrent state from SQLite
    this.restoreDeadTorrentsFromDb();
  }

  /**
   * Restores dead torrent records and failure counters from the database.
   * Called during construction to rehydrate state across restarts.
   */
  private restoreDeadTorrentsFromDb(): void {
    try {
      const records = getAllDeadTorrents();
      let restored = 0;
      for (const record of records) {
        if (record.provider !== this.provider) continue;

        // Older versions counted rate limits and outages as torrent failures and
        // never reset the count, so those unflagged counts cannot be trusted.
        if (!record.flaggedAt && record.lastError === LEGACY_FAILURE_REASON) {
          try { removeDeadTorrentFromDb(record.torrentKey); } catch {}
          continue;
        }

        this.torrentFailures.set(record.torrentKey, record.failureCount);

        if (record.flaggedAt) {
          // Skip expired dead torrent flags — give them another chance
          const flagAge = Date.now() - new Date(record.flaggedAt).getTime();
          if (flagAge > DEAD_TORRENT_TTL_MS) {
            log(this.provider, `Dead torrent flag expired for ${record.torrentName || record.torrentId} (flagged ${Math.round(flagAge / 3600000)}h ago — TTL is ${DEAD_TORRENT_TTL_MS / 3600000}h)`);
            // Remove expired record from DB
            try { removeDeadTorrentFromDb(record.torrentKey); } catch {}
            continue;
          }

          this.deadTorrents.set(record.torrentKey, {
            id: record.torrentId,
            name: record.torrentName || record.torrentId,
            provider: record.provider,
            failureCount: record.failureCount,
            flaggedAt: new Date(record.flaggedAt).toISOString(),
          });
        }
        restored++;
      }
      if (restored > 0) {
        log(this.provider, `Restored ${restored} dead torrent record(s) from database`);
      }
    } catch (err: any) {
      logWarn(this.provider, `Failed to restore dead torrents from database: ${err?.message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Starts the WebDAV server and begins listening on the configured port.
   * The server is ready to accept rclone connections once this resolves.
   *
   * @throws {Error} If the server fails to bind to the port.
   */
  async start(): Promise<void> {
    if (this.server) {
      logWarn(this.provider, "Bridge already running, ignoring start()");
      return;
    }

    const app = this.createExpressApp();

    return new Promise<void>((resolve, reject) => {
      let resolved = false;
      this.server = app.listen(this.port);

      this.server.on("listening", () => {
        if (!resolved) {
          resolved = true;
          log(this.provider, `Starting ${this.provider} bridge on port ${this.port}`);
          resolve();
        }
      });

      this.server.on("error", (err: Error) => {
        if (!resolved) {
          resolved = true;
          logError(this.provider, `Failed to start bridge on port ${this.port}`, { error: err.message });
          this.server = null;
          reject(err);
        }
      });
    });
  }

  /**
   * Stops the WebDAV server and clears all cached data.
   */
  async stop(): Promise<void> {
    if (!this.server) {
      logWarn(this.provider, "Bridge not running, ignoring stop()");
      return;
    }

    return new Promise<void>((resolve, reject) => {
      this.server!.close((err) => {
        if (err) {
          logError(this.provider, "Error stopping bridge", { error: err.message });
          reject(err);
        } else {
          log(this.provider, "Bridge stopped");
          resolve();
        }
        this.server = null;
        this.cache.clear();
      });
    });
  }

  /**
   * Forces a refresh of the cached torrent/directory listing by clearing
   * the cache and immediately re-fetching from the provider API.
   */
  async refresh(): Promise<void> {
    log(this.provider, "Forcing cache refresh");
    this.cache.clear();
    await this.getDirectories();
  }

  /**
   * Returns a snapshot of the bridge's current runtime status.
   *
   * @returns The current bridge status.
   */
  getStatus(): BridgeStatus {
    return {
      provider: this.provider,
      running: this.server !== null,
      port: this.port,
      cachedTorrents: this.cache.cachedTorrentCount,
      cachedFiles: this.cache.cachedFileCount,
      cachedUrls: this.cache.cachedUrlCount,
      lastRefresh: this.lastRefresh,
    };
  }

  // -------------------------------------------------------------------------
  // Express App Construction
  // -------------------------------------------------------------------------

  /**
   * Creates and configures the Express application with WebDAV method handlers.
   * Implements OPTIONS, PROPFIND, GET, and HEAD — the four methods rclone needs.
   *
   * @returns The configured Express application.
   */
  private createExpressApp(): express.Application {
    const app = express();

    // Consume request body for PROPFIND (rclone sends XML body)
    app.use(express.raw({ type: "*/*", limit: "1mb" }));

    // ------ OPTIONS ------
    app.options("/{*splat}", (_req: Request, res: Response) => {
      res.setHeader("DAV", "1");
      res.setHeader("Allow", "OPTIONS, GET, HEAD, PROPFIND");
      res.status(200).end();
    });

    // ------ PROPFIND ------
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "PROPFIND") {
        next();
        return;
      }
      // Handle PROPFIND asynchronously
      this.handlePropfind(req, res).catch((err) => {
        logError(this.provider, "PROPFIND handler error", { error: err?.message });
        res.status(500).end();
      });
    });

    // ------ HEAD ------
    app.head("/{*splat}", async (req: Request, res: Response) => {
      try {
        await this.handleHead(req, res);
      } catch (err: any) {
        logError(this.provider, "HEAD handler error", { error: err?.message });
        res.status(500).end();
      }
    });

    // ------ GET ------
    app.get("/{*splat}", async (req: Request, res: Response) => {
      try {
        await this.handleGet(req, res);
      } catch (err: any) {
        logError(this.provider, "GET handler error", { error: err?.message });
        res.status(500).end();
      }
    });

    return app;
  }

  // -------------------------------------------------------------------------
  // WebDAV Method Handlers
  // -------------------------------------------------------------------------

  /**
   * Handles PROPFIND requests — the core of WebDAV directory listing.
   * rclone uses Depth: 0 for stat and Depth: 1 for listing children.
   *
   * Routes (Zurg-compatible organised layout):
   * - `/` → list category directories (__all__, anime, shows, movies)
   * - `/{category}/` → list torrents in that category
   * - `/{category}/{torrentName}/` → list files in a torrent
   * - `/{category}/{torrentName}/{fileName}` → stat a single file
   */
  private async handlePropfind(req: Request, res: Response): Promise<void> {
    const path = decodeURIComponent(req.path).replace(/\/+$/, "") || "/";
    const depth = req.headers["depth"] || "1";
    logRequest(this.provider, `PROPFIND ${path} (depth: ${depth})`);

    // Root directory — list category directories
    if (path === "/" || path === "") {
      const responses: string[] = [];

      const allDirs = await this.getDirectories();
      const rootModified = folderModified(allDirs, this.listingChangedAt);
      // Always include the root collection itself
      responses.push(buildCollectionResponse("/", "", rootModified));

      // If depth > 0, include category directories
      if (depth !== "0") {
        for (const view of mediaViews()) {
          const href = `/${encodeURIComponent(view)}/`;
          responses.push(buildCollectionResponse(href, view, folderModified(this.filterDirectoriesByView(allDirs, view), this.listingChangedAt)));
        }
      }

      res.status(207);
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.send(buildMultistatus(responses));
      return;
    }

    // Parse path segments
    const segments = path.split("/").filter(Boolean);
    const firstSegment = segments[0];

    // Check if the first segment is a media view (category or __all__)
    if (isMediaView(firstSegment)) {
      const view = firstSegment as MediaView;
      const torrentName = segments.length > 1 ? segments[1] : null;
      const fileName = segments.length > 2 ? segments.slice(2).join("/") : null;

      // Category directory listing — show filtered torrents
      if (!torrentName) {
        const dirs = await this.getDirectories();
        const filteredDirs = this.filterDirectoriesByView(dirs, view);
        const responses: string[] = [];

        // Include the category directory itself
        const categoryHref = `/${encodeURIComponent(view)}/`;
        responses.push(buildCollectionResponse(categoryHref, view, folderModified(filteredDirs, this.listingChangedAt)));

        // If depth > 0, include torrent directories
        if (depth !== "0") {
          for (const dir of filteredDirs) {
            const href = `/${encodeURIComponent(view)}/${encodeURIComponent(dir.name)}/`;
            responses.push(buildCollectionResponse(href, dir.name, torrentModified(dir)));
          }
        }

        res.status(207);
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.send(buildMultistatus(responses));
        return;
      }

      // Torrent directory within a category — list files
      const dirs = await this.getDirectories();
      const dir = dirs.find((d) => d.name === torrentName);

      if (!dir) {
        res.status(404).end();
        return;
      }

      if (!fileName) {
        let files = await this.getFilesForTorrent(dir);
        if (this.filesUnknown(files, res)) return;

        // Apply "only show biggest file" for movies category
        if (view === 'movies' && files.length > 1) {
          files = onlyBiggestFile(files);
        }

        const responses: string[] = [];

        // Include the directory itself
        const dirHref = `/${encodeURIComponent(view)}/${encodeURIComponent(dir.name)}/`;
        responses.push(buildCollectionResponse(dirHref, dir.name, torrentModified(dir)));

        // If depth > 0, include files
        if (depth !== "0") {
          responses.push(...buildNestedFileResponses(
            `/${encodeURIComponent(view)}/${encodeURIComponent(dir.name)}`,
            dir.name,
            files,
            torrentModified(dir),
          ));
        }

        res.status(207);
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.send(buildMultistatus(responses));
        return;
      }

      // Single file stat within a category/torrent
      const files = await this.getFilesForTorrent(dir);
      if (this.filesUnknown(files, res)) return;
      const relativePath = fileName.replace(/^\/+|\/+$/g, "");
      const file = files.find((f) => f.name === relativePath ||
        webDavRelativeFilePath(dir.name, f.name) === relativePath);

      // Nested directory requested by a WebDAV client after the root listing.
      // Return only its immediate children; descendants belong to subsequent
      // PROPFIND requests for those child collections.
      if (!file && files.some((f) => {
        const relative = webDavRelativeFilePath(dir.name, f.name);
        return relative.startsWith(`${relativePath}/`);
      })) {
        const baseHref = `/${encodeURIComponent(view)}/${encodeURIComponent(dir.name)}`;
        const responses = [buildCollectionResponse(
          `${baseHref}/${encodeWebDavPath(relativePath)}/`,
          relativePath.split("/").pop() || relativePath,
          torrentModified(dir),
        )];
        responses.push(...buildNestedFileResponses(
          baseHref,
          dir.name,
          files,
          torrentModified(dir),
          relativePath,
        ));
        res.status(207);
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.send(buildMultistatus(responses));
        return;
      }

      if (!file) {
        res.status(404).end();
        return;
      }

      const relativeFilePath = webDavRelativeFilePath(dir.name, file.name);
      const fileHref = `/${encodeURIComponent(view)}/${encodeURIComponent(dir.name)}/${encodeWebDavPath(relativeFilePath)}`;
      const responses = [buildFileResponse(fileHref, file.name, file.size, torrentModified(dir))];

      res.status(207);
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.send(buildMultistatus(responses));
      return;
    }

    // Legacy fallback: direct torrent access without category prefix
    // Supports existing rclone configs that don't use category directories
    const torrentName = firstSegment;
    const fileName = segments.length > 1 ? segments.slice(1).join("/") : null;

    const dirs = await this.getDirectories();
    const dir = dirs.find((d) => d.name === torrentName);

    if (!dir) {
      res.status(404).end();
      return;
    }

    // Torrent directory listing (legacy)
    if (!fileName) {
      const files = await this.getFilesForTorrent(dir);
      if (this.filesUnknown(files, res)) return;
      const responses: string[] = [];

      // Include the directory itself
      const dirHref = `/${encodeURIComponent(dir.name)}/`;
      responses.push(buildCollectionResponse(dirHref, dir.name, torrentModified(dir)));

      // If depth > 0, include files
      if (depth !== "0") {
        responses.push(...buildNestedFileResponses(
          `/${encodeURIComponent(dir.name)}`,
          dir.name,
          files,
          torrentModified(dir),
        ));
      }

      res.status(207);
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.send(buildMultistatus(responses));
      return;
    }

    // Single file stat (legacy)
    const files = await this.getFilesForTorrent(dir);
    if (this.filesUnknown(files, res)) return;
    const relativePath = fileName.replace(/^\/+|\/+$/g, "");
    const file = files.find((f) => f.name === relativePath ||
      webDavRelativeFilePath(dir.name, f.name) === relativePath);

    if (!file && files.some((f) => {
      const relative = webDavRelativeFilePath(dir.name, f.name);
      return relative.startsWith(`${relativePath}/`);
    })) {
      const baseHref = `/${encodeURIComponent(dir.name)}`;
      const responses = [buildCollectionResponse(
        `${baseHref}/${encodeWebDavPath(relativePath)}/`,
        relativePath.split("/").pop() || relativePath,
        torrentModified(dir),
      )];
      responses.push(...buildNestedFileResponses(
        baseHref,
        dir.name,
        files,
        torrentModified(dir),
        relativePath,
      ));
      res.status(207);
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.send(buildMultistatus(responses));
      return;
    }

    if (!file) {
      res.status(404).end();
      return;
    }

    const relativeFilePath = webDavRelativeFilePath(dir.name, file.name);
    const fileHref = `/${encodeURIComponent(dir.name)}/${encodeWebDavPath(relativeFilePath)}`;
    const responses = [buildFileResponse(fileHref, file.name, file.size, torrentModified(dir))];

    res.status(207);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.send(buildMultistatus(responses));
  }

  /**
   * Filters directories by media view.
   * - `__all__` returns all directories (unfiltered).
   * - Category views filter using the media classifier.
   */
  private filterDirectoriesByView(dirs: VirtualDirectory[], view: MediaView): VirtualDirectory[] {
    if (view === '__all__') return dirs;
    return dirs.filter((d) => this.categoryOf(d) === view);
  }

  private learningCategories = false;

  /**
   * Fetches the file lists of torrents that look like movies by name but whose
   * files aren't known yet, so packs named like movies move to their right
   * category without waiting for someone to open them. A few per listing,
   * in the background; each list is stored for good once fetched.
   */
  private async learnPackCategories(dirs: VirtualDirectory[], max = 10): Promise<void> {
    if (this.learningCategories) return;
    this.learningCategories = true;
    try {
      let n = 0;
      for (const d of dirs) {
        if (n >= max || rateLimiter.isRateLimited(this.provider)) break;
        if ((d.files && d.files.length) || this.categoryMemo.has(d.id)) continue;
        if (classifyTorrent(d.originalName || d.name) !== 'movies') continue;
        if (this.cache.getTorrentInfo(d.id) || getCacheEntry(`files:${this.provider}:${d.id}`)) {
          this.categoryOf(d);
          continue;
        }
        n++;
        await this.getFilesForTorrent(d).catch(() => []);
        this.categoryOf(d);
      }
    } finally {
      this.learningCategories = false;
    }
  }

  /**
   * A torrent's category. Real-Debrid listings carry no file names, so a pack
   * named just "BoJack Horseman" looks like a movie (and the movies view shows
   * only its biggest file). Once its files are known, the category from them
   * is stored for good, so it never flips back after a restart or cache expiry,
   * and the mount is told to re-read so the pack moves to shows straight away.
   */
  private categoryOf(d: VirtualDirectory): MediaCategory {
    const name = d.originalName || d.name;
    if (d.files && d.files.length > 0) return classifyTorrent(name, d.files.map((f) => f.name));
    const byName = classifyTorrent(name);
    if (byName !== 'movies') return byName;
    const memo = this.categoryMemo.get(d.id);
    if (memo) return memo;
    const stickyKey = `category:${this.provider}:${d.id}`;
    let category = getCacheEntry(stickyKey) as MediaCategory | null;
    if (!category) {
      let files = this.cache.getTorrentInfo(d.id);
      if (!files) {
        const stored = getCacheEntry(`files:${this.provider}:${d.id}`);
        if (stored) try { files = JSON.parse(stored); } catch { /* ignore */ }
      }
      if (!files || files.length === 0) return byName;
      category = classifyTorrent(name, files.map((f) => f.name));
      setCacheEntry(stickyKey, category, Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);
      if (category !== byName) {
        logWarn(this.provider, `"${d.name}" is a ${category} pack by its files, not a movie; moving it to /${category}`);
        this.listingChangedAt = Date.now();
        try { this.onListingChanged?.(); } catch { /* best effort */ }
      }
    }
    this.categoryMemo.set(d.id, category);
    return category;
  }

  /**
   * Handles HEAD requests — returns file metadata without the body.
   * Used by rclone to check file existence and size before downloading.
   * Supports both categorised paths (/{category}/{torrent}/{file}) and
   * legacy flat paths (/{torrent}/{file}).
   */
  private async handleHead(req: Request, res: Response): Promise<void> {
    const path = decodeURIComponent(req.path).replace(/\/+$/, "") || "/";
    const segments = path.split("/").filter(Boolean);

    // Root or directory HEAD
    if (segments.length < 2) {
      res.status(200).end();
      return;
    }

    // Determine if first segment is a category view
    let torrentName: string;
    let fileName: string;

    if (isMediaView(segments[0])) {
      // Categorised path: /{category}/{torrent}/{file}
      if (segments.length < 3) {
        res.status(200).end(); // Category or torrent directory HEAD
        return;
      }
      torrentName = segments[1];
      fileName = segments.slice(2).join("/");
    } else {
      // Legacy flat path: /{torrent}/{file}
      torrentName = segments[0];
      fileName = segments.slice(1).join("/");
    }

    const dirs = await this.getDirectories();
    const dir = dirs.find((d) => d.name === torrentName);

    if (!dir) {
      res.status(404).end();
      return;
    }

    const files = await this.getFilesForTorrent(dir);
    if (this.filesUnknown(files, res)) return;
    const file = files.find((f) => f.name === fileName ||
      webDavRelativeFilePath(dir.name, f.name) === fileName);

    if (!file) {
      res.status(404).end();
      return;
    }

    res.setHeader("Content-Length", String(file.size));
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Accept-Ranges", "bytes");
    res.status(200).end();
  }

  /**
   * Handles GET requests — resolves the download URL from the provider
   * and returns a 302 redirect to the CDN. This keeps file content
   * off the local machine entirely.
   * Supports both categorised paths (/{category}/{torrent}/{file}) and
   * legacy flat paths (/{torrent}/{file}).
   */
  private async handleGet(req: Request, res: Response): Promise<void> {
    const path = decodeURIComponent(req.path).replace(/\/+$/, "") || "/";
    const segments = path.split("/").filter(Boolean);

    // Can't GET a directory
    if (segments.length < 2) {
      res.status(404).end();
      return;
    }

    // Determine if first segment is a category view
    let torrentName: string;
    let fileName: string;

    if (isMediaView(segments[0])) {
      // Categorised path: /{category}/{torrent}/{file}
      if (segments.length < 3) {
        res.status(404).end(); // Can't GET a category or torrent directory
        return;
      }
      torrentName = segments[1];
      fileName = segments.slice(2).join("/");
    } else {
      // Legacy flat path: /{torrent}/{file}
      torrentName = segments[0];
      fileName = segments.slice(1).join("/");
    }

    const dirs = await this.getDirectories();
    const dir = dirs.find((d) => d.name === torrentName);

    if (!dir) {
      res.status(404).end();
      return;
    }

    const files = await this.getFilesForTorrent(dir);
    if (this.filesUnknown(files, res)) return;
    const file = files.find((f) => f.name === fileName ||
      webDavRelativeFilePath(dir.name, f.name) === fileName);

    if (!file) {
      res.status(404).end();
      return;
    }

    // Resolve the download URL (with caching + retry)
    const downloadUrl = await this.resolveDownloadUrl(dir, file);

    if (!downloadUrl) {
      // A FUSE mount (rclone) reads byte ranges of the real file, so handing it
      // a different, tiny video would corrupt the read. It needs an error it
      // can retry. The fallback video only suits a player fetching the URL.
      if (isRangeOrMountRead(req)) {
        res.setHeader("Retry-After", "5");
        res.status(503).send("File temporarily unavailable — retry shortly.");
        return;
      }
      // Serve error video fallback instead of a bare 503 text response.
      // Media players (Plex/Jellyfin/Emby) handle a video response gracefully
      // (they'll show "Media not found" to the user) rather than hanging or
      // crashing on a 503 text body.
      // Suppress repetitive log spam — media players retry every 2s
      const unavailKey = `unavail:${dir.id}:${file.id}`;
      const lastUnavailLog = this.deadLogTimestamps.get(unavailKey) || 0;
      if (Date.now() - lastUnavailLog > DEAD_LOG_DEDUP_MS) {
        logWarn(this.provider, `Temporarily unavailable: ${dir.name}/${file.name} — serving error video`);
        this.deadLogTimestamps.set(unavailKey, Date.now());
      }
      const errorVideoPath = nodePath.resolve(__dirname, '../../assets/not_found.mp4');
      if (fs.existsSync(errorVideoPath)) {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Retry-After', '5');
        fs.createReadStream(errorVideoPath).pipe(res);
      } else {
        // Fallback to 503 text if error video file is missing
        res.setHeader("Retry-After", "5");
        res.status(503).send("File temporarily unavailable — provider returned an error. Retry shortly.");
      }
      return;
    }

    logRequest(this.provider, `GET ${path} → 302 redirect`);
    res.redirect(302, downloadUrl);
  }

  // -------------------------------------------------------------------------
  // Data Resolution (with caching)
  // -------------------------------------------------------------------------

  /**
   * Retrieves the virtual directory listing, using the cache when available.
   * On cache miss, fetches fresh data from the provider API.
   *
   * @returns Array of virtual directories.
   */
  private async getDirectories(): Promise<VirtualDirectory[]> {
    const cached = this.cache.getTorrentList();
    if (cached) return cached;

    let dirs: VirtualDirectory[] = [];

    try {
      // Use the provider registry to fetch directories — provider-agnostic
      const providerImpl = registry.get(this.provider);
      if (providerImpl) {
        dirs = await providerImpl.fetchDirectories();
      } else if (this.provider === "realdebrid") {
        // Fallback to inline helpers for backwards compatibility
        dirs = await fetchRDDirectories();
      } else {
        dirs = await fetchTBDirectories();
      }
    } catch (err: any) {
      logError(this.provider, `Failed to fetch directories: ${err?.message || String(err)}`);
    }

    if (!dirs || dirs.length === 0) {
      const stale = this.cache.getStaleTorrentList();
      if (stale && stale.length > 0) {
        logWarn(this.provider, `Provider returned empty directory list (rate-limited or error). Serving ${stale.length} stale/cached directories to prevent empty FUSE mount.`);
        return stale;
      }
    }

    this.cache.setTorrentList(dirs);
    this.lastRefresh = new Date().toISOString();
    this.noteListing(dirs);
    void this.learnPackCategories(dirs);
    return dirs;
  }

  /** Fires onListingChanged when the set of torrents differs from the last listing. */
  private noteListing(dirs: VirtualDirectory[]): void {
    if (dirs.length === 0) return;
    const names = new Set(dirs.map((d) => d.name));
    const previous = this.lastListing;
    this.lastListing = names;
    if (!previous) return;
    const changed = previous.size !== names.size || [...names].some((n) => !previous.has(n));
    const before = this.lastDirs;
    this.lastDirs = new Map(dirs.map((d) => [d.name, d]));
    if (changed) {
      this.listingChangedAt = Date.now();
      try { this.onListingChanged?.(); } catch { /* best effort */ }
      if (tachyonEvents.enabled) {
        const added = dirs.filter((d) => !previous.has(d.name));
        const removed = [...previous].filter((n) => !names.has(n)).map((n) => before.get(n)).filter((d): d is VirtualDirectory => !!d);
        void this.emitTachyonEvents(added, removed);
      }
    }
  }

  /** Tell Tachyon about the files of torrents that appeared or disappeared. */
  private async emitTachyonEvents(added: VirtualDirectory[], removed: VirtualDirectory[]): Promise<void> {
    const events: TachyonEvent[] = [];
    for (const d of removed) {
      const files = d.files.length > 0 ? d.files : (this.cache.getStaleTorrentInfo(d.id) || []);
      const category = this.categoryOf(d);
      for (const f of files) {
        events.push({ event: "removed", path: bridgeEventPath(this.provider, category, d.name, webDavRelativeFilePath(d.name, f.name)) });
      }
    }
    for (const d of added) {
      try {
        const files = await this.getFilesForTorrent(d);
        const category = this.categoryOf(d);
        for (const f of files) {
          events.push({
            event: "added",
            path: bridgeEventPath(this.provider, category, d.name, webDavRelativeFilePath(d.name, f.name)),
            size: f.size,
            mtime: d.modified,
          });
        }
      } catch (err: any) {
        logWarn(this.provider, `Tachyon event for ${d.name} skipped: ${err?.message || err}`);
      }
    }
    tachyonEvents.push(...events);
  }

  /**
   * Retrieves file details for a specific torrent, using the cache when available.
   *
   * For TorBox, files are already embedded in the directory listing.
   * For RealDebrid, files are fetched lazily from the `/torrents/info/{id}` endpoint.
   *
   * @param dir - The virtual directory to get files for.
   * @returns Array of virtual files.
   */
  private async getFilesForTorrent(dir: VirtualDirectory): Promise<VirtualFile[]> {
    // If files are already embedded (TorBox, AllDebrid, Premiumize), return them
    if (dir.files.length > 0) {
      return dir.files;
    }

    // Otherwise fetch lazily (RealDebrid)
    const cached = this.cache.getTorrentInfo(dir.id);
    if (cached) return cached;

    // A completed torrent's files never change (a re-add gets a new ID), so
    // asking again after every cache expiry or restart only burns the API limit
    const storeKey = `files:${this.provider}:${dir.id}`;
    const stored = getCacheEntry(storeKey);
    if (stored) {
      const storedFiles = JSON.parse(stored) as VirtualFile[];
      this.cache.setTorrentInfo(dir.id, storedFiles);
      return storedFiles;
    }

    let files: VirtualFile[] = [];

    try {
      // Use provider registry if available
      const providerImpl = registry.get(this.provider);
      if (providerImpl?.fetchTorrentFiles) {
        files = await providerImpl.fetchTorrentFiles(dir.id);
      } else {
        files = await fetchRDTorrentFiles(dir.id);
      }
    } catch (err: any) {
      logError(this.provider, `Failed to fetch files for torrent ${dir.name} (${dir.id}): ${err?.message || String(err)}`);
    }

    if (!files || files.length === 0) {
      const stale = this.cache.getStaleTorrentInfo(dir.id);
      if (stale && stale.length > 0) {
        logWarn(this.provider, `Provider returned empty file list for torrent ${dir.name} (${dir.id}). Serving ${stale.length} stale/cached files.`);
        return stale;
      }
    }

    if (files.length > 0) {
      setCacheEntry(storeKey, JSON.stringify(files), Date.now() + FILE_LIST_STORE_MS);
    }
    // An empty answer caused by a rate limit must not be remembered
    if (files.length > 0 || !rateLimiter.isRateLimited(this.provider)) {
      this.cache.setTorrentInfo(dir.id, files);
    }
    return files;
  }

  /**
   * Answers 503 when the file list is unknown because of a rate limit. An empty
   * folder would tell Plex the files are gone.
   */
  private filesUnknown(files: VirtualFile[], res: Response): boolean {
    if (files.length > 0 || !rateLimiter.isRateLimited(this.provider)) return false;
    res.setHeader("Retry-After", "30");
    res.status(503).send("File list temporarily unavailable (provider rate limit)");
    return true;
  }


  /**
   * Resolves a direct download URL for a file, using the cache when available.
   * On cache miss, calls the provider API to generate a fresh CDN URL.
   *
   * Includes retry-with-backoff to handle transient provider errors
   * (423 Locked, 429 Rate Limit, network blips). This is the primary
   * defence against the cascade failures that plagued pd_zurg.
   *
   * Falls back to stale (expired) cached URLs when fresh resolution fails —
   * CDN URLs typically live 6-12 hours, so stale entries are very likely
   * still valid ("serve stale while locked" strategy).
   *
   * Tracks per-torrent failure counts. After DEAD_TORRENT_THRESHOLD
   * consecutive failures, marks the torrent as dead for the dead scanner
   * to replace.
   *
   * @param dir - The virtual directory containing the file.
   * @param file - The virtual file to resolve.
   * @returns The download URL, or null on failure.
   */
  /**
   * Helper method to flag a torrent as dead in memory and SQLite.
   */
  private flagTorrentAsDead(dir: VirtualDirectory, reason: string): void {
    const currentFailures = (this.torrentFailures.get(dir.id) ?? 0) + 1;
    this.torrentFailures.set(dir.id, currentFailures);
    const flaggedAt = new Date().toISOString();
    
    logError(
      this.provider,
      `Torrent ${dir.name} (${dir.id}) flagged as dead: ${reason} (failures: ${currentFailures})`
    );

    this.deadTorrents.set(dir.id, {
      id: dir.id,
      name: dir.originalName || dir.name,
      provider: this.provider,
      failureCount: currentFailures,
      flaggedAt,
    });

    try {
      upsertDeadTorrent(
        dir.id,
        this.provider,
        dir.id,
        dir.originalName || dir.name,
        currentFailures,
        Date.now(),
        reason,
      );
    } catch (dbErr: any) {
      // Non-critical
    }
  }

  /** A working download means earlier failures were not consecutive. */
  private resetFailures(torrentId: string): void {
    if (this.torrentFailures.delete(torrentId)) {
      try { removeDeadTorrentFromDb(torrentId); } catch {}
    }
  }

  private async resolveDownloadUrl(dir: VirtualDirectory, file: VirtualFile): Promise<string | null> {
    // Check if the torrent is already flagged as dead
    if (this.deadTorrents.has(dir.id)) {
      const deadInfo = this.deadTorrents.get(dir.id)!;

      // Check if the dead flag has expired (TTL)
      const flagAge = Date.now() - new Date(deadInfo.flaggedAt).getTime();
      if (flagAge > DEAD_TORRENT_TTL_MS) {
        log(this.provider, `Dead torrent flag expired for ${dir.name} (${dir.id}) — retrying after ${Math.round(flagAge / 3600000)}h`);
        this.deadTorrents.delete(dir.id);
        this.torrentFailures.delete(dir.id);
        try { removeDeadTorrentFromDb(dir.id); } catch {}
        // Fall through to attempt resolution
      } else {
        // Suppress repetitive log spam — only log once per DEAD_LOG_DEDUP_MS
        const lastLog = this.deadLogTimestamps.get(dir.id) || 0;
        if (Date.now() - lastLog > DEAD_LOG_DEDUP_MS) {
          logWarn(this.provider, `Skipping download resolution for dead torrent ${dir.name} (${dir.id})`);
          this.deadLogTimestamps.set(dir.id, Date.now());
        }
        return null;
      }
    }

    const cacheKey = `${dir.id}:${file.id}`;
    const cached = this.cache.getDownloadUrl(cacheKey);
    if (cached && await this.cachedUrlStillWorks(cacheKey, cached)) {
      // Fresh cache hit — reset failure counter for this torrent
      this.resetFailures(dir.id);
      return cached;
    }

    const label = `${this.provider}:${dir.name}/${file.name}`;
    let transient = false;

    try {
      // AllDebrid's unlock endpoint creates a provider CDN link. Never retry
      // that operation automatically: a failed unlock must not create several
      // links for one client read and can otherwise trigger account suspension.
      // Other providers retain the existing bounded retry policy.
      const maxRetries = this.provider === "alldebrid" ? 0 : 2;
      const url = await retryWithBackoff(
        async () => {
          // Use provider registry for provider-agnostic resolution
          const providerImpl = registry.get(this.provider);
          if (providerImpl && this.provider !== "realdebrid" && this.provider !== "torbox") {
            // New providers (AllDebrid, Premiumize, etc.) use the interface
            return providerImpl.resolveDownloadUrl(dir.id, file.id, file.linkIndex);
          }
          // Legacy inline helpers for RD/TB (proven, battle-tested)
          if (this.provider === "realdebrid") {
            if (typeof file.linkIndex !== "number") {
              throw new UnplayableTorrentError(`No link index for file ${file.name} in torrent ${dir.name}`);
            }
            return resolveRDDownloadUrl(dir.id, file.linkIndex, { name: file.name, size: file.size, link: file.link });
          } else {
            return resolveTBDownloadUrl(dir.id, file.id);
          }
        },
        maxRetries,
        1000, // bounded backoff for providers that support retries
        label,
      );

      if (url) {
        // A fresh Real-Debrid link can answer 503 while its CDN node fetches the file
        if (this.provider === "realdebrid" && !(await waitUntilServing(url))) {
          logWarn(this.provider, `Download link for ${file.name} still answers 503 after ~10 s; passing it on anyway`);
        }
        this.cache.setDownloadUrl(cacheKey, url);
        this.cache.urlCheckedAt.set(cacheKey, Date.now());
        // Successful resolution — reset failure counter
        this.resetFailures(dir.id);
        return url;
      }
    } catch (err: any) {
      if (err instanceof UnplayableTorrentError || err?.name === "UnplayableTorrentError") {
        // Distinguish between per-file issues and whole-torrent issues.
        // Link index out-of-range is a per-file problem (stale link mapping) —
        // don't kill the entire torrent because of one bad file in a 200-file pack.
        const isLinkIndexError = err.message?.includes('out of range') || err.message?.startsWith('per-file:');
        if (isLinkIndexError) {
          logWarn(this.provider, `Per-file error (not flagging torrent as dead): ${err.message}`);
          // Return null for THIS file — it'll serve the error video.
          // But the rest of the torrent's files remain playable.
        } else {
          if (err.message?.includes('one archive')) {
            // A file list stored before archives were detected still maps the
            // archive to the first episode; forget it so the folder empties
            noteArchivedTorrent(dir.id, dir.name);
            deleteCacheEntry(`files:${this.provider}:${dir.id}`);
            this.cache.forgetTorrentInfo(dir.id);
            // rclone and Plex still have the old listing; tell them to re-read
            this.listingChangedAt = Date.now();
            try { this.onListingChanged?.(); } catch { /* best effort */ }
          }
          this.flagTorrentAsDead(dir, err.message || 'Unplayable torrent');
        }
        return null;
      }
      if (err instanceof TransientResolutionError) {
        transient = true;
      } else {
        logError(this.provider, `Unexpected error during download URL resolution: ${err?.message || String(err)}`);
      }
    }

    // Fresh resolution failed — try stale cache ("serve stale while locked")
    const staleUrl = this.cache.getStaleDownloadUrl(cacheKey);
    if (staleUrl) {
      logWarn(this.provider, `Serving stale cached URL for ${dir.name}/${file.name} (fresh resolution failed)`);
      // Don't increment failure counter for stale hits — the file is still serving
      return staleUrl;
    }

    // A rate limit or outage is not the torrent's fault
    if (transient || rateLimiter.isRateLimited(this.provider)) return null;

    // Total failure — no fresh URL, no stale URL. Track for dead torrent detection.
    const currentFailures = (this.torrentFailures.get(dir.id) ?? 0) + 1;
    this.torrentFailures.set(dir.id, currentFailures);

    // Persist failure count to database
    try {
      upsertDeadTorrent(
        dir.id,
        this.provider,
        dir.id,
        dir.originalName || dir.name,
        currentFailures,
        undefined,
        LINK_FAILURE_REASON,
      );
    } catch (dbErr: any) {
      // Non-critical — in-memory tracking still works
    }

    if (currentFailures >= DEAD_TORRENT_THRESHOLD) {
      this.flagTorrentAsDead(dir, `Flagged as dead after ${currentFailures} consecutive failures`);
    }

    return null;
  }

  /**
   * Providers can expire or revoke a download link before our cache does.
   * Handing out a dead link fails every read of that file until the cache
   * expires (hours), so a link that hasn't been confirmed for a while gets
   * a one-byte check first. Only a clear rejection drops it: a timeout or
   * network blip keeps the link, since the CDN may just be slow.
   */
  private async cachedUrlStillWorks(cacheKey: string, url: string): Promise<boolean> {
    const checkedAt = this.cache.urlCheckedAt.get(cacheKey) ?? 0;
    if (Date.now() - checkedAt < URL_RECHECK_MS) return true;
    const status = await probeDownloadUrl(url);
    if (status === "dead") {
      logWarn(this.provider, `Cached download link no longer works; fetching a new one`);
      this.cache.forgetDownloadUrl(cacheKey);
      return false;
    }
    this.cache.urlCheckedAt.set(cacheKey, Date.now());
    return true;
  }

  // -------------------------------------------------------------------------
  // Dead Torrent API
  // -------------------------------------------------------------------------

  /**
   * Returns torrents that have been flagged as dead due to persistent
   * download failures. External consumers (dead scanner) can use this
   * to delete them from the provider and search for replacements.
   *
   * @returns Map of torrent ID to dead torrent info.
   */
  getDeadTorrents(): Map<string, DeadTorrentInfo> {
    return new Map(this.deadTorrents);
  }

  /**
   * Clears a torrent from the dead list after it's been handled
   * (deleted from provider, replacement queued, etc.).
   *
   * @param torrentId - The torrent ID to clear.
   */
  clearDeadTorrent(torrentId: string): void {
    this.deadTorrents.delete(torrentId);
    this.torrentFailures.delete(torrentId);

    // Remove from database
    try {
      removeDeadTorrentFromDb(torrentId);
    } catch (err: any) {
      logWarn(this.provider, `Failed to remove dead torrent from database: ${err?.message}`);
    }

    log(this.provider, `Cleared dead torrent flag for ${torrentId}`);
  }
}
