/**
 * Runs one tracker definition: signs in, searches, and gets the torrent of a result.
 *
 * Definitions are the community's (the ones Prowlarr and Jackett use), so a site that changes is
 * fixed by a new definition and not a new SchroDrive.
 *
 * @module indexers/builtin/tracker
 */

import { config } from '../../core/config';
import { categoryId, covers } from './categories';
import { fuzzyDate } from './dates';
import { applyFilters, parseCount, parseSize } from './filters';
import { Site, type Reply } from './http';
import { jsonRows, jsonSource, loadHtml, loadXml, pageSource, pick, type Doc, type Source } from './select';
import { render, type Vars } from './template';
import { IndexerError, type Definition, type ErrorRule, type Inputs, type Query, type Release, type SearchPath, type Selector } from './types';

export interface Account {
  /** The site address to use; the definition's first when left out. */
  url?: string;
  settings: Record<string, unknown>;
  cookies?: Record<string, string>;
}

/** At least this long between requests to a site, or some answer "too many searches". */
const politeMs = () => config.indexerDelayMs;
const REQUIRED = new Set(['title', 'details', 'download', 'size', 'seeders', 'leechers']);

/** The mapped categories of a tracker: its own id, and the standard one. */
function mappings(def: Definition): Array<{ id: string; cat?: number; desc?: string; isDefault: boolean }> {
  return [
    ...(def.caps.categorymappings ?? []).map((m) => ({ id: String(m.id), cat: categoryId(m.cat), desc: m.desc, isDefault: !!m.default })),
    ...Object.entries(def.caps.categories ?? {}).map(([id, cat]) => ({ id, cat: categoryId(cat), desc: undefined, isDefault: false })),
  ];
}

export class Tracker {
  readonly site: Site;
  private readonly settings: Vars = {};
  private readonly map;

