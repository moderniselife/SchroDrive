import { describe, expect, test } from 'bun:test';
import { covers } from '../../../src/indexers/builtin/categories';
import { fuzzyDate, parseDate } from '../../../src/indexers/builtin/dates';
import { applyFilters, parseSize } from '../../../src/indexers/builtin/filters';
import { regexReplace, toRegExp } from '../../../src/indexers/builtin/regex';
import { jsonRows, jsonSource, loadHtml, pageSource } from '../../../src/indexers/builtin/select';
import { render } from '../../../src/indexers/builtin/template';
import { queryText } from '../../../src/indexers/torznab';

const now = new Date('2026-12-23T10:00:00Z');

describe('regular expressions from .NET', () => {
  test('words include every alphabet', () => {
    expect(regexReplace('Дюна: часть 2', '[^\\w]+', ' ')).toBe('Дюна часть 2');
    expect(regexReplace('Дюна.2024', '([\\p{IsCJKUnifiedIdeographs}\\W]+)', '-')).toBe('Дюна-2024');
    expect(regexReplace('кот котик', '\\bкот\\b', 'x')).toBe('x котик');
  });
  test('flags inside the pattern, groups and escapes', () => {
    expect(regexReplace('Season 2 Complete', '(?i)\\bseason[\\s\\.]+(\\d)([\\s\\.]+Complete)?\\b', 'S0$1')).toBe('S02');
    expect(regexReplace('a-b', '(?<x>a)-', '${x}+$0$$')).toBe('a+a-$b');
    expect(regexReplace('ab', '(a)(c)?', '[$2]')).toBe('[]b');
  });
  test('character classes', () => {
    expect(toRegExp('^[\\w-]+$').test('ab-cd')).toBe(true);
    expect(toRegExp('^[^\\]\\[&]+$').test('a[b')).toBe(false);
    expect(toRegExp('[a-f]').test('-')).toBe(false);
    expect(regexReplace('x{1}y', '[{}]|x{1}', '')).toBe('1y');
  });
});

test('templates', () => {
  const v = { '.Keywords': 'dune 2', '.Config.sort': 'seeders', '.False': null, '.Categories': ['1', '2'], '.Config.off': null };
  expect(render('{{ if and (.Keywords) (eq .Config.off .False) }}sort-{{ else }}x{{ end }}', v)).toBe('sort-');
  expect(render('{{ range .Categories }}&c[]={{.}}{{ end }}', v)).toBe('&c[]=1&c[]=2');
  expect(render('q={{ .Keywords }}&{{ join .Categories "," }}', v, encodeURIComponent)).toBe('q=dune%202&1%2C2');
  expect(render('{{ re_replace .Keywords "\\s+" "." }}', v)).toBe('dune.2');
  expect(render('{{ or .Config.off .Config.sort }}{{ if .Config.off }}a{{ else }}{{ if .Keywords }}b{{ end }}{{ end }}', v)).toBe('seedersb');
});

test('dates', () => {
  const iso = (d: Date | null) => d?.toISOString();
  expect(iso(parseDate('09/14/2026 07:05:00 +02:00', 'MM/dd/yyyy HH:mm:ss zzz', now))).toBe('2026-09-14T05:05:00.000Z');
  expect(iso(parseDate("Apr. 18 11", 'MMM. d yy', now))).toBe('2011-04-18T00:00:00.000Z');
  expect(iso(parseDate('7am Sep. 14', 'htt MMM. d', now))).toBe('2026-09-14T07:00:00.000Z');
  expect(iso(parseDate('Dec 30', 'MMM dd', now))).toBe('2025-12-30T00:00:00.000Z');
  expect(parseDate('soon', 'yyyy-MM-dd', now)).toBeNull();
  expect(iso(fuzzyDate('Today 08:15', now))).toBe('2026-12-23T08:15:00.000Z');
  expect(iso(fuzzyDate('Yesterday, 11:30 PM', now))).toBe('2026-12-22T23:30:00.000Z');
  expect(iso(fuzzyDate('1 day 2 hours ago', now))).toBe('2026-12-22T08:00:00.000Z');
  expect(iso(fuzzyDate('5 min ago', now))).toBe('2026-12-23T09:55:00.000Z');
  expect(iso(fuzzyDate('1 month ago', now))).toBe('2026-11-23T10:00:00.000Z');
  expect(iso(fuzzyDate('1766448000', now))).toBe('2025-12-23T00:00:00.000Z');
  expect(iso(fuzzyDate('2 Dec 2026', now))).toBe('2026-12-02T00:00:00.000Z');
  expect(fuzzyDate('n/a', now)).toBeNull();
  const t = Date.now();
  fuzzyDate('9a' + ' 9a'.repeat(5000) + '!', now);
  fuzzyDate('9'.repeat(100_000), now);
  expect(Date.now() - t).toBeLessThan(200);
});

