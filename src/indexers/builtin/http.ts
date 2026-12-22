/**
 * Requests to tracker sites: cookies, text encodings, DNS, and errors people can act on.
 *
 * @module indexers/builtin/http
 */

import http from 'http';
import https from 'https';
import axios, { type AxiosResponse } from 'axios';
import iconv from 'iconv-lite';
import { config } from '../../core/config';
import { createPublicOnlyLookup, assertPublicResolvableHttpUrl } from '../../providers/registry';
import { IndexerError } from './types';

const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_HOPS = 6;

export interface Reply {
  status: number;
  url: string;
  headers: Record<string, any>;
  body: Buffer;
  redirected: boolean;
  /** Set when a redirect led to a magnet link instead of a page. */
  magnet?: string;
}

export interface Request {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  /** False returns a redirect as it is. */
  follow?: boolean;
}

/** Anything but the site itself must be a public address, checked again when connecting. */
function agents(own: boolean) {
  const opts = { family: 4 as const, ...(own ? {} : { lookup: createPublicOnlyLookup() as any }) };
  return { httpAgent: new http.Agent(opts), httpsAgent: new https.Agent(opts) };
}

export class Site {
  cookies: Record<string, string>;
  readonly host: string;
  private last = 0;

  constructor(readonly base: string, readonly encoding: string, private delayMs: number, private userAgent?: string, cookies: Record<string, string> = {}) {
    this.cookies = { ...cookies };
    this.host = new URL(base).hostname;
  }

  /** `dl.example.org` belongs to `www.example.org`; the site's cookies go to no one else. */
  owns(host: string): boolean {
    const root = this.host.replace(/^www\./, '');
    return host === this.host || host === root || host.endsWith(`.${root}`);
  }

  setCookies(header: string): void {
    for (const part of header.split(';')) {
      const at = part.indexOf('=');
      if (at > 0) this.cookies[part.slice(0, at).trim()] = part.slice(at + 1).trim();
    }
  }

  encode = (s: string): string => {
    const bytes = iconv.encode(s, this.encoding);
    let out = '';
    for (const b of bytes) {
      const c = String.fromCharCode(b);
      out += c === ' ' ? '+' : /[A-Za-z0-9\-_.!*()]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    return out;
  };

  text(r: Reply): string {
    const named = /charset=["']?([\w-]+)/i.exec(String(r.headers['content-type'] ?? ''))?.[1];
    return iconv.decode(r.body, named && iconv.encodingExists(named) ? named : this.encoding);
  }

  async request(url: string, req: Request = {}): Promise<Reply> {
    const wait = this.last + this.delayMs - Date.now();
    this.last = Date.now() + Math.max(0, wait);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));

    let at = url;
    let method = req.method ?? 'GET';
    let body = req.body;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      if (at.startsWith('magnet:')) return { status: 200, url: at, headers: {}, body: Buffer.alloc(0), redirected: true, magnet: at };
      const res = await this.once(at, method, body, req.headers ?? {});
      const to = res.headers.location as string | undefined;
      if (res.status < 300 || res.status >= 400 || !to || req.follow === false) {
        const reply = { status: res.status, url: at, headers: res.headers as Record<string, any>, body: Buffer.from(res.data), redirected: hop > 0 };
        this.complain(reply);
        return reply;
      }
      at = to.startsWith('magnet:') ? to : new URL(to, at).toString();
      if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; }
    }
    throw new IndexerError(`${this.host} keeps redirecting`);
  }

  private async once(url: string, method: string, body: string | undefined, headers: Record<string, string>): Promise<AxiosResponse> {
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') throw new IndexerError(`${this.host} gave a link that isn't a web address`);
    const own = this.owns(hostname);
    // A definition or a page can name any address; only the site that was set up may be on this network
    if (!own) await assertPublicResolvableHttpUrl(url).catch(() => { throw new IndexerError(`${hostname} can't be reached`, 'unreachable'); });
    const cookie = own ? Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ') : '';
    // Keys sit in headers, so they stay with the site too
    const extra = own ? headers : {};
    const given = Object.entries(extra).find(([k]) => k.toLowerCase() === 'cookie')?.[1];
    const res = await axios.request({
      url, method, data: body, maxRedirects: 0, responseType: 'arraybuffer', maxContentLength: MAX_BYTES,
      timeout: config.indexerTimeoutMs, validateStatus: () => true, ...agents(own),
      headers: {
        'User-Agent': this.userAgent || AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...Object.fromEntries(Object.entries(extra).filter(([k]) => k.toLowerCase() !== 'cookie')),
        ...(cookie || given ? { Cookie: [cookie, given].filter(Boolean).join('; ') } : {}),
      },
    }).catch((err) => { throw explain(err, hostname); });
    if (own) {
      for (const c of (res.headers['set-cookie'] as string[] | undefined) ?? []) {
        const pair = c.split(';')[0];
        const name = pair.slice(0, pair.indexOf('=')).trim();
        if (/;\s*max-age=0\b/i.test(c) || /=deleted$/.test(pair)) delete this.cookies[name];
        else this.setCookies(pair);
      }
    }
    return res;
  }

  /** Turns the replies that mean "not now" into errors. */
  private complain(r: Reply): void {
    if (/(^|\.)block\.|blocked|copyrightpage/i.test(new URL(r.url).hostname)) {
      throw new IndexerError(`Your internet provider is blocking ${this.host}`, 'unreachable');
    }
    const page = r.status >= 400 ? r.body.subarray(0, 20_000).toString('latin1') : '';
    if (r.headers['cf-mitigated'] || (page && /just a moment|cf-chl|challenge-platform|ddos-guard/i.test(page))) {
      throw new IndexerError(`${this.host} is asking for a browser check (Cloudflare), which SchroDrive can't pass`, 'blocked');
    }
    if (r.status === 429) throw new IndexerError(`${this.host} says there have been too many searches`, 'limit');
    if (r.status >= 500) throw new IndexerError(`${this.host} is having trouble (error ${r.status})`);
  }
}

function explain(err: any, host: string): IndexerError {
  const code = String(err?.code ?? '');
  const text = `${code} ${err?.message ?? ''}`;
  if (/ENOTFOUND|EAI_AGAIN|ENODATA|not found|resolve/i.test(text)) {
    return new IndexerError(`${host} has no address here. The site has moved, or your internet provider or an ad blocker is blocking it`, 'unreachable');
  }
  if (/ECONNABORTED|ETIMEDOUT|timeout/i.test(text)) return new IndexerError(`${host} didn't answer in time`, 'unreachable');
  if (/CERT|certificate|SSL|TLS/i.test(text)) return new IndexerError(`${host} has a certificate that doesn't match, which happens when a provider blocks a site`, 'unreachable');
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket|connect/i.test(text)) return new IndexerError(`Couldn't connect to ${host}`, 'unreachable');
  return new IndexerError(`${host}: ${err?.message ?? 'the request failed'}`);
}
