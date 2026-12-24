import { startBouncer } from "./services/bouncer";
import { startTorboxQueue } from "./services/torboxQueue";
import type { TorBoxProvider } from "./providers/torbox";
import { startLocalTorrents, stopLocalTorrents } from "./services/localTorrents";
import { startLocalFallback, stopLocalFallback } from "./services/localFallback";
import { scheduleStartupDoctor } from "./services/doctor";
import { schedulePeriodicHeal } from "./services/plexHeal";
import { scheduleDatabaseBackups } from "./core/db";
import { cancelPlexScans } from "./integrations/plex";
import { Command } from "commander";
import { startServer } from "./server";
import { searchIndexer, pickBestResult, getMagnet, getProviderName } from "./indexers/index";
import { registry } from "./providers";
import { mountVirtualDrive, unmountAll, getConfiguredMountReadiness, getExternalWebdavStatus } from "./services/mount";
import { scanDeadOnce, startDeadScanner } from "./services/deadScanner";
import { startCacheWarmer } from "./services/cacheWarmer";
import { startStartWarmer } from "./services/startWarmer";
import { startAnalysisBackfill } from "./services/analysisBackfill";
import { organizeOnce, startOrganizerWatch } from "./services/organizer";
import { startWatchlistPoller } from "./services/mediaServerWatchlist";
import { startStremioAddonServer } from "./services/stremioAddon";
import { config } from "./core/config";
import { getDb, closeDb, pruneOldEntries, pruneExpiredStrmCodes } from "./core/db";
import { startStrmServer, stopStrmServer } from "./services/strmService";
import { startCloudLinksBridge, stopCloudLinksBridge } from "./services/cloudLinks/bridge";
import { startArrBridge, stopArrBridge } from "./services/arrBridge";
import { startProviderReconciliation } from "./services/providerReconciliationRuntime";
import type { ProviderReconciliationWorker } from "./services/providerReconciliation";

const program = new Command();
program
  .name("schrodrive")
  .description("CLI/Webhook tool to integrate Overseerr with Prowlarr/Jackett and debrid providers (plus API poller mode)")
  .version("0.1.0");

