/**
 * SchroDrive — Virtual Filesystem Mount Manager
 *
 * Handles mounting debrid provider filesystems via rclone. Supports two modes:
 *
 * 1. **Direct WebDAV** — When WebDAV credentials are provided (RD_WEBDAV_*,
 *    TORBOX_WEBDAV_*), rclone connects directly to the provider's WebDAV endpoint.
 *
 * 2. **Bridge mode** — When only API keys are available, SchroDrive starts a
 *    built-in WebDAV server ({@link WebDAVBridge}) that translates provider REST
 *    API calls into a filesystem view. rclone then mounts the local bridge.
 *
 * Manages FUSE mount lifecycle including stale mount cleanup, permission handling,
 * and post-mount verification. Rclone is spawned as a daemon process.
 *
 * Supports both Linux (FUSE/fusermount) and macOS (diskutil) mount management.
 *
 * @module mount
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";
import { spawnSync, spawn } from "child_process";
import { config, providersSet } from "../core/config";
import { WebDAVBridge } from "./webdavBridge";
import type { BridgeStatus } from "./webdavBridge";
import { waitForBridgeReady } from "./cloudLinks/bridge";
import { sleep, nonOverlapping } from "../core/utils";
import { requestPlexHeal, checkPlexLibrarySettings } from "./plexHeal";
import { cancelPlexScans } from "../integrations/plex";
import { rescanLocalFolder } from "./plexRepair";
import { mediaViews } from "../core/mediaClassifier";
import { startWebdavRefresher, type RefreshTarget } from "./webdavRefresher";

// ===========================================================================
// Module-level State
// ===========================================================================

/** Temporary directory for rclone config and logs. Initialised by mountVirtualDrive. */
let tmpDir = path.join(os.tmpdir(), "schrodrive");

interface RcloneRcCredentials {
  username: string;
  password: string;
}

/** Credentials are generated per provider and live only for this process. */
const activeRcloneRcCredentials = new Map<string, RcloneRcCredentials>();

/** Keep the RC port mapping identical for initial mounts, refreshes and remounts. */
function providerRcloneRcPort(providerName: string): number {
  if (config.mountRcloneRcPort <= 0) return 0;
  const providerIndex = config.providers.indexOf(providerName);
  return providerIndex >= 0 ? config.mountRcloneRcPort + providerIndex : 0;
}

function rcloneRcCredentials(providerName: string): RcloneRcCredentials {
  const existing = activeRcloneRcCredentials.get(providerName);
  if (existing) return existing;
  const credentials = {
    username: `schrodrive-${randomBytes(12).toString("hex")}`,
    password: randomBytes(24).toString("base64url"),
  };
  activeRcloneRcCredentials.set(providerName, credentials);
  return credentials;
}

function rcloneRcArgs(providerName: string): string[] {
  return rcloneRcArgsFor(providerName, providerRcloneRcPort(providerName));
}

function rcloneRcArgsFor(name: string, port: number): string[] {
  if (port <= 0) return [];
  const credentials = rcloneRcCredentials(name);
  return [
    "--rc",
    `--rc-addr=127.0.0.1:${port}`,
    `--rc-user=${credentials.username}`,
    `--rc-pass=${credentials.password}`,
  ];
}

/**
 * Works out how to launch a debrid provider mount.
 *
 * rclone cannot combine `--rc` with `--daemon`: the parent starts the remote
 * control server, then the daemonised child tries to bind the same port, fails
 * with "address already in use" and the mount never comes up. With RC enabled,
 * rclone therefore runs in the foreground as a detached child process instead.
 */
export function getRcloneLaunch(args: string[]): { args: string[]; detached: boolean } {
  const detached = args.includes("--rc");
  return { args: detached ? args : [...args, "--daemon"], detached };
}

/** Foreground (RC-enabled) rclone processes, keyed by mount path. */
const foregroundMounts = new Map<string, ReturnType<typeof spawn>>();
/** When each foreground rclone was started, keyed by mount path. */
const mountStartedAt = new Map<string, number>();

function spawnProviderMount(args: string[]) {
  const launch = getRcloneLaunch(args);
  const child = spawn(config.rclonePath, launch.args, { stdio: "inherit", detached: launch.detached });
  if (launch.detached) {
    child.unref();
    foregroundMounts.set(args[2], child); // args: mount <remote> <path> ...
    mountStartedAt.set(args[2], Date.now());
  }
  return child;
}

/** How long a mount may take to appear before the health monitor treats it as failed. */
export const MOUNT_STARTUP_GRACE_MS = Number(process.env.MOUNT_STARTUP_GRACE_MS) || 30 * 60_000;

/**
 * Whether a mount that isn't there yet is still starting rather than broken.
 *
 * Before it mounts, rclone reads the records of everything in its VFS cache.
 * With a large cache on spinning disks that takes minutes, especially when the
 * filesystem's own cache is cold. Remounting then kills rclone and starts the
 * read from scratch, so a monitor that gives up after a few minutes keeps the
 * mount down for good. While the process is alive, the path isn't a
 * mountpoint yet and it started within the grace period, leave it alone.
 */
export function mountStillStarting(opts: {
  mounted: boolean;
  alive: boolean;
  startedAt?: number;
  now?: number;
  graceMs?: number;
}): boolean {
  const { mounted, alive, startedAt, now = Date.now(), graceMs = MOUNT_STARTUP_GRACE_MS } = opts;
  return !mounted && alive && startedAt !== undefined && now - startedAt < graceMs;
}

function foregroundMountStarting(mountPath: string): { starting: boolean; minutes: number } {
  const child = foregroundMounts.get(mountPath);
  const startedAt = mountStartedAt.get(mountPath);
  if (!child || process.platform !== "linux") return { starting: false, minutes: 0 };
  let mounted = true;
  try {
    mounted = isMountpoint(mountPath, fs.readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return { starting: false, minutes: 0 };
  }
  const alive = child.exitCode === null && child.signalCode === null;
  return {
    starting: mountStillStarting({ mounted, alive, startedAt }),
    minutes: startedAt ? Math.round((Date.now() - startedAt) / 60_000) : 0,
  };
}

/** Asks a mount's rclone (by RC name and port) to re-read one folder. */
async function rcloneVfsRefresh(name: string, port: number, fsName: string, dir: string): Promise<boolean> {
  const { username, password } = rcloneRcCredentials(name);
  const body: Record<string, string> = { fs: fsName, recursive: "false" };
  if (dir) body.dir = dir;
  const res = await fetch(`http://127.0.0.1:${port}/vfs/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  return res.ok;
}

/** Returns the authenticated local RC endpoint for provider-scoped refreshes. */
export function getProviderRcloneRcRequest(providerName: string): {
  url: string;
  headers: Record<string, string>;
} | null {
  const port = providerRcloneRcPort(providerName);
  if (port <= 0) return null;
  const credentials = rcloneRcCredentials(providerName);
  const token = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
  return {
    url: `http://127.0.0.1:${port}/vfs/refresh`,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${token}`,
    },
  };
}

function displayRcloneArgs(args: string[]): string {
  return args
    .map((arg) => arg.startsWith("--rc-user=") ? "--rc-user=<redacted>" : arg.startsWith("--rc-pass=") ? "--rc-pass=<redacted>" : arg)
    .join(" ");
}

// ===========================================================================
// External WebDAV Mount Config
// ===========================================================================

/** Configuration for a single external WebDAV mount. */
interface WebdavMountConfig {
  /** Human-readable name — becomes the mount directory name. */
  name: string;
  /** WebDAV server URL. */
  url: string;
  /** Optional auth username. */
  username?: string;
  /** Optional auth password (will be obscured for rclone). */
  password?: string;
  /** Skip organiser for this mount (default: true — most WebDAVs are pre-sorted). */
  skipOrganiser?: boolean;
  /** Mount as read-only (default: true). */
  readOnly?: boolean;
  /**
   * Per-mount rclone options. Each key becomes an rclone --flag.
   * String values → --key=value, boolean true → --key, number → --key=number.
   * These override the built-in defaults (vfs-cache-mode, dir-cache-time, etc).
   *
   * Example:
   * ```json
   * {
   *   "vfs-cache-mode": "minimal",
   *   "vfs-cache-max-size": "50G",
   *   "dir-cache-time": "168h",
   *   "tpslimit": 10,
   *   "allow-other": true
   * }
   * ```
   */
  mountOptions?: Record<string, string | number | boolean>;
}

/** Loaded WebDAV mount entries — cached after first load. */
let _webdavMountEntries: WebdavMountConfig[] | null = null;

/**
 * Loads WebDAV mount configurations from file and/or env var.
 * Similar pattern to cloud_links.json loading.
 */
