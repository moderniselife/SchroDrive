/**
 * SchroDrive doctor: checks the whole setup and explains what is wrong in
 * plain words, with what to do about it.
 *
 *   docker exec schrodrive bun dist/index.js doctor      (or GET /api/doctor)
 *
 * Each check is independent and never throws; a check that can't run is
 * reported, not fatal.
 */
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import axios from "axios";
import { config } from "../core/config";
import { getConfiguredMountReadiness, getExternalWebdavStatus, getBridgeStatuses, rcloneCacheDir } from "./mount";
import { plexAutoUpdateWarning } from "./plexHeal";
import { archivedRDTorrents } from "../core/rdLinks";
import { getProviderName, isIndexerConfigured, searchProblems } from "../indexers/index";
import { plexPathToLocal, existsAsync } from "./cacheWarmer";

export type CheckStatus = "ok" | "warn" | "fail";
export interface Check {
  area: string;
  status: CheckStatus;
  summary: string;
  fix?: string;
}

const ok = (area: string, summary: string): Check => ({ area, status: "ok", summary });
const warn = (area: string, summary: string, fix?: string): Check => ({ area, status: "warn", summary, fix });
const fail = (area: string, summary: string, fix?: string): Check => ({ area, status: "fail", summary, fix });
const http = (url: string, headers: Record<string, string> = {}) =>
  axios.get(url, { headers, timeout: 10000, validateStatus: () => true });

// ---------------------------------------------------------------------------
// Pure interpreters (tested)
// ---------------------------------------------------------------------------

/** Days until an expiry given as ISO string or unix seconds; null if unknown. */
export function daysLeft(expiry: unknown, now = Date.now()): number | null {
  if (expiry === null || expiry === undefined || expiry === "" || expiry === 0) return null;
  const ms = typeof expiry === "number" ? expiry * 1000 : Date.parse(String(expiry));
  return Number.isFinite(ms) ? Math.floor((ms - now) / 86400000) : null;
}

/** Turns a provider account answer into a check. */
export function accountCheck(name: string, status: number, premium: boolean | null, expiry: unknown, now = Date.now()): Check {
  const area = `${name} account`;
  if (status === 401 || status === 403) return fail(area, "API key rejected", `Check the ${name} API key/token in your .env`);
  if (status < 200 || status >= 300) return warn(area, `couldn't check the account (HTTP ${status})`);
  if (premium === false) return fail(area, "no premium subscription: new torrents can't be added or played", `Renew ${name}, or remove it from PROVIDERS`);
  const days = daysLeft(expiry, now);
  if (days !== null && days < 7) return warn(area, `premium ends in ${Math.max(days, 0)} day(s)`, `Renew ${name} soon`);
  return ok(area, days !== null ? `premium, ${days} days left` : "premium");
}

/** Plex settings that hurt a mount-backed library. */
export function plexSettingsChecks(prefs: Array<{ id: string; value: unknown }>): Check[] {
  const out: Check[] = [];
  const auto = plexAutoUpdateWarning(prefs);
  out.push(auto ? warn("Plex settings", '"Update my library automatically" is on', auto) : ok("Plex settings", '"Update my library automatically" is off'));
  const trash = prefs.find((p) => p.id === "autoEmptyTrash");
  if (trash && (trash.value === true || trash.value === "1" || trash.value === 1)) {
    out.push(fail("Plex settings", '"Empty trash automatically after every scan" is on',
      "Turn it off in Plex (Settings > Library): one scan during a mount outage would remove those titles and their watch history"));
  }
  return out;
}

/** WebDAV mount options that cause stalls or rate-limit errors. */
export function webdavOptionChecks(name: string, opts: Record<string, unknown>): Check[] {
  const area = `WebDAV "${name}"`;
  const out: Check[] = [];
  const timeout = String(opts["timeout"] ?? "");
  const m = timeout.match(/^(\d+)(s|m|h)$/);
  const secs = m ? Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as any)[m[2]] : null;
  if (secs !== null && secs > 600) out.push(warn(area, `timeout ${timeout}: one stalled read can hold a player or Plex scan that long`, 'Remove "timeout" from webdav.json (default 2m)'));
  if (opts["vfs-cache-mode"] === "off" || opts["vfs-cache-mode"] === "minimal") {
    out.push(warn(area, `vfs-cache-mode ${opts["vfs-cache-mode"]}: nothing is kept, every play waits on the server`, 'Remove "vfs-cache-mode" from webdav.json (default full)'));
  }
  if (!("tpslimit" in opts)) out.push(warn(area, "no tpslimit: a Plex scan can trip the server's rate limit", 'Add "tpslimit": 10 to its mountOptions (lower if the log shows 429s)'));
  if (!out.length) out.push(ok(area, "mount options look right"));
  return out;
}