program
  .command("serve")
  .description("Start the webhook HTTP server")
  .action(async () => {
    // Initialise SQLite database early in the startup sequence
    try {
      getDb();
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][serve] Database initialisation failed (non-fatal): ${err?.message}`);
    }

    // One stray error in a background job must not take every mount down
    // with it: Plex would then mark every file unavailable. Log and carry on.
    process.on("unhandledRejection", (reason: any) => {
      console.error(`[${new Date().toISOString()}][serve] Unhandled error in a background task (kept running):`, reason?.stack || reason);
    });
    process.on("uncaughtException", (err: any) => {
      console.error(`[${new Date().toISOString()}][serve] Uncaught error (kept running):`, err?.stack || err);
    });

    // Register graceful shutdown handlers
    let providerReconciliationWorker: ProviderReconciliationWorker | undefined;
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Stop Plex scanning first: a scan that sees the mounts gone marks
      // every file under them unavailable
      const stopped = await cancelPlexScans().catch(() => 0);
      if (stopped) console.log(`[${new Date().toISOString()}][serve] Asked Plex to pause library scans while mounts restart`);
      console.log(`[${new Date().toISOString()}][serve] Shutting down — unmounting FUSE drives...`);
      try {
        unmountAll();
      } catch (err: any) {
        console.error(`[${new Date().toISOString()}][serve] Error during FUSE unmount (non-fatal): ${err?.message}`);
      }

      console.log(`[${new Date().toISOString()}][serve] Waiting 3 seconds for FUSE mounts to clear...`);
      stopStrmServer().catch(() => {});
      stopCloudLinksBridge().catch(() => {});
      stopArrBridge().catch(() => {});
      stopLocalFallback();
      const torrentsStopped = stopLocalTorrents().catch(() => {});
      providerReconciliationWorker?.stop();
      setTimeout(async () => {
        await torrentsStopped;
        console.log(`[${new Date().toISOString()}][serve] Closing database and exiting...`);
        closeDb();
        process.exit(0);
      }, 3000);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    // Schedule database pruning every 24 hours
    const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
    setInterval(() => {
      try {
        pruneOldEntries();
        pruneExpiredStrmCodes();
      } catch (err: any) {
        console.error(`[${new Date().toISOString()}][serve] Scheduled prune failed: ${err?.message}`);
      }
    }, PRUNE_INTERVAL_MS);

    // Start additional services if enabled via environment variables
    const promises: Promise<void>[] = [];
    
    if (config.runMount) {
      console.log("[serve] Starting virtual drive mount (RUN_MOUNT=true)");

      // Start cloud links bridge BEFORE mount so rclone can connect to it
      if (config.cloudLinksEnabled) {
        console.log("[serve] Starting Cloud Links WebDAV bridge (CLOUD_LINKS_ENABLED=true)");
        await startCloudLinksBridge().catch((err: any) => {
          console.error(`[serve] Cloud Links bridge failed to start (non-fatal): ${err?.message}`);
        });
      }

      // The provider reconciliation worker submits Arr rescans against this
      // mount. Wait until mountVirtualDrive has established the visible paths
      // before starting the worker below; otherwise Arr can reject the first
      // scan as a missing file during FUSE startup.
      // Mounts are missing until they're up again; a scan running now would
      // mark their files unavailable. The recovery rescan follows once healthy
      await cancelPlexScans().catch(() => 0);
      await mountVirtualDrive().catch((err: any) => {
        console.error(`[${new Date().toISOString()}][serve] Virtual drive mount failed (non-fatal): ${err?.message}`);
      });
      startCacheWarmer();
      startStartWarmer();
      scheduleStartupDoctor();
      scheduleDatabaseBackups();
      const mountsReady = async () => (await getConfiguredMountReadiness()).every((r) => r.ready) && getExternalWebdavStatus().every((w) => w.healthy);
      schedulePeriodicHeal(mountsReady);
      startAnalysisBackfill(mountsReady);
    }
    
    if (config.runDeadScannerWatch) {
      console.log("[serve] Starting dead scanner watch (RUN_DEAD_SCANNER_WATCH=true)");
      promises.push(Promise.resolve(startDeadScanner()));
    } else if (config.runDeadScanner) {
      console.log("[serve] Running dead scanner once (RUN_DEAD_SCANNER=true)");
      promises.push(scanDeadOnce().then(() => {}));
    }

    if (config.runOrganizerWatch) {
      console.log("[serve] Starting organizer watch (RUN_ORGANIZER_WATCH=true)");
      promises.push(Promise.resolve(startOrganizerWatch()));
    }

    if (config.runWatchlistPoller) {
      console.log("[serve] Starting media server watchlist poller (RUN_WATCHLIST_POLLER=true)");
      startWatchlistPoller();
    }

    providerReconciliationWorker = startProviderReconciliation();
    
    // Start the main server
    startServer();

    // Start Stremio addon server (separate port)
    startStremioAddonServer();

    // Start STRM short-code service (port 9120)
    startStrmServer().catch((err: any) => {
      console.error(`[serve] Failed to start STRM service (non-fatal): ${err?.message}`);
    });

    // Keep TorBox's own queue moving
    const torbox = registry.enabled().find((p) => p.id === "torbox");
    if (torbox) startTorboxQueue(torbox as TorBoxProvider);
    startBouncer();

    // Start our own torrent client
    if (config.localTorrentsEnabled) {
      console.log("[serve] Starting local torrents (LOCAL_TORRENTS_ENABLED=true)");
      startLocalTorrents();
      startLocalFallback((id) => registry.get(id));
    }

    // Start *arr bridge (fake qBittorrent API for Radarr/Sonarr)
    if (config.arrBridgeEnabled) {
      console.log("[serve] Starting *arr bridge (ARR_BRIDGE_ENABLED=true)");
      startArrBridge().catch((err: any) => {
        console.error(`[serve] Failed to start *arr bridge (non-fatal): ${err?.message}`);
      });
    }
    
    // If additional services are running, handle their errors
    if (promises.length > 0) {
      Promise.allSettled(promises).then(results => {
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            console.error(`[serve] Additional service ${index} failed:`, result.reason);
          }
        });
      });
    }
  });

program
  .command("doctor")
  .description("Check the whole setup and explain anything that's wrong")
  .action(async () => {
    // The running server knows its mounts and bridges; ask it first
    try {
      const res = await fetch(`http://127.0.0.1:${config.port}/api/doctor?format=text`, { signal: AbortSignal.timeout(60000) });
      if (res.ok) {
        process.stdout.write(await res.text());
        process.exit(0);
      }
    } catch { /* not running: check what can be checked from here */ }
    const { runDoctor, formatDoctor } = await import("./services/doctor");
    console.log("(SchroDrive isn't running here, so mounts and bridges aren't checked)\n");
    console.log(formatDoctor(await runDoctor()));
    process.exit(0);
  });