function loadWebdavMounts(): WebdavMountConfig[] {
  if (_webdavMountEntries !== null) return _webdavMountEntries;

  const entries: WebdavMountConfig[] = [];
  const seenNames = new Set<string>();

  // 1. Load from file
  const configFile = config.webdavMountsFile;
  if (configFile && fs.existsSync(configFile)) {
    try {
      const raw = fs.readFileSync(configFile, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isValidWebdavMount(item) && !seenNames.has(item.name)) {
            entries.push(item);
            seenNames.add(item.name);
          }
        }
      }
      console.log(`[${new Date().toISOString()}][mount] Loaded ${entries.length} WebDAV mount(s) from ${configFile}`);
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][mount] Failed to parse ${configFile}: ${err?.message}`);
    }
  }

  // 2. Merge from env var (JSON array)
  const envJson = config.webdavMountsJson;
  if (envJson) {
    try {
      const parsed = JSON.parse(envJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isValidWebdavMount(item) && !seenNames.has(item.name)) {
            entries.push(item);
            seenNames.add(item.name);
          }
        }
      }
    } catch (err: any) {
      console.error(`[${new Date().toISOString()}][mount] Failed to parse WEBDAV_MOUNTS env: ${err?.message}`);
    }
  }

  _webdavMountEntries = entries;
  return entries;
}

/** Validates a WebDAV mount config entry. */
function isValidWebdavMount(item: any): item is WebdavMountConfig {
  return (
    item &&
    typeof item.name === 'string' && item.name.length > 0 &&
    typeof item.url === 'string' && item.url.length > 0
  );
}

/**
 * Returns the list of WebDAV mount paths that the organiser SHOULD process.
 * These are entries with skipOrganiser explicitly set to false.
 */
export function getWebdavOrganiserRoots(): string[] {
  const entries = loadWebdavMounts();
  const roots: string[] = [];
  for (const e of entries) {
    if (e.skipOrganiser === false) {
      const mountName = e.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
      roots.push(path.join(config.mountBase, 'webdav', mountName));
    }
  }
  return roots;
}

// ===========================================================================
// Shared mount readiness guard
// ===========================================================================

export type MountReadiness = {
  ready: boolean;
  reason: "ready" | "not-mounted" | "unavailable";
  path?: string;
};

type MountReadinessProbe = {
  platform?: NodeJS.Platform;
  mountInfo?: string;
  readDir?: (mountPath: string) => Promise<string[]>;
};

function decodeMountInfoPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

function isMountpoint(pathname: string, mountInfo: string): boolean {
  const target = path.resolve(pathname);
  return mountInfo.split("\n").some((line) => {
    const separator = line.indexOf(" - ");
    if (separator < 0) return false;
    const fields = line.slice(0, separator).split(" ");
    return fields.length > 4 && path.resolve(decodeMountInfoPath(fields[4])) === target;
  });
}

async function readMountDirectory(mountPath: string): Promise<string[]> {
  return await Promise.race([
    fs.promises.readdir(mountPath),
    new Promise<string[]>((_resolve, reject) =>
      setTimeout(() => reject(new Error("mount readiness probe timed out")), 10_000),
    ),
  ]);
}

/**
 * Portable mountpoint check for platforms without a mount table (anything
 * without /proc mountinfo, e.g. macOS): a path is a mountpoint when its
 * device number differs from its parent directory's. Fail-closed (false)
 * when either stat fails.
 */
function isMountpointByDevice(pathname: string): boolean {
  try {
    const target = path.resolve(pathname);
    const parent = path.dirname(target);
    if (target === parent) return false;
    return fs.statSync(target).dev !== fs.statSync(parent).dev;
  } catch {
    return false;
  }
}

/**
 * Probes configured mount roots without treating an existing local directory
 * as a ready provider filesystem. On Linux, mountinfo proves that the path is
 * an actual mountpoint; readdir then proves that the mounted filesystem is
 * responding. A successful empty response remains a valid, observed empty
 * filesystem and is distinct from an unobservable mount.
 *
 * On platforms without a mount table (e.g. macOS), mountpoint-ness falls
 * back to comparing device numbers of the path and its parent, so a plain
 * local directory is never mistaken for a ready provider filesystem there
 * either — previously the mountpoint check was silently skipped off-Linux
 * and any readable directory reported ready (fail-open).
 *
 * The optional probe arguments are intentionally injectable for unit tests;
 * production callers use the process mount table and real filesystem.
 */
export async function evaluateMountReadiness(
  mountPaths: string[],
  probe: MountReadinessProbe = {},
): Promise<MountReadiness> {
  const paths = [...new Set(mountPaths.map((p) => path.resolve(p)))];
  if (paths.length === 0) return { ready: true, reason: "ready" };

  const readDir = probe.readDir || readMountDirectory;
  let mountInfo = probe.mountInfo;
  if (mountInfo === undefined && (probe.platform || process.platform) === "linux") {
    try {
      mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      return { ready: false, reason: "not-mounted", path: paths[0] };
    }
  }

  for (const mountPath of paths) {
    if (mountInfo !== undefined) {
      if (!isMountpoint(mountPath, mountInfo)) {
        return { ready: false, reason: "not-mounted", path: mountPath };
      }
    } else if ((probe.platform || process.platform) !== "linux") {
      // No mount table to consult off-Linux: fall back to device-number
      // comparison so a plain directory never reports ready.
      if (!isMountpointByDevice(mountPath)) {
        return { ready: false, reason: "not-mounted", path: mountPath };
      }
    }
    try {
      const entries = await readDir(mountPath);
      // Media cardinality is not readiness. An observed empty source is valid.
      void entries;
    } catch {
      return { ready: false, reason: "unavailable", path: mountPath };
    }
  }
  return { ready: true, reason: "ready" };
}

/** Returns readiness for the configured provider/WebDAV roots. */
export async function getMountReadiness(): Promise<MountReadiness> {
  const statuses = await getConfiguredMountReadiness();
  return statuses.find((status) => !status.ready) || { ready: true, reason: "ready" };
}

/** Returns readiness independently for each configured provider/WebDAV root. */
export async function getConfiguredMountReadiness(): Promise<MountReadiness[]> {
  const roots: string[] = [];
  if (config.runMount) {
    roots.push(...config.providers.map((provider) => path.join(config.mountBase, provider)));
  }
  if (config.webdavMountsEnabled) roots.push(...getWebdavOrganiserRoots());
  if (roots.length === 0) return [];
  // Ready results carry no path; keep the root so callers can name the mount
  return Promise.all(roots.map(async (root) => ({ path: root, ...(await evaluateMountReadiness([root])) })));
}

/**
 * Returns status information for all configured external WebDAV mounts.
 * Used by the /health endpoint.
 */
export function getExternalWebdavStatus(): { name: string; url: string; mountPath: string; healthy: boolean; readOnly: boolean; skipOrganiser: boolean }[] {
  if (!config.webdavMountsEnabled) return [];
  const entries = loadWebdavMounts();
  return entries.map((e) => {
    const mountName = e.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const mountPath = path.join(config.mountBase, 'webdav', mountName);
    // From the mount table, not a listing: reading the folder would block
    // the event loop (and every bridge) while a slow server answers
    let healthy = false;
    try {
      healthy = process.platform === "linux"
        ? isMountpoint(mountPath, fs.readFileSync("/proc/self/mountinfo", "utf8"))
        : isMountpointByDevice(mountPath);
    } catch {}
    return {
      name: e.name,
      url: e.url,
      mountPath,
      healthy,
      readOnly: e.readOnly !== false,
      skipOrganiser: e.skipOrganiser !== false,
    };
  });
}

// ===========================================================================
// Mount Utilities
// ===========================================================================

/**
 * Checks whether a filesystem error indicates a stale or busy FUSE mountpoint.
 *
 * Common when a previous rclone process crashed without unmounting cleanly,
 * leaving behind a broken FUSE reference.
 *
 * @param e - The error object to inspect.
 * @returns `true` if the error code indicates a stale/busy mount.
 */
function isStaleMountErr(e: any): boolean {
  const code = (e?.code || "").toString();
  return code === "ENOTCONN" || code === "EBUSY" || code === "EIO" || code === "EEXIST";
}

/**
 * Attempts to forcefully unmount a stale FUSE mountpoint at the given path.
 *
 * On Linux, tries `fusermount3`, `fusermount`, and `umount` in sequence.
 * On macOS, tries `umount -f` and `diskutil unmount force`.
 * Errors are silently swallowed as this is a best-effort cleanup.
 *
 * @param p - The absolute path to the mount point to clean up.
 */
function cleanupMountPath(p: string) {
  try {
    if (process.platform === "linux") {
      // Try to lazily unmount FUSE mounts
      spawnSync("fusermount3", ["-uz", p], { stdio: "ignore" });
      spawnSync("fusermount", ["-uz", p], { stdio: "ignore" });
      spawnSync("umount", ["-l", p], { stdio: "ignore" });
    } else if (process.platform === "darwin") {
      spawnSync("umount", ["-f", p], { stdio: "ignore" });
      spawnSync("diskutil", ["unmount", "force", p], { stdio: "ignore" });
    }
  } catch {}
}

/**
 * Ensures a directory exists, creating it recursively if needed.
 * Detects stale FUSE mountpoints by attempting to read the directory
 * and optionally cleans them up before retrying.
 *
 * @param p - The absolute path to ensure exists.
 * @param opts - Options controlling stale mount behaviour.
 * @param opts.cleanupOnStale - Whether to attempt cleanup on stale mounts. Defaults to `true`.
 * @throws {Error} If the directory cannot be created or accessed after cleanup.
 */
function ensureDir(p: string, opts?: { cleanupOnStale?: boolean }) {
  const cleanupOnStale = opts?.cleanupOnStale ?? true;
  try {
    if (!fs.existsSync(p)) {
      fs.mkdirSync(p, { recursive: true });
    } else {
      // Touch directory to detect stale FUSE mountpoints
      fs.readdirSync(p);
    }
  } catch (e: any) {
    if (cleanupOnStale && isStaleMountErr(e)) {
      console.warn(`[${new Date().toISOString()}][mount] detected stale/busy mount at ${p}, attempting cleanup`);
      cleanupMountPath(p);
      // Retry creation/access
      try {
        if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
        fs.readdirSync(p);
      } catch (e2) {
        throw e2;
      }
    } else {
      throw e;
    }
  }
}

// ===========================================================================
// Rclone Configuration
// ===========================================================================

/**
 * Obscures a plaintext password using rclone's built-in `obscure` command.
 * Rclone requires passwords in its config file to be obscured rather than
 * stored in plaintext.
 *
 * Falls back to returning the raw password if obscuring fails.
 *
 * @param password - The plaintext password to obscure.
 * @returns The obscured password string, or the original if obscuring failed.
 */
function obscurePassword(password: string): string {
  if (!password) return "";
  try {
    const res = spawnSync(config.rclonePath, ["obscure", password], { encoding: "utf8" });
    if (res.status === 0 && res.stdout) return res.stdout.trim();
  } catch {}
  return password;
}

// ===========================================================================
// Active WebDAV Bridges (module-level for status reporting)
// ===========================================================================

/** Active bridge instances, keyed by provider name. */
const activeBridges: Map<string, WebDAVBridge> = new Map();

/**
 * Returns the status of all active WebDAV bridge instances.
 * Used by the API status endpoint.
 */
export function getBridgeStatuses(): BridgeStatus[] {
  return Array.from(activeBridges.values()).map((b) => b.getStatus());
}

/**
 * Forces a cache refresh on all active WebDAV bridges.
 * Used by the API refresh endpoint.
 */
export async function refreshBridges(): Promise<void> {
  for (const b of activeBridges.values()) {
    await b.refresh();
  }
}

/**
 * Refreshes one provider's source and mounted VFS caches.
 *
 * A completed debrid item can be absent from the mounted view because two
 * independent caches are stale: the API-backed WebDAV bridge and rclone's
 * directory cache. Refresh both once, before the ARR bridge scans the mount.
 * The operation is deliberately provider-scoped and has no retry loop.
 */
export async function refreshProviderMountCache(providerIds?: string[]): Promise<boolean> {
  const providers = providerIds?.length
    ? config.providers.filter((provider) => providerIds.includes(provider))
    : [...config.providers];
  let refreshed = false;

  for (const providerName of providers) {
    const bridge = activeBridges.get(providerName);
    if (bridge) {
      try {
        await bridge.refresh();
        refreshed = true;
      } catch (err: any) {
        console.warn(
          `[${new Date().toISOString()}][mount] WebDAV bridge refresh failed for ${providerName}: ${err?.message || String(err)}`,
        );
      }
    }

    if (await refreshRcloneVfs(providerName)) refreshed = true;
  }

  return refreshed;
}

/** Asks a provider's rclone mount to re-read its top-level folders. */
export async function refreshRcloneVfs(providerName: string): Promise<boolean> {
  const rc = getProviderRcloneRcRequest(providerName);
  if (!rc) return false;
  let refreshed = false;
  // the extra views (music, audiobooks, books) only when they're on
  const extra = mediaViews().filter((v) => !["__all__", "movies", "shows", "anime"].includes(v));
  for (const dir of ["/", "/__all__", "/movies", "/shows", "/anime", ...extra.map((v) => `/${v}`)]) {
    try {
      const response = await fetch(rc.url, {
        method: "POST",
        headers: rc.headers,
        body: JSON.stringify({ fs: `${providerName}:`, dir, recursive: "false" }),
        signal: AbortSignal.timeout(5000),
      });
      // A folder the mount hasn't listed yet has nothing to refresh
      if (response.ok) refreshed = true;
    } catch (err: any) {
      console.warn(
        `[${new Date().toISOString()}][mount] rclone VFS refresh failed for ${providerName}${dir}: ${err?.message || String(err)}`,
      );
    }
  }
  return refreshed;
}

/**
 * Returns the active bridge instances for external consumers
 * (e.g. dead scanner checking for bridge-detected dead torrents).
 */
export function getActiveBridges(): Map<string, WebDAVBridge> {
  return activeBridges;
}

/**
 * Checks if a provider has direct WebDAV credentials configured.
 */
function hasDirectWebDAV(provider: string): boolean {
  if (provider === "realdebrid") {
    return !!(config.rdWebdavUrl && config.rdWebdavUsername && config.rdWebdavPassword);
  }
  if (provider === "torbox") {
    return !!(config.torboxWebdavUrl && config.torboxWebdavUsername && config.torboxWebdavPassword);
  }
  if (provider === "alldebrid") {
    return !!(config.alldebridWebdavUrl && config.alldebridWebdavUsername && config.alldebridWebdavPassword);
  }
  if (provider === "premiumize") {
    return !!(config.premiumizeWebdavUrl && config.premiumizeWebdavUsername && config.premiumizeWebdavPassword);
  }
  return false;
}

/**
 * Checks if a provider has an API key configured (for bridge mode).
 */
function hasApiKey(provider: string): boolean {
  if (provider === "realdebrid") return !!config.rdAccessToken;
  if (provider === "torbox") return !!config.torboxApiKey;
  if (provider === "alldebrid") return !!config.alldebridApiKey;
  if (provider === "premiumize") return !!config.premiumizeApiKey;
  return false;
}

/**
 * Generates a temporary rclone configuration file containing WebDAV
 * remote definitions for all configured providers.
 *
 * Supports two modes per provider:
 * - **Direct WebDAV**: Uses external WebDAV credentials (RD_WEBDAV_*, TORBOX_WEBDAV_*)
 * - **Bridge mode**: Uses the built-in WebDAV bridge on localhost (API key only)
 *
 * @param bridgePorts - Map of provider name to local bridge port (for bridge-mode providers)
 * @returns The absolute path to the generated rclone config file, or empty string if nothing to mount.
 */
function buildRcloneConfigFile(bridgePorts: Map<string, number>): string {
  const lines: string[] = [];
  const ps = providersSet();

  // RealDebrid: direct WebDAV or bridge
  if (ps.has("realdebrid")) {
    if (hasDirectWebDAV("realdebrid")) {
      console.log(`[${new Date().toISOString()}][mount] RealDebrid: using direct WebDAV credentials`);
      lines.push(`[rd]`);
      lines.push(`type = webdav`);
      lines.push(`url = ${config.rdWebdavUrl}`);
      lines.push(`vendor = other`);
      lines.push(`user = ${config.rdWebdavUsername}`);
      lines.push(`pass = ${obscurePassword(config.rdWebdavPassword)}`);
      lines.push("");
    } else if (bridgePorts.has("realdebrid")) {
      const port = bridgePorts.get("realdebrid")!;
      console.log(`[${new Date().toISOString()}][mount] RealDebrid: using WebDAV bridge on port ${port}`);
      lines.push(`[rd]`);
      lines.push(`type = webdav`);
      lines.push(`url = http://localhost:${port}`);
      lines.push(`vendor = other`);
      // No auth needed for local bridge
      lines.push("");
    }
  }

  // TorBox: direct WebDAV or bridge
  if (ps.has("torbox")) {
    if (hasDirectWebDAV("torbox")) {
      console.log(`[${new Date().toISOString()}][mount] TorBox: using direct WebDAV credentials`);
      lines.push(`[torbox]`);
      lines.push(`type = webdav`);
      lines.push(`url = ${config.torboxWebdavUrl}`);
      lines.push(`vendor = other`);
      lines.push(`user = ${config.torboxWebdavUsername}`);
      lines.push(`pass = ${obscurePassword(config.torboxWebdavPassword)}`);
      lines.push("");
    } else if (bridgePorts.has("torbox")) {
      const port = bridgePorts.get("torbox")!;
      console.log(`[${new Date().toISOString()}][mount] TorBox: using WebDAV bridge on port ${port}`);
      lines.push(`[torbox]`);
      lines.push(`type = webdav`);
      lines.push(`url = http://localhost:${port}`);
      lines.push(`vendor = other`);
      lines.push("");
    }
  }

  // AllDebrid: direct WebDAV or bridge
  if (ps.has("alldebrid")) {
    if (hasDirectWebDAV("alldebrid")) {
      console.log(`[${new Date().toISOString()}][mount] AllDebrid: using direct WebDAV credentials`);
      lines.push(`[alldebrid]`);
      lines.push(`type = webdav`);
      lines.push(`url = ${config.alldebridWebdavUrl}`);
      lines.push(`vendor = other`);
      lines.push(`user = ${config.alldebridWebdavUsername}`);
      lines.push(`pass = ${obscurePassword(config.alldebridWebdavPassword)}`);
      lines.push("");
    } else if (bridgePorts.has("alldebrid")) {
      const port = bridgePorts.get("alldebrid")!;
      console.log(`[${new Date().toISOString()}][mount] AllDebrid: using WebDAV bridge on port ${port}`);
      lines.push(`[alldebrid]`);
      lines.push(`type = webdav`);
      lines.push(`url = http://localhost:${port}`);
      lines.push(`vendor = other`);
      lines.push("");
    }
  }

  // Premiumize: direct WebDAV or bridge
  if (ps.has("premiumize")) {
    if (hasDirectWebDAV("premiumize")) {
      console.log(`[${new Date().toISOString()}][mount] Premiumize: using direct WebDAV credentials`);
      lines.push(`[premiumize]`);
      lines.push(`type = webdav`);
      lines.push(`url = ${config.premiumizeWebdavUrl}`);
      lines.push(`vendor = other`);
      lines.push(`user = ${config.premiumizeWebdavUsername}`);
      lines.push(`pass = ${obscurePassword(config.premiumizeWebdavPassword)}`);
      lines.push("");
    } else if (bridgePorts.has("premiumize")) {
      const port = bridgePorts.get("premiumize")!;
      console.log(`[${new Date().toISOString()}][mount] Premiumize: using WebDAV bridge on port ${port}`);
      lines.push(`[premiumize]`);
      lines.push(`type = webdav`);
      lines.push(`url = http://localhost:${port}`);
      lines.push(`vendor = other`);
      lines.push("");
    }
  }

  // =========================================================================
  // Cloud Storage Providers (mounted via rclone combine remote)
  // =========================================================================
  if (config.cloudMountsEnabled) {
    const cloudRemotes: string[] = [];

    // MEGA — email + password auth (fully headless)
    if (config.megaEmail && config.megaPassword) {
      lines.push(`[mega]`);
      lines.push(`type = mega`);
      lines.push(`user = ${config.megaEmail}`);
      lines.push(`pass = ${config.megaPassword}`);
      lines.push(``);
      cloudRemotes.push('mega');
    }

    // Dropbox — OAuth token
    if (config.dropboxToken) {
      lines.push(`[dropbox]`);
      lines.push(`type = dropbox`);
      if (config.dropboxClientId) lines.push(`client_id = ${config.dropboxClientId}`);
      if (config.dropboxClientSecret) lines.push(`client_secret = ${config.dropboxClientSecret}`);
      lines.push(`token = ${config.dropboxToken}`);
      lines.push(``);
      cloudRemotes.push('dropbox');
    }

    // Google Drive — service account or OAuth token
    if (config.gdriveServiceAccountFile || config.gdriveToken) {
      lines.push(`[gdrive]`);
      lines.push(`type = drive`);
      lines.push(`scope = drive`);
      if (config.gdriveServiceAccountFile) {
        lines.push(`service_account_file = ${config.gdriveServiceAccountFile}`);
      }
      if (config.gdriveToken) {
        lines.push(`token = ${config.gdriveToken}`);
      }
      if (config.gdriveRootFolderId) {
        lines.push(`root_folder_id = ${config.gdriveRootFolderId}`);
      }
      lines.push(``);
      cloudRemotes.push('gdrive');
    }

    // OneDrive — OAuth token
    if (config.onedriveToken) {
      lines.push(`[onedrive]`);
      lines.push(`type = onedrive`);
      lines.push(`token = ${config.onedriveToken}`);
      if (config.onedriveDriveId) lines.push(`drive_id = ${config.onedriveDriveId}`);
      if (config.onedriveDriveType) lines.push(`drive_type = ${config.onedriveDriveType}`);
      lines.push(``);
      cloudRemotes.push('onedrive');
    }

    // Combine remote — presents all cloud providers under a single mount
    if (cloudRemotes.length > 0) {
      lines.push(`[cloud]`);
      lines.push(`type = combine`);
      lines.push(`upstreams = ${cloudRemotes.map(r => `${r}=${r}:`).join(' ')}`);
      lines.push(``);
    }
  }

  if (!lines.length) {
    console.warn(`[${new Date().toISOString()}][mount] No mount sources available. Need WebDAV creds or API keys.`);
    return "";
  }

  const dir = path.join(os.tmpdir(), "schrodrive");
  ensureDir(dir);
  const cfg = path.join(dir, "rclone.conf");
  fs.writeFileSync(cfg, lines.join("\n"), "utf8");
  return cfg;
}

