/**
 * SchroDrive — HTTP API Server
 *
 * Defines the Express HTTP server with all REST API routes and SSE streaming
 * endpoints powering the SchroDrive web GUI. Provides endpoints for:
 *
 * - Health checks and system status
 * - Configuration management (read, update, restart)
 * - Provider connectivity and torrent/download listing
 * - SSE streaming for real-time torrent and download data
 * - Indexer search (Jackett/Prowlarr) and magnet submission
 * - Log viewing and streaming
 * - Overseerr webhook integration
 * - Mounted filesystem browsing
 *
 * @module server
 */

import { corsOrigins, maskConfigSecrets, dropMaskedSecrets } from "./core/secrets";
import { getWarmStatus } from "./services/cacheWarmer";
import { getPrewarmStatus } from "./services/startWarmer";
import { getAnalysisStatus } from "./services/analysisBackfill";
import { getHealStatus } from "./services/plexHeal";
import { recentRepairs } from "./services/plexRepair";
import { runDoctor, formatDoctor } from "./services/doctor";
import { checkUpdateSafety } from "./services/updateGuard";
import express from "express";
import { delugeImportStatus, importDeluge, startDelugeImport } from "./services/delugeImport";
import { LocalTorrentsError, addLocal, listLocal, listTrackers, localStatus, localTorrentsOn, pauseLocal, removeLocal, resumeLocal, setLocalLimits, setLocalRule, setTracker, type TrackerRules, checkTunnel, restartWithTunnel, tunnelStatus } from "./services/localTorrents";
import { forgetTunnel, homeAddress, saveTunnel, TunnelError } from "./services/torrentTunnel";
import cors from "cors";
import fs from "fs";
import path from "path";
import { config, providersSet } from "./core/config";
import { fromDebrid, fromQueue, fromLocal, recent, type ProgressItem } from "./services/progressFeed";
import crypto from "crypto";
import { searchIndexer, searchIndexers, searchScrapers, searchProblems, pickBestResult, getMagnet, getProviderName, isIndexerConfigured, isAnyScraperConfigured } from "./indexers/index";
import { addIndexer, availableIndexers, importFromProwlarr, listIndexers, refreshDefinitions, removeIndexer, searchBuiltin, testIndexer, updateIndexer, IndexerError } from "./indexers/builtin";
import { resolveIndexerLink, withoutKey } from "./indexers/download";
import { apiLogin } from "./core/apiLogin";
import { MAX_LINKS, realSeeders, seederCheckOn } from "./services/seeders";
import { capsXml, errorXml, feedXml, queryText } from "./indexers/torznab";
import { registry, type DebridProvider, type TorrentInfo, type DownloadInfo } from "./providers";
import { startOverseerrPoller } from "./services/overseerr";
import { startAutoUpdater } from "./services/autoUpdate";
import { getConfigWithSources, saveConfigToFile, triggerRestart, isRunningInDocker, CONFIG_SCHEMA } from "./core/configApi";
import { logBuffer } from "./core/logger";
import { rateLimiter } from "./core/rateLimiter";
import { startupHealthy, getBridgeStatuses, refreshProviderMountCache, getExternalWebdavStatus, getMountReadiness, evaluateMountReadiness } from "./services/mount";
import { getPreWarmStatus } from "./services/cloudLinks/bridge";
import { getBlacklistEntries, getBlacklistCount, addToBlacklist, removeFromBlacklist, isBlacklisted } from "./core/blacklist";
import { tokenRotator } from "./core/tokenRotator";
import { decideOrganizerReview, filterOrganizerReviewsByParserStatus, listOrganizerReviewAudit, listOrganizerReviews, retryOrganizerReview, validateReviewOverride } from "./services/organizerReview";
import { browseMountedFilesystem, FilesystemBrowserError } from "./core/filesystemBrowser";
import { isHintCategory, rememberCategoryHint } from "./core/categoryHints";
import { extraViewsOn } from "./core/mediaClassifier";

// ===========================================================================
// Server Initialisation
// ===========================================================================

/**
 * Initialises and starts the Express HTTP server with all API routes,
 * SSE streaming endpoints, and optional background services (Overseerr poller,
 * auto-updater).
 *
 * The server listens on the port specified in `config.port`.
 */
