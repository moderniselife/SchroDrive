/** Picks values out of a tracker's page (HTML or XML) or API reply (JSON). @module indexers/builtin/select */

import * as cheerio from 'cheerio';
import { applyFilters } from './filters';
import { render, type Vars } from './template';
import type { Selector } from './types';

/** One place to read fields from: a table row, or an object in a JSON reply. */
export interface Source {
  /** The value of a selector, or null when nothing matched. */
  read(s: Selector, vars: Vars): string | null;
}

/** Text or a selector, then cases, then filters. Null when it matched nothing. */
function finish(s: Selector, vars: Vars, find: () => string | null): string | null {
  if (s.text !== undefined) return applyFilters(render(s.text, vars), s.filters, vars);
  const v = find();
  return v === null ? null : applyFilters(v.trim(), s.filters, vars);
}

export type Doc = cheerio.CheerioAPI;
type Nodes = cheerio.Cheerio<any>;

export const loadHtml = (text: string): Doc => cheerio.load(text);
export const loadXml = (text: string): Doc => cheerio.load(text, { xml: true });

/** AngleSharp, which definitions are written for, looks from the element down; `:root` means the page. */
export function pick($: Doc, from: Nodes, selector: string): Nodes {
  let sel = selector.trim();
  if (sel.startsWith(':root')) {
    sel = sel.slice(5).trim();
    return sel ? $.root().find(sel) : $.root().children();
  }
  // `:contains("a(\"")` is a string to AngleSharp and a syntax error to css-what without escapes
  sel = sel.replace(/:contains\((["'])((?:\\.|(?!\1).)*)\1\)/g, (_, q, t) => `:contains(${q}${t.replace(/\\.|[()]/g, (c: string) => (c.length > 1 ? c : `\\${c}`))}${q})`);
  if (from.length && from[0] !== $.root()[0] && from.first().is(sel)) return from.first();
  return from.find(sel);
}

export function pageSource($: Doc, from: Nodes = $.root()): Source {
  return {
    read: (s, vars) => finish(s, vars, () => {
      let at = from;
      if (s.selector) {
        at = pick($, from, render(s.selector, vars)).first();
        if (!at.length) return null;
      }
      if (s.remove) { at = at.clone(); at.find(s.remove).remove(); }
      if (s.case) {
        for (const [key, value] of Object.entries(s.case)) {
          if (key === '*' || at.is(key) || at.find(key).length) return render(value, vars);
        }
        return null;
      }
      return s.attribute ? at.attr(s.attribute) ?? null : at.text();
    }),
  };
}

/** Splits `data.items:not(a:contains(1))` into its path and its `:name(…)` conditions. */
function conditions(selector: string): { path: string; tests: Array<{ name: string; arg: string }> } {
  const start = selector.search(/:(has|not|contains)\(/);
  if (start < 0) return { path: selector, tests: [] };
  const tests: Array<{ name: string; arg: string }> = [];
  let i = start;
  while (selector[i] === ':') {
    const open = selector.indexOf('(', i);
    let depth = 0;
    let end = open;
    for (; end < selector.length; end++) {
      if (selector[end] === '(') depth++;
      if (selector[end] === ')' && --depth === 0) break;
    }
    tests.push({ name: selector.slice(i + 1, open), arg: selector.slice(open + 1, end).trim().replace(/^(["'])(.*)\1$/, '$2') });
    i = end + 1;
  }
  return { path: selector.slice(0, start), tests };
}

function walk(obj: any, path: string): any {
  let at = obj;
  for (const key of path.replace(/\[(\d+)\]/g, '.$1').split('.').map((k) => k.trim()).filter((k) => k && k !== '$')) {
    if (at === null || at === undefined) return undefined;
    at = at[key];
  }
  return at;
}

function passes(value: any, test: { name: string; arg: string }): boolean {
  if (test.name === 'contains') return value !== undefined && value !== null && jsonText(value).includes(test.arg);
  const inner = lookup(value, test.arg) !== undefined;
  return test.name === 'not' ? !inner : inner;
}

/** A value by path, or undefined when it isn't there or fails a condition. */
function lookup(obj: any, selector: string): any {
  const { path, tests } = conditions(selector);
  const value = walk(obj, path);
  if (value === undefined) return undefined;
  return tests.every((t) => passes(value, t)) ? value : undefined;
}

/** Prowlarr's JSON reader turns times into `MM/dd/yyyy HH:mm:ss` and booleans into `True`; definitions count on it. */
function jsonText(v: any): string {
  if (v === null || v === undefined) return '';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (Array.isArray(v)) return v.map(jsonText).join(',');
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:?\d\d)?$/.test(v)) {
    const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`);
    if (!Number.isNaN(d.getTime())) {
      const [date, time] = d.toISOString().split('T');
      const [y, m, day] = date.split('-');
      return `${m}/${day}/${y} ${time.slice(0, 8)}`;
    }
  }
  return String(v);
}

/** `row` is the inner object; a selector that starts with `..` reads from `outer`. */
export function jsonSource(row: any, outer: any = row): Source {
  return {
    read: (s, vars) => finish(s, vars, () => {
      let value = row;
      if (s.selector) {
        const sel = render(s.selector, vars);
        value = lookup(sel.startsWith('..') ? outer : row, sel.replace(/^\.+/, ''));
      }
      if (value === undefined || value === null) return null;
      const text = jsonText(value);
      if (!s.case) return text;
      for (const [key, out] of Object.entries(s.case)) {
        if (key === '*' || key.toLowerCase() === text.toLowerCase()) return render(out, vars);
      }
      return null;
    }),
  };
}

/** The rows a JSON reply holds, each with the object it came from. */
export function jsonRows(data: any, selector: string, attribute?: string, multiple?: boolean, missingIsEmpty?: boolean): Array<{ row: any; outer: any }> {
  const { path, tests } = conditions(selector);
  const list = walk(data, path);
  if (list === undefined || list === null) return [];
  const rows: any[] = Array.isArray(list) ? list : typeof list === 'object' && Object.keys(list).every((k) => /^\d+$/.test(k)) ? Object.values(list) : [list];
  return rows
    .filter((r) => tests.every((t) => passes(r, t)))
    .flatMap((outer) => {
      const inner = attribute ? walk(outer, attribute) : outer;
      if (inner === undefined || inner === null) {
        if (missingIsEmpty || multiple) return [];
        return [{ row: outer, outer }];
      }
      return multiple && Array.isArray(inner) ? inner.map((row) => ({ row, outer })) : [{ row: inner, outer }];
    });
}
