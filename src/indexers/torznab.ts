/**
 * Our own indexers as one Torznab feed, for Radarr, Sonarr and other apps that used Prowlarr.
 *
 * @module indexers/torznab
 */

import { CATEGORIES } from './builtin/categories';
import type { BuiltinResult } from './builtin';

const xml = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

export const capsXml = (): string => `<?xml version="1.0" encoding="UTF-8"?>
<caps><server title="SchroDrive"/><limits default="100" max="100"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep,imdbid"/><movie-search available="yes" supportedParams="q,imdbid"/><music-search available="yes" supportedParams="q"/><book-search available="yes" supportedParams="q"/></searching><categories>${
  CATEGORIES.map((c) => `<category id="${c.id}" name="${xml(c.name)}">${c.subs.map((s) => `<subcat id="${s.id}" name="${xml(s.name.split('/')[1])}"/>`).join('')}</category>`).join('')
}</categories></caps>`;

export const errorXml = (code: number, message: string): string => `<?xml version="1.0" encoding="UTF-8"?>\n<error code="${code}" description="${xml(message)}"/>`;

/** `S03E07`, `S03` or a date, the way releases are named, from what an app asks for. */
export function queryText(q: { q?: string; season?: string; ep?: string }): string {
  const text = (q.q ?? '').trim();
  if (!q.season) return text;
  const daily = /^(\d{2})\/(\d{2})$/.exec(q.ep ?? '');
  if (daily) return `${text} ${q.season} ${daily[1]} ${daily[2]}`.trim();
  const two = (n: string) => n.padStart(2, '0');
  return `${text} S${two(q.season)}${q.ep ? `E${two(q.ep)}` : ''}`.trim();
}

export function feedXml(results: BuiltinResult[], download: (token: string) => string): string {
  const items = results.map((r) => {
    const url = r.downloadUrl ? download(r.downloadUrl) : r.magnetUrl ?? '';
    const attr = (name: string, value: unknown) => (value === undefined || value === null ? '' : `<torznab:attr name="${name}" value="${xml(value)}"/>`);
    return `<item><title>${xml(r.title)}</title><guid>${xml(r.infoUrl ?? r.infoHash ?? url)}</guid>${r.infoUrl ? `<comments>${xml(r.infoUrl)}</comments>` : ''}`
      + `<pubDate>${new Date(r.publishDate ?? Date.now()).toUTCString()}</pubDate><size>${r.size}</size><link>${xml(url)}</link>`
      + `<enclosure url="${xml(url)}" length="${r.size}" type="application/x-bittorrent"/>`
      + r.categories.map((c) => `<category>${c}</category>`).join('')
      + r.categories.map((c) => attr('category', c)).join('')
      + attr('seeders', r.seeders) + attr('peers', r.seeders + r.leechers) + attr('infohash', r.infoHash) + attr('magneturl', r.magnetUrl)
      + attr('downloadvolumefactor', r.freeleech ? 0 : 1) + attr('uploadvolumefactor', 1)
      + attr('minimumratio', r.need?.ratio) + attr('minimumseedtime', r.need?.minutes ? r.need.minutes * 60 : undefined)
      + `<indexer>${xml(r.indexer)}</indexer></item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>SchroDrive</title>\n${items}\n</channel></rss>`;
}
