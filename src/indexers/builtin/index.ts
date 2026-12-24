/**
 * SchroDrive's own indexers: the trackers that were added, searched directly without Prowlarr or
 * Jackett. None are added to begin with, and then nothing here does anything.
 *
 * @module indexers/builtin
 */

import crypto from 'crypto';
import axios from 'axios';
import { config } from '../../core/config';
import { getDb } from '../../core/db';
import { stripTmdbQuery } from '../shared';
import { allDefinitions, definition, definitionsAt, refreshDefinitions } from './definitions';
import { Tracker, type Account } from './tracker';
import { IndexerError, type Definition, type Query, type Release } from './types';

export { IndexerError, refreshDefinitions };
export type { Query, Release };

const LOG = '[indexers]';
const MAX_AT_ONCE = 8;
/** How long a failing tracker is left alone: after one failure, two, three… */
const REST_MINUTES = [0, 1, 5, 15, 30, 60];
/** Shown instead of a saved password; sent back, it means "leave it as it is". */
export const HIDDEN = '••••••••';

interface Row {
  id: string; definition: string; name: string; url: string | null; settings: string; cookies: string; enabled: number;
  last_ok: number | null; last_results: number | null; last_error: string | null; failed_at: number | null; failures: number;
}

export interface IndexerInfo {
  id: string;
  definition: string;
  name: string;
  type: Definition['type'] | null;
  enabled: boolean;
  url: string;
  links: string[];
  settings: SettingInfo[];
  /** `resting`: failing, so it is skipped until `retry_at`. `gone`: its definition no longer exists. */
  state: 'ok' | 'untested' | 'failing' | 'resting' | 'off' | 'gone';
  error: string | null;
  last_ok: number | null;
  last_results: number | null;
  retry_at: number | null;
}

export interface SettingInfo { name: string; type: string; label: string; value: unknown; options?: Record<string, string>; secret: boolean }

/** A result, shaped like Prowlarr's so everything that reads those can read it. */
export interface BuiltinResult {
  title: string;
  size: number;
  seeders: number;
  leechers: number;
  indexer: string;
  magnetUrl?: string;
  infoHash?: string;
  /** Resolved by {@link resolveBuiltin}: `indexer:<id>:<link>`. */
  downloadUrl?: string;
  infoUrl?: string;
  publishDate?: string;
  categories: number[];
  /** From a private tracker: it must be downloaded locally and never go to debrid. */
  private: boolean;
  freeleech: boolean;
  need?: { ratio?: number; minutes?: number };
}

const trackers = new Map<string, Tracker>();
const rows = () => getDb().prepare('SELECT * FROM indexers ORDER BY name COLLATE NOCASE').all() as Row[];
const row = (id: string) => {
  const r = getDb().prepare('SELECT * FROM indexers WHERE id = ?').get(id) as Row | null;
  if (!r) throw new IndexerError('That indexer has been removed');
  return r;
};

/** Whether any are added and switched on. */
export function hasBuiltinIndexers(): boolean {
  try { return !!getDb().prepare('SELECT 1 FROM indexers WHERE enabled = 1 LIMIT 1').get(); } catch { return false; }
}

const isSecret = (s: { name: string; type: string }) => s.type === 'password' || /cookie|passkey|apikey|api_key|rsskey|token|2fa|secret|^pid$/i.test(s.name);
const isField = (s: { type: string }) => !s.type.startsWith('info') || s.type === 'info_cookie';

function settingsOf(def: Definition, saved: Record<string, unknown>): SettingInfo[] {
  // Trackers that sign in by cookie describe it with a setting of another type
  const list = (def.settings ?? []).filter((s) => s.type !== 'info' && isField(s)).map((s) => (s.type === 'info_cookie' ? { ...s, name: 'cookie', type: 'password', label: 'Cookie', default: '' } : s));
  const seen = new Set<string>();
  return list.filter((s) => !seen.has(s.name) && seen.add(s.name)).map((s) => {
    const secret = isSecret(s);
    const value = saved[s.name] ?? s.default ?? (s.type === 'checkbox' ? false : '');
    return { name: s.name, type: s.type, label: s.label ?? s.name, value: secret && value ? HIDDEN : value, options: s.options, secret };
  });
}

