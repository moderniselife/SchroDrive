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
  /** Every file in order, relative to the folder it is saved in. Padding is filler, never on disk. */
  files: Array<{ path: string; size: number; padding: boolean }>;
  /** The part the hash is made from, exactly as it was. */
  info: Buffer;
}

export type Value = number | Buffer | Value[] | Map<string, Value>;

const MAX_DEPTH = 32;

/** Decodes bencoded data. `infoSpan` is where a top-level "info" lies in it. Throws when it is damaged. */
export function decode(buf: Buffer): { root: Value; infoSpan?: [number, number] } {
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

  return { root: read(0), infoSpan };
}

/** Text from a decoded value; '' when it isn't text. */
export const text = (v: Value | undefined): string => (Buffer.isBuffer(v) ? v.toString('utf8') : '');

/** Reads a .torrent file. Throws when it isn't one. */
export function readTorrentFile(buf: Buffer): TorrentFileInfo {
  const { root, infoSpan } = decode(buf);
  const info = root instanceof Map ? root.get('info') : undefined;
  if (!(root instanceof Map) || !(info instanceof Map) || !infoSpan) throw new Error('Not a valid .torrent file');

  const tiers = root.get('announce-list');
  const listed = Array.isArray(tiers) ? tiers.flatMap((t) => (Array.isArray(t) ? t.map(text) : [])) : [];
  const hash = createHash('sha1').update(buf.subarray(...infoSpan)).digest('hex').toUpperCase();
  const name = text(info.get('name.utf-8')) || text(info.get('name')) || `torrent-${hash.slice(0, 8)}`;
  const list = info.get('files');
  const files = Array.isArray(list)
    ? list.map((f) => {
        if (!(f instanceof Map)) throw new Error('Not a valid .torrent file');
        const parts = f.get('path.utf-8') ?? f.get('path');
        return {
          path: [name, ...(Array.isArray(parts) ? parts.map(text) : [])].join('/'),
          size: Number(f.get('length')) || 0,
          padding: text(f.get('attr')).includes('p'),
        };
      })
    : [{ path: name, size: Number(info.get('length')) || 0, padding: false }];
  return {
    hash,
    name,
    private: info.get('private') === 1,
    trackers: [...new Set([text(root.get('announce')), ...listed].filter(Boolean))],
    files,
    info: buf.subarray(...infoSpan),
  };
}

/** The same torrent with other trackers. They aren't part of the hash. */
export function withTrackers(t: TorrentFileInfo, trackers: string[]): Buffer {
  const str = (s: string) => Buffer.concat([Buffer.from(`${Buffer.byteLength(s)}:`), Buffer.from(s)]);
  const parts = [Buffer.from('d')];
  if (trackers.length > 0) {
    parts.push(str('announce'), str(trackers[0]), str('announce-list'), Buffer.from('l'),
      ...trackers.flatMap((u) => [Buffer.from('l'), str(u), Buffer.from('e')]), Buffer.from('e'));
  }
  return Buffer.concat([...parts, str('info'), t.info, Buffer.from('e')]);
}

/** A magnet link for a public torrent, so it can be tried elsewhere later. */
export function magnetFor(t: TorrentFileInfo): string {
  const trackers = t.trackers.map((u) => `&tr=${encodeURIComponent(u)}`).join('');
  return `magnet:?xt=urn:btih:${t.hash}&dn=${encodeURIComponent(t.name)}${trackers}`;
}
