import path from 'path';
import { asBool, asNumber, splitCsv } from './utils';
import { getPersistedEnvValue, loadPersistedConfigIntoRuntimeEnv, resolveRuntimeOrPersistedValue } from './configApi';

loadPersistedConfigIntoRuntimeEnv();
const persistedTmdbApiKey = getPersistedEnvValue("TMDB_API_KEY");

const defaultMountBase = (process.env.MOUNT_BASE || (process.platform === 'darwin' ? "/Volumes/SchroDrive" : "/mnt/schrodrive"));

export function isProviderReconciliationAutoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const hasCompleteArrConfiguration = Boolean(
    env.PROVIDER_RECONCILIATION_RADARR_URL &&
      env.PROVIDER_RECONCILIATION_RADARR_API_KEY &&
      env.PROVIDER_RECONCILIATION_SONARR_URL &&
      env.PROVIDER_RECONCILIATION_SONARR_API_KEY,
  );

  const explicitValue = env.PROVIDER_RECONCILIATION_ENABLED;
  if (explicitValue !== undefined && explicitValue !== '') {
    return String(explicitValue).toLowerCase() === 'true';
  }

  return hasCompleteArrConfiguration;
}

export const config = {
  port: asNumber(process.env.PORT, 8978),
  prowlarrUrl: process.env.PROWLARR_URL || "",
  prowlarrApiKey: process.env.PROWLARR_API_KEY || "",
  prowlarrCategories: splitCsv(process.env.PROWLARR_CATEGORIES),
  prowlarrIndexerIds: splitCsv(process.env.PROWLARR_INDEXER_IDS),
  prowlarrSearchLimit: asNumber(process.env.PROWLARR_SEARCH_LIMIT, 100),
  prowlarrTimeoutMs: asNumber(process.env.PROWLARR_TIMEOUT_MS, 120000),
  prowlarrRedirectMaxHops: asNumber(process.env.PROWLARR_REDIRECT_MAX_HOPS, 5),
  // Jackett configuration
  jackettUrl: process.env.JACKETT_URL || "",
  jackettApiKey: process.env.JACKETT_API_KEY || "",
  jackettCategories: splitCsv(process.env.JACKETT_CATEGORIES),
  jackettIndexerIds: splitCsv(process.env.JACKETT_INDEXER_IDS),
  jackettSearchLimit: asNumber(process.env.JACKETT_SEARCH_LIMIT, 100),
  jackettTimeoutMs: asNumber(process.env.JACKETT_TIMEOUT_MS, 120000),
  jackettRedirectMaxHops: asNumber(process.env.JACKETT_REDIRECT_MAX_HOPS, 5),
  // Indexer selection: "prowlarr" | "jackett" | "auto" (auto tries jackett first if configured, then prowlarr)
  indexerProvider: (process.env.INDEXER_PROVIDER || "auto") as "prowlarr" | "jackett" | "auto",
  // Built-in indexers: how long to wait for one, where their definitions come from, and the key that
  // other apps use to search them (/torznab; off without one)
  /** Everything under /api needs this key when it is set. */
  apiKey: process.env.SCHRODRIVE_API_KEY || "",
  indexerApiKey: process.env.INDEXER_API_KEY || "",
  indexerDelayMs: asNumber(process.env.INDEXER_DELAY_MS, 1000),
  indexerTimeoutMs: asNumber(process.env.INDEXER_TIMEOUT_MS, 25_000),
  indexerDefinitionsUrl: process.env.INDEXER_DEFINITIONS_URL || "https://codeload.github.com/Prowlarr/Indexers/tar.gz/refs/heads/master",
  torboxApiKey: process.env.TORBOX_API_KEY || "",
  torboxBaseUrl: process.env.TORBOX_BASE_URL || "https://api.torbox.app",
  overseerrAuth: process.env.SEERR_AUTH || process.env.OVERSEERR_AUTH || process.env.JELLYSEERR_AUTH || "",
  // Seerr / Overseerr / Jellyseerr API (poller) configuration
  // Seerr is the merged successor to Overseerr + Jellyseerr — all three share the same API.
  // Priority: SEERR_* > OVERSEERR_* > JELLYSEERR_* (all are supported for backward compatibility)
  overseerrUrl: process.env.SEERR_URL || process.env.OVERSEERR_URL || process.env.JELLYSEERR_URL || "",
  overseerrApiKey: process.env.SEERR_API_KEY || process.env.OVERSEERR_API_KEY || process.env.JELLYSEERR_API_KEY || "",
  pollIntervalSeconds: asNumber(process.env.POLL_INTERVAL_S, 30),
  // Runtime toggles
  runWebhook: asBool(process.env.RUN_WEBHOOK, true),
  runPoller: asBool(process.env.RUN_POLLER),
  // Auto-update
  autoUpdateEnabled: asBool(process.env.AUTO_UPDATE_ENABLED),
  autoUpdateIntervalSeconds: asNumber(process.env.AUTO_UPDATE_INTERVAL_S, 3600),
  autoUpdateStrategy: (process.env.AUTO_UPDATE_STRATEGY || "exit") as "exit" | "git",
  repoOwner: process.env.REPO_OWNER || "moderniselife",
  repoName: process.env.REPO_NAME || "SchroDrive",
  // Providers
  providers: splitCsv(process.env.PROVIDERS || "torbox,realdebrid", { lowerCase: true }),
  // Add strategy: 'all' (add to all providers for redundancy), 'failover' (try first, fallback on failure), 'single' (first only)
  addStrategy: (process.env.ADD_STRATEGY || "all") as "all" | "failover" | "single",
  // Real-Debrid API
  rdApiBase: process.env.RD_API_BASE || "https://api.real-debrid.com/rest/1.0",
  rdAccessToken: process.env.RD_ACCESS_TOKEN || "",
  // Real-Debrid WebDAV
  rdWebdavUrl: process.env.RD_WEBDAV_URL || "https://dav.real-debrid.com",
  rdWebdavUsername: process.env.RD_WEBDAV_USERNAME || "",
  rdWebdavPassword: process.env.RD_WEBDAV_PASSWORD || "",
  // TorBox WebDAV
  torboxWebdavUrl: process.env.TORBOX_WEBDAV_URL || "https://webdav.torbox.app",
  torboxWebdavUsername: process.env.TORBOX_WEBDAV_USERNAME || "",
  torboxWebdavPassword: process.env.TORBOX_WEBDAV_PASSWORD || "",
  // AllDebrid API
  alldebridApiKey: process.env.ALLDEBRID_API_KEY || process.env.AD_API_KEY || "",
  alldebridApiBase: process.env.ALLDEBRID_API_BASE || "https://api.alldebrid.com/v4",
  alldebridAgent: process.env.ALLDEBRID_AGENT || "schrodrive",
  // Provider reconciliation starts automatically when both Arr integrations
  // are configured. An explicit true/false remains an override.
  providerReconciliationEnabled: isProviderReconciliationAutoEnabled(),
  providerReconciliationRecentIntervalMs: asNumber(process.env.PROVIDER_RECONCILIATION_RECENT_INTERVAL_MS, 900000),
  providerReconciliationFullIntervalMs: asNumber(process.env.PROVIDER_RECONCILIATION_FULL_INTERVAL_MS, 21600000),
  providerReconciliationRecentLimit: asNumber(process.env.PROVIDER_RECONCILIATION_RECENT_LIMIT, 30),
  providerReconciliationRunFullOnStart: String(process.env.PROVIDER_RECONCILIATION_RUN_FULL_ON_START ?? "true").toLowerCase() !== "false",
  providerReconciliationDryRun: String(process.env.PROVIDER_RECONCILIATION_DRY_RUN ?? "false").toLowerCase() === "true",
  providerReconciliationRadarrUrl: process.env.PROVIDER_RECONCILIATION_RADARR_URL || "",
  providerReconciliationRadarrApiKey: process.env.PROVIDER_RECONCILIATION_RADARR_API_KEY || "",
  providerReconciliationSonarrUrl: process.env.PROVIDER_RECONCILIATION_SONARR_URL || "",
  providerReconciliationSonarrApiKey: process.env.PROVIDER_RECONCILIATION_SONARR_API_KEY || "",
  providerReconciliationMountBase: process.env.PROVIDER_RECONCILIATION_MOUNT_BASE || "/mnt/schrodrive",
  providerReconciliationMoviesLibraryPath: process.env.PROVIDER_RECONCILIATION_MOVIES_LIBRARY_PATH || "",
  providerReconciliationShowsLibraryPath: process.env.PROVIDER_RECONCILIATION_SHOWS_LIBRARY_PATH || "",
  // AllDebrid WebDAV (if supported)
  alldebridWebdavUrl: process.env.ALLDEBRID_WEBDAV_URL || process.env.AD_WEBDAV_URL || "",
  alldebridWebdavUsername: process.env.ALLDEBRID_WEBDAV_USERNAME || process.env.AD_WEBDAV_USERNAME || "",
  alldebridWebdavPassword: process.env.ALLDEBRID_WEBDAV_PASSWORD || process.env.AD_WEBDAV_PASSWORD || "",
  // Premiumize API
  premiumizeApiKey: process.env.PREMIUMIZE_API_KEY || process.env.PM_API_KEY || "",
  premiumizeApiBase: process.env.PREMIUMIZE_API_BASE || "https://www.premiumize.me/api",
  // Premiumize WebDAV
  premiumizeWebdavUrl: process.env.PREMIUMIZE_WEBDAV_URL || process.env.PM_WEBDAV_URL || "https://webdav.premiumize.me",
  premiumizeWebdavUsername: process.env.PREMIUMIZE_WEBDAV_USERNAME || process.env.PM_WEBDAV_USERNAME || "",
  premiumizeWebdavPassword: process.env.PREMIUMIZE_WEBDAV_PASSWORD || process.env.PM_WEBDAV_PASSWORD || '',
  // --- Download Token Rotation (Zurg-style 503 bypass) ---
  rdDownloadTokens: splitCsv(process.env.RD_DOWNLOAD_TOKENS),
  torboxDownloadTokens: splitCsv(process.env.TORBOX_DOWNLOAD_TOKENS),
  alldebridDownloadTokens: splitCsv(process.env.AD_DOWNLOAD_TOKENS),
  premiumizeDownloadTokens: splitCsv(process.env.PM_DOWNLOAD_TOKENS),
  // Debrid-Link API
  debridlinkApiKey: process.env.DEBRIDLINK_API_KEY || "",
  debridlinkApiBase: process.env.DEBRIDLINK_API_BASE || "https://debrid-link.com/api/v2",
  // Debrid-Link WebDAV
  debridlinkWebdavUrl: process.env.DEBRIDLINK_WEBDAV_URL || "https://webdav.debrid.link",
  debridlinkWebdavUsername: process.env.DEBRIDLINK_WEBDAV_USERNAME || "",
  debridlinkWebdavPassword: process.env.DEBRIDLINK_WEBDAV_PASSWORD || "",
  debridlinkDownloadTokens: splitCsv(process.env.DL_DOWNLOAD_TOKENS),
  // Deepbrid API
  deepbridApiKey: process.env.DEEPBRID_API_KEY || "",
  deepbridApiBase: process.env.DEEPBRID_API_BASE || "https://www.deepbrid.com/api",
  // Deepbrid WebDAV
  deepbridWebdavUrl: process.env.DEEPBRID_WEBDAV_URL || "",
  deepbridWebdavUsername: process.env.DEEPBRID_WEBDAV_USERNAME || "",
  deepbridWebdavPassword: process.env.DEEPBRID_WEBDAV_PASSWORD || "",
  deepbridDownloadTokens: splitCsv(process.env.DB_DOWNLOAD_TOKENS),
  // Offcloud API
  offcloudApiKey: process.env.OFFCLOUD_API_KEY || "",
  offcloudApiBase: process.env.OFFCLOUD_API_BASE || "https://offcloud.com/api",
  offcloudWebdavUrl: process.env.OFFCLOUD_WEBDAV_URL || "",
  offcloudWebdavUsername: process.env.OFFCLOUD_WEBDAV_USERNAME || "",
  offcloudWebdavPassword: process.env.OFFCLOUD_WEBDAV_PASSWORD || "",
  offcloudDownloadTokens: splitCsv(process.env.OC_DOWNLOAD_TOKENS),
  // Put.io API
  putioOauthToken: process.env.PUTIO_OAUTH_TOKEN || "",
  putioApiBase: process.env.PUTIO_API_BASE || "https://api.put.io/v2",
  putioWebdavUrl: process.env.PUTIO_WEBDAV_URL || "https://webdav.put.io",
  putioWebdavUsername: process.env.PUTIO_WEBDAV_USERNAME || "",
  putioWebdavPassword: process.env.PUTIO_WEBDAV_PASSWORD || "",
  putioDownloadTokens: splitCsv(process.env.PUTIO_DOWNLOAD_TOKENS),
  // Mega-Debrid API
  megadebridApiKey: process.env.MEGADEBRID_API_KEY || "",
  megadebridApiBase: process.env.MEGADEBRID_API_BASE || "https://www.mega-debrid.eu",
  megadebridDownloadTokens: splitCsv(process.env.MD_DOWNLOAD_TOKENS),
  // Seedr API
  seedrApiKey: process.env.SEEDR_API_KEY || "",
  seedrApiBase: process.env.SEEDR_API_BASE || "https://www.seedr.cc/rest",
  seedrWebdavUrl: process.env.SEEDR_WEBDAV_URL || "https://dav.seedr.cc",
  seedrWebdavUsername: process.env.SEEDR_WEBDAV_USERNAME || "",
  seedrWebdavPassword: process.env.SEEDR_WEBDAV_PASSWORD || "",
  seedrDownloadTokens: splitCsv(process.env.SEEDR_DOWNLOAD_TOKENS),
  // PikPak API
  pikpakUsername: process.env.PIKPAK_USERNAME || "",
  pikpakPassword: process.env.PIKPAK_PASSWORD || "",
  pikpakApiBase: process.env.PIKPAK_API_BASE || "https://api-drive.mypikpak.com",
  pikpakWebdavUrl: process.env.PIKPAK_WEBDAV_URL || "",
  pikpakWebdavUsername: process.env.PIKPAK_WEBDAV_USERNAME || "",
  pikpakWebdavPassword: process.env.PIKPAK_WEBDAV_PASSWORD || "",
  pikpakDownloadTokens: splitCsv(process.env.PIKPAK_DOWNLOAD_TOKENS),
  tokenResetTimezone: process.env.TOKEN_RESET_TIMEZONE || 'Australia/Sydney',
  // Mount settings
  mountBase: defaultMountBase,
  rclonePath: process.env.RCLONE_PATH || "rclone",
  // Local rclone RC base port. Set to 0 to disable targeted VFS invalidation.
  // Provider ports are derived from config.providers (base + provider index).
  // 5579 avoids rclone's own default RC port (5572).
  mountRcloneRcPort: asNumber(process.env.MOUNT_RCLONE_RC_PORT, 5579),
  // An explicit MOUNT_OPTIONS value is a complete rclone override. When it is
  // absent, mount.ts composes its arguments from the individual MOUNT_* values.
  mountOptions: process.env.MOUNT_OPTIONS || "",
  // Mount permissions/ownership
  mountAllowOther: asBool(process.env.MOUNT_ALLOW_OTHER, true),
  mountUid: (() => {
    const v = process.env.MOUNT_UID || process.env.PUID || "";
    return v ? Number(v) : undefined;
  })(),
  mountGid: (() => {
    const v = process.env.MOUNT_GID || process.env.PGID || "";
    return v ? Number(v) : undefined;
  })(),
  mountDirPerms: process.env.MOUNT_DIR_PERMS || "",
  mountFilePerms: process.env.MOUNT_FILE_PERMS || "",
  // Mount cache flags (individually configurable)
  mountDirCacheTime: process.env.MOUNT_DIR_CACHE_TIME || "12h",
  mountVfsCacheMode: process.env.MOUNT_VFS_CACHE_MODE || "full",
  mountPollInterval: process.env.MOUNT_POLL_INTERVAL || "0",
  mountBufferSize: process.env.MOUNT_BUFFER_SIZE || "32M",
  mountVfsReadChunkSize: process.env.MOUNT_VFS_READ_CHUNK_SIZE || "32M",
  mountVfsReadChunkSizeLimit: process.env.MOUNT_VFS_READ_CHUNK_SIZE_LIMIT || "off",
  mountVfsCacheMaxAge: process.env.MOUNT_VFS_CACHE_MAX_AGE || "720h",
  mountVfsCacheMaxSize: process.env.MOUNT_VFS_CACHE_MAX_SIZE || "50G",
  /** Where rclone keeps cached file data (one folder per mount). Defaults to <DATA_DIR>/rclone-cache. */
  mountCacheDir: process.env.MOUNT_CACHE_DIR || "",
  // Dead scanner
  deadScanIntervalSeconds: asNumber(process.env.DEAD_SCAN_INTERVAL_S, 600),
  deadIdleMinutes: asNumber(process.env.DEAD_IDLE_MIN, 120),
  /** TorBox torrents still unfinished with no seeders this many hours after being added count as
   *  dead, so the dead scanner removes them and looks for a cached release. 0 (the default) keeps
   *  the old rule: only "failed", "stalled" or "inactive" statuses are dead. */
  torboxStuckHours: asNumber(process.env.TORBOX_STUCK_HOURS, 0),
  /** The same for one that never got a byte: it holds one of TorBox's few slots. 0 = the same limit. */
  torboxStuckEmptyHours: asNumber(process.env.TORBOX_STUCK_EMPTY_HOURS, 0),
  /** Ask public trackers how many people really seed a search result (POST /api/seeders). */
  checkSeeders: asBool(process.env.CHECK_SEEDERS),
  /** Remove downloads that get nowhere from every debrid service. Turns TorBox's queue manager on too. */
  debridBouncer: asBool(process.env.DEBRID_BOUNCER),
  /** Minutes without a seeder or a byte before one is removed. */
  bouncerPatienceMinutes: Math.max(5, asNumber(process.env.BOUNCER_PATIENCE_MIN, 20)),
  /** Keep TorBox's queue flowing: throw out what nobody seeds, start what waits. */
  torboxQueueManager: asBool(process.env.TORBOX_QUEUE_MANAGER ?? process.env.DEBRID_BOUNCER),
  /** Minutes without a seeder or a byte before a torrent loses its slot. */
  torboxQueuePatienceMinutes: Math.max(5, asNumber(process.env.TORBOX_QUEUE_PATIENCE_MIN ?? process.env.BOUNCER_PATIENCE_MIN, 20)),
  /** Torrents to run at once; 0 = what the plan allows. */
  torboxSlots: asNumber(process.env.TORBOX_SLOTS, 0),
  // Runtime toggles for additional services
  runMount: asBool(process.env.RUN_MOUNT),
  runDeadScanner: asBool(process.env.RUN_DEAD_SCANNER),
  runDeadScannerWatch: asBool(process.env.RUN_DEAD_SCANNER_WATCH),
  // Organiser (symlinked view)
  // Docker may provide an empty placeholder while Settings persists the real key in .env.
  tmdbApiKey: resolveRuntimeOrPersistedValue(process.env.TMDB_API_KEY, persistedTmdbApiKey),
  organizedBase: process.env.ORGANIZED_BASE || `${defaultMountBase}/organized`,
  organizerMode: (process.env.ORGANIZER_MODE || "symlink") as "symlink" | "copy" | "move",
  // Filename policy for the organised view. Canonical preserves the existing behaviour; original keeps the source release basename in the symlink.
  organizerFilenameMode: (process.env.ORGANIZER_FILENAME_MODE || "canonical").toLowerCase() === "original"
    ? "original" as const
    : "canonical" as const,
  runOrganizerWatch: asBool(process.env.RUN_ORGANIZER_WATCH),
  orgScanIntervalSeconds: asNumber(process.env.ORG_SCAN_INTERVAL_S, 300),
  // --- Media Server Integration ---
  // Plex
  plexUrl: process.env.PLEX_URL || process.env.PLEX_ADDRESS || "",
  plexToken: process.env.PLEX_TOKEN || "",
  plexMountDir: process.env.PLEX_MOUNT_DIR || "",
  // Jellyfin
  jellyfinUrl: process.env.JELLYFIN_URL || process.env.JF_ADDRESS || "",
  jellyfinApiKey: process.env.JELLYFIN_API_KEY || process.env.JF_API_KEY || "",
  jellyfinUserId: process.env.JELLYFIN_USER_ID || "",
  // Emby
  embyUrl: process.env.EMBY_URL || "",
  embyApiKey: process.env.EMBY_API_KEY || "",
  embyUserId: process.env.EMBY_USER_ID || "",
  // Watchlist poller
  runWatchlistPoller: asBool(process.env.RUN_WATCHLIST_POLLER),
  watchlistPollIntervalSeconds: asNumber(process.env.WATCHLIST_POLL_INTERVAL_S, 60),
  // Refresh library after adding content
  refreshLibraryOnAdd: asBool(process.env.REFRESH_LIBRARY_ON_ADD, true),
  // --- WebDAV Bridge (API-to-filesystem translation) ---
  webdavBridgeEnabled: asBool(process.env.WEBDAV_BRIDGE_ENABLED, true),
  webdavBridgePortRD: asNumber(process.env.WEBDAV_BRIDGE_PORT_RD, 9115),
  webdavBridgePortTB: asNumber(process.env.WEBDAV_BRIDGE_PORT_TB, 9116),
  // 9117 is Jackett's default port, so AllDebrid uses 9128
  webdavBridgePortAD: asNumber(process.env.WEBDAV_BRIDGE_PORT_AD, 9128),
  webdavBridgePortPM: asNumber(process.env.WEBDAV_BRIDGE_PORT_PM, 9118),
  webdavBridgePortDL: asNumber(process.env.WEBDAV_BRIDGE_PORT_DL, 9119),
  webdavBridgePortDB: asNumber(process.env.WEBDAV_BRIDGE_PORT_DB, 9122),
  webdavBridgePortOC: asNumber(process.env.WEBDAV_BRIDGE_PORT_OC, 9123),
  webdavBridgePortPUTIO: asNumber(process.env.WEBDAV_BRIDGE_PORT_PUTIO, 9124),
  webdavBridgePortMD: asNumber(process.env.WEBDAV_BRIDGE_PORT_MD, 9125),
  webdavBridgePortSEEDR: asNumber(process.env.WEBDAV_BRIDGE_PORT_SEEDR, 9126),
  webdavBridgePortPIKPAK: asNumber(process.env.WEBDAV_BRIDGE_PORT_PIKPAK, 9127),
  webdavCacheTtlS: asNumber(process.env.WEBDAV_CACHE_TTL_S, 30),
  webdavDownloadCacheTtlS: asNumber(process.env.WEBDAV_DOWNLOAD_CACHE_TTL_S, 14400),
  // --- Trakt Integration ---
  traktClientId: process.env.TRAKT_CLIENT_ID || "",
  traktClientSecret: process.env.TRAKT_CLIENT_SECRET || "",
  traktAccessToken: process.env.TRAKT_ACCESS_TOKEN || "",
  traktRefreshToken: process.env.TRAKT_REFRESH_TOKEN || "",
  traktUsername: process.env.TRAKT_USERNAME || "",
  // --- Mdblist Integration ---
  mdblistApiKey: process.env.MDBLIST_API_KEY || "",
  mdblistListIds: (process.env.MDBLIST_LIST_IDS || "").split(",").map(s => s.trim()).filter(Boolean),
  // --- Listrr Integration ---
  listrrApiKey: process.env.LISTRR_API_KEY || "",
  // --- Stremio Addon Scrapers ---
  // Scraper mode: 'merge' (combine with indexer results), 'fallback' (only when indexer returns 0)
  scraperMode: (process.env.SCRAPER_MODE || "merge") as "merge" | "fallback",
  // Torrentio
  torrentioUrl: process.env.TORRENTIO_URL || "https://torrentio.strem.fun",
  torrentioConfig: process.env.TORRENTIO_CONFIG || "",
  // Auto-enable Torrentio when the Stremio addon is active (free public source)
  torrentioEnabled: process.env.TORRENTIO_ENABLED !== undefined
    ? String(process.env.TORRENTIO_ENABLED).toLowerCase() === "true"
    : String(process.env.STREMIO_ADDON_ENABLED ?? "false").toLowerCase() === "true",
  // Comet
  cometUrl: process.env.COMET_URL || "",
  cometConfig: process.env.COMET_CONFIG || "",
  cometEnabled: String(process.env.COMET_ENABLED ?? "false").toLowerCase() === "true",
  // Zilean (DMM hashlists)
  zileanUrl: process.env.ZILEAN_URL || "https://zilean.elfhosted.com",
  zileanEnabled: String(process.env.ZILEAN_ENABLED ?? "false").toLowerCase() === "true",
  // Mediafusion
  mediafusionUrl: process.env.MEDIAFUSION_URL || "https://mediafusion.elfhosted.com",
  mediafusionConfig: process.env.MEDIAFUSION_CONFIG || "",
  mediafusionEnabled: String(process.env.MEDIAFUSION_ENABLED ?? "false").toLowerCase() === "true",
  // --- *arr Bridge (fake qBittorrent API for Radarr/Sonarr) ---
  arrBridgeEnabled: String(process.env.ARR_BRIDGE_ENABLED ?? "false").toLowerCase() === "true",
  arrBridgePort: asNumber(process.env.ARR_BRIDGE_PORT, 8282),
  // Optional staging path visible to Radarr/Sonarr. The default preserves the
  // historical path under MOUNT_BASE.
  arrDownloadsPath: process.env.ARR_DOWNLOADS_PATH || "",
  // --- Progress feed for media servers (GET /api/progress) ---
  progressApiEnabled: String(process.env.PROGRESS_API_ENABLED ?? "false").toLowerCase() === "true",
  // --- Local torrents (SchroDrive's own torrent client, for what debrid can't get) ---
  localTorrentsEnabled: String(process.env.LOCAL_TORRENTS_ENABLED ?? "false").toLowerCase() === "true",
  localTorrentsBin: process.env.LOCAL_TORRENTS_BIN || "/usr/local/bin/schrodrive-torrents",
  /** Defaults to MOUNT_BASE/local. Finished files are in its library/ folder. */
  localTorrentsDir: process.env.LOCAL_TORRENTS_DIR || "",
  /** Defaults to torrents/ beside the database. */
  localTorrentsStateDir: process.env.LOCAL_TORRENTS_STATE_DIR || "",
  localTorrentsApiPort: asNumber(process.env.LOCAL_TORRENTS_API_PORT, 8283),
  localTorrentsPort: asNumber(process.env.LOCAL_TORRENTS_PORT, 51413),
  /** Network interface all torrent traffic must use, e.g. a VPN's tun0 or wg0. Nothing runs without it. */
  /** A WireGuard .conf or OpenVPN .ovpn file that torrents must go through, or a socks5:// proxy. */
  localTorrentsVpnConfig: (process.env.LOCAL_TORRENTS_VPN_CONFIG || "").trim(),
  localTorrentsVpnUsername: process.env.LOCAL_TORRENTS_VPN_USERNAME || "",
  localTorrentsVpnPassword: process.env.LOCAL_TORRENTS_VPN_PASSWORD || "",
  localTorrentsVpnDns: splitCsv(process.env.LOCAL_TORRENTS_VPN_DNS),
  localTorrentsProxy: (process.env.LOCAL_TORRENTS_PROXY || "").trim(),
  localTorrentsInterface: (process.env.LOCAL_TORRENTS_INTERFACE || "").trim(),
  /** Seeding stops at either limit; a negative number means never. */
  localTorrentsRatio: asNumber(process.env.LOCAL_TORRENTS_RATIO, 1),
  localTorrentsSeedMinutes: asNumber(process.env.LOCAL_TORRENTS_SEED_MINUTES, 1440),
  localTorrentsPrivateRatio: asNumber(process.env.LOCAL_TORRENTS_PRIVATE_RATIO, -1),
  localTorrentsPrivateSeedMinutes: asNumber(process.env.LOCAL_TORRENTS_PRIVATE_SEED_MINUTES, -1),
  localTorrentsMinFreeGb: asNumber(process.env.LOCAL_TORRENTS_MIN_FREE_GB, 20),
  localTorrentsDownKbps: asNumber(process.env.LOCAL_TORRENTS_DOWN_KBPS, 0),
  localTorrentsUpKbps: asNumber(process.env.LOCAL_TORRENTS_UP_KBPS, 0),
  localTorrentsDht: String(process.env.LOCAL_TORRENTS_DHT ?? "true").toLowerCase() !== "false",
  localTorrentsUpnp: String(process.env.LOCAL_TORRENTS_UPNP ?? "false").toLowerCase() === "true",
  /** Minutes a torrent may sit on debrid without progress before it is downloaded locally. 0 = never. */
  localFallbackMinutes: asNumber(process.env.LOCAL_FALLBACK_MINUTES, 60),
  // --- Stremio Addon Server (expose SchröDrive as an addon) ---
  stremioAddonEnabled: String(process.env.STREMIO_ADDON_ENABLED ?? "false").toLowerCase() === "true",
  stremioAddonPort: asNumber(process.env.STREMIO_ADDON_PORT, 7000),
  // --- Torrent Repair ---
  enableRepair: String(process.env.ENABLE_REPAIR ?? "true").toLowerCase() !== "false",
  /** Move a dead torrent to another provider only when that one has it cached (TorBox can tell). */
  repairCachedOnly: String(process.env.REPAIR_CACHED_ONLY ?? "false").toLowerCase() === "true",
  repairMaxAttempts: asNumber(process.env.REPAIR_MAX_ATTEMPTS, 3),
  // Torrents the WebDAV bridge finds dead (every file answering errors) get the same repair as
  // provider-dead ones before a replacement is searched for: re-add on the same provider, then
  // the same magnet on another provider. Off by default.
  bridgeDeadRepair: String(process.env.BRIDGE_DEAD_REPAIR ?? "false").toLowerCase() === "true",
  // Pre-emptive repair: detect stalling torrents before they die
  preemptiveRepairEnabled: String(process.env.PREEMPTIVE_REPAIR ?? "true").toLowerCase() !== "false",
  preemptiveRepairStallMinutes: asNumber(process.env.PREEMPTIVE_REPAIR_STALL_MIN, 30),
  // --- Data Directory & Database ---
  dataDir: process.env.DATA_DIR || './data',
  dbPath: process.env.DB_PATH || path.join(process.env.DATA_DIR || './data', 'schrodrive.db'),

  // =========================================================================
  // Cloud Storage Mounts
  // =========================================================================

  /** Enable cloud storage mounting via rclone (Mega, Dropbox, GDrive, OneDrive). */
  cloudMountsEnabled: String(process.env.CLOUD_MOUNTS_ENABLED ?? 'false').toLowerCase() === 'true',
  /** Mount cloud storage as read-only (default: true — safer). */
  cloudMountReadOnly: String(process.env.CLOUD_MOUNT_READ_ONLY ?? 'true').toLowerCase() !== 'false',

  // MEGA (fully headless — email + password, no OAuth)
  megaEmail: process.env.MEGA_EMAIL || '',
  megaPassword: process.env.MEGA_PASSWORD || '',

  // Dropbox (OAuth — needs pre-generated token via `rclone authorize "dropbox"`)
  dropboxToken: process.env.DROPBOX_TOKEN || '',
  dropboxClientId: process.env.DROPBOX_CLIENT_ID || '',
  dropboxClientSecret: process.env.DROPBOX_CLIENT_SECRET || '',

  // Google Drive (service account recommended for headless)
  gdriveServiceAccountFile: process.env.GDRIVE_SERVICE_ACCOUNT_FILE || '',
  gdriveToken: process.env.GDRIVE_TOKEN || '',
  gdriveRootFolderId: process.env.GDRIVE_ROOT_FOLDER_ID || '',

  // OneDrive (OAuth — needs pre-generated token via `rclone authorize "onedrive"`)
  onedriveToken: process.env.ONEDRIVE_TOKEN || '',
  onedriveDriveId: process.env.ONEDRIVE_DRIVE_ID || '',
  onedriveDriveType: process.env.ONEDRIVE_DRIVE_TYPE || 'personal',

  // =========================================================================
  // Cloud Link Manager — Public Shared Folder Mounting
  // =========================================================================

  /** Enable the Cloud Link Manager (mounts public shared folder links). */
  cloudLinksEnabled: String(process.env.CLOUD_LINKS_ENABLED ?? 'false').toLowerCase() === 'true',
  /** Path to JSON file containing cloud link configurations. */
  cloudLinksFile: process.env.CLOUD_LINKS_FILE || '/config/cloud_links.json',
  /** Inline JSON array of cloud link configs (fallback if file not found). */
  cloudLinksJson: process.env.CLOUD_LINKS || '',
  /** Google Drive API key (for public folder access — no OAuth needed). */
  gdriveApiKey: process.env.GDRIVE_API_KEY || '',
  /** Port for the Cloud Links WebDAV bridge. */
  cloudLinksBridgePort: asNumber(process.env.CLOUD_LINKS_PORT, 9121),

  // =========================================================================
  // External WebDAV Mounts — Mount third-party WebDAV servers
  // =========================================================================

  /** Enable external WebDAV mounting via rclone. */
  webdavMountsEnabled: String(process.env.WEBDAV_MOUNTS_ENABLED ?? 'false').toLowerCase() === 'true',
  /** Path to JSON file containing WebDAV mount configurations. */
  webdavMountsFile: process.env.WEBDAV_MOUNTS_FILE || '/config/webdav.json',
  /** Inline JSON array of WebDAV mount configs (fallback if file not found). */
  webdavMountsJson: process.env.WEBDAV_MOUNTS || '',
};

export function requireEnv(...keys: (keyof typeof config)[]) {
    const missing = keys.filter((k) => !String(config[k] || "").trim());
    if (missing.length) {
        throw new Error(
            `Missing required configuration: ${missing.join(", ")}. Set environment variables accordingly.`
        );
    }
}

export function providersSet(): Set<string> {
  return new Set((config.providers || []).map((s) => s.toLowerCase()));
}
