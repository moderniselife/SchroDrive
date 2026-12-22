/**
 * Gets the magnet or .torrent file behind a search result that only has a link.
 *
 * @module indexers/download
 */

import axios from 'axios';
import { config } from '../core/config';
import { resolveBuiltin } from './builtin';

export type Resolved = ({ magnet: string } | { torrent: Buffer }) & { private?: boolean; need?: { ratio?: number; minutes?: number } };

const originOf = (url: string | undefined): string | null => { try { return url ? new URL(url).origin : null; } catch { return null; } };

/** Links we know how to follow: our own indexers', and those on the Prowlarr or Jackett that is set up here. */
export function isIndexerLink(link: string): boolean {
  if (link.startsWith('indexer:')) return true;
  const origin = originOf(link);
  if (origin === null) return false;
  // Only their download addresses: they are asked with the API key, which can do far more
  const { pathname } = new URL(link);
  return (origin === originOf(config.prowlarrUrl) && /\/\d+\/download$/.test(pathname))
    || (origin === originOf(config.jackettUrl) && /\/dl\/[^/]+\/?$/.test(pathname));
}

/** A link without the API key in it, so search results don't give the key away. */
export function withoutKey(link: string | undefined): string | undefined {
  if (!link || !isIndexerLink(link) || link.startsWith('indexer:')) return link;
  const url = new URL(link);
  for (const k of [...url.searchParams.keys()]) if (/^(jackett_)?apikey$/i.test(k)) url.searchParams.delete(k);
  return url.toString();
}

export async function resolveIndexerLink(link: string): Promise<Resolved> {
  if (link.startsWith('indexer:')) return resolveBuiltin(link);
  if (!isIndexerLink(link)) throw new Error('That link is not from an indexer that is set up here');
  const url = new URL(link);
  const prowlarr = url.origin === originOf(config.prowlarrUrl);
  if (prowlarr) url.searchParams.set('apikey', config.prowlarrApiKey);
  else url.searchParams.set('jackett_apikey', config.jackettApiKey);
  const name = prowlarr ? 'Prowlarr' : 'Jackett';
  // They fetch the file themselves, or redirect to a magnet. A redirect anywhere else isn't followed
  const res = await axios.get(url.toString(), { responseType: 'arraybuffer', maxRedirects: 0, timeout: 60_000, maxContentLength: 20 * 1024 * 1024, validateStatus: () => true })
    .catch((err) => { throw new Error(`${name} didn't answer: ${err?.code ?? 'request failed'}`); });
  const to = String(res.headers.location ?? '');
  if (to.startsWith('magnet:')) return { magnet: to };
  const body = Buffer.from(res.data);
  if (res.status === 200 && body[0] === 0x64) return { torrent: body };
  throw new Error(`${name} couldn't get the torrent (it answered ${res.status})`);
}
