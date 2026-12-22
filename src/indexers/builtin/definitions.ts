/**
 * The community's tracker definitions, downloaded once a day and kept in the data folder.
 *
 * They are the files Prowlarr uses. Your own go in `indexers/custom/*.yml` in the data folder and
 * win over one with the same id.
 *
 * @module indexers/builtin/definitions
 */

import fs from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import axios from 'axios';
import { parse } from 'yaml';
import { config } from '../../core/config';
import { IndexerError, type Definition } from './types';

const LOG = '[indexers]';
/** Newer layouts can hold things we don't know how to run. */
const NEWEST_LAYOUT = 11;
const FRESH_MS = 24 * 60 * 60 * 1000;
const MAX_ARCHIVE = 64 * 1024 * 1024;

const root = () => path.join(config.dataDir, 'indexers');
const packFile = () => path.join(root(), 'definitions.json');

interface Pack { at: number; etag?: string; files: Record<string, string> }

let pack: Pack | null = null;
let parsed = new Map<string, Definition | null>();
let updating: Promise<void> | null = null;

/** The YAML files of a `.tar.gz` of the Prowlarr/Indexers repository, from the newest layout we know. */
export function readArchive(gz: Buffer): Record<string, string> {
  const tar = gunzipSync(gz, { maxOutputLength: MAX_ARCHIVE * 4 });
  const layouts = new Map<number, Record<string, string>>();
  for (let at = 0; at + 512 <= tar.length;) {
    const field = (from: number, len: number) => tar.toString('utf8', at + from, at + from + len).replace(/\0.*$/s, '');
    const name = field(0, 100);
    if (!name) break;
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const m = /\/definitions\/v(\d+)\/([\w.-]+)\.yml$/.exec(field(345, 155) ? `${field(345, 155)}/${name}` : name);
    if (m && Number(m[1]) <= NEWEST_LAYOUT) {
      const layout = layouts.get(Number(m[1])) ?? {};
      layout[m[2]] = tar.toString('utf8', at + 512, at + 512 + size);
      layouts.set(Number(m[1]), layout);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return layouts.get(Math.max(...layouts.keys())) ?? {};
}

function load(): Pack {
  if (!pack) {
    try { pack = JSON.parse(fs.readFileSync(packFile(), 'utf8')) as Pack; } catch { pack = { at: 0, files: {} }; }
  }
  return pack;
}

async function download(): Promise<void> {
  const have = load();
  const res = await axios.get(config.indexerDefinitionsUrl, {
    responseType: 'arraybuffer', timeout: 60_000, maxContentLength: MAX_ARCHIVE,
    headers: have.etag ? { 'If-None-Match': have.etag } : {},
    validateStatus: (s) => s === 200 || s === 304,
  });
  const files = res.status === 304 ? have.files : readArchive(Buffer.from(res.data));
  if (!Object.keys(files).length) throw new Error('the download held no definitions');
  pack = { at: Date.now(), etag: (res.headers.etag as string | undefined) ?? have.etag, files };
  parsed = new Map();
  fs.mkdirSync(root(), { recursive: true });
  const temp = `${packFile()}.new`;
  fs.writeFileSync(temp, JSON.stringify(pack));
  fs.renameSync(temp, packFile());
  console.log(`${LOG} ${Object.keys(files).length} tracker definitions ready`);
}

/** Gets definitions when there are none or they are a day old. An old set is kept if that fails. */
export async function refreshDefinitions(force = false): Promise<void> {
  if (!force && Date.now() - load().at < FRESH_MS) return;
  updating ??= download().finally(() => { updating = null; });
  try {
    await updating;
  } catch (err: any) {
    if (!Object.keys(load().files).length || force) throw new IndexerError(`Couldn't download the tracker definitions: ${err?.message}`, 'definition');
    console.warn(`${LOG} Couldn't update the tracker definitions, using the ones from before: ${err?.message}`);
  }
}

function customFiles(): Record<string, string> {
  const dir = path.join(root(), 'custom');
  try {
    return Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f.replace(/\.ya?ml$/, ''), fs.readFileSync(path.join(dir, f), 'utf8')]));
  } catch { return {}; }
}

function read(id: string, text: string | undefined): Definition | null {
  if (text === undefined) return null;
  const key = `${id}\n${text.length}`;
  let def = parsed.get(key);
  if (def === undefined) {
    try {
      def = parse(text) as Definition;
      if (!def?.name || !def.links?.length || !def.search?.fields) def = null;
      // Known by its file name everywhere: a few files say something else inside
      else def.id = id;
    } catch (err: any) {
      console.warn(`${LOG} The definition of ${id} can't be read: ${err?.message}`);
      def = null;
    }
    parsed.set(key, def);
  }
  return def;
}

export function definition(id: string): Definition | null {
  return read(id, customFiles()[id] ?? load().files[id]);
}

export function allDefinitions(): Definition[] {
  return Object.entries({ ...load().files, ...customFiles() })
    .map(([id, text]) => read(id, text))
    .filter((d): d is Definition => d !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const definitionsAt = (): number | null => load().at || null;