// ---------------------------------------------------------------------------
// Argument Helpers
// ---------------------------------------------------------------------------

/**
 * Splits a whitespace-delimited options string into individual arguments.
 *
 * @param opts - The options string to split.
 * @returns An array of individual argument strings.
 */
function splitArgs(opts: string): string[] {
  const s = (opts || "").trim();
  if (!s) return [];
  return s.split(/\s+/);
}

/**
 * Checks whether user-provided mount options already include log verbosity flags.
 * Used to avoid conflicting with user-specified `--log-level` or `-v` flags.
 *
 * @param opts - The mount options string to check.
 * @returns `true` if the options contain log-level flags.
 */
function hasUserLogFlags(opts: string | undefined): boolean {
  const tokens = splitArgs(opts || "");
  return tokens.some((t) => t === "-v" || t === "-vv" || t === "-vvv" || t.startsWith("--log-level"));
}



/**
 * Checks whether the FUSE `allow_other` option is available on the system.
 * This requires `user_allow_other` to be uncommented in `/etc/fuse.conf`.
 *
 * Only relevant on Linux; silently returns `false` on other platforms or
 * if the config file is unreadable.
 *
 * @returns `true` if `--allow-other` can be safely used.
 */
function canAllowOther(): boolean {
  try {
    const s = fs.readFileSync("/etc/fuse.conf", "utf8");
    // Consider uncommented presence of user_allow_other sufficient
    return /(^|\n)\s*user_allow_other\s*($|#)/.test(s);
  } catch {
    return false;
  }
}

// ===========================================================================
// Mount Execution
// ===========================================================================

/**
 * Tests whether an rclone remote is accessible by listing its root directory.
 * Used as a pre-flight check before attempting to mount.
 *
 * Uses async spawn instead of spawnSync to avoid blocking the event loop —
 * this is critical when using the WebDAV bridge, as the bridge HTTP server
 * must be able to respond to rclone's PROPFIND requests on the same process.
 *
 * @param remote - The rclone remote name (e.g. "rd:", "torbox:").
 * @param cfgPath - The path to the rclone configuration file.
 * @returns `true` if the remote responded successfully.
 */
async function testRemote(remote: string, cfgPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(
        config.rclonePath,
        ["lsd", remote, "--config", cfgPath, "--contimeout=15s", "--timeout=30s"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] } as any
      );

      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

      // Timeout: don't wait forever
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        console.warn(
          `[${new Date().toISOString()}][mount] rclone test for ${remote} timed out after 30s`
        );
        resolve(false);
      }, 30000);

      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve(true);
        } else {
          console.error(
            `[${new Date().toISOString()}][mount] rclone test for ${remote} failed`,
            { status: code, stderr: stderr.trim().slice(0, 500) || null }
          );
          resolve(false);
        }
      });

      child.on("error", (e: any) => {
        clearTimeout(timer);
        console.error(
          `[${new Date().toISOString()}][mount] rclone test error for ${remote}`,
          { err: e?.message }
        );
        resolve(false);
      });
    } catch (e: any) {
      console.error(
        `[${new Date().toISOString()}][mount] rclone test spawn error for ${remote}`,
        { err: e?.message }
      );
      resolve(false);
    }
  });
}

