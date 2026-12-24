/**
 * E2E tests for the built-in indexers: definitions are downloaded, two made-up trackers (a public
 * one with web pages, a private one with a sign-in and an API) are searched, and what they give is
 * added to the right place.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { config } from '../../../src/core/config';
import { closeDb, getDb } from '../../../src/core/db';
import { addIndexer, availableIndexers, HIDDEN, importFromProwlarr, listIndexers, refreshDefinitions, removeIndexer, searchBuiltin, testIndexer, updateIndexer } from '../../../src/indexers/builtin';
import { definition } from '../../../src/indexers/builtin/definitions';
import { isIndexerLink, resolveIndexerLink, withoutKey } from '../../../src/indexers/download';
import { getMagnetOrResolve, isIndexerConfigured, searchIndexers } from '../../../src/indexers/index';
import { capsXml, feedXml } from '../../../src/indexers/torznab';
import { registry } from '../../../src/providers';
import { makeTorrent } from '../local-torrents/swarm';

const HASH = 'a'.repeat(40);
const open = makeTorrent('Open.Film.2024.1080p', { 'a.mkv': Buffer.alloc(1000, 1) }, 'http://127.0.0.1:9/announce', false);
const secret = makeTorrent('Secret.Film.2024.1080p', { 'b.mkv': Buffer.alloc(1000, 2) }, 'http://127.0.0.1:9/announce', true);

const PUBLIC = `
id: openbay
name: Open Bay
type: public
language: en-US
encoding: UTF-8
links: [https://openbay.example/]
caps:
  categorymappings:
    - {id: film, cat: Movies/HD, desc: Films}
    - {id: tv, cat: TV, desc: Shows}
  modes: {search: [q], movie-search: [q], tv-search: [q, season, ep]}
settings:
  - {name: sort, type: select, label: Sort, default: time_add, options: {time_add: created, seeders: seeders, size: size}}
download:
  selectors:
    - {selector: "a#get", attribute: href}
search:
  paths:
    - path: "find/{{ .Keywords }}/"
  inputs: {c: "{{ join .Categories \\",\\" }}"}
  rows: {selector: "table tr:has(a.t)", filters: [{name: andmatch}]}
  fields:
    category: {selector: "td.c a", attribute: href, filters: [{name: querystring, args: c}]}
    title: {selector: a.t}
    details: {selector: a.t, attribute: href}
    download: {selector: a.t, attribute: href}
    magnet: {selector: 'a[href^="magnet:"]', attribute: href, optional: true}
    size: {selector: td.s}
    date: {selector: td.d}
    seeders: {selector: td.u}
    leechers: {selector: td.l}
    downloadvolumefactor: {text: 0}
`;
const PRIVATE = `
id: hush
name: Hush
type: private
replaces: [oldhush]
language: en-US
encoding: UTF-8
links: [https://hush.example/]
caps:
  categorymappings: [{id: 1, cat: Movies, desc: Movies}]
  modes: {search: [q], movie-search: [q, imdbid]}
settings:
  - {name: username, type: text, label: Username}
  - {name: password, type: password, label: Password}
login:
  path: login
  method: form
  form: form#in
  inputs: {user: "{{ .Config.username }}", pass: "{{ .Config.password }}"}
  error: [{selector: .bad}]
  test: {path: home, selector: a.logout}
search:
  paths: [{path: api, response: {type: json}}]
  inputs: {q: "{{ .Keywords }}", imdb: "{{ .Query.IMDBID }}"}
  rows: {selector: data, attribute: attributes}
  fields:
    category: {selector: cat}
    title: {selector: name}
    _id: {selector: ..id}
    details: {text: "/t/{{ .Result._id }}"}
    download: {text: "/dl/{{ .Result._id }}"}
    infohash: {selector: hash}
    size: {selector: bytes}
    date: {selector: at, filters: [{name: append, args: " +00:00"}, {name: dateparse, args: "MM/dd/yyyy HH:mm:ss zzz"}]}
    seeders: {selector: seeds}
    leechers: {selector: leech}
    downloadvolumefactor: {selector: free, case: {True: 0, False: 1}}
    minimumratio: {text: 1.5}
    minimumseedtime: {text: 172800}
`;

/** A .tar.gz the way GitHub makes them. */
function archive(files: Record<string, string>): Uint8Array {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write(body.length.toString(8).padStart(11, '0'), 124);
    parts.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return new Uint8Array(gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)])));
}

