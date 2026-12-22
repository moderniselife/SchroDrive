/**
 * Runs the .NET regular expressions that tracker definitions are written in.
 *
 * .NET's `\w`, `\W` and `\b` know every alphabet, `(?i)` can stand inside the pattern, and
 * `\p{IsCyrillic}` names a block of characters. JavaScript has none of that, so patterns are
 * rewritten for its `v` flag.
 *
 * @module indexers/builtin/regex
 */

const WORD = '\\p{L}\\p{M}\\p{N}_';
const BLOCKS: Record<string, string> = {
  IsCyrillic: '\\u0400-\\u04FF',
  IsCJKUnifiedIdeographs: '\\u4E00-\\u9FFF',
  IsHangulSyllables: '\\uAC00-\\uD7AF',
  IsHiragana: '\\u3040-\\u309F',
  IsKatakana: '\\u30A0-\\u30FF',
  IsHebrew: '\\u0590-\\u05FF',
  IsArabic: '\\u0600-\\u06FF',
  IsThai: '\\u0E00-\\u0E7F',
  IsGreek: '\\u0370-\\u03FF',
  IsBasicLatin: '\\u0000-\\u007F',
};
const cache = new Map<string, RegExp>();

/** One escape (`\d`, `\p{…}`, `\-`), and how long it was. */
function escape(p: string, i: number, inClass: boolean): [string, number] {
  const c = p[i + 1];
  if (c === undefined) return ['\\\\', 1];
  if (c === 'p' || c === 'P') {
    const m = /^\\[pP]\{(\w+)\}/.exec(p.slice(i));
    if (m) {
      const block = BLOCKS[m[1]];
      if (!block) return [m[0], m[0].length];
      if (c === 'P') return [`[^${block}]`, m[0].length];
      return [inClass ? block : `[${block}]`, m[0].length];
    }
  }
  if (c === 'w') return [inClass ? WORD : `[${WORD}]`, 2];
  if (c === 'W') return [`[^${WORD}]`, 2];
  if (c === 'b' && !inClass) return [`(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`, 2];
  if (c === 'A' && !inClass) return ['(?<![\\s\\S])', 2];
  if ((c === 'z' || c === 'Z') && !inClass) return ['(?![\\s\\S])', 2];
  if (c === 'x') { const m = /^\\x[0-9a-fA-F]{2}/.exec(p.slice(i)); if (m) return [m[0], 4]; }
  if (c === 'u') { const m = /^\\u[0-9a-fA-F]{4}/.exec(p.slice(i)); if (m) return [m[0], 6]; }
  if (c === 'k') { const m = /^\\k<\w+>/.exec(p.slice(i)); if (m) return [m[0], m[0].length]; }
  if (/[dDsSnrtfvB0-9]/.test(c)) return [`\\${c}`, 2];
  return [literal(c), 2];
}

const literal = (c: string): string =>
  /[\p{L}\p{N}_\s]/u.test(c) || c.codePointAt(0)! > 127 ? c : `\\x${c.codePointAt(0)!.toString(16).padStart(2, '0')}`;

/** A character class, starting at its `[`. */
function charClass(p: string, start: number): [string, number] {
  let i = start + 1;
  let out = '[';
  if (p[i] === '^') { out += '^'; i++; }
  const first = i;
  let rangeable = false; // whether a `-` here can start a range
  while (i < p.length && (p[i] !== ']' || i === first)) {
    if (p[i] === '\\') {
      const [s, n] = escape(p, i, true);
      out += s;
      rangeable = !/^\\[wWdDsSpP]/.test(p.slice(i));
      i += n;
    } else if (p[i] === '-' && rangeable && p[i + 1] !== ']' && i + 1 < p.length && !/^\\[wWdDsSpP]/.test(p.slice(i + 1))) {
      const [s, n] = p[i + 1] === '\\' ? escape(p, i + 1, true) : [literal(p[i + 1]), 1];
      out += `-${s}`;
      i += 1 + n;
      rangeable = false;
    } else {
      const c = String.fromCodePoint(p.codePointAt(i)!);
      out += literal(c);
      i += c.length;
      rangeable = true;
    }
  }
  return [`${out}]`, i + 1 - start];
}

function translate(p: string): { source: string; flags: string } {
  let out = '';
  let flags = 'v';
  for (let i = 0; i < p.length;) {
    const c = p[i];
    if (c === '\\') { const [s, n] = escape(p, i, false); out += s; i += n; continue; }
    if (c === '[') { const [s, n] = charClass(p, i); out += s; i += n; continue; }
    const inline = /^\(\?([imsn]+)\)/.exec(p.slice(i));
    if (inline) {
      for (const f of inline[1]) if ('ims'.includes(f) && !flags.includes(f)) flags += f;
      i += inline[0].length;
      continue;
    }
    if (c === '{') {
      const q = /^\{\d+(,\d*)?\}/.exec(p.slice(i));
      out += q ? q[0] : '\\{';
      i += q ? q[0].length : 1;
      continue;
    }
    out += c === '}' || c === ']' ? `\\${c}` : c;
    i++;
  }
  return { source: out, flags };
}

export function toRegExp(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    const { source, flags } = translate(pattern);
    re = new RegExp(source, flags);
    if (cache.size > 5000) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

/** .NET's `Regex.Replace`: every match, `$1`, `${name}` and `$0` in the replacement. */
export function regexReplace(input: string, pattern: string, replacement: string): string {
  const re = toRegExp(pattern);
  return input.replace(new RegExp(re.source, `${re.flags}g`), (...args: any[]) => {
    const named = typeof args[args.length - 1] === 'object' ? args[args.length - 1] : {};
    const groups = args.slice(0, args.findIndex((a, i) => i > 0 && typeof a === 'number'));
    return replacement.replace(/\$(?:(\$)|(\d+)|\{(\w+)\})/g, (whole, dollar, n, name) => {
      if (dollar) return '$';
      const key = n ?? name;
      if (/^\d+$/.test(key)) return Number(key) < groups.length ? groups[Number(key)] ?? '' : whole;
      return key in named ? named[key] ?? '' : whole;
    });
  });
}
