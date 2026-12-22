/**
 * The part of Go's template language that tracker definitions use: values, `if`/`else`, `range`,
 * `and`, `or`, `eq`, `ne`, `join` and `re_replace`.
 *
 * @module indexers/builtin/template
 */

import { regexReplace } from './regex';

/** Keys as written in definitions: `.Keywords`, `.Config.sort`, `.Result.title`. */
export type Vars = Record<string, string | string[] | null | undefined>;

type Token = { text: string } | { tag: string };
type Node = { text: string } | { expr: string } | { cond: string; then: Node[]; else: Node[] } | { range: string; body: Node[] };

const parsed = new Map<string, Node[]>();

function tokens(src: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  for (const m of src.matchAll(/\{\{-?\s*((?:"(?:\\.|[^"\\])*"|(?!-?\}\}).)*?)\s*-?\}\}/gs)) {
    if (m.index > at) out.push({ text: src.slice(at, m.index) });
    out.push({ tag: m[1] });
    at = m.index + m[0].length;
  }
  if (at < src.length) out.push({ text: src.slice(at) });
  return out;
}

function parse(list: Token[], pos: { i: number }): { nodes: Node[]; end: string } {
  const nodes: Node[] = [];
  while (pos.i < list.length) {
    const t = list[pos.i++];
    if ('text' in t) { nodes.push(t); continue; }
    if (t.tag === 'end' || t.tag === 'else') return { nodes, end: t.tag };
    if (t.tag.startsWith('if ')) {
      const yes = parse(list, pos);
      const no = yes.end === 'else' ? parse(list, pos).nodes : [];
      nodes.push({ cond: t.tag.slice(3), then: yes.nodes, else: no });
    } else if (t.tag.startsWith('range ')) {
      nodes.push({ range: t.tag.slice(6), body: parse(list, pos).nodes });
    } else nodes.push({ expr: t.tag });
  }
  return { nodes, end: '' };
}

type Val = string | string[] | null;

const truthy = (v: Val): boolean => (Array.isArray(v) ? v.length > 0 : !!v);
const str = (v: Val): string => (Array.isArray(v) ? v.join(',') : v ?? '');

function words(expr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quoted) { cur += c; if (c === '\\') cur += expr[++i] ?? ''; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (/\s/.test(c) && depth === 0) { if (cur) out.push(cur); cur = ''; } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function evaluate(expr: string, vars: Vars): Val {
  const parts = words(expr.trim());
  const [head, ...args] = parts;
  if (head === undefined) return null;
  if (args.length === 0) {
    if (head.startsWith('(') && head.endsWith(')')) return evaluate(head.slice(1, -1), vars);
    // Definitions escape for regular expressions, not for Go, so backslashes stay
    if (head.startsWith('"')) return head.slice(1, -1).replace(/\\"/g, '"');
    if (head.startsWith('.') || head.startsWith('$')) return vars[head] ?? null;
    return head;
  }
  const val = (i: number) => (args[i] === undefined ? null : evaluate(args[i], vars));
  switch (head) {
    case 'and': return args.map((_, i) => val(i)).find((v) => !truthy(v)) !== undefined ? null : val(args.length - 1);
    case 'or': return args.map((_, i) => val(i)).find(truthy) ?? null;
    case 'eq': return str(val(0)) === str(val(1)) ? 'True' : null;
    case 'ne': return str(val(0)) !== str(val(1)) ? 'True' : null;
    case 'not': return truthy(val(0)) ? null : 'True';
    case 'join': { const v = val(0); return (Array.isArray(v) ? v : v ? [v] : []).join(str(val(1))); }
    case 're_replace': return regexReplace(str(val(0)), str(val(1)), str(val(2)));
    default: throw new Error(`Unknown template function "${head}"`);
  }
}

/** Fills a template in. `encode` is applied to every value, never to the text around it. */
export function render(src: unknown, vars: Vars, encode: (s: string) => string = (s) => s): string {
  if (src === null || src === undefined) return '';
  const text = typeof src === 'boolean' ? (src ? 'True' : 'False') : String(src);
  if (!text.includes('{{')) return text;
  let nodes = parsed.get(text);
  if (!nodes) {
    nodes = parse(tokens(text), { i: 0 }).nodes;
    if (parsed.size > 5000) parsed.clear();
    parsed.set(text, nodes);
  }
  const run = (list: Node[], v: Vars): string => list.map((n) => {
    if ('text' in n) return n.text;
    if ('expr' in n) return encode(str(evaluate(n.expr, v)));
    if ('cond' in n) return run(truthy(evaluate(n.cond, v)) ? n.then : n.else, v);
    const m = /^(?:\$\w+\s*,\s*)?(\$\w+)\s*:=\s*(.+)$/s.exec(n.range);
    const items = evaluate(m ? m[2] : n.range, v);
    return (Array.isArray(items) ? items : items ? [items] : [])
      .map((item) => run(n.body, { ...v, '.': item, ...(m ? { [m[1]]: item } : {}) })).join('');
  }).join('');
  return run(nodes, vars);
}
