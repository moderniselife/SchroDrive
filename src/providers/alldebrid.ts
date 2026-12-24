/**
 * SchroDrive — AllDebrid Provider Implementation
 *
 * Implements the {@link DebridProvider} interface for the AllDebrid
 * debrid service. Wraps the AllDebrid v4/v4.1 API (magnet listing, upload,
 * file-tree retrieval, link unlocking) and adds WebDAV bridge support methods
 * (directory fetching, URL resolution).
 *
 * All requests are rate-limited via the shared {@link rateLimiter} singleton,
 * with automatic caching of successful responses to serve during backoff periods.
 * HTTP agents are forced to IPv4 to avoid IPv6 timeout issues in Docker containers.
 *
 * AllDebrid authenticates via `Authorization: Bearer <apikey>` header.
 * Rate limits: 12 req/s, 600 req/min.
 *
 * API version notes (Oct 2024+):
 * - /v4/magnet/status is DEPRECATED — use /v4.1/magnet/status (POST)
 * - /v4/magnet/upload, /v4/magnet/delete, /v4/link/unlock remain v4
 * - Auth: Bearer header (query param `apikey` removed)
 *
 * @module providers/alldebrid
 */

import { magnetFromHash } from '../core/magnet';
import { titleMatchesTorrent } from '../core/titleMatch';
import { axiosIPv4 } from '../core/httpClient';
import { sanitiseName } from '../core/utils';
import { config } from '../core/config';
import { rateLimiter } from '../core/rateLimiter';
import { tokenRotator } from '../core/tokenRotator';
import { UnplayableTorrentError, TransientResolutionError, isTransientResolutionFailure } from '../core/errors';
import type {
  DebridProvider,
  TorrentInfo,
  TorrentFile,
  AddMagnetResult,
  RepairResult,
  VirtualDirectory,
  VirtualFile,
  TorrentStatusResult,
} from './index';

// ===========================================================================
// Constants & HTTP Configuration
// ===========================================================================

const PROVIDER_NAME = 'alldebrid';



// Cache keys for the shared rateLimiter cache
const TORRENT_LIST_CACHE_KEY = 'alldebrid_torrents';

// ===========================================================================
// AllDebrid Status Code Mapping
// ===========================================================================

/**
 * Maps AllDebrid magnet status codes (v4.1) to human-readable strings.
 *
 * - 0: In Queue — queued for processing
 * - 1: Downloading — actively downloading from peers
 * - 2: Compressing / Moving
 * - 3: Uploading
 * - 4: Ready — fully downloaded and available
 * - 5: Upload fail
 * - 6: Internal error on unpacking
 * - 7: Not downloaded in 20 min
 * - 8: File too big
 * - 9: Internal error
 * - 10: Download took more than 72h
 */
const STATUS_MAP: Record<number, string> = {
  0: 'processing',
  1: 'downloading',
  2: 'compressing',
  3: 'uploading',
  4: 'finished',
  5: 'upload_error',
  6: 'unpack_error',
  7: 'timeout_20min',
  8: 'file_too_big',
  9: 'internal_error',
  10: 'timeout_72h',
};

/** Status codes that indicate an error / dead torrent. */
const ERROR_STATUS_CODES = new Set([5, 6, 7, 8, 9, 10]);

/** Status code that indicates a fully completed torrent. */
const FINISHED_STATUS_CODE = 4;

// ===========================================================================
// Helpers
// ===========================================================================

/**
 * Returns the AllDebrid API base URL (no version suffix), stripping any trailing slash.
 *
 * @returns The normalised base URL.
 */
function getBaseUrl(): string {
  return (config.alldebridApiBase || 'https://api.alldebrid.com').replace(/\/v4\.?\d*\/?$/, '').replace(/\/$/, '');
}

/**
 * Returns the API key to use for the current request.
 */
function getApiKey(overrideApiKey?: string): string {
  return overrideApiKey || config.alldebridApiKey;
}

/**
 * Builds common headers for AllDebrid API requests.
 * Uses `Authorization: Bearer <apikey>` header (v4.1+ auth method).
 *
 * @param overrideApiKey - Optional API key override for token rotation.
 * @returns Headers object with Authorization and agent.
 */
function authHeaders(overrideApiKey?: string): Record<string, string> {
  return {
    'Authorization': `Bearer ${getApiKey(overrideApiKey)}`,
  };
}