// ---------------------------------------------------------------------------
// Live checks
// ---------------------------------------------------------------------------

async function mountChecks(): Promise<Check[]> {
  const out: Check[] = [];
  if (!config.runMount) return [ok("Mounts", "mounting is off (RUN_MOUNT=false)")];
  for (const r of await getConfiguredMountReadiness().catch(() => [])) {
    const name = path.basename(r.path || "?");
    out.push(r.ready ? ok(`Mount ${name}`, "mounted and listing") : fail(`Mount ${name}`, `not working (${r.reason})`, "Check `docker logs schrodrive` and the rclone log in /tmp/schrodrive"));
  }
  for (const w of getExternalWebdavStatus()) {
    out.push(w.healthy ? ok(`Mount webdav/${w.name}`, "mounted") : fail(`Mount webdav/${w.name}`, "not mounted", `Check the URL and login for "${w.name}" in webdav.json`));
  }
  for (const b of getBridgeStatuses()) {
    out.push(b.running ? ok(`Bridge ${b.provider}`, `port ${b.port}, ${b.cachedTorrents} torrents listed`) : fail(`Bridge ${b.provider}`, "not running", "Restart SchroDrive; see its log for the port error"));
  }
  return out;
}

function cacheCheck(): Check {
  const dir = path.dirname(rcloneCacheDir("x"));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const st = (fs as any).statfsSync?.(dir);
    if (!st) return ok("Cache", `kept in ${dir}`);
    const freeGb = (st.bavail * st.bsize) / 1e9;
    const totalGb = (st.blocks * st.bsize) / 1e9;
    if (freeGb < 20 || freeGb / totalGb < 0.05) {
      return warn("Cache", `${dir} has only ${freeGb.toFixed(0)} GB free`, "Point MOUNT_CACHE_DIR at a bigger disk, or lower MOUNT_VFS_CACHE_MAX_SIZE");
    }
    return ok("Cache", `${dir}: ${freeGb.toFixed(0)} GB free of ${totalGb.toFixed(0)} GB`);
  } catch (e: any) {
    return fail("Cache", `can't use ${dir}: ${e?.message}`, "Make MOUNT_CACHE_DIR a writable folder");
  }
}

function rcloneCheck(): Check {
  const r = spawnSync(config.rclonePath || "rclone", ["version"], { encoding: "utf8", timeout: 10000 });
  const v = (r.stdout || "").split("\n")[0].trim();
  if (!v) return fail("rclone", "not found", "Set RCLONE_PATH");
  const m = v.match(/v1\.(\d+)/);
  return m && Number(m[1]) < 65 ? warn("rclone", `${v} is old`, "Use the SchroDrive image's rclone (v1.76+)") : ok("rclone", v);
}

