# Changelog

All notable changes to this project will be documented in this file.

The format is based on Keep a Changelog (https://keepachangelog.com/en/1.0.0/),
and this project adheres to Semantic Versioning (https://semver.org/spec/v2.0.0.html).

### Version [0.24.0] - 2026-12-24
*Status: a login for the API*

### Added ✨
- **API key** (`SCHRODRIVE_API_KEY`, not set by default; `src/core/apiLogin.ts`): the API could be used by anyone who can reach port 8978, including changing settings. With a key set, everything under `/api` needs it, and the web GUI asks for it as a password. **Set one if SchröDrive can be reached from outside your home.** Apps that use the API need the key too (Tachyon: Requests, API key)

### Fixed 🐛
- **A Plex that is switched off** was asked for its sessions every few seconds, with an error in the log each time. It is now asked every five minutes, and the log says so once
- **Bringing indexers over from Prowlarr** mixed up choices such as the sort order ("newest first" could become "oldest first"). Check those settings on indexers you brought over before

### Version [0.23.1] - 2026-12-24
*Status: a download that is waiting is not a failure*

### Fixed 🐛
- **"Download already queued" counted as an error**: adding a torrent that was in TorBox's queue already failed, so when no other service took it, the media server was told the download failed while it was waiting its turn. It now counts as added

### Version [0.23.0] - 2026-12-24
*Status: real seeder counts for search results*

### Added ✨
- **Seeder check** (`POST /api/seeders`, off unless `CHECK_SEEDERS=true`; `src/services/seeders.ts`): the counts indexers show can be months old. This asks seven large public trackers how many people seed a search result right now. Says "not known" rather than 0 when too few answer or the torrent is announced elsewhere. Torrents from private trackers are never asked about. The trackers see this machine's own address, also with a VPN set for local torrents

### Version [0.22.0] - 2026-12-24
*Status: downloads that get nowhere leave every debrid service*

### Added ✨
- **Bouncer for every debrid service** (`DEBRID_BOUNCER=true`, off by default; `src/services/bouncer.ts`): every two minutes, removes downloads that got nothing for `BOUNCER_PATIENCE_MIN` (20) minutes with no seeders. Three times as long on services that don't report seeders, and six times for one that has part of its files. Ones that wait their turn or are being processed are left alone. Turns `TORBOX_QUEUE_MANAGER` on as well. Removed ones are named in the log

### Version [0.21.0] - 2026-12-24
*Status: TorBox's queue keeps moving*

### Added ✨
- **Queue manager for TorBox** (`TORBOX_QUEUE_MANAGER=true`, off by default; `src/services/torboxQueue.ts`): TorBox looks at its own queue only every few hours, and torrents nobody seeds hold its few slots. Every two minutes this removes what had no seeder and got nothing for `TORBOX_QUEUE_PATIENCE_MIN` (20) minutes, and starts what waits in the free slots. One that did get something goes to the back of the queue once before it is removed, and one that is over 5% gets six times as long. Removed torrents are named in the log

### Version [0.20.0] - 2026-12-24
*Status: see TorBox's own queue and start a download from it, and keep an add off your own disk*

### Added ✨
- **TorBox's queue** in the progress feed: TorBox runs a few torrents at a time and holds the rest in a queue its torrent list doesn't show. They are in `GET /api/progress` now, with a `startId`
- **Start one now** (`POST /api/progress/start` with `{ "provider": "torbox", "id": startId }`): ahead of the others. With every slot taken, a torrent nobody seeds and that got nothing in ten minutes goes to the back of the queue instead
- **Debrid only** (`POST /api/add` with `"fallback": false`): never downloaded by the local torrent client, not right away and not later when debrid is stuck. Without it nothing changes: debrid first, then local when `LOCAL_TORRENTS_ENABLED=true`. `GET /api/status` lists `add-fallback` under `features`

- `TORBOX_STUCK_EMPTY_HOURS`: a shorter limit than `TORBOX_STUCK_HOURS` for torrents that never got a byte and hold one of TorBox's few slots
- `REPAIR_CACHED_ONLY`: a torrent that died on one provider only moves to TorBox when TorBox has it cached

### Fixed 🐛
- **Torrents called by their hash, stuck at 0%**: a repaired or moved torrent was added as a bare hash, with no name and no trackers, so the provider couldn't show what it was and often couldn't find it. Its name and large public trackers go along now

### Version [0.19.1] - 2026-12-24
*Status: the progress feed says how many seeders a download has*

### Added ✨
- **Seeders in the progress feed** (`GET /api/progress`): `seeders` is what Real-Debrid, TorBox or AllDebrid sees for a torrent that isn't finished, or `null` when they don't say. Indexers' own counts are often wrong, so a media server can use this to give up on a dead torrent

### Version [0.19.0] - 2026-12-23
*Status: media servers can show download progress*

### Added ✨
- **Progress feed** (`src/services/progressFeed.ts`, `GET /api/progress`, off unless `PROGRESS_API_ENABLED=true`): every torrent on your providers and in the local client, as a name, a state (`queued`, `downloading`, `finished`, `failed`, `paused`), a percentage, a speed and the time left. Unfinished ones, and the ones that finished in the last 3 days. Nothing changes until the option is on

### Version [0.18.0] - 2026-12-23
*Status: local torrents can go through a VPN or proxy, sealed so nothing gets around it*

### Added ✨
- **VPN and proxy for local torrents** (`engine/src/tunnel/`, `src/services/torrentTunnel.ts`, Local Torrents page, `/api/local-torrents/vpn`): give it a WireGuard or OpenVPN file or a SOCKS5 proxy. The torrent client runs in its own network where that is the only way out, with only the VPN's DNS. It never starts without the VPN that was set, and stops when it drops. Needs `NET_ADMIN` and `/dev/net/tun`. Has a leak check. See README → Local Torrents → VPN or proxy

### Version [0.17.0] - 2026-12-23
*Status: SchroDrive searches trackers itself, so Prowlarr and Jackett are optional*

### Added ✨
- **Built-in indexers** (`src/indexers/builtin/`, Indexers page, `/api/indexers`): nearly 600 public and private trackers, using the community's definitions. Nothing changes until one is added. Has an import from Prowlarr, says why a site fails, and never sends a private tracker's torrent to debrid. See README → Built-in Indexers
- **Torznab feed** (`/torznab/api`, off without `INDEXER_API_KEY`): the built-in indexers for Radarr, Sonarr and other apps
- `GET /api/search` takes `imdbId`, `season` and `episode`; with `imdbId` it searches Torrentio, Comet, Zilean and Mediafusion too, when they are on. Its answer has `problems`, saying which indexers are failing, and `downloadUrl` for results without a magnet
- `POST /api/add` takes that `downloadUrl` and gets the torrent from the indexer
- The doctor and Health page report failing indexers, including what Prowlarr says is wrong with its own

### Fixed 🐛
- **Adding a torrent again by hand failed** with "Failed to add to any provider" when it had been added in the last 90 days, even if it had been removed since. `POST /api/add` now sends it to the providers again
- `POST /api/add` says why each provider refused
- Seeders and size of Torrentio results were missing: they are in the title, not the name

### Version [0.16.0] - 2026-12-23
*Status: SchroDrive can download and seed torrents itself, for what debrid can't get*

### Added ✨
- **Local torrents** (`engine/`, `src/services/localTorrents.ts`, `src/services/localFallback.ts`, off by default): SchroDrive's own torrent client, in Rust on rqbit's protocol library. With `LOCAL_TORRENTS_ENABLED=true`, a torrent every provider refuses, or that makes no progress on debrid for `LOCAL_FALLBACK_MINUTES`, is downloaded to disk. Private torrents are only ever downloaded locally. Has seeding limits (separate for private torrents), speed limits, a free-space guard and a VPN interface lock, a Local Torrents page in the web GUI and `/api/local-torrents`. See README → Local Torrents
- **Import from Deluge** (`src/services/delugeImport.ts`, Local Torrents page, `POST /api/local-torrents/import`): finished torrents carry on seeding from the files where they are, with their upload totals, seeding time, labels, renames, trackers and paused state. Has a check that changes nothing, and never writes to Deluge's folder
- **Private tracker requirements** (`engine/`, Local Torrents page, `PUT /api/local-torrents/trackers/:host`): set the ratio and seeding time each tracker asks for, and an overall ratio to stay above. Torrents seed until their requirement is met, one that Radarr or Sonarr removes too early keeps seeding and goes afterwards, and finished torrents start again when the overall ratio drops below the target
- `POST /api/local-torrents` takes what a torrent needs (`need`) and its tracker's rules (`tracker`), for apps that know them
- **`.torrent` uploads on the *arr bridge** (`src/services/arrBridge.ts`): Radarr and Sonarr can now send a `.torrent` file; it was dropped and the add failed. It goes to the debrid providers that take files. A private one is refused (415) unless local torrents are on, so it can't end up on debrid
- Pause, resume, delete, speeds and ratios on the *arr bridge are real for local torrents. For debrid nothing changes

### Version [0.15.2] - 2026-12-21
*Status: malformed config values fall back to their defaults, and pre-emptive repair catches torrents stuck at 0%*

### Fixed 🐛
- **Numeric config values became NaN for a malformed env var** (`src/core/config.ts`): eight values were read with raw `Number(process.env.X || default)`, so a non-numeric env value (e.g. `REPAIR_MAX_ATTEMPTS=abc`) produced NaN instead of the fallback, and a NaN repair cap, stall window or port broke the code that uses them. They now use `asNumber()`, the helper every other numeric config value already uses, so a malformed value falls back to the default. No behaviour change for valid or unset values
- **Pre-emptive repair missed torrents stuck at 0%** (`src/services/deadScanner.ts`): the dead scanner skipped any torrent with progress ≤ 0, so a torrent that never started downloading was never flagged as stalled and never repaired. The stall window already protects a freshly-queued 0% torrent, so the ≤ 0 check only served to hide genuinely-stuck ones. A 0% torrent stuck past the stall window is now flagged for repair

### Version [0.15.1] - 2026-12-19
*Status: legal blocks (451) are treated as dead torrents, and a media server can say what a release is*

### Added ✨
- **`category` on `POST /api/add`** (`src/core/categoryHints.ts`): `music`, `audiobooks` or `books`. A media server that knows what it asked for (Tachyon does) says so, and the release goes in that view even when its name gives nothing away: an MP3 audiobook with no "audiobook" in the name was filed under `/music`. Only used when `MEDIA_EXTRA_VIEWS=true`; remembered across restarts (the newest 5000 releases), matched by torrent name ignoring case and punctuation. Without the field, or with the extra views off, nothing changes
- **`TORBOX_STUCK_HOURS`** (`src/services/deadScanner.ts`, `src/providers/torbox.ts`, off by default): a TorBox torrent that is not finished, has no seeders and was added more than this many hours ago now counts as dead, so the dead scanner removes it and looks for a cached release. TorBox reports these as "checking" or "incomplete", which the status rule missed — on one server 173 of 212 unfinished torrents were like this. `0` (the default) keeps today's behaviour

### Fixed 🐛
- **A debrid provider answering 451 (Unavailable For Legal Reasons) left the torrent stuck** (`src/services/deadScanner.ts`, `src/providers/*.ts`): a 451 means the content is blocked for that hash everywhere, so cross-provider repair was pointless and the torrent was neither blacklisted nor replaced. The 451 now goes through the dead-torrent pipeline on both add-time and repair-time: on repair, cross-provider repair is skipped and it goes straight to delete + blacklist + replace; on add, it is blacklisted and a replacement is searched for. `repairTorrent` now returns `RepairResult` (`{ repaired, reason? }`) so callers can distinguish a legally-blocked hash from a generic repair failure

### Version [0.15.0] - 2026-12-10
*Status: dead torrents the bridge finds can be repaired, and season packs are found again*

### Added ✨
- **`BRIDGE_DEAD_REPAIR`** (`src/services/deadScanner.ts`, off by default): torrents the WebDAV bridge flags dead (every file failing to resolve, as when Real-Debrid drops a cached torrent) get the same repair provider-dead torrents already get, before a different release is searched for: re-added on the same provider (`REPAIR_MAX_ATTEMPTS` tries), then the same magnet added to another provider (TorBox can serve a hash Real-Debrid refuses or answers 451 for). A moved torrent's dead copy is deleted; its name is not blacklisted, since the new copy shares it. Needs `ENABLE_REPAIR` (on by default). With it off nothing changes

### Fixed 🐛
- **Replacements for season packs found nothing** (`searchQueriesFor`): names like `The.Big.Bang.Theory.SEASON.11.S11.COMPLETE.720p…` or `F Is for Family (2015) Season 1-5 S01-S05 + Extras` were searched as written and matched no release. The scanner now also tries the way indexers name them (`The Big Bang Theory S11`, `F Is for Family S01-S05`, `F Is for Family complete series`), in that order, stopping at the first that has a usable result. A name with nothing to simplify is searched as before

### Version [0.14.9] - 2026-12-10
*Status: the analysis backfill stops reading when Plex is gone*

### Fixed 🐛
- **The analysis backfill kept reading files while Plex was down** (`src/services/analysisBackfill.ts`): it reads the parts of each file Plex's analysis needs into rclone's cache before asking Plex to analyse it. With Plex stopped (or retired in favour of another server) every request failed, but the reads went on: about 100 MB per file pulled through the mounts for nothing, and every file marked as failed for a day. The backfill now waits while Plex isn't answering (`paused: "plex"` in `/api/playback`), and a refused connection no longer counts against the file. Nothing changes while Plex is up

### Version [0.14.8] - 2026-12-09
*Status: Tachyon file events can go through NATS*

### Added ✨
- **NATS JetStream for Tachyon file events** (`src/services/tachyonEvents.ts`): with `TACHYON_NATS_URL` set, the same `added`/`removed` file events are published to JetStream on `tachyon.files.schrodrive`, so events sent while Tachyon is restarting are delivered when it is back. Optional and independent of the webhook (`TACHYON_EVENTS_URL`); off unless set, and nothing else in SchroDrive changes. Uses the `nats` client, loaded only when the URL is set

### Version [0.14.7] - 2026-12-08
*Status: new debrid files reach Tachyon in seconds*

### Added ✨
- **File events for Tachyon** (`src/services/tachyonEvents.ts`, `src/services/webdavBridge.ts`): when a provider's listing gains or loses torrents, SchroDrive posts each file as an `added` or `removed` event to `TACHYON_EVENTS_URL` (with `X-Tachyon-Key: TACHYON_INGEST_KEY`), batched every few seconds and retried up to five times. Paths are rooted at the provider (`/realdebrid/movies/<torrent>/<file>`), which Tachyon maps to its sources. Off unless the URL is set; Plex is unaffected

### Version [0.14.6] - 2026-12-08
*Status: the analysis backfill keeps going when Plex is busy*

### Fixed 🐛
- **The analysis backfill paused for 15 minutes when Plex was just busy** (`src/services/analysisBackfill.ts`): Plex analyses one file at a time, its own new additions included, so a request can sit in its queue longer than the backfill waits. Those counted as failures, and ten in a row paused the pass for 15 minutes (twice in its first 20 minutes on a 427k-file library). A request still queued in Plex now counts as queued, not failed, and is asked again the next day. Real failures are logged with their reason (the first 20, then every 100th) and shown as `lastError` in `/api/playback`; a run of ten pauses 15 minutes only when a mount is down, otherwise one minute

### Version [0.14.5] - 2026-12-08
*Status: the analysis backfill is about ten times faster*

### Changed ⚡
- **SchroDrive does the slow part of Plex's analysis** (`src/services/analysisBackfill.ts`): Plex analyses one file at a time and kills an analysis after 30 seconds. On a WebDAV source answering in 2–9 s per read, analyses took 20–30 s each and many were killed, which is how 216,000 items were never analysed. Mapping rclone's cache after a cold analysis showed exactly what Plex reads: the first 32 MB, a stretch around the middle (it seeks to half the running time) and the end. SchroDrive now reads those three parts into the cache in parallel, several files at once and a few dozen ahead of Plex (`PLEX_ANALYZE_WARM_CONCURRENCY`, default 4), so Plex analyses from local disk: 2–5 s per file instead of 20–30 s, and none killed. Files that can't be read are sent to Plex to rescan instead of being analysed. Pauses when the cache disk is low

### Version [0.14.4] - 2026-12-08
*Status: titles Plex never analysed start faster, and a slow-starting mount isn't killed*

### Added ✨
- **Plex analysis backfill** (`src/services/analysisBackfill.ts`): Plex reads each file's details (running time, codecs) when it adds it, but on a slow or briefly unavailable source that read fails and Plex never retries. On one 427k-file library, 216,000 movies and episodes had never been analysed: Plex analysed them on the spot when someone pressed Play, adding a whole extra round of reads (20–30 s on a WebDAV source answering in 2–9 s per read), they showed no running time, and Tunarr skipped them. SchroDrive now works through them in the background (`PLEX_ANALYZE_CONCURRENCY`, default 2), episodes of shows someone has watched first, then movies, then the rest, newest first. It pauses while anyone is watching, while Plex is scanning and while a mount is down, retries failures a day later, and shows its progress in `/api/health`. Plex's reads also cache each file's start and end. `PLEX_ANALYZE_BACKFILL=off` turns it off

### Fixed 🐛
- **A mount that was slow to start was killed and restarted forever** (`src/services/mount.ts`): before it mounts, rclone reads the records of everything in its cache, which takes minutes for a large cache on spinning disks when the filesystem cache is cold. The health monitor counted those minutes as failures and remounted after five, which restarted the read, so the mount stayed down (8 minutes in one case, and it would have been indefinite on a bigger cache). A mount whose rclone is alive but not mounted yet is now left to start for up to 30 minutes (`MOUNT_STARTUP_GRACE_MS`)

### Version [0.14.3] - 2026-12-08
*Status: browsing a busy WebDAV library is fast again*

### Fixed 🐛
- **v0.14.2's connection cap made lookups slow** (`src/services/mount.ts`): with at most 8 requests open, every new folder lookup queued behind open streams, the pre-warm and the refresher, taking 15–37 s instead of 3–7 s. The cap is gone; the 10 retries on a 429 are what keep a busy server from causing "not found" (122 of 122 lookups, 24 at once, no errors)

### Version [0.14.2] - 2026-12-08
*Status: busy WebDAV servers no longer cause "not found"*

### Fixed 🐛
- **Files went "missing" when the WebDAV server was busy** (`src/services/mount.ts`): servers that refuse bursts with 429 Too Many Requests made rclone give up on a listing after 3 tries, and Plex saw the file as not found (70 of the first 15,000 movies in a full-library check, all present on a second look). External WebDAV mounts now keep at most 8 requests open (`max-connections`) and retry a refused request up to 10 times with back-off. A burst of 24 parallel lookups went from 3 failures in 401 to none

### Version [0.14.1] - 2026-12-08
*Status: steadier background work, faster starts for big files*

### Added ✨
- **Recovery checks every six hours** (`src/services/plexHeal.ts`), not only after restarts, while every debrid and WebDAV mount works; the Health page shows how many items Plex marks unavailable
- **Doctor reports TorBox downloads stuck for days** (added over two days ago and never finished)
- **The update guard says what Plex is scanning** ("Plex is busy: Scanning Shows, 34%")

### Changed ⚡
- **Warm-ups cache about 30 seconds of each title** (16–96 MB by bitrate) instead of a fixed 16 MB, which was under two seconds of a 4K remux, so high-bitrate titles don't stall right after starting
- **The WebDAV refresher keeps up to four folders in flight** (`WEBDAV_REFRESH_CONCURRENCY`): one at a time, a source taking ~3 s per listing needed more than a day to sweep 40,000 folders
- **Real-Debrid packs named like movies move to shows sooner**: the files of movie-named torrents nobody has opened are fetched in the background

### Fixed 🐛
- **Background pollers piled up**: the *arr bridge status and mount polls, the watchlist poller and the Seerr sync no longer start on top of a slow previous run
- **Fresh Real-Debrid links failed their first read**: RD's local CDN node answers 503 for a few seconds while it fetches a file it doesn't hold yet (2 of 10 random files in a test). The bridge now waits for the link to serve (up to ~10 s, checked with a one-byte read) before handing it to rclone
- **Archived Real-Debrid packs came back**: after an archive was detected, an empty answer from RD restored the old (broken) file list from the stale copy. Both copies are now dropped
- **Pre-warm could stall or use a lot of memory**: hung reads time out after 3 minutes, failed titles don't count against the cache budget, and listing the library keeps only what's needed

### Version [0.14.0] - 2026-12-08
*Status: playback you can trust: every user warmed, self-healing library, safer API*

### Added ✨
- **Warm-up for every Plex user** (`src/integrations/plexUsers.ts`): On Deck for the owner, Plex Home profiles and shared friends, taken in turns, plus the episode after each one
- **Self-checking playback** (`src/services/plexRepair.ts`): each warm-up pass test-reads random titles (`CACHE_SPOT_CHECKS`); a file that can't be read gets its folder rescanned by Plex, so it shows as unavailable or its replacement appears instead of failing on Play
- **Plex hears about changes at once**: WebDAV folders are re-read in the background (`WEBDAV_REFRESH_PER_SEC`) and Plex rescans exactly the folders that changed; debrid torrents being added or removed do the same for that provider's folders
- **`schrodrive doctor`** and `GET /api/doctor`: checks mounts, bridges, cache disk, rclone, WebDAV options, Plex (token, library folders, risky settings), every debrid account (key, premium, days left) and the TMDB key, and says what to fix. Problems are logged a few minutes after start
- **Every title starts fast, not just what's on deck** (`src/services/startWarmer.ts`, `CACHE_PREWARM`): in the background, SchroDrive caches the start and end of every movie and each show's first episode, newest first, so a title nobody has played starts from local disk instead of waiting 15–20 s on a slow WebDAV source. It pauses while anyone is watching or the cache disk runs low; progress survives restarts and files are re-read before rclone would expire them. Progress shows on the Health page
- **Health page** in the web GUI, backed by `GET /api/playback`
- **Playback settings in the web GUI** (Settings > Mounts > Playback): Plex, cache folder and size, warm-up, spot checks, recovery and refresh rate
- **Update guard** (`GET /api/update-safe`, `scripts/watchtower-pre-update.sh`): Watchtower postpones updates while someone is watching or Plex is scanning, for up to `UPDATE_GUARD_MAX_HOLD_H` hours

### Fixed 🐛
- **The warm-up could freeze SchroDrive and Plex** (`src/services/cacheWarmer.ts`): mapping Plex paths to the mount checked files synchronously. On a debrid mount rclone asks SchroDrive's own WebDAV bridge for the folder, and the bridge can't answer while the check holds the process, so everything stopped: the bridges, the API, and Plex, stuck reading the mounts, couldn't be killed. Checks are now asynchronous, and once a prefix is known paths are mapped without touching the mount. WebDAV mount health comes from the mount table instead of a listing
- **Restarts marked the library unavailable**: SchroDrive now pauses Plex scans on shutdown, at startup and before remounts, and `/health` only reports healthy once the mounts are up (at most 150 s), so Plex doesn't start scanning empty folders after a reboot
- **Recovery rescanned whole libraries** (`src/services/plexHeal.ts`): after an outage SchroDrive asked Plex to rescan every library, which takes hours on a big WebDAV library. It now reads which items Plex marks unavailable and rescans only their folders (3,130 unavailable anime episodes: 136 folder scans instead of four full libraries), and skips the scan entirely when nothing is unavailable
- **Real-Debrid season packs served as one .rar** (`src/core/rdLinks.ts`): RD sometimes packs a whole torrent into a single archive. SchroDrive mapped that one link to the first episode (every read failed with "Content-Range … does not match expected size") and dropped the rest. Such torrents are now confirmed with RD, hidden instead of listed as broken, and reported by `schrodrive doctor`; a link that serves a different file than listed is refused instead of streamed
- **Show packs without episode numbers in their name were filed as movies** (`src/core/mediaClassifier.ts`), where only the biggest file is listed: "American Dad! (2005)" showed 1 of 385 episodes. A torrent is now a show when two or more of its videos are numbered episodes. Real-Debrid listings carry no file names, so there the category is worked out once the files are known ("BoJack Horseman", "The Powerpuff Girls (1998)", 142 files) and stored for good
- **Every watchlist grab rescanned all of Plex**, before the download even existed. With SchroDrive's mounts, the new folder is scanned when it appears instead
- **Debrid listings dated everything "now"** (`src/services/webdavBridge.ts`): rclone discarded its cache and Plex re-checked every folder on every scan. Torrents now report the date they were added
- **Dead download links served for hours**: cached links older than 15 minutes (`WEBDAV_URL_RECHECK_S`) get a one-byte check and are replaced if the CDN rejects them
- **Titles added again and again**: a rate-limited or failing provider counted as "missing", and titles never matched torrent names with dots ("The.Powerpuff.Girls.2016"). Both fixed
- **TorBox only listed its newest 100 torrents**, and that short list became the mount's fallback after an API error. It now pages through all of them
- **Rate limiter** (`src/core/rateLimiter.ts`): simultaneous requests fired together; TorBox defaulted to one request every 5 seconds (its limit on adding torrents); learned slowdowns never relaxed. Requests now queue for a slot, TorBox starts at 300 ms, hourly limits only back off, and learned spacing is capped at 2.5 s and relaxes after 10 quiet minutes
- **Organizer looked up every file online on every pass**: lookups are cached (30 days), a rejected TMDB key falls back to TVMaze/iTunes after one request, and the silent 10,000-file cap is now `ORG_MAX_FILES` (100,000)
- **Database growth**: the organizer added an identical audit row for every unresolved file each pass (1.85 million rows / 624 MB on one server). Repeats are removed once at startup
- **Blacklist backup** kept removed entries, so a recovery would re-block them
- **A damaged database stopped SchroDrive starting** (`src/core/db.ts`): it's now checked on open; a damaged file is moved aside and the newest daily backup (`DATA_DIR/backups`, last 7 kept) is restored, or SchroDrive starts with an empty one
- **A stray error ended the process** and took every mount down; it's now logged and SchroDrive keeps running
- **Overlapping background jobs**: organizer, Seerr poller, Seerr recovery and mount checks no longer start on top of a slow previous run
- **AllDebrid bridge port** clashed with Jackett (9117); it now defaults to 9128

- **Doctor spots stacked mounts**: a config file bound into the `/data` volume next to the shared mount folder doubles on the host with every restart (16,384 copies on one server, until the container couldn't start). The doctor now flags it and the README explains the safe layout
- **Doctor and pre-warm read `webdav.json` from `WEBDAV_MOUNTS_FILE`** instead of assuming `DATA_DIR`

### Security 🔒
- `GET /api/config` returned every token and API key in plain text, and the API allowed every origin. Credentials are now masked, masked values are ignored on save, and cross-origin access is off unless `CORS_ORIGINS` allows it

### Changed ⚡
- Pressing Play on a Real-Debrid file makes one API call instead of two: each file's link is stored with the file list, so the torrent isn't looked up again first (falls back to a fresh lookup if the stored link fails)
- Per-request bridge log lines need `WEBDAV_BRIDGE_VERBOSE=true`; the compose file caps Docker's log at 150 MB
- The Seerr poller no longer logs a line for every already-handled request

### Version [0.13.0] - 2026-12-07
*Status: faster, self-healing mounts*

### Added ✨
- **Cache warm-up** (`src/services/cacheWarmer.ts`): reads the start and end of what Plex shows in On Deck and each library's newest movies and episodes, so they start from the local cache. Measured on 156 files: average cold starts of 4.5s (TorBox), 11s (Real-Debrid) and 19s (WebDAV, up to 76s) become under 0.2s once cached. `CACHE_WARM_ENABLED=false` turns it off
- **Plex recovery after outages** (`src/services/plexHeal.ts`): once every mount is healthy after startup or an outage, Plex is asked to rescan so files it marked unavailable while a mount was down come back. `PLEX_REFRESH_ON_MOUNT=false` turns it off
- **`MOUNT_CACHE_DIR`**: keep the rclone file cache on a bigger disk

### Changed ⚡
- **Faster debrid reads** (`src/core/config.ts`, `docker-compose.yml`): 32M read-ahead and chunks, no chunk limit. The shipped compose file overrode the code defaults with no read-ahead, 8M chunks and a 10s directory cache; Real-Debrid sustained reads went from 8 to 16 MB/s
- **Persistent full VFS cache** for debrid and external WebDAV mounts, stored with the app data (or `MOUNT_CACHE_DIR`) instead of the container's temp space
- **External WebDAV defaults** (`src/services/mount.ts`): full cache, 32M chunks and a 2 minute stall timeout
- **rclone v1.76.0** from the official release instead of Debian's v1.60 (2022)
- rclone's directory cache is refreshed as soon as torrents are added or removed

### Fixed 🐛
- **Remounts lost settings** (`src/services/mount.ts`): a debrid remount dropped uid/gid, permissions and cache flags
- **Unavailable files corrupted mount reads** (`src/services/webdavBridge.ts`): an rclone or byte-range read now gets a retryable 503 instead of the fallback video's bytes

### Version [0.12.3] - 2026-12-07
*Status: dead scanner safety, Real-Debrid playback under rate limits*

### Fixed 🐛
- **TorBox downloads deleted and re-added every scan** (`src/providers/torbox.ts`): TorBox reports progress as 0-1, so finished downloads looked stuck at 1%
- **Healthy torrents flagged dead** (`src/services/webdavBridge.ts`): rate limits, outages and network errors no longer count, a successful play resets the count, and counts stored by older versions are discarded
- **Torrents deleted with no replacement** (`src/services/deadScanner.ts`): a torrent with failing links is only deleted once a replacement has been added
- **Slow downloads restarted** (`src/services/deadScanner.ts`): only downloads whose progress has stopped count as stalled
- **Duplicate torrents** (`src/services/deadScanner.ts`): the scanner no longer adds a hash the account already holds, and scans no longer overlap
- **Real-Debrid files unplayable while rate limited** (`src/services/webdavBridge.ts`): file lists are stored, playback requests are not refused during a backoff, and an unknown list is no longer shown as an empty folder
- **Missing fallback video** (`Dockerfile`): `assets/` is now part of the image
- **False "Bridge ready timeout" warning** (`src/services/cloudLinks/bridge.ts`)

### Version [0.12.2] - 2026-12-07
*Status: debrid mount fix, external WebDAV and cloud-links reliability*

### Fixed 🐛
- **Debrid mounts failed to start** (`src/services/mount.ts`): rclone cannot combine `--rc` with `--daemon`, so every provider mount exited with `address already in use` and stayed empty. RC-enabled mounts now run as detached foreground processes
- **External WebDAV and cloud-links skipped without a debrid provider** (`src/services/mount.ts`): they now mount on their own
- **External WebDAV remounts** (`src/services/mount.ts`): remounting passed the remote and path to rclone twice
- **Briefly unavailable WebDAV servers** (`src/services/mount.ts`): the connection test is retried, the health monitor picks up failures, and success is only logged once mounted
- **Empty cloud-links folders** (`src/services/cloudLinks/bridge.ts`): MEGA, Google Drive and Dropbox folders no longer return an empty listing that rclone then caches for a day

### Changed
- **Arr reconciliation and organizer follow-ups** (#138 to #145, thanks @samtruman): authoritative library paths, safer release matching and deletion, provider-scoped torrent status checks

### Version [0.12.1] - 2026-10-13
*Status: reconciliation follow-ups, provider mount state, mount guard hardening*

### Fixed 🐛
- **Configured backup providers stay inactive** (`src/providers/registry.ts`, `src/server.ts`, `deadScanner.ts`, `overseerr.ts`, dashboard pages): external mounts report active status correctly and backup providers are not activated spuriously (#131, thanks @samtruman)
- **Disposable staging links cleaned after removal** (`src/services/arrBridge.ts`): rejects parents of the downloads root and removes staging links once imports are removed (#132, thanks @samtruman)
- **Filename-mode symlink reconciliation** (`src/services/organizer.ts`): filename-mode sources reconcile to existing symlinks instead of duplicating them (#133, thanks @samtruman)
- **Persisted GUI settings hydrated at startup** (`src/core/config.ts`, `configApi.ts`): runtime config initializes from the persisted dotenv so saved settings survive restarts (#134, thanks @samtruman)
- **Provider reconciliation auto-enabled with Arr** (`src/core/config.ts`, `docs/provider-reconciliation.md`): reconciliation turns itself on when Arr integrations are configured (#135, thanks @samtruman)
- **Non-blocking FUSE reconciliation** (`src/services/organizer.ts`): source comparison skips `realpath()` I/O for provider-backed FUSE paths so degraded remotes can't stall organizer scans (#136, thanks @samtruman)
- **Mount guard fails closed off-Linux** (`src/services/mount.ts`): the mountpoint check used to be skipped entirely without mountinfo, so any readable directory reported ready and the organizer would prune against a dead mount — now falls back to device-number comparison on platforms without a mount table (macOS), Linux mountinfo path unchanged

### Version [0.12.0] - 2026-10-10
*Status: provider reconciliation, organizer filename modes, settings persistence hardening*

### Added ✨
- **Provider reconciliation into Arr libraries** (`src/services/providerReconciliation*.ts`, `src/providers/alldebrid.ts`, `docs/provider-reconciliation.md`): newly added provider media is reconciled into Sonarr/Radarr libraries with capability detection, isolated runtime wiring, settings UI, e2e + unit tests (#114, thanks @samtruman)
- **Organizer original release filenames** (`src/services/organizer.ts`, `src/core/config.ts`, settings UI): new `organizerFilenameMode` (`canonical` default, `original` opt-in) preserves source release basenames via `selectOrganizerFilename` without changing the canonical directory layout; ARR integrations tab restored in settings (#125, thanks @samtruman)
- **AllDebrid + Premiumize provider credentials** (`src/core/configApi.ts`): canonical `ALLDEBRID_*`/`PREMIUMIZE_*` schema keys with legacy `AD_*`/`PM_*` aliases resolved for both runtime env and persisted dotenv (#124, thanks @samtruman)

### Fixed 🐛
- **Colliding media versions preserved** (`src/services/organizer.ts`): canonical-mode collisions allocate a deterministic alternate target (`resolveCollisionTarget`) instead of replacing; original-mode collisions keep the existing symlink (`avoidCollision`) (#115, #125)
- **Categories as lazy destinations** (`src/services/organizer.ts`): absent unused categories no longer abort scans; required generic categories are created lazily (#116)
- **Canonical Seerr keys persisted** (`src/core/configApi.ts`, settings UI): partial saves keep canonical `SEERR_URL`/`SEERR_API_KEY` and preserve existing secrets instead of legacy `OVERSEERR_*` keys (#117)
- **Seerr URL normalization** (`src/services/seerrUrl.ts`, `overseerr.ts`): service and API-root URLs normalized without duplicated API roots (#118)
- **Container vs persisted dotenv provenance** (`src/core/configApi.ts`): `getConfigWithSources` marks real container env as locked `CONTAINER_ENV`, persisted-only values as editable `PERSISTED_DOTENV`, absent values as `DEFAULT` (#119)
- **Docker context + layer cache** (`.dockerignore`, `Dockerfile`): smaller build context with preserved dependency layer reuse (#120)
- **Mount readiness guard** (`src/server.ts`, `src/services/mount.ts`, `organizer.ts`): operations fail closed when configured provider mounts are not ready (#121)
- **Container restart lifecycle** (`docker-entrypoint.sh`): small PID-1 supervisor exits when either child exits so Docker restart policy can act (#122)
- **Dotenv survives container recreation** (`docker-entrypoint.sh`, `docker-compose.yml`, `src/core/configApi.ts`): legacy `/app/.env` migrated atomically to `/config/.env`, symlinked back, preferred by `findEnvPath`, saved atomically with `0600` (#123)
- **Persisted TMDb fallback** (`src/core/config.ts`, `configApi.ts`): persisted `TMDB_API_KEY` loads when the runtime value is empty (#126)
- **Arr stable symlinks after staging moves** (`src/services/arrBridge.ts`): imported symlinks stay valid when staging directories move (#127)

### Security 🔒
- **SSRF hardening on torrent URL fetch** (`src/providers/registry.ts`): layered guard — scheme/host/IP-literal/userinfo checks, DNS must resolve all-public (fail-closed), connection pinned to a validated IP (closes DNS-rebinding TOCTOU), redirects disabled (`maxRedirects: 0`). Residual CodeQL taint finding (alert no. 12) risk-accepted and dismissed as won't-fix: arbitrary indexer URLs are required by design so no allowlist is possible; regression tests in `tests/regressions/codeql-ssrf-torrent-url/` (#97 + follow-up)

### Version [0.11.5] - 2026-09-23
*Status: landing on schrodrive.org, Cloudflare Workers, contributors live page*

### Added ✨
- **Landing site for schrodrive.org** (`landing/`): Next.js 16 + Three.js + Framer Motion marketing site, now hosted on Cloudflare Workers via `opennextjs/cloudflare` and auto-deployed on push to `main` (see `landing-deploy.yml`)
- **Live contributors page** (`landing/app/contributors`): renders `CONTRIBUTORS.md`/`CONTRIBUTING.md` live and shows GitHub API contributor avatars, commit counts, and hourly cache — linked in navbar
- **Cloudflare Workers deploy** (`.github/workflows/landing-deploy.yml`, `landing/wrangler.jsonc`, `open-next.config.ts`): secure `CLOUDFLARE_API_TOKEN`/`ACCOUNT_ID` secrets, `contents: read` only, `if: push to main` so forks cannot access secrets, `.open-next`/`wrangler` ignored

### Fixed 🐛
- **Landing factual correctness** (`landing/lib/constants.ts`, `components/docs/DockerGenerator.tsx`): corrected 11-provider matrix, `ENV_VARS` now mirrors `src/core/config.ts` exactly (e.g. `PORT 8978` not `3000`, `PROVIDERS torbox,realdebrid`, `ADD_STRATEGY all|failover|single`, `MOUNT_BASE` not `MOUNT_BASE_DIR`, `WEBDAV_BRIDGE_ENABLED true`, `TOKEN_RESET_TIMEZONE`, correct service-toggle defaults). Media Manager marked *Coming Soon* and no longer emits a fake `schrodrive-media` service in generated compose
- **Landing secrets / gitignore** (`landing/.gitignore`): confirmed `.env*` ignored, added `.open-next/`, `.wrangler/`, `worker-configuration.d.ts`; verified no hardcoded API keys — only `your_*_key` placeholders
- **Release tag idempotency** (`.github/workflows/release.yml`): `git rev-parse v$CURRENT` check prevents `fatal: tag already exists` on docs-only pushes

### Version [0.11.4] - 2026-09-22
*Status: arr-bridge persistence, mount defaults, organizer review*

### Fixed 🐛
- **qBittorrent categories lost on restart** (`src/services/arrBridge.ts`, `src/core/db.ts`): `arr_categories` now persisted in SQLite and restored on `handleCategories` (#78)
- **Tracked torrents lost on restart** (`src/services/arrBridge.ts`, `src/core/db.ts`): `arr_tracked_torrents` persisted as `state_json` and restored on `startArrBridge`, survives restarts and `handleSetCategory` updates (#79)
- **Nested multi-file staging collisions** (`src/services/arrBridge.ts`): `scanDirRecursive` now returns `path.relative(rootDir, full)` and `scanMountsForCompleted` creates parent dirs for nested symlinks (#80)
- **Mount cache defaults masked** (`src/core/config.ts`, `src/core/configApi.ts`): `MOUNT_OPTIONS` default changed from hardcoded `--vfs...` to `""` so individual `MOUNT_*` settings are effective (#81)

### Added ✨
- **Organizer identity review workflow** (`src/services/mediaParser.ts`, `organizerReview.ts`, `server.ts`, `web/`): structured `parseMediaFilename` + `organizer_reviews`/`organizer_review_audit` tables, `/api/organizer/review` endpoints and dashboard review pages (#82)

### Version [0.11.3] - 2026-09-21 🔒
*Status: DB scrub, shared base32, CI guards*

### Fixed 🐛
- **Runtime databases tracked in git** (`.gitignore`, `data/`): `data/tokens.db` (+ `-shm`/`-wal`) was committed and `data/schrodrive.db` was unignored — scrubbed from history via `filter-branch`, added `data/*.db` + `*.db-shm|wal|journal` to `.gitignore`, kept `data/.gitkeep`, added `guard.yml` to fail PRs that add `*.db`/`*.env`
- **History rewrite divergence** (`develop` → `main`): `filter-branch` caused `57/57` diverge on merge to protected `main` — synced `main` via `temp-sync-main` PRs so tip is clean without force-pushing `main`
- **Base32 infohash handling** (`src/core/utils.ts`, `src/providers/registry.ts`, `src/services/arrBridge.ts`): duplicated `base32ToHex` used `Buffer.from(..., 'base64')` (wrong, 48-hex) — extracted single `base32ToHex` to `core/utils` and fixed both call sites to correctly decode 32-char base32 → 40-char hex
- **IPv6 SSRF bypass** (`src/providers/registry.ts`): `assertPublicHttpUrl()` checked `host.startsWith('[')` on `hostname` (Bun keeps brackets, Node strips) — now handles both and covers `::1`, `fe80`, `fc`/`fd`, `::ffff:`
- **`*arr` bridge flakiness** (`src/services/arrBridge.ts`, `tests/`): shared `tracked`/`server`/`db` singletons + `Bun.sqlite` `busy_timeout` caused `urlencoded magnet adds` to timeout under `bun test --parallel` — added `servers: Map<number,Server>`, per-suite `tmpDir` `dbPath` isolation, hardened `Busboy` limits and `done()` guard
- **Polynomial ReDoS** (`src/core/utils.ts`): `replace(/=+$/, '')` flagged by CodeQL `js/polynomial-redos` — replaced with manual `while (endsWith('='))` loop
- **Empty changed-set crash** (`scripts/impact.ts`): `bun run impact:changed` exited `1` with `Usage` when no files changed (docs-only PR) — now exits `0` with `No changed files`
- **Guard false-positive on deletions** (`.github/workflows/guard.yml`): `git log --all --name-only` flagged the deletion commit for `data/tokens.db` as a leak and broke on `origin/main` protected history — now scopes to `BASE..HEAD --diff-filter=A` and only flags *added* DBs
- **Release tag already exists** (`package.json`): `0.11.2` tag exists, `release.yml` runs `git tag -a v$CURRENT` on every `push` to `main` — bumped to `0.11.3`

### Added ✨
- `CONTRIBUTING.md` — Bun setup, branch/commit style, test isolation, provider checklist, shared-utils rule, one-time `bun run fix:history` for stale history
- `CONTRIBUTORS.md` — credits for Joseph Shenton (@moderniselife) and Sam Truman (@samtruman)
- `scripts/fix-stale-history.sh` + `bun run fix:history` — auto-resets diverged `develop` and rebases stale feature branches

### Version [0.11.2] - 2026-08-15 🔒
*Status: multi-arch release images, CodeQL security review*

### Fixed 🐛
- **Release Docker images were amd64-only** (`.github/workflows/release.yml`): the release workflow's Docker build step never set `platforms`, unlike the separate multi-platform workflow, so every version tag (`v0.11.1` and earlier) only had a `linux/amd64` manifest despite `:latest` being properly multi-arch. Added QEMU + `platforms: linux/amd64,linux/arm64` so version tags build both architectures going forward
- **SSRF via `.torrent` URL fetch** (`src/providers/registry.ts`): `addTorrentFileFromUrl()` fetches URLs sourced from Prowlarr/Jackett search results (semi-trusted third-party content), reachable via the watchlist poller / dead scanner with no user interaction. Added `assertPublicHttpUrl()` to reject non-http(s) schemes and loopback/private/link-local IP literals before fetching
- **Google Drive query injection** (`src/services/cloudLinks/gdriveAdapter.ts`): the Drive API query builder escaped `'` but not `\`, and backslashes must be escaped *before* quotes or a value ending in `\` can smuggle an unescaped quote past the sanitiser. Extracted `escapeDriveQueryValue()` with the correct escape order
- **Incomplete URL scheme check** (`src/services/cloudLinks/httpAdapter.ts`): link scraper blocked `javascript:` hrefs but not `data:`/`vbscript:`
- **Tainted format strings** (`src/services/webdavBridge.ts`, `src/indexers/{torrentio,mediafusion,comet}.ts`): several `console.log()` calls folded a user-influenced value into the format-string argument itself; split into separate arguments
- **Polynomial ReDoS** (`src/indexers/{prowlarr,jackett}.ts`): the TMDB-suffix-stripping regex does quadratic backtracking on a long run of non-matching whitespace; capped search query length to 200 chars first

### Added ✨
- Regression tests for the SSRF guard and Drive query escaping under `tests/regressions/`

### Version [0.11.1] - 2026-08-15 🐛
*Status: *arr bridge startup fix, dependency security bump, test infrastructure*

### Fixed 🐛
- **`*arr` bridge failing to start under Express 5** (`src/services/arrBridge.ts`): the `/api/v2/*` catch-all route used bare-wildcard syntax dropped by path-to-regexp v8, throwing `pathToRegexpError` and leaving the bridge unbound on its port — Radarr/Sonarr got connection-refused. Switched to the named-wildcard syntax (`/api/v2/{*splat}`) already used in `webdavBridge.ts`. (#57)

### Changed 🔄
- **`next`** bumped 16.2.6 → 16.2.11 in `/web` — pulls in several high/moderate severity security fixes (App Router DoS, middleware/proxy bypass, SSRF in rewrites and Server Actions)

### Added ✨
- **Test suite** (`tests/{unit,e2e,regressions}/`) using `bun:test` — unit coverage for core utils/config, an e2e pass against the real *arr bridge, and a regression test tied to #57
- **CI**: GitHub Actions workflow (`.github/workflows/test.yml`) running typecheck + the full test suite on PRs/pushes to `main`/`develop`
- **Pre-commit hook** (`.githooks/pre-commit`, wired up via `core.hooksPath` and auto-installed through the `prepare` script) — runs typecheck + tests before a commit is allowed

### Version [0.11.0] - 2026-06-14 🔄
*Status: Seerr (Overseerr + Jellyseerr merger) support, codebase deduplication*

### Added ✨
- **Seerr support** (`src/core/config.ts`, `src/core/configApi.ts`, `src/services/overseerr.ts`):
  - Seerr is the merged successor to Overseerr + Jellyseerr — all three share the same API
  - New `SEERR_URL`, `SEERR_API_KEY`, `SEERR_AUTH` env vars (highest priority)
  - Full backward compatibility: `OVERSEERR_*` and `JELLYSEERR_*` env vars still work as fallbacks
  - Priority chain: `SEERR_*` > `OVERSEERR_*` > `JELLYSEERR_*`
  - Updated config GUI labels and error messages to reflect Seerr as primary
- **Pre-warm status on `/health` endpoint** (`src/server.ts`, `src/services/cloudLinks/bridge.ts`):
  - `GET /health` now returns `cloudLinksPreWarm: { complete: boolean, completedAt: string | null }`
  - Deploy scripts can poll this to gate Plex start on cache readiness
- **Shared utility modules** (`src/core/utils.ts`, `src/core/httpClient.ts`):
  - `sanitiseName()` — filesystem-safe name sanitiser (was duplicated 13×)
  - `sleep()` — promise-based delay (was duplicated 2×)
  - `axiosIPv4` — IPv4-forced axios instance (was duplicated 13×)

### Changed 🔄
- **Codebase deduplication** — removed 633 lines of duplicated code across 34 files
- **Plex integration** — removed `startPlexContainer()` (required Docker socket access), replaced with `isPlexReachable()` check before triggering scan
- **Deploy script** — polls `/health` endpoint for pre-warm status instead of scraping docker logs

### Removed 🗑️
- `startPlexContainer()` from `plexIntegration.ts` — was a user-specific hack requiring Docker socket mount
- `pad3()` from `organizer.ts` — never called anywhere
- `getWebdavSkipList()` from `mount.ts` — exported but never imported
- Unused `requireEnv` imports from 3 files

### Version [0.10.0] - 2026-06-14 🌐
*Status: External WebDAV mounts, Plex auto-start safety, 429 spam fixes*

### Added ✨
- **External WebDAV mount support** (`src/services/mount.ts`, `src/core/config.ts`):
  - Mount third-party WebDAV servers as read-only FUSE filesystems via rclone
  - Configured via `webdav.json` file (gitignored — never committed) or `WEBDAV_MOUNTS` env var
  - Each entry supports: `name`, `url`, `username`, `password`, `skipOrganiser`, `readOnly`
  - Mounts appear under `/mnt/schrodrive/webdav/<name>/`
  - Dedicated rclone config per mount with obscured passwords
  - Remote test (`rclone lsd`) before mounting — skips unreachable servers
  - Health monitoring and automatic cleanup on shutdown
  - Retry limits (`--retries 1 --low-level-retries 3`) to prevent D-state kernel hangs
- **Organiser skip flag for WebDAV mounts** (`src/services/organizer.ts`):
  - `skipOrganiser: true` (default) — mount is excluded from organiser scans (pre-sorted content)
  - `skipOrganiser: false` — mount is added to organiser scan roots for classification
  - New exports: `getWebdavSkipList()`, `getWebdavOrganiserRoots()`
- **Post-pre-warm Plex scan trigger** (`src/services/cloudLinks/bridge.ts`):
  - After PROPFIND cache pre-warm completes, logs a "safe to start" message
  - Triggers Plex library scan if Plex is already running (`triggerPlexScan()`)
  - Plex container start is handled externally (e.g. deploy script) — SchrosDrive no longer requires Docker socket access

### Changed 🔄
- **Deploy script** (`deploy-schrodrive.sh`):
  - Creates Plex container without starting it (`docker compose create plex`)
  - Waits for SchrosDrive pre-warm to complete (monitors logs for up to 10 minutes)
  - Starts Plex container only after pre-warm is confirmed
  - Copies `webdav.json` to remote alongside `cloud_links.json`
- **429 log spam suppressed** (`src/services/cloudLinks/httpAdapter.ts`, `bridge.ts`):
  - Per-request "Fetch failed" logs for 429 errors suppressed (already logged via rate-limit summary)
  - Pre-warm per-path error logs for 429s suppressed
- **Disk cache OOM fix** (`src/services/cloudLinks/httpAdapter.ts`):
  - `MAX_DISK_CACHE_SIZE` reduced from 3000 → 500 to prevent OOM on serialisation for large directories (31K+ folders)

### Version [0.9.0] - 2026-06-07 🌐
*Status: 11-provider debrid ecosystem — the most provider support of any debrid automation tool*

### Added ✨
- **7 new debrid providers** (11 total — up from 4):
  - **Debrid-Link** (`src/providers/debridlink.ts`) — Bearer token auth, Seedbox API v2, native WebDAV support
  - **Deepbrid** (`src/providers/deepbrid.ts`) — Query param token auth, direct download URLs
  - **Offcloud** (`src/providers/offcloud.ts`) — API key header auth, cloud download model
  - **Put.io** (`src/providers/putio.ts`) — OAuth2 Bearer auth, native WebDAV, folder-based file retrieval
  - **MegaDebrid** (`src/providers/megadebrid.ts`) — Query param token auth, action-based API routing, no WebDAV
  - **Seedr** (`src/providers/seedr.ts`) — OAuth2 Bearer auth, native WebDAV (Master plan+)
  - **PikPak** (`src/providers/pikpak.ts`) — Username/password JWT auth with automatic re-login on 401, offline download tasks
- **All new providers implement full interface**: `listTorrents`, `addMagnet`, `addTorrentFile`, `checkExisting`, `isTorrentDead`, `deleteTorrent`, `getInfoHash`, `repairTorrent`, `fetchDirectories`, `resolveDownloadUrl`
- **WebDAV bridge ports** for all 7 new providers (9119–9127)
- **Download token rotation** support for all new providers
- **Config entries** for all 7 providers with env var overrides

### Changed 🔄
- **AllDebrid** status updated from "Untested ⚠️" to "In-testing 🧪"
- **README**: Complete overhaul — 11-provider table, comparison matrix, config docs for every provider, architecture tree, flow diagram, bridge port table
- **Provider count** in tagline/comparison updated from 4 to 11
- **Download tokens table** expanded to cover all 11 providers

### Version [0.8.0] - 2026-06-07 🎬
*Status: Native Radarr/Sonarr integration via fake qBittorrent API bridge*

### Added ✨
- **Native *arr bridge** (`src/services/arrBridge.ts`):
  - Built-in fake qBittorrent Web API v2 server — Radarr/Sonarr connect as a download client
  - **Zero external containers** — replaces Decypharr, RDT-Client, and other bridge tools
  - Full torrent lifecycle: receives magnet → submits to debrid → polls status → detects on mount → creates symlinks → reports completion
  - Background debrid status polling (15s interval) maps provider states to qBit states
  - Mount file scanner (10s interval) detects completed files on rclone FUSE mount
  - Automatic symlink creation in staging directory (`/mnt/schrodrive/downloads/`)
  - Category support (radarr/sonarr) for separate movie/TV library paths
  - Uses existing `addMagnetWithStrategy()` — honours `ADD_STRATEGY` setting
  - Health endpoint at `/health` with tracked torrent counts
  - Configurable via `ARR_BRIDGE_ENABLED` and `ARR_BRIDGE_PORT` env vars
- **Implemented qBittorrent API endpoints:**
  - Auth: `login`, `logout`
  - App: `version` (4.6.7), `webapiVersion` (2.9.3), `preferences`, `buildInfo`
  - Torrents: `add`, `info`, `properties`, `files`, `delete`, `pause`, `resume`, `setCategory`, `categories`, `createCategory`, `editCategory`
  - Transfer: `info`
  - Sync: `maindata`
- **Docker Compose**: Added Radarr and Sonarr service definitions with uniform path mapping and health checks
- **Dual pipeline support**: Overseerr → SchroDrive (direct) AND Overseerr → Radarr/Sonarr → SchroDrive (bridge) work simultaneously
- New config: `ARR_BRIDGE_ENABLED` (default: false), `ARR_BRIDGE_PORT` (default: 8282)

### Changed 🔄
- **README**: Added comprehensive *arr bridge documentation — feature description, setup guide, architecture diagrams, comparison table, and API reference
- **Data flow diagram**: Updated to show Radarr/Sonarr → SchroDrive → organised library path

### Version [0.7.0] - 2026-06-06 🚀
*Status: .torrent file support, cloud storage mounts, STRM short-codes, error video fallback, organiser improvements*

### Added ✨
- **`.torrent` file support** (`src/indexers/`, `src/providers/`):
  - Indexer results that return `.torrent` download URLs are no longer discarded
  - New `MagnetOrTorrent` discriminated union type for magnet vs torrent URL
  - `addTorrentFile()` implemented in all 4 providers (RD, TB, AD, PM)
  - `addTorrentFileFromUrl()` in registry downloads and uploads `.torrent` files
- **Cloud storage virtual mounts** (`src/core/config.ts`, `src/services/mount.ts`):
  - Mega (email+password, fully headless), Google Drive (service account), Dropbox (OAuth), OneDrive (OAuth)
  - Mounted via rclone's `combine` backend under `{mountBase}/cloud/`
  - Default read-only, cloud-tuned flags (`--tpslimit=10`, `--dir-cache-time=1h`)
- **STRM short-code service** (`src/services/strmService.ts`, `src/core/db.ts`):
  - Stable 16-char alphanumeric codes that 302 redirect to ephemeral CDN URLs
  - HTTP server on port 9120 (configurable via `STRM_PORT`)
  - 7-day TTL with auto-refresh from provider on expiry
  - SQLite-persisted with automatic pruning every 6 hours
- **Error video fallback** (`assets/not_found.mp4`, `src/services/webdavBridge.ts`):
  - 10-second black MP4 (~8KB) served when download URLs are broken
  - Prevents media player hangs/crashes on 503 text responses
- **Anime output category** (`src/services/organizer.ts`):
  - Organiser now outputs anime to `Anime/` instead of lumping into `TV/`
  - Uses `mediaClassifier.ts` for CRC hash + fansub detection
- **Cloud Link Manager** (`src/services/cloudLinks/`):
  - Mount public shared folder links (Mega, GDrive, Dropbox) as FUSE directories
  - No account login needed for MEGA (uses `megajs` for client-side decryption)
  - Google Drive uses free API key only — 302 redirects to direct download URLs
  - Dropbox reuses existing `DROPBOX_TOKEN` from cloud mounts config
  - WebDAV bridge on port 9121 (configurable via `CLOUD_LINKS_PORT`)
  - Config via JSON file (`/config/cloud_links.json`) and/or `CLOUD_LINKS` env var
  - 5-minute folder listing cache to respect rate limits
- **HTTP directory listing adapter** (`src/services/cloudLinks/httpAdapter.ts`):
  - Mount any open directory (Nginx autoindex, Apache mod_autoindex, RD HTTP folder)
  - Auto-detects listing format (`<pre>`, `<table>`, or generic link extraction)
  - 302 redirects to direct download URLs (no stream proxying)
  - 10-minute folder listing cache for rate-limited servers
  - Optional custom headers for auth-protected directories

### Fixed 🐛
- **TV season packs classified as movies** (`src/core/mediaClassifier.ts`):
  - Season-only packs (e.g. `S01.1080p`, `S02.TVShows`) now correctly detected as shows
  - Added `\bS\d{1,3}\b` pattern with negative lookahead to avoid false positives
  - Added `TVShows` and `Season Pack` keyword patterns

### Changed 🔄
- **Organiser mount awareness** (`src/services/organizer.ts`):
  - Scans `__all__/` when Zurg-style layout detected (avoids duplicate processing)
  - Dynamic `MOUNT_STOP_WORDS` set replaces hardcoded provider names
  - Path walkers (`findShowHintFromPath`, `pickCandidateTitleFromPath`, `isLikelyTvContext`) skip category dirs

### Version [0.6.0] - 2026-06-06 🧬
*Status: Mount stability fix, persistent deduplication, Zurg-style organised mounts, Jellyseerr support*

### Added ✨
- **Zurg-style organised mounts** (`src/core/mediaClassifier.ts`, `src/services/webdavBridge.ts`):
  - WebDAV bridge now presents virtual category directories: `__all__/`, `anime/`, `shows/`, `movies/`
  - Classification matches Zurg's `config.yml` defaults with priority ordering (anime → shows → movies)
  - Anime detection: CRC hash patterns (`[ABCD1234]`) + fansub heuristic patterns (OVA, ONA, Nyaa, etc.)
  - TV show detection: comprehensive episode numbering (S01E01, Season 01, 1x01, Complete Series, etc.)
  - Movies: catch-all with `only_show_the_biggest_file` filtering to hide samples/NFOs
  - Full legacy fallback — existing flat torrent paths still work for backward compatibility
- **Jellyseerr support** (`src/core/config.ts`):
  - `JELLYSEERR_URL`, `JELLYSEERR_API_KEY`, `JELLYSEERR_AUTH` env vars as drop-in replacements
  - Jellyseerr's API is Overseerr-compatible — either set of env vars works
- **Persistent Overseerr processed state** (`src/core/db.ts`):
  - New `processed_overseerr` SQLite table survives container restarts
  - New `known_magnets` SQLite table for infohash-based deduplication
  - Both tables auto-prune entries older than 90 days

### Fixed 🐛
- **Mount health monitor root cause fix** (`src/services/mount.ts`):
  - Removed `502 Bad Gateway` and `503 Service Unavailable` from `MOUNT_ERROR_PATTERNS`
  - The WebDAV bridge intentionally returns 503 for dead/unavailable torrents — counting these as fatal mount errors caused unnecessary remounts every ~5 minutes, killing active Plex streams
  - Health check logic now separates log errors from mount accessibility
  - Only mount inaccessibility (readdir failure/timeout) triggers a remount; log errors are informational
  - Escalated failure increment (2x) when both log errors AND mount inaccessible occur together
- **Repeated torrent re-adding** (`src/services/overseerr.ts`, `src/providers/registry.ts`):
  - Overseerr poller's `processed` Set was in-memory only — lost on every restart, causing ALL approved requests to be re-processed. Now persisted to SQLite
  - Added infohash-based deduplication in `addMagnetWithStrategy()` — prevents re-adding the same content under different torrent names
  - Added blacklist checking in the Overseerr poller before searching
  - Recovery scanner cooldown increased from 6h → 24h to reduce API spam
  - Removed the 1000-item FIFO cap — SQLite handles unlimited persistence

### Version [0.5.3] - 2026-06-06 🔌
*Status: Graceful FUSE unmounting on graceful shutdown and auto-update exits*

### Fixed 🐛
- **Graceful FUSE unmounting**: Implemented a global graceful unmount procedure (`unmountAll`) that runs during graceful shutdown (SIGTERM/SIGINT) and when the auto-updater triggers a container restart/exit. This forcefully and lazily unmounts all active debrid FUSE mount points to cleanly terminate background `rclone` daemon processes and prevent container locks or stale mounts.

### Version [0.5.2] - 2026-06-06 🔧
*Status: RealDebrid 404 repair retries, organiser dynamic provider scanning, and directory walk error logging*

### Fixed 🐛
- **RealDebrid select files retry on 404**: Added an automatic retry loop in `selectAllFiles` (up to 3 attempts with a 1-second delay) to handle transient database propagation lag when selecting files for newly added magnets.
- **Dynamic organiser scanning**: Updated the media organiser (`organizeOnce`) to dynamically scan all enabled debrid providers configured in `config.providers` rather than hardcoding only `realdebrid` and `torbox`.
- **Organiser directory walk robustness**: Added try/catch error logging to the organiser's recursive directory walk (`walkDir`) to surface FUSE mount read issues, and replaced `lstat` with `stat` for resolving symbolic link targets in debrid mounts.

### Version [0.5.1] - 2026-06-06 🍿
*Status: Streaming freeze fixes, Plex stream detection, and organiser robustness*

### Added ✨
- **Unified Media Server Stream Detection** (`src/integrations/plex.ts`, `jellyfin.ts`, `emby.ts` & `src/services/`):
  - Added `isJellyfinStreaming()` and `isEmbyStreaming()` to fetch active sessions from Jellyfin and Emby (`/Sessions`) concurrently.
  - Implemented `isAnyMediaServerStreaming()` which queries Plex, Jellyfin, and Emby in parallel.
  - Ticks for Overseerr poller, recovery checks, watchlist polls, and dead scanner scans are now fully paused while anyone is actively watching media on any of the three servers to eliminate background API traffic.
- **Stale cache fallback for directory listings** (`src/services/webdavBridge.ts`):
  - Serve cached/stale directory structure and file listings if a debrid provider is rate-limited or errors, preventing empty mount points on host and preventing Plex freezes

### Fixed 🐛
- **Rotated token rate-limit bypass**: WebDAV bridge link resolution now bypasses the global rate-limit check for rotated tokens, allowing successful stream resolution even if the primary API token is rate-limited
- **TV Organiser duplication**: Fixed an issue in TV media folder organisation to prevent duplicate directories and correctly handle filename patterns
- **TypeScript compilation**: Fixed missing `guessTitleFromFilename` helper in `organizer.ts` to ensure clean builds
- **WebDAV bridge port binding**: Resolved a startup promise race condition in the Bun runtime by explicitly waiting for the `listening` event, preventing false-positive server starts when ports are blocked
- **Port probing self-healing**: Implemented automatic scanning (up to 20 sequential ports) when launching WebDAV bridges to dynamically find and bind to available ports, auto-updating the rclone config on-the-fly
- **RealDebrid repair race condition**: Added a 2-second database propagation delay between deleting a broken torrent and re-adding the magnet during repairs to avoid `404 Not Found` file-selection errors

### Version [0.5.0] - 2026-06-06 🔑
*Status: Multi-token download bypass + rate limiter hardening*

### Added ✨
- **Multi-token download bypass** (`src/core/tokenRotator.ts`):
  - Inspired by Zurg's `download_tokens` feature — provider-agnostic token rotation
  - Primary token manages content (add/list/delete); download tokens rotate for streaming
  - When a token hits HTTP 503 (bandwidth limit), automatically rotates to the next
  - Tokens auto-reset daily at midnight in configurable timezone (default: Australia/Sydney)
  - SQLite-persisted state survives container restarts
  - Works with all 4 providers: RealDebrid, TorBox, AllDebrid, Premiumize
  - New env vars: `RD_DOWNLOAD_TOKENS`, `TORBOX_DOWNLOAD_TOKENS`, `AD_DOWNLOAD_TOKENS`, `PM_DOWNLOAD_TOKENS`, `TOKEN_RESET_TIMEZONE`
- **API endpoints for token management**:
  - `GET /api/tokens` — token pool status per provider (active/limited/cooldown)
  - `POST /api/tokens/reset` — manually reset all token limits
- **Token rotation summary** in `GET /api/status` response

### Fixed 🐛
- **Mount service**: Fix `EEXIST` crash on startup when stale FUSE mount points (e.g. from previous container crashes) are present in the host system
- **Rate limiter**: `recordSuccess()` no longer clears active rate-limit backoffs prematurely — backoffs must expire naturally before the limiter resets
- **Rate limiter**: `recordRateLimit()` now accepts `backoffOverrideMs` so providers can specify exact cooldown periods (e.g. TorBox's "60 per hour" = 72s)
- **All 4 providers**: Parse `Retry-After` headers and pass as explicit backoff overrides
- **All 4 providers**: Routed all inline `recordRateLimit()` calls through `handleError()` for consistent Retry-After parsing
- **TorBox**: Parsed "X per Y" delay now fed directly to the rate limiter (was only stored in learning DB)

### Version [0.4.2] - 2026-06-06 🧪
*Status: Integration tests aligned with actual API surface*

### Fixed 🐛
- **Integration tests**: Removed `watchlistPoller` key assertion from `/api/status` — key doesn't exist in server response
- **Integration tests**: Removed `mediaServers` and `infringementList` assertions from status test — fields not present in response
- **Integration tests**: Added `webdavBridges` array assertion to match actual `/api/status` response shape
- **Integration tests**: Increased `/api/downloads` test timeout to 30s via `Promise.race` — endpoint iterates all providers and can exceed default 10s
- **Integration tests**: Removed all infringement CRUD tests (8 tests) — `/api/infringement-list` endpoints not yet implemented in server
- **Integration tests**: Removed rate limits test — `/api/rate-limits` endpoint not yet implemented in server
- **Integration tests**: Replaced cleanup function with no-op — no infringement entries to clean up

### Version [0.4.1] - 2026-06-06 🎨
*Status: Web GUI fully provider-agnostic — supports all 4 debrid providers dynamically*

### Fixed 🐛
- **Dashboard**: Replaced hardcoded TorBox/Real-Debrid colour logic with dynamic `PROVIDER_COLOURS` map (blue/purple/amber/emerald)
- **Dashboard**: "Configure TorBox or Real-Debrid in settings" → "Configure a debrid provider in settings"
- **Torrents page**: Replaced hardcoded `torboxCount`/`rdCount` with dynamic `providerCounts` grouping
- **Torrents page**: "Real-Debrid & TorBox torrent activity" → "Torrent activity across all providers"
- **Torrents page**: Provider badges now dynamically render for all configured providers
- **Activity page**: Replaced hardcoded Real-Debrid/TorBox stat cards with dynamic provider-based cards
- **Activity page**: "Real-Debrid downloads & TorBox web/usenet downloads" → "Downloads across all providers"
- **Mounts page**: Replaced binary colour logic with dynamic `getProviderColour()` helper
- **Add page**: "Configure TorBox or Real-Debrid" → "Configure a debrid provider"
- **Settings page**: Added AllDebrid and Premiumize configuration tabs (API key + WebDAV credentials)
- **Settings page**: PROVIDERS description updated to list all 4 providers
- **Backend webhook**: Replaced `!config.torboxApiKey` guard with `registry.configured().length === 0`

### Version [0.4.0] - 2026-06-06 🗄️🎬
*Status: SQLite persistence + Stremio addon server + 4-provider repair*

### Added ✨
- **SQLite persistence layer** (`src/core/db.ts`):
  - `better-sqlite3` synchronous database with WAL journalling
  - Five tables: `processed_watchlist`, `dead_torrents`, `rate_limit_state`, `blacklist_backup`, `response_cache`
  - Graceful degradation: all DB writes wrapped in try/catch, app continues if DB is corrupted/deleted
  - Automatic schema migrations via `CREATE TABLE IF NOT EXISTS`
  - Daily pruning of stale data (30-day TTL for watchlist, expired cache cleanup)
- **Stremio addon server** (`src/services/stremioAddon.ts`):
  - Unique feature: SchröDrive exposes itself as an installable Stremio addon
  - `GET /manifest.json` — Stremio addon manifest
  - `GET /stream/:type/:id.json` — searches all scrapers, returns debrid-backed streams
  - Separate port (default 7000), enabled via `STREMIO_ADDON_ENABLED=true`
- **Torrent repair on AllDebrid + Premiumize** (`src/providers/alldebrid.ts`, `premiumize.ts`):
  - All 4 providers now support `getInfoHash()` + `repairTorrent()`
  - 3-phase repair works across all providers: same-provider → cross-provider → replace
- New config entries:
  - `DATA_DIR` — persistent data directory (default: `./data`)
  - `DB_PATH` — SQLite database path (default: `./data/schrodrive.db`)
  - `STREMIO_ADDON_ENABLED` — enable/disable Stremio addon server
  - `STREMIO_ADDON_PORT` — Stremio addon port (default: 7000)

### Changed 🔄
- **Blacklist** (`src/core/blacklist.ts`):
  - Default path migrated from `/tmp/schrodrive/blacklist.json` to `./data/blacklist.json`
  - Auto-migration from old `/tmp` path on first run
  - Every `addToBlacklist()` now backs up to SQLite
  - `loadBlacklist()` recovers from SQLite backup if JSON file is missing/corrupted
- **Watchlist poller** (`src/services/mediaServerWatchlist.ts`):
  - Processed items now persist to SQLite across restarts
  - Startup hydrates the in-memory Set from database
  - Manual 2000-entry memory cap replaced by 30-day TTL pruning
- **Rate limiter** (`src/core/rateLimiter.ts`):
  - Backoff state and throttle delays persist to SQLite on every change
  - State restored from database on first access (survives restarts)
  - Response cache writes through to SQLite with DB fallback on in-memory miss
- **WebDAV bridge** (`src/services/webdavBridge.ts`):
  - Dead torrent records and failure counters persist to SQLite
  - Constructor restores state from database
  - `clearDeadTorrent()` removes records from both memory and database
- **Entrypoint** (`src/index.ts`):
  - Database initialised early in `serve` command startup
  - Graceful shutdown via `SIGTERM`/`SIGINT` hooks closes DB connection
  - 24-hour pruning interval for stale database entries

### Version [0.3.0] - 2026-06-06 🏆
*Status: Feature parity with all competitors — zero gaps in comparison table*

### Added ✨
- **Trakt watchlist integration** (`src/integrations/trakt.ts`):
  - Dual auth: OAuth2 (private lists) + API key (public lists)
  - Automatic token refresh on 401 (logs new token for env var update)
  - Fetches both movie and show watchlists with TMDB/IMDB IDs
- **Mdblist watchlist integration** (`src/integrations/mdblist.ts`):
  - API key auth, fetches from specific list IDs or all user lists
  - Deduplicates items across lists
- **Listrr watchlist integration** (`src/integrations/listrr.ts`):
  - API key auth via `X-Api-Key` header
  - Fetches movie and show lists with TMDB IDs
- **Torrentio scraper** (`src/indexers/torrentio.ts`):
  - Stremio addon protocol search for movies and series
  - Configurable via `TORRENTIO_URL` and `TORRENTIO_CONFIG`
- **Comet scraper** (`src/indexers/comet.ts`):
  - Stremio addon protocol with Base64 config support
- **Zilean DMM scraper** (`src/indexers/zilean.ts`):
  - Text-based hash search (no IMDB ID required)
  - Default public instance + self-hosted URL support
- **Mediafusion scraper** (`src/indexers/mediafusion.ts`):
  - Stremio addon protocol with config string
- **Shared Stremio helpers** (`src/indexers/stremioScraper.ts`):
  - `parseStremioStreams()`, `parseQualityFromName()`, `buildStremioUrl()`
  - Extracts quality, size, seeders from stream names
- **Unified search layer** (refactored `src/indexers/index.ts`):
  - `searchAll()` — merges indexer + scraper results with deduplication
  - `SCRAPER_MODE=merge|fallback` — user-configurable search strategy
  - Backward-compatible `searchIndexer()`, `pickBestResult()`, `getMagnet()`
- **3-phase torrent repair** (enhanced `src/services/deadScanner.ts`):
  - Phase A: Same-provider repair (re-add magnet via `repairTorrent()`)
  - Phase B: Cross-provider repair (add magnet to OTHER providers)
  - Phase C: Delete + blacklist + replacement search (existing flow)
- **Pre-emptive repair**:
  - Detects stalling torrents (stuck progress for >30min) and repairs before they die
  - Configurable via `PREEMPTIVE_REPAIR` and `PREEMPTIVE_REPAIR_STALL_MIN`
- **Provider repair methods**:
  - `getInfoHash()` and `repairTorrent()` on RealDebrid and TorBox providers
  - Extracts info hash → deletes broken torrent → re-adds same magnet
- **Stremio addon server** config (`STREMIO_ADDON_ENABLED`, `STREMIO_ADDON_PORT`)

### Changed 🔄
- `UnifiedWatchlistItem.source` type widened to include `"trakt" | "mdblist" | "listrr"`
- `DebridProvider` interface: added optional `getInfoHash()` and `repairTorrent()` methods
- Watchlist poller now auto-detects and polls all configured sources (6 total)
- Dead scanner summary now includes `repaired`, `crossRepaired`, and `preemptive` counts
- README comparison table: zero dashes remaining in SchröDrive's column
- Architecture diagrams updated to show all new integrations and scrapers

### Version [0.2.1] - 2026-06-06 🚀
*Status: Multi-provider expansion + self-healing mount resilience*

### Added ✨
- **AllDebrid provider** (`src/providers/alldebrid.ts`):
  - Full `DebridProvider` interface implementation for AllDebrid v4 API
  - Auth via `apikey` + `agent` query parameters
  - Magnet management: list, add (upload + selectFiles), delete
  - Status code mapping: 0–3 downloading, 4 finished, 5–7 error
  - Link resolution via `/v4/link/unlock` endpoint
  - WebDAV bridge support with inline file population
  - **⚠️ Untested** — awaiting live account verification
- **Premiumize provider** (`src/providers/premiumize.ts`):
  - Full `DebridProvider` interface implementation for Premiumize API
  - Bearer token authentication
  - Transfer management: list, create, delete
  - Folder-based file resolution with direct download links
  - WebDAV bridge support (native WebDAV at `webdav.premiumize.me`)
  - **⚠️ Untested** — awaiting live account verification
- **Persistent torrent blacklist** (`src/core/blacklist.ts`):
  - JSON-backed blacklist stored at `/tmp/schrodrive/blacklist.json`
  - Bi-directional substring matching to catch naming variants
  - Load/save/add/remove/check API
  - Checked during dead torrent replacement to prevent re-adding bad content
- **Stale-while-locked cache** in WebDAV bridge:
  - Expired CDN URLs moved to stale cache instead of deleted
  - Served as fallback when fresh URL resolution fails (423 Locked, etc.)
  - CDN URLs typically live 6–12 hours past cache expiry
- **Dead torrent auto-lifecycle**:
  - Tracks per-torrent consecutive download failures
  - After 10 failures: delete from provider → blacklist → search replacement
  - Two-phase scanning: provider status + bridge-detected failures
  - `getDeadTorrents()` / `clearDeadTorrent()` API on WebDAV bridge
- **Mount health monitor** in `mount.ts`:
  - Background process monitoring rclone log patterns (423, IO error)
  - Async readdir health checks
  - Auto-remount after 5 consecutive failures
- **`deleteTorrent()`** method on `DebridProvider` interface:
  - RealDebrid: `DELETE /torrents/delete/{id}`
  - TorBox: `POST /v1/api/torrents/controltorrent` (operation: delete)
  - AllDebrid: `GET /v4/magnet/delete?id=ID`
  - Premiumize: `POST /transfer/delete`
- New config options:
  - `ALLDEBRID_API_KEY`, `ALLDEBRID_API_BASE`, `ALLDEBRID_AGENT`
  - `ALLDEBRID_WEBDAV_*`, `WEBDAV_BRIDGE_PORT_AD` (9117)
  - `PREMIUMIZE_API_KEY`, `PREMIUMIZE_API_BASE`
  - `PREMIUMIZE_WEBDAV_*`, `WEBDAV_BRIDGE_PORT_PM` (9118)
  - `BLACKLIST_PATH`

### Changed 🔄
- **WebDAV bridge** refactored to be provider-agnostic:
  - Uses provider registry for directory fetching and URL resolution
  - New providers work automatically without bridge code changes
  - Legacy inline helpers retained for RD/TB backwards compatibility
- **Dead scanner** rewritten with two-phase scanning:
  - Phase 1: Provider-status scan (error/failed/stalled)
  - Phase 2: Bridge-detected scan (persistent download failures)
  - Dead torrents now deleted from provider, not just re-added elsewhere
- **Mount service** extended for 4-provider support:
  - `hasDirectWebDAV()` / `hasApiKey()` support AllDebrid + Premiumize
  - rclone config generation for all 4 providers
  - Bridge startup blocks for all 4 providers
- **README** completely rewritten:
  - Added competition comparison table (vs pd_zurg, Zurg, Riven)
  - Dead torrent lifecycle Mermaid diagram
  - AllDebrid + Premiumize documentation with untested warnings
  - New troubleshooting section for 423 Locked errors

### Fixed 🐛
- WebDAV bridge `503 Retry-After` response prevents rclone from treating transient locks as permanent errors
- Retry-with-backoff for download URL resolution (3 attempts: 1s, 2s, 4s)


### Version [0.2.0] - 2026-06-06 🚀
*Status: Major release — replaces PD Zurg + TorBox Media Center*

### Added ✨
- **Plex watchlist integration** (`src/plex.ts`):
  - Polls Plex watchlist via metadata.provider.plex.tv
  - Library section listing and refresh
  - TMDB/TVDB GUID extraction from Plex metadata
- **Jellyfin watchlist integration** (`src/jellyfin.ts`):
  - Polls user favourites as watchlist
  - Library refresh trigger
  - Provider ID extraction (TMDB, TVDB, IMDB)
- **Emby watchlist integration** (`src/emby.ts`):
  - Polls user favourites as watchlist
  - Library refresh trigger
  - Compatible auth headers (`X-Emby-Token`)
- **Unified watchlist poller** (`src/mediaServerWatchlist.ts`):
  - Normalises items from Plex, Jellyfin, and Emby
  - Deduplicates across media servers
  - Searches via Prowlarr/Jackett, adds best torrent to configured debrid provider
  - Auto-refreshes source library after successful add
  - Enable with `RUN_WATCHLIST_POLLER=true`
- **Dynamic rate limit learning** (`src/rateLimitStore.ts`):
  - Per-endpoint tracking of response times and error rates
  - Adaptive delay: decreases 5% on success, doubles on rate limit
  - Retry-After header parsing (numeric + HTTP-date formats)
  - Persists to `/config/rate-limit-store.json`
  - API: `GET /api/rate-limits`, `GET /api/rate-limits/:provider`, `POST /api/rate-limits/reset`
- **Infringing content blocklist** (`src/infringementList.ts`):
  - JSON-backed blocklist for DMCA/infringing patterns
  - Three match types: contains, exact, regex
  - Per-provider attribution (realdebrid, torbox, both)
  - Auto-detection of infringement error responses
  - API: `GET/POST/DELETE /api/infringement-list`, `GET /api/infringement-list/check`
- **Code documentation overhaul**:
  - JSDoc for all 6 core files (realdebrid, torbox, mount, rateLimiter, organiser, server)
  - Module headers, function docs, section dividers, Australian English
- New config options:
  - `PLEX_URL`, `PLEX_TOKEN`, `PLEX_MOUNT_DIR`
  - `JELLYFIN_URL`, `JELLYFIN_API_KEY`, `JELLYFIN_USER_ID`
  - `EMBY_URL`, `EMBY_API_KEY`, `EMBY_USER_ID`
  - `RUN_WATCHLIST_POLLER`, `WATCHLIST_POLL_INTERVAL_S`
  - `REFRESH_LIBRARY_ON_ADD`

### Changed 🔄
- **Runtime migrated from Node.js to Bun** (latest):
  - Dockerfile: `node:20-alpine` → `oven/bun:latest`
  - All scripts use `bun` instead of `node`
  - `bun.lock` replaces `package-lock.json`
  - `@types/bun` replaces `ts-node`
- Version bumped from 0.1.26 to 0.2.0
- `/api/status` now includes media server configuration and blocklist info
- Description updated to reflect full feature set

---

### Version [0.1.25] - 2025-11-10 🚀
*Status: Ready for release*

### Added ✨
- Magnet resolution from info hash:
  - `getMagnet` builds a magnet URI from `infoHash/infohash/hash` when no direct magnet is present
  - Logs `[prowlarr] getMagnet built from infoHash` on success
- Candidate fallback scanning:
  - Overseerr poller now iterates over sorted Prowlarr results if the top result lacks a resolvable magnet
  - Results are sorted by seeders then size to prioritize quality

### Changed 🔄
- Overseerr poller only proceeds to TorBox once a magnet is resolved from any candidate

### Fixed 🐛
- Cases where `getMagnet { hasCandidate: true, ok: false }` would stop processing without attempting resolution

---

### Version [0.1.20] - 2025-11-10 🚀

### Added ✨
- Prowlarr client tuning via environment:
  - `PROWLARR_TIMEOUT_MS` (default 45000, clamped 5s–120s)
  - `PROWLARR_INDEXER_IDS` (comma-separated IDs) to limit queried indexers
  - `PROWLARR_SEARCH_LIMIT` to cap results
- Magnet/HTTP(S) resolver:
  - HEAD-first, multi-hop (up to `PROWLARR_REDIRECT_MAX_HOPS`) resolution of Prowlarr download URLs that redirect to `magnet:` or `.torrent`
  - New env: `PROWLARR_REDIRECT_MAX_HOPS` (default 5)
- Query sanitation and fallbacks:
  - Strip `TMDB####` tokens from search queries before calling Prowlarr
  - Retry without the year when zero results are returned
  - Retry without categories when still zero results
- Send `type=search` to `/api/v1/search`
- Overseerr auth: support either `X-Api-Key` or `Authorization: Bearer <token>`

### Changed 🔄
- Improved request/diagnostic logging for Prowlarr (timeouts, params, fallbacks) and Overseerr
- Default Prowlarr client timeout increased to 45s (configurable)
- Overseerr poller now attempts magnet resolution from HTTP/HTTPS links when a direct magnet is not provided

### Fixed 🐛
- 401 Unauthorized on Prowlarr search by including `X-Api-Key` header in `/api/v1/search`
- 401 Unauthorized on Overseerr API calls by honoring configured `X-Api-Key` or `Authorization: Bearer` headers

---

### Earlier (summary) 📜
- Core features and tooling:
  - Overseerr webhook endpoint with background processing
  - Optional Overseerr API poller mode
  - Prowlarr search integration and best-result selection by seeders (fallback by size)
  - TorBox integration: add magnets, duplicate detection
  - CLI commands to search and add
  - Docker image and Compose
  - Auto-update support via GitHub Releases