/**
 * Constructs a URL for AllDebrid API requests.
 * The path should include the version prefix (e.g. `/v4/magnet/upload` or `/v4.1/magnet/status`).
 *
 * @param path - The API path with version prefix (e.g. `/v4.1/magnet/status`).
 * @param extra - Additional query parameters to include.
 * @returns The fully-qualified URL string.
 */
function buildUrl(path: string, extra: Record<string, string> = {}): string {
  const base = getBaseUrl();
  const url = new URL(path.startsWith('http') ? path : `${base}${path}`);
  // Add agent parameter (still supported as query param)
  url.searchParams.set('agent', config.alldebridAgent || 'schrodrive');
  for (const [key, value] of Object.entries(extra)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}



/**
 * Extracts the response data from an AllDebrid API response.
 *
 * AllDebrid wraps all responses in `{ status: "success"|"error", data: {...} }`.
 * This helper extracts the `data` property and throws on error responses.
 *
 * @param res - The Axios response object.
 * @param operation - Description of the operation for error messages.
 * @returns The unwrapped data object.
 * @throws {Error} If the response indicates an error.
 */
function unwrapResponse(res: any, operation: string): any {
  const body = res?.data;
  if (body?.status === 'error') {
    const errMsg = body?.error?.message || body?.error?.code || 'Unknown AllDebrid error';
    throw new Error(`AllDebrid ${operation} failed: ${errMsg}`);
  }
  return body?.data ?? body;
}

interface AllDebridFileNode {
  n?: string;
  s?: number;
  l?: string;
  e?: AllDebridFileNode[];
}

interface FlattenedAllDebridFile {
  path: string;
  size: number;
  link?: string;
}

/**
 * Flattens AllDebrid's recursive `n`/`e` file tree while retaining the
 * provider-relative path. File names are sanitised per path component so the
 * separator remains meaningful to the WebDAV bridge.
 */
function flattenAllDebridFiles(nodes: unknown, parentPath = ''): FlattenedAllDebridFile[] {
  if (!Array.isArray(nodes)) return [];

  const flattened: FlattenedAllDebridFile[] = [];
  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== 'object') continue;
    const node = rawNode as AllDebridFileNode;
    const rawName = typeof node.n === 'string' ? node.n : '';
    if (!rawName) continue;

    const safeName = sanitiseName(rawName);
    const relativePath = parentPath ? `${parentPath}/${safeName}` : safeName;
    if (Array.isArray(node.e)) {
      flattened.push(...flattenAllDebridFiles(node.e, relativePath));
      continue;
    }

    flattened.push({
      path: relativePath,
      size: typeof node.s === 'number' ? node.s : 0,
      link: typeof node.l === 'string' ? node.l : undefined,
    });
  }
  return flattened;
}

function getMagnetEntries(data: any): any[] {
  if (Array.isArray(data?.magnets)) return data.magnets;
  if (data?.magnets && typeof data.magnets === 'object') return [data.magnets];
  return [];
}

// ===========================================================================
// AllDebridProvider
// ===========================================================================

/**
 * Debrid provider implementation for AllDebrid.
 *
 * Wraps all AllDebrid-specific API interactions behind the standard
 * {@link DebridProvider} interface, including torrent management,
 * WebDAV bridge support, and mount configuration.
 *
 * AllDebrid exposes magnet state through `/magnet/status` and completed file
 * trees through `/magnet/files`.
 */
export class AllDebridProvider implements DebridProvider {
  readonly id = 'alldebrid' as const;
  readonly displayName = 'AllDebrid';

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  /**
   * Checks whether AllDebrid is configured with a valid API key.
   *
   * @returns `true` if the AllDebrid API key is set in the configuration.
   */
  isConfigured(): boolean {
    return !!config.alldebridApiKey;
  }

  /**
   * Checks whether AllDebrid API requests are currently rate-limited.
   *
   * @returns `true` if the provider is in a backoff period.
   */
  isRateLimited(): boolean {
    return rateLimiter.isRateLimited(PROVIDER_NAME);
  }

  /**
   * Returns the remaining wait time (in seconds) before AllDebrid requests
   * can resume after a rate limit.
   *
   * @returns Remaining wait time in seconds, or 0 if not rate-limited.
   */
  getWaitTime(): number {
    return rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
  }