async function plexChecks(): Promise<Check[]> {
  if (!config.plexUrl || !config.plexToken) return [warn("Plex", "PLEX_URL / PLEX_TOKEN not set", "Set them for warm-up, recovery rescans and update holds")];
  const base = config.plexUrl.replace(/\/$/, "");
  const H = { "X-Plex-Token": config.plexToken, Accept: "application/json" };
  const out: Check[] = [];
  try {
    const s = await http(`${base}/library/sections`, H);
    if (s.status === 401) return [fail("Plex", "token rejected", "Update PLEX_TOKEN")];
    if (s.status !== 200) return [fail("Plex", `unreachable at ${base} (HTTP ${s.status})`, "Check PLEX_URL")];
    out.push(ok("Plex", `reachable at ${base}`));
    let unmapped = 0;
    const roots: string[] = [];
    for (const d of s.data?.MediaContainer?.Directory || []) {
      for (const l of d.Location || []) {
        const p = String(l.path);
        if (!/\/(realdebrid|torbox|alldebrid|premiumize|webdav)\//.test(p + "/")) continue;
        roots.push(p);
        if (!await plexPathToLocal(p + "/.probe", config.mountBase, config.plexMountDir, (x) => existsAsync(path.dirname(x)))) unmapped++;
      }
    }
    out.push(unmapped
      ? warn("Plex libraries", `${unmapped} of ${roots.length} SchroDrive library folders don't match a mount`, "Set PLEX_MOUNT_DIR to where Plex sees SchroDrive's mount base")
      : ok("Plex libraries", `${roots.length} library folders point at SchroDrive mounts`));
    const p = await http(`${base}/:/prefs`, H);
    if (p.status === 200) out.push(...plexSettingsChecks(p.data?.MediaContainer?.Setting || []));
  } catch (e: any) {
    out.push(fail("Plex", `unreachable: ${e?.message}`, "Check PLEX_URL"));
  }
  return out;
}

/**
 * TorBox torrents that never finished: added more than two days ago and still
 * not downloaded (no seeders, so TorBox can't cache them). They hold a slot and
 * never play.
 */
export function stuckTorboxCheck(torrents: any[], now = Date.now()): Check[] {
  const cutoff = now - 2 * 24 * 60 * 60 * 1000;
  const stuck = (torrents || []).filter((t) => !t?.download_finished && Date.parse(t?.created_at) < cutoff);
  if (!stuck.length) return [];
  const names = stuck.slice(0, 4).map((t) => String(t.name).slice(0, 60)).join(", ");
  return [warn("TorBox downloads", `${stuck.length} torrent(s) added over 2 days ago never finished downloading: ${names}${stuck.length > 4 ? ", …" : ""}`,
    "Remove them in TorBox; the dead scanner or Seerr recovery can find a release that is cached")];
}

async function providerChecks(now = Date.now()): Promise<Check[]> {
  const out: Check[] = [];
  const has = (p: string) => config.providers.includes(p);
  const tries: Array<Promise<Check>> = [];
  if (has("realdebrid") && config.rdAccessToken) {
    tries.push(http("https://api.real-debrid.com/rest/1.0/user", { Authorization: `Bearer ${config.rdAccessToken}` })
      .then((r) => accountCheck("Real-Debrid", r.status, r.data?.type ? r.data.type === "premium" : null, r.data?.expiration, now)));
  }
  if (has("torbox") && config.torboxApiKey) {
    tries.push(http(`${config.torboxBaseUrl.replace(/\/$/, "")}/v1/api/user/me`, { Authorization: `Bearer ${config.torboxApiKey}` })
      .then((r) => accountCheck("TorBox", r.status, typeof r.data?.data?.plan === "number" ? r.data.data.plan > 0 : null, r.data?.data?.premium_expires_at, now)));
  }
  if (has("alldebrid") && config.alldebridApiKey) {
    tries.push(http("https://api.alldebrid.com/v4/user", { Authorization: `Bearer ${config.alldebridApiKey}` })
      .then((r) => accountCheck("AllDebrid", r.status, typeof r.data?.data?.user?.isPremium === "boolean" ? r.data.data.user.isPremium : null, r.data?.data?.user?.premiumUntil, now)));
  }
  for (const t of await Promise.allSettled(tries)) {
    out.push(t.status === "fulfilled" ? t.value : warn("Provider account", `couldn't check: ${(t.reason as any)?.message}`));
  }
  if (has("torbox") && config.torboxApiKey) {
    const r = await http(`${config.torboxBaseUrl.replace(/\/$/, "")}/v1/api/torrents/mylist?bypass_cache=true&limit=1000`, { Authorization: `Bearer ${config.torboxApiKey}` }).catch(() => null);
    if (r?.status === 200) out.push(...stuckTorboxCheck(r.data?.data || [], now));
  }
  return out;
}

async function tmdbCheck(): Promise<Check> {
  if (!config.tmdbApiKey) return ok("TMDB", "not set (the organizer uses TVMaze and iTunes)");
  try {
    const r = await http(`https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(config.tmdbApiKey)}`);
    if (r.status === 401) return fail("TMDB", "TMDB_API_KEY is rejected", "Set a real key (themoviedb.org > Settings > API) or remove it to use TVMaze/iTunes");
    return r.status === 200 ? ok("TMDB", "key works") : warn("TMDB", `couldn't check (HTTP ${r.status})`);
  } catch (e: any) {
    return warn("TMDB", `couldn't check: ${e?.message}`);
  }
}

function webdavConfigChecks(): Check[] {
  try {
    const file = config.webdavMountsFile;
    if (!fs.existsSync(file)) return [];
    const entries = JSON.parse(fs.readFileSync(file, "utf8"));
    return (Array.isArray(entries) ? entries : []).flatMap((e: any) => webdavOptionChecks(String(e?.name), e?.mountOptions || {}));
  } catch (e: any) {
    return [fail("webdav.json", `can't be read: ${e?.message}`, "Fix the JSON in webdav.json")];
  }
}

/**
 * Mounts stacked on the same path. With the mount folder shared to the host
 * (rshared), a single file bind-mounted into a Docker volume (e.g.
 * ./webdav.json:/data/webdav.json) is copied back onto the host and doubles on
 * every container start: 8,192 copies after 13 restarts, until the kernel's
 * mount limit stops the container starting and the whole host slows down.
 */
export function stackedMountCheck(mountinfo: string): Check[] {
  const counts = new Map<string, number>();
  for (const line of mountinfo.split("\n")) {
    const point = line.split(" ")[4];
    if (point) counts.set(point, (counts.get(point) ?? 0) + 1);
  }
  const stacked = [...counts].filter(([, n]) => n >= 8).sort((a, b) => b[1] - a[1]);
  if (!stacked.length) return [];
  const [worst, n] = stacked[0];
  return [fail("Mount table", `${worst} is mounted ${n} times (${stacked.length} path(s) stacked); it doubles on every restart`,
    "Bind config files into a folder outside the /data volume (e.g. ./webdav.json:/config-files/webdav.json:ro with WEBDAV_MOUNTS_FILE), then on the host run: sudo sh -c 'for p in $(awk \'{print $5}\' /proc/self/mountinfo | sort | uniq -d | grep json); do while umount \"$p\"; do :; done; done'")];
}

/** Real-Debrid torrents packed into one archive (unplayable), as seen by the mounts so far. */
export function archiveCheck(archived: Map<string, string>): Check[] {
  if (archived.size === 0) return [];
  const names = [...archived.values()].slice(0, 5).join(", ");
  return [warn("Real-Debrid", `${archived.size} torrent(s) were packed into a .rar by Real-Debrid and can't be streamed: ${names}${archived.size > 5 ? ", …" : ""}`,
    "Delete them in Real-Debrid and add the release again (or a single-season/episode release); SchroDrive hides them meanwhile")];
}

/** Runs every check. */
async function indexerChecks(): Promise<Check[]> {
  if (!isIndexerConfigured()) return [];
  const problems = await searchProblems();
  if (!problems.length) return [ok("Indexers", `searching ${getProviderName()}`)];
  return problems.map((p) => warn("Indexers", p, p.startsWith("Prowlarr") ? "Fix it in Prowlarr, or use SchroDrive's own indexers instead (Indexers page)" : "See the Indexers page"));
}

export async function runDoctor(): Promise<Check[]> {
  const groups = await Promise.all([
    mountChecks().catch((e) => [fail("Mounts", `check failed: ${e?.message}`)]),
    Promise.resolve([cacheCheck(), rcloneCheck()]),
    Promise.resolve(webdavConfigChecks()),
    plexChecks().catch((e) => [fail("Plex", `check failed: ${e?.message}`)]),
    providerChecks().catch((e) => [fail("Providers", `check failed: ${e?.message}`)]),
    tmdbCheck().then((c) => [c]),
    indexerChecks().catch((e) => [warn("Indexers", `check failed: ${e?.message}`)]),
    Promise.resolve(archiveCheck(archivedRDTorrents())),
    fs.promises.readFile("/proc/self/mountinfo", "utf8").then(stackedMountCheck, () => []),
  ]);
  return groups.flat();
}

/** Plain-text report, problems first. */
export function formatDoctor(checks: Check[]): string {
  const order: Record<CheckStatus, number> = { fail: 0, warn: 1, ok: 2 };
  const mark: Record<CheckStatus, string> = { fail: "FAIL", warn: "WARN", ok: " OK " };
  const lines = [...checks].sort((a, b) => order[a.status] - order[b.status]).map((c) =>
    `[${mark[c.status]}] ${c.area}: ${c.summary}${c.fix ? `\n        -> ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  lines.push("", fails || warns ? `${fails} problem(s), ${warns} warning(s)` : "Everything looks good");
  return lines.join("\n");
}

/** Logs any problems once the mounts have had time to settle. */
export function scheduleStartupDoctor(delayMs = 3 * 60 * 1000): void {
  setTimeout(async () => {
    try {
      const problems = (await runDoctor()).filter((c) => c.status !== "ok");
      if (problems.length) console.warn(`[${new Date().toISOString()}][doctor] Setup check found ${problems.length} issue(s):\n${formatDoctor(problems)}`);
      else console.log(`[${new Date().toISOString()}][doctor] Setup check: everything looks good`);
    } catch { /* never block anything */ }
  }, delayMs).unref?.();
}
