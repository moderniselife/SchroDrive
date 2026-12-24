/**
 * SchroDrive — Magnets made from an info hash
 *
 * A bare hash leaves a debrid service with only the DHT to find the torrent by, and nothing to
 * call it: it shows up under its hash and often stays at 0% until it is removed.
 *
 * @module core/magnet
 */

/** Large public trackers, which most public torrents are announced to. */
const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
];

/** A magnet for a torrent known by its hash, with its name (unless that is only the hash again). */
export function magnetFromHash(hash: string, name?: string): string {
  const n = (name ?? '').trim();
  const dn = n && !/^([a-f0-9]{40}|[a-z2-7]{32})$/i.test(n) ? `&dn=${encodeURIComponent(n)}` : '';
  return `magnet:?xt=urn:btih:${hash.toUpperCase()}${dn}${TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
}
