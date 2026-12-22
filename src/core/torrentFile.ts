/**
 * SchroDrive — Reading .torrent files
 *
 * Just enough of the format to know a torrent's hash, name, trackers and whether it is private.
 *
 * @module core/torrentFile
 */

import { createHash } from 'crypto';

export interface TorrentFileInfo {
  /** Uppercase v1 info hash. */
  hash: string;
  name: string;
  /** Set by private trackers: peers may only come from that tracker. */
  private: boolean;
  trackers: string[];
}

type Value = number | Buffer | Value[] | Map<string, Value>;

const MAX_DEPTH = 32;

/** Reads a .torrent file. Throws when it isn't one. */
export function readTorrentFile(buf: Buffer): TorrentFileInfo {
  let pos = 0;
  let infoSpan: [number, number] | undefined;

  const until = (end: string): string => {
    const at = buf.indexOf(end, pos, 'latin1');
    if (at < 0) throw new Error('Not a valid .torrent file');
    const text = buf.toString('latin1', pos, at);
    pos = at + 1;
    return text;
  };
  const bytes = (): Buffer => {
    const len = until(':');
    if (!/^\d{1,9}$/.test(len) || pos + Number(len) > buf.length) throw new Error('Not a valid .torrent file');
    const value = buf.subarray(pos, pos + Number(len));
    pos += Number(len);
    return value;
  };
  const read = (depth: number): Value => {
    if (depth > MAX_DEPTH) throw new Error('Not a valid .torrent file');
    const c = String.fromCharCode(buf[pos] ?? 0);
    if (c === 'i') {
      pos++;
      const n = Number(until('e'));
      if (!Number.isFinite(n)) throw new Error('Not a valid .torrent file');
      return n;
    }
    if (c === 'l') {
      pos++;
      const list: Value[] = [];
      while (buf[pos] !== 0x65) list.push(read(depth + 1));
      pos++;
      return list;
    }
    if (c === 'd') {
      pos++;
      const map = new Map<string, Value>();
      while (buf[pos] !== 0x65) {
        const key = bytes().toString('latin1');
        const start = pos;
        map.set(key, read(depth + 1));
        if (depth === 0 && key === 'info') infoSpan = [start, pos];
      }
      pos++;
      return map;
    }
    return bytes();
  };

  const root = read(0);
  const info = root instanceof Map ? root.get('info') : undefined;
  if (!(root instanceof Map) || !(info instanceof Map) || !infoSpan) throw new Error('Not a valid .torrent file');

  const text = (v: Value | undefined) => (Buffer.isBuffer(v) ? v.toString('utf8') : '');
  const tiers = root.get('announce-list');
  const listed = Array.isArray(tiers) ? tiers.flatMap((t) => (Array.isArray(t) ? t.map(text) : [])) : [];
  const hash = createHash('sha1').update(buf.subarray(...infoSpan)).digest('hex').toUpperCase();
  return {
    hash,
    name: text(info.get('name.utf-8')) || text(info.get('name')) || `torrent-${hash.slice(0, 8)}`,
    private: info.get('private') === 1,
    trackers: [...new Set([text(root.get('announce')), ...listed].filter(Boolean))],
  };
}

/** A magnet link for a public torrent, so it can be tried elsewhere later. */
export function magnetFor(t: TorrentFileInfo): string {
  const trackers = t.trackers.map((u) => `&tr=${encodeURIComponent(u)}`).join('');
  return `magnet:?xt=urn:btih:${t.hash}&dn=${encodeURIComponent(t.name)}${trackers}`;
}