test('sizes and filters', () => {
  expect(parseSize('1.5 GB')).toBe(1610612736);
  expect(parseSize('1,5 ГБ')).toBe(1610612736);
  expect(parseSize('1,234.5 MiB')).toBe(Math.round(1234.5 * 1024 ** 2));
  expect(parseSize('734003200')).toBe(734003200);
  expect(parseSize('')).toBe(0);
  expect(applyFilters('/browse?cat=12&x=1', [{ name: 'querystring', args: 'cat' }], {})).toBe('12');
  expect(applyFilters('a/b/c', [{ name: 'split', args: ['/', -1] }, { name: 'append', args: '{{ .Result.q }}' }], { '.Result.q': '!' })).toBe('c!');
  expect(applyFilters('a (x)', [{ name: 'regexp', args: '\\((.+)\\)' }], {})).toBe('x');
});

test('fields from a page', () => {
  const $ = loadHtml('<div id="u">me</div><table><tr class="t"><td><a href="/t/1" title="Full">Sho<b>rt</b></a></td><td><img class="free"></td></tr></table>');
  const row = pageSource($, $('tr.t'));
  expect(row.read({ selector: 'td:nth-child(1) a', attribute: 'title' }, {})).toBe('Full');
  expect(row.read({ selector: 'a', remove: 'b' }, {})).toBe('Sho');
  expect(row.read({ case: { 'img.free': 0, '*': 1 } }, {})).toBe('0');
  expect(row.read({ selector: ':root #u' }, {})).toBe('me');
  expect(row.read({ selector: 'i' }, {})).toBeNull();
  const call = loadHtml('<p>x</p><p>go("a")</p>');
  expect(pageSource(call).read({ selector: 'p:contains("go(")' }, {})).toBe('go("a")');
});

test('fields from JSON, the way Prowlarr reads it', () => {
  const data = { data: { movies: [{ title: 'Dune', torrents: [{ q: '720p', up: '2026-09-14T05:05:00.000Z' }, { q: '1080p', free: true }] }] }, list: [{ a: { b: 1 } }, { a: { b: 2 } }] };
  const rows = jsonRows(data, 'data.movies', 'torrents', true);
  expect(rows).toHaveLength(2);
  const [one, two] = rows.map((r) => jsonSource(r.row, r.outer));
  expect(one.read({ selector: '..title' }, {})).toBe('Dune');
  expect(one.read({ selector: 'up' }, {})).toBe('09/14/2026 05:05:00');
  expect(two.read({ selector: 'free', case: { True: 0, False: 1 } }, {})).toBe('0');
  expect(jsonRows(data, 'list:not(a.b:contains(1))')).toHaveLength(1);
  expect(jsonRows(data, '$')).toHaveLength(1);
});

test('categories and what apps ask for', () => {
  expect(covers(2000, 2045)).toBe(true);
  expect(covers(2040, 2000)).toBe(true);
  expect(covers(2040, 2030)).toBe(false);
  expect(covers(5000, 2000)).toBe(false);
  expect(queryText({ q: 'Dark', season: '1', ep: '2' })).toBe('Dark S01E02');
  expect(queryText({ q: 'Tonight', season: '2026', ep: '12/22' })).toBe('Tonight 2026 12 22');
});
