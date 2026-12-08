'use client';

import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import GradientText from '@/components/ui/GradientText';
import AnimatedSection, { AnimatedChild } from '@/components/ui/AnimatedSection';

import NewsletterSignup from '@/components/ui/NewsletterSignup';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

type ChangeCategory = 'Added' | 'Changed' | 'Fixed' | 'Performance';

interface ChangeEntry {
  category: ChangeCategory;
  text: string;
}

interface VersionEntry {
  version: string;
  date: string;
  emoji?: string;
  tagline?: string;
  changes: ChangeEntry[];
}

type Product = 'core' | 'media-manager';

/* ------------------------------------------------------------------ */
/*  Changelog Data (from real CHANGELOG.md files)                      */
/* ------------------------------------------------------------------ */

const coreChangelog: VersionEntry[] = [
  {
    version: 'v0.14.7',
    date: '2026-12-08',
    emoji: '🛰️',
    tagline: 'new debrid files reach Tachyon in seconds',
    changes: [
      { category: 'Added', text: 'Optional file events for Tachyon: torrents that appear or disappear on a provider are posted to TACHYON_EVENTS_URL (batched, retried), so Tachyon can show and play them without a scan' },
    ],
  },
  {
    version: 'v0.14.6',
    date: '2026-12-08',
    emoji: '🧭',
    tagline: 'the analysis backfill keeps going when Plex is busy',
    changes: [
      { category: 'Fixed', text: 'Requests still queued in Plex count as queued, not failed, so a busy Plex no longer pauses the backfill for 15 minutes; failures are logged with their reason' },
    ],
  },
  {
    version: 'v0.14.5',
    date: '2026-12-08',
    emoji: '⚡',
    tagline: 'the analysis backfill is about ten times faster',
    changes: [
      { category: 'Changed', text: 'SchroDrive reads the parts of each file Plex\'s analysis needs (start, middle, end) into the cache first, several at once, so Plex analyses from local disk in 2–5 s instead of 20–30 s and no longer hits its 30-second limit' },
    ],
  },
  {
    version: 'v0.14.4',
    date: '2026-12-08',
    emoji: '🔬',
    tagline: 'titles Plex never analysed start faster',
    changes: [
      { category: 'Added', text: 'Plex analysis backfill: everything Plex never analysed (no running time or codecs) is analysed in the background, so Play no longer waits for Plex to analyse it first, running times show and Tunarr can schedule it (PLEX_ANALYZE_BACKFILL)' },
      { category: 'Fixed', text: 'A mount that takes minutes to start (rclone reading a big cache) is no longer killed by the health monitor and restarted forever' },
    ],
  },
  {
    version: 'v0.14.3',
    date: '2026-12-08',
    emoji: '🏎️',
    tagline: 'browsing a busy WebDAV library is fast again',
    changes: [
      { category: 'Fixed', text: 'Removed the 8-connection cap on WebDAV mounts: it made folder lookups wait 15–37 s behind open streams. Retrying refused requests keeps busy servers from causing "not found"' },
    ],
  },
  {
    version: 'v0.14.2',
    date: '2026-12-08',
    emoji: '🚦',
    tagline: 'busy WebDAV servers no longer cause "not found"',
    changes: [
      { category: 'Fixed', text: 'External WebDAV mounts keep at most 8 requests open and retry a "429 Too Many Requests" up to 10 times, so a busy server no longer makes Plex think files are missing' },
    ],
  },
  {
    version: 'v0.14.1',
    date: '2026-12-08',
    emoji: '🧘',
    tagline: 'steadier background work, faster starts for big files',
    changes: [
      { category: 'Added', text: 'Recovery checks for unavailable items every six hours, and the Health page shows how many there are' },
      { category: 'Added', text: 'Doctor reports TorBox downloads stuck for days' },
      { category: 'Performance', text: 'Warm-ups cache about 30 seconds of each title, sized by bitrate, so 4K remuxes start smoothly' },
      { category: 'Performance', text: 'The WebDAV refresher re-reads four folders at once' },
      { category: 'Fixed', text: 'Background pollers no longer pile up behind a slow provider; pre-warm reads time out and use less memory' },
    ],
  },
  {
    version: 'v0.14.0',
    date: '2026-12-08',
    emoji: '🍿',
    tagline: 'pick anything and press Play',
    changes: [
      { category: 'Added', text: 'Every title starts fast: the start of every movie and each show\'s first episode is cached in the background (CACHE_PREWARM)' },
      { category: 'Added', text: 'Warm-up covers every Plex user: owner, Home profiles and shared friends, plus the next episode' },
      { category: 'Added', text: 'Self-checking playback: random titles are test-read and broken files sent to Plex to rescan' },
      { category: 'Added', text: 'schrodrive doctor, a Health page, playback settings in the GUI, and an update guard that holds Watchtower while someone is watching' },
      { category: 'Added', text: 'Daily database backups with automatic recovery from a damaged database' },
      { category: 'Fixed', text: 'Recovery rescans only the folders Plex marks unavailable instead of whole libraries; restarts and reboots no longer mark the library unavailable' },
      { category: 'Fixed', text: 'Real-Debrid season packs served as one .rar are detected and hidden instead of failing on Play' },
      { category: 'Fixed', text: 'Show packs named like movies (American Dad!, BoJack Horseman) are listed as shows with every episode' },
      { category: 'Fixed', text: 'Dead download links are replaced, titles are no longer added twice, and TorBox lists all torrents' },
      { category: 'Performance', text: 'TorBox requests every 300 ms instead of 5 s; organizer lookups cached; database no longer grows without limit' },
      { category: 'Fixed', text: 'Security: the config API no longer returns keys in plain text or answers every website' },
    ],
  },
  {
    version: 'v0.13.0',
    date: '2026-12-07',
    emoji: '⚡',
    tagline: 'faster, self-healing mounts',
    changes: [
      { category: 'Added', text: 'Cache warm-up: titles in Plex On Deck and the newest movies and episodes start instantly from the local cache' },
      { category: 'Added', text: 'Plex is asked to rescan after a mount outage, so files it marked unavailable come back' },
      { category: 'Added', text: 'MOUNT_CACHE_DIR to keep the file cache on a bigger disk' },
      { category: 'Changed', text: 'Faster debrid reads, a persistent file cache and current rclone (v1.76)' },
      { category: 'Fixed', text: 'Remounts keep their settings, and unavailable files no longer corrupt mount reads' },
    ],
  },
  {
    version: 'v0.12.3',
    date: '2026-12-07',
    emoji: '🛟',
    tagline: 'dead scanner safety, Real-Debrid playback under rate limits',
    changes: [
      { category: 'Fixed', text: 'Dead scanner no longer removes healthy torrents: TorBox progress, rate limits and slow downloads are handled correctly' },
      { category: 'Fixed', text: 'A torrent with failing links is only deleted after a replacement has been added' },
      { category: 'Fixed', text: 'Real-Debrid files stay playable while file listing is rate limited' },
    ],
  },
  {
    version: 'v0.12.2',
    date: '2026-12-07',
    emoji: '🔧',
    tagline: 'debrid mount fix, external WebDAV and cloud-links reliability',
    changes: [
      { category: 'Fixed', text: 'Debrid mounts start again: rclone remote control is no longer combined with daemon mode' },
      { category: 'Fixed', text: 'External WebDAV and cloud-links mount without a debrid provider; WebDAV connection and remount handling is more reliable' },
      { category: 'Fixed', text: 'Cloud-links folders no longer appear empty on first access' },
    ],
  },
  {
    version: 'v0.12.1',
    date: '2026-10-13',
    emoji: '🛡️',
    tagline: 'reconciliation follow-ups, provider mount state, mount guard hardening',
    changes: [
      { category: 'Fixed', text: 'Configured backup providers stay inactive; external mounts report active status correctly' },
      { category: 'Fixed', text: 'Disposable staging links cleaned after removal; filename-mode symlinks reconciled instead of duplicated' },
      { category: 'Fixed', text: 'Persisted GUI settings hydrated at startup; reconciliation auto-enables when Arr is configured' },
      { category: 'Fixed', text: 'FUSE reconciliation no longer blocks on realpath() I/O for provider-backed paths' },
      { category: 'Fixed', text: 'Mount readiness guard fails closed on platforms without a mount table (macOS) instead of reporting any readable directory ready' },
    ],
  },
  {
    version: 'v0.12.0',
    date: '2026-10-10',
    emoji: '✨',
    tagline: 'provider reconciliation, organizer filename modes, settings hardening',
    changes: [
      { category: 'Added', text: 'Provider reconciliation into Arr libraries — newly added provider media is reconciled into Sonarr/Radarr with capability detection and settings UI' },
      { category: 'Added', text: 'Organizer original release filenames — new organizerFilenameMode (canonical default, original opt-in) preserves source basenames' },
      { category: 'Added', text: 'AllDebrid + Premiumize credential keys with legacy AD_*/PM_* aliases for runtime env and persisted dotenv' },
      { category: 'Fixed', text: 'Colliding media versions preserved (versioned alternate in canonical mode, keep-existing in original mode); categories as lazy destinations' },
      { category: 'Fixed', text: 'Canonical Seerr keys persisted, Seerr URL normalization, container-vs-dotenv provenance, mount readiness guard, dotenv survives container recreation, persisted TMDb fallback, stable Arr symlinks' },
      { category: 'Fixed', text: 'Docker context reduced with layer-cache reuse; container exits when backend exits so restart policy can act' },
      { category: 'Fixed', text: 'SSRF defense-in-depth on torrent URL fetch — normalized URL with redirects disabled' },
    ],
  },
  {
    version: 'v0.11.5',
    date: '2026-09-23',
    emoji: '🌐',
    tagline: 'schrodrive.org landing + live contributors',
    changes: [
      { category: 'Added', text: 'Landing site for schrodrive.org on Cloudflare Workers via opennextjs/cloudflare with live contributors page at /contributors' },
      { category: 'Fixed', text: 'Landing env vars now mirror src/core/config.ts exactly — corrected PORT, PROVIDERS, ADD_STRATEGY, MOUNT_BASE, etc., and marked Media Manager as Coming Soon' },
      { category: 'Added', text: 'Live version badge on homepage now fetches api.github.com/repos/.../releases/latest instead of hardcoded v0.11.2' },
      { category: 'Fixed', text: 'PikPak now shows Community Tested (teal) instead of Untested to reflect community testing' },
      { category: 'Added', text: 'SEO: next-sitemap, robots.txt, llms.txt, JSON-LD SoftwareApplication + 12 FAQs, www → apex 308, sitemap now committed' },
      { category: 'Fixed', text: 'Favicon now uses README logo (assets/logo.png) via app/icon.png and proper 32×32 favicon.ico' },
    ],
  },
  {
    version: 'v0.11.4',
    date: '2026-09-22',
    emoji: '🔒',
    tagline: 'arr-bridge persistence, mount defaults, organizer review',
    changes: [
      { category: 'Fixed', text: 'qBittorrent categories lost on restart — arr_categories now persisted in SQLite and restored on handleCategories (#78)' },
      { category: 'Fixed', text: 'Tracked torrents lost on restart — arr_tracked_torrents persisted as state_json and restored on startArrBridge (#79)' },
      { category: 'Fixed', text: 'Nested multi-file staging collisions — scanDirRecursive now returns path.relative and creates parent dirs (#80)' },
      { category: 'Fixed', text: 'Mount cache defaults masked — MOUNT_OPTIONS default changed to "" so individual MOUNT_* are effective (#81)' },
      { category: 'Added', text: 'Organizer identity review workflow — structured mediaParser + organizer_reviews tables and /api/organizer/review dashboard (#82)' },
    ],
  },
  {
    version: 'v0.11.3',
    date: '2026-09-21',
    emoji: '🔒',
    tagline: 'DB scrub, shared base32, CI guards',
    changes: [
      { category: 'Fixed', text: 'Runtime databases (data/tokens.db) were committed — scrubbed from history via filter-branch, added to .gitignore, added guard.yml to fail PRs that add *.db' },
      { category: 'Fixed', text: 'Base32 infohash handling used Buffer.from(..., base64) — extracted single base32ToHex to core/utils' },
      { category: 'Fixed', text: 'IPv6 SSRF bypass — assertPublicHttpUrl now handles Bun vs Node hostname brackets' },
      { category: 'Fixed', text: '*arr bridge flakiness under bun test --parallel — added Map<port,Server> and per-suite tmpDir dbPath isolation' },
      { category: 'Added', text: 'CONTRIBUTING.md and CONTRIBUTORS.md with live commit counts, plus scripts/fix-stale-history.sh' },
    ],
  },
  {
    version: 'v0.11.2',
    date: '2026-08-15',
    emoji: '🔒',
    tagline: 'Multi-arch release images, CodeQL security review',
    changes: [
      { category: 'Fixed', text: 'Release Docker images (version tags) were amd64-only — every tagged release shipped only a linux/amd64 manifest despite :latest being multi-arch. Release builds now produce both linux/amd64 and linux/arm64' },
      { category: 'Fixed', text: 'SSRF protection on .torrent URL fetching — URLs sourced from Prowlarr/Jackett search results are now validated to reject internal/private addresses before the server fetches them' },
      { category: 'Fixed', text: 'Google Drive API query injection in the cloud link mount adapter — folder/file names are now correctly escaped' },
      { category: 'Fixed', text: 'Incomplete URL scheme validation in the directory-listing scraper — data: and vbscript: links are now blocked alongside javascript:' },
      { category: 'Fixed', text: 'ReDoS-prone regex in the Prowlarr/Jackett TMDB-suffix cleanup — search query length is now bounded before regex processing' },
      { category: 'Added', text: 'Regression test suite for the SSRF guard and Drive query escaping' },
    ],
  },
  {
    version: 'v0.11.1',
    date: '2026-08-15',
    emoji: '🐛',
    tagline: '*arr bridge startup fix, dependency security bump, test infrastructure',
    changes: [
      { category: 'Fixed', text: 'The *arr bridge (fake qBittorrent API) failed to start under Express 5 — a dropped wildcard-route syntax left the bridge unbound on its port, so Radarr/Sonarr got connection-refused on 8282' },
      { category: 'Changed', text: 'next.js bumped to patch several high/moderate severity security advisories (App Router DoS, middleware/proxy bypass, SSRF in rewrites and Server Actions)' },
      { category: 'Added', text: 'New unit/e2e/regression test suite (bun:test) plus a GitHub Actions CI pipeline and pre-commit hook running typecheck + tests on every change' },
    ],
  },
  {
    version: 'v0.11.0',
    date: '2026-06-14',
    emoji: '🔄',
    tagline: 'Seerr (Overseerr + Jellyseerr merger) support, codebase deduplication',
    changes: [
      { category: 'Added', text: 'Seerr support — the merged successor to Overseerr + Jellyseerr, sharing the same API. New SEERR_URL/SEERR_API_KEY/SEERR_AUTH env vars take priority, with full backward compatibility for existing OVERSEERR_*/JELLYSEERR_* configs' },
      { category: 'Added', text: '/health endpoint now reports cloud-link pre-warm status (cloudLinksPreWarm) so deploy scripts can gate Plex start on cache readiness' },
      { category: 'Changed', text: 'Removed 600+ lines of duplicated code across 34 files via shared utility modules' },
      { category: 'Changed', text: 'Plex integration simplified — dropped the Docker-socket-dependent auto-start hack in favour of a simple reachability check' },
    ],
  },
  {
    version: 'v0.10.0',
    date: '2026-06-14',
    emoji: '🌐',
    tagline: 'External WebDAV mounts, Plex auto-start safety, 429 spam fixes',
    changes: [
      { category: 'Added', text: 'External WebDAV mount support — mount third-party WebDAV servers (NAS shares, media servers) as read-only FUSE filesystems via rclone, configured via webdav.json or WEBDAV_MOUNTS env var' },
      { category: 'Added', text: 'Organiser skip flag for WebDAV mounts — skipOrganiser: true (default) excludes pre-sorted content from organiser scans' },
      { category: 'Added', text: 'Post-pre-warm Plex scan trigger — triggers Plex library scan after PROPFIND cache pre-warm completes' },
      { category: 'Added', text: 'Zero-block Plex architecture — never-block PROPFIND with deferred FUSE mount, breadth-first pre-warm traversal' },
      { category: 'Fixed', text: 'Rate-limit background refresh queue to suppress 429 log spam during pre-warm' },
      { category: 'Fixed', text: 'Added rclone retry limits (--retries 1 --low-level-retries 3) to prevent D-state kernel hangs from 503 retry loops' },
      { category: 'Fixed', text: 'Disk cache OOM fix — reduced MAX_DISK_CACHE_SIZE from 3000 to 500 to prevent OOM on serialisation for large directories' },
      { category: 'Performance', text: 'Two-phase pre-warm — signal bridge ready after depth-1 scan, full crawl continues in background' },
    ],
  },
  {
    version: 'v0.9.0',
    date: '2026-06-07',
    emoji: '🌐',
    tagline: '11-provider debrid ecosystem — the most provider support of any debrid automation tool',
    changes: [
      { category: 'Added', text: '7 new debrid providers (11 total): Debrid-Link, Deepbrid, Offcloud, Put.io, MegaDebrid, Seedr, PikPak — each with full interface implementation' },
      { category: 'Added', text: 'WebDAV bridge ports for all 7 new providers (9119–9127)' },
      { category: 'Added', text: 'Download token rotation support for all 11 providers' },
      { category: 'Changed', text: 'AllDebrid status updated from Untested to In-testing with live accounts' },
    ],
  },
  {
    version: 'v0.8.0',
    date: '2026-06-07',
    emoji: '🎬',
    tagline: 'Native *arr bridge',
    changes: [
      { category: 'Added', text: 'Native Radarr/Sonarr integration via built-in fake qBittorrent Web API v2 bridge — replaces Decypharr, RDT-Client, and other bridge tools' },
      { category: 'Added', text: 'Zero external containers — full torrent lifecycle: receives magnet → submits to debrid → polls status → detects on mount → creates symlinks → reports completion' },
      { category: 'Added', text: 'Dual pipeline support: Overseerr → SchröDrive (direct) AND Overseerr → Radarr/Sonarr → SchröDrive (bridge) simultaneously' },
      { category: 'Changed', text: 'README: Added comprehensive *arr bridge documentation with architecture diagrams and comparison table' },
    ],
  },
  {
    version: 'v0.7.0',
    date: '2026-06-06',
    emoji: '🚀',
    tagline: '.torrent file support, cloud storage mounts, STRM short-codes',
    changes: [
      { category: 'Added', text: '.torrent file support — indexer results that return .torrent URLs are no longer discarded, implemented across all 11 providers' },
      { category: 'Added', text: 'Cloud storage virtual mounts: Mega, Google Drive, Dropbox, OneDrive via rclone combine backend' },
      { category: 'Added', text: 'STRM short-code service: stable 16-char codes that 302 redirect to ephemeral CDN URLs with 7-day TTL' },
      { category: 'Added', text: 'Error video fallback: 10-second black MP4 served when download URLs are broken, preventing media player hangs' },
      { category: 'Added', text: 'Anime output category: organiser now outputs anime to Anime/ instead of lumping into TV/' },
      { category: 'Added', text: 'Cloud Link Manager: mount public shared folder links (Mega, GDrive, Dropbox) as FUSE directories' },
      { category: 'Added', text: 'HTTP directory listing adapter: mount any open directory (Nginx autoindex, Apache mod_autoindex)' },
      { category: 'Fixed', text: 'TV season packs classified as movies — added season-only pack detection patterns' },
    ],
  },
  {
    version: 'v0.6.0',
    date: '2026-06-06',
    emoji: '🧬',
    tagline: 'Mount stability, persistent deduplication, Zurg-style mounts',
    changes: [
      { category: 'Added', text: 'Zurg-style organised mounts: WebDAV bridge presents virtual __all__/, anime/, shows/, movies/ directories' },
      { category: 'Added', text: 'Jellyseerr support: JELLYSEERR_URL, JELLYSEERR_API_KEY, JELLYSEERR_AUTH as drop-in Overseerr replacements' },
      { category: 'Added', text: 'Persistent Overseerr processed state and known_magnets in SQLite — survives container restarts' },
      { category: 'Fixed', text: 'Mount health monitor: removed 502/503 from fatal error patterns — they are intentional for dead torrents and were causing unnecessary remounts during Plex streams' },
      { category: 'Fixed', text: 'Repeated torrent re-adding: in-memory processed Set lost on restart now persisted to SQLite, plus infohash-based deduplication' },
    ],
  },
  {
    version: 'v0.5.0 – v0.5.3',
    date: '2026-06-06',
    emoji: '🔑',
    tagline: 'Multi-token download rotation + self-healing',
    changes: [
      { category: 'Added', text: 'Multi-token download rotation: provider-agnostic token rotation inspired by Zurg, rotating on HTTP 503 bandwidth limits across all 11 providers' },
      { category: 'Added', text: 'Unified media server stream detection: pauses background loops during active Plex, Jellyfin, and Emby streams' },
      { category: 'Added', text: 'FUSE mount self-healing and port probing: auto-detects stale mounts, scans up to 20 sequential ports if WebDAV port is blocked' },
      { category: 'Added', text: 'Graceful FUSE unmounting on shutdown (SIGTERM/SIGINT) and auto-updater exits — prevents orphaned rclone processes' },
      { category: 'Fixed', text: 'RealDebrid repair robustness: propagation delays and automatic 404 retry loops when re-adding magnets' },
      { category: 'Fixed', text: 'Mount service: EEXIST crash on startup with stale FUSE mount points from previous crashes' },
      { category: 'Fixed', text: 'Rate limiter: recordSuccess() no longer clears active backoffs prematurely' },
    ],
  },
  {
    version: 'v0.4.0',
    date: '2026-06-06',
    emoji: '🗄️',
    tagline: 'SQLite persistence + Stremio addon + 11-provider repair',
    changes: [
      { category: 'Added', text: 'SQLite persistence layer with WAL journalling, 5 tables, graceful degradation, and daily pruning' },
      { category: 'Added', text: 'Stremio addon server: SchröDrive exposes itself as an installable Stremio addon for searching and streaming' },
      { category: 'Added', text: 'Torrent repair on all 11 providers (TorBox, RealDebrid, AllDebrid, Premiumize, Debrid-Link, Deepbrid, Offcloud, Put.io, MegaDebrid, Seedr, PikPak) with 3-phase repair cycle' },
      { category: 'Changed', text: 'Blacklist auto-migration from /tmp to ./data with SQLite backup and recovery' },
    ],
  },
  {
    version: 'v0.3.0',
    date: '2026-06-06',
    emoji: '🏆',
    tagline: 'Feature parity — zero gaps vs competitors',
    changes: [
      { category: 'Added', text: 'Trakt, Mdblist, and Listrr watchlist integrations — 6 total watchlist sources' },
      { category: 'Added', text: 'Torrentio, Comet, Zilean, and Mediafusion scrapers with shared Stremio helpers' },
      { category: 'Added', text: 'Unified search layer: searchAll() merges indexer + scraper results with deduplication and SCRAPER_MODE config' },
      { category: 'Added', text: '3-phase torrent repair: same-provider → cross-provider → delete + blacklist + replacement search' },
      { category: 'Added', text: 'Pre-emptive repair: detects stalling torrents (stuck >30min) and repairs before they die' },
    ],
  },
  {
    version: 'v0.2.0',
    date: '2026-06-06',
    emoji: '🚀',
    tagline: 'Major release — replaces PD Zurg + TorBox Media Center',
    changes: [
      { category: 'Added', text: 'Plex, Jellyfin, and Emby watchlist integration with unified poller and library refresh' },
      { category: 'Added', text: 'Dynamic per-endpoint rate limit learning with adaptive delays, persisted to JSON' },
      { category: 'Added', text: 'Infringing content blocklist with JSON-backed storage, pattern matching, and provider attribution' },
      { category: 'Added', text: 'AllDebrid and Premiumize provider implementations with full DebridProvider interface' },
      { category: 'Added', text: 'Persistent torrent blacklist and dead torrent auto-lifecycle (10 failures → delete → blacklist → replace)' },
      { category: 'Changed', text: 'Runtime migrated from Node.js to Bun — Dockerfile, lockfiles, and all scripts updated' },
      { category: 'Changed', text: 'Full code documentation overhaul with JSDoc across 6 core files' },
    ],
  },
];