  // -------------------------------------------------------------------------
  // Torrent Operations
  // -------------------------------------------------------------------------

  /**
   * Fetches the complete list of magnets from AllDebrid.
   * Returns cached data when rate-limited or on error.
   *
   * AllDebrid returns all magnets in a single request via
   * `POST /v4.1/magnet/status` (no pagination needed).
   *
   * @returns An array of normalised torrent info objects.
   */
  async listTorrents(): Promise<TorrentInfo[]> {
    return (await this.listTorrentsWithStatus()).torrents;
  }

  /**
   * Looks up one magnet directly by its persisted AllDebrid ID.
   * An explicit not-found response is authoritative; cached or transient
   * failures remain unknown and never prove deletion.
   */
  async getTorrentStatus(torrentId: string): Promise<TorrentStatusResult> {
    if (!this.isConfigured()) return { status: 'unknown', reason: 'provider not configured' };
    if (this.isRateLimited()) return { status: 'unknown', reason: 'provider rate limited' };

    await rateLimiter.throttle(PROVIDER_NAME);
    try {
      const url = buildUrl('/v4.1/magnet/status', { id: torrentId });
      const res = await axiosIPv4.post(url, null, { headers: authHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      const data = unwrapResponse(res, 'get magnet status');
      const magnet = Array.isArray(data?.magnets) ? data.magnets[0] : data?.magnets;
      if (!magnet || typeof magnet !== 'object') {
        return { status: 'unknown', reason: 'provider returned an invalid magnet payload' };
      }
      const torrent = this.normaliseTorrents([magnet])[0];
      return torrent?.id === String(torrentId)
        ? { status: 'present', torrent }
        : { status: 'unknown', reason: 'provider returned a mismatched magnet ID' };
    } catch (err: any) {
      const hasProviderResponse = Boolean(err?.response);
      const responseBody = hasProviderResponse ? JSON.stringify(err.response.data || {}).toLowerCase() : '';
      const code = String(err?.response?.data?.error?.code || '').toLowerCase();
      if (err?.response?.status === 404 || (hasProviderResponse && /not[ _-]?found|does not exist|unknown id/.test(`${code} ${responseBody}`))) {
        return { status: 'missing' };
      }
      this.handleError(err, `get magnet status ${torrentId}`);
      return { status: 'unknown', reason: err?.message || 'provider lookup failed' };
    }
  }

  /**
   * Status-aware variant used by the Arr bridge. Cached or empty responses
   * returned during rate limits/errors are deliberately marked incomplete so
   * callers never interpret them as proof that a submitted magnet vanished.
   */
  async listTorrentsWithStatus(): Promise<{ torrents: TorrentInfo[]; complete: boolean }> {
    if (!this.isConfigured()) return { torrents: [], complete: false };

    // Return cached data if rate-limited
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached) {
        console.warn(`[${new Date().toISOString()}][ad] rate limited, returning cached list (${cached.length} items, wait ${waitTime}s)`);
        return { torrents: this.normaliseTorrents(cached), complete: false };
      }
      console.warn(`[${new Date().toISOString()}][ad] rate limited, no cache available (wait ${waitTime}s)`);
      return { torrents: [], complete: false };
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const url = buildUrl('/v4.1/magnet/status');
      const res = await axiosIPv4.post(url, null, { headers: authHeaders(), timeout: 30000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const data = unwrapResponse(res, 'list magnets');
      const magnets = getMagnetEntries(data);

      rateLimiter.setCache(TORRENT_LIST_CACHE_KEY, magnets);
      console.log(`[${new Date().toISOString()}][ad] fetched ${magnets.length} magnets`);
      return { torrents: this.normaliseTorrents(magnets), complete: true };
    } catch (err: any) {
      this.handleError(err, 'list torrents');

      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached) {
        console.log(`[${new Date().toISOString()}][ad] returning cached list on error (${cached.length} items)`);
        return { torrents: this.normaliseTorrents(cached), complete: false };
      }
      return { torrents: [], complete: false };
    }
  }

  /**
   * Adds a magnet link to AllDebrid for downloading.
   *
   * Uses `POST /v4/magnet/upload` with `magnets[]=MAGNET`. AllDebrid selects
   * and exposes the completed file tree through its current magnet lifecycle;
   * no obsolete file-selection request is required.
   *
   * Throws if rate-limited or if the API request fails.
   *
   * @param magnet - The magnet URI to add.
   * @param _name - Unused (AllDebrid doesn't support naming magnets). Kept for interface compatibility.
   * @returns An object containing the magnet `id` from the AllDebrid response.
   * @throws {Error} If the provider is rate-limited or the request fails.
   */
  async addMagnet(magnet: string, _name?: string): Promise<AddMagnetResult> {
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      throw new Error(`AllDebrid rate limited, retry in ${waitTime}s`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      // Step 1: Upload the magnet
      const uploadUrl = buildUrl('/v4/magnet/upload');
      const params = new URLSearchParams();
      params.set('magnets[]', magnet);

      const uploadRes = await axiosIPv4.post(uploadUrl, params, {
        headers: { ...authHeaders(), 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 20000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const uploadData = unwrapResponse(uploadRes, 'upload magnet');
      // AllDebrid returns { magnets: [{ id, name, ... }] }
      const magnetEntries = Array.isArray(uploadData?.magnets) ? uploadData.magnets : [];
      const firstMagnet = magnetEntries[0];
      const id = String(firstMagnet?.id || '');

      if (!id) {
        const responseBody = uploadRes?.data;
        const providerError = responseBody?.error?.message || responseBody?.error?.code || '';
        const itemError = firstMagnet?.error?.message || firstMagnet?.error?.code || '';
        const dataKeys = uploadData && typeof uploadData === 'object'
          ? Object.keys(uploadData).slice(0, 12).join(',')
          : '';
        throw new Error(
          `AllDebrid upload returned no magnet ID (status=${responseBody?.status || 'unknown'} ` +
          `error=${providerError || 'none'} itemError=${itemError || 'none'} magnets=${magnetEntries.length} ` +
          `dataKeys=${dataKeys || 'none'})`,
        );
      }

      return { id };
    } catch (err: any) {
      this.handleError(err, 'add magnet');
      throw err;
    }
  }

  /**
   * Uploads a .torrent file buffer to AllDebrid.
   *
   * Uses `POST /v4/magnet/upload/file` with multipart form data.
   * The file is sent as a `files[]` field in the form. The returned ID is
   * subsequently handled through the same status/files lifecycle as magnets.
   *
   * @param fileBuffer - The raw .torrent file contents.
   * @param name - Optional human-readable name for logging.
   * @returns An object containing the magnet `id` from the AllDebrid response.
   * @throws {Error} If the provider is rate-limited or the request fails.
   */
  async addTorrentFile(fileBuffer: Buffer, name?: string): Promise<AddMagnetResult> {
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      throw new Error(`AllDebrid rate limited, retry in ${waitTime}s`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const url = buildUrl('/v4/magnet/upload/file');
      console.log(`[${new Date().toISOString()}][ad] Uploading .torrent file${name ? `: ${name}` : ''}`);

      const formData = new FormData();
      formData.append('files[]', new Blob([new Uint8Array(fileBuffer)], { type: 'application/x-bittorrent' }), name || 'upload.torrent');

      const uploadRes = await axiosIPv4.post(url, formData, {
        headers: { ...authHeaders() },
        timeout: 30000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const uploadData = unwrapResponse(uploadRes, 'upload torrent file');
      // AllDebrid returns { files: [{ id, ... }] } or { magnets: [{ id, ... }] }
      const magnetId = String(
        uploadData?.files?.[0]?.id || uploadData?.magnets?.[0]?.id || '',
      );

      if (!magnetId) {
        throw new Error('AllDebrid upload/file returned no magnet ID');
      }

      return { id: magnetId };
    } catch (err: any) {
      this.handleError(err, 'add torrent file');
      throw err;
    }
  }

  /**
   * Checks whether a magnet with a matching title already exists in AllDebrid.
   *
   * Fetches the current magnet list and performs a case-insensitive
   * bi-directional substring match (search ⊂ magnet name or
   * magnet name ⊂ search) to catch partial matches.
   *
   * @param title - The title to search for among existing magnets.
   * @returns `true` if a matching magnet already exists.
   */
  async checkExisting(title: string): Promise<boolean> {
    if (!this.isConfigured()) return false;

    try {
      const torrents = await this.listTorrents();
      return torrents.some((t) => titleMatchesTorrent(title, t.name));
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][ad] check existing failed`, { error: err?.message });
      throw err;
    }
  }

  /**
   * Determines whether an AllDebrid magnet is considered "dead" (failed or errored).
   *
   * A torrent is NOT dead if its progress has reached 100%. Otherwise, it is
   * considered dead if its status maps to an error status code (5, 6, or 7)
   * or contains "error" in the status string.
   *
   * @param torrent - The normalised torrent info object.
   * @returns `true` if the torrent is dead/failed.
   */
  isTorrentDead(torrent: TorrentInfo): boolean {
    const s = String(torrent?.status || '').toLowerCase();
    // Completed torrents are never dead, regardless of status string
    if (typeof torrent?.progress === 'number' && torrent.progress >= 100) return false;
    if (s.includes('error') || s.includes('dead')) return true;
    return false;
  }

  /**
   * Deletes a magnet from AllDebrid by its ID.
   *
   * Uses the `GET /v4/magnet/delete?id=ID` endpoint. Rate-limit aware.
   *
   * @param torrentId - The AllDebrid magnet ID to delete.
   * @throws {Error} If the deletion fails.
   */
  async deleteTorrent(torrentId: string): Promise<void> {
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      throw new Error(`AllDebrid rate limited, cannot delete torrent ${torrentId}`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const url = buildUrl('/v4/magnet/delete', { id: torrentId });
      await axiosIPv4.post(url, null, { headers: authHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      console.log(`[${new Date().toISOString()}][ad] deleted magnet ${torrentId}`);
    } catch (err: any) {
      this.handleError(err, `delete torrent ${torrentId}`);
      throw err;
    }
  }

  /**
   * Returns the info hash for a magnet, used for repair (re-adding).
   *
   * Fetches the magnet info from AllDebrid and returns the hash field.
   * AllDebrid exposes the hash via `GET /v4/magnet/status?id=ID`.
   *
   * @param torrentId - The AllDebrid magnet ID.
   * @returns The info hash string, or null if not available.
   */
  async getInfoHash(torrentId: string): Promise<string | null> {
    // Check cached torrent list first (avoid unnecessary API call)
    const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
    if (cached) {
      const magnet = cached.find((m: any) => String(m.id) === String(torrentId));
      if (magnet?.hash) return magnet.hash;
    }

    // Fall back to API call for specific magnet
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) return null;
    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const url = buildUrl('/v4.1/magnet/status', { id: torrentId });
      const res = await axiosIPv4.post(url, null, { headers: authHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const data = unwrapResponse(res, 'get magnet info');
      // Single magnet query returns { magnets: { ... } } (object, not array)
      const magnet = Array.isArray(data?.magnets) ? data.magnets[0] : data?.magnets;
      const hash = magnet?.hash;
      return typeof hash === 'string' && hash.length >= 32 ? hash : null;
    } catch (err: any) {
      this.handleError(err, `get info hash ${torrentId}`);
      return null;
    }
  }

  /**
   * Attempts to repair a dead magnet by re-adding the same magnet.
   *
   * Flow:
   * 1. Fetch the info hash from the dead magnet
   * 2. Delete the broken magnet
   * 3. Re-add the same magnet to AllDebrid
   * 4. If successful → repaired; if failed → needs replacement
   *
   * @param torrentId - The AllDebrid magnet ID to repair.
   * @returns `true` if repair succeeded, `false` if the magnet should be replaced.
   */
  async repairTorrent(torrentId: string, name?: string): Promise<RepairResult> {
    console.log(`[${new Date().toISOString()}][ad] attempting repair for magnet ${torrentId}`);

    // Step 1: Get the info hash before deletion
    const infoHash = await this.getInfoHash(torrentId);
    if (!infoHash) {
      console.warn(`[${new Date().toISOString()}][ad] repair failed — could not get info hash for ${torrentId}`);
      return { repaired: false };
    }

    // Step 2: Delete the broken magnet
    try {
      await this.deleteTorrent(torrentId);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][ad] repair delete failed for ${torrentId}`, { err: err?.message });
      return { repaired: false };
    }

    // Step 3: Re-add the same magnet
    const magnet = magnetFromHash(infoHash, name);
    try {
      const result = await this.addMagnet(magnet);
      if (result.id) {
        console.log(`[${new Date().toISOString()}][ad] repair successful — re-added as ${result.id}`, { hash: infoHash });
        return { repaired: true };
      }
    } catch (err: any) {
      const status = err?.response?.status || err?.status;
      if (status === 451) {
        console.warn(`[${new Date().toISOString()}][ad] ⚖️ repair blocked — 451 Unavailable For Legal Reasons`, { hash: infoHash });
        return { repaired: false, reason: 'legally-blocked' };
      }
      console.warn(`[${new Date().toISOString()}][ad] repair re-add failed`, { hash: infoHash, err: err?.message });
    }

    return { repaired: false };
  }

  // -------------------------------------------------------------------------
  // WebDAV Bridge Support
  // -------------------------------------------------------------------------

  /**
   * Fetches and flattens current AllDebrid file trees for one or more magnets.
   * The endpoint accepts repeated `id[]` form fields and returns one entry per
   * magnet. It is intentionally called only after status has identified ready
   * magnets, except when resolving a specific already-listed virtual file.
   */
  private async fetchFileTrees(
    magnetIds: string[],
    overrideApiKey?: string,
  ): Promise<Map<string, FlattenedAllDebridFile[]>> {
    const result = new Map<string, FlattenedAllDebridFile[]>();
    const ids = [...new Set(magnetIds.map(String).filter(Boolean))];
    if (ids.length === 0) return result;

    if (rateLimiter.isRateLimited(PROVIDER_NAME) && !overrideApiKey) {
      console.warn(`[${new Date().toISOString()}][ad] rate limited, skipping file-tree fetch`);
      return result;
    }

    await rateLimiter.throttle(PROVIDER_NAME);
    try {
      const url = buildUrl('/v4/magnet/files');
      const params = new URLSearchParams();
      for (const id of ids) params.append('id[]', id);

      const res = await axiosIPv4.post(url, params, {
        headers: {
          ...authHeaders(overrideApiKey),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        timeout: 30000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const data = unwrapResponse(res, 'fetch magnet files');
      for (const magnet of getMagnetEntries(data)) {
        const id = String(magnet?.id || '');
        if (!id) continue;
        result.set(id, flattenAllDebridFiles(magnet.files));
      }
    } catch (err: any) {
      this.handleError(err, 'fetch magnet files', overrideApiKey);
    }

    return result;
  }

  /**
   * Returns completed virtual directories for an explicit magnet subset.
   * This is read-only and lets provider reconciliation implement
   * a bounded recent scan without downloading or mutating provider state.
   */
  async fetchDirectoriesForIds(magnets: Array<Pick<TorrentInfo, 'id' | 'name' | 'filename'>>): Promise<VirtualDirectory[]> {
    const ids = magnets.map((magnet) => String(magnet.id)).filter(Boolean);
    const fileTrees = await this.fetchFileTrees(ids);
    return magnets.map((magnet) => {
      const id = String(magnet.id);
      const files: VirtualFile[] = (fileTrees.get(id) || []).map((file) => ({
        id: file.path,
        name: file.path,
        size: file.size,
      }));
      return {
        id,
        name: sanitiseName(magnet.filename || magnet.name || id),
        originalName: magnet.filename || magnet.name || id,
        files,
      };
    });
  }

  /**
   * Fetches the complete magnet list from AllDebrid and converts it into
   * virtual directories. Only includes fully downloaded magnets
   * (statusCode === 4 / "finished").
   *
   * AllDebrid status provides lifecycle data; completed file details are
   * loaded from the dedicated `/v4/magnet/files` endpoint.
   *
   * @returns Array of virtual directories representing completed AllDebrid magnets.
   */
  async fetchDirectories(): Promise<VirtualDirectory[]> {
    if (!this.isConfigured()) return [];

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      console.warn(`[${new Date().toISOString()}][ad] rate limited, skipping directory fetch`);
      return [];
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const url = buildUrl('/v4.1/magnet/status');
      const res = await axiosIPv4.post(url, null, { headers: authHeaders(), timeout: 30000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const data = unwrapResponse(res, 'fetch directories');
      const magnets: any[] = getMagnetEntries(data);

      // Only include fully downloaded magnets (statusCode 4 = finished)
      const completed = magnets.filter((m) => {
        const statusCode = typeof m.statusCode === 'number' ? m.statusCode : -1;
        return statusCode === FINISHED_STATUS_CODE;
      });

      console.log(`[${new Date().toISOString()}][ad] fetched ${completed.length} completed magnets out of ${magnets.length} total`);

      const fileTrees = await this.fetchFileTrees(completed.map((m) => String(m.id)));
      return completed.map((m) => {
        const id = String(m.id);
        const files: VirtualFile[] = (fileTrees.get(id) || []).map((file) => ({
          id: file.path,
          name: file.path,
          size: file.size,
        }));

        return {
          id,
          name: sanitiseName(m.filename || m.name || id),
          originalName: m.filename || m.name || id,
          files,
        };
      });
    } catch (err: any) {
      this.handleError(err, 'fetch directories');
      return [];
    }
  }

  /**
   * Resolves a direct download URL for an AllDebrid file by reading the
   * current file tree from `/v4/magnet/files` and unlocking its `l` link via
   * `POST /v4/link/unlock`.
   *
   * @param torrentId - The AllDebrid magnet ID.
   * @param fileId - The provider-relative path used by the virtual listing.
   * @param _linkIndex - Unused for AllDebrid.
   * @returns The direct download URL, or `null` on failure.
   */
  async resolveDownloadUrl(torrentId: string, fileId: string, _linkIndex?: number): Promise<string | null> {
    const downloadToken = tokenRotator.getDownloadToken(PROVIDER_NAME) || config.alldebridApiKey;
    const isRotated = downloadToken !== config.alldebridApiKey;

    if (rateLimiter.isRateLimited(PROVIDER_NAME) && !isRotated) {
      console.warn(`[${new Date().toISOString()}][ad] rate limited, cannot resolve download URL for magnet ${torrentId}`);
      throw new TransientResolutionError('AllDebrid is rate limited');
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    try {
      const fileTrees = await this.fetchFileTrees([torrentId], downloadToken);
      const file = fileTrees.get(String(torrentId))?.find((entry) => entry.path === fileId);
      const fileLink = file?.link;
      if (!fileLink) {
        console.error(`[${new Date().toISOString()}][ad] no link found for file ${fileId} in magnet ${torrentId}`);
        return null;
      }

      // Unlock the link to get the direct download URL
      await rateLimiter.throttle(PROVIDER_NAME);
      const unlockUrl = buildUrl('/v4/link/unlock');
      const params = new URLSearchParams();
      params.set('link', fileLink);

      const unlockRes = await axiosIPv4.post(unlockUrl, params, {
        headers: { ...authHeaders(downloadToken), 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 20000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const unlockData = unwrapResponse(unlockRes, 'unlock link');
      const downloadUrl = unlockData?.link;

      if (!downloadUrl) {
        console.error(`[${new Date().toISOString()}][ad] unlock returned no download URL for magnet ${torrentId}, file ${fileId}`);
        return null;
      }

      return downloadUrl;
    } catch (err: any) {
      this.handleError(err, `resolve download URL for magnet ${torrentId}, file ${fileId}`, downloadToken);
      const status = err?.response?.status;
      if ((status === 503 || status === 429) && downloadToken !== config.alldebridApiKey) {
        const duration = status === 429 ? 60 * 60 * 1000 : undefined; // 1 hour for 429
        tokenRotator.markTokenLimited(PROVIDER_NAME, downloadToken, `${status} ${err?.response?.statusText || 'limit'}`, duration);
      }
      if (isTransientResolutionFailure(err)) throw new TransientResolutionError(err?.message || String(err));
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Mount Configuration
  // -------------------------------------------------------------------------

  /**
   * Checks whether native AllDebrid WebDAV credentials are configured.
   *
   * @returns `true` if all three WebDAV settings (URL, username, password) are set.
   */
  hasDirectWebDAV(): boolean {
    return !!(config.alldebridWebdavUrl && config.alldebridWebdavUsername && config.alldebridWebdavPassword);
  }

  /**
   * Checks whether the AllDebrid API key is configured.
   *
   * @returns `true` if the API key is set.
   */
  hasApiKey(): boolean {
    return !!config.alldebridApiKey;
  }

  /**
   * Returns the native AllDebrid WebDAV connection details.
   *
   * @returns WebDAV config object, or `null` if not fully configured.
   */
  getWebDAVConfig(): { url: string; username: string; password: string } | null {
    if (!this.hasDirectWebDAV()) return null;
    return {
      url: config.alldebridWebdavUrl,
      username: config.alldebridWebdavUsername,
      password: config.alldebridWebdavPassword,
    };
  }

  /**
   * Returns the local port the WebDAV bridge listens on for AllDebrid.
   *
   * @returns The configured bridge port (default: 9128).
   */
  getBridgePort(): number {
    return config.webdavBridgePortAD;
  }

  // -------------------------------------------------------------------------
  // Private Helpers
  // -------------------------------------------------------------------------

  /**
   * Normalises raw AllDebrid magnet API responses into the standard {@link TorrentInfo} shape.
   *
   * AllDebrid uses `statusCode` for numeric state and embeds files/links directly
   * in the magnet response.
   *
   * @param rawMagnets - Array of raw magnet objects from the AllDebrid API.
   * @returns Array of normalised torrent info objects.
   */
  private normaliseTorrents(rawMagnets: any[]): TorrentInfo[] {
    return rawMagnets.map((m) => {
      const statusCode = typeof m.statusCode === 'number' ? m.statusCode : -1;
      const statusString = STATUS_MAP[statusCode] || m.status || '';
      const progress = statusCode === FINISHED_STATUS_CODE
        ? 100
        : (typeof m.downloadSpeed === 'number' && typeof m.size === 'number' && m.size > 0
          ? Math.round(((m.downloaded || 0) / m.size) * 100)
          : 0);

      // AllDebrid's links array serves as both files and download links
      const rawLinks: any[] = Array.isArray(m.links) ? m.links : [];
      const files: TorrentFile[] = rawLinks.map((link: any, idx: number) => ({
        id: String(idx),
        name: link.filename || link.n || '',
        path: link.filename || link.n || '',
        size: typeof link.size === 'number' ? link.size : (typeof link.s === 'number' ? link.s : 0),
        selected: true, // AllDebrid selects all files after selectFiles call
      }));

      return {
        id: String(m.id || ''),
        name: m.filename || m.name || '',
        filename: m.filename || m.name,
        status: statusString,
        progress,
        bytes: typeof m.size === 'number' ? m.size : 0,
        files,
        addedAt: m.uploadDate ? new Date(m.uploadDate * 1000) : undefined,
        raw: m,
      };
    });
  }

  /**
   * Centralised error handling for API requests.
   * Logs the error and records rate limits where applicable.
   *
   * @param err - The error object.
   * @param operation - A human-readable description of the failed operation.
   */
  private handleError(err: any, operation: string, overrideToken?: string): void {
    const errorMsg = err?.message || String(err);
    const responseHeaders = err?.response?.headers;
    const isNetworkError =
      err?.code === 'ECONNREFUSED' ||
      err?.code === 'ENOTFOUND' ||
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'ECONNRESET' ||
      errorMsg.includes('timeout') ||
      errorMsg.includes('network');

    if (rateLimiter.isRateLimitError(err) || err?.response?.status === 429) {
      // If we used a rotated download token, do NOT globally rate-limit the provider
      const primaryToken = config.alldebridApiKey;
      if (overrideToken && overrideToken !== primaryToken) {
        console.warn(
          `[${new Date().toISOString()}][ad] Rotated download token hit 429/rate-limit. Bypassing global rate limit.`
        );
      } else {
        let backoffMs: number | undefined;
        if (responseHeaders) {
          const retryAfter = responseHeaders['retry-after'] || responseHeaders['Retry-After'];
          if (retryAfter) {
            const seconds = parseInt(String(retryAfter), 10);
            if (Number.isFinite(seconds) && seconds > 0) backoffMs = seconds * 1000;
          }
        }
        rateLimiter.recordRateLimit(PROVIDER_NAME, errorMsg, backoffMs);
      }
    }

    console.error(`[${new Date().toISOString()}][ad] ${operation} failed`, {
      error: errorMsg,
      code: err?.code,
      status: err?.response?.status,
      statusText: err?.response?.statusText,
      isNetworkError,
      rateLimited: rateLimiter.isRateLimited(PROVIDER_NAME),
    });
  }
}

// ===========================================================================
// Self-Registration
// ===========================================================================

import { registry } from './registry';
registry.register(new AllDebridProvider());
tokenRotator.registerProvider(PROVIDER_NAME, config.alldebridApiKey, config.alldebridDownloadTokens);