/**
 * Mounts all configured debrid providers as virtual filesystems using rclone.
 *
 * Supports two mount strategies per provider:
 * - **Direct WebDAV**: rclone connects to the provider's remote WebDAV endpoint
 * - **Bridge mode**: A local WebDAV server is started first ({@link WebDAVBridge}),
 *   translating provider API calls into a filesystem. rclone then mounts the
 *   local bridge endpoint.
 *
 * Priority: Direct WebDAV credentials > API key (bridge) > skip
 *
 * For each provider:
 * 1. Determines mount strategy (direct vs bridge)
 * 2. Starts WebDAV bridges for API-key-only providers
 * 3. Builds rclone config pointing at the appropriate WebDAV endpoints
 * 4. Tests the remote is accessible via `rclone lsd`
 * 5. Spawns rclone as a daemon process
 * 6. Performs a best-effort post-mount verification after a short delay
 */
/** Persistent rclone VFS cache for one mount, kept with the app data so it survives restarts. */
export function rcloneCacheDir(remote: string): string {
  const root = (config.mountCacheDir || "").trim() || path.join(config.dataDir, "rclone-cache");
  return path.resolve(root, remote.replace(/[:/\\]+/g, "") || "default");
}

/** True when the user's own flags already include the named rclone option. */
function hasFlag(args: string[], name: string): boolean {
  return args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
}

/**
 * rclone flags for a debrid mount. Used for the first mount and every remount
 * so both behave the same.
 */
export function debridMountFlags(remote: string): string[] {
  const args: string[] = [];
  if (canAllowOther()) {
    args.push("--allow-other");
  } else {
    console.log(`[${new Date().toISOString()}][mount] skipping --allow-other (no user_allow_other in /etc/fuse.conf)`);
  }
  args.push("--allow-non-empty");

  // Apply user-provided mount options or fall back to configured defaults
  if (config.mountOptions && config.mountOptions.trim()) {
    args.push(...splitArgs(config.mountOptions));
  } else {
    args.push(`--poll-interval=${config.mountPollInterval}`);
    args.push(`--dir-cache-time=${config.mountDirCacheTime}`);
    args.push(`--vfs-cache-mode=${config.mountVfsCacheMode}`);
    args.push(`--buffer-size=${config.mountBufferSize}`);
    if ((config.mountVfsReadChunkSize || "").trim()) args.push(`--vfs-read-chunk-size=${config.mountVfsReadChunkSize}`);
    if ((config.mountVfsReadChunkSizeLimit || "").trim()) args.push(`--vfs-read-chunk-size-limit=${config.mountVfsReadChunkSizeLimit}`);
    if ((config.mountVfsCacheMaxAge || "").trim()) args.push(`--vfs-cache-max-age=${config.mountVfsCacheMaxAge}`);
    if ((config.mountVfsCacheMaxSize || "").trim()) args.push(`--vfs-cache-max-size=${config.mountVfsCacheMaxSize}`);
  }
  // Without this the cache sits in the container's temp space and is lost on
  // every restart, so already-read parts of files are fetched again
  if (!hasFlag(args, "cache-dir")) args.push(`--cache-dir=${rcloneCacheDir(remote)}`);

  // Prevent rclone from retrying failed downloads endlessly.
  // Without limits, a 503 from the debrid bridge causes rclone's VFS cache to
  // retry in a tight loop, blocking Plex scanner threads in D-state.
  args.push("--retries", "1");
  args.push("--low-level-retries", "3");

  // Ownership and permissions presentation for FUSE mount
  if (typeof config.mountUid === "number") args.push("--uid", String(config.mountUid));
  if (typeof config.mountGid === "number") args.push("--gid", String(config.mountGid));
  if ((config.mountDirPerms || "").trim()) args.push(`--dir-perms=${config.mountDirPerms}`);
  if ((config.mountFilePerms || "").trim()) args.push(`--file-perms=${config.mountFilePerms}`);
  if (!(config.mountDirPerms || config.mountFilePerms)) args.push("--umask", "0022");

  const logFile = path.join(tmpDir, `rclone-${remote.replace(":", "")}.log`);
  if (!hasUserLogFlags(config.mountOptions)) args.push("--log-level=INFO");
  args.push(`--log-file=${logFile}`);
  return args;
}

