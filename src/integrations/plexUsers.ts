/**
 * Server access tokens for everyone who watches this Plex server: the owner,
 * Plex Home members (family profiles) and friends the server is shared with.
 *
 * Each person's On Deck is personal, so reading it needs their own token for
 * this server. The owner's plex.tv token can obtain them:
 *  - Home members: switch to the profile (plex.tv), then read this server's
 *    access token from that profile's resources. PIN-protected profiles can't
 *    be switched to without the PIN and are skipped.
 *  - Shared friends: plex.tv lists an access token per share of this server.
 */
import axios from "axios";
import { config } from "../core/config";

export interface PlexViewer {
  name: string;
  /** Token for this Plex server, valid for this person. */
  token: string;
  kind: "owner" | "home" | "shared";
}

const CLIENT_HEADERS = {
  "X-Plex-Client-Identifier": "schrodrive-cache-warmer",
  "X-Plex-Product": "SchroDrive",
  Accept: "application/json",
};
const CACHE_MS = 6 * 60 * 60 * 1000;
let cached: { at: number; viewers: PlexViewer[] } | null = null;

/** Parses plex.tv's XML share list into user names and access tokens. */
export function parseSharedServers(xml: string): { name: string; token: string }[] {
  const out: { name: string; token: string }[] = [];
  for (const tag of String(xml).match(/<SharedServer\b[^>]*>/g) || []) {
    const attr = (k: string) => tag.match(new RegExp(`\\s${k}="([^"]*)"`))?.[1] || "";
    const token = attr("accessToken");
    if (token) out.push({ name: attr("username") || attr("email") || attr("userID"), token });
  }
  return out;
}

async function machineIdentifier(): Promise<string> {
  const res = await axios.get(`${config.plexUrl.replace(/\/$/, "")}/identity`, {
    headers: { ...CLIENT_HEADERS, "X-Plex-Token": config.plexToken },
    timeout: 10000,
  });
  return res.data?.MediaContainer?.machineIdentifier || "";
}

async function homeViewers(machine: string): Promise<PlexViewer[]> {
  const headers = { ...CLIENT_HEADERS, "X-Plex-Token": config.plexToken };
  const res = await axios.get("https://plex.tv/api/v2/home/users", { headers, timeout: 15000 });
  const out: PlexViewer[] = [];
  for (const u of res.data?.users || []) {
    if (u.admin || u.protected) continue;
    try {
      const sw = await axios.post(`https://plex.tv/api/v2/home/users/${u.uuid}/switch`, null, { headers, timeout: 15000 });
      const userToken = sw.data?.authToken;
      if (!userToken) continue;
      const resources = await axios.get("https://plex.tv/api/v2/resources?includeHttps=1", {
        headers: { ...CLIENT_HEADERS, "X-Plex-Token": userToken },
        timeout: 15000,
      });
      const server = (resources.data || []).find((r: any) => r.clientIdentifier === machine);
      if (server?.accessToken) out.push({ name: u.title, token: server.accessToken, kind: "home" });
    } catch {
      // That profile can't be read right now; the others still can
    }
  }
  return out;
}

async function sharedViewers(machine: string): Promise<PlexViewer[]> {
  const res = await axios.get(`https://plex.tv/api/servers/${machine}/shared_servers`, {
    headers: { ...CLIENT_HEADERS, "X-Plex-Token": config.plexToken, Accept: "application/xml" },
    timeout: 15000,
    responseType: "text",
  });
  return parseSharedServers(res.data).map((s) => ({ ...s, kind: "shared" as const }));
}

/**
 * Everyone whose On Deck can be read, owner first. Cached for 6 hours. Any
 * part that fails (plex.tv down, not the server owner) is left out.
 */
export async function getPlexViewers(now = Date.now()): Promise<PlexViewer[]> {
  if (cached && now - cached.at < CACHE_MS) return cached.viewers;
  const viewers: PlexViewer[] = [{ name: "owner", token: config.plexToken, kind: "owner" }];
  try {
    const machine = await machineIdentifier();
    if (machine) {
      const [home, shared] = await Promise.allSettled([homeViewers(machine), sharedViewers(machine)]);
      if (home.status === "fulfilled") viewers.push(...home.value);
      if (shared.status === "fulfilled") viewers.push(...shared.value);
    }
  } catch (err: any) {
    console.warn(`[${new Date().toISOString()}][plex-users] could not list other viewers: ${err?.message || String(err)}`);
  }
  const seen = new Set<string>();
  const unique = viewers.filter((v) => !seen.has(v.token) && seen.add(v.token));
  cached = { at: now, viewers: unique };
  return unique;
}

/** Test hook. */
export function resetPlexViewers(): void {
  cached = null;
}
