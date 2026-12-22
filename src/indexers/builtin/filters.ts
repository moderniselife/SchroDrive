/** The filters a tracker definition can put a value through. @module indexers/builtin/filters */

import { fuzzyDate, parseDate } from './dates';
import { regexReplace, toRegExp } from './regex';
import { render, type Vars } from './template';

export interface Filter { name: string; args?: unknown }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const trimChars = (s: string, set: string): string => {
  let [a, b] = [0, s.length];
  while (a < b && set.includes(s[a])) a++;
  while (b > a && set.includes(s[b - 1])) b--;
  return s.slice(a, b);
};

const decode = (s: string): string => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };

export function applyFilters(value: string, filters: Filter[] | undefined, vars: Vars): string {
  let v = value;
  for (const f of filters ?? []) {
    const raw = Array.isArray(f.args) ? f.args : f.args === undefined || f.args === null ? [] : [f.args];
    const arg = (i: number) => String(raw[i] ?? '');
    const filled = (i: number) => render(raw[i], vars);
    switch (f.name) {
      case 'querystring': {
        const q = v.split('#')[0].split('?')[1] ?? '';
        v = new URLSearchParams(q.replace(/&amp;/g, '&')).get(arg(0)) ?? '';
        break;
      }
      case 'dateparse':
      case 'timeparse': { const d = parseDate(v, filled(0)); if (d) v = d.toISOString(); break; }
      case 'regexp': { const m = toRegExp(arg(0)).exec(v); v = m ? m[1] ?? m[0] : ''; break; }
      case 're_replace': v = regexReplace(v, arg(0), filled(1)); break;
      case 'split': {
        const parts = v.split(arg(0)[0] ?? ' ');
        const i = Number(raw[1]);
        v = parts[i < 0 ? parts.length + i : i] ?? '';
        break;
      }
      case 'replace': v = arg(0) ? v.split(arg(0)).join(filled(1)) : v; break;
      case 'trim': v = raw.length ? trimChars(v, arg(0)) : v.trim(); break;
      case 'prepend': v = filled(0) + v; break;
      case 'append': v += filled(0); break;
      case 'tolower': v = v.toLowerCase(); break;
      case 'toupper': v = v.toUpperCase(); break;
      case 'urldecode': v = decode(v); break;
      case 'urlencode': v = encodeURIComponent(v).replace(/%20/g, '+'); break;
      case 'htmldecode':
        v = v.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) =>
          e[0] === '#' ? String.fromCodePoint(Number(e[1].toLowerCase() === 'x' ? `0x${e.slice(2)}` : e.slice(1)) || 63) : ENTITIES[e.toLowerCase()] ?? all);
        break;
      case 'htmlencode': v = v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!); break;
      case 'timeago':
      case 'reltime':
      case 'fuzzytime': { const d = fuzzyDate(f.name === 'fuzzytime' || /ago|now/i.test(v) ? v : `${v} ago`); if (d) v = d.toISOString(); break; }
      case 'validfilename': v = v.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'); break;
      case 'diacritics': v = v.normalize('NFD').replace(/\p{Mn}/gu, '').normalize('NFC'); break;
      case 'jsonjoinarray': {
        try {
          let at: any = JSON.parse(v);
          for (const k of arg(0).replace(/^\$\.?/, '').split('.').filter(Boolean)) at = at?.[k];
          v = Array.isArray(at) ? at.join(arg(1)) : '';
        } catch { v = ''; }
        break;
      }
      case 'validate': {
        const cut = /[,\s/)(.;[\]"|:]+/;
        const allowed = new Set(arg(0).toLowerCase().split(cut));
        v = v.toLowerCase().split(cut).filter((w) => w && allowed.has(w)).join(',');
        break;
      }
      case 'hexdump':
      case 'strdump': break;
      default: throw new Error(`Unknown filter "${f.name}"`);
    }
  }
  return v;
}

/** "1.4 GB", "1,4 ГБ", "734003200" in bytes. */
export function parseSize(value: string): number {
  const m = /([\d.,\s]*\d)\s*([a-zа-я]*)/i.exec(value);
  if (!m) return 0;
  let n = m[1].replace(/\s/g, '');
  // The last separator is the decimal point unless it splits off exactly three digits more than once
  const last = Math.max(n.lastIndexOf(','), n.lastIndexOf('.'));
  if (last >= 0) {
    const separators = n.replace(/\d/g, '');
    const thousands = separators.length > 1 && new Set(separators).size === 1;
    n = thousands ? n.replace(/[.,]/g, '') : `${n.slice(0, last).replace(/[.,]/g, '')}.${n.slice(last + 1)}`;
  }
  const letter = ({ к: 'k', м: 'm', г: 'g', т: 't' } as Record<string, string>)[m[2][0]?.toLowerCase()] ?? m[2][0]?.toLowerCase();
  const unit = letter ? 'kmgtp'.indexOf(letter) + 1 : 0;
  return Math.round(Number(n) * 1024 ** unit) || 0;
}

export const parseCount = (value: string): number => Number(value.replace(/[^\d]/g, '')) || 0;