/** Set once every mount has been started (used by /health at startup). */
let mountsInitiated = false;

/**
 * Whether the container should report healthy yet. While mounting, a
 * dependent container (Plex) that starts and scans would find empty folders
 * and mark everything unavailable, so health waits for the mounts, but never
 * longer than maxWaitMs, so a broken mount can't keep Plex down.
 */
export function startupHealthy(uptimeMs: number, maxWaitMs = 150_000): boolean {
  return !config.runMount || mountsInitiated || uptimeMs >= maxWaitMs;
}

export async function mountVirtualDrive(): Promise<void> {
  const refreshTargets: RefreshTarget[] = [];
  // -----------------------------------------------------------------------
  // Phase 0: Force cleanup of all FUSE mounts to clear stale resources and unblock old daemons
  // -----------------------------------------------------------------------
  try {
    unmountAll();
    await sleep(1000);
  } catch (err: any) {
    console.error(`[${new Date().toISOString()}][mount] Startup unmount cleanup failed (non-fatal):`, err?.message);
  }

  const ps = providersSet();
  const bridgePorts: Map<string, number> = new Map();

  // -----------------------------------------------------------------------
  // Phase 1: Start WebDAV bridges for providers with API keys but no WebDAV creds
  // -----------------------------------------------------------------------
  if (config.webdavBridgeEnabled) {
    const maxAttempts = 20;

    if (ps.has("realdebrid") && !hasDirectWebDAV("realdebrid") && hasApiKey("realdebrid")) {
      console.log(`[${new Date().toISOString()}][mount] RealDebrid: no WebDAV creds, starting API bridge...`);
      let port = config.webdavBridgePortRD;
      let bridge = null;

      for (let i = 0; i < maxAttempts; i++) {
        while (Array.from(bridgePorts.values()).includes(port)) {
          port++;
        }
        try {
          const testBridge = new WebDAVBridge({
            provider: "realdebrid",
            port: port,
            cacheTtlS: config.webdavCacheTtlS,
            downloadCacheTtlS: config.webdavDownloadCacheTtlS,
          });
          await testBridge.start();
          bridge = testBridge;
          break;
        } catch (err: any) {
          if (i === maxAttempts - 1) {
            console.error(`[${new Date().toISOString()}][mount] Failed to start RealDebrid bridge after ${maxAttempts} attempts:`, err?.message);
            break;
          }
          console.warn(`[${new Date().toISOString()}][mount] RealDebrid port ${port} in use, trying next port...`);
          port++;
        }
      }

      if (bridge) {
        activeBridges.set("realdebrid", bridge);
        bridgePorts.set("realdebrid", port);
        console.log(`[${new Date().toISOString()}][mount] RealDebrid bridge started on port ${port}`);
      }
    }

    if (ps.has("torbox") && !hasDirectWebDAV("torbox") && hasApiKey("torbox")) {
      console.log(`[${new Date().toISOString()}][mount] TorBox: no WebDAV creds, starting API bridge...`);
      let port = config.webdavBridgePortTB;
      let bridge = null;

      for (let i = 0; i < maxAttempts; i++) {
        while (Array.from(bridgePorts.values()).includes(port)) {
          port++;
        }
        try {
          const testBridge = new WebDAVBridge({
            provider: "torbox",
            port: port,
            cacheTtlS: config.webdavCacheTtlS,
            downloadCacheTtlS: config.webdavDownloadCacheTtlS,
          });
          await testBridge.start();
          bridge = testBridge;
          break;
        } catch (err: any) {
          if (i === maxAttempts - 1) {
            console.error(`[${new Date().toISOString()}][mount] Failed to start TorBox bridge after ${maxAttempts} attempts:`, err?.message);
            break;
          }
          console.warn(`[${new Date().toISOString()}][mount] TorBox port ${port} in use, trying next port...`);
          port++;
        }
      }

      if (bridge) {
        activeBridges.set("torbox", bridge);
        bridgePorts.set("torbox", port);
        console.log(`[${new Date().toISOString()}][mount] TorBox bridge started on port ${port}`);
      }
    }

    if (ps.has("alldebrid") && !hasDirectWebDAV("alldebrid") && hasApiKey("alldebrid")) {
      console.log(`[${new Date().toISOString()}][mount] AllDebrid: no WebDAV creds, starting API bridge...`);
      let port = config.webdavBridgePortAD;
      let bridge = null;

      for (let i = 0; i < maxAttempts; i++) {
        while (Array.from(bridgePorts.values()).includes(port)) {
          port++;
        }
        try {
          const testBridge = new WebDAVBridge({
            provider: "alldebrid",
            port: port,
            cacheTtlS: config.webdavCacheTtlS,
            downloadCacheTtlS: config.webdavDownloadCacheTtlS,
          });
          await testBridge.start();
          bridge = testBridge;
          break;
        } catch (err: any) {
          if (i === maxAttempts - 1) {
            console.error(`[${new Date().toISOString()}][mount] Failed to start AllDebrid bridge after ${maxAttempts} attempts:`, err?.message);
            break;
          }
          console.warn(`[${new Date().toISOString()}][mount] AllDebrid port ${port} in use, trying next port...`);
          port++;
        }
      }

      if (bridge) {
        activeBridges.set("alldebrid", bridge);
        bridgePorts.set("alldebrid", port);
        console.log(`[${new Date().toISOString()}][mount] AllDebrid bridge started on port ${port}`);
      }
    }

    if (ps.has("premiumize") && !hasDirectWebDAV("premiumize") && hasApiKey("premiumize")) {
      console.log(`[${new Date().toISOString()}][mount] Premiumize: no WebDAV creds, starting API bridge...`);
      let port = config.webdavBridgePortPM;
      let bridge = null;

      for (let i = 0; i < maxAttempts; i++) {
        while (Array.from(bridgePorts.values()).includes(port)) {
          port++;
        }
        try {
          const testBridge = new WebDAVBridge({
            provider: "premiumize",
            port: port,
            cacheTtlS: config.webdavCacheTtlS,
            downloadCacheTtlS: config.webdavDownloadCacheTtlS,
          });
          await testBridge.start();
          bridge = testBridge;
          break;
        } catch (err: any) {
          if (i === maxAttempts - 1) {
            console.error(`[${new Date().toISOString()}][mount] Failed to start Premiumize bridge after ${maxAttempts} attempts:`, err?.message);
            break;
          }
          console.warn(`[${new Date().toISOString()}][mount] Premiumize port ${port} in use, trying next port...`);
          port++;
        }
      }

      if (bridge) {
        activeBridges.set("premiumize", bridge);
        bridgePorts.set("premiumize", port);
        console.log(`[${new Date().toISOString()}][mount] Premiumize bridge started on port ${port}`);
      }
    }
  }

  // When torrents are added or removed, drop rclone's directory cache for that
  // provider at once, so a long dir cache never hides new or removed items
  for (const [providerName, bridge] of activeBridges) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    bridge.onListingChanged = () => {
      if (timer) return;
      timer = setTimeout(async () => {
        timer = null;
        await refreshRcloneVfs(providerName).catch(() => false);
        // Torrents were added or removed: have Plex look at this provider's
        // folders now rather than at its next periodic scan
        for (const view of ["movies", "shows", "anime", ...mediaViews().filter((v) => !["__all__", "movies", "shows", "anime"].includes(v))]) {
          void rescanLocalFolder(path.join(config.mountBase, providerName, view), `${providerName} torrents changed`);
        }
      }, 5000);
    };
  }

  // -----------------------------------------------------------------------
  // Phase 2: Build rclone config (uses direct WebDAV or bridge endpoints)
  // -----------------------------------------------------------------------
  const cfg = buildRcloneConfigFile(bridgePorts);
  // External WebDAV and cloud-links mounts write their own rclone configs, so
  // they must still run when there is no debrid or cloud provider to mount.
  const hasStandaloneMounts =
    config.cloudLinksEnabled || (config.webdavMountsEnabled && loadWebdavMounts().length > 0);
  if (!cfg && !hasStandaloneMounts) {
    console.warn(`[${new Date().toISOString()}][mount] No mount sources configured. Skipping FUSE mount.`);
    console.warn(`[${new Date().toISOString()}][mount] Provide WebDAV credentials OR API keys with WEBDAV_BRIDGE_ENABLED=true.`);
    return;
  }

  const base = config.mountBase;
  // Never attempt to unmount/cleanup the base — it may be a bind mount from host
  ensureDir(base, { cleanupOnStale: false });
  tmpDir = path.join(os.tmpdir(), "schrodrive");
  ensureDir(tmpDir, { cleanupOnStale: false });

  // -----------------------------------------------------------------------
  // Phase 3: Determine which remotes to mount
  // -----------------------------------------------------------------------
  const mounts: MountTarget[] = [];
  // Mount if we have direct WebDAV OR a running bridge
  if (ps.has("realdebrid") && (hasDirectWebDAV("realdebrid") || bridgePorts.has("realdebrid"))) {
    mounts.push({ remote: "rd:", path: path.join(base, "realdebrid"), provider: "realdebrid" });
  }
  if (ps.has("torbox") && (hasDirectWebDAV("torbox") || bridgePorts.has("torbox"))) {
    mounts.push({ remote: "torbox:", path: path.join(base, "torbox"), provider: "torbox" });
  }
  if (ps.has("alldebrid") && (hasDirectWebDAV("alldebrid") || bridgePorts.has("alldebrid"))) {
    mounts.push({ remote: "alldebrid:", path: path.join(base, "alldebrid"), provider: "alldebrid" });
  }
  if (ps.has("premiumize") && (hasDirectWebDAV("premiumize") || bridgePorts.has("premiumize"))) {
    mounts.push({ remote: "premiumize:", path: path.join(base, "premiumize"), provider: "premiumize" });
  }

  if (!mounts.length) {
    // Not fatal: cloud, cloud-links and external WebDAV mounts are handled below.
    console.warn(`[${new Date().toISOString()}][mount] No debrid providers ready to mount.`);
  }

  for (const m of mounts) {
    // Safe to cleanup the leaf mount path only
    ensureDir(m.path, { cleanupOnStale: true });
    if (!(await testRemote(m.remote, cfg))) {
      continue;
    }
    const args = [
      "mount",
      m.remote,
      m.path,
      "--config",
      cfg,
      ...debridMountFlags(m.remote),
    ];

    if (m.provider) {
      const rcArgs = rcloneRcArgs(m.provider);
      if (rcArgs.length) {
        args.push(...rcArgs);
        console.log(`[${new Date().toISOString()}][mount] rclone RC enabled for ${m.provider} on ${rcArgs[1].replace("--rc-addr=", "")}`);
      }
    }

    console.log(`[${new Date().toISOString()}][mount] rclone ${displayRcloneArgs(getRcloneLaunch(args).args)}`);
    const p = spawnProviderMount(args);
    p.on("error", (e) => {
      console.error(`[${new Date().toISOString()}][mount] failed`, { remote: m.remote, err: (e as any)?.message });
    });
    p.on("close", (code) => {
      if (code !== 0) {
        console.error(`[${new Date().toISOString()}][mount] daemon exited with code ${code} for ${m.remote}`);
      }
    });

    // Quick post-mount verification (best-effort, non-blocking)
    // IMPORTANT: Do NOT use readdirSync here — FUSE mounts trigger PROPFIND
    // to the WebDAV bridge, which needs the event loop to respond.
    try {
      await sleep(3000);
      const items = await Promise.race([
        fs.promises.readdir(m.path),
        sleep(10000).then(() => { throw new Error("readdir timed out after 10s"); }),
      ]);
      console.log(`[${new Date().toISOString()}][mount] verify ${m.remote} at ${m.path} -> entries=${(items as string[]).length}`);
    } catch (e: any) {
      console.warn(`[${new Date().toISOString()}][mount] verify warning for ${m.remote} at ${m.path}`, { err: e?.message });
      console.warn(`[${new Date().toISOString()}][mount] mount may still be initialising — see rclone log: ${path.join(tmpDir, `rclone-${m.remote.replace(":", "")}.log`)}`);
    }
  }

  // -----------------------------------------------------------------------
  // Phase 4: Mount cloud storage providers (if configured)
  // -----------------------------------------------------------------------
  if (config.cloudMountsEnabled) {
    const hasCloud = config.megaEmail || config.dropboxToken ||
                     config.gdriveServiceAccountFile || config.gdriveToken ||
                     config.onedriveToken;

    if (hasCloud && cfg) {
      const cloudPath = path.join(base, 'cloud');
      ensureDir(cloudPath, { cleanupOnStale: true });

      console.log(`[${new Date().toISOString()}][mount] Mounting cloud storage at ${cloudPath}`);

      const cloudArgs = [
        'mount', 'cloud:', cloudPath,
        '--config', cfg,
        '--daemon',
        '--vfs-cache-mode=full',
        '--dir-cache-time=1h',
        '--vfs-cache-max-age=168h',
        '--poll-interval=1m',
        '--tpslimit=10',
        '--allow-non-empty',
      ];

      if (canAllowOther()) {
        cloudArgs.push('--allow-other');
      }

      if (config.cloudMountReadOnly) {
        cloudArgs.push('--read-only');
      }

      // Ownership and permissions — match debrid mount patterns
      if (typeof config.mountUid === 'number') {
        cloudArgs.push('--uid', String(config.mountUid));
      }
      if (typeof config.mountGid === 'number') {
        cloudArgs.push('--gid', String(config.mountGid));
      }
      if ((config.mountDirPerms || '').trim()) {
        cloudArgs.push(`--dir-perms=${config.mountDirPerms}`);
      }
      if ((config.mountFilePerms || '').trim()) {
        cloudArgs.push(`--file-perms=${config.mountFilePerms}`);
      }
      if (!(config.mountDirPerms || config.mountFilePerms)) {
        cloudArgs.push('--umask', '0022');
      }

      // Logging
      const cloudLogFile = path.join(tmpDir, 'rclone-cloud.log');
      cloudArgs.push(`--log-file=${cloudLogFile}`);
      cloudArgs.push('--log-level=NOTICE');

      console.log(`[${new Date().toISOString()}][mount] rclone ${cloudArgs.join(' ')}`);

      const cloudProc = spawn(config.rclonePath, cloudArgs, { stdio: 'inherit' });
      cloudProc.on('error', (e) => {
        console.error(`[${new Date().toISOString()}][mount] cloud mount failed`, { err: (e as any)?.message });
      });
      cloudProc.on('close', (code) => {
        if (code !== 0) {
          console.error(`[${new Date().toISOString()}][mount] cloud daemon exited with code ${code}`);
        }
      });

      // Add to health monitor — store custom args so attemptRemount uses the
      // correct cloud-specific flags rather than falling back to debrid config.
      const cloudRemountArgs = [
        '--vfs-cache-mode=full',
        '--dir-cache-time=1h',
        '--vfs-cache-max-age=168h',
        '--poll-interval=1m',
        '--tpslimit=10',
        '--allow-non-empty',
      ];
      if (canAllowOther()) cloudRemountArgs.push('--allow-other');
      if (config.cloudMountReadOnly) cloudRemountArgs.push('--read-only');
      if (typeof config.mountUid === 'number') cloudRemountArgs.push('--uid', String(config.mountUid));
      if (typeof config.mountGid === 'number') cloudRemountArgs.push('--gid', String(config.mountGid));
      if ((config.mountDirPerms || '').trim()) cloudRemountArgs.push(`--dir-perms=${config.mountDirPerms}`);
      if ((config.mountFilePerms || '').trim()) cloudRemountArgs.push(`--file-perms=${config.mountFilePerms}`);
      if (!(config.mountDirPerms || config.mountFilePerms)) cloudRemountArgs.push('--umask', '0022');
      cloudRemountArgs.push(`--log-file=${cloudLogFile}`);
      cloudRemountArgs.push('--log-level=NOTICE');
      mounts.push({ remote: 'cloud:', path: cloudPath, configPath: cfg, customArgs: cloudRemountArgs });

      // Post-mount verification (best-effort)
      try {
        await sleep(3000);
        const items = await Promise.race([
          fs.promises.readdir(cloudPath),
          sleep(10000).then(() => { throw new Error('readdir timed out after 10s'); }),
        ]);
        console.log(`[${new Date().toISOString()}][mount] verify cloud: at ${cloudPath} -> entries=${(items as string[]).length}`);
      } catch (e: any) {
        console.warn(`[${new Date().toISOString()}][mount] verify warning for cloud: at ${cloudPath}`, { err: e?.message });
        console.warn(`[${new Date().toISOString()}][mount] cloud mount may still be initialising — see rclone log: ${path.join(tmpDir, 'rclone-cloud.log')}`);
      }

      console.log(`[${new Date().toISOString()}][mount] Cloud storage mount initiated at ${cloudPath}`);
    }
  }

  console.log(`[${new Date().toISOString()}][mount] mounts initiated at ${base}`);

  // Mount cloud-links WebDAV bridge via rclone (if configured)
  // DEFERRED: Waits for the bridge pre-warm to cache depth-1 directories
  // before mounting, so Plex never hits uncached paths on startup.
  if (config.cloudLinksEnabled) {
    const clPath = path.join(base, 'cloud-links');
    ensureDir(clPath, { cleanupOnStale: true });

    // Fire-and-forget async — don't block other mounts
    (async () => {
      console.log(`[${new Date().toISOString()}][mount] Waiting for cloud-links bridge to pre-warm depth-1 before mounting...`);
      await waitForBridgeReady(5 * 60 * 1000); // 5 minute timeout
      console.log(`[${new Date().toISOString()}][mount] Bridge ready — mounting cloud-links WebDAV bridge at ${clPath}`);

      // Write a dedicated rclone config for the cloud-links remote
      const clConfigPath = path.join(tmpDir, 'rclone-cloud-links.conf');
      const clConfigLines = [
        `[cloud-links]`,
        `type = webdav`,
        `url = http://localhost:${config.cloudLinksBridgePort}`,
        `vendor = other`,
        ``,
      ];
      fs.writeFileSync(clConfigPath, clConfigLines.join('\n'), 'utf-8');

      const clArgs = [
        'mount', 'cloud-links:', clPath,
        '--daemon',
        '--vfs-cache-mode=off',
        '--dir-cache-time=24h',
        '--poll-interval=0',
        '--allow-other',
        '--allow-non-empty',
        '--read-only',
        '--transfers=4',
        `--config=${clConfigPath}`,
        `--log-file=${path.join(tmpDir, 'rclone-cloud-links.log')}`,
        '--log-level=NOTICE',
      ];

      // Add UID/GID matching (mirrors debrid mount perms)
      if (typeof config.mountUid === 'number') {
        clArgs.push('--uid', String(config.mountUid));
      }
      if (typeof config.mountGid === 'number') {
        clArgs.push('--gid', String(config.mountGid));
      }

      console.log(`[${new Date().toISOString()}][mount] rclone ${clArgs.join(' ')}`);

      const clProc = spawn(config.rclonePath, clArgs, { stdio: 'inherit' });
      clProc.on('error', (e) => {
        console.error(`[${new Date().toISOString()}][mount] cloud-links mount failed`, { err: (e as any)?.message });
      });
      clProc.on('close', (code) => {
        if (code !== 0) {
          console.error(`[${new Date().toISOString()}][mount] cloud-links daemon exited with code ${code}`);
        }
      });

      // Store cloud-links mount metadata so attemptRemount uses the correct
      // dedicated rclone config and cloud-links-specific flags.
      const clRemountArgs = [
        '--vfs-cache-mode=off',
        '--dir-cache-time=24h',
        '--poll-interval=0',
        '--allow-other',
        '--allow-non-empty',
        '--read-only',
        '--transfers=4',
        `--log-file=${path.join(tmpDir, 'rclone-cloud-links.log')}`,
        '--log-level=NOTICE',
      ];
      if (typeof config.mountUid === 'number') clRemountArgs.push('--uid', String(config.mountUid));
      if (typeof config.mountGid === 'number') clRemountArgs.push('--gid', String(config.mountGid));
      mounts.push({ remote: 'cloud-links:', path: clPath, configPath: clConfigPath, customArgs: clRemountArgs });
      console.log(`[${new Date().toISOString()}][mount] Cloud links mount initiated at ${clPath}`);
    })().catch((err) => {
      console.error(`[${new Date().toISOString()}][mount] Deferred cloud-links mount failed: ${(err as any)?.message}`);
    });
  }

  // =========================================================================
  // Phase 5 — External WebDAV Mounts
  // =========================================================================

  if (config.webdavMountsEnabled) {
    const webdavEntries = loadWebdavMounts();
    if (webdavEntries.length > 0) {
      console.log(`[${new Date().toISOString()}][mount] Mounting ${webdavEntries.length} external WebDAV server(s)...`);

      const webdavBase = path.join(base, 'webdav');
      ensureDir(webdavBase);

      let webdavIndex = 0;
      for (const entry of webdavEntries) {
        const rcName = `webdav-${entry.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase()}`;
        const rcPort = config.mountRcloneRcPort > 0 ? config.mountRcloneRcPort + 40 + webdavIndex++ : 0;
        const mountName = entry.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
        const mountPath = path.join(webdavBase, mountName);
        ensureDir(mountPath, { cleanupOnStale: true });

        // Build a dedicated rclone config for this WebDAV mount
        const wdConfigPath = path.join(tmpDir, `rclone-webdav-${mountName}.conf`);
        const wdConfigLines = [
          `[webdav-${mountName}]`,
          `type = webdav`,
          `url = ${entry.url.replace(/\/+$/, '')}`,
          `vendor = other`,
        ];
        if (entry.username) wdConfigLines.push(`user = ${entry.username}`);
        if (entry.password) wdConfigLines.push(`pass = ${obscurePassword(entry.password)}`);
        wdConfigLines.push('');
        fs.writeFileSync(wdConfigPath, wdConfigLines.join('\n'), 'utf-8');

        // Test the remote before mounting, allowing for a briefly unavailable server
        let testOk = false;
        for (let attempt = 1; attempt <= 3 && !testOk; attempt++) {
          if (attempt > 1) await sleep(5000);
          testOk = await testRemote(`webdav-${mountName}:`, wdConfigPath);
        }

        // Build rclone mount args — start with defaults, then apply user overrides
        // A full VFS cache keeps parts of files already read (Plex reads each
        // file's start and end when it scans), so playback starts from disk
        // instead of waiting on the server. Remote WebDAV servers can take
        // several seconds per request, which this hides.
        const defaults: Record<string, string> = {
          'vfs-cache-mode': 'full',
          'vfs-cache-max-age': '720h',
          'vfs-cache-max-size': '50G',
          'buffer-size': '32M',
          'vfs-read-chunk-size': '32M',
          'vfs-read-chunk-size-limit': 'off',
          // A stalled read fails after 2 minutes of silence instead of holding
          // the reader (often a Plex scanner) for rclone's default 5 minutes
          'timeout': '2m',
          'dir-cache-time': '12h',
          'poll-interval': '0',
          'transfers': '4',
          'log-level': 'NOTICE',
          'retries': '1',
          // A 429 is a "slow down", not a failure: rclone backs off and retries
          // it. With 3 tries a busy server still failed lookups (3 of 401 in a
          // burst of 24 at once); with 10, none. Capping open connections
          // instead (--max-connections) made every lookup queue behind open
          // streams and background reads: 15-37 s instead of 3-7 s
          'low-level-retries': '10',
          'umask': '0022',
        };

        // Merge user mountOptions over defaults (user wins)
        const opts = entry.mountOptions || {};
        const merged: Record<string, string | number | boolean> = { ...defaults };
        for (const [k, v] of Object.entries(opts)) {
          // Normalise key: strip leading dashes if user accidentally included them
          const key = k.replace(/^-+/, '');
          merged[key] = v;
        }
        if (merged['vfs-cache-mode'] !== 'off' && !('cache-dir' in merged)) {
          merged['cache-dir'] = rcloneCacheDir(`webdav-${mountName}`);
        }

        // With remote control on, the background refresher can re-read folders.
        // rclone can't combine --rc with --daemon, so it then runs detached
        const rcArgs = rcPort > 0 ? rcloneRcArgsFor(rcName, rcPort) : [];
        const wdArgs: string[] = [
          'mount', `webdav-${mountName}:`, mountPath,
          ...(rcArgs.length ? rcArgs : ['--daemon']),
          '--allow-non-empty',
          `--config=${wdConfigPath}`,
          `--log-file=${path.join(tmpDir, `rclone-webdav-${mountName}.log`)}`,
        ];

        // Apply merged options as rclone flags
        for (const [key, val] of Object.entries(merged)) {
          if (val === true) {
            wdArgs.push(`--${key}`);
          } else if (val !== false) {
            wdArgs.push(`--${key}=${String(val)}`);
          }
        }

        if (entry.readOnly !== false) wdArgs.push('--read-only');
        if (config.mountAllowOther && !merged['allow-other']) wdArgs.push('--allow-other');
        if (typeof config.mountUid === 'number') wdArgs.push('--uid', String(config.mountUid));
        if (typeof config.mountGid === 'number') wdArgs.push('--gid', String(config.mountGid));

        // Registered even when the test failed, so the health monitor retries it
        mounts.push({
          remote: `webdav-${mountName}:`,
          path: mountPath,
          configPath: wdConfigPath,
          // attemptRemount() prepends "mount <remote> <path>", so keep only the flags
          customArgs: wdArgs.slice(3).filter(a => a !== '--daemon'),
        });

        if (!testOk) {
          console.warn(`[${new Date().toISOString()}][mount] WebDAV "${entry.name}" — remote test failed, the health monitor will retry`);
          continue;
        }

        console.log(`[${new Date().toISOString()}][mount] rclone mount webdav-${mountName}: ${mountPath} ${displayRcloneArgs(wdArgs.slice(3))}`);
        if (rcArgs.length) {
          spawnProviderMount(wdArgs);
          refreshTargets.push({
            name: entry.name,
            mountPath,
            refreshDir: (rel) => rcloneVfsRefresh(rcName, rcPort, `webdav-${mountName}:`, rel),
            // Something was added, upgraded or removed at the source: let Plex see it now
            onChanged: (rel) => void rescanLocalFolder(path.join(mountPath, rel), `WebDAV "${entry.name}" folder changed`),
          });
        } else {
          spawn(config.rclonePath, wdArgs, { stdio: 'inherit' });
        }

        await sleep(3000);
        if (isMountpointByDevice(mountPath)) {
          console.log(`[${new Date().toISOString()}][mount] ✅ WebDAV "${entry.name}" mounted at ${mountPath}`);
        } else {
          console.warn(`[${new Date().toISOString()}][mount] WebDAV "${entry.name}" not mounted yet — see ${path.join(tmpDir, `rclone-webdav-${mountName}.log`)}`);
        }
      }
    }
  }

  console.log(`[${new Date().toISOString()}][mount] All mounts initiated at ${base}`);
  mountsInitiated = true;
  startWebdavRefresher(refreshTargets);

  // Start the mount health monitor to detect and recover from IO errors
  startMountHealthMonitor(mounts, cfg, base);
}