export function startServer() {
  const app = express();
  // .torrent files are bigger than this limit allows; that route reads its own body
  app.use(apiLogin(config.apiKey, !!config.overseerrAuth));
  const json = express.json({ limit: "1mb" });
  app.use((req, res, next) => (req.method === "POST" && req.path === "/api/local-torrents" ? next() : json(req, res, next)));
  // The web GUI reaches the API through its own server, so browsers never
  // need cross-origin access. Allowing every origin let any web page read
  // this API (including /api/config) from a browser on the same network.
  // CORS_ORIGINS=https://a.example,https://b.example (or *) opens it up.
  app.use(cors({ origin: corsOrigins(process.env.CORS_ORIGINS) }));

  // ===========================================================================
  // Health Check
  // ===========================================================================

  /** GET /health — Simple liveness probe. */
  app.get("/health", (_req, res) => {
    const preWarm = getPreWarmStatus();
    if (!startupHealthy(process.uptime() * 1000)) {
      // Not healthy until the mounts are up, so Plex (depends_on: service_healthy)
      // doesn't start scanning empty folders after a reboot
      return res.status(503).json({ ok: false, starting: true, reason: "mounting drives" });
    }
    res.json({
      ok: true,
      cloudLinksPreWarm: preWarm,
    });
  });

  /**
   * GET /api/update-safe — 200 when restarting now interrupts nobody, 409
   * while someone is watching or Plex is scanning (see updateGuard.ts).
   */
  /** GET /api/doctor — checks the whole setup (?format=text for a readable report). */
  app.get("/api/doctor", async (req, res) => {
    const checks = await runDoctor();
    if (req.query.format === "text") return res.type("text/plain").send(formatDoctor(checks) + "\n");
    res.json({ ok: !checks.some((c) => c.status === "fail"), checks });
  });

  /** GET /api/playback — warm-up results and recently unreadable files. */
  app.get("/api/playback", async (_req, res) => {
    res.json({ ok: true, warm: getWarmStatus(), prewarm: getPrewarmStatus(), analysis: getAnalysisStatus(), heal: getHealStatus(), repairs: recentRepairs(), update: await checkUpdateSafety() });
  });

  app.get("/api/update-safe", async (_req, res) => {
    const result = await checkUpdateSafety();
    res.status(result.safe ? 200 : 409).json(result);
  });

  // ===========================================================================
  // Configuration API
  // ===========================================================================

  /**
   * GET /api/config — Returns the current configuration with metadata.
   * Includes the env file path, Docker detection flag, and schema definition
   * for the web GUI's settings editor.
   */
  app.get("/api/config", (_req, res) => {
    try {
      const { config: configData, envPath } = getConfigWithSources();
      res.json({
        ok: true,
        config: maskConfigSecrets(configData as any),
        envPath,
        isDocker: isRunningInDocker(),
        schema: CONFIG_SCHEMA,
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /**
   * POST /api/config — Persists configuration updates to the env file.
   * Expects `{ config: { key: value, ... } }` in the request body.
   */
  app.post("/api/config", (req, res) => {
    try {
      const updates = dropMaskedSecrets(req.body?.config || {});
      const result = saveConfigToFile(updates);
      if (result.success) {
        res.json({ ok: true, message: "Configuration saved", path: result.path });
      } else {
        res.status(500).json({ ok: false, error: result.error, path: result.path });
      }
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /** POST /api/restart — Triggers a graceful process restart. */
  app.post("/api/restart", (_req, res) => {
    try {
      const result = triggerRestart();
      res.json({ ok: result.success, message: result.message });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /**
   * GET /api/status — Returns system status including active services
   * and indexer configuration.
   */
  app.get("/api/status", (_req, res) => {
    res.json({
      ok: true,
      // What a media server can ask of this version, beyond what every version does
      features: ["add-fallback", ...(seederCheckOn() ? ["seeders"] : []), "api-key"],
      isDocker: isRunningInDocker(),
      services: {
        webhook: config.runWebhook,
        poller: config.runPoller,
        mount: config.runMount,
        deadScanner: config.runDeadScanner,
        deadScannerWatch: config.runDeadScannerWatch,
        organizerWatch: config.runOrganizerWatch,
        watchlistPoller: config.runWatchlistPoller,
      },
      indexer: {
        configured: isIndexerConfigured(),
        provider: isIndexerConfigured() ? getProviderName() : null,
      },
      mediaServers: {
        plex: { configured: !!config.plexUrl && !!config.plexToken, url: config.plexUrl || null },
        jellyfin: { configured: !!config.jellyfinUrl && !!config.jellyfinApiKey, url: config.jellyfinUrl || null },
        emby: { configured: !!config.embyUrl && !!config.embyApiKey, url: config.embyUrl || null },
      },
      infringementList: {
        version: '1.0',
        lastModified: new Date().toISOString(),
        count: getBlacklistCount(),
      },
      webdavBridges: getBridgeStatuses(),
      externalWebdavMounts: getExternalWebdavStatus(),
      tokenRotation: (() => {
        const status = tokenRotator.getAllStatus();
        const summary: Record<string, { activeTokens: number; limitedTokens: number; totalTokens: number }> = {};
        for (const [provider, s] of Object.entries(status)) {
          summary[provider] = {
            activeTokens: s.activeCount,
            limitedTokens: s.limitedCount,
            totalTokens: s.downloadTokens.length || 1,
          };
        }
        return summary;
      })(),
    });
  });

  // ===========================================================================
  // Infringement List (Blacklist) API
  // ===========================================================================

  /** GET /api/infringement-list — Returns all blacklisted torrent entries. */
  app.get('/api/infringement-list', (_req, res) => {
    const entries = getBlacklistEntries().map((e, i) => ({
      id: String(i),
      pattern: e.name,
      blockedBy: e.provider,
      reason: e.reason,
      matchType: 'contains',
      createdAt: e.blacklistedAt,
    }));
    res.json({ ok: true, entries });
  });

  // ===========================================================================
  // Organizer Review API
  // ===========================================================================

  /** GET /api/organizer/review — Lists pending identity decisions. */
  app.get('/api/organizer/review', (req, res) => {
    const includeResolved = String(req.query.includeResolved || '') === 'true';
    const status = req.query.status === 'pending' || req.query.status === 'accepted' || req.query.status === 'dismissed'
      ? req.query.status : undefined;
    const parserStatus = req.query.parserStatus === 'matched' || req.query.parserStatus === 'ambiguous' || req.query.parserStatus === 'unmatched'
      ? req.query.parserStatus : undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const all = filterOrganizerReviewsByParserStatus(listOrganizerReviews(includeResolved, status), parserStatus);
    res.json({ ok: true, entries: all.slice(offset, offset + limit), total: all.length, limit, offset });
  });

  /** GET /api/organizer/review/:id — Returns one review entry. */
  app.get('/api/organizer/review/:id', (req, res) => {
    const entry = listOrganizerReviews(true).find((item) => item.id === String(req.params.id));
    if (!entry) return res.status(404).json({ ok: false, error: 'Review entry not found' });
    res.json({ ok: true, entry });
  });

  /** POST /api/organizer/review/:id — Records a manual review decision or safe retry. */
  app.post('/api/organizer/review/:id', (req, res) => {
    if (req.body?.action === 'retry') {
      const entry = retryOrganizerReview(String(req.params.id));
      if (!entry) return res.status(404).json({ ok: false, error: 'Review entry not found' });
      return res.json({ ok: true, entry });
    }
    const decision = req.body?.decision;
    if (decision !== 'accepted' && decision !== 'dismissed') {
      return res.status(400).json({ ok: false, error: 'decision must be accepted or dismissed' });
    }
    let override;
    try { override = validateReviewOverride(req.body?.override); }
    catch (err: any) { return res.status(400).json({ ok: false, error: err?.message || 'Invalid override' }); }
    const entry = decideOrganizerReview(String(req.params.id), decision, override);
    if (!entry) return res.status(404).json({ ok: false, error: 'Review entry not found' });
    res.json({ ok: true, entry });
  });

  /** GET /api/organizer/review/:id/audit — Returns the decision history. */
  app.get('/api/organizer/review/:id/audit', (req, res) => {
    res.json({ ok: true, audit: listOrganizerReviewAudit(String(req.params.id)) });
  });

  /** GET /api/infringement-list/check — Checks if a name matches the blacklist. */
  app.get('/api/infringement-list/check', (req, res) => {
    const name = String(req.query.name || '');
    if (!name) {
      return res.status(400).json({ ok: false, error: 'Missing "name" query parameter' });
    }
    res.json({ ok: true, blocked: isBlacklisted(name), name });
  });

  /** POST /api/infringement-list — Adds a new entry to the blacklist. */
  app.post('/api/infringement-list', (req, res) => {
    const { pattern, blockedBy, reason, matchType } = req.body || {};
    if (!pattern) {
      return res.status(400).json({ ok: false, error: 'Missing "pattern" field' });
    }
    addToBlacklist(pattern, reason || 'Manual addition', blockedBy || 'manual');
    const entries = getBlacklistEntries();
    const added = entries[entries.length - 1];
    const id = String(entries.length - 1);
    res.status(201).json({
      ok: true,
      entry: {
        id,
        pattern: added.name,
        blockedBy: added.provider,
        reason: added.reason,
        matchType: matchType || 'contains',
        createdAt: added.blacklistedAt,
      },
    });
  });

  /** DELETE /api/infringement-list/:id — Removes a blacklist entry by index ID. */
  app.delete('/api/infringement-list/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    const entries = getBlacklistEntries();
    if (isNaN(id) || id < 0 || id >= entries.length) {
      return res.status(404).json({ ok: false, error: 'Entry not found' });
    }
    const entry = entries[id];
    const removed = removeFromBlacklist(entry.name);
    if (removed) {
      res.json({ ok: true, message: `Removed "${entry.name}" from blacklist` });
    } else {
      res.status(404).json({ ok: false, error: 'Entry not found' });
    }
  });

  // ===========================================================================
  // Rate Limit Status
  // ===========================================================================

  /** GET /api/rate-limits — Returns current rate limit state and learnt thresholds per provider. */
  app.get('/api/rate-limits', (_req, res) => {
    const current = rateLimiter.getStatus();
    // Build learnt thresholds from the rate limiter's configuration
    const learned: Record<string, { minDelayMs: number }> = {};
    for (const provider of Object.keys(current)) {
      learned[provider] = { minDelayMs: 0 }; // Actual learnt values would come from DB
    }
    res.json({ ok: true, learned, current });
  });

  /**
   * GET /api/tokens — Returns the status of all download token pools per provider.
   * Shows active/limited counts, masked token identifiers, and remaining cooldown.
   */
  app.get('/api/tokens', (_req, res) => {
    const status = tokenRotator.getAllStatus();
    // Mask token values in the response for security
    const masked: Record<string, any> = {};
    for (const [provider, summary] of Object.entries(status)) {
      masked[provider] = {
        ...summary,
        downloadTokens: summary.downloadTokens.map((t) => ({
          ...t,
          token: t.token.length > 4 ? `***${t.token.slice(-4)}` : '****',
          limitedUntil: t.isLimited ? t.limitedUntil : 0,
          remainingSeconds: t.isLimited ? Math.max(0, Math.ceil((t.limitedUntil - Date.now()) / 1000)) : 0,
        })),
      };
    }
    res.json({ ok: true, tokens: masked });
  });

  /**
   * POST /api/tokens/reset — Manually resets all download token limits.
   * Useful for forcing a reset without waiting for the daily cron.
   */
  app.post('/api/tokens/reset', (_req, res) => {
    tokenRotator.resetAllTokens();
    res.json({ ok: true, message: 'All token limits cleared' });
  });

  // ===========================================================================
  // WebDAV Bridge Management
  // ===========================================================================

  /** GET /api/webdav/status — Returns status of all active WebDAV bridge instances. */
  app.get("/api/webdav/status", (_req, res) => {
    res.json({ ok: true, bridges: getBridgeStatuses() });
  });

  /** POST /api/webdav/refresh — Refreshes provider bridges and mounted VFS caches. */
  app.post("/api/webdav/refresh", async (_req, res) => {
    try {
      await refreshProviderMountCache();
      res.json({ ok: true, message: "Cache refreshed", bridges: getBridgeStatuses() });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ===========================================================================
  // Provider Status
  // ===========================================================================

  /**
   * GET /api/providers — Returns connectivity and configuration status
   * for all registered providers. `configured` means credentials exist,
   * `enabled` means the provider is listed in PROVIDERS, and `active` means
   * the API is reachable and its filesystem mount is present.
   */
  app.get("/api/providers", async (_req, res) => {
    try {
      const providers: any[] = [];

      // Report every registered provider, but distinguish credentials from
      // the explicitly enabled and actually mounted provider set.
      for (const p of registry.all()) {
        const enabled = providersSet().has(p.id);
        const mounted = enabled && config.runMount && (await evaluateMountReadiness([path.join(config.mountBase, p.id)])).ready;
        if (p.isConfigured()) {
          try {
            const torrents = await p.listTorrents();
            const webdavConfig = p.getWebDAVConfig();
            providers.push({
              name: p.displayName,
              id: p.id,
              configured: true,
              enabled,
              mounted,
              active: enabled && (mounted || !config.runMount),
              connected: true,
              torrentCount: torrents.length,
              webdav: {
                configured: p.hasDirectWebDAV(),
                url: webdavConfig?.url || null,
              },
            });
          } catch (err: any) {
            const webdavConfig = p.getWebDAVConfig();
            providers.push({
              name: p.displayName,
              id: p.id,
              configured: true,
              enabled,
              mounted,
              active: false,
              connected: false,
              error: err.message,
              webdav: {
                configured: p.hasDirectWebDAV(),
                url: webdavConfig?.url || null,
              },
            });
          }
        } else {
          providers.push({
            name: p.displayName,
            id: p.id,
            configured: false,
            enabled: false,
            mounted: false,
            active: false,
            connected: false,
            webdav: { configured: false, url: null },
          });
        }
      }

      res.json({ ok: true, providers });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message, providers: [] });
    }
  });

  // ===========================================================================
  // Torrents API
  // ===========================================================================

  /**
   * GET /api/torrents — Returns a combined, sorted list of torrents from
   * all active providers. Each torrent is normalised to a consistent shape.
   */
  app.get("/api/torrents", async (_req, res) => {
    try {
      const allTorrents: any[] = [];

      for (const provider of registry.enabled()) {
        try {
          const torrents = await provider.listTorrents();
          for (const t of torrents) {
            allTorrents.push({
              id: t.id,
              name: t.name,
              status: t.status || "unknown",
              progress: typeof t.progress === "number" ? t.progress : 0,
              size: t.bytes || 0,
              provider: provider.id,
              addedAt: t.addedAt || t.raw?.created_at || t.raw?.added,
              downloadSpeed: t.raw?.download_speed || t.raw?.speed || 0,
              uploadSpeed: t.raw?.upload_speed || 0,
              seeds: t.raw?.seeds || t.raw?.seeders || 0,
              peers: t.raw?.peers || 0,
            });
          }
        } catch (err: any) {
          console.error(`[api/torrents] ${provider.id} error:`, err.message);
        }
      }

      // Sort by added date descending (newest first)
      allTorrents.sort((a, b) => {
        const dateA = new Date(a.addedAt || 0).getTime();
        const dateB = new Date(b.addedAt || 0).getTime();
        return dateB - dateA;
      });

      res.json({ ok: true, torrents: allTorrents });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message, torrents: [] });
    }
  });

  /**
   * GET /api/progress — What is downloading now and what finished recently, with percentage,
   * speed and time left, for media servers that show progress. Off (404, as before) unless
   * PROGRESS_API_ENABLED=true. Answers are kept for 10 seconds so a busy page can't hammer the
   * providers.
   */
  let progressCache: { at: number; body: unknown } | null = null;
  app.get("/api/progress", async (_req, res) => {
    if (!config.progressApiEnabled) return res.status(404).json({ ok: false });
    try {
      if (!progressCache || Date.now() - progressCache.at > 10_000) {
        const items: ProgressItem[] = [];
        await Promise.all(registry.enabled().map(async (provider) => {
          try {
            for (const t of await provider.listTorrents()) items.push(fromDebrid(provider, t));
            if (provider.listQueued && provider.startQueued) for (const t of await provider.listQueued()) items.push(fromQueue(provider, t));
          } catch (err: any) {
            console.error(`[api/progress] ${provider.id} error:`, err.message);
          }
        }));
        if (localTorrentsOn()) {
          try { for (const t of await listLocal()) items.push(fromLocal(t)); } catch (err: any) {
            console.error("[api/progress] local torrents error:", err.message);
          }
        }
        progressCache = { at: Date.now(), body: { ok: true, torrents: recent(items, 3) } };
      }
      res.json(progressCache.body);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message, torrents: [] });
    }
  });

  /**
   * POST /api/progress/start — Starts a download that waits in a provider's own queue, ahead of
   * the others. `{ provider, id }`, the `provider` and `startId` of an item of GET /api/progress.
   */
  app.post("/api/progress/start", async (req, res) => {
    if (!config.progressApiEnabled) return res.status(404).json({ ok: false });
    const { provider: id, id: queued } = req.body || {};
    const provider = registry.enabled().find((p) => p.id === id);
    if (!provider?.startQueued || !/^\d{1,18}$/.test(String(queued ?? ""))) {
      return res.status(400).json({ ok: false, error: "That isn't a download waiting in a queue" });
    }
    try {
      await provider.startQueued(String(queued));
      progressCache = null;
      res.json({ ok: true });
    } catch (err: any) {
      res.status(409).json({ ok: false, error: err.message });
    }
  });

  // ===========================================================================
  // Downloads API
  // ===========================================================================

  /**
   * GET /api/downloads — Returns a combined, sorted list of downloads from
   * all active providers (RD downloads, TorBox web/usenet downloads).
   */
  app.get("/api/downloads", async (_req, res) => {
    try {
      // Fetch downloads from all providers in parallel for speed
      const providerResults = await Promise.allSettled(
        registry.enabled().map(async (provider) => {
          const downloads: any[] = [];

          // Fetch all download types for this provider in parallel
          const [dlResult, webResult, usenetResult] = await Promise.allSettled([
            // Standard downloads (RealDebrid's unrestricted files)
            provider.listDownloads
              ? provider.listDownloads().catch((err: any) => {
                  console.error(`[api/downloads] ${provider.id} downloads error:`, err.message);
                  return [] as any[];
                })
              : Promise.resolve([] as any[]),
            // Web downloads (TorBox only)
            provider.listWebDownloads
              ? provider.listWebDownloads().catch((err: any) => {
                  console.error(`[api/downloads] ${provider.id} web downloads error:`, err.message);
                  return [] as any[];
                })
              : Promise.resolve([] as any[]),
            // Usenet downloads (TorBox only)
            provider.listUsenetDownloads
              ? provider.listUsenetDownloads().catch((err: any) => {
                  console.error(`[api/downloads] ${provider.id} usenet downloads error:`, err.message);
                  return [] as any[];
                })
              : Promise.resolve([] as any[]),
          ]);

          // Process standard downloads
          const stdDownloads = dlResult.status === 'fulfilled' ? dlResult.value : [];
          for (const d of stdDownloads) {
            downloads.push({
              id: d.id,
              name: d.name,
              type: d.type || "download",
              status: d.status || "downloaded",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.generated || d.raw?.created_at || d.raw?.added,
              downloadUrl: d.url || d.raw?.download,
              host: d.raw?.host,
              link: d.raw?.link,
              streamable: d.raw?.streamable,
              mimeType: d.raw?.mimeType,
            });
          }

          // Process web downloads
          const webDownloads = webResult.status === 'fulfilled' ? webResult.value : [];
          for (const d of webDownloads) {
            downloads.push({
              id: d.id,
              name: d.name,
              type: "web",
              status: d.status || "unknown",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.created_at || d.raw?.added,
              downloadSpeed: d.raw?.download_speed || 0,
            });
          }

          // Process usenet downloads
          const usenetDownloads = usenetResult.status === 'fulfilled' ? usenetResult.value : [];
          for (const d of usenetDownloads) {
            downloads.push({
              id: d.id,
              name: d.name,
              type: "usenet",
              status: d.status || "unknown",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.created_at || d.raw?.added,
              downloadSpeed: d.raw?.download_speed || 0,
            });
          }

          return downloads;
        })
      );

      // Flatten all provider results
      const allDownloads: any[] = [];
      for (const result of providerResults) {
        if (result.status === 'fulfilled') {
          allDownloads.push(...result.value);
        }
      }

      // Sort by added date descending (newest first)
      allDownloads.sort((a, b) => {
        const dateA = new Date(a.addedAt || 0).getTime();
        const dateB = new Date(b.addedAt || 0).getTime();
        return dateB - dateA;
      });

      res.json({ ok: true, downloads: allDownloads });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message, downloads: [] });
    }
  });

  // ===========================================================================
  // SSE Streaming — Torrents
  // ===========================================================================

  /**
   * GET /api/torrents/stream — Server-Sent Events endpoint that streams
   * torrent data page-by-page as it's fetched from providers.
   *
   * Uses in-flight request locking to prevent duplicate concurrent fetches.
   * If another request is already in-flight, returns cached data immediately
   * or waits for the in-flight request to complete.
   *
   * Events emitted: `status`, `torrents`, `error`, `done`.
   */
  app.get("/api/torrents/stream", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    /** Helper to emit a named SSE event with JSON data. */
    const send = (event: string, data: any) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Acquire an exclusive lock to prevent concurrent API requests
    const lockKey = "stream:torrents";
    let gotLock = await rateLimiter.acquireLock(lockKey);
    
    if (!gotLock) {
      // Another request is already in-flight — wait for it to finish
      send("status", { message: "Waiting for data..." });
      gotLock = await rateLimiter.acquireLock(lockKey, true); // wait for lock
    }

    try {
      const configuredProviders = registry.enabled();
      send("status", { message: "Fetching torrents...", providers: configuredProviders.map(p => p.id) });
      let totalCount = 0;

      for (const provider of configuredProviders) {
        send("status", { message: `Fetching ${provider.displayName} torrents...` });
        try {
          if (provider.listTorrentsStream) {
            // Stream page-by-page via async generator
            let pageNum = 0;
            for await (const page of provider.listTorrentsStream()) {
              pageNum++;
              const mapped = page.map((t: TorrentInfo) => ({
                id: t.id,
                name: t.name,
                status: t.status || "unknown",
                progress: typeof t.progress === "number" ? t.progress : 0,
                size: t.bytes || 0,
                provider: provider.id,
                addedAt: t.addedAt || t.raw?.created_at || t.raw?.added,
                downloadSpeed: t.raw?.download_speed || t.raw?.speed || 0,
                uploadSpeed: t.raw?.upload_speed || 0,
                seeds: t.raw?.seeds || t.raw?.seeders || 0,
                peers: t.raw?.peers || 0,
              }));
              totalCount += mapped.length;
              send("torrents", { provider: provider.id, torrents: mapped, count: mapped.length, total: totalCount, page: pageNum });
            }
          } else {
            // Fall back to single fetch
            const torrents = await provider.listTorrents();
            const mapped = torrents.map((t: TorrentInfo) => ({
              id: t.id,
              name: t.name,
              status: t.status || "unknown",
              progress: typeof t.progress === "number" ? t.progress : 0,
              size: t.bytes || 0,
              provider: provider.id,
              addedAt: t.addedAt || t.raw?.created_at || t.raw?.added,
              downloadSpeed: t.raw?.download_speed || t.raw?.speed || 0,
              uploadSpeed: t.raw?.upload_speed || 0,
              seeds: t.raw?.seeds || t.raw?.seeders || 0,
              peers: t.raw?.peers || 0,
            }));
            totalCount += mapped.length;
            send("torrents", { provider: provider.id, torrents: mapped, count: mapped.length, total: totalCount });
          }
        } catch (err: any) {
          send("error", { provider: provider.id, error: err.message });
        }
      }

      send("done", { message: "All providers fetched", total: totalCount });
      res.end();
    } catch (err: any) {
      send("error", { error: err.message });
      res.end();
    } finally {
      rateLimiter.releaseLock(lockKey);
    }
  });

  // ===========================================================================
  // SSE Streaming — Downloads
  // ===========================================================================

  /**
   * GET /api/downloads/stream — Server-Sent Events endpoint that streams
   * download data page-by-page as it's fetched from providers.
   *
   * Uses the same in-flight locking pattern as the torrents stream endpoint.
   *
   * Events emitted: `status`, `downloads`, `error`, `done`.
   */
  app.get("/api/downloads/stream", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    /** Helper to emit a named SSE event with JSON data. */
    const send = (event: string, data: any) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Acquire an exclusive lock to prevent concurrent API requests
    const lockKey = "stream:downloads";
    let gotLock = await rateLimiter.acquireLock(lockKey);
    
    if (!gotLock) {
      // Another request is already in-flight — wait for it to finish
      send("status", { message: "Waiting for data..." });
      gotLock = await rateLimiter.acquireLock(lockKey, true); // wait for lock
    }

    try {
      const configuredProviders = registry.enabled();
      send("status", { message: "Fetching downloads...", providers: configuredProviders.map(p => p.id) });
      let totalCount = 0;

      for (const provider of configuredProviders) {
        // Standard downloads (stream if available, else single fetch)
        if (provider.listDownloadsStream) {
          send("status", { message: `Fetching ${provider.displayName} downloads...` });
          try {
            let pageNum = 0;
            for await (const page of provider.listDownloadsStream()) {
              pageNum++;
              const mapped = page.map((d: DownloadInfo) => ({
                id: d.id,
                name: d.name,
                type: d.type || "download",
                status: d.status || "downloaded",
                progress: typeof d.progress === "number" ? d.progress : 100,
                size: d.size || 0,
                provider: provider.id,
                addedAt: d.raw?.generated || d.raw?.created_at || d.raw?.added,
                downloadUrl: d.url || d.raw?.download,
                host: d.raw?.host,
                link: d.raw?.link,
                streamable: d.raw?.streamable,
                mimeType: d.raw?.mimeType,
              }));
              totalCount += mapped.length;
              send("downloads", { provider: provider.id, type: "download", downloads: mapped, count: mapped.length, total: totalCount, page: pageNum });
            }
          } catch (err: any) {
            send("error", { provider: provider.id, error: err.message });
          }
        } else if (provider.listDownloads) {
          send("status", { message: `Fetching ${provider.displayName} downloads...` });
          try {
            const downloads = await provider.listDownloads();
            const mapped = downloads.map((d: DownloadInfo) => ({
              id: d.id,
              name: d.name,
              type: d.type || "download",
              status: d.status || "downloaded",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.generated || d.raw?.created_at || d.raw?.added,
              downloadUrl: d.url || d.raw?.download,
              host: d.raw?.host,
            }));
            totalCount += mapped.length;
            send("downloads", { provider: provider.id, type: "download", downloads: mapped, count: mapped.length, total: totalCount });
          } catch (err: any) {
            send("error", { provider: provider.id, error: err.message });
          }
        }

        // Web downloads
        if (provider.listWebDownloads) {
          send("status", { message: `Fetching ${provider.displayName} web downloads...` });
          try {
            const webDownloads = await provider.listWebDownloads();
            const mapped = webDownloads.map((d: DownloadInfo) => ({
              id: d.id,
              name: d.name,
              type: "web",
              status: d.status || "unknown",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.created_at || d.raw?.added,
              downloadSpeed: d.raw?.download_speed || 0,
            }));
            totalCount += mapped.length;
            send("downloads", { provider: provider.id, type: "web", downloads: mapped, count: mapped.length, total: totalCount });
          } catch (err: any) {
            send("error", { provider: provider.id, type: "web", error: err.message });
          }
        }

        // Usenet downloads
        if (provider.listUsenetDownloads) {
          send("status", { message: `Fetching ${provider.displayName} usenet downloads...` });
          try {
            const usenetDownloads = await provider.listUsenetDownloads();
            const mapped = usenetDownloads.map((d: DownloadInfo) => ({
              id: d.id,
              name: d.name,
              type: "usenet",
              status: d.status || "unknown",
              progress: typeof d.progress === "number" ? d.progress : 100,
              size: d.size || 0,
              provider: provider.id,
              addedAt: d.raw?.created_at || d.raw?.added,
              downloadSpeed: d.raw?.download_speed || 0,
            }));
            totalCount += mapped.length;
            send("downloads", { provider: provider.id, type: "usenet", downloads: mapped, count: mapped.length, total: totalCount });
          } catch (err: any) {
            send("error", { provider: provider.id, type: "usenet", error: err.message });
          }
        }
      }

      send("done", { message: "All providers fetched", total: totalCount });
      res.end();
    } catch (err: any) {
      send("error", { error: err.message });
      res.end();
    } finally {
      rateLimiter.releaseLock(lockKey);
    }
  });

  // ===========================================================================
  // Search API
  // ===========================================================================

  /**
   * GET /api/search — Searches configured indexers (Jackett/Prowlarr)
   * for torrents matching the given query.
   *
   * Query params:
   * - `q` (required) — The search query string.
   * - `categories` (optional) — Comma-separated category IDs.
   * - `imdbId`, `season`, `episode` (optional) — What is wanted, for the trackers that can look it up;
   *   with `imdbId` the scrapers (Torrentio, Comet, Zilean, Mediafusion) are searched as well.
   *
   * `problems` lists what is wrong with the indexers, when something is.
   */
  app.get("/api/search", async (req, res) => {
    try {
      const query = String(req.query.q || "").trim();
      const categories = req.query.categories ? String(req.query.categories).split(",") : undefined;

      if (!query) {
        return res.status(400).json({ ok: false, error: "Missing query parameter 'q'" });
      }

      // Asking by IMDb number brings the scrapers in; a plain search works as it always has
      const imdbId = /^tt\d+$/.test(String(req.query.imdbId || "")) ? String(req.query.imdbId) : undefined;
      const number = (v: unknown) => (/^\d{1,5}$/.test(String(v ?? "")) ? Number(v) : undefined);
      const [season, episode] = [number(req.query.season), number(req.query.episode)];
      const scrape = !!imdbId && isAnyScraperConfigured();

      if (!isIndexerConfigured() && !scrape) {
        return res.status(503).json({ 
          ok: false, 
          error: "No indexer configured. Add some on the Indexers page, or set Jackett or Prowlarr in settings.",
          results: [],
        });
      }

      console.log(`[${new Date().toISOString()}][api/search] searching`, { query, categories, imdbId, season, episode });
      const series = season !== undefined;
      const [found, scraped] = await Promise.all([
        isIndexerConfigured()
          ? searchIndexers(query, { categories, imdbId, season, episode }).catch((err) => {
            if (!scrape) throw err;
            return { results: [], problems: [String(err?.message || err)] };
          })
          : { results: [], problems: [] },
        // The scrapers know episodes, not seasons: the first one brings up the packs it is in
        scrape ? searchScrapers(query, { imdbId, mediaType: series ? "series" : "movie", season, episode: series ? episode ?? 1 : undefined }) : [],
      ]);
      const problems = imdbId || !found.results.length ? [...new Set([...found.problems, ...await searchProblems()])] : found.problems;

      // Normalise results to a consistent shape regardless of indexer response format
      const mappedResults = found.results.map((r: any) => ({
        title: r.title || r.Title,
        size: r.size || r.Size || 0,
        seeders: r.seeders || r.Seeders || 0,
        leechers: r.leechers || r.Leechers || 0,
        magnetUrl: r.magnetUrl || r.MagnetUrl || (r.downloadUrl?.startsWith("indexer:") ? undefined : r.downloadUrl) || r.DownloadUrl,
        // For POST /api/add, when there is no magnet
        downloadUrl: withoutKey(r.downloadUrl || r.DownloadUrl),
        infoHash: r.infoHash || r.InfoHash,
        indexer: r.indexer || r.Indexer || "Unknown",
        publishDate: r.publishDate || r.PublishDate,
        categories: r.categories || r.Categories || [],
        ...(r.private ? { private: true } : {}),
      }));
      const hashes = new Set(mappedResults.map((r) => String(r.infoHash || "").toLowerCase()).filter(Boolean));
      for (const r of scraped) {
        if (!r.infoHash || hashes.has(r.infoHash)) continue;
        mappedResults.push({
          title: r.torrentName || r.title, size: r.size || 0, seeders: r.seeders || 0, leechers: 0, magnetUrl: r.magnetUrl, downloadUrl: undefined,
          infoHash: r.infoHash, indexer: r.source, publishDate: undefined, categories: [],
        });
      }

      res.json({ 
        ok: true, 
        results: mappedResults,
        provider: getProviderName(),
        count: mappedResults.length,
        ...(problems.length ? { problems } : {}),
      });
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][api/search] error`, err.message);
      res.status(500).json({ ok: false, error: err.message, results: [] });
    }
  });

  /**
   * POST /api/seeders — How many people really seed search results, asked of public trackers.
   * `{ links: [...] }`: the `magnetUrl` or `downloadUrl` of up to 40 results. Answers with
   * `seeders` in the same order, `null` where it isn't known. 404 unless CHECK_SEEDERS=true.
   */
  app.post("/api/seeders", async (req, res) => {
    if (!seederCheckOn()) return res.status(404).json({ ok: false });
    const links = req.body?.links;
    if (!Array.isArray(links) || links.length > MAX_LINKS || links.some((l) => typeof l !== "string" || l.length > 20_000)) {
      return res.status(400).json({ ok: false, error: `links must be a list of at most ${MAX_LINKS}` });
    }
    try {
      res.json({ ok: true, seeders: await realSeeders(links) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===========================================================================
  // Add Magnet API
  // ===========================================================================

  /**
   * POST /api/add — Adds a magnet link to the specified (or default) provider.
   *
   * Request body:
   * - `magnet` (required) — The magnet URI to add, or the `downloadUrl` of a search result.
   * - `name` (optional) — Human-readable name for the torrent.
   * - `category` (optional) — `music`, `audiobooks` or `books`: what the release is. Only used when `MEDIA_EXTRA_VIEWS` is on.
   * - `fallback` (optional) — `false`: debrid services only, never our own torrent client.
   * - `provider` (optional) — T    * For Real-Debrid, automatically selects all files after adding.
   */
  app.post("/api/add", async (req, res) => {
    try {
      const { magnet, name, provider: targetProvider, category, fallback } = req.body || {};

      if (!magnet) {
        return res.status(400).json({ ok: false, error: "Missing 'magnet' in request body" });
      }
      // A media server that knows what it asked for (Tachyon: music, audiobooks, books) says so,
      // so the release lands in the right view. Ignored unless the extra views are on.
      if (name && isHintCategory(category) && extraViewsOn()) {
        rememberCategoryHint(String(name), category);
      }

      // If a specific provider is requested, use it; otherwise use the strategy
      if (targetProvider === "local") {
        const hash = await addLocal(magnet, { name });
        res.json({ ok: true, provider: "local", result: { id: hash } });
      } else if (targetProvider) {
        const provider = registry.get(targetProvider);
        if (!provider) {
          return res.status(400).json({ ok: false, error: `Unknown provider: ${targetProvider}` });
        }
        if (!registry.enabled().some(active => active.id === provider.id)) {
          return res.status(503).json({ ok: false, error: `${provider.displayName} is not enabled` });
        }
        if (!provider.isConfigured()) {
          return res.status(503).json({ ok: false, error: `${provider.displayName} not configured` });
        }
        console.log(`[${new Date().toISOString()}][api/add] adding to ${provider.displayName}`, { name });
        const result = await provider.addMagnet(magnet, name);
        res.json({ ok: true, provider: provider.id, result });
      } else {
        // Use configured strategy
        const addStrategy = (config as any).addStrategy || 'all';
        console.log(`[${new Date().toISOString()}][api/add] adding with strategy '${addStrategy}'`, { name });
        const { results } = await registry.addMagnetWithStrategy(magnet, name, addStrategy, true, fallback === false);
        const anySuccess = results.some(r => r.success);
        if (!anySuccess) {
          return res.status(503).json({ ok: false, error: results.map(r => r.error).filter(Boolean).join(". ") || "Failed to add to any provider", results });
        }
        res.json({ ok: true, results });
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][api/add] error`, err.message);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===========================================================================
  // Built-in indexers
  // ===========================================================================

  const indexers = (work: (req: express.Request) => Promise<object>) => async (req: express.Request, res: express.Response) => {
    try {
      res.json({ ok: true, ...(await work(req)) });
    } catch (err: any) {
      res.status(err instanceof IndexerError ? 400 : 500).json({ ok: false, error: err.message });
    }
  };
  const change = (b: any) => ({
    ...(typeof b?.name === "string" ? { name: b.name.slice(0, 80) } : {}),
    ...(typeof b?.url === "string" ? { url: b.url } : {}),
    ...(typeof b?.enabled === "boolean" ? { enabled: b.enabled } : {}),
    ...(b?.settings && typeof b.settings === "object" ? { settings: b.settings } : {}),
  });

  /** GET /api/indexers — The indexers that were added and how they are doing, and what is wrong with searching (`problems`). */
  app.get("/api/indexers", indexers(async () => {
    await refreshDefinitions().catch(() => undefined);
    return { indexers: listIndexers(), problems: await searchProblems(), prowlarr: !!(config.prowlarrUrl && config.prowlarrApiKey), feed: !!config.indexerApiKey };
  }));
  /** GET /api/indexers/available — Every tracker that can be added, and what it needs. */
  app.get("/api/indexers/available", indexers(async () => availableIndexers()));
  /** POST /api/indexers — Adds one: `{ definition, name?, url?, settings? }`. It is tried straight away. */
  app.post("/api/indexers", indexers(async (req) => ({ indexer: await addIndexer(String(req.body?.definition || ""), change(req.body)) })));
  /** POST /api/indexers/import — Adds the ones Prowlarr has. */
  app.post("/api/indexers/import", indexers(async () => ({ import: await importFromProwlarr() })));
  app.put("/api/indexers/:id", indexers(async (req) => ({ indexer: await updateIndexer(String(req.params.id), change(req.body)) })));
  app.post("/api/indexers/:id/test", indexers(async (req) => testIndexer(String(req.params.id))));
  app.delete("/api/indexers/:id", indexers(async (req) => { removeIndexer(String(req.params.id)); return {}; }));

  const feedKeyOk = (key: unknown): boolean => {
    const [given, wanted] = [Buffer.from(String(key ?? "")), Buffer.from(config.indexerApiKey)];
    return wanted.length > 0 && given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  };

  /** GET /torznab/api — The built-in indexers as one Torznab feed, for Radarr and Sonarr. Needs INDEXER_API_KEY. */
  app.get("/torznab/api", async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    res.type("application/xml");
    if (!feedKeyOk(q.apikey)) return res.status(401).send(errorXml(100, config.indexerApiKey ? "Wrong API key" : "Set INDEXER_API_KEY in SchroDrive to use this"));
    if (q.t === "caps") return res.send(capsXml());
    if (!["search", "tvsearch", "movie", "music", "book"].includes(String(q.t))) return res.send(errorXml(202, "No such function"));
    try {
      const imdb = q.imdbid ? `tt${String(q.imdbid).replace(/\D/g, "")}` : undefined;
      const found = await searchBuiltin({
        text: queryText(q), categories: String(q.cat || "").split(",").map(Number).filter(Boolean),
        imdbId: imdb, season: Number(q.season) || undefined, episode: Number(q.ep) || undefined,
      });
      if (!found.asked && found.problems.length) return res.send(errorXml(900, found.problems.join(". ")));
      const from = Number(q.offset) || 0;
      const base = `${req.protocol}://${req.get("host")}/torznab/download?apikey=${encodeURIComponent(String(q.apikey))}&link=`;
      res.send(feedXml(found.results.slice(from, from + 100), (token) => base + encodeURIComponent(token)));
    } catch (err: any) {
      res.send(errorXml(900, err.message));
    }
  });

  /** GET /torznab/download — The torrent of a result in that feed, or a redirect to its magnet. */
  app.get("/torznab/download", async (req, res) => {
    if (!feedKeyOk(req.query.apikey)) return res.status(401).type("text").send("Wrong API key");
    const link = String(req.query.link || "");
    if (!link.startsWith("indexer:")) return res.status(400).type("text").send("Not a link from this feed");
    try {
      const got = await resolveIndexerLink(link);
      if ("magnet" in got) return res.redirect(got.magnet);
      res.type("application/x-bittorrent").send(got.torrent);
    } catch (err: any) {
      console.warn(`[${new Date().toISOString()}][torznab] ${err.message}`);
      res.status(502).type("text").send("The tracker didn't give the torrent; SchroDrive's log says why");
    }
  });

  // ===========================================================================
  // Local torrents (our own torrent client)
  // ===========================================================================

  const local = (work: (req: express.Request) => Promise<object>) => async (req: express.Request, res: express.Response) => {
    try {
      res.json({ ok: true, ...(await work(req)) });
    } catch (err: any) {
      res.status(err instanceof LocalTorrentsError ? err.status : 500).json({ ok: false, error: err.message });
    }
  };

  const vpnSetting = (work: () => unknown): void => {
    try { work(); } catch (err: any) {
      throw new LocalTorrentsError(err.message, err instanceof TunnelError ? 400 : 500);
    }
  };

  /** GET /api/local-torrents — Every local torrent, and the client's status. `enabled: false` when it is off. */
  app.get("/api/local-torrents", local(async () => {
    if (!localTorrentsOn()) return { enabled: false, torrents: [], trackers: [] };
    const [status, torrents, trackers] = await Promise.all([localStatus(), listLocal(), listTrackers()]);
    return { enabled: true, status, torrents, trackers };
  }));

  /** Tracker rules from a request, keeping only what we know. */
  const rulesFrom = (b: any): TrackerRules => {
    const n = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
    const minutes = n(b?.minutes);
    return {
      ...(typeof b?.name === "string" ? { name: b.name.slice(0, 80) } : {}),
      ratio: n(b?.ratio), minutes: minutes === null ? null : Math.ceil(minutes), both: b?.both === true, keep_ratio: n(b?.keep_ratio),
      ...(n(b?.site_up) !== null ? { site_up: Math.round(n(b.site_up)!) } : {}),
      ...(n(b?.site_down) !== null ? { site_down: Math.round(n(b.site_down)!) } : {}),
    };
  };

  /**
   * POST /api/local-torrents — Adds `{ magnet }` or `{ torrent }` (a base64 .torrent file) straight to it.
   * `need` is what this torrent's tracker asks for, `tracker` the rules of the tracker itself.
   */
  app.post("/api/local-torrents", express.json({ limit: "16mb" }), local(async (req) => {
    const { magnet, torrent, name, category, need, tracker } = req.body || {};
    if (!magnet && !torrent) throw new LocalTorrentsError("Send a magnet link or a .torrent file", 400);
    return { hash: await addLocal(torrent ? Buffer.from(String(torrent), "base64") : String(magnet), {
      name, category: String(category || ""), ...(need ? { need: rulesFrom(need) } : {}), ...(tracker ? { tracker: rulesFrom(tracker) } : {}),
    }) };
  }));

  /** PUT /api/local-torrents/limits — `{ down_kbps?, up_kbps? }`, 0 for unlimited. Lasts until a restart. */
  app.put("/api/local-torrents/limits", local(async (req) => ({ status: await setLocalLimits(req.body || {}) })));

  /**
   * POST /api/local-torrents/import — Brings torrents over from Deluge: `{ config, from?, to?, dry_run?, force? }`.
   * A dry run answers what would happen; otherwise it runs in the background, and GET says how far it is.
   */
  app.post("/api/local-torrents/import", local(async (req) => {
    if (!localTorrentsOn()) throw new LocalTorrentsError("Local torrents are off (LOCAL_TORRENTS_ENABLED)", 503);
    const { config: folder, from, to, dry_run, force } = req.body || {};
    if (!folder) throw new LocalTorrentsError("Say which folder is Deluge's config folder", 400);
    const options = { config: String(folder), from: String(from || ""), to: String(to || ""), force: force === true };
    return dry_run === true ? { results: await importDeluge({ ...options, dryRun: true }) } : { import: await startDelugeImport(options) };
  }));
  app.get("/api/local-torrents/import", local(async () => ({ import: delugeImportStatus() })));

  /** PUT /api/local-torrents/trackers/:host — What a private tracker asks for: `{ name, ratio, minutes, both, keep_ratio, site_up?, site_down? }`. */
  app.put("/api/local-torrents/trackers/:host", local(async (req) => ({ trackers: await setTracker(String(req.params.host), rulesFrom(req.body)) })));

  /** GET /api/local-torrents/vpn — The VPN or proxy torrents go through, and whether it works. Never the keys. */
  app.get("/api/local-torrents/vpn", local(async () => ({ enabled: localTorrentsOn(), vpn: await tunnelStatus() })));
  /**
   * PUT /api/local-torrents/vpn — Sets it: `{ config, username?, password?, dns? }` with the text of a WireGuard or
   * OpenVPN file, or `{ proxy }`. Torrents stop, and start again once it is connected.
   */
  app.put("/api/local-torrents/vpn", local(async (req) => {
    vpnSetting(() => saveTunnel(req.body || {}));
    return { vpn: localTorrentsOn() ? await restartWithTunnel() : await tunnelStatus() };
  }));
  /** DELETE /api/local-torrents/vpn — Torrents use the normal connection again. */
  app.delete("/api/local-torrents/vpn", local(async () => {
    vpnSetting(forgetTunnel);
    return { vpn: localTorrentsOn() ? await restartWithTunnel() : await tunnelStatus() };
  }));
  /** POST /api/local-torrents/vpn/check — Looks from inside and outside, and says whether they differ. */
  app.post("/api/local-torrents/vpn/check", local(async () => {
    const [inside, outside] = await Promise.all([checkTunnel(), homeAddress()]);
    // Without both there is nothing to compare, and that must not look like good news
    if (!outside.address) throw new LocalTorrentsError(`Torrents are seen as ${inside.address}, but your normal address couldn't be found to compare it with. Try again`, 502);
    return { hidden: inside.address !== outside.address && !inside.dns_seen_as.includes(outside.address ?? ""), inside, outside };
  }));

  app.post("/api/local-torrents/:hash/pause", local(async (req) => { await pauseLocal(String(req.params.hash)); return {}; }));
  app.post("/api/local-torrents/:hash/resume", local(async (req) => { await resumeLocal(String(req.params.hash)); return {}; }));

  /** PUT /api/local-torrents/:hash/rule — `{ ratio, minutes }` (null: no such limit); an empty body goes back to the server's. */
  app.put("/api/local-torrents/:hash/rule", local(async (req) => {
    const b = req.body || {};
    const own = "ratio" in b || "minutes" in b;
    await setLocalRule(String(req.params.hash), own ? { ratio: b.ratio ?? null, minutes: b.minutes ?? null } : null);
    return {};
  }));

  /**
   * DELETE /api/local-torrents/:hash?files=true — Removes it; finished files stay unless `files=true`.
   * With `keep_owing=true` one that still owes its tracker seeding goes after that (`removed: false`).
   */
  app.delete("/api/local-torrents/:hash", local(async (req) => {
    return { removed: (await removeLocal(String(req.params.hash), req.query.files === "true", req.query.keep_owing === "true")).removed };
  }));

  // ===========================================================================
  // Logs API
  // ===========================================================================

  /**
   * GET /api/logs — Returns recent log entries from the in-memory log buffer.
   *
   * Query params:
   * - `limit` (optional) — Number of entries to return (max 500, default 100).
   * - `level` (optional) — Filter by log level (default "all").
   */
  app.get("/api/logs", (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 500);
      const level = String(req.query.level || "all");
      const logs = logBuffer.getLogs(limit, level);
      res.json({ ok: true, logs });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message, logs: [] });
    }
  });

  /**
   * GET /api/logs/stream — SSE endpoint for real-time log streaming.
   * Sends initial log batch, then streams new entries as they arrive.
   * Includes a 30-second heartbeat to keep the connection alive.
   */
  app.get("/api/logs/stream", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.flushHeaders();

    // Send initial batch of recent logs
    const initialLogs = logBuffer.getLogs(50);
    res.write(`data: ${JSON.stringify({ type: "initial", logs: initialLogs })}\n\n`);

    // Subscribe to new log entries — callback fires for each new entry
    const unsubscribe = logBuffer.subscribe((entry) => {
      res.write(`data: ${JSON.stringify({ type: "log", log: entry })}\n\n`);
    });

    // Keep connection alive with periodic heartbeat comments
    const heartbeat = setInterval(() => {
      res.write(`: heartbeat\n\n`);
    }, 30000);

    // Cleanup on client disconnect
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  /** DELETE /api/logs — Clears the in-memory log buffer. */
  app.delete("/api/logs", (_req, res) => {
    try {
      logBuffer.clear();
      res.json({ ok: true, message: "Logs cleared" });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===========================================================================
  // Overseerr Webhook
  // ===========================================================================

  if (config.runWebhook) {
    /**
     * POST /webhook/overseerr — Receives webhook payloads from Overseerr
     * when new media is requested.
     *
     * Processing flow:
     * 1. Validates indexer and API key configuration
     * 2. Checks optional authorisation header
     * 3. Extracts search query from the webhook payload
     * 4. Responds with HTTP 202 immediately (avoids Overseerr's 20s timeout)
     * 5. Processes asynchronously: searches indexer → picks best result → adds magnet
     */
    app.post("/webhook/overseerr", async (req, res) => {
      try {
        console.log(`[${new Date().toISOString()}][webhook] hit /webhook/overseerr`);
        // Check required environment variables early and return a helpful error
        if (!isIndexerConfigured()) {
          console.warn(`[${new Date().toISOString()}][webhook] no indexer configured`);
          return res.status(503).json({
            ok: false,
            error: "No indexer configured. Set JACKETT_URL/JACKETT_API_KEY or PROWLARR_URL/PROWLARR_API_KEY.",
            documentation: "See README.md for configuration instructions.",
          });
        }
        if (registry.enabled().length === 0) {
          console.warn(`[${new Date().toISOString()}][webhook] no debrid providers configured`);
          return res.status(503).json({
            ok: false,
            error: "No debrid providers configured.",
            documentation: "See README.md for configuration instructions.",
          });
        }

        // Optional webhook authorisation check
        if (config.overseerrAuth && req.get("authorization") !== config.overseerrAuth) {
          console.warn(`[${new Date().toISOString()}][webhook] unauthorized request (bad auth header)`);
          return res.status(401).json({ ok: false, error: "Unauthorized" });
        }

        const payload = req.body || {};
        const built = buildQueryFromPayload(payload);

        if (!built || !built.query) {
          console.warn(`[${new Date().toISOString()}][webhook] could not derive query from payload`, { subject: payload?.subject, media: payload?.media });
          return res.status(400).json({ ok: false, error: "No query could be derived from payload." });
        }

        console.log(`[${new Date().toISOString()}][webhook] built query`, { query: built.query, categories: built.categories });
        // Respond immediately to avoid Overseerr's 20s timeout; process in background
        res.status(202).json({ ok: true, accepted: true, query: built.query, categories: built.categories });
        console.log(`[${new Date().toISOString()}][webhook] responded 202, processing async...`);

        // Background async processing — search, select best result, and add magnet
        (async () => {
          try {
            const provider = getProviderName();
            console.log(`[${new Date().toISOString()}][webhook->${provider}] searching`, { query: built.query, categories: built.categories });
            const started = Date.now();
            const results = await searchIndexer(built.query, { categories: built.categories });
            console.log(`[${new Date().toISOString()}][webhook->${provider}] results`, { count: results.length, ms: Date.now() - started });
            const best = pickBestResult(results);
            console.log(`[${new Date().toISOString()}][webhook->${provider}] chosen`, { title: best?.title, seeders: best?.seeders, size: best?.size });
            const magnet = getMagnet(best);

            if (!magnet) {
              console.warn(`[${new Date().toISOString()}][webhook] no magnet found in search results`, { query: built.query });
              return;
            }

            const teaser = typeof magnet === 'string' ? magnet.slice(0, 80) + '...' : undefined;
            console.log(`[${new Date().toISOString()}][webhook] adding magnet`, { title: best?.title, teaser });
            const { results: addResults } = await registry.addMagnetWithStrategy(magnet, best?.title, 'all');
            const anyOk = addResults.some(r => r.success);
            console.log(`[${new Date().toISOString()}][webhook] add results`, { anyOk, results: addResults.map(r => ({ provider: r.provider, success: r.success })) });
          } catch (err: any) {
            console.error(`[${new Date().toISOString()}][webhook] async processing error`, err?.message || String(err));
          }
        })();
      } catch (e: any) {
        if (!res.headersSent) {
          if (e?.code === 'ECONNABORTED' || e?.message?.includes('timeout')) {
            console.error(`[${new Date().toISOString()}][webhook] timeout while searching indexer`);
            res.status(504).json({ ok: false, error: "Request timed out while searching indexer. Try again or check your indexer configuration." });
          } else {
            console.error(`[${new Date().toISOString()}][webhook] unexpected error`, e?.message || String(e));
            res.status(500).json({ ok: false, error: e?.message || String(e) });
          }
        }
      }
    });
  }

  // ===========================================================================
  // Filesystem Browser
  // ===========================================================================

  /**
   * GET /api/files — Browses the actual mounted filesystem.
   * Returns directory listings or file metadata for the requested path.
   *
   * Query params:
   * - `path` (optional) — Relative path within the mount base (default "/").
   *
   * Includes directory traversal protection to prevent accessing files
   * outside the mount base.
   */
  app.get("/api/files", async (req, res) => {
    try {
      const mountReadiness = await getMountReadiness();
      if (!mountReadiness.ready) {
        throw new FilesystemBrowserError(503, `Mounted filesystem not ready (${mountReadiness.reason})`);
      }
      const requestedPath = String(req.query.path || "/");
      const mountBase = config.mountBase || "/mnt/schrodrive";
      const listing = await browseMountedFilesystem(mountBase, requestedPath);
      res.json({ ok: true, ...listing, mountBase });
    } catch (err: any) {
      console.error("[api/files] Error:", err.message);
      const status = err instanceof FilesystemBrowserError ? err.status : 500;
      res.status(status).json({ ok: false, error: err.message });
    }
  });

  // ===========================================================================
  // Server Startup
  // ===========================================================================

  app.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
  });

  // Optional: start Overseerr API poller for periodic request checking
  if (config.runPoller) {
    startOverseerrPoller();
  }

  // Optional: start auto-updater for self-update checks
  startAutoUpdater();

  // Start the download token daily reset cron (midnight in configured timezone)
  tokenRotator.startDailyReset();
}

// ===========================================================================
// Webhook Payload Parser
// ===========================================================================

/**
 * Extracts a search query and optional category filters from an Overseerr
 * webhook payload.
 *
 * Prefers the `subject` field if present. Falls back to constructing a
 * query from `media.title`/`media.name` with optional year and TMDB ID.
 *
 * Maps `media_type` to Prowlarr category IDs:
 * - "movie" → `["5000"]`
 * - "tv" → `["5000"]`
 *
 * @param payload - The raw Overseerr webhook payload.
 * @returns An object with `query` and optional `categories`, or `undefined` if no query could be derived.
 */
export function buildQueryFromPayload(payload: any): { query: string; categories?: string[] } | undefined {
  const subject: string | undefined = payload?.subject;
  const media = payload?.media || {};
  const title = media?.title || media?.name;
  const year = media?.year || media?.releaseYear;
  const mediaType = media?.media_type; // 'movie' or 'tv'
  const tmdbId = media?.tmdbId;

  let query = "";
  if (subject && subject.trim().length > 0) {
    query = subject.trim();
  } else if (title) {
    query = year ? `${title} ${year}` : title;
    // Append TMDB ID for more specific search results
    if (tmdbId && Number.isInteger(Number(tmdbId))) {
      query += ` TMDB${tmdbId}`;
    }
  }

  if (!query) return undefined;

  const result: { query: string; categories?: string[] } = { query };

  // Map media_type to Prowlarr categories if configured
  const defaultCategories = {
    movie: ["5000"], // Movies
    tv: ["5000"], // TV (adjust as needed)
  };
  if (mediaType && defaultCategories[mediaType as keyof typeof defaultCategories]) {
    result.categories = defaultCategories[mediaType as keyof typeof defaultCategories];
  }

  return result;
}
