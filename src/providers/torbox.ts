/**
 * SchroDrive — TorBox Provider Implementation
 *
 * Implements the {@link DebridProvider} interface for the TorBox debrid
 * service. Wraps the existing TorBox API client logic (torrent listing,
 * magnet addition, existing torrent checking, web/usenet downloads) and
 * adds WebDAV bridge support methods (directory fetching, URL resolution).
 *
 * Uses the `node-torbox-api` SDK client for torrent operations and falls
 * back to direct Axios requests for web/usenet download endpoints.
 * All requests are rate-limited via the shared {@link rateLimiter} singleton.
 *
 * @module providers/torbox
 */

import { magnetFromHash } from '../core/magnet';
import { titleMatchesTorrent } from '../core/titleMatch';
import { TorboxClient } from 'node-torbox-api';
import axios from 'axios';
import { axiosIPv4 } from '../core/httpClient';
import { sanitiseName } from '../core/utils';
import { config, requireEnv } from '../core/config';
import { rateLimiter } from '../core/rateLimiter';
import { rateLimitStore } from '../core/rateLimitStore';
import { tokenRotator } from '../core/tokenRotator';
import type {
  DebridProvider,
  TorrentInfo,
  DownloadInfo,
  AddMagnetResult,
  RepairResult,
  VirtualDirectory,
  VirtualFile,
  TorrentStatusResult,
} from './index';

// ===========================================================================
// Constants & HTTP Configuration
// ===========================================================================

const PROVIDER_NAME = 'torbox';



// Cache keys for the shared rateLimiter cache
const TORRENT_LIST_CACHE_KEY = 'torbox_torrents';
const WEB_DOWNLOADS_CACHE_KEY = 'torbox_webdownloads';
const USENET_DOWNLOADS_CACHE_KEY = 'torbox_usenetdownloads';

// ===========================================================================
// Plan Limitation Tracking
// ===========================================================================

/** Flag indicating the API has been disabled due to plan limitations (e.g. free tier). */
let apiDisabled = false;
/** Human-readable reason the API was disabled. */
let apiDisabledReason = '';

/**
 * Checks whether TorBox API access has been disabled due to plan limitations.
 *
 * @returns `true` if the API is disabled (user needs to upgrade their plan).
 */
export function isTorboxApiDisabled(): boolean {
  return apiDisabled;
}

/**
 * Returns the human-readable reason the TorBox API was disabled.
 *
 * @returns The disabled reason string, or empty if not disabled.
 */
export function getTorboxApiDisabledReason(): string {
  return apiDisabledReason;
}

/**
 * Inspects an error to determine if it indicates a plan limitation (HTTP 403
 * with "plan" or "upgrade" in the message). If so, permanently disables
 * further API calls until the application is restarted.
 *
 * @param err - The error object to inspect.
 * @returns `true` if the error was a plan limitation error.
 */
function checkPlanError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  if (msg.includes('403') && (msg.includes('plan') || msg.includes('upgrade'))) {
    apiDisabled = true;
    apiDisabledReason = 'TorBox API requires a paid plan. Please upgrade at torbox.app';
    console.error(`[${new Date().toISOString()}][torbox] API DISABLED: ${apiDisabledReason}`);
    return true;
  }
  return false;
}

// ===========================================================================
// Client Initialisation
// ===========================================================================

/** Lazily-initialised TorBox SDK client singleton. */
let client: TorboxClient | null = null as any;

/**
 * Returns the TorBox SDK client, initialising it on first use.
 * Requires the `torboxApiKey` environment variable to be set.
 *
 * The API key is partially masked in log output for security.
 *
 * @returns The initialised TorboxClient instance.
 * @throws {Error} If `torboxApiKey` is not configured.
 */
function getClient(): TorboxClient {
  requireEnv('torboxApiKey');
  if (!client) {
    const maskedKey = config.torboxApiKey ? `${config.torboxApiKey.slice(0, 4)}…` : 'unset';
    console.log(`[${new Date().toISOString()}][torbox] init client`, { baseURL: config.torboxBaseUrl, apiKey: maskedKey });
    client = new TorboxClient({ apiKey: config.torboxApiKey, baseURL: config.torboxBaseUrl });
  }
  return client;
}

// ===========================================================================
// Helpers
// ===========================================================================

/**
 * Builds the authorisation headers required for direct TorBox API requests
 * (used for endpoints not covered by the SDK client).
 *
 * @returns A headers object containing the Bearer token.
 */
function torboxHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${config.torboxApiKey}` };
}

/**
 * Returns the TorBox API base URL, stripping any trailing slash.
 *
 * @returns The normalised base URL.
 */
function getBaseUrl(): string {
  return (config.torboxBaseUrl || 'https://api.torbox.app').replace(/\/$/, '');
}



// ===========================================================================
// TorBoxProvider
// ===========================================================================

/**
 * TorBox reports `progress` as a fraction (0-1), while the rest of SchröDrive
 * works in percent (0-100). Without this, a finished download reads as "1%".
 */
export function torboxProgressPercent(item: any): number {
  if (item?.download_finished === true) return 100;
  const progress = typeof item?.progress === 'number' ? item.progress : 0;
  return progress <= 1 ? progress * 100 : Math.min(progress, 100);
}

/**
 * A TorBox torrent that will never finish: not downloaded, no seeders, and added more than
 * `hours` ago. TorBox reports these as "checking", "incomplete" or "metaDL" rather than
 * "stalled", so the status rule alone never catches them and they pile up (and hold active
 * slots). `hours` 0 turns the rule off. `emptyHours` is a shorter limit for one that hasn't got
 * a single byte yet; 0 means the same limit.
 */
export function torboxStuck(item: any, hours: number, now = Date.now(), emptyHours = 0): boolean {
  if (emptyHours > 0 && !(item?.progress > 0)) hours = hours > 0 ? Math.min(hours, emptyHours) : emptyHours;
  if (!(hours > 0) || !item || item.download_finished === true) return false;
  if (typeof item.seeds === 'number' && item.seeds > 0) return false;
  const added = Date.parse(item.created_at);
  return Number.isFinite(added) && now - added > hours * 3_600_000;
}

/**
 * Debrid provider implementation for TorBox.
 *
 * Wraps all TorBox-specific API interactions behind the standard
 * {@link DebridProvider} interface, including torrent and download
 * management, WebDAV bridge support, plan limitation tracking,
 * and mount configuration.
 */
/** What TorBox itself says went wrong, rather than "Request failed with status code 400". */
function torboxDetail(err: any): string {
  const d = err?.response?.data;
  return String(d?.detail || d?.error || err?.message || err);
}

/** TorBox refuses a torrent that is in its queue already. It has it, so that isn't a failure. */
export const alreadyQueued = (err: any): boolean => /already\s+(been\s+|in\s+(the\s+|your\s+)?)?queue/i.test(`${err?.message || ''} ${torboxDetail(err)}`);

/** Every slot is taken: TorBox's words for it, or its error code. */
const NO_SLOT = /active.{0,20}limit|limit reached|too many active|slot|concurrent/i;

export const noSlot = (err: any): boolean => NO_SLOT.test(`${err?.response?.data?.error || ''} ${torboxDetail(err)}`);

/** Torrents that run at once on each plan (free, Essential, Pro, Standard), as TorBox numbers them. */
const PLAN_SLOTS: Record<number, number> = { 0: 1, 1: 3, 2: 10, 3: 5 };

/**
 * The running torrent that gives up its slot for one that should go first: nobody seeds it, and
 * it got nothing in ten minutes. The one that tried longest. Undefined when all of them move.
 */
export function idleSlot(list: any[], now = Date.now()): any | undefined {
  return list
    .filter((t) => t?.active && t.hash && t.download_finished !== true && !(t.seeds > 0) && !(t.progress > 0) && !(t.download_speed > 0)
      && now - Date.parse(t.created_at) > 600_000)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
}

/** Fetches every torrent on the account, 1000 per page (the API's page size). */
async function getAllTorrentsRaw(c: ReturnType<typeof getClient>): Promise<any[]> {
  const all: any[] = [];
  for (let offset = 0; offset < 100000; offset += 1000) {
    const res = await c.torrents.getTorrentList({ limit: 1000, offset });
    const page = Array.isArray(res?.data) ? res.data : [res?.data].filter(Boolean);
    all.push(...page);
    if (page.length < 1000) break;
  }
  return all;
}

export class TorBoxProvider implements DebridProvider {
  readonly id = 'torbox' as const;
  readonly displayName = 'TorBox';

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  /**
   * Checks whether TorBox is configured with a valid API key.
   *
   * @returns `true` if the TorBox API key is set in the configuration.
   */
  isConfigured(): boolean {
    return !!config.torboxApiKey;
  }

  /**
   * Checks whether TorBox API requests are currently rate-limited.
   *
   * @returns `true` if the provider is in a backoff period.
   */
  isRateLimited(): boolean {
    return rateLimiter.isRateLimited(PROVIDER_NAME);
  }

  /**
   * Returns the remaining wait time (in seconds) before TorBox requests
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
   * Fetches the list of torrents from TorBox. Returns cached data when
   * rate-limited or on error.
   *
   * @returns An array of normalised torrent info objects.
   */
  async listTorrents(): Promise<TorrentInfo[]> {
    if (apiDisabled) return [];
    if (!this.isConfigured()) return [];

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached) {
        console.warn(`[${new Date().toISOString()}][torbox] rate limited, returning cached list (${cached.length} items, wait ${waitTime}s)`);
        return this.normaliseTorrents(cached);
      }
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, no cache available (wait ${waitTime}s)`);
      return [];
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const c = getClient();
    try {
      // Every torrent, not just the newest page: this list is also the cache
      // the TorBox mount falls back to when the API errors
      const list = await getAllTorrentsRaw(c);
      rateLimiter.recordSuccess(PROVIDER_NAME);
      rateLimiter.setCache(TORRENT_LIST_CACHE_KEY, list);
      return this.normaliseTorrents(list);
    } catch (err: any) {
      this.handleError(err, 'list torrents');

      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached) {
        console.log(`[${new Date().toISOString()}][torbox] returning cached list on error (${cached.length} items)`);
        return this.normaliseTorrents(cached);
      }
      return [];
    }
  }

  /** Everything the queue manager decides on. Throws when any of it can't be read. */
  async queueState(): Promise<{ all: any[]; queue: any[]; slots: number }> {
    const get = async (path: string) => {
      await rateLimiter.throttle(PROVIDER_NAME);
      const res = await axiosIPv4.get(`${getBaseUrl()}/v1/api/${path}`, { headers: torboxHeaders(), timeout: 30000 });
      if (res.data?.success === false) throw new Error(torboxDetail({ response: res }));
      return res.data?.data;
    };
    const user = await get('user/me');
    const queue = await get('queued/getqueued?type=torrent&bypass_cache=true');
    const all: any[] = [];
    for (let offset = 0; offset < 100000; offset += 1000) {
      const page = await get(`torrents/mylist?bypass_cache=true&limit=1000&offset=${offset}`);
      if (!Array.isArray(page)) throw new Error('TorBox sent no list of torrents');
      all.push(...page);
      if (page.length < 1000) break;
    }
    return { all, queue: Array.isArray(queue) ? queue : [], slots: (PLAN_SLOTS[user?.plan] ?? 1) + (Number(user?.additional_concurrent_slots) || 0) };
  }

  private async controlQueued(id: number | string, operation: 'start' | 'delete'): Promise<void> {
    await rateLimiter.throttle(PROVIDER_NAME);
    const res = await axiosIPv4.post(`${getBaseUrl()}/v1/api/queued/controlqueued`, { queued_id: Number(id), operation }, { headers: torboxHeaders(), timeout: 30000 });
    if (res.data?.success === false) throw new Error(torboxDetail({ response: res }));
  }

  startWaiting(id: number): Promise<void> { return this.controlQueued(id, 'start'); }
  dropWaiting(id: number): Promise<void> { return this.controlQueued(id, 'delete'); }

  /** Takes a torrent out of its slot and puts it at the end of the queue. */
  async requeue(t: { id: number; hash: string; name: string }): Promise<void> {
    await this.deleteTorrent(String(t.id));
    await rateLimiter.throttle(PROVIDER_NAME);
    const form = new FormData();
    form.append('magnet', magnetFromHash(t.hash, t.name));
    form.append('as_queued', 'true');
    await axiosIPv4.post(`${getBaseUrl()}/v1/api/torrents/createtorrent`, form, { headers: { Authorization: `Bearer ${config.torboxApiKey}` }, timeout: 30000 });
  }

  /** TorBox runs a few torrents at a time and keeps the rest in a queue of its own. */
  async listQueued(): Promise<TorrentInfo[]> {
    if (apiDisabled || !this.isConfigured() || this.isRateLimited()) return [];
    await rateLimiter.throttle(PROVIDER_NAME);
    try {
      const res = await axiosIPv4.get(`${getBaseUrl()}/v1/api/queued/getqueued?type=torrent&bypass_cache=true`, { headers: torboxHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      const list: any[] = Array.isArray(res.data?.data) ? res.data.data : [];
      return list.map((t) => ({
        id: String(t.id), name: String(t.name || t.hash || ''), status: 'queued', progress: 0, bytes: 0, files: [],
        addedAt: t.created_at ? new Date(t.created_at) : undefined, raw: t,
      }) as TorrentInfo);
    } catch (err: any) {
      this.handleError(err, 'list queued torrents');
      return [];
    }
  }

  /**
   * Starts a queued torrent now. With every slot taken, a torrent nobody seeds gives up its slot
   * and goes to the back of the queue, so nothing is lost.
   */
  async startQueued(queuedId: string): Promise<void> {
    if (this.isRateLimited()) throw new Error(`TorBox asked us to slow down; try again in ${this.getWaitTime()} seconds`);
    const start = () => this.controlQueued(queuedId, 'start');
    try {
      await start();
      console.log(`[${new Date().toISOString()}][torbox] started queued torrent ${queuedId}`);
      return;
    } catch (err: any) {
      if (!noSlot(err)) throw new Error(`TorBox couldn't start it: ${torboxDetail(err)}`);
    }
    const idle = idleSlot(await getAllTorrentsRaw(getClient()));
    if (!idle) throw new Error('Every TorBox slot is busy with a download that is moving. Try again when one finishes');
    await this.deleteTorrent(String(idle.id));
    try {
      await start();
      console.log(`[${new Date().toISOString()}][torbox] started queued torrent ${queuedId} in place of ${idle.name}, which nobody seeds`);
    } catch (err: any) {
      throw new Error(`TorBox couldn't start it: ${torboxDetail(err)}`);
    } finally {
      await this.addMagnet(magnetFromHash(idle.hash, idle.name), idle.name).catch((err: any) =>
        console.warn(`[${new Date().toISOString()}][torbox] could not queue ${idle.name} again: ${torboxDetail(err)}`));
    }
  }

  /**
   * Looks up one torrent directly by its persisted TorBox ID.
   * Only an explicit 404 is treated as authoritative absence.
   */
  async getTorrentStatus(torrentId: string): Promise<TorrentStatusResult> {
    if (apiDisabled) return { status: 'unknown', reason: apiDisabledReason || 'provider API disabled' };
    if (!this.isConfigured()) return { status: 'unknown', reason: 'provider not configured' };
    if (this.isRateLimited()) return { status: 'unknown', reason: 'provider rate limited' };

    await rateLimiter.throttle(PROVIDER_NAME);
    try {
      const base = getBaseUrl();
      const res = await axiosIPv4.get(`${base}/v1/api/torrents/torrentstatus?id=${encodeURIComponent(torrentId)}`, {
        headers: torboxHeaders(),
        timeout: 20000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      const raw = res.data?.data;
      if (!raw || typeof raw !== 'object') {
        return { status: 'unknown', reason: 'provider returned an invalid torrent payload' };
      }
      const torrent = this.normaliseTorrents([raw])[0];
      return torrent?.id === String(torrentId)
        ? { status: 'present', torrent }
        : { status: 'unknown', reason: 'provider returned a mismatched torrent ID' };
    } catch (err: any) {
      if (err?.response?.status === 404) return { status: 'missing' };
      checkPlanError(err);
      this.handleError(err, `get torrent status ${torrentId}`);
      return { status: 'unknown', reason: err?.message || 'provider lookup failed' };
    }
  }

  /**
   * Adds a magnet link to TorBox for downloading.
   *
   * Throws if the API is disabled (plan limitation), rate-limited,
   * or if the SDK request fails.
   *
   * @param magnet - The magnet URI to add.
   * @param name - Optional human-readable name for the torrent.
   * @returns An object containing the torrent ID.
   * @throws {Error} If the API is disabled, rate-limited, or the request fails.
   */
  async addMagnet(magnet: string, name?: string): Promise<AddMagnetResult> {
    if (apiDisabled) {
      throw new Error(apiDisabledReason);
    }

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      throw new Error(`TorBox rate limited, retry in ${waitTime}s`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const c = getClient();
    const teaser = magnet.slice(0, 80) + '...';
    console.log(`[${new Date().toISOString()}][torbox] createTorrent`, { name, teaser });
    const started = Date.now();

    try {
      const res = await c.torrents.createTorrent({ magnet, name });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      console.log(`[${new Date().toISOString()}][torbox] createTorrent done`, { ms: Date.now() - started });

      // Extract the torrent ID from the response (SDK type doesn't expose all fields)
      const data = res?.data as any;
      const id = String(data?.torrent_id || data?.id || '');
      return { id };
    } catch (err: any) {
      if (alreadyQueued(err)) {
        rateLimiter.recordSuccess(PROVIDER_NAME);
        console.log(`[${new Date().toISOString()}][torbox] already waiting in the queue`, { name });
        return { id: '' }; // as for any torrent that goes to the queue
      }
      checkPlanError(err);
      this.handleError(err, 'add magnet');
      throw err;
    }
  }

  /** Adds a magnet only when TorBox already has its files, so it never takes a slot or a place in the queue. */
  async addMagnetIfCached(magnet: string, name?: string): Promise<AddMagnetResult> {
    if (apiDisabled) throw new Error(apiDisabledReason);
    if (this.isRateLimited()) throw new Error(`TorBox rate limited, retry in ${this.getWaitTime()}s`);
    await rateLimiter.throttle(PROVIDER_NAME);
    const form = new FormData();
    form.append('magnet', magnet);
    form.append('add_only_if_cached', 'true');
    if (name) form.append('name', name);
    try {
      const res = await axiosIPv4.post(`${getBaseUrl()}/v1/api/torrents/createtorrent`, form, { headers: { Authorization: `Bearer ${config.torboxApiKey}` }, timeout: 30000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      const id = String(res.data?.data?.torrent_id || '');
      if (!id) throw new Error(torboxDetail({ response: res }));
      return { id };
    } catch (err: any) {
      // Not an outage: TorBox answered, and the answer is no
      if (/not.?cached/i.test(`${err?.response?.data?.error} ${torboxDetail(err)}`)) throw new Error('TorBox does not have it cached');
      this.handleError(err, 'add cached magnet');
      throw err;
    }
  }

  /**
   * Uploads a .torrent file buffer to TorBox.
   *
   * Uses `POST /v1/api/torrents/createtorrent` with multipart form data.
   * The file is sent as a `file` field in the form.
   *
   * @param fileBuffer - The raw .torrent file contents.
   * @param name - Optional human-readable name for the torrent.
   * @returns An object containing the torrent ID.
   * @throws {Error} If the API is disabled, rate-limited, or the request fails.
   */
  async addTorrentFile(fileBuffer: Buffer, name?: string): Promise<AddMagnetResult> {
    if (apiDisabled) {
      throw new Error(apiDisabledReason);
    }

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      throw new Error(`TorBox rate limited, retry in ${waitTime}s`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();
    const url = `${base}/v1/api/torrents/createtorrent`;
    console.log(`[${new Date().toISOString()}][torbox] Uploading .torrent file${name ? `: ${name}` : ''}`);
    const started = Date.now();

    try {
      const formData = new FormData();
      formData.append('file', new Blob([new Uint8Array(fileBuffer)], { type: 'application/x-bittorrent' }), name || 'upload.torrent');
      if (name) formData.append('name', name);

      const res = await axiosIPv4.post(url, formData, {
        headers: {
          Authorization: `Bearer ${config.torboxApiKey}`,
        },
        timeout: 30000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      console.log(`[${new Date().toISOString()}][torbox] createTorrent (file) done`, { ms: Date.now() - started });

      const data = res?.data?.data as any;
      const torrentId = String(data?.torrent_id || data?.hash || data?.id || '');
      if (!torrentId) throw new Error('TorBox createTorrent returned no ID');

      return { id: torrentId };
    } catch (err: any) {
      if (alreadyQueued(err)) {
        rateLimiter.recordSuccess(PROVIDER_NAME);
        console.log(`[${new Date().toISOString()}][torbox] already waiting in the queue`, { name });
        return { id: '' }; // as for any torrent that goes to the queue
      }
      checkPlanError(err);
      this.handleError(err, 'add torrent file');
      throw err;
    }
  }

  /**
   * Checks whether a torrent with a matching title already exists in TorBox.
   *
   * Fetches the current torrent list and performs a case-insensitive
   * bi-directional substring match (search ⊂ torrent name or
   * torrent name ⊂ search) to catch partial matches.
   *
   * @param title - The title to search for among existing torrents.
   * @returns `true` if a matching torrent already exists.
   */
  async checkExisting(title: string): Promise<boolean> {
    if (apiDisabled) return false;
    if (!this.isConfigured()) return false;

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, skipping check (wait ${waitTime}s)`);
      throw new Error(`${PROVIDER_NAME} rate limited`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const c = getClient();
    console.log(`[${new Date().toISOString()}][torbox] checking existing torrents`, { searchTitle: title });
    const started = Date.now();

    try {
      const existingTorrents = await getAllTorrentsRaw(c);
      rateLimiter.recordSuccess(PROVIDER_NAME);
      console.log(`[${new Date().toISOString()}][torbox] existing torrents check`, {
        searchTitle: title,
        count: existingTorrents.length,
        ms: Date.now() - started,
      });

      const hasExisting = existingTorrents.some((torrent: any) => titleMatchesTorrent(title, torrent.name));

      if (hasExisting) {
        console.log(`[${new Date().toISOString()}][torbox] found existing torrent`, {
          searchTitle: title,
          existingNames: existingTorrents.slice(0, 3).map((t: any) => t.name),
        });
      }

      return hasExisting;
    } catch (err: any) {
      if (checkPlanError(err)) return false;
      this.handleError(err, 'check existing');
      throw err;
    }
  }

  /**
   * Determines whether a TorBox torrent is considered "dead"
   * (failed, stalled, or inactive).
   *
   * A torrent is NOT dead if its progress has reached 100%. Otherwise, it is
   * considered dead if its status contains "failed", "stalled", or "inactive".
   *
   * @param torrent - The normalised torrent info object.
   * @returns `true` if the torrent is dead/failed.
   */
  isTorrentDead(torrent: TorrentInfo): boolean {
    const status = String(torrent?.status || '').toLowerCase();
    // Completed torrents are never dead, regardless of status string
    if (typeof torrent?.progress === 'number' && torrent.progress >= 100) return false;
    if (status.includes('failed')) return true;
    if (status.includes('stalled')) return true;
    if (status.includes('inactive')) return true;
    if (torboxStuck(torrent?.raw, config.torboxStuckHours, Date.now(), config.torboxStuckEmptyHours)) return true;
    return false;
  }

  /**
   * Deletes a torrent from TorBox by its ID.
   *
   * Uses the `POST /v1/api/torrents/controltorrent` endpoint with
   * `operation: 'delete'`. Rate-limit aware.
   *
   * @param torrentId - The TorBox torrent ID to delete.
   * @throws {Error} If the deletion fails.
   */
  async deleteTorrent(torrentId: string): Promise<void> {
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      throw new Error(`TorBox rate limited, cannot delete torrent ${torrentId}`);
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();
    const url = `${base}/v1/api/torrents/controltorrent`;

    try {
      await axiosIPv4.post(
        url,
        { torrent_id: Number(torrentId), operation: 'delete' },
        { headers: torboxHeaders(), timeout: 20000 },
      );
      rateLimiter.recordSuccess(PROVIDER_NAME);
      console.log(`[${new Date().toISOString()}][torbox] deleted torrent ${torrentId}`);
    } catch (err: any) {
      this.handleError(err, `delete torrent ${torrentId}`);
      throw err;
    }
  }

  /**
   * Returns the info hash for a torrent, used for repair (re-adding).
   *
   * Fetches the torrent info from TorBox and returns the hash field.
   * TorBox returns hash in the torrent data from the list endpoint,
   * so we check cached data first before making an API call.
   *
   * @param torrentId - The TorBox torrent ID.
   * @returns The info hash string, or null if not available.
   */
  async getInfoHash(torrentId: string): Promise<string | null> {
    // Check cached torrent list first (avoid unnecessary API call)
    const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
    if (cached) {
      const torrent = cached.find((t: any) => String(t.id) === String(torrentId));
      if (torrent?.hash) return torrent.hash;
    }

    // Fall back to API call
    if (rateLimiter.isRateLimited(PROVIDER_NAME)) return null;
    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();
    const url = `${base}/v1/api/torrents/torrentstatus?id=${encodeURIComponent(torrentId)}`;

    try {
      const res = await axiosIPv4.get(url, { headers: torboxHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      const hash = res.data?.data?.hash;
      return typeof hash === 'string' && hash.length >= 32 ? hash : null;
    } catch (err: any) {
      this.handleError(err, `get info hash ${torrentId}`);
      return null;
    }
  }

  /**
   * Attempts to repair a dead torrent by re-adding the same magnet.
   *
   * Flow:
   * 1. Fetch the info hash from the dead torrent
   * 2. Delete the broken torrent
   * 3. Re-add the same magnet to TorBox
   * 4. If successful → repaired; if failed → needs replacement
   *
   * @param torrentId - The TorBox torrent ID to repair.
   * @returns `true` if repair succeeded, `false` if the torrent should be replaced.
   */
  async repairTorrent(torrentId: string, name?: string): Promise<RepairResult> {
    console.log(`[${new Date().toISOString()}][torbox] attempting repair for torrent ${torrentId}`);

    // Step 1: Get the info hash before deletion
    const infoHash = await this.getInfoHash(torrentId);
    if (!infoHash) {
      console.warn(`[${new Date().toISOString()}][torbox] repair failed — could not get info hash for ${torrentId}`);
      return { repaired: false };
    }

    // Step 2: Delete the broken torrent
    try {
      await this.deleteTorrent(torrentId);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][torbox] repair delete failed for ${torrentId}`, { err: err?.message });
      return { repaired: false };
    }

    // Step 3: Re-add the same magnet
    const magnet = magnetFromHash(infoHash, name);
    try {
      const result = await this.addMagnet(magnet);
      if (result.id) {
        console.log(`[${new Date().toISOString()}][torbox] repair successful — re-added as ${result.id}`, { hash: infoHash });
        return { repaired: true };
      }
    } catch (err: any) {
      const status = err?.response?.status || err?.status;
      if (status === 451) {
        console.warn(`[${new Date().toISOString()}][torbox] ⚖️ repair blocked — 451 Unavailable For Legal Reasons`, { hash: infoHash });
        return { repaired: false, reason: 'legally-blocked' };
      }
      console.warn(`[${new Date().toISOString()}][torbox] repair re-add failed`, { hash: infoHash, err: err?.message });
    }

    return { repaired: false };
  }

  // -------------------------------------------------------------------------
  // Download Operations
  // -------------------------------------------------------------------------

  /**
   * Fetches the list of web downloads from TorBox.
   *
   * Uses the direct REST API (not the SDK) as this endpoint isn't
   * covered by the `node-torbox-api` package.
   * Returns cached data when rate-limited or on error.
   *
   * @returns An array of normalised download info objects.
   */
  async listWebDownloads(): Promise<DownloadInfo[]> {
    if (!config.torboxApiKey) return [];
    if (apiDisabled) return [];

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      const cached = rateLimiter.getCache<any[]>(WEB_DOWNLOADS_CACHE_KEY);
      if (cached) {
        console.warn(`[${new Date().toISOString()}][torbox] rate limited, returning cached web downloads (${cached.length} items, wait ${waitTime}s)`);
        return this.normaliseDownloads(cached, 'web');
      }
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, no web downloads cache (wait ${waitTime}s)`);
      return [];
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();
    const url = `${base}/v1/api/webdl/mylist`;

    try {
      const res = await axios.get(url, { headers: torboxHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      // TorBox wraps the list in a nested `data.data` structure
      const list = Array.isArray(res?.data?.data) ? res.data.data : [];
      rateLimiter.setCache(WEB_DOWNLOADS_CACHE_KEY, list);
      return this.normaliseDownloads(list, 'web');
    } catch (err: any) {
      if (checkPlanError(err)) return [];
      this.handleError(err, 'list web downloads');

      const cached = rateLimiter.getCache<any[]>(WEB_DOWNLOADS_CACHE_KEY);
      if (cached) return this.normaliseDownloads(cached, 'web');
      return [];
    }
  }

  /**
   * Fetches the list of Usenet downloads from TorBox.
   *
   * Uses the direct REST API (not the SDK) as this endpoint isn't
   * covered by the `node-torbox-api` package.
   * Returns cached data when rate-limited or on error.
   *
   * @returns An array of normalised download info objects.
   */
  async listUsenetDownloads(): Promise<DownloadInfo[]> {
    if (!config.torboxApiKey) return [];
    if (apiDisabled) return [];

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      const cached = rateLimiter.getCache<any[]>(USENET_DOWNLOADS_CACHE_KEY);
      if (cached) {
        console.warn(`[${new Date().toISOString()}][torbox] rate limited, returning cached usenet downloads (${cached.length} items, wait ${waitTime}s)`);
        return this.normaliseDownloads(cached, 'usenet');
      }
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, no usenet downloads cache (wait ${waitTime}s)`);
      return [];
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();
    const url = `${base}/v1/api/usenet/mylist`;

    try {
      const res = await axios.get(url, { headers: torboxHeaders(), timeout: 20000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);
      // TorBox wraps the list in a nested `data.data` structure
      const list = Array.isArray(res?.data?.data) ? res.data.data : [];
      rateLimiter.setCache(USENET_DOWNLOADS_CACHE_KEY, list);
      return this.normaliseDownloads(list, 'usenet');
    } catch (err: any) {
      if (checkPlanError(err)) return [];
      this.handleError(err, 'list usenet downloads');

      const cached = rateLimiter.getCache<any[]>(USENET_DOWNLOADS_CACHE_KEY);
      if (cached) return this.normaliseDownloads(cached, 'usenet');
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // WebDAV Bridge Support
  // -------------------------------------------------------------------------

  /**
   * Fetches the complete torrent list from TorBox and converts it into
   * virtual directories. Only includes torrents where `download_finished === true`.
   *
   * TorBox embeds file details directly in the torrent listing, so no
   * additional API call is needed for file info (unlike RealDebrid).
   *
   * @returns Array of virtual directories representing completed TorBox torrents.
   */
  private rawTorrentsToDirs(torrents: any[]): VirtualDirectory[] {
    const completed = torrents.filter((t: any) => t.download_finished === true);
    return completed.map((t: any) => {
      const files: any[] = Array.isArray(t.files) ? t.files : [];
      return {
        id: String(t.id),
        name: sanitiseName(t.name || String(t.id)),
        originalName: t.name || String(t.id),
        modified: Date.parse(t.created_at) || undefined,
        files: files.map((f: any) => ({
          id: String(f.id),
          name: sanitiseName(f.short_name || f.name || `file_${f.id}`),
          size: typeof f.size === 'number' ? f.size : 0,
        })),
      };
    });
  }

  async fetchDirectories(): Promise<VirtualDirectory[]> {
    if (!this.isConfigured()) return [];
    if (apiDisabled) return [];

    if (rateLimiter.isRateLimited(PROVIDER_NAME)) {
      const waitTime = rateLimiter.getWaitTimeSeconds(PROVIDER_NAME);
      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached && cached.length > 0) {
        console.warn(`[${new Date().toISOString()}][torbox] rate limited, returning cached directories (${cached.length} items, wait ${waitTime}s)`);
        return this.rawTorrentsToDirs(cached);
      }
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, skipping directory fetch`);
      return [];
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();

    try {
      const url = `${base}/v1/api/torrents/mylist`;
      const res = await axiosIPv4.get(url, {
        headers: { Authorization: `Bearer ${config.torboxApiKey}` },
        timeout: 30000,
      });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      // TorBox wraps data in { data: [...] }
      const rawList = Array.isArray(res?.data?.data) ? res.data.data : [];
      rateLimiter.setCache(TORRENT_LIST_CACHE_KEY, rawList);

      const completed = rawList.filter((t: any) => t.download_finished === true);
      console.log(`[${new Date().toISOString()}][torbox] fetched ${completed.length} completed torrents out of ${rawList.length} total`);

      return this.rawTorrentsToDirs(rawList);
    } catch (err: any) {
      this.handleError(err, 'fetch directories');
      const cached = rateLimiter.getCache<any[]>(TORRENT_LIST_CACHE_KEY);
      if (cached && cached.length > 0) {
        console.log(`[${new Date().toISOString()}][torbox] returning cached directories on error (${cached.length} items)`);
        return this.rawTorrentsToDirs(cached);
      }
      return [];
    }
  }


  /**
   * Resolves a download URL for a TorBox file using the `requestdl` endpoint.
   *
   * @param torrentId - The TorBox torrent ID.
   * @param fileId - The file ID within the torrent.
   * @param _linkIndex - Unused for TorBox (RD-specific parameter).
   * @returns The direct download URL, or `null` on failure.
   */
  async resolveDownloadUrl(torrentId: string, fileId: string, _linkIndex?: number): Promise<string | null> {
    const downloadToken = tokenRotator.getDownloadToken(PROVIDER_NAME) || config.torboxApiKey;
    const isRotated = downloadToken !== config.torboxApiKey;

    if (rateLimiter.isRateLimited(PROVIDER_NAME) && !isRotated) {
      console.warn(`[${new Date().toISOString()}][torbox] rate limited, cannot resolve download URL for torrent ${torrentId}`);
      return null;
    }

    await rateLimiter.throttle(PROVIDER_NAME);

    const base = getBaseUrl();

    try {
      const params = new URLSearchParams({
        token: downloadToken,
        torrent_id: torrentId,
        file_id: fileId,
        zip_link: 'false',
      });
      const url = `${base}/v1/api/torrents/requestdl?${params.toString()}`;
      const res = await axiosIPv4.get(url, { timeout: 30000 });
      rateLimiter.recordSuccess(PROVIDER_NAME);

      const downloadUrl = res?.data?.data;
      if (!downloadUrl || typeof downloadUrl !== 'string') {
        console.error(`[${new Date().toISOString()}][torbox] requestdl returned no URL for torrent ${torrentId}, file ${fileId}`);
        return null;
      }

      return downloadUrl;
    } catch (err: any) {
      this.handleError(err, `resolve download URL for torrent ${torrentId}, file ${fileId}`, downloadToken);
      const status = err?.response?.status;
      if ((status === 503 || status === 429) && downloadToken !== config.torboxApiKey) {
        const duration = status === 429 ? 60 * 60 * 1000 : undefined; // 1 hour for 429
        tokenRotator.markTokenLimited(PROVIDER_NAME, downloadToken, `${status} ${err?.response?.statusText || 'limit'}`, duration);
      }
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Mount Configuration
  // -------------------------------------------------------------------------

  /**
   * Checks whether native TorBox WebDAV credentials are configured.
   *
   * @returns `true` if all three WebDAV settings (URL, username, password) are set.
   */
  hasDirectWebDAV(): boolean {
    return !!(config.torboxWebdavUrl && config.torboxWebdavUsername && config.torboxWebdavPassword);
  }

  /**
   * Checks whether the TorBox API key is configured.
   *
   * @returns `true` if the API key is set.
   */
  hasApiKey(): boolean {
    return !!config.torboxApiKey;
  }

  /**
   * Returns the native TorBox WebDAV connection details.
   *
   * @returns WebDAV config object, or `null` if not fully configured.
   */
  getWebDAVConfig(): { url: string; username: string; password: string } | null {
    if (!this.hasDirectWebDAV()) return null;
    return {
      url: config.torboxWebdavUrl,
      username: config.torboxWebdavUsername,
      password: config.torboxWebdavPassword,
    };
  }

  /**
   * Returns the local port the WebDAV bridge listens on for TorBox.
   *
   * @returns The configured bridge port (default: 9116).
   */
  getBridgePort(): number {
    return config.webdavBridgePortTB;
  }

  // -------------------------------------------------------------------------
  // Private Helpers
  // -------------------------------------------------------------------------

  /**
   * Normalises raw TorBox torrent API responses into the standard {@link TorrentInfo} shape.
   *
   * @param rawTorrents - Array of raw torrent objects from the TorBox API.
   * @returns Array of normalised torrent info objects.
   */
  private normaliseTorrents(rawTorrents: any[]): TorrentInfo[] {
    return rawTorrents.map((t) => ({
      id: String(t.id || ''),
      name: t.name || '',
      filename: t.name,
      status: t.download_state || t.status || '',
      progress: torboxProgressPercent(t),
      bytes: typeof t.size === 'number' ? t.size : 0,
      files: Array.isArray(t.files)
        ? t.files.map((f: any) => ({
            id: String(f.id || ''),
            name: f.short_name || f.name || '',
            path: f.name || '',
            size: typeof f.size === 'number' ? f.size : 0,
            selected: true, // TorBox selects all files by default
          }))
        : [],
      addedAt: t.created_at ? new Date(t.created_at) : undefined,
      raw: t,
    }));
  }

  /**
   * Normalises raw TorBox download API responses into the standard {@link DownloadInfo} shape.
   *
   * @param rawDownloads - Array of raw download objects from the TorBox API.
   * @param type - The download type ('web' or 'usenet').
   * @returns Array of normalised download info objects.
   */
  private normaliseDownloads(rawDownloads: any[], type: 'web' | 'usenet'): DownloadInfo[] {
    return rawDownloads.map((d) => ({
      id: String(d.id || ''),
      name: d.name || '',
      url: d.download_url,
      size: typeof d.size === 'number' ? d.size : 0,
      status: d.download_state || d.status || '',
      progress: torboxProgressPercent(d),
      type,
      raw: d,
    }));
  }

  /**
   * Centralised error handling for API requests.
   * Logs the error, checks for plan limitations, and records rate limits
   * where applicable.
   *
   * @param err - The error object.
   * @param operation - A human-readable description of the failed operation.
   */
  private handleError(err: any, operation: string, overrideToken?: string): void {
    const errorMsg = err?.message || String(err);
    const responseData = err?.response?.data;
    const responseStatus = err?.response?.status;
    const responseHeaders = err?.response?.headers;
    const isNetworkError =
      err?.code === 'ECONNREFUSED' ||
      err?.code === 'ENOTFOUND' ||
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'ECONNRESET' ||
      errorMsg.includes('timeout') ||
      errorMsg.includes('network');

    checkPlanError(err);

    // Detect rate limiting — TorBox may return 429 or include rate limit info in body
    const isRateLimit = rateLimiter.isRateLimitError(err) || responseStatus === 429;

    if (isRateLimit) {
      // If we used a rotated download token, do NOT globally rate-limit the provider
      const primaryToken = config.torboxApiKey;
      if (overrideToken && overrideToken !== primaryToken) {
        console.warn(
          `[${new Date().toISOString()}][torbox] Rotated download token hit 429/rate-limit. Bypassing global rate limit.`
        );
      } else {
        // Try to extract specific rate limit details from TorBox's response
        // TorBox often returns messages like "Rate limit: 60 per hour" or similar
        let retryAfterS: number | undefined;
        const bodyStr = typeof responseData === 'string'
          ? responseData
          : typeof responseData?.detail === 'string'
            ? responseData.detail
            : typeof responseData?.error === 'string'
              ? responseData.error
              : JSON.stringify(responseData || '');

        // Parse "X per hour/minute/second" patterns from TorBox responses
        const perTimeMatch = bodyStr.match(/(\d+)\s*per\s*(hour|minute|second)/i);
        if (perTimeMatch) {
          const limit = parseInt(perTimeMatch[1], 10);
          const unit = perTimeMatch[2].toLowerCase();
          let windowSeconds = 3600; // default hour
          if (unit === 'minute') windowSeconds = 60;
          else if (unit === 'second') windowSeconds = 1;

          // Calculate optimal retry delay: window / limit with 20% safety margin
          retryAfterS = Math.ceil((windowSeconds / limit) * 1.2);
          console.warn(
            `[${new Date().toISOString()}][torbox] Detected rate limit: ${limit} per ${unit} ` +
            `→ calculated retry delay: ${retryAfterS}s`
          );

          // Per-second and per-minute limits describe the API as a whole, so
          // they set the general spacing. Per-hour limits belong to single
          // endpoints (adding torrents: 60/hour); applying those to every
          // request spaced listings and playback links a minute apart
          if (unit !== 'hour') {
            const newDelayMs = Math.ceil((windowSeconds / limit) * 1000 * 1.2);
            rateLimiter.setThrottleDelay(PROVIDER_NAME, newDelayMs);
            console.log(
              `[${new Date().toISOString()}][torbox] Updated throttle delay to ${rateLimiter.getThrottleDelay(PROVIDER_NAME)}ms ` +
              `(${limit} req/${unit})`
            );
          }
        }

        // Also check Retry-After header (standard HTTP)
        if (!retryAfterS && responseHeaders) {
          const retryHeader = responseHeaders['retry-after'] || responseHeaders['Retry-After'];
          if (retryHeader) {
            const parsed = rateLimitStore.parseRetryAfter(String(retryHeader));
            if (parsed) retryAfterS = parsed;
          }
        }

        rateLimiter.recordRateLimit(
          PROVIDER_NAME,
          errorMsg,
          retryAfterS ? retryAfterS * 1000 : undefined,
        );

        // Feed into the learning store for long-term adaptation
        rateLimitStore.recordRateLimit(PROVIDER_NAME, operation, retryAfterS);
      }
    }

    console.error(`[${new Date().toISOString()}][torbox] ${operation} failed`, {
      error: errorMsg,
      code: err?.code,
      status: responseStatus,
      statusText: err?.response?.statusText,
      isNetworkError,
      rateLimited: rateLimiter.isRateLimited(PROVIDER_NAME),
      responseDetail: typeof responseData === 'object' ? responseData?.detail || responseData?.error : undefined,
    });
  }
}

// ===========================================================================
// Self-Registration
// ===========================================================================

import { registry } from './registry';
registry.register(new TorBoxProvider());
tokenRotator.registerProvider(PROVIDER_NAME, config.torboxApiKey, config.torboxDownloadTokens);