/**
 * Forcefully unmounts all configured FUSE mount points.
 * Called during graceful shutdown (SIGTERM/SIGINT) or auto-update exits
 * to prevent orphaned rclone processes from locking host mount points.
 */
export function unmountAll(): void {
  const ps = providersSet();
  const base = config.mountBase;
  const mounts: string[] = [];
  if (ps.has("realdebrid")) mounts.push(path.join(base, "realdebrid"));
  if (ps.has("torbox")) mounts.push(path.join(base, "torbox"));
  if (ps.has("alldebrid")) mounts.push(path.join(base, "alldebrid"));
  if (ps.has("premiumize")) mounts.push(path.join(base, "premiumize"));
  if (config.cloudMountsEnabled) mounts.push(path.join(base, "cloud"));
  if (config.cloudLinksEnabled) mounts.push(path.join(base, "cloud-links"));

  // External WebDAV mounts
  if (config.webdavMountsEnabled) {
    const webdavEntries = loadWebdavMounts();
    for (const entry of webdavEntries) {
      const mountName = entry.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
      mounts.push(path.join(base, 'webdav', mountName));
    }
  }

  console.log(`[${new Date().toISOString()}][mount] Cleaning up and unmounting all FUSE mount points...`);
  for (const m of mounts) {
    try {
      cleanupMountPath(m);
    } catch {}
  }
}

