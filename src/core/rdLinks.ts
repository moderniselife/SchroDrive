/**
 * Real-Debrid file-to-link mapping.
 *
 * RD's /torrents/info returns one link per selected file, in order, except
 * when it packs the torrent into a single archive (.rar): then a 150-episode
 * season pack has ONE link, to a 26 GB archive. Mapping that link to the first
 * episode makes every read fail ("Content-Range ... does not match expected
 * size") and the rest of the pack disappears. A single link for several files
 * can also just mean the others aren't ready, so the link is checked once
 * (/unrestrict/check, cached). Archives can't be streamed: those torrents are
 * listed as empty and remembered for `schrodrive doctor`.
 */

export interface RDFileLink { file: any; linkIndex: number }

const ARCHIVE_EXT = /\.(rar|zip|7z|tar|gz)$/i;

/** Selected files paired with their link, in RD's order. */
export function mapRDFilesToLinks(files: any[], links: string[]): { mapped: RDFileLink[]; suspectArchive: boolean; skipped: number } {
  const selected = (files || []).filter((f) => f?.selected === 1);
  const suspectArchive = selected.length > 1 && links.length === 1
    && !selected.some((f) => ARCHIVE_EXT.test(String(f.path || "")));
  const mapped = selected.slice(0, links.length).map((file, linkIndex) => ({ file, linkIndex }));
  return { mapped, suspectArchive, skipped: selected.length - mapped.length };
}

const linkIsArchive = new Map<string, boolean>();

/**
 * Whether an RD link is an archive, asking RD once per link. Unknown (the
 * check failed) counts as not an archive, keeping the old behaviour.
 */
export async function rdLinkIsArchive(link: string, check: (link: string) => Promise<{ filename?: string }>): Promise<boolean> {
  const known = linkIsArchive.get(link);
  if (known !== undefined) return known;
  try {
    const info = await check(link);
    const archive = ARCHIVE_EXT.test(String(info?.filename || ""));
    linkIsArchive.set(link, archive);
    return archive;
  } catch {
    return false;
  }
}

/**
 * The files to list for a torrent: none when RD packed it into one archive.
 * `name` is the torrent's name, for the doctor report.
 */
export async function listableRDFiles(
  torrentId: string, name: string, files: any[], links: string[],
  check: (link: string) => Promise<{ filename?: string }>,
  warn: (msg: string) => void,
): Promise<RDFileLink[]> {
  const { mapped, suspectArchive, skipped } = mapRDFilesToLinks(files, links);
  if (suspectArchive && await rdLinkIsArchive(links[0], check)) {
    if (noteArchivedTorrent(torrentId, name)) {
      warn(`Torrent ${torrentId} (${name}): Real-Debrid packed its ${mapped.length + skipped} files into one archive, which can't be streamed — not listing them`);
    }
    return [];
  }
  if (skipped > 0) warn(`Torrent ${torrentId}: ${skipped} selected file(s) have no link — skipping them`);
  return mapped;
}

/**
 * Whether the file RD hands back for a link is not the one we listed: an
 * archive in place of a video, or a size that doesn't match.
 */
export function rdLinkMismatch(expectedName: string | undefined, expectedSize: number | undefined, got: { filename?: string; filesize?: number }): string | null {
  const name = String(got?.filename || "");
  if (name && ARCHIVE_EXT.test(name) && !(expectedName && ARCHIVE_EXT.test(expectedName))) {
    return `Real-Debrid serves this torrent as one archive (${name}), which can't be streamed`;
  }
  const size = Number(got?.filesize || 0);
  if (expectedSize && size && Math.abs(size - expectedSize) > Math.max(1024 * 1024, expectedSize * 0.01)) {
    return `link points at a different file (${name || "unknown"}, ${size} bytes; expected ${expectedSize})`;
  }
  return null;
}

const archivedTorrents = new Map<string, string>();

/** Test hook. */
export function resetRDLinks(): void {
  linkIsArchive.clear();
  archivedTorrents.clear();
  rdLinksCache?.clear();
  distrusted?.clear();
}

export function noteArchivedTorrent(id: string, name: string): boolean {
  const isNew = !archivedTorrents.has(id);
  archivedTorrents.set(id, name);
  return isNew;
}

/** Torrents RD has packed into archives (id → name), as seen by listings so far. */
export function archivedRDTorrents(): Map<string, string> {
  return new Map(archivedTorrents);
}

/**
 * Each torrent's links, from the last /torrents/info answer. A finished
 * torrent's links never change, so pressing Play doesn't need to ask RD for
 * the torrent again before unrestricting: one API call (and rate-limit slot)
 * less on every cold start.
 */
const rdLinksCache = new Map<string, { links: string[]; at: number }>();
const RD_LINKS_TTL_MS = 6 * 60 * 60 * 1000;

export function rememberRDLinks(torrentId: string, links: string[], now = Date.now()): void {
  if (links.length) rdLinksCache.set(torrentId, { links, at: now });
}

export function knownRDLinks(torrentId: string, now = Date.now()): string[] | null {
  const e = rdLinksCache.get(torrentId);
  if (!e || now - e.at > RD_LINKS_TTL_MS) return null;
  return e.links;
}

export function forgetRDLinks(torrentId: string): void {
  rdLinksCache.delete(torrentId);
}


const distrusted = new Set<string>();

/** A stored link failed once for this torrent; look it up afresh from now on. */
export function distrustStoredLink(torrentId: string): void {
  distrusted.add(torrentId);
}

export function distrustedStoredLink(torrentId: string): boolean {
  return distrusted.has(torrentId);
}