describe('built-in indexers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schrodrive-indexers-'));
  const saved = { ...config };
  const seen: string[] = [];
  const toDebrid: string[] = [];
  let mode: 'ok' | 'down' | 'cloudflare' | 'changed' = 'ok';
  let logins = 0;
  let site: ReturnType<typeof Bun.serve>;
  let base = '';
  const row = (title: string, id: string, cat: string, extra = '') =>
    `<tr><td class="c"><a href="/b?c=${cat}">x</a></td><td><a class="t" href="/page/${id}">${title}</a>${extra}</td><td class="s">1.5 GB</td><td class="d">2 hours ago</td><td class="u">1,204</td><td class="l">3</td></tr>`;

  beforeAll(async () => {
    closeDb();
    site = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname}${url.search}`);
        const html = (body: string, init: ResponseInit = {}) => new Response(body, { ...init, headers: { 'Content-Type': 'text/html; charset=utf-8', ...(init.headers as object) } });
        const signedIn = req.headers.get('cookie')?.includes('sid=good');
        if (url.pathname === '/defs') return new Response(archive({ 'r-1/definitions/v10/openbay.yml': 'id: old', 'r-1/definitions/v11/openbay.yml': PUBLIC, 'r-1/definitions/v11/hush.yml': PRIVATE, 'r-1/definitions/v12/new.yml': 'id: new' }), { headers: { ETag: '"1"' } });
        if (url.pathname.startsWith('/find/')) {
          if (mode === 'down') return html('oops', { status: 502 });
          if (mode === 'cloudflare') return html('<title>Just a moment...</title>', { status: 403 });
          if (mode === 'changed') return html('<p>new design</p>');
          return html(`<table>${row('Open Film 2024 1080p', '1', 'film')}${row('Open Film 2024 720p', '2', 'film', `<a href="magnet:?xt=urn:btih:${HASH}&dn=x">m</a>`)}${row('Open Show S01', '3', 'tv')}${row('Something else', '4', 'film')}</table>`);
        }
        if (url.pathname === '/page/1') return html('<a id="get" href="/file/1">Get</a>');
        if (url.pathname === '/file/1') return new Response(new Uint8Array(open.file));
        if (url.pathname === '/login') {
          if (req.method === 'GET') return html('<form id="in" action="/enter"><input name="token" value="t0"><input name="user"><input name="pass"></form>');
        }
        if (url.pathname === '/enter') {
          logins++;
          const f = new URLSearchParams(await req.text());
          if (f.get('token') !== 't0' || f.get('pass') !== 'p&ss w') return html('<p class="bad">Wrong password</p>');
          return new Response(null, { status: 302, headers: { Location: '/home', 'Set-Cookie': 'sid=good; Path=/; HttpOnly' } });
        }
        if (url.pathname === '/home') return signedIn ? html('<a class="logout">out</a>') : new Response(null, { status: 302, headers: { Location: '/login' } });
        if (url.pathname === '/api') {
          if (!signedIn) return new Response(null, { status: 302, headers: { Location: '/login' } });
          if (url.searchParams.get('imdb') === 'tt0000009') return Response.json({ data: [] });
          return Response.json({ data: [{ id: 7, attributes: { cat: 1, name: 'Secret Film 2024 1080p', hash: secret.hash, bytes: 5000, at: '2026-12-20T10:00:00.000000Z', seeds: 4, leech: 0, free: true } }] });
        }
        if (url.pathname === '/dl/7') return signedIn ? new Response(new Uint8Array(secret.file)) : new Response('no', { status: 403 });
        if (url.pathname === '/api/v1/indexer') {
          return Response.json([
            { name: 'Open Bay', protocol: 'torrent', definitionName: 'openbay', fields: [{ name: 'definitionFile', value: 'openbay' }, { name: 'baseUrl', value: 'https://x' }, { name: 'sort', value: 0 }] },
            { name: 'Old Hush', protocol: 'torrent', fields: [{ name: 'definitionFile', value: 'oldhush' }, { name: 'username', value: 'joe' }, { name: 'password', value: '********' }] },
            { name: 'TorrentGalaxyClone', protocol: 'torrent', fields: [{ name: 'definitionFile', value: 'torrentgalaxyclone' }] },
          ]);
        }
        if (url.pathname === '/1/download') return url.searchParams.get('apikey') === 'pk' ? new Response(new Uint8Array(open.file)) : new Response('', { status: 401 });
        return new Response('not found', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${site.port}`;
    Object.assign(config, {
      dataDir: root, dbPath: path.join(root, 'db', 'test.db'), indexerDefinitionsUrl: `${base}/defs`, indexerTimeoutMs: 3000, indexerDelayMs: 0,
      prowlarrUrl: '', prowlarrApiKey: '', jackettUrl: '', jackettApiKey: '', providers: ['ixdebrid'], localTorrentsEnabled: false,
    });
    registry.register({
      id: 'ixdebrid', displayName: 'Fake', isConfigured: () => true, isRateLimited: () => false, getWaitTime: () => 0,
      addMagnet: async (m: string) => { toDebrid.push(m); return { id: '1' }; }, addTorrentFile: async (b: Buffer) => { toDebrid.push(`file:${b.length}`); return { id: '1' }; },
      listTorrents: async () => [], deleteTorrent: async () => {},
    } as any);
    await refreshDefinitions(true);
  });
  beforeEach(() => {
    mode = 'ok';
    logins = 0;
    seen.length = 0;
    toDebrid.length = 0;
    getDb().exec('DELETE FROM indexers');
  });
  afterAll(() => {
    site.stop(true);
    (registry as any).providers.delete('ixdebrid');
    Object.assign(config, saved);
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const addOpen = () => addIndexer('openbay', { url: `${base}/` });
  const addHush = (password = 'p&ss w') => addIndexer('hush', { url: `${base}/`, settings: { username: 'joe', password } });

  test('uses the newest definitions it understands, and your own over those', async () => {
    expect((await availableIndexers()).available.map((a) => a.id)).toEqual(['hush', 'openbay']);
    expect(definition('new')).toBeNull();
    const dir = path.join(root, 'indexers', 'custom');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'openbay.yml'), PUBLIC.replace('name: Open Bay', 'name: My Bay'));
    expect(definition('openbay')?.name).toBe('My Bay');
    fs.rmSync(dir, { recursive: true });
  });

  test('nothing changes until one is added', () => {
    expect(isIndexerConfigured()).toBe(false);
  });

  test('searches a public site', async () => {
    expect(await addOpen()).toMatchObject({ state: 'ok', error: null });
    expect(isIndexerConfigured()).toBe(true);
    const { results, problems } = await searchBuiltin({ text: 'open film 2024', categories: [2000] });
    expect(problems).toEqual([]);
    expect(seen.at(-1)).toBe('GET /find/open+film+2024/?c=film');
    expect(results.map((r) => r.title)).toEqual(['Open Film 2024 1080p', 'Open Film 2024 720p']);
    expect(results[1]).toMatchObject({ infoHash: HASH, seeders: 1204, leechers: 3, size: 1610612736, categories: [2040], indexer: 'Open Bay', freeleech: true, private: false });
    expect(results[0].magnetUrl).toBeUndefined();
    expect(Date.now() - Date.parse(results[0].publishDate!)).toBeGreaterThan(7_100_000);
  });

  test('a result with only a page to download from is fetched and added', async () => {
    await addOpen();
    const [first] = (await searchIndexers('open film 2024')).results;
    const link = (await getMagnetOrResolve(first))!;
    expect(link).toStartWith('indexer:');
    const { results } = await registry.addMagnetWithStrategy(link, 'Open Film', 'all');
    expect(results).toMatchObject([{ provider: 'ixdebrid', success: true }]);
    expect(toDebrid).toEqual([`file:${open.file.length}`]);
  });

  test('signs in to a private site, stays signed in, and never sends it to debrid', async () => {
    const added = await addHush();
    expect(added).toMatchObject({ state: 'ok', error: null });
    expect(added.settings.find((s) => s.name === 'password')!.value).toBe(HIDDEN);
    const { results } = await searchBuiltin({ text: 'secret film', categories: [2000], imdbId: 'tt0000009' });
    expect(logins).toBe(1);
    // By IMDb number there was nothing, so it asked by name
    expect(seen.filter((s) => s.includes('/api?')).slice(-2)).toEqual(['GET /api?q=secret+film&imdb=tt0000009', 'GET /api?q=secret+film']);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ private: true, freeleech: true, publishDate: '2026-12-20T10:00:00.000Z', need: { ratio: 1.5, minutes: 2880 } });
    expect(results[0].infoHash).toBeUndefined();
    expect(results[0].magnetUrl).toBeUndefined();
    expect(JSON.stringify(results)).not.toContain(secret.hash);

    expect(await resolveIndexerLink(results[0].downloadUrl!)).toMatchObject({ torrent: secret.file, private: true, need: { ratio: 1.5, minutes: 2880 } });
    const add = await registry.addMagnetWithStrategy(results[0].downloadUrl!, 'Secret Film', 'all');
    expect(add.results[0]).toMatchObject({ success: false });
    expect(add.results[0].error).toContain('private tracker');
    expect(toDebrid).toEqual([]);
  });

  test('signs in again when the site forgets us', async () => {
    const { id } = await addHush();
    getDb().prepare('UPDATE indexers SET cookies = ? WHERE id = ?').run('{"sid":"old"}', id);
    await updateIndexer(id, { name: 'Hush 2' }); // drops the one in memory
    expect((await searchBuiltin({ text: 'secret' })).results).toHaveLength(1);
    expect(logins).toBe(2);
  });

  test('a wrong password is said plainly and not tried over and over', async () => {
    const added = await addHush('nope');
    expect(added.state).toBe('resting');
    expect(added.error).toBe('Hush said: Wrong password');
    const { problems, asked } = await searchBuiltin({ text: 'secret' });
    expect(asked).toBe(0);
    expect(problems).toEqual(['Hush said: Wrong password']);
    expect(logins).toBe(1);
    // Saving again with the placeholder keeps the password; a new one is tried at once
    expect((await updateIndexer(added.id, { settings: { username: 'joe', password: HIDDEN } })).error).toContain('Wrong password');
    expect((await updateIndexer(added.id, { settings: { password: 'p&ss w' } })).state).toBe('ok');
  });

  test('one failing site never hides the others, and says why', async () => {
    const { id } = await addOpen();
    await addHush();
    for (const [m, why] of [['down', 'having trouble'], ['cloudflare', 'browser check'], ['changed', 'could be read']] as const) {
      mode = m;
      await testIndexer(id);
      expect(listIndexers().find((i) => i.id === id)!.error).toContain(why);
    }
    const { results, problems } = await searchBuiltin({ text: 'film' });
    expect(results.map((r) => r.indexer)).toEqual(['Hush']);
    expect(problems).toHaveLength(1);
  });

  test('a torrent added before is sent again when someone asks for it', async () => {
    const magnet = `magnet:?xt=urn:btih:${'b'.repeat(40)}`;
    await registry.addMagnetWithStrategy(magnet, 'Film', 'all');
    expect((await registry.addMagnetWithStrategy(magnet, 'Film', 'all')).results).toEqual([]);
    expect((await registry.addMagnetWithStrategy(magnet, 'Film', 'all', true)).results).toMatchObject([{ provider: 'ixdebrid', success: true }]);
    expect(toDebrid).toHaveLength(2);
  });

  test('an address that does not exist', async () => {
    const added = await addIndexer('openbay', { url: 'http://nothing-here.invalid/' });
    expect(added.error).toContain('nothing-here.invalid');
    removeIndexer(added.id);
    expect(listIndexers()).toEqual([]);
  });

  test('brings over what Prowlarr has, except passwords', async () => {
    Object.assign(config, { prowlarrUrl: base, prowlarrApiKey: 'pk' });
    try {
      expect(await importFromProwlarr()).toEqual({ added: ['Open Bay'], needs_login: ['Hush'], already: [], not_available: ['TorrentGalaxyClone'] });
      // Prowlarr counts choices in the order of their keys: seeders, size, time_add
      expect(listIndexers().find((i) => i.name === 'Open Bay')!.settings.map((s) => s.value)).toEqual(['seeders']);
      const hush = listIndexers().find((i) => i.name === 'Hush')!;
      expect(hush.enabled).toBe(false);
      expect(hush.settings.map((s) => s.value)).toEqual(['joe', '']);
      expect((await importFromProwlarr()).already).toEqual(['Open Bay', 'Hush']);
      // Links on that Prowlarr work without giving its key away; other addresses are refused
      const link = `${base}/1/download?apikey=pk&link=abc`;
      expect(withoutKey(link)).toBe(`${base}/1/download?link=abc`);
      expect(await resolveIndexerLink(withoutKey(link)!)).toMatchObject({ torrent: open.file });
      expect(isIndexerLink('http://127.0.0.1:1/1/download')).toBe(false);
      expect(isIndexerLink(`${base}/api/v1/indexer`)).toBe(false);
    } finally { Object.assign(config, { prowlarrUrl: '', prowlarrApiKey: '' }); }
  });

  test('the feed for other apps', async () => {
    await addOpen();
    expect(capsXml()).toContain('<category id="2000" name="Movies"><subcat id="2010"');
    const xml = feedXml((await searchBuiltin({ text: 'open film 2024' })).results, (t) => `http://s/d?a=1&link=${t}`);
    expect(xml).toContain('<title>Open Film 2024 1080p</title>');
    expect(xml).toContain('http://s/d?a=1&#38;link=indexer:');
    expect(xml).toContain('<torznab:attr name="seeders" value="1204"/>');
  });
});