  constructor(readonly def: Definition, account: Account) {
    const base = (account.url || def.links[0]).replace(/\/*$/, '/');
    for (const s of def.settings ?? []) {
      const v = account.settings[s.name] ?? s.default;
      this.settings[`.Config.${s.name}`] = s.type === 'checkbox'
        ? v === true || v === 'true' || v === 'True' ? 'True' : null
        : v === undefined || v === null ? '' : String(v);
    }
    this.settings['.Config.sitelink'] = base;
    this.map = mappings(def);
    this.site = new Site(base, def.encoding || 'UTF-8', Math.max((def.requestDelay ?? 0) * 1000, politeMs()), this.settings['.Config.useragent'] as string, account.cookies);
    if (def.login?.method === 'cookie') this.site.setCookies(String(this.settings['.Config.cookie'] ?? ''));
    for (const c of def.login?.cookies ?? []) this.site.setCookies(c);
  }

  private get base(): Vars {
    return { ...this.settings, '.True': 'True', '.False': null, '.Today.Year': String(new Date().getUTCFullYear()) };
  }

  private abs(link: string, from = this.site.base): string {
    return /^magnet:/i.test(link) ? link : new URL(link, from).toString();
  }

  private headers(h: Record<string, string[] | string> | undefined, vars: Vars): Record<string, string> {
    return Object.fromEntries(Object.entries(h ?? {})
      .map(([k, v]) => [k, render(Array.isArray(v) ? v[0] : v, vars)] as const)
      .filter(([, v]) => v !== ''));
  }

  /** Stops on the errors a definition knows how to spot. */
  private check(rules: ErrorRule[] | undefined, $: Doc, vars: Vars, kind: 'login' | 'site'): void {
    for (const rule of rules ?? []) {
      const hit = pick($, $.root(), rule.selector);
      if (!hit.length) continue;
      const said = (rule.message ? pageSource($).read(rule.message, vars) : hit.first().text()) ?? '';
      throw new IndexerError(`${this.def.name} said: ${said.replace(/\s+/g, ' ').trim().slice(0, 200) || 'something went wrong'}`, kind);
    }
  }

  // ---------------------------------------------------------------- signing in

  async login(): Promise<void> {
    const login = this.def.login;
    if (!login) return;
    const vars = this.base;
    const method = login.method ?? 'form';
    const headers = this.headers(login.headers ?? this.def.search.headers, vars);
    const inputs = (more: Record<string, string> = {}) => {
      const all: Record<string, string> = { ...more };
      for (const [k, v] of Object.entries(login.inputs ?? {})) all[k] = render(v, vars);
      return all;
    };
    const missing = (this.def.settings ?? []).filter((s) => /^(username|password|cookie|apikey|passkey|rsskey|pid)$/i.test(s.name) && !this.settings[`.Config.${s.name}`]);
    if (missing.length) throw new IndexerError(`${this.def.name} needs ${missing.map((s) => (s.label ?? s.name).toLowerCase()).join(' and ')}`, 'login');

    if (method === 'cookie') return;
    const body = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${this.site.encode(k)}=${this.site.encode(v)}`).join('&');
    let reply: Reply;
    if (method === 'post') {
      reply = await this.site.request(this.abs(login.path ?? ''), { method: 'POST', body: body(inputs()), headers });
    } else if (method === 'get' || method === 'oneurl') {
      const q = body(inputs());
      const url = this.abs(render(login.path, vars) + (method === 'oneurl' ? Object.values(inputs())[0] ?? '' : ''));
      reply = await this.site.request(q && method === 'get' ? `${url}${url.includes('?') ? '&' : '?'}${q}` : url, { headers });
    } else if (method === 'form') {
      const page = await this.site.request(this.abs(render(login.path, vars)), { headers });
      const $ = loadHtml(this.site.text(page));
      if (login.captcha && pick($, $.root(), login.captcha.selector).length) {
        throw new IndexerError(`${this.def.name} shows a picture to type out when signing in, which SchroDrive can't do`, 'login');
      }
      const form = pick($, $.root(), login.form || 'form').first();
      if (!form.length) throw new IndexerError(`Couldn't find the sign-in form of ${this.def.name}`, 'login');
      const filled: Record<string, string> = {};
      form.find('input[name]').each((_, el) => {
        const type = ($(el).attr('type') ?? '').toLowerCase();
        if ((type === 'checkbox' || type === 'radio') && $(el).attr('checked') === undefined) return;
        filled[$(el).attr('name')!] = $(el).attr('value') ?? '';
      });
      const wanted = inputs();
      for (const [k, v] of Object.entries(wanted)) {
        if (!login.selectors) { filled[k] = v; continue; }
        const name = pick($, $.root(), k).attr('name');
        if (name) filled[name] = v;
      }
      const read = pageSource($);
      for (const [k, s] of Object.entries(login.selectorinputs ?? {})) {
        const v = read.read(s, vars);
        if (v !== null) filled[k] = v;
        else if (!s.optional) throw new IndexerError(`The sign-in page of ${this.def.name} has changed`, 'login');
      }
      const target = new URL(login.submitpath ?? form.attr('action') ?? page.url, page.url);
      for (const [k, s] of Object.entries(login.getselectorinputs ?? {})) target.searchParams.set(k, read.read(s, vars) ?? '');
      reply = await this.site.request(target.toString(), { method: 'POST', body: body(filled), headers: { ...headers, Referer: page.url } });
    } else throw new IndexerError(`${this.def.name} signs in a way SchroDrive doesn't know ("${method}")`, 'definition');

    this.check(login.error, loadHtml(this.site.text(reply)), vars, 'login');
    if (reply.status === 401 || reply.status === 403) throw new IndexerError(`${this.def.name} refused the sign-in`, 'login');
  }

  /** Whether the site sees us as signed in. */
  private async signedIn(): Promise<boolean> {
    const test = this.def.login?.test;
    if (!test?.path) return true;
    const vars = this.base;
    const r = await this.site.request(this.abs(render(test.path, vars)), { headers: this.headers(this.def.search.headers, vars), follow: false });
    if (r.status >= 300) return false;
    if (!test.selector) return true;
    const $ = loadHtml(this.site.text(r));
    return pick($, $.root(), test.selector).length > 0;
  }

  /** Signs in, unless the cookies from last time still work. */
  async ensureLogin(): Promise<void> {
    if (!this.def.login) return;
    const byCookie = this.def.login.method === 'cookie';
    if (!byCookie && this.def.login.test?.path && Object.keys(this.site.cookies).length && await this.signedIn()) return;
    await this.login();
    if (!(await this.signedIn())) {
      throw new IndexerError(byCookie ? `${this.def.name} doesn't accept the cookie. Copy a new one from your browser` : `${this.def.name} didn't sign in. Check the username and password`, 'login');
    }
  }

  // ---------------------------------------------------------------- searching

  /** The tracker's own ids for the standard categories asked for. */
  private trackerCategories(wanted: number[]): string[] {
    const hit = this.map.filter((m) => m.cat !== undefined && wanted.some((w) => w === m.cat || (w % 1000 === 0 && covers(w, m.cat!))));
    const use = hit.length ? hit : wanted.length ? this.map.filter((m) => m.cat !== undefined && wanted.some((w) => covers(w, m.cat!))) : [];
    return [...new Set((use.length ? use : this.map.filter((m) => m.isDefault)).map((m) => m.id))];
  }

