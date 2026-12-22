/**
 * Reads the dates trackers show: .NET formats from definitions, "3 hours ago", "Today 14:05".
 * Sites that don't say their time zone are read as UTC.
 *
 * @module indexers/builtin/dates
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const UNITS: Array<[RegExp, number]> = [
  [/^mo/, 30 * 86400], [/^(m$|mi)/, 60], [/^s/, 1], [/^h/, 3600], [/^d/, 86400], [/^w/, 7 * 86400], [/^y/, 365 * 86400],
];

const RULES: Record<string, [string, string?]> = {
  yyyy: ['(\\d{4})', 'y'], yy: ['(\\d{2})', 'y'],
  MMMM: ['([a-z]+)', 'mon'], MMM: ['([a-z]+)', 'mon'], MM: ['(\\d{2})', 'm'], M: ['(\\d{1,2})', 'm'],
  dddd: ['[a-z]+'], ddd: ['[a-z]+'], dd: ['(\\d{2})', 'd'], d: ['(\\d{1,2})', 'd'],
  HH: ['(\\d{2})', 'h'], H: ['(\\d{1,2})', 'h'], hh: ['(\\d{2})', 'h'], h: ['(\\d{1,2})', 'h'],
  mm: ['(\\d{2})', 'min'], m: ['(\\d{1,2})', 'min'], ss: ['(\\d{2})', 's'], s: ['(\\d{1,2})', 's'],
  tt: ['([ap])\\.?m?\\.?', 'ap'], t: ['([ap])', 'ap'],
  zzz: ['([+-]\\d{1,2}:?\\d{2}|z)', 'z'], zz: ['([+-]\\d{1,2})', 'z'], z: ['([+-]\\d{1,2})', 'z'],
};

/** Reads a date written in a .NET format, or null when it isn't in that format. */
export function parseDate(value: string, format: string, now = new Date()): Date | null {
  const names: string[] = [];
  let source = '';
  for (const m of format.matchAll(/yyyy|yy|M{1,4}|d{1,4}|HH?|hh?|mm?|ss?|tt?|z{1,3}|\s+|'[^']*'|[\s\S]/g)) {
    const rule = RULES[m[0]];
    if (rule) { source += rule[0]; if (rule[1]) names.push(rule[1]); }
    else if (/^\s/.test(m[0])) source += '\\s*';
    else source += m[0].replace(/^'|'$/g, '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  const match = new RegExp(`^\\s*${source}\\s*$`, 'i').exec(value.slice(0, 200));
  if (!match) return null;
  const got: Record<string, string> = {};
  names.forEach((n, i) => { got[n] = match[i + 1]; });

  let month = got.m ? Number(got.m) : now.getUTCMonth() + 1;
  if (got.mon) {
    month = MONTHS.indexOf(got.mon.slice(0, 3).toLowerCase()) + 1;
    if (!month) return null;
  }
  const day = got.d ? Number(got.d) : got.m || got.mon ? 1 : now.getUTCDate();
  let year = got.y ? Number(got.y) : now.getUTCFullYear();
  if (got.y?.length === 2) year += year > 49 ? 1900 : 2000;
  let hour = Number(got.h ?? 0);
  if (got.ap) hour = (hour % 12) + (got.ap.toLowerCase() === 'p' ? 12 : 0);
  if (month > 12 || day > 31 || hour > 24) return null;
  let ms = Date.UTC(year, month - 1, day, hour, Number(got.min ?? 0), Number(got.s ?? 0));
  if (got.z && got.z.toLowerCase() !== 'z') {
    const z = /([+-])(\d{1,2}):?(\d{2})?/.exec(got.z)!;
    ms -= (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3] ?? 0)) * 60_000;
  }
  // "Sep 14" with no year is the last one that has been
  if (!got.y && (got.m || got.mon) && ms > now.getTime() + 86_400_000) ms = Date.UTC(year - 1, month - 1, day, hour, Number(got.min ?? 0));
  return new Date(ms);
}

function ago(value: string, now: Date): Date | null {
  let seconds = 0;
  let found = false;
  for (const m of value.toLowerCase().matchAll(/(?<![\d.])(\d{1,9}(?:\.\d{1,9})?|\ban?\b) ?([a-z]+)/g)) {
    const unit = UNITS.find(([re]) => re.test(m[2]));
    if (!unit) continue;
    seconds += (/^\d/.test(m[1]) ? Number(m[1]) : 1) * unit[1];
    found = true;
  }
  return found ? new Date(now.getTime() - seconds * 1000) : null;
}

/** Reads any date a tracker might show. Null when it makes no sense. */
export function fuzzyDate(value: string, now = new Date()): Date | null {
  const v = value.slice(0, 200).replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!v) return null;
  if (/^\d{9,10}$/.test(v)) return new Date(Number(v) * 1000);
  if (/^\d{12,13}$/.test(v)) return new Date(Number(v));
  if (/^(just )?now\b/i.test(v)) return now;
  const day = /\b(today|yesterday|tomorrow)\b/i.exec(v);
  const clock = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?/i.exec(v);
  const at = (base: Date, c: RegExpExecArray | null) => {
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
    if (c) d.setUTCHours((c[4] ? (Number(c[1]) % 12) + (/p/i.test(c[4]) ? 12 : 0) : Number(c[1])), Number(c[2]), Number(c[3] ?? 0));
    return d;
  };
  if (day) {
    const shift = { today: 0, yesterday: -1, tomorrow: 1 }[day[1].toLowerCase()]!;
    return at(new Date(now.getTime() + shift * 86_400_000), clock);
  }
  if (/\bago\b/i.test(v)) return ago(v, now);
  if (clock && clock[0].trim() === v) return at(now, clock);
  // "3 hours, 5 minutes": numbers each followed by a word that isn't a month
  const bits = v.split(/[ ,]|(?<=\d)(?=[a-z])/i).filter(Boolean);
  if (bits.length % 2 === 0 && bits.every((b, i) => (i % 2 ? /^[a-z]+$/i.test(b) && !MONTHS.includes(b.slice(0, 3).toLowerCase()) : /^\d{1,9}(\.\d{1,9})?$/.test(b)))) return ago(v, now);
  for (const f of ['yyyy-MM-dd HH:mm:ss', 'yyyy-MM-dd HH:mm', 'yyyy-MM-dd', 'MM/dd/yyyy HH:mm:ss', 'dd-MM-yyyy HH:mm', 'dd.MM.yyyy HH:mm', 'dd.MM.yyyy']) {
    const d = parseDate(v, f, now);
    if (d) return d;
  }
  const zoned = /(z|gmt|utc|[+-]\d{2}:?\d{2}|\b[ecmp][sd]t)\s*$/i.test(v);
  const ms = Date.parse(zoned ? v : `${v} UTC`);
  if (Number.isFinite(ms)) return new Date(ms);
  const plain = Date.parse(v);
  return Number.isFinite(plain) ? new Date(plain) : null;
}