function info(r: Row): IndexerInfo {
  const def = definition(r.definition);
  const rest = restUntil(r);
  return {
    id: r.id, definition: r.definition, name: r.name, type: def?.type ?? null, enabled: !!r.enabled,
    url: r.url ?? def?.links[0] ?? '', links: def?.links ?? [], settings: def ? settingsOf(def, JSON.parse(r.settings)) : [],
    state: !r.enabled ? 'off' : !def ? 'gone' : r.failures ? (rest > Date.now() ? 'resting' : 'failing') : r.last_ok ? 'ok' : 'untested',
    error: !def ? 'There is no definition for this tracker any more. Remove it.' : r.last_error,
    last_ok: r.last_ok, last_results: r.last_results, retry_at: rest > Date.now() ? rest : null,
  };
}

const restUntil = (r: Row): number =>
  r.failed_at && r.failures ? r.failed_at + REST_MINUTES[Math.min(r.failures - 1, REST_MINUTES.length - 1)] * 60_000 : 0;

export const listIndexers = (): IndexerInfo[] => rows().map(info);

/** Every tracker that can be added. */
export async function availableIndexers() {
  await refreshDefinitions();
  return {
    updated_at: definitionsAt(),
    available: allDefinitions().map((d) => ({
      id: d.id, name: d.name, description: d.description ?? '', type: d.type, language: d.language ?? '', links: d.links,
      settings: settingsOf(d, {}),
      note: (d.settings ?? []).some((s) => s.type === 'info_flaresolverr') ? 'This site often asks for a browser check, which SchroDrive can\'t pass.'
        : d.login?.captcha ? 'This site can ask for a captcha when signing in, which SchroDrive can\'t do.' : null,
    })),
  };
}

function tracker(r: Row): Tracker {
  let t = trackers.get(r.id);
  const def = definition(r.definition);
  if (!def) throw new IndexerError(`There is no definition for ${r.name} any more`, 'definition');
  if (!t || t.def !== def) {
    const account: Account = { url: r.url ?? undefined, settings: JSON.parse(r.settings), cookies: JSON.parse(r.cookies) };
    t = new Tracker(def, account);
    trackers.set(r.id, t);
  }
  return t;
}

export interface IndexerChange { name?: string; url?: string; enabled?: boolean; settings?: Record<string, unknown> }

function clean(def: Definition, given: Record<string, unknown> | undefined, before: Record<string, unknown>): Record<string, unknown> {
  const known = new Set(settingsOf(def, {}).map((s) => s.name));
  const out: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(given ?? {})) if (known.has(k) && v !== HIDDEN) out[k] = v;
  return out;
}