  /** Whether it has anything in these categories at all: an anime site is no use for books. */
  covers(wanted: number[]): boolean {
    return !wanted.length || !this.map.some((m) => m.cat !== undefined) || this.map.some((m) => m.cat !== undefined && wanted.some((w) => covers(w, m.cat!)));
  }

  private queryVars(q: Query, categories: string[]): Vars {
    const vars = this.base;
    const movie = q.categories?.some((c) => c >= 2000 && c < 3000);
    const tv = q.categories?.some((c) => c >= 5000 && c < 6000);
    const mode = this.def.caps.modes?.[movie ? 'movie-search' : 'tv-search'] ?? [];
    const imdb = q.imdbId && (movie || tv) && mode.includes('imdbid') ? q.imdbId : null;
    const tmdb = q.tmdbId && (movie || tv) && mode.includes('tmdbid') ? q.tmdbId : null;
    Object.assign(vars, {
      '.Query.Type': movie ? 'movie' : tv ? 'tvsearch' : 'search',
      '.Query.Q': q.text, '.Query.Keywords': q.text,
      '.Query.IMDBID': imdb, '.Query.IMDBIDShort': imdb?.replace(/^tt0*/, '') ?? null, '.Query.TMDBID': tmdb,
      '.Query.Season': q.season?.toString() ?? null, '.Query.Ep': q.episode?.toString() ?? null,
      '.Categories': categories,
    });
    vars['.Keywords'] = applyFilters(q.text, this.def.search.keywordsfilters, vars);
    return vars;
  }