// ===========================================================================
// Mount Health Monitor
// ===========================================================================

/**
 * Mount health monitor configuration.
 * Periodically checks rclone log files for persistent IO errors
 * (423 Locked, transport connection broken, etc.) and auto-remounts
 * when the error rate exceeds a threshold.
 *
 * This is the primary defence against the cascade failure pattern
 * from pd_zurg where a burst of 423 errors would permanently break
 * the FUSE mount until manual restart.
 */

/** Number of consecutive health check failures before triggering a remount. */
const HEALTH_CHECK_FAILURE_THRESHOLD = 5;

/** Interval between health checks in milliseconds. */
const HEALTH_CHECK_INTERVAL_MS = 60_000; // 1 minute

/**
 * Error patterns that indicate a genuinely problematic mount.
 *
 * NOTE: 502 Bad Gateway and 503 Service Unavailable are intentionally EXCLUDED.
 * The WebDAV bridge returns 503 Retry-After for dead/temporarily-unavailable
 * torrents by design. rclone logs these at INFO level and retries automatically.
 * Counting them as mount errors caused unnecessary remounts every ~5 minutes,
 * which killed active Plex streams. See: webdavBridge.ts lines 1306-1314.
 */
const MOUNT_ERROR_PATTERNS = [
  "IO error",
  "transport connection broken",
  "connection reset by peer",
  "vfs cache: failed to open",
  "mount helper error",
  "mount failed",
];