function siteUrl(def: Definition, url: string | undefined): string | null {
  if (!url || url === def.links[0]) return null;
  let u: URL;
  try { u = new URL(url); } catch { throw new IndexerError('That site address isn\'t valid'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new IndexerError('That site address isn\'t valid');
  return `${u.origin}${u.pathname.replace(/\/*$/, '/')}`;
}

/** Adds a tracker and tries it. It stays added when the try fails, with the reason. */
export async function addIndexer(definitionId: string, change: IndexerChange = {}, test = true): Promise<IndexerInfo> {
  await refreshDefinitions();
  const def = definition(definitionId);
  if (!def) throw new IndexerError(`There is no tracker called "${definitionId}"`);
  const id = crypto.randomBytes(6).toString('hex');
  getDb().prepare('INSERT INTO indexers (id, definition, name, url, settings, enabled) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, def.id, change.name?.trim() || def.name, siteUrl(def, change.url), JSON.stringify(clean(def, change.settings, {})), change.enabled === false ? 0 : 1);
  if (test) await testIndexer(id);
  return info(row(id));
}

export async function updateIndexer(id: string, change: IndexerChange): Promise<IndexerInfo> {
  const r = row(id);
  const def = definition(r.definition);
  const settings = def ? clean(def, change.settings, JSON.parse(r.settings)) : JSON.parse(r.settings);
  // A changed account or address starts clean: old cookies belong to the old one
  const fresh = change.settings !== undefined || change.url !== undefined;
  getDb().prepare('UPDATE indexers SET name = ?, url = ?, settings = ?, enabled = ?, cookies = ?, failures = ?, failed_at = ?, last_error = ? WHERE id = ?').run(
    change.name?.trim() || r.name, change.url !== undefined && def ? siteUrl(def, change.url) : r.url, JSON.stringify(settings),
    change.enabled === undefined ? r.enabled : change.enabled ? 1 : 0,
    fresh ? '{}' : r.cookies, fresh ? 0 : r.failures, fresh ? null : r.failed_at, fresh ? null : r.last_error, id);
  trackers.delete(id);
  if (fresh) await testIndexer(id);
  return info(row(id));
}

export function removeIndexer(id: string): void {
  getDb().prepare('DELETE FROM indexers WHERE id = ?').run(id);
  trackers.delete(id);
}

function worked(r: Row, t: Tracker, results: number): void {
  getDb().prepare('UPDATE indexers SET last_ok = ?, last_results = ?, last_error = NULL, failed_at = NULL, failures = 0, cookies = ? WHERE id = ?')
    .run(Date.now(), results, JSON.stringify(t.site.cookies), r.id);
}

function failed(r: Row, err: any): string {
  const message = err instanceof IndexerError ? err.message : `${r.name}: ${err?.message ?? 'something went wrong'}`;
  // Many failed sign-ins can lock an account, so those rest for an hour straight away
  const failures = err instanceof IndexerError && err.kind === 'login' ? REST_MINUTES.length : 'failures + 1';
  getDb().prepare(`UPDATE indexers SET last_error = ?, failed_at = ?, failures = ${failures} WHERE id = ?`).run(message, Date.now(), r.id);
  if (err instanceof IndexerError && err.kind === 'login') trackers.delete(r.id);
  console.warn(`${LOG} ${r.name}: ${message}`);
  return message;
}

/** Signs in and searches for the newest releases. */
export async function testIndexer(id: string): Promise<{ results: number; error: string | null }> {
  await refreshDefinitions().catch(() => undefined);
  const r = row(id);
  try {
    const t = tracker(r);
    await t.ensureLogin();
    let found = await t.search({ text: '' });
    // Some sites have no list of new releases
    if (!found.length) found = await t.search({ text: new Date().getUTCFullYear().toString() });
    if (!found.length) throw new IndexerError(`${r.name} answered, but nothing could be read from the page. The site has probably changed`);
    worked(r, t, found.length);
    return { results: found.length, error: null };
  } catch (err) {
    return { results: 0, error: failed(r, err) };
  }
}

/** Carries what the tracker wants seeded too, so it isn't lost by the time the torrent is added. */
export const linkFor = (id: string, link: string, need?: BuiltinResult['need']) =>
  `indexer:${id}:${Buffer.from(link).toString('base64url')}${need ? `:${need.ratio ?? 0}:${need.minutes ?? 0}` : ''}`;

function toResult(r: Row, def: Definition, x: Release): BuiltinResult {
  const isPrivate = def.type === 'private';
  // Without its hash or magnet, nothing can hand a private torrent to debrid by accident
  const link = x.link ?? (isPrivate ? x.magnet : undefined);
  const need = x.minRatio || x.minSeedMinutes ? { ratio: x.minRatio, minutes: x.minSeedMinutes } : undefined;
  return {
    title: x.title, size: x.size, seeders: x.seeders, leechers: x.leechers, indexer: r.name, infoUrl: x.details,
    magnetUrl: isPrivate ? undefined : x.magnet, infoHash: isPrivate ? undefined : x.infoHash,
    downloadUrl: link ? linkFor(r.id, link, need) : undefined,
    publishDate: x.published, categories: x.categories, private: isPrivate, freeleech: x.freeleech, need,
  };
}

export interface BuiltinSearch { results: BuiltinResult[]; asked: number; problems: string[] }

/** Searches every indexer that is on, at the same time. One failing never holds up the others. */
export async function searchBuiltin(query: Query, only?: string[]): Promise<BuiltinSearch> {
  await refreshDefinitions().catch((err) => console.warn(`${LOG} ${err.message}`));
  const q = { ...query, text: stripTmdbQuery(query.text) || query.text };
  const problems: string[] = [];
  const use = rows().filter((r) => {
    if (!r.enabled || (only?.length && !only.includes(r.id))) return false;
    if (restUntil(r) > Date.now()) { problems.push(r.last_error ?? `${r.name} is failing`); return false; }
    if (!definition(r.definition)) { problems.push(`${r.name} has no definition any more, so it can't be searched`); return false; }
    return true;
  });
  const queue = [...use];
  const results: BuiltinResult[] = [];
  let asked = 0;
  const work = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        const t = tracker(r);
        if (!t.covers(q.categories ?? [])) continue;
        asked++;
        if (t.def.login && !Object.keys(t.site.cookies).length && t.def.login.method !== 'cookie') await t.login();
        let found = await t.search(q);
        // A site can miss a title by its IMDb number and still know it by name
        if (!found.length && (q.imdbId || q.tmdbId)) found = await t.search({ ...q, imdbId: undefined, tmdbId: undefined });
        worked(r, t, found.length);
        results.push(...found.map((x) => toResult(r!, t.def, x)));
      } catch (err) { problems.push(failed(r, err)); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_AT_ONCE, use.length) }, work));

  const seen = new Set<string>();
  const unique = results.sort((a, b) => b.seeders - a.seeders).filter((r) => !r.infoHash || (!seen.has(r.infoHash) && seen.add(r.infoHash)));
  console.log(`${LOG} "${q.text}": ${unique.length} results from ${asked} indexers${problems.length ? `, ${problems.length} failing` : ''}`);
  return { results: unique, asked, problems };
}

