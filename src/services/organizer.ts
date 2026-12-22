/**
 * SchroDrive — Media Organiser
 *
 * Scans mounted debrid provider directories for video files, parses filenames
 * to classify content as TV shows, movies, or anime, looks up canonical metadata
 * via TMDB, TVMaze, and iTunes APIs, and creates a symlink-based organised library
 * structure under `Movies/`, `TV/`, and `Anime/` folders.
 *
 * Supports filename patterns including:
 * - TV: `S01E02`, `1x02`, and anime absolute numbering (e.g. `Show - 637`)
 * - Movies: `Title (Year)`, `Title.2024.`, and parent directory year hints
 *
 * Can run as a one-shot scan or as a periodic watcher on a configurable interval.
 *
 * @module organizer
 */

import { getCacheEntry, setCacheEntry } from "../core/db";
import { nonOverlapping } from "../core/utils";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";
import axios from "axios";
import { config } from "../core/config";
import { classifyTorrent } from "../core/mediaClassifier";
import { getConfiguredMountReadiness, getWebdavOrganiserRoots } from "./mount";
import { parseMediaFilename, selectMediaCandidate } from "./mediaParser";
import { localLibraryDir, localTorrentsOn } from "./localTorrents";
import { getOrganizerReview, recordOrganizerReview, type ReviewDecision, type ReviewOverride } from "./organizerReview";

// ===========================================================================
// Types & Constants
// ===========================================================================

/** Directory names that should never be treated as show/movie titles by path walkers. */
const MOUNT_STOP_WORDS = new Set([
  "links", "__all__", "anime", "shows", "movies", "cloud",
  ...config.providers.map((p: string) => p.toLowerCase()),
  ...(config.localTorrentsEnabled ? ["local", "library"] : []),
]);

/** Classification of a media file as TV, movie, or unknown. */
type MediaType = "tv" | "movie" | "unknown";

/** Set of recognised video file extensions (lowercase, including dot). */
const VIDEO_EXTS = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".mov",
  ".m4v",
  ".wmv",
  ".flv",
  ".webm",
  ".mpg",
  ".mpeg",
  ".m2ts",
  ".ts",
  ".iso",
]);

/**
 * Checks whether a filename has a recognised video file extension.
 *
 * @param file - The filename (or full path) to check.
 * @returns `true` if the file extension matches a known video format.
 */
function isVideo(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return VIDEO_EXTS.has(ext);
}

// ===========================================================================
// Filename Sanitisation & Parsing
// ===========================================================================

/**
 * Sanitises a filename or title by removing brackets, converting dots/underscores
 * to spaces, collapsing whitespace, and replacing filesystem-unsafe characters.
 *
 * @param input - The raw string to sanitise.
 * @returns A cleaned string safe for use in file/directory names.
 */
