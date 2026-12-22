/** A tiny private swarm for tests: a tracker, .torrent files, and engines to put in it. */

import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';

export const ENGINE = [
  process.env.LOCAL_TORRENTS_BIN,
  path.resolve(__dirname, '../../../engine/target/release/schrodrive-torrents'),
  path.resolve(__dirname, '../../../engine/target/debug/schrodrive-torrents'),
].find((p) => p && fs.existsSync(p));

type B = number | string | Buffer | B[] | { [k: string]: B };
export function bencode(v: B): Buffer {
  if (typeof v === 'number') return Buffer.from(`i${v}e`);
  if (typeof v === 'string') return bencode(Buffer.from(v));
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(bencode), Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'), ...Object.keys(v).sort().flatMap((k) => [bencode(k), bencode(v[k])]), Buffer.from('e')]);
}

export function makeTorrent(name: string, files: Record<string, Buffer>, announce: string, isPrivate = false) {
  const all = Buffer.concat(Object.values(files));
  const size = 65536;
  const pieces: Buffer[] = [];
  for (let i = 0; i < all.length; i += size) pieces.push(createHash('sha1').update(all.subarray(i, i + size)).digest());
  const info: B = {
    files: Object.entries(files).map(([p, b]) => ({ length: b.length, path: p.split('/') })),
    name, 'piece length': size, pieces: Buffer.concat(pieces), ...(isPrivate ? { private: 1 } : {}),
  };
  return { file: bencode({ announce, info }), hash: createHash('sha1').update(bencode(info)).digest('hex') };
}

export interface Announce { port: number; event: string; uploaded: number; downloaded: number; left: number; agent: string }

export async function startTracker() {
  const seen: Announce[] = [];
  const peers = new Map<string, Set<number>>();
  const server = http.createServer((req, res) => {
    const raw = (req.url || '').split('?')[1] || '';
    const q = new URLSearchParams(raw.replace(/(info_hash|peer_id)=[^&]*&?/g, ''));
    const hash = /info_hash=([^&]*)/.exec(raw)?.[1] || '';
    const a = {
      port: Number(q.get('port')), event: q.get('event') || '', uploaded: Number(q.get('uploaded')),
      downloaded: Number(q.get('downloaded')), left: Number(q.get('left')), agent: String(req.headers['user-agent']),
    };
    seen.push(a);
    const swarm = peers.get(hash) || peers.set(hash, new Set()).get(hash)!;
    const others = [...swarm].filter((p) => p !== a.port);
    if (a.event === 'stopped') swarm.delete(a.port); else swarm.add(a.port);
    const compact = Buffer.concat(others.map((p) => Buffer.from([127, 0, 0, 1, p >> 8, p & 255])));
    res.end(bencode({ interval: 1800, peers: compact }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/announce`, seen, close: () => server.close() };
}

export class Engine {
  proc!: ChildProcess;
  log = '';
  constructor(readonly dir: string, readonly api: number, readonly port: number, readonly env: Record<string, string> = {}) {}

  start(): Promise<number | null> {
    this.proc = spawn(ENGINE!, [], {
      env: {
        TORRENTS_DIR: this.dir, TORRENTS_STATE_DIR: path.join(this.dir, 'state'), TORRENTS_API_PORT: String(this.api),
        TORRENTS_API_TOKEN: 'test', TORRENTS_PEER_PORT: String(this.port), TORRENTS_DHT: 'false', TORRENTS_MIN_FREE_GB: '0', ...this.env,
      },
    });
    const add = (d: Buffer) => { this.log += d; };
    this.proc.stdout!.on('data', add);
    this.proc.stderr!.on('data', add);
    return new Promise((r) => this.proc.once('close', r));
  }
  async stop(): Promise<void> {
    if (this.proc.exitCode !== null) return;
    const closed = new Promise((r) => this.proc.once('close', r));
    this.proc.kill('SIGTERM');
    await closed;
  }
  async call(method: string, route: string, body?: unknown, token = 'test'): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.api}${route}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json();
  }
  ready = () => until(() => this.call('GET', '/status').catch(() => null), 15_000, () => this.log);
  one = async () => (await this.call('GET', '/torrents'))[0];
}

export async function until<T>(get: () => Promise<T> | T, ms = 20_000, why: () => string = () => ''): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out. ${why()}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