interface MountTarget {
  remote: string;
  path: string;
  /** Provider name for targeted rclone RC invalidation. */
  provider?: string;
  /** Optional rclone config file path (e.g. cloud-links uses a dedicated config). */
  configPath?: string;
  /** Optional custom mount args — used instead of debrid config-driven args on remount. */
  customArgs?: string[];
}

/**
 * Starts a background health monitor for all active rclone mounts.
 * Periodically reads rclone log files and checks the FUSE mount accessibility.
 * If persistent errors are detected, automatically remounts the affected provider.
 */
function startMountHealthMonitor(
  mounts: MountTarget[],
  rcloneConfigPath: string,
  _base: string,
): void {
  const failureCounts: Record<string, number> = {};
  const logPositions: Record<string, number> = {};

  for (const m of mounts) {
    failureCounts[m.remote] = 0;
    logPositions[m.remote] = 0;
  }

  console.log(`[${new Date().toISOString()}][mount-health] started monitoring ${mounts.length} mount(s)`);
  void checkPlexLibrarySettings();

  // Plex may have scanned while mounts were missing (startup, outage), so ask
  // it to rescan once everything is reachable again. Only then: a scan while a
  // mount is down is what marks files unavailable in the first place.
  let plexHealReason: string | null = "startup";

  // A remount takes ~20s and readdir checks can hang, so never run two at once
  setInterval(nonOverlapping(async () => {
    let allHealthy = true;
    for (const m of mounts) {
      const remoteName = m.remote.replace(":", "");
      const logFile = path.join(tmpDir, `rclone-${remoteName}.log`);

      let logHasErrors = false;
      let mountInaccessible = false;

      // 1. Check rclone log for new errors since last read (INFORMATIONAL ONLY)
      // Log errors alone do NOT trigger a remount — the mount can be healthy
      // even with transient 503/423 errors from dead/unavailable torrents.
      try {
        const stat = fs.statSync(logFile);
        if (stat.size > logPositions[m.remote]) {
          const fd = fs.openSync(logFile, "r");
          const bufSize = Math.min(stat.size - logPositions[m.remote], 8192);
          const buf = Buffer.alloc(bufSize);
          fs.readSync(fd, buf, 0, bufSize, logPositions[m.remote]);
          fs.closeSync(fd);
          logPositions[m.remote] = stat.size;

          const newLogs = buf.toString("utf8");
          const errorLines = newLogs.split("\n").filter((line) =>
            MOUNT_ERROR_PATTERNS.some((p) => line.includes(p))
          );

          if (errorLines.length > 0) {
            logHasErrors = true;
            console.warn(
              `[${new Date().toISOString()}][mount-health] ${m.remote} detected ${errorLines.length} rclone error(s) (informational — not triggering remount)`
            );
          }
        }
      } catch {
        // Log file might not exist yet — that's fine
      }

      // 2. Check FUSE mount accessibility — THIS is the primary health signal.
      // Only mount inaccessibility (readdir failure/timeout/empty) counts as
      // a genuine failure. This prevents the old bug where expected 503
      // responses from dead torrents triggered unnecessary remounts.
      try {
        const items = await Promise.race([
          fs.promises.readdir(m.path),
          sleep(5000).then(() => { throw new Error("readdir timed out"); }),
        ]);
        if ((items as string[]).length === 0) {
          mountInaccessible = true;
          console.warn(`[${new Date().toISOString()}][mount-health] ${m.remote} mount at ${m.path} is empty`);
        }
      } catch (e: any) {
        mountInaccessible = true;
        console.warn(
          `[${new Date().toISOString()}][mount-health] ${m.remote} mount at ${m.path} inaccessible: ${e?.message}`
        );
      }

      // rclone that hasn't mounted yet but is alive is still loading its
      // cache: don't count it, or the remount restarts that load forever
      if (mountInaccessible) {
        const start = foregroundMountStarting(m.path);
        if (start.starting) {
          allHealthy = false;
          plexHealReason = plexHealReason ?? `${m.remote} mounted`;
          failureCounts[m.remote] = 0;
          console.log(
            `[${new Date().toISOString()}][mount-health] ${m.remote} still starting (rclone is loading its cache, ${start.minutes} min so far) — not counting as a failure`
          );
          continue;
        }
      }

      // 3. Update failure counter — only on mount inaccessibility
      // Log errors alone are informational and do NOT affect the counter.
      // If both log errors AND mount inaccessible, escalate faster (2x increment).
      if (mountInaccessible) {
        allHealthy = false;
        plexHealReason = plexHealReason ?? `${m.remote} recovered`;
        failureCounts[m.remote] += logHasErrors ? 2 : 1;
        console.warn(
          `[${new Date().toISOString()}][mount-health] ${m.remote} failure streak: ${failureCounts[m.remote]}/${HEALTH_CHECK_FAILURE_THRESHOLD}${logHasErrors ? ' (escalated — log errors + mount inaccessible)' : ''}`
        );

        if (failureCounts[m.remote] >= HEALTH_CHECK_FAILURE_THRESHOLD) {
          console.error(
            `[${new Date().toISOString()}][mount-health] ${m.remote} exceeded failure threshold — initiating remount`
          );
          await attemptRemount(m, rcloneConfigPath);
          failureCounts[m.remote] = 0;
          logPositions[m.remote] = 0; // Reset log position after remount
        }
      } else {
        // Mount is accessible — reset the failure counter
        if (failureCounts[m.remote] > 0) {
          console.log(`[${new Date().toISOString()}][mount-health] ${m.remote} recovered — resetting failure counter`);
        }
        failureCounts[m.remote] = 0;
      }
    }

    if (allHealthy && plexHealReason) {
      const reason = plexHealReason;
      plexHealReason = null;
      void requestPlexHeal(reason).catch(() => {});
    }
  }), HEALTH_CHECK_INTERVAL_MS);
}

/**
 * Attempts to remount a failed rclone FUSE mount.
 * Cleans up the stale mount, then re-spawns rclone with the same config.
 */
async function attemptRemount(mount: MountTarget, rcloneConfigPath: string): Promise<void> {
  const ts = () => new Date().toISOString();

  // The mount disappears for a few seconds; a Plex scan then would mark its
  // files unavailable (the recovery rescan runs once it's healthy again)
  await cancelPlexScans().catch(() => 0);
  console.log(`[${ts()}][mount-health] unmounting ${mount.remote} at ${mount.path}...`);

  // Unmount the stale FUSE mount
  cleanupMountPath(mount.path);

  // A hung foreground rclone would keep its RC port and block the new one
  foregroundMounts.get(mount.path)?.kill("SIGKILL");
  foregroundMounts.delete(mount.path);

  // Wait a moment for cleanup
  await sleep(2000);

  // Ensure mount directory exists
  ensureDir(mount.path, { cleanupOnStale: false });

  // Resolve which rclone config to use — cloud-links and cloud mounts store
  // their own config path; debrid mounts fall back to the main rclone config.
  const effectiveConfigPath = mount.configPath ?? rcloneConfigPath;

  // Rebuild rclone mount args — if the mount has custom args stored (cloud-links,
  // cloud), use those. Otherwise fall back to debrid-style config-driven args.
  const args = [
    "mount",
    mount.remote,
    mount.path,
    "--config", effectiveConfigPath,
  ];

  if (mount.customArgs) {
    // Use the mount-specific args that were captured during initial mount.
    // These already include allow-other, cache-mode, log-file, etc.
    args.push(...mount.customArgs);
    console.log(`[${ts()}][mount-health] using stored custom args for ${mount.remote}`);
  } else {
    // Debrid mount — the same flags as the first mount, so a remount keeps
    // ownership, permissions and the persistent cache
    args.push(...debridMountFlags(mount.remote));
  }

  if (mount.provider) {
    args.push(...rcloneRcArgs(mount.provider));
  }

  console.log(`[${ts()}][mount-health] re-mounting: rclone ${displayRcloneArgs(getRcloneLaunch(args).args)}`);

  const p = spawnProviderMount(args);
  p.on("error", (e) => {
    console.error(`[${ts()}][mount-health] remount failed for ${mount.remote}`, { err: (e as any)?.message });
  });
  p.on("close", (code) => {
    if (code !== 0) {
      console.error(`[${ts()}][mount-health] remount daemon exited with code ${code} for ${mount.remote}`);
    }
  });

  // Verify post-remount
  try {
    await sleep(5000);
    const items = await Promise.race([
      fs.promises.readdir(mount.path),
      sleep(10000).then(() => { throw new Error("readdir timed out"); }),
    ]);
    console.log(`[${ts()}][mount-health] remount verify ${mount.remote} → entries=${(items as string[]).length}`);
  } catch (e: any) {
    console.error(`[${ts()}][mount-health] remount verify failed for ${mount.remote}`, { err: e?.message });
  }
}