function sanitize(input: string): string {
  let s = input
    .replace(/\[[^\]]*\]/g, " ")   // Strip square-bracket groups (e.g. [1080p])
    .replace(/\([^\)]*\)/g, " ")   // Strip parenthetical groups
    .replace(/[_.]/g, " ")         // Convert dots/underscores to spaces
    .replace(/\s+/g, " ")          // Collapse multiple spaces
    .trim();
  s = s.replace(/[\\/:*?"<>|]/g, "-"); // Replace filesystem-unsafe chars
  return s;
}

/**
 * Checks whether a file's parent directories suggest a TV show context.
 * Looks up to 3 parent directories for patterns like "Season 01", "S01", or "episode".
 *
 * @param fullPath - The absolute path to the file.
 * @returns `true` if surrounding directories indicate TV content.
 */
function isLikelyTvContext(fullPath: string): boolean {
  const segs: string[] = [];
  let cur = path.dirname(fullPath);
  for (let i = 0; i < 3; i++) {
    const b = path.basename(cur);
    if (!b || b === "/" || b === ".") break;
    if (MOUNT_STOP_WORDS.has(b.toLowerCase())) break;
    segs.push(b);
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  // Match "Season 01", "S01", or "episode" in any parent directory
  return segs.some((s) => /\bseason\s*\d+\b/i.test(s) || /\bs\d{1,2}\b/i.test(s) || /\bepisode\b/i.test(s));
}

/**
 * Walks up to 5 parent directories to find a meaningful release folder name
 * that could serve as a movie title candidate. Skips generic names like
 * "links", purely numeric names, and very short names.
 *
 * @param fullPath - The absolute path to the file.
 * @returns A guessed title string, or `undefined` if no suitable candidate found.
 */
function pickCandidateTitleFromPath(fullPath: string): string | undefined {
  const bad = [/^_?more_\d+$/i, /^\d+$/, /^-+$/];
  let cur = path.dirname(fullPath);
  for (let i = 0; i < 5; i++) {
    const name = path.basename(cur);
    if (!name || name === "/" || name === ".") break;
    const lower = name.toLowerCase();
    // Use shared mount stop-words set
    if (MOUNT_STOP_WORDS.has(lower)) break;
    const isBad = bad.some((r) => r.test(name));
    if (!isBad && name.length > 2) {
      return guessTitleFromFilename(name);
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Number Padding Helpers
// ---------------------------------------------------------------------------

/**
 * Pads a number to at least 2 digits (e.g. 1 → "01", 12 → "12").
 *
 * @param n - The number to pad.
 * @returns The zero-padded string.
 */
function pad2(n: number): string { return n < 10 ? `0${n}` : String(n); }

/**
 * Pads a number to at least 4 digits (e.g. 1 → "0001").
 *
 * @param n - The number to pad.
 * @returns The zero-padded string.
 */
function pad4(n: number): string { return `${n}`.padStart(4, "0"); }

// ---------------------------------------------------------------------------
// Parsed Result Interface
// ---------------------------------------------------------------------------

/**
 * Result of parsing a media filename. Contains the classified type and
 * extracted metadata (title/show name, season, episode, year, etc.).
 */
export interface Parsed {
  /** The classified media type. */
  type: MediaType;
  /** Movie title (only for type "movie"). */
  title?: string;
  /** Release or premiere year. */
  year?: number;
  /** TV show name (only for type "tv"). */
  show?: string;
  /** Season number (only for type "tv" with standard numbering). */
  season?: number;
  /** Episode number (only for type "tv" with standard numbering). */
  episode?: number;
  /** Absolute episode number for anime-style numbering. */
  absolute?: number;
  /** File extension including the dot (e.g. ".mkv"). */
  ext: string;
}

/** Apply a persisted manual identity decision without changing release names. */
export function applyOrganizerReviewOverride(parsed: Parsed, override: ReviewOverride, sourceBasename: string): Parsed {
  const type = override.kind === "movie"
    ? "movie"
    : override.kind === "episode"
      ? "tv"
      : parsed.type;
  const title = override.title?.trim();
  const year = override.year ?? parsed.year;
  const ext = parsed.ext || path.extname(sourceBasename);

  if (type === "movie") {
    return { type: "movie", title: title || parsed.title, year, ext };
  }
  if (type === "tv") {
    return {
      type: "tv",
      show: title || parsed.show,
      year,
      season: override.season ?? parsed.season,
      episode: override.episode ?? parsed.episode,
      absolute: parsed.absolute,
      ext,
    };
  }
  return parsed;
}

/**
 * Keeps uncertain identities out of the organised library until an operator
 * explicitly accepts an override. A dismissed item is handled by the caller.
 */
export function shouldDeferToReview(
  identity: ReturnType<typeof parseMediaFilename>,
  decision?: ReviewDecision,
): boolean {
  return identity.status !== "matched" && decision !== "accepted";
}

/**
 * Extracts hints from parent directory names, looking for patterns like
 * "Show Name (1997)" to determine show name and premiere year.
 *
 * @param fullPath - The absolute path to the file.
 * @returns A partial Parsed object with any discovered show/year hints.
 */
/**
 * Cleans a TV show name by removing season/episode codes, quality/release tags,
 * and trailing hyphens/spaces.
 *
 * @param name - The raw name to clean.
 * @returns The cleaned TV show name.
 */
function cleanShowName(name: string): string {
  let s = name;
  s = s.replace(/\bS\d{1,2}E\d{1,3}(?:-?[eE]?\d{1,3})*\b.*/i, "");
  s = s.replace(/\b\d{1,2}x\d{1,3}(?:-?\d{1,3})*\b.*/i, "");
  s = s.replace(/\bSeason\s*\d+\b.*/i, "");
  s = s.replace(/\bS\d{1,2}\b.*/i, "");
  s = s.replace(/\b(480p|720p|1080p|2160p|4k|x264|x265|hevc|av1|hdr|dv|dolby|vision|webrip|web\-dl|bluray|bdrip|remux|hdtv|dvdrip|proper|repack|extended|remastered|dual|multi|ddp?\d(?:\.\d)?|dts(?:-hd)?|atmos)\b.*/gi, " ");
  s = sanitize(s);
  // Strip trailing hyphens and spaces
  s = s.replace(/\s*[-—–]\s*$/, "").trim();
  return s;
}

/**
 * Walks up parent directories to find a clean show name and optional year,
 * skipping generic folders like "Season XX".
 *
 * @param fullPath - The absolute file path.
 * @returns An object with the parsed show name and premiere year.
 */
function findShowHintFromPath(fullPath: string): { show?: string; year?: number } {
  let cur = path.dirname(fullPath);
  for (let i = 0; i < 4; i++) {
    const name = path.basename(cur);
    if (!name || name === "/" || name === "." || MOUNT_STOP_WORDS.has(name.toLowerCase())) break;

    // Skip generic season folders
    if (/^\bseason\s*\d+\b$/i.test(name) || /^\bs\d{1,2}$/i.test(name)) {
      cur = path.dirname(cur);
      continue;
    }

    const m = name.match(/^(.*?)(?:\s*\((\d{4})\))?$/);
    if (m) {
      let show = cleanShowName(m[1] || "");
      let year = m[2] ? Number(m[2]) : undefined;
      // Extract year from show name if it ends with one
      const yearMatch = show.match(/^(.*?)\s+\b(19\d{2}|20\d{2}|21\d{2})\b$/);
      if (yearMatch) {
        show = cleanShowName(yearMatch[1]);
        year = Number(yearMatch[2]);
      }
      if (show && show.length > 2) {
        return { show, year };
      }
    }
    cur = path.dirname(cur);
  }
  return {};
}

/**
 * Strips release-group tags, quality indicators, and codec information
 * from a filename to extract a best-guess title.
 *
 * Removes: resolution tags (480p–4K), codec names (x264, HEVC, AV1),
 * source tags (WEBRip, BluRay), audio formats (DTS, Atmos), and
 * other common release keywords (PROPER, REPACK, EXTENDED, etc.).
 *
 * @param baseNoExt - The filename without its extension.
 * @returns A cleaned title string.
 */
function guessTitleFromFilename(baseNoExt: string): string {
  let s = baseNoExt;
  s = s.replace(/\[[^\]]*\]/g, " ");   // Strip bracket groups
  s = s.replace(/\([^\)]*\)/g, " ");   // Strip parenthetical groups
  s = s.replace(/[_.]/g, " ");         // Convert dots/underscores to spaces
  // Strip common release quality/codec/source tags
  s = s.replace(/\b(480p|720p|1080p|2160p|4k|x264|x265|hevc|av1|hdr|dv|dolby|vision|webrip|web\-dl|bluray|bdrip|remux|hdtv|dvdrip|proper|repack|extended|remastered|dual|multi|ddp?\d(?:\.\d)?|dts(?:-hd)?|atmos)\b/gi, " ");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/[\\/:*?"<>|]/g, "-"); // Replace filesystem-unsafe chars
  return s;
}


/**
 * Parses a media filename to extract type, title/show, season, episode,
 * year, and other metadata. Tries multiple regex patterns in priority order:
 *
 * 1. `Title (Year)` — movie with explicit year in parentheses
 * 2. Episode-first/Standard TV season/episode notation (including startsWithEpisode check)
 * 3. `1x02` — alternative TV notation
 * 4. `Show - 637` — anime absolute episode numbering
 * 5. `Title.2024.` — movie with year separated by dots/spaces
 * 6. Parent directory year hints — fallback for movies
 * 7. TV context from surrounding directories — final fallback
 *
 * @param fileName - The filename (with extension) to parse.
 * @param fullPath - The absolute path (used for parent directory hints).
 * @returns A {@link Parsed} object with the extracted metadata.
 */
function parseFilename(fileName: string, fullPath: string): Parsed {
  const ext = path.extname(fileName);
  const baseNoExt = fileName.slice(0, -ext.length);
  const cleaned = sanitize(baseNoExt);

  const pathHints = findShowHintFromPath(fullPath);

  // Pattern 1: "Title (Year)" — explicit movie with year in parentheses
  let m = baseNoExt.match(/^(.*)\s*\((\d{4})\)\s*$/);
  if (m) {
    const title = cleanShowName(m[1]);
    const year = Number(m[2]);
    return { type: "movie", title, year, ext };
  }

  // Pattern 2: TV S01E02 notation (e.g. "Show Name S01E02" or starts with "S01E02")
  // First, check if the filename starts with the episode code (meaning show name is not in the filename)
  const startsWithEpisode = /^\bS(\d{1,2})E(\d{1,3})(?:-?[eE]?\d{1,3})*\b/i.test(cleaned) || /^\b(\d{1,2})x(\d{1,3})(?:-?\d{1,3})*\b/i.test(cleaned);
  if (startsWithEpisode) {
    const epMatch = cleaned.match(/^\bS(\d{1,2})E(\d{1,3})(?:-?[eE]?\d{1,3})*\b/i) || cleaned.match(/^\b(\d{1,2})x(\d{1,3})(?:-?\d{1,3})*\b/i);
    if (epMatch) {
      const season = Number(epMatch[1]);
      const episode = Number(epMatch[2]);
      return { type: "tv", show: pathHints.show, season, episode, year: pathHints.year, ext };
    }
  }

  m = cleaned.match(/(.+?)\s*[\- ]?\bS(\d{1,2})E(\d{1,3})(?:-?[eE]?\d{1,3})*\b/i);
  if (m) {
    let show = cleanShowName(m[1]);
    let year = pathHints.year;
    // Extract year from show name if it ends with one
    const yearMatch = show.match(/^(.*?)\s+\b(19\d{2}|20\d{2}|21\d{2})\b$/);
    if (yearMatch) {
      show = cleanShowName(yearMatch[1]);
      year = Number(yearMatch[2]);
    }
    const season = Number(m[2]);
    const episode = Number(m[3]);
    return { type: "tv", show: show || pathHints.show, season, episode, year, ext };
  }

  // Pattern 3: Alternative TV notation "1x02" (e.g. "Show Name 1x02")
  m = cleaned.match(/(.+?)\s*[\- ]?\b(\d{1,2})x(\d{1,3})(?:-?\d{1,3})*\b/i);
  if (m) {
    let show = cleanShowName(m[1]);
    let year = pathHints.year;
    // Extract year from show name if it ends with one
    const yearMatch = show.match(/^(.*?)\s+\b(19\d{2}|20\d{2}|21\d{2})\b$/);
    if (yearMatch) {
      show = cleanShowName(yearMatch[1]);
      year = Number(yearMatch[2]);
    }
    const season = Number(m[2]);
    const episode = Number(m[3]);
    return { type: "tv", show: show || pathHints.show, season, episode, year, ext };
  }

  // Pattern 4: Anime absolute numbering "Show Name - 637" or starts with "637"
  const startsWithAbs = /^\b(\d{1,4})\b/.test(cleaned);
  if (startsWithAbs) {
    const absMatch = cleaned.match(/^\b(\d{1,4})\b/);
    if (absMatch) {
      const absolute = Number(absMatch[1]);
      return { type: "tv", show: pathHints.show, absolute, year: pathHints.year, ext };
    }
  }

  m = cleaned.match(/(.+?)\s*[\- ]\s*(\d{1,4})(?:\b|\s)/);
  if (m) {
    let show = cleanShowName(m[1]);
    let year = pathHints.year;
    // Extract year from show name if it ends with one
    const yearMatch = show.match(/^(.*?)\s+\b(19\d{2}|20\d{2}|21\d{2})\b$/);
    if (yearMatch) {
      show = cleanShowName(yearMatch[1]);
      year = Number(yearMatch[2]);
    }
    const absolute = Number(m[2]);
    return { type: "tv", show: show || pathHints.show, absolute, year, ext };
  }

  // Pattern 5: Movie with year in title "Title.2024." or "Title 2024"
  m = cleaned.match(/^(.*?)[\s.\-]\b(19\d{2}|20\d{2}|21\d{2})\b/);
  if (m) {
    const title = cleanShowName(m[1]);
    const year = Number(m[2]);
    return { type: "movie", title, year, ext };
  }

  // Pattern 6: Check parent directories for year hints (fallback for movies)
  if (pathHints.show && pathHints.year && !isLikelyTvContext(fullPath)) {
    return { type: "movie", title: pathHints.show, year: pathHints.year, ext };
  }

  // Fallback: only treat as TV if surrounding folders strongly suggest TV context
  if (pathHints.show && isLikelyTvContext(fullPath)) {
    return { type: "tv", show: pathHints.show, year: pathHints.year, ext };
  }

  return { type: "unknown", ext };
}

/**
 * Applies the pure structured parser only where it adds identity information
 * without changing provider classification or Arr naming. The legacy parser
 * remains the fallback for unsupported/ambiguous releases.
 */
function enrichWithStructuredIdentity(parsed: Parsed, fileName: string, fullPath: string): Parsed {
  const structured = parseMediaFilename(fileName, fullPath);
  if (structured.status !== "matched" || !structured.title || structured.confidence < 0.8) {
    return parsed;
  }

  if (structured.kind === "episode") {
    return {
      type: "tv",
      show: structured.title,
      season: structured.season,
      episode: structured.episode,
      absolute: undefined,
      year: structured.year ?? parsed.year,
      ext: parsed.ext,
    };
  }

  if (structured.kind === "anime-episode") {
    return {
      type: "tv",
      show: structured.title,
      absolute: structured.absoluteEpisode,
      year: structured.year ?? parsed.year,
      ext: parsed.ext,
    };
  }

  // An explicit movie year is allowed to correct a false TV/absolute parse.
  if (structured.kind === "movie" && structured.year) {
    return {
      type: "movie",
      title: structured.title,
      year: structured.year,
      ext: parsed.ext,
    };
  }

  return parsed.type === "unknown"
    ? { type: "movie", title: structured.title, year: structured.year, ext: parsed.ext }
    : parsed;
}

// ===========================================================================
// Metadata Lookup
// ===========================================================================

/**
 * Searches TMDB (The Movie Database) for a title to confirm its type
 * and retrieve canonical naming and year information.
 *
 * @param title - The title to search for.
 * @param prefer - Whether to search as "tv" or "movie".
 * @param year - Optional year to refine the search.
 * @returns An object with confirmed type, canonical title, and canonical year.
 */
async function tmdbSearch(title: string, prefer: "tv" | "movie", year?: number): Promise<{
  confirmedType?: MediaType;
  canonicalTitle?: string;
  canonicalYear?: number;
}> {
  if (!config.tmdbApiKey) return {};
  try {
    const params: Record<string, any> = { api_key: config.tmdbApiKey, query: title, include_adult: false };
    if (year) {
      // TMDB uses different year parameters for movies vs TV
      if (prefer === "movie") params.year = year; else params.first_air_date_year = year;
    }
    const url = prefer === "movie" ? "https://api.themoviedb.org/3/search/movie" : "https://api.themoviedb.org/3/search/tv";
    const { data } = await axios.get(url, { params, timeout: 10000 });
    const results = Array.isArray(data?.results) ? data.results : [];
    const candidates = results.map((item: any) => ({
      id: String(item.id),
      title: prefer === "movie" ? (item.title || item.original_title || "") : (item.name || item.original_name || ""),
      kind: prefer === "movie" ? "movie" as const : "show" as const,
      year: Number(String(prefer === "movie" ? item.release_date : item.first_air_date || "").slice(0, 4)) || undefined,
    }));
    const selection = selectMediaCandidate(
      { title, year, kind: prefer === "movie" ? "movie" : "episode" },
      candidates,
    );
    if (selection.status !== "matched" || !selection.candidate) return {};
    const best = results.find((item: any) => String(item.id) === String(selection.candidate?.id));
    if (!best) return {};
    if (prefer === "movie") {
      return {
        confirmedType: "movie",
        canonicalTitle: best.title || best.original_title || title,
        canonicalYear: best.release_date ? Number(String(best.release_date).slice(0, 4)) : year,
      };
    } else {
      return {
        confirmedType: "tv",
        canonicalTitle: best.name || best.original_name || title,
        canonicalYear: best.first_air_date ? Number(String(best.first_air_date).slice(0, 4)) : year,
      };
    }
  } catch (e) {
    throw e;
  }
}

/**
 * Searches TVMaze for a TV show title to retrieve canonical naming
 * and premiere year. Used as a fallback when TMDB is not configured.
 *
 * @param title - The show title to search for.
 * @param year - Optional year hint (not used by TVMaze API, but returned if no result found).
 * @returns An object with confirmed type, canonical title, and canonical year.
 */
async function tvmazeSearch(title: string, year?: number): Promise<{
  confirmedType?: MediaType;
  canonicalTitle?: string;
  canonicalYear?: number;
}> {
  try {
    const url = "https://api.tvmaze.com/search/shows";
    const { data } = await axios.get(url, { params: { q: title }, timeout: 10000 });
    const arr = Array.isArray(data) ? data : [];
    const selection = selectMediaCandidate(
      { title, year, kind: "episode" },
      arr.map((item: any) => ({
        id: String(item?.show?.id ?? ""),
        title: item?.show?.name || "",
        kind: "show" as const,
        year: Number(String(item?.show?.premiered || "").slice(0, 4)) || undefined,
      })),
    );
    if (selection.status !== "matched" || !selection.candidate) return {};
    const best = arr.find((item: any) => String(item?.show?.id ?? "") === String(selection.candidate?.id))?.show;
    if (!best) return {};
    const name = best.name || title;
    const premiered = best.premiered ? Number(String(best.premiered).slice(0, 4)) : year;
    return { confirmedType: "tv", canonicalTitle: name, canonicalYear: premiered };
  } catch (e) {
    throw e;
  }
}

/**
 * Searches the iTunes Search API for a movie title to retrieve canonical
 * naming and release year. Used as a fallback when TMDB is not configured.
 *
 * @param title - The movie title to search for.
 * @param year - Optional year hint (returned if no result found).
 * @returns An object with confirmed type, canonical title, and canonical year.
 */
async function itunesMovieSearch(title: string, year?: number): Promise<{
  confirmedType?: MediaType;
  canonicalTitle?: string;
  canonicalYear?: number;
}> {
  try {
    const url = "https://itunes.apple.com/search";
    const { data } = await axios.get(url, { params: { term: title, media: "movie", limit: 5 }, timeout: 10000 });
    const results = Array.isArray(data?.results) ? data.results : [];
    const selection = selectMediaCandidate(
      { title, year, kind: "movie" },
      results.map((item: any, index: number) => ({
        id: String(item?.trackId ?? index),
        title: item?.trackName || "",
        kind: "movie" as const,
        year: item?.releaseDate ? new Date(item.releaseDate).getFullYear() : undefined,
      })),
    );
    if (selection.status !== "matched" || !selection.candidate) return {};
    const best = results.find((item: any, index: number) => String(item?.trackId ?? index) === String(selection.candidate?.id));
    if (!best) return {};
    const name = best.trackName || title;
    const y = best.releaseDate ? new Date(best.releaseDate).getFullYear() : year;
    return { confirmedType: "movie", canonicalTitle: name, canonicalYear: y };
  } catch (e) {
    throw e;
  }
}

// ===========================================================================
// Cached lookups
// ===========================================================================

type Meta = { confirmedType?: MediaType; canonicalTitle?: string; canonicalYear?: number };
/** A found title rarely changes; a miss is retried sooner in case the database catches up. */
const META_HIT_MS = 30 * 24 * 60 * 60 * 1000;
const META_MISS_MS = 3 * 24 * 60 * 60 * 1000;
const metaMemo = new Map<string, Meta>();
/** Set once TMDB rejects the key (401), so a wrong key costs one request, not one per file. */
let tmdbRejected = false;

/**
 * Looks a title up once and remembers the answer (memory and SQLite), so a
 * library of thousands of files doesn't re-query TMDB/TVMaze/iTunes for every
 * file on every pass. A lookup that fails (network, rate limit) isn't
 * remembered and is tried again next pass.
 */
export async function cachedMeta(kind: "movie" | "tv", title: string, year: number | undefined, lookup: () => Promise<Meta>): Promise<Meta> {
  const key = `meta:${kind}:${title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}:${year || ""}`;
  const memo = metaMemo.get(key);
  if (memo) return memo;
  const stored = getCacheEntry(key);
  if (stored) {
    try {
      const meta = JSON.parse(stored) as Meta;
      metaMemo.set(key, meta);
      return meta;
    } catch { /* re-fetch */ }
  }
  try {
    const meta = await lookup();
    metaMemo.set(key, meta);
    setCacheEntry(key, JSON.stringify(meta), Date.now() + (meta.canonicalTitle ? META_HIT_MS : META_MISS_MS));
    return meta;
  } catch {
    return {};
  }
}

function tmdbUsable(): boolean {
  return !!config.tmdbApiKey && !tmdbRejected;
}

async function withTmdbFallback(tmdb: () => Promise<Meta>, fallback: () => Promise<Meta>): Promise<Meta> {
  if (!tmdbUsable()) return fallback();
  try {
    return await tmdb();
  } catch (err: any) {
    if (err?.response?.status === 401) {
      tmdbRejected = true;
      console.warn(`[${new Date().toISOString()}][organize] TMDB rejected TMDB_API_KEY (401); using TVMaze and iTunes instead until restart. Set a valid key to use TMDB.`);
      return fallback();
    }
    throw err;
  }
}

function movieMeta(title: string, year?: number): Promise<Meta> {
  return cachedMeta("movie", title, year, () => withTmdbFallback(() => tmdbSearch(title, "movie", year), () => itunesMovieSearch(title, year)));
}

function showMeta(title: string, year?: number): Promise<Meta> {
  return cachedMeta("tv", title, year, () => withTmdbFallback(() => tmdbSearch(title, "tv", year), () => tvmazeSearch(title, year)));
}

/** Test hook. */
export function resetOrganizerLookups(): void {
  metaMemo.clear();
  tmdbRejected = false;
}

// ===========================================================================
// File Operations
// ===========================================================================

/**
 * Computes the target symlink path for an organised media file based on
 * its parsed metadata.
 *
 * Output structure:
 * - Movies: `<organizedBase>/Movies/<Title> (<Year>)/<Title> (<Year>).ext`
 * - Anime (TV): `<organizedBase>/Anime/<Show> (<Year>)/Season <SS>/<Show> S<SS>E<EE>.ext`
 * - TV (S/E): `<organizedBase>/TV/<Show> (<Year>)/Season <SS>/<Show> S<SS>E<EE>.ext`
 * - TV (absolute): `<organizedBase>/TV/<Show> (<Year>)/<Show> - <NNNN>.ext`
 * - TV (no episode): `<organizedBase>/TV/<Show> (<Year>)/<Show>.ext`
 *
 * @param p - The parsed metadata from {@link parseFilename}.
 * @param srcBaseName - The original filename (used as fallback for titles).
 * @param srcFullPath - The full path to the source file (used for torrent dir classification).
 * @returns The absolute target path, or `null` if type is unknown.
 */
export type OrganizerFilenameMode = "canonical" | "original";

/**
 * Selects the final basename without changing the canonical directory layout.
 * The source basename is already a filesystem basename, so preserving it does
 * not allow a release filename to escape the computed destination directory.
 */
export function selectOrganizerFilename(
  mode: OrganizerFilenameMode,
  canonicalFilename: string,
  sourceFilename: string,
): string {
  return mode === "original" ? path.basename(sourceFilename) : canonicalFilename;
}

export function computeTarget(
  p: Parsed,
  srcBaseName: string,
  srcFullPath?: string,
  filenameMode: OrganizerFilenameMode = config.organizerFilenameMode,
): string | null {
  const orgBase = config.organizedBase;
  if (p.type === "movie") {
    const title = p.title ? sanitize(p.title) : sanitize(path.parse(srcBaseName).name);
    const folder = p.year ? `${title} (${p.year})` : title;
    const dstDir = path.join(orgBase, "Movies", folder);
    const dstName = selectOrganizerFilename(filenameMode, `${folder}${p.ext}`, srcBaseName);
    return path.join(dstDir, dstName);
  }
  if (p.type === "tv") {
    // Check if the content is anime using the media classifier.
    // Extract the torrent directory name — the directory immediately under __all__/ or links/.
    let torrentDirName: string | undefined;
    if (srcFullPath) {
      const segments = srcFullPath.split(path.sep);
      const allIdx = segments.lastIndexOf("__all__");
      const linksIdx = segments.lastIndexOf("links");
      const rootIdx = Math.max(allIdx, linksIdx);
      if (rootIdx >= 0 && rootIdx + 1 < segments.length) {
        torrentDirName = segments[rootIdx + 1];
      }
    }
    const classifyInput = torrentDirName || p.show || srcBaseName;
    const mediaCategory = classifyTorrent(classifyInput);

    const show = p.show ? sanitize(p.show) : sanitize(path.parse(srcBaseName).name);
    const showDir = p.year ? `${show} (${p.year})` : show;

    if (mediaCategory === 'anime') {
      // Output to Anime/ instead of TV/
      if (typeof p.season === "number" && typeof p.episode === "number") {
        const seasonDir = `Season ${pad2(p.season)}`;
        const epStr = `${show} S${pad2(p.season)}E${pad2(p.episode)}`;
        const dstName = selectOrganizerFilename(filenameMode, `${epStr}${p.ext}`, srcBaseName);
        return path.join(orgBase, "Anime", showDir, seasonDir, dstName);
      }
      if (typeof p.absolute === "number") {
        const dstName = selectOrganizerFilename(filenameMode, `${show} - ${pad4(p.absolute)}${p.ext}`, srcBaseName);
        return path.join(orgBase, "Anime", showDir, dstName);
      }
      const dstName = selectOrganizerFilename(filenameMode, `${show}${p.ext}`, srcBaseName);
      return path.join(orgBase, "Anime", showDir, dstName);
    }

    if (typeof p.season === "number" && typeof p.episode === "number") {
      const seasonDir = `Season ${pad2(p.season)}`;
      const dstDir = path.join(orgBase, "TV", showDir, seasonDir);
      const fileName = selectOrganizerFilename(
        filenameMode,
        `${show} S${pad2(p.season)}E${pad2(p.episode)}${p.ext}`,
        srcBaseName,
      );
      return path.join(dstDir, fileName);
    }
    if (typeof p.absolute === "number") {
      const dstDir = path.join(orgBase, "TV", showDir);
      const fileName = selectOrganizerFilename(filenameMode, `${show} - ${pad4(p.absolute)}${p.ext}`, srcBaseName);
      return path.join(dstDir, fileName);
    }
    // TV with no episode info — place directly in the show directory
    const dstDir = path.join(orgBase, "TV", showDir);
    const fileName = selectOrganizerFilename(filenameMode, `${show}${p.ext}`, srcBaseName);
    return path.join(dstDir, fileName);
  }
  return null;
}

/**
 * Ensures a directory exists, creating it recursively if needed.
 *
 * @param p - The absolute path to ensure exists.
 */
async function ensureDir(p: string) {
  await fsp.mkdir(p, { recursive: true });
}

/**
 * Creates a relative symlink from `src` to `dst`. If a symlink already
 * exists at `dst` pointing to the correct target, it is left unchanged.
 * If a symlink exists but points elsewhere, it is replaced. Regular files
 * or directories at `dst` are left untouched to avoid data loss.
 *
 * @param src - The absolute path to the source (real) file.
 * @param dst - The absolute path where the symlink should be created.
 * @param dryRun - If `true`, log but do not actually create the symlink.
 */
export async function makeSymlink(src: string, dst: string, dryRun: boolean, avoidCollision = false) {
  const dstDir = path.dirname(dst);
  if (!dryRun) await ensureDir(dstDir);
  const relTarget = path.relative(dstDir, src);
  try {
    const st = await fsp.lstat(dst).catch(() => null);
    if (st) {
      if (st.isSymbolicLink()) {
        // Check if existing symlink already points to the correct target
        const cur = await fsp.readlink(dst).catch(() => "");
        const resolved = path.resolve(dstDir, cur);
        if (resolved === src) return; // Already correct — skip
        if (avoidCollision) {
          console.warn(`[${new Date().toISOString()}][organize] filename collision; keeping existing symlink`, {
            path: dst,
            existingTarget: resolved,
            incomingTarget: src,
          });
          return;
        }
        await fsp.unlink(dst);
      } else {
        // Exists as a regular file/directory — leave it to avoid data loss
        return;
      }
    }
    if (!dryRun) {
      await fsp.symlink(relTarget, dst);
    }
  } catch (e) {
    console.error(`[${new Date().toISOString()}][organize] symlink failed`, { src, dst, err: (e as any)?.message });
  }
}

/**
 * Allocates a deterministic alternate target when the canonical destination
 * is already owned by another source. Existing symlinks are never removed by
 * this function; the source path is part of the suffix so discovery order
 * cannot change the alternate name.
 */
export async function resolveCollisionTarget(src: string, dst: string): Promise<string> {
  const dstDir = path.dirname(dst);
  const ext = path.extname(dst);
  const stem = path.basename(dst, ext);
  const fingerprint = createHash("sha1").update(src).digest("hex").slice(0, 8);
  let candidate = dst;

  for (let index = 0; index < 100; index += 1) {
    const st = await fsp.lstat(candidate).catch(() => null);
    if (!st) return candidate;
    if (st.isSymbolicLink()) {
      const current = await fsp.readlink(candidate).catch(() => "");
      const currentTarget = path.resolve(path.dirname(candidate), current);
      if (await organizerSourcesMatch(src, currentTarget)) return candidate;
    }
    const suffix = index === 0 ? ` - ${fingerprint}` : ` - ${fingerprint}-${index}`;
    candidate = path.join(dstDir, `${stem}${suffix}${ext}`);
  }

  throw new Error(`unable to allocate collision-safe organizer target for ${dst}`);
}

/** Compare sources across symlinked/container mount aliases. */
async function organizerSourcesMatch(left: string, right: string): Promise<boolean> {
  const leftAbsolute = path.normalize(path.resolve(left));
  const rightAbsolute = path.normalize(path.resolve(right));
  if (leftAbsolute === rightAbsolute) return true;

  // realpath() performs I/O against the target. For provider-backed FUSE
  // mounts that I/O can block when the remote is degraded, so mounted
  // sources skip realpath and conservatively compare as non-matching.
  const mountBase = path.normalize(path.resolve(config.mountBase));
  const isMountedPath = (value: string) => value === mountBase || value.startsWith(mountBase + path.sep);
  if (isMountedPath(leftAbsolute) || isMountedPath(rightAbsolute)) return false;

  const [leftReal, rightReal] = await Promise.all([
    fsp.realpath(leftAbsolute).catch(() => leftAbsolute),
    fsp.realpath(rightAbsolute).catch(() => rightAbsolute),
  ]);
  return path.normalize(leftReal) === path.normalize(rightReal);
}

async function organizerSourceKey(source: string): Promise<string> {
  const absolute = path.normalize(path.resolve(source));
  const mountBase = path.normalize(path.resolve(config.mountBase));
  if (absolute === mountBase || absolute.startsWith(mountBase + path.sep)) return absolute;
  return fsp.realpath(absolute).then((resolved) => path.normalize(resolved)).catch(() => absolute);
}

/**
 * Recursively walks a directory tree, collecting absolute paths of video files.
 * Handles symlinks by falling back to `stat` when `withFileTypes` doesn't resolve.
 *
 * @param root - The directory to start walking from.
 * @param acc - Accumulator array to push discovered file paths into.
 * @param limit - Maximum number of files to collect (prevents runaway scans).
 */
async function walkDir(root: string, acc: string[], limit: number) {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch (err: any) {
    console.error(`[${new Date().toISOString()}][organize] failed to read directory ${root}`, { err: err?.message || String(err) });
    return;
  }

  for (const ent of entries) {
    const full = path.join(root, ent.name);
    let isDir = ent.isDirectory();
    let isFil = ent.isFile();
    // Symlinks may not report type correctly via withFileTypes — fall back to stat to follow them
    if (!isDir && !isFil) {
      const st = await fsp.stat(full).catch(() => null as any);
      if (st) {
        isDir = st.isDirectory();
        isFil = st.isFile();
      }
    }
    if (isDir) {
      await walkDir(full, acc, limit);
      if (acc.length >= limit) return;
    } else if (isFil) {
      if (isVideo(ent.name)) {
        acc.push(full);
        if (acc.length >= limit) return;
      }
    }
  }
}

// ===========================================================================
// Stale Symlink Pruning
// ===========================================================================

/**
 * Recursively walks the organised library directories and removes broken
 * symlinks (links whose targets no longer exist). Also removes empty
 * directories left behind after pruning.
 *
 * This handles the case where FUSE mounts are removed but the organised
 * symlinks remain, leaving thousands of dead links in the library.
 *
 * @param dir - The directory to prune.
 * @returns The count of removed symlinks and removed empty directories.
 */
async function pruneStaleSymlinks(dir: string): Promise<{ removedLinks: number; removedDirs: number }> {
  let removedLinks = 0;
  let removedDirs = 0;

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { removedLinks, removedDirs };
  }

  for (const ent of entries) {
    const full = path.join(dir, ent.name);

    if (ent.isDirectory()) {
      // Recurse into subdirectories first
      const sub = await pruneStaleSymlinks(full);
      removedLinks += sub.removedLinks;
      removedDirs += sub.removedDirs;

      // After pruning contents, remove the directory if it's now empty
      try {
        const remaining = await fsp.readdir(full);
        if (remaining.length === 0) {
          await fsp.rmdir(full);
          removedDirs++;
        }
      } catch { /* ignore — directory may have been removed already */ }
    } else if (ent.isSymbolicLink()) {
      // Check if the symlink target exists
      try {
        await fsp.stat(full); // stat follows the link — throws if target missing
      } catch {
        // Target doesn't exist — remove the broken symlink
        try {
          await fsp.unlink(full);
          removedLinks++;
        } catch (e: any) {
          console.warn(`[${new Date().toISOString()}][organize] failed to remove stale symlink`, { path: full, err: e?.message });
        }
      }
    }
  }

  return { removedLinks, removedDirs };
}

/** Remove valid links left behind when naming or classification changes. */
async function reconcileObsoleteSymlinks(
  dir: string,
  desiredBySource: Map<string, string>,
): Promise<{ removedLinks: number; removedDirs: number }> {
  let removedLinks = 0;
  let removedDirs = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { removedLinks, removedDirs };
  }

  // When Arr reconciliation exposes a category-root source, the provider's
  // __all__ view is only an aggregation alias. If both roots are scanned, the
  // same media file is discovered twice and collision handling creates a
  // second, suffixed organised symlink. Record category targets in this
  // directory so old __all__ aliases can be removed safely.
  const categoryTargetLeaves = new Set<string>();
  for (const ent of entries) {
    if (!ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    const current = await fsp.readlink(full).catch(() => "");
    const source = path.resolve(path.dirname(full), current);
    const relative = path.relative(path.resolve(config.mountBase), source);
    const segments = relative.split(path.sep);
    if (segments.length >= 3 && segments[1] !== "__all__") {
      categoryTargetLeaves.add(providerMediaKey(config.mountBase, source));
    }
  }

  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = await reconcileObsoleteSymlinks(full, desiredBySource);
      removedLinks += sub.removedLinks;
      removedDirs += sub.removedDirs;
      try {
        if ((await fsp.readdir(full)).length === 0) {
          await fsp.rmdir(full);
          removedDirs++;
        }
      } catch { /* directory may have disappeared */ }
      continue;
    }
    if (!ent.isSymbolicLink()) continue;

    const current = await fsp.readlink(full).catch(() => "");
    const source = path.resolve(path.dirname(full), current);
    const relative = path.relative(path.resolve(config.mountBase), source);
    const segments = relative.split(path.sep);
    const isProviderAllAlias = segments.length >= 3 && segments[1] === "__all__";
    const mediaKey = providerMediaKey(config.mountBase, source);
    if (isProviderAllAlias && categoryTargetLeaves.has(mediaKey)) {
      console.log(`[${new Date().toISOString()}][organize] obsolete __all__ alias`, {
        path: full,
        target: source,
      });
      await fsp.unlink(full);
      removedLinks++;
      continue;
    }
    const desired = desiredBySource.get(await organizerSourceKey(source));
    if (!desired || path.normalize(desired) === path.normalize(full)) continue;

    console.log(`[${new Date().toISOString()}][organize] obsolete organized symlink`, {
      path: full,
      target: source,
      replacement: desired,
    });
    await fsp.unlink(full);
    removedLinks++;
  }

  return { removedLinks, removedDirs };
}

/**
 * Select provider roots without scanning an aggregate alias alongside
 * authoritative category directories. Unknown/custom category directories are
 * included automatically when category roots exist.
 */
export function selectProviderRoots(providerBase: string, entries: fs.Dirent[]): string[] {
  const excluded = new Set(["__all__", "links"]);
  const categoryRoots = entries
    .filter((entry) => entry.isDirectory() && !excluded.has(entry.name) && !entry.name.startsWith("."))
    .map((entry) => path.join(providerBase, entry.name));
  if (categoryRoots.length > 0) return categoryRoots;

  const all = entries.find((entry) => entry.isDirectory() && entry.name === "__all__");
  if (all) return [path.join(providerBase, all.name)];

  const links = entries.find((entry) => entry.isDirectory() && entry.name === "links");
  if (links) return [path.join(providerBase, links.name)];

  return [providerBase];
}

/**
 * Return the provider-relative media path used to match aggregate aliases
 * against authoritative category links. Keeping the full relative path avoids
 * collisions when two sources have the same basename.
 */
export function providerMediaKey(mountBase: string, source: string): string {
  const relative = path.relative(path.resolve(mountBase), path.resolve(source));
  const segments = relative.split(path.sep);
  if (segments.length < 3) return relative;
  const categoryIndex = segments[1] === "__all__" ? 2 : 1;
  return segments.slice(categoryIndex + 1).join(path.sep);
}

// ===========================================================================
// Main Orchestration
// ===========================================================================

/**
 * Runs a single pass of the media organiser.
 *
 * First prunes any stale/broken symlinks from the organised library,
 * then scans all mounted provider directories for video files, parses their
 * filenames to determine type (movie/TV), looks up canonical metadata
 * from external APIs, and creates symlinks in the organised library.
 *
 * For unknown files, attempts multiple fallback strategies:
 * 1. Guess title from filename, then search TMDB/iTunes
 * 2. Guess title from parent directory name
 * 3. Guess title from release folder name
 * 4. Size-based heuristic: large standalone videos (>300MB) without TV
 *    context are assumed to be movies
 *
 * @param opts - Optional configuration for the scan.
 * @param opts.dryRun - If `true`, log actions but don't create symlinks.
 * @param opts.limit - Maximum number of files to process (default: ORG_MAX_FILES or 100000).
 */
export async function organizeOnce(opts?: { dryRun?: boolean; limit?: number }) {
  const dryRun = !!opts?.dryRun;
  const limit = opts?.limit ?? (Number(process.env.ORG_MAX_FILES) || 100000);

  const mountStatuses = await getConfiguredMountReadiness();
  const readinessByPath = new Map(
    mountStatuses.filter((status) => status.path).map((status) => [path.resolve(status.path!), status]),
  );
  const hasUnavailableSource = mountStatuses.some((status) => !status.ready);

  // --- Prune stale symlinks before scanning ---
  const orgBase = config.organizedBase;
  const movieDir = path.join(orgBase, "Movies");
  const tvDir = path.join(orgBase, "TV");
  const animeDir = path.join(orgBase, "Anime");

  try {
    const rootStat = await fsp.stat(orgBase);
    if (!rootStat.isDirectory()) {
      throw new Error("organized root is not a directory");
    }
    await fsp.access(
      orgBase,
      dryRun
        ? fs.constants.R_OK | fs.constants.X_OK
        : fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK,
    );
  } catch (err: any) {
    throw new Error(`organized root unavailable: ${orgBase}: ${err?.message || String(err)}`);
  }

  let totalRemovedLinks = 0;
  let totalRemovedDirs = 0;

  if (!hasUnavailableSource) {
    for (const dir of [movieDir, tvDir, animeDir]) {
      try {
        const st = await fsp.stat(dir);
        if (st.isDirectory()) {
          const { removedLinks, removedDirs } = await pruneStaleSymlinks(dir);
          totalRemovedLinks += removedLinks;
          totalRemovedDirs += removedDirs;
        }
      } catch { /* directory may not exist yet */ }
    }
  } else {
    console.warn(`[${new Date().toISOString()}][organize] skipping stale-content pruning while a source mount is not ready`);
  }

  if (totalRemovedLinks > 0 || totalRemovedDirs > 0) {
    console.log(`[${new Date().toISOString()}][organize] pruned stale content`, {
      removedSymlinks: totalRemovedLinks,
      removedEmptyDirs: totalRemovedDirs,
    });
  }

  // --- Scan mounted providers for video files ---
  const providerBases = config.providers.map((p) => path.join(config.mountBase, p));
  const roots: string[] = [];
  for (const b of providerBases) {
    const status = readinessByPath.get(path.resolve(b));
    if (config.runMount && status && !status.ready) {
      console.warn("[" + new Date().toISOString() + "][organize] skipping source mount", { reason: status.reason });
      continue;
    }
    const entries = await fsp.readdir(b, { withFileTypes: true }).catch(() => []);
    roots.push(...selectProviderRoots(b, entries));
  }

  // Add WebDAV mount roots where skipOrganiser is false
  if (config.webdavMountsEnabled) {
    const webdavRoots = getWebdavOrganiserRoots();
    for (const wr of webdavRoots) {
      const status = readinessByPath.get(path.resolve(wr));
      if (status && !status.ready) {
        console.warn(`[${new Date().toISOString()}][organize] skipping WebDAV source mount`, { reason: status.reason });
        continue;
      }
      const wrStat = await fsp.stat(wr).catch(() => null);
      if (wrStat?.isDirectory()) {
        roots.push(wr);
      }
    }
  }
  // Finished local torrents. Only complete files are ever in there
  if (localTorrentsOn()) roots.push(localLibraryDir());
  const files: string[] = [];
  for (const r of roots) {
    try {
      const st = await fsp.stat(r);
      if (st.isDirectory()) {
        await walkDir(r, files, limit);
      }
    } catch (_) { /* ignore — directory may not exist yet */ }
  }
  console.log(`[${new Date().toISOString()}][organize] scan`, { roots, files: files.length });
  if (files.length >= limit) {
    console.warn(`[${new Date().toISOString()}][organize] stopped at ${limit} files; the rest aren't organized. Raise ORG_MAX_FILES to include them.`);
  }

  // Filesystem traversal order is not stable across providers/filesystems.
  // Sorting makes collision assignment deterministic for a given source set.
  files.sort((a, b) => a.localeCompare(b));

  let processed = 0;
  let movieCount = 0;
  let tvCount = 0;
  let unknownCount = 0;
  const unknownSamples: string[] = [];
  const desiredBySource = new Map<string, string>();
  for (const src of files) {
    const base = path.basename(src);
    const structuredIdentity = parseMediaFilename(base, src);
    const persistedReview = getOrganizerReview(src);
    if (persistedReview?.decision === "dismissed") {
      unknownCount++;
      continue;
    }
    let parsed = enrichWithStructuredIdentity(parseFilename(base, src), base, src);

    // Enrich parsed results with metadata from external APIs
    if (parsed.type === "movie" && parsed.title) {
      const meta = await movieMeta(parsed.title, parsed.year);
      if (meta.canonicalTitle) parsed.title = cleanShowName(meta.canonicalTitle);
      if (meta.canonicalYear) parsed.year = meta.canonicalYear;
    } else if (parsed.type === "tv" && parsed.show) {
      const meta = await showMeta(parsed.show, parsed.year);
      if (meta.canonicalTitle) parsed.show = cleanShowName(meta.canonicalTitle);
      if (meta.canonicalYear) parsed.year = meta.canonicalYear;
    } else if (parsed.type === "unknown") {
      // Multi-stage fallback: try filename guess, parent dir guess, then release folder guess
      const baseNoExt = base.slice(0, -path.extname(base).length);
      const guess1 = guessTitleFromFilename(baseNoExt);
      const parentName = path.basename(path.dirname(src));
      const guess2 = guessTitleFromFilename(parentName);
      const dirGuess = pickCandidateTitleFromPath(src);

      const tryGuess = async (g: string | undefined) => {
        if (!g) return null as any;
        return movieMeta(g);
      };

      let meta = await tryGuess(guess1);
      if (!(meta?.confirmedType === "movie" || meta?.canonicalTitle)) {
        meta = await tryGuess(guess2);
      }
      if (!(meta?.confirmedType === "movie" || meta?.canonicalTitle)) {
        meta = await tryGuess(dirGuess);
      }
      if (meta?.confirmedType === "movie" || meta?.canonicalTitle) {
        parsed = { type: "movie", title: cleanShowName(meta.canonicalTitle || dirGuess || guess2 || guess1), year: meta.canonicalYear, ext: path.extname(base) } as Parsed;
      } else {
        // Size-based fallback: large standalone video without TV context → treat as movie
        try {
          const st = await fsp.stat(src);
          const isVideoFile = isVideo(base);
          const notTv = !isLikelyTvContext(src);
          const large = st?.size && st.size > 300 * 1024 * 1024; // >300MB
          if (isVideoFile && notTv && large) {
            const title = dirGuess || guess2 || guess1;
            if (title) {
              parsed = { type: "movie", title: cleanShowName(title), ext: path.extname(base) } as Parsed;
            }
          }
        } catch {}
      }
    }

    if (persistedReview?.decision === "accepted" && persistedReview.override) {
      parsed = applyOrganizerReviewOverride(parsed, persistedReview.override, base);
    }

    if (shouldDeferToReview(structuredIdentity, persistedReview?.decision)) {
      recordOrganizerReview(src, structuredIdentity);
      unknownCount++;
      if (unknownSamples.length < 10) unknownSamples.push(src);
      continue;
    }

    if (parsed.type === "movie") movieCount++; else if (parsed.type === "tv") tvCount++; else {
      unknownCount++;
      if (unknownSamples.length < 10) unknownSamples.push(src);
    }

    const dst = computeTarget(parsed, base, src);
    if (!dst) continue;

    let organizedTarget = dst;
    if (config.organizerFilenameMode === "original") {
      // Original release filenames: never silently replace a different
      // symlink on collision — keep the existing one.
      await makeSymlink(src, dst, dryRun, true);
    } else {
      // Canonical filenames: preserve colliding media versions under a
      // deterministic alternate target instead of replacing them.
      const safeDst = dryRun ? dst : await resolveCollisionTarget(src, dst);
      await makeSymlink(src, safeDst, dryRun);
      organizedTarget = safeDst;
    }
    if (!dryRun) desiredBySource.set(await organizerSourceKey(src), organizedTarget);
    processed++;
  }

  if (!dryRun && desiredBySource.size > 0) {
    let removedLinks = 0;
    let removedDirs = 0;
    for (const dir of [movieDir, tvDir, animeDir]) {
      const result = await reconcileObsoleteSymlinks(dir, desiredBySource);
      removedLinks += result.removedLinks;
      removedDirs += result.removedDirs;
    }
    if (removedLinks || removedDirs) {
      console.log(`[${new Date().toISOString()}][organize] reconciled obsolete content`, {
        removedSymlinks: removedLinks,
        removedEmptyDirs: removedDirs,
      });
    }
  }

  console.log(
    `[${new Date().toISOString()}][organize] complete`,
    { count: processed, movies: movieCount, tv: tvCount, unknown: unknownCount, dryRun, organizedBase: config.organizedBase, unknownSamples }
  );
}

// ===========================================================================
// Periodic Watcher
// ===========================================================================

/** Handle for the organiser's periodic interval timer. */
let organizerTimer: NodeJS.Timeout | null = null;

/**
 * Starts the periodic media organiser watcher. Runs {@link organizeOnce}
 * on a configurable interval (minimum 30 seconds, default 300 seconds).
 *
 * The first scan kicks off immediately. Subsequent scans run at the
 * configured interval. Calling this function multiple times is safe —
 * duplicate timers are prevented.
 */
export function startOrganizerWatch() {
  if (organizerTimer) return;
  const every = Math.max(30, Number(config.orgScanIntervalSeconds || 300));
  console.log(`[${new Date().toISOString()}][organize] watch started`, { everySeconds: every });
  // A scan of a large library can outlast the interval
  const tick = nonOverlapping(async () => {
    try {
      await organizeOnce();
    } catch (e) {
      console.error(`[${new Date().toISOString()}][organize] error`, { err: (e as any)?.message });
    }
  });
  organizerTimer = setInterval(tick, every * 1000);
  // Kick immediately
  tick();
}