program
  .command("mount")
  .description("Mount configured WebDAV providers (TorBox/Real-Debrid) via rclone")
  .action(async () => {
    await mountVirtualDrive();
  });

program
  .command("search")
  .description("Search indexer (Prowlarr/Jackett) for a query and print the best result")
  .argument("<query>", "Search terms")
  .option("-c, --categories <catComma>", "Comma separated category IDs")
  .option("-i, --indexer-ids <idsComma>", "Comma separated indexer IDs")
  .option("-l, --limit <n>", "Limit results", (v) => parseInt(v, 10))
  .action(async (query: string, opts: any) => {
    const categories = (opts.categories ? String(opts.categories).split(",").filter(Boolean) : undefined);
    const indexerIds = (opts.indexerIds ? String(opts.indexerIds).split(",").filter(Boolean) : undefined);
    const limit = opts.limit && Number.isFinite(opts.limit) ? Number(opts.limit) : undefined;

    const results = await searchIndexer(query, { categories, indexerIds, limit });
    const best = pickBestResult(results);
    const provider = getProviderName();
    console.log(JSON.stringify({ query, provider, best, resultsCount: results.length }, null, 2));
  });

program
  .command("add")
  .description("Add a torrent magnet to configured debrid providers; if --query is provided, search indexer and add the best magnet")
  .option("-m, --magnet <magnet>", "Magnet URI to add")
  .option("-q, --query <query>", "Query to search in indexer; best result will be added")
  .action(async (opts: any) => {
    if (!opts.magnet && !opts.query) {
      throw new Error("Provide either --magnet or --query");
    }

    let magnet: string | undefined = opts.magnet;
    let chosen: any = undefined;

    if (!magnet && opts.query) {
      const results = await searchIndexer(String(opts.query));
      chosen = pickBestResult(results);
      magnet = getMagnet(chosen);
    }

    if (!magnet) throw new Error("No magnet found");

    const { results } = await registry.addMagnetWithStrategy(magnet, chosen?.title, 'all');
    console.log(JSON.stringify({ ok: true, chosen, results }, null, 2));
  });

program
  .command("scan-dead")
  .description("Scan providers for dead torrents and attempt re-add via indexer to the opposite provider")
  .option("-w, --watch", "Run continuously on an interval")
  .action(async (opts: any) => {
    if (opts.watch) {
      startDeadScanner();
    } else {
      const res = await scanDeadOnce();
      console.log(JSON.stringify(res, null, 2));
    }
  });

program
  .command("organize")
  .description("Classify media and create a symlinked organized view under ORGANIZED_BASE")
  .option("-w, --watch", "Watch periodically and keep the organized view updated")
  .option("-n, --dry-run", "Don't create links, just log what would happen")
  .action(async (opts: any) => {
    if (opts.watch) {
      startOrganizerWatch();
    } else {
      await organizeOnce({ dryRun: !!opts.dryRun });
    }
  });

program.parseAsync(process.argv);