  async search(q: Query): Promise<Release[]> {
    const categories = this.trackerCategories(q.categories ?? []);
    const vars = this.queryVars(q, categories);
    const found = new Map<string, Release>();
    const paths: SearchPath[] = this.def.search.paths ?? [{ path: this.def.search.path ?? '' }];
    const seen = new Set<string>();
    let failure: unknown;
    for (const path of paths) {
      if (path.categories?.length && categories.length) {
        const list = path.categories.map(String);
        const inverse = list[0] === '!';
        if (list.some((c) => categories.includes(c)) === inverse) continue;
      }
      const { url, req } = this.searchRequest(path, vars);
      const key = `${url} ${req.body ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        for (const r of this.read(await this.fetchPage(url, req, path), path, vars, q)) {
          const id = r.infoHash ?? r.magnet ?? r.link ?? r.title;
          if (!found.has(id)) found.set(id, r);
        }
      } catch (err) {
        // One page of several failing still leaves the rest
        failure = err;
        if (err instanceof IndexerError && err.kind !== 'site') break;
      }
    }
    if (!found.size && failure) throw failure;
    const wanted = q.categories ?? [];
    return [...found.values()].filter((r) => !wanted.length || !r.categories.length || r.categories.some((c) => wanted.some((w) => covers(w, c))));
  }

  private searchRequest(path: SearchPath, vars: Vars) {
    const encode = this.site.encode;
    const url = this.abs(render(path.path, vars, encode));
    const parts: string[] = [];
    const add = (inputs: Inputs | undefined) => {
      for (const [k, v] of Object.entries(inputs ?? {})) {
        if (k === '$raw') {
          const raw = render(v, vars, encode).replace(/^&|&$/g, '');
          if (raw) parts.push(raw);
          continue;
        }
        const value = render(v, vars);
        if (value || this.def.search.allowEmptyInputs) parts.push(`${encode(k).replace(/%5B/g, '[').replace(/%5D/g, ']')}=${encode(value)}`);
      }
    };
    if (path.inheritinputs !== false) add(this.def.search.inputs);
    add(path.inputs);
    const q = parts.join('&');
    const headers = this.headers(this.def.search.headers, vars);
    const follow = path.followredirect ?? this.def.followredirect;
    if ((path.method ?? 'get').toLowerCase() === 'post') return { url, req: { method: 'POST', body: q, headers, follow } };
    return { url: q ? `${url}${url.includes('?') ? '&' : '?'}${q}` : url, req: { headers, follow } };
  }

  private async fetchPage(url: string, req: { method?: string; body?: string; headers: Record<string, string>; follow?: boolean }, path: SearchPath): Promise<string> {
    const get = () => this.site.request(url, { ...req, follow: req.follow ?? !this.def.login });
    let r = await get();
    if (this.def.login && this.lostLogin(r, path)) {
      await this.login();
      r = await get();
      if (this.lostLogin(r, path)) throw new IndexerError(`${this.def.name} signed SchroDrive out`, 'login');
    }
    if (r.status === 401 || r.status === 403) {
      throw new IndexerError(this.def.login || this.def.type !== 'public' ? `${this.def.name} refused the key or sign-in` : `${this.site.host} refused the search`, this.def.type === 'public' ? 'blocked' : 'login');
    }
    if (r.status >= 300 && r.status !== 404) throw new IndexerError(`${this.site.host} answered ${r.status}`);
    return this.site.text(r);
  }

  private lostLogin(r: Reply, path: SearchPath): boolean {
    if (r.status >= 300 && r.status < 400) return true;
    const test = this.def.login?.test?.selector;
    if (!test || (path.response?.type ?? 'html') !== 'html' || !/html/i.test(String(r.headers['content-type'] ?? 'html'))) return false;
    const $ = loadHtml(this.site.text(r));
    return !pick($, $.root(), test).length;
  }

  private read(text: string, path: SearchPath, vars: Vars, q: Query): Release[] {
    const { rows, error } = this.def.search;
    const type = path.response?.type ?? 'html';
    const none = path.response?.noResultsMessage;
    if (none !== undefined && (none === '' ? !text.trim() : text.includes(none))) return [];
    const now = new Date();
    const sources: Array<{ source: Source; date?: string | null }> = [];
    if (type === 'json') {
      if (!text.trim()) return [];
      let data: any;
      try { data = JSON.parse(text); } catch { throw new IndexerError(`${this.def.name} sent a web page instead of results, so the site is probably blocked or has changed`, 'blocked'); }
      if (rows.count) {
        const count = jsonSource(data).read(rows.count, vars);
        if (count === null || Number(count) === 0) return [];
      }
      for (const { row, outer } of jsonRows(data, render(rows.selector, vars), rows.attribute, rows.multiple, rows.missingAttributeEqualsNoResults)) {
        sources.push({ source: jsonSource(row, outer) });
      }
    } else {
      const $ = type === 'xml' ? loadXml(text) : loadHtml(text);
      this.check(error, $, vars, 'site');
      const found = pick($, $.root(), render(rows.selector, vars));
      const list = found.toArray();
      for (let i = 0; i < list.length; i++) {
        const row = $(list[i]);
        for (let n = 0; n < (rows.after ?? 0) && i + 1 < list.length; n++) row.append($(list[++i]).contents());
        let date: string | null | undefined;
        if (rows.dateheaders) {
          const header = row.prevAll().filter((_, el) => $(el).is(rows.dateheaders!.selector!) || $(el).find(rows.dateheaders!.selector!).length > 0).first();
          if (header.length) date = pageSource($, header).read(rows.dateheaders, vars);
        }
        sources.push({ source: pageSource($, row), date });
      }
    }

    const out: Release[] = [];
    let broken: unknown;
    for (const { source, date } of sources) {
      try {
        const r = this.release(source, vars, date, now);
        if (r && this.wanted(r, q)) out.push(r);
      } catch (err) { broken = err; }
    }
    if (!out.length && broken && sources.length) throw broken;
    return out;
  }

  /** The row filters: `andmatch` drops what a loose site search adds. */
  private wanted(r: Release, q: Query): boolean {
    if (!this.def.search.rows.filters?.some((f) => f.name === 'andmatch') || q.imdbId) return true;
    const title = r.title.toLowerCase();
    return (q.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => title.includes(w));
  }

  private release(source: Source, base: Vars, headerDate: string | null | undefined, now: Date): Release | null {
    const vars: Vars = { ...base };
    const get: Record<string, string> = {};
    for (const [key, s] of Object.entries(this.def.search.fields)) {
      const [name, ...mods] = key.split('|');
      let v = source.read(s, vars);
      if (!v && s.default !== undefined) v = applyFilters(render(s.default, vars), undefined, vars);
      if (v === null) {
        if (REQUIRED.has(name) && !s.optional && !mods.includes('optional') && !(name in get) && name === 'title') return null;
        v = '';
      }
      get[name] = mods.includes('append') ? (get[name] ?? '') + v : v;
      vars[`.Result.${name}`] = get[name];
    }
    const title = get.title?.replace(/\s+/g, ' ').trim();
    if (!title) return null;
    const cat = this.map.filter((m) => m.id === get.category || (get.category && m.desc?.toLowerCase() === get.category.toLowerCase()) || (get.categorydesc && m.desc === get.categorydesc));
    const download = get.download?.trim();
    const magnet = get.magnet?.startsWith('magnet:') ? get.magnet : download?.startsWith('magnet:') ? download : undefined;
    const when = headerDate || get.date;
    const seed = Number(get.minimumseedtime);
    return {
      title,
      magnet,
      link: download && !download.startsWith('magnet:') ? this.abs(download) : undefined,
      infoHash: /^([a-f0-9]{40}|[a-z2-7]{32})$/i.test(get.infohash?.trim() ?? '') ? get.infohash.trim().toLowerCase() : /btih:([a-z0-9]{32,40})/i.exec(magnet ?? '')?.[1].toLowerCase(),
      details: get.details ? this.abs(get.details) : undefined,
      size: parseSize(get.size ?? ''),
      seeders: parseCount(get.seeders ?? ''),
      leechers: parseCount(get.leechers ?? ''),
      published: when ? (/^\d{4}-\d\d-\d\dT.*Z$/.test(when) ? when : fuzzyDate(when, now)?.toISOString()) : undefined,
      categories: [...new Set(cat.map((m) => m.cat).filter((c): c is number => c !== undefined))],
      imdbId: get.imdbid ? `tt${get.imdbid.replace(/\D/g, '').padStart(7, '0')}` : undefined,
      freeleech: get.downloadvolumefactor !== undefined && get.downloadvolumefactor !== '' && Number(get.downloadvolumefactor) === 0,
      minRatio: Number(get.minimumratio) || undefined,
      minSeedMinutes: seed ? Math.round(seed / 60) : undefined,
    };
  }

  // ---------------------------------------------------------------- downloading

  /** The magnet or .torrent file behind a result's link. */
  async download(link: string): Promise<{ magnet: string } | { torrent: Buffer }> {
    if (link.startsWith('magnet:')) return { magnet: link };
    const d = this.def.download;
    const vars = this.base;
    const at = new URL(link);
    Object.assign(vars, {
      '.DownloadUri.AbsoluteUri': link, '.DownloadUri.AbsolutePath': at.pathname,
      '.DownloadUri.PathAndQuery': at.pathname + at.search, '.DownloadUri.Query': at.search,
    });
    for (const [k, v] of at.searchParams) vars[`.DownloadUri.Query.${k}`] = v;
    const headers = this.headers(d?.headers ?? this.def.search.headers, vars);
    if (this.def.login && !Object.keys(this.site.cookies).length) await this.login();

    let target = link;
    let page: Reply | undefined;
    if (d?.before) {
      let path = render(d.before.path, vars);
      if (d.before.pathselector) {
        page = await this.site.request(link, { headers });
        path = pageSource(loadHtml(this.site.text(page))).read(d.before.pathselector, vars) ?? path;
      }
      const inputs = Object.entries(d.before.inputs ?? {}).map(([k, v]) => `${this.site.encode(k)}=${this.site.encode(render(v, vars))}`).join('&');
      const post = d.before.method?.toLowerCase() === 'post';
      const url = this.abs(path);
      page = await this.site.request(post || !inputs ? url : `${url}${url.includes('?') ? '&' : '?'}${inputs}`, post ? { method: 'POST', body: inputs, headers } : { headers });
    }
    if (d?.infohash) {
      const from = d.infohash.usebeforeresponse && page ? page : await this.site.request(link, { headers });
      const source = pageSource(loadHtml(this.site.text(from)));
      const hash = source.read(d.infohash.hash, vars)?.trim();
      const title = d.infohash.title ? source.read(d.infohash.title, vars) : '';
      if (hash) return { magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title ?? '')}` };
    }
    const tries: string[] = [];
    if (d?.selectors?.length) {
      const from = await this.site.request(link, { headers });
      if (from.magnet) return { magnet: from.magnet };
      if (from.body[0] === 0x64) return { torrent: from.body };
      const source = pageSource(loadHtml(this.site.text(from)));
      for (const s of d.selectors) {
        const v = source.read(s as Selector, vars);
        if (v) tries.push(this.abs(v, from.url));
      }
      if (!tries.length) throw new IndexerError(`Couldn't find the download on the page at ${this.def.name}`);
    } else tries.push(target);

    // A magnet needs nothing more from the site, so it beats a file that might fail
    let failure: unknown;
    for (const url of tries) {
      if (url.startsWith('magnet:')) return { magnet: url };
      try {
        const r = await this.site.request(url, { headers: { ...headers, Referer: link }, method: d?.method?.toUpperCase() === 'POST' ? 'POST' : 'GET' });
        if (r.magnet) return { magnet: r.magnet };
        // Every .torrent file is a bencoded dictionary, which starts with a d
        if (r.status < 300 && r.body[0] === 0x64 && r.body.includes('4:info')) return { torrent: r.body };
        failure = new IndexerError(`${this.def.name} sent something that isn't a torrent`, this.def.login ? 'login' : 'site');
      } catch (err) { failure = err; }
    }
    throw failure;
  }
}