const mediaManagerChangelog: VersionEntry[] = [
  {
    version: 'Unreleased',
    date: 'In Development',
    changes: [
      { category: 'Changed', text: 'Repository cleanup: untracked deployment scripts and environment configs to keep local customisations private, purged from git history' },
      { category: 'Fixed', text: 'Container restart loop and FUSE lockups: unmount FUSE paths unconditionally on startup (Phase 0), 3-second delay on shutdown for rclone daemon cleanup' },
      { category: 'Fixed', text: 'Mermaid syntax rendering error in README by quoting edge labels containing parentheses' },
    ],
  },
  {
    version: 'Post-v0.1.0',
    date: '2026-06-03+',
    tagline: 'Rapid iteration after initial release',
    changes: [
      { category: 'Fixed', text: 'Critical: 48GB memory leak — findOrCreateMediaItem queried ALL media_items for EVERY file (39,877 times). Replaced with in-memory Map. Memory usage: ~48GB → ~2MB' },
      { category: 'Fixed', text: 'Critical: Reconciler event loop blocking — wrapped 39,877-file reconciliation in SQLite transactions (batches of 500). Completion: ~20 minutes → ~5 seconds' },
      { category: 'Fixed', text: 'Poster enrichment never running — now deferred 5s, processes 100 items at a time, yields every 10 items' },
      { category: 'Added', text: 'Plex Library page: browse by section, navigate show → season → episodes with poster art and one-click "Preserve All"' },
      { category: 'Added', text: 'Plex poster proxy: server-side image proxying so token is never exposed to client' },
      { category: 'Added', text: 'Light/dark theme support with system preference tracking, localStorage persistence, and anti-FOUC inline script' },
      { category: 'Added', text: 'Cloud SSE streaming browser: progressive file loading with EventSource for large cloud directories' },
      { category: 'Added', text: 'Unmatched Media page: browse unmatched items, search Plex, manually match with confirmation UI' },
      { category: 'Added', text: 'Preservation suggestions fallback: when Tautulli unavailable, suggests cloud-only items with most episodes or largest files' },
      { category: 'Performance', text: 'Cloud scanners no longer call stat() on FUSE mounts — eliminated event loop blocking causing ALL API endpoints to timeout' },
      { category: 'Performance', text: 'Media list and unmatched endpoints use batch IN() queries instead of N+1 per-item SELECTs' },
      { category: 'Performance', text: 'Added missing FK indexes to prevent full table scans on JOINs' },
    ],
  },
  {
    version: 'v0.1.0',
    date: '2026-06-03',
    tagline: 'Initial release',
    changes: [
      { category: 'Added', text: 'Initial project scaffolding with Bun monorepo (backend + frontend)' },
      { category: 'Added', text: 'Docker multi-stage build with FFmpeg, MKVToolNix, and NVIDIA support' },
      { category: 'Added', text: 'SQLite database with 10 tables (media_items, media_sources, file_probes, encode_jobs, and more)' },
      { category: 'Added', text: 'Hono API server with 15+ route groups' },
      { category: 'Added', text: 'FFmpeg encoding pipeline with CPU (x265) and NVIDIA (hevc_nvenc) support' },
      { category: 'Added', text: 'HDR10 metadata preservation during encoding' },
      { category: 'Added', text: 'Queue workers for encoding, downloads, and imports' },
      { category: 'Added', text: 'React 19 + Vite + ShadCN/ui frontend with Overseerr-inspired dark mode UI' },
      { category: 'Added', text: 'SSE for real-time updates, full audit logging, and environment-based configuration' },
    ],
  },
];