/** Gets the magnet or .torrent behind a `downloadUrl`. */
export async function resolveBuiltin(link: string): Promise<({ magnet: string } | { torrent: Buffer }) & { private: boolean; need?: BuiltinResult['need'] }> {
  const [, id, encoded, ratio, minutes] = link.split(':');
  const r = row(id ?? '');
  await refreshDefinitions().catch(() => undefined);
  const t = tracker(r);
  return { ...(await t.download(Buffer.from(encoded ?? '', 'base64url').toString())), private: t.def.type === 'private', need: ratio ? { ratio: Number(ratio) || undefined, minutes: Number(minutes) || undefined } : undefined };
}

/** What is wrong with the indexers that are on, for the health pages. */
export function builtinProblems(): string[] {
  try { return listIndexers().filter((i) => i.enabled && i.error).map((i) => i.error!); } catch { return []; }
}

// ------------------------------------------------------------------ Prowlarr

/** Prowlarr saves a choice as its place in the list, sorted by key: not in the definition's own order. */
const byKey = (options: Record<string, string> = {}) => Object.keys(options).sort((a, b) => a.localeCompare(b, 'en'));

export interface ProwlarrImport { added: string[]; needs_login: string[]; already: string[]; not_available: string[] }

/** Adds what Prowlarr has. It never gives passwords out, so private trackers come over switched off until those are typed in. */
export async function importFromProwlarr(): Promise<ProwlarrImport> {
  if (!config.prowlarrUrl || !config.prowlarrApiKey) throw new IndexerError('Prowlarr isn\'t set up in SchroDrive, so there is nothing to bring over');
  await refreshDefinitions();
  const res = await axios.get(`${config.prowlarrUrl.replace(/\/+$/, '')}/api/v1/indexer`, { headers: { 'X-Api-Key': config.prowlarrApiKey }, timeout: 20_000 })
    .catch((err) => { throw new IndexerError(`Prowlarr didn't answer: ${err?.message}`); });
  const out: ProwlarrImport = { added: [], needs_login: [], already: [], not_available: [] };
  const defs = allDefinitions();
  const have = new Set(rows().map((r) => r.definition));
  for (const p of Array.isArray(res.data) ? res.data : []) {
    const fields: Record<string, unknown> = Object.fromEntries((p.fields ?? []).map((f: any) => [f.name, f.value]));
    const was = String(fields.definitionFile ?? p.definitionName ?? '').toLowerCase();
    const def = defs.find((d) => d.id === was) ?? defs.find((d) => d.replaces?.includes(was))
      ?? defs.find((d) => d.name.toLowerCase() === String(p.name ?? '').toLowerCase());
    if (p.protocol === 'usenet' || !def) { out.not_available.push(String(p.name ?? was)); continue; }
    if (have.has(def.id)) { out.already.push(def.name); continue; }
    have.add(def.id);
    const wanted = settingsOf(def, {});
    const settings = Object.fromEntries(wanted
      .filter((s) => fields[s.name] !== undefined && fields[s.name] !== null && !/^\*+$/.test(String(fields[s.name])))
      .map((s) => [s.name, s.type === 'select' && typeof fields[s.name] === 'number' ? byKey(s.options)[Number(fields[s.name])] ?? fields[s.name] : fields[s.name]]));
    const incomplete = def.type !== 'public' && wanted.some((s) => (s.secret || s.name === 'username') && !settings[s.name]);
    await addIndexer(def.id, { settings, enabled: !incomplete }, false);
    (incomplete ? out.needs_login : out.added).push(def.name);
  }
  // In the background: a slow site shouldn't hold up the answer
  void Promise.all(rows().filter((r) => r.enabled && !r.last_ok).map((r) => testIndexer(r.id)));
  return out;
}