/* ------------------------------------------------------------------ */
/*  Colour + Category Helpers                                          */
/* ------------------------------------------------------------------ */

const categoryConfig: Record<ChangeCategory, { colour: string; bgColour: string; borderColour: string }> = {
  Added: {
    colour: 'text-emerald-400',
    bgColour: 'bg-emerald-500/10',
    borderColour: 'border-emerald-500/20',
  },
  Changed: {
    colour: 'text-blue-400',
    bgColour: 'bg-blue-500/10',
    borderColour: 'border-blue-500/20',
  },
  Fixed: {
    colour: 'text-amber-400',
    bgColour: 'bg-amber-500/10',
    borderColour: 'border-amber-500/20',
  },
  Performance: {
    colour: 'text-purple-400',
    bgColour: 'bg-purple-500/10',
    borderColour: 'border-purple-500/20',
  },
};

/* ------------------------------------------------------------------ */
/*  Components                                                         */
/* ------------------------------------------------------------------ */

function CategoryBadge({ category }: { category: ChangeCategory }) {
  const config = categoryConfig[category];
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium ${config.colour} ${config.bgColour} border ${config.borderColour}`}
    >
      {category}
    </span>
  );
}

function TimelineCard({ entry, index }: { entry: VersionEntry; index: number }) {
  return (
    <motion.div
      className="relative pl-8 md:pl-12 pb-12 last:pb-0"
      initial={{ opacity: 0, x: -20 }}
      whileInView={{ opacity: 1, x: 0 }}
      viewport={{ once: true, margin: '-50px' }}
      transition={{ duration: 0.5, delay: index * 0.05, ease: [0.22, 1, 0.36, 1] as const }}
    >
      {/* Timeline dot */}
      <div className="absolute left-0 top-0 flex items-center justify-center">
        <div className="h-3 w-3 rounded-full bg-gradient-to-r from-purple-500 to-blue-500 ring-4 ring-[#030014]" />
      </div>

      {/* Card */}
      <div className="rounded-2xl backdrop-blur-xl bg-white/[0.03] border border-white/10 p-6 hover:bg-white/[0.06] transition-colors duration-300">
        {/* Header */}
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-sm font-bold bg-gradient-to-r from-purple-500/20 via-blue-500/20 to-pink-500/20 text-white border border-purple-500/30">
            {entry.emoji && <span>{entry.emoji}</span>}
            {entry.version}
          </span>
          <span className="text-sm text-white/40">{entry.date}</span>
        </div>

        {entry.tagline && (
          <p className="text-sm text-white/50 italic mb-4">{entry.tagline}</p>
        )}

        {/* Changes */}
        <div className="space-y-2.5">
          {entry.changes.map((change, i) => (
            <motion.div
              key={i}
              className="flex gap-3 items-start"
              initial={{ opacity: 0, y: 8 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.3, delay: i * 0.03 }}
            >
              <CategoryBadge category={change.category} />
              <p className="text-sm text-white/60 leading-relaxed flex-1">
                {change.text}
              </p>
            </motion.div>
          ))}
        </div>
      </div>
    </motion.div>
  );
}

/* ------------------------------------------------------------------ */
/*  Page                                                               */
/* ------------------------------------------------------------------ */

export default function ChangelogPage() {
  const [activeTab, setActiveTab] = useState<Product>('core');

  const tabs: { key: Product; label: string }[] = [
    { key: 'core', label: 'SchröDrive Core' },
    { key: 'media-manager', label: 'Media Manager' },
  ];

  const activeData = activeTab === 'core' ? coreChangelog : mediaManagerChangelog;

  return (
    <div className="min-h-screen bg-[#030014] text-white">

      {/* Hero */}
      <section className="relative pt-32 pb-16 px-4 text-center overflow-hidden">
        {/* Background glow */}
        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[600px] h-[400px] bg-purple-600/10 rounded-full blur-3xl pointer-events-none" />

        <AnimatedSection className="mx-auto max-w-3xl relative z-10">
          <AnimatedChild>
            <GradientText as="h1" className="text-4xl sm:text-5xl md:text-6xl font-bold tracking-tight">
              Changelog
            </GradientText>
          </AnimatedChild>
          <AnimatedChild>
            <p className="mt-4 text-lg text-white/50 max-w-xl mx-auto">
              Track every improvement, fix, and feature across the Schrödinger&apos;s Copy stack.
            </p>
          </AnimatedChild>
        </AnimatedSection>
      </section>

      {/* Tabs */}
      <section className="px-4 mb-12">
        <div className="mx-auto max-w-3xl flex justify-center">
          <div className="inline-flex rounded-xl bg-white/5 border border-white/10 p-1">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`relative px-5 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 cursor-pointer ${
                  activeTab === tab.key
                    ? 'text-white'
                    : 'text-white/50 hover:text-white/70'
                }`}
              >
                {activeTab === tab.key && (
                  <motion.div
                    className="absolute inset-0 rounded-lg bg-gradient-to-r from-purple-600/30 to-blue-600/30 border border-purple-500/20"
                    layoutId="activeTab"
                    transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Timeline */}
      <section className="px-4 pb-24">
        <div className="mx-auto max-w-3xl relative">
          {/* Vertical timeline line */}
          <div className="absolute left-[5px] top-0 bottom-0 w-px bg-gradient-to-b from-purple-500/50 via-blue-500/30 to-transparent" />

          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              transition={{ duration: 0.3 }}
            >
              {activeData.map((entry, i) => (
                <TimelineCard key={entry.version} entry={entry} index={i} />
              ))}
            </motion.div>
          </AnimatePresence>
        </div>
      </section>

      {/* Newsletter CTA */}
      <section className="px-4 pb-24">
        <div className="mx-auto max-w-xl">
          <NewsletterSignup />
        </div>
      </section>
    </div>
  );
}
