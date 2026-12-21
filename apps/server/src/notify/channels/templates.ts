import type { OutMessage } from '../messages';
import { color, dedupOf, emoji, isResolved, s } from './util';

/**
 * A small, safe mustache-style template language for channel messages:
 *
 *   {{title}}  {{fields.Service}}  {{fields.[Response time]}}  {{{raw}}}  {{! comment }}
 *   {{#if resolved}}…{{else if acknowledged}}…{{else}}…{{/if}}   {{#unless test}}…{{/unless}}
 *   {{#each fieldList}}{{@index}}. {{name}}: {{value}}{{/each}}
 *   {{upper severity}}  {{truncate text 140}}  {{date now "YYYY-MM-DD HH:mm"}}  {{json data}}
 *   {{#if (eq state "resolved")}}…{{/if}}    {{~ trims whitespace ~}}
 *
 * Templates are parsed into a tree and interpreted; there is no eval or `new Function`. Lookups only
 * see own properties (no prototype access), and size, depth, loop and step budgets bound the work.
 */

export class TemplateError extends Error {}

export type EscapeMode = 'none' | 'html' | 'json' | 'url' | 'xml';

export const TEMPLATE_MAX_LENGTH = 20_000;
export const TEMPLATE_MAX_OUTPUT = 64 * 1024;
const MAX_DEPTH = 10;
const MAX_EACH = 1000;
const MAX_STEPS = 200_000;

type Arg = { t: 'path'; parts: string[]; up: number; data: boolean; root: boolean; self: boolean } | { t: 'lit'; v: unknown } | { t: 'sub'; e: Expr };
interface Expr {
  head: Arg;
  args: Arg[];
}
type Node =
  | { t: 'text'; v: string }
  | { t: 'out'; e: Expr; raw: boolean }
  | { t: 'if'; e: Expr; neg: boolean; yes: Node[]; no: Node[] }
  | { t: 'each'; e: Expr; body: Node[]; empty: Node[] };

// ------------------------------------------------------------------ parsing

interface Tag {
  kind: 'text' | 'tag';
  v: string;
  raw?: boolean;
  pos: number;
  trimBefore?: boolean;
  trimAfter?: boolean;
}

function lex(src: string): Tag[] {
  const out: Tag[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{{', i);
    if (open < 0) {
      out.push({ kind: 'text', v: src.slice(i), pos: i });
      break;
    }
    if (open > i) out.push({ kind: 'text', v: src.slice(i, open), pos: i });
    if (src.startsWith('{{!--', open)) {
      const end = src.indexOf('--}}', open + 5);
      if (end < 0) throw new TemplateError(`Unclosed comment at ${open}`);
      i = end + 4;
      continue;
    }
    const triple = src.startsWith('{{{', open);
    const close = triple ? '}}}' : '}}';
    const end = src.indexOf(close, open + close.length);
    if (end < 0) throw new TemplateError(`Unclosed "${triple ? '{{{' : '{{'}" at ${open}`);
    let inner = src.slice(open + close.length, end);
    let trimBefore = false;
    let trimAfter = false;
    if (inner.startsWith('~')) {
      trimBefore = true;
      inner = inner.slice(1);
    }
    if (inner.endsWith('~')) {
      trimAfter = true;
      inner = inner.slice(0, -1);
    }
    i = end + close.length;
    inner = inner.trim();
    if (inner.startsWith('!')) continue;
    out.push({ kind: 'tag', v: inner, raw: triple, pos: open, trimBefore, trimAfter });
  }
  // Whitespace control: {{~ trims the text before, ~}} the text after.
  for (let k = 0; k < out.length; k++) {
    const t = out[k]!;
    if (t.kind !== 'tag') continue;
    if (t.trimBefore && out[k - 1]?.kind === 'text') out[k - 1]!.v = out[k - 1]!.v.replace(/\s+$/, '');
    if (t.trimAfter && out[k + 1]?.kind === 'text') out[k + 1]!.v = out[k + 1]!.v.replace(/^\s+/, '');
  }
  return out;
}

function splitArgs(src: string, pos: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) throw new TemplateError(`Unclosed string at ${pos}`);
      out.push(src.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '(') {
      let depth = 0;
      let j = i;
      let quote = '';
      for (; j < src.length; j++) {
        const d = src[j]!;
        if (quote) {
          if (d === '\\') j++;
          else if (d === quote) quote = '';
          continue;
        }
        if (d === '"' || d === "'") quote = d;
        else if (d === '(') depth++;
        else if (d === ')' && --depth === 0) break;
      }
      if (depth !== 0 || j >= src.length) throw new TemplateError(`Unbalanced parentheses at ${pos}`);
      out.push(src.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    let bracket = false;
    while (j < src.length && (bracket || !/[\s()]/.test(src[j]!))) {
      if (src[j] === '[') bracket = true;
      else if (src[j] === ']') bracket = false;
      j++;
    }
    out.push(src.slice(i, j));
    i = j;
  }
  return out;
}

function parsePath(tok: string, pos: number): Arg {
  let rest = tok;
  let up = 0;
  while (rest.startsWith('../')) {
    up++;
    rest = rest.slice(3);
  }
  const data = rest.startsWith('@');
  if (data) rest = rest.slice(1);
  let root = false;
  if (data && (rest === 'root' || rest.startsWith('root.'))) {
    root = true;
    rest = rest.slice(4).replace(/^\./, '');
  }
  if (!data && (rest === '.' || rest === 'this')) return { t: 'path', parts: [], up, data: false, root: false, self: true };
  const parts: string[] = [];
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === '[') {
      const end = rest.indexOf(']', i);
      if (end < 0) throw new TemplateError(`Unclosed "[" at ${pos}`);
      parts.push(rest.slice(i + 1, end));
      i = end + 1;
    } else {
      const m = /^[^.[\]]+/.exec(rest.slice(i));
      if (!m) throw new TemplateError(`Invalid path "${tok}" at ${pos}`);
      parts.push(m[0]);
      i += m[0].length;
    }
    if (rest[i] === '.') i++;
    else if (i < rest.length && rest[i] !== '[') throw new TemplateError(`Invalid path "${tok}" at ${pos}`);
  }
  const self = !data && (parts[0] === 'this' || parts[0] === '.');
  if (self) parts.shift();
  if (!root && !data && !self && !parts.length && !up) throw new TemplateError(`Empty expression at ${pos}`);
  return { t: 'path', parts, up, data: data && !root, root, self };
}

function parseArg(tok: string, pos: number, depth: number): Arg {
  if (tok.startsWith('"') || tok.startsWith("'")) {
    const body = tok.slice(1, -1);
    return { t: 'lit', v: body.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c)) };
  }
  if (/^-?\d+(\.\d+)?$/.test(tok)) return { t: 'lit', v: Number(tok) };
  if (tok === 'true' || tok === 'false') return { t: 'lit', v: tok === 'true' };
  if (tok === 'null' || tok === 'undefined') return { t: 'lit', v: null };
  if (tok.startsWith('(')) {
    if (depth >= MAX_DEPTH) throw new TemplateError(`Expressions nest too deeply at ${pos}`);
    return { t: 'sub', e: parseExpr(tok.slice(1, -1), pos, depth + 1) };
  }
  return parsePath(tok, pos);
}

function parseExpr(src: string, pos: number, depth = 0): Expr {
  const toks = splitArgs(src, pos);
  if (!toks.length) throw new TemplateError(`Empty expression at ${pos}`);
  const [head, ...args] = toks.map((t) => parseArg(t, pos, depth));
  if (args.length && (head!.t !== 'path' || head!.parts.length !== 1 || !HELPERS[head!.parts[0]!])) {
    throw new TemplateError(`Unknown helper "${toks[0]}" at ${pos}`);
  }
  return { head: head!, args };
}

function parse(src: string): Node[] {
  if (src.length > TEMPLATE_MAX_LENGTH) throw new TemplateError(`Template is longer than ${TEMPLATE_MAX_LENGTH} characters`);
  const tags = lex(src);
  let k = 0;

  // Parses nodes until one of `stops` ("else", "/if" ...) and returns the tag that ended the run.
  const block = (depth: number, stops: string[]): { nodes: Node[]; end: string | null; endTag?: Tag } => {
    const nodes: Node[] = [];
    while (k < tags.length) {
      const tag = tags[k++]!;
      if (tag.kind === 'text') {
        if (tag.v) nodes.push({ t: 'text', v: tag.v });
        continue;
      }
      const v = tag.v;
      const word = v.split(/\s+/)[0]!;
      if (stops.includes(word)) return { nodes, end: word, endTag: tag };
      if (word.startsWith('/') || word === 'else') throw new TemplateError(`Unexpected "{{${v}}}" at ${tag.pos}`);
      if (word === '#if' || word === '#unless') {
        nodes.push(conditional(tag, word === '#unless', v.slice(word.length).trim(), depth, word === '#if' ? '/if' : '/unless'));
        continue;
      }
      if (word === '#each') {
        if (depth >= MAX_DEPTH) throw new TemplateError(`Blocks nest deeper than ${MAX_DEPTH} levels at ${tag.pos}`);
        const e = parseExpr(v.slice(5).trim(), tag.pos);
        const main = block(depth + 1, ['else', '/each']);
        if (!main.end) throw new TemplateError(`Missing {{/each}} for the block at ${tag.pos}`);
        let empty: Node[] = [];
        if (main.end === 'else') {
          const alt = block(depth + 1, ['/each']);
          if (alt.end !== '/each') throw new TemplateError(`Missing {{/each}} for the block at ${tag.pos}`);
          empty = alt.nodes;
        }
        nodes.push({ t: 'each', e, body: main.nodes, empty });
        continue;
      }
      if (word.startsWith('#')) throw new TemplateError(`Unknown block "${word}" at ${tag.pos}`);
      nodes.push({ t: 'out', e: parseExpr(v, tag.pos), raw: Boolean(tag.raw) });
    }
    return { nodes, end: null };
  };

  const conditional = (tag: Tag, neg: boolean, exprSrc: string, depth: number, close: string): Node => {
    if (depth >= MAX_DEPTH) throw new TemplateError(`Blocks nest deeper than ${MAX_DEPTH} levels at ${tag.pos}`);
    const e = parseExpr(exprSrc, tag.pos);
    const main = block(depth + 1, ['else', close]);
    if (!main.end) throw new TemplateError(`Missing {{${close}}} for the block at ${tag.pos}`);
    let no: Node[] = [];
    if (main.end === 'else') {
      const elseTag = main.endTag!;
      const rest = elseTag.v.slice(4).trim();
      // {{else if x}} chains: the else branch is a nested if that ends at this block's close tag.
      if (/^if\s/.test(rest)) no = [conditional(elseTag, false, rest.slice(3).trim(), depth + 1, close)];
      else if (rest) throw new TemplateError(`Unexpected "{{${elseTag.v}}}" at ${elseTag.pos}`);
      else {
        const alt = block(depth + 1, [close]);
        if (alt.end !== close) throw new TemplateError(`Missing {{${close}}} for the block at ${tag.pos}`);
        no = alt.nodes;
      }
    }
    return { t: 'if', e, neg, yes: main.nodes, no };
  };

  const top = block(0, []);
  if (k < tags.length) throw new TemplateError('Unexpected closing tag');
  return top.nodes;
}

const cache = new Map<string, Node[]>();
function compiled(src: string): Node[] {
  let nodes = cache.get(src);
  if (!nodes) {
    nodes = parse(src);
    cache.set(src, nodes);
    if (cache.size > 300) cache.delete(cache.keys().next().value!);
  }
  return nodes;
}

/** Returns a description of the first syntax error, or null when the template is valid. */
export function templateError(src: string): string | null {
  try {
    compiled(src);
    return null;
  } catch (err) {
    return err instanceof TemplateError ? err.message : 'Invalid template';
  }
}

// ------------------------------------------------------------------ evaluation

/** Output that is already valid JSON (from the json helper) and is not escaped in json mode. */
class JsonText {
  constructor(readonly v: string) {}
  toString() {
    return this.v;
  }
}

const BLOCKED = new Set(['__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);

function prop(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || BLOCKED.has(key)) return undefined;
  if ((typeof obj === 'string' || Array.isArray(obj)) && key === 'length') return obj.length;
  if (typeof obj !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

interface Frame {
  value: unknown;
  data: Record<string, unknown>;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof JsonText) return v.v.length > 0;
  return Boolean(v) && v !== '0' && v !== 'false';
}

function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (v instanceof JsonText) return v.v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (Array.isArray(v)) return v.map(str).join(', ');
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return '';
    }
  }
  return String(v);
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function toDate(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(/^\d+$/.test(v) ? Number(v) * (v.length <= 10 ? 1000 : 1) : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Formats in UTC: "iso", "unix", "unixms", or tokens YYYY MM DD HH mm ss (default "YYYY-MM-DD HH:mm:ss UTC"). */
function formatDate(v: unknown, fmt: unknown): string {
  const d = toDate(v);
  if (!d) return '';
  const f = typeof fmt === 'string' && fmt ? fmt : 'YYYY-MM-DD HH:mm:ss UTC';
  if (f === 'iso') return d.toISOString();
  if (f === 'unix') return String(Math.floor(d.getTime() / 1000));
  if (f === 'unixms') return String(d.getTime());
  return f.slice(0, 100).replace(/YYYY|MM|DD|HH|mm|ss/g, (t) =>
    t === 'YYYY'
      ? String(d.getUTCFullYear())
      : t === 'MM'
        ? pad(d.getUTCMonth() + 1)
        : t === 'DD'
          ? pad(d.getUTCDate())
          : t === 'HH'
            ? pad(d.getUTCHours())
            : t === 'mm'
              ? pad(d.getUTCMinutes())
              : pad(d.getUTCSeconds()),
  );
}

const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Number(v) : fallback);

const HELPERS: Record<string, (...args: unknown[]) => unknown> = {
  upper: (v) => str(v).toUpperCase(),
  lower: (v) => str(v).toLowerCase(),
  trim: (v) => str(v).trim(),
  truncate: (v, n) => {
    const text = str(v);
    const max = Math.min(Math.max(1, Math.floor(num(n, 100))), TEMPLATE_MAX_OUTPUT);
    return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
  },
  date: (v, fmt) => formatDate(v, fmt),
  json: (v, pretty) => {
    try {
      return new JsonText(JSON.stringify(v instanceof JsonText ? JSON.parse(v.v) : (v ?? null), null, truthy(pretty) ? 2 : 0) ?? 'null');
    } catch {
      return new JsonText('null');
    }
  },
  default: (v, fallback) => (v === undefined || v === null || str(v) === '' ? fallback : v),
  urlencode: (v) => encodeURIComponent(str(v)),
  eq: (a, b) => str(a) === str(b),
  ne: (a, b) => str(a) !== str(b),
  gt: (a, b) => num(a, NaN) > num(b, NaN),
  lt: (a, b) => num(a, NaN) < num(b, NaN),
  and: (...xs) => xs.every(truthy),
  or: (...xs) => xs.some(truthy),
  not: (v) => !truthy(v),
  join: (v, sep) => (Array.isArray(v) ? v.slice(0, MAX_EACH).map(str).join(sep === undefined ? ', ' : str(sep)) : str(v)),
  replace: (v, find, repl) => (str(find) ? str(v).split(str(find)).join(str(repl)) : str(v)),
  lookup: (obj, key) => prop(obj, str(key)),
  len: (v) => (Array.isArray(v) || typeof v === 'string' ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0),
};

function escapeFor(mode: EscapeMode, v: string): string {
  switch (mode) {
    case 'html':
      return v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
    case 'xml':
      return v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
    case 'json':
      return JSON.stringify(v).slice(1, -1);
    case 'url':
      return encodeURIComponent(v);
    default:
      return v;
  }
}

class Renderer {
  private steps = 0;
  private size = 0;
  private out: string[] = [];

  constructor(
    private readonly root: unknown,
    private readonly mode: EscapeMode,
  ) {}

  private tick() {
    if (++this.steps > MAX_STEPS) throw new TemplateError('Template does too much work');
  }

  private emit(v: string) {
    this.size += v.length;
    if (this.size > TEMPLATE_MAX_OUTPUT) throw new TemplateError(`Template output is larger than ${TEMPLATE_MAX_OUTPUT / 1024} KB`);
    this.out.push(v);
  }

  private resolve(arg: Arg, stack: Frame[]): unknown {
    this.tick();
    if (arg.t === 'lit') return arg.v;
    if (arg.t === 'sub') return this.evaluate(arg.e, stack);
    if (arg.root) return arg.parts.reduce<unknown>((cur, k) => prop(cur, k), this.root);
    const frame = stack[Math.max(0, stack.length - 1 - arg.up)]!;
    if (arg.data) {
      const [first, ...rest] = arg.parts;
      return rest.reduce<unknown>((cur, k) => prop(cur, k), prop(frame.data, first ?? ''));
    }
    if (arg.self || arg.up) return arg.parts.reduce<unknown>((cur, k) => prop(cur, k), frame.value);
    // Mustache-style lookup: the innermost scope that has the first segment wins.
    for (let i = stack.length - 1; i >= 0; i--) {
      const head = prop(stack[i]!.value, arg.parts[0]!);
      if (head !== undefined) return arg.parts.slice(1).reduce<unknown>((cur, k) => prop(cur, k), head);
    }
    return undefined;
  }

  private evaluate(e: Expr, stack: Frame[]): unknown {
    if (!e.args.length) return this.resolve(e.head, stack);
    const name = (e.head as { parts: string[] }).parts[0]!;
    return HELPERS[name]!(...e.args.map((a) => this.resolve(a, stack)));
  }

  run(nodes: Node[], stack: Frame[]): void {
    for (const node of nodes) {
      this.tick();
      if (node.t === 'text') this.emit(node.v);
      else if (node.t === 'out') {
        const v = this.evaluate(node.e, stack);
        this.emit(node.raw || (v instanceof JsonText && this.mode === 'json') ? str(v) : escapeFor(this.mode, str(v)));
      } else if (node.t === 'if') {
        const v = truthy(this.evaluate(node.e, stack));
        this.run(v !== node.neg ? node.yes : node.no, stack);
      } else {
        const v = this.evaluate(node.e, stack);
        const entries: Array<[string | number, unknown]> = Array.isArray(v)
          ? v.slice(0, MAX_EACH).map((x, i) => [i, x])
          : v && typeof v === 'object' && !(v instanceof JsonText)
            ? Object.keys(v)
                .filter((k) => !BLOCKED.has(k))
                .slice(0, MAX_EACH)
                .map((k) => [k, (v as Record<string, unknown>)[k]])
            : [];
        if (!entries.length) {
          this.run(node.empty, stack);
          continue;
        }
        entries.forEach(([key, value], i) => {
          this.run(node.body, [...stack, { value, data: { index: i, key, first: i === 0, last: i === entries.length - 1 } }]);
        });
      }
    }
  }

  result(): string {
    return this.out.join('');
  }
}

/** Renders a template against `vars`; values in {{ }} are escaped for `mode`, {{{ }}} are inserted raw. */
export function renderTemplate(src: string, vars: Record<string, unknown>, mode: EscapeMode = 'none'): string {
  const nodes = compiled(src);
  const r = new Renderer(vars, mode);
  r.run(nodes, [{ value: vars, data: {} }]);
  return r.result();
}

// ------------------------------------------------------------------ message variables

/** Variables and helpers shown in the template help (and in docs/notification-channels.md). */
export const TEMPLATE_VARIABLES: Array<{ name: string; description: string }> = [
  { name: 'title', description: 'Message title, e.g. "[CRITICAL] Checkout API p99 latency above 2s"' },
  { name: 'text', description: 'Message body (details, who acknowledged, how long it was down ...)' },
  { name: 'shortText', description: 'SMS and push sized summary' },
  { name: 'severity', description: 'critical, high, warning or info' },
  { name: 'state', description: 'triggered, acknowledged, resolved, down, up, degraded, reminder or test' },
  { name: 'kind', description: 'alert, alert_bundle, alert_status, monitor_status, incident, notice or test' },
  { name: 'url', description: 'Link to the alert, monitor or page in Opsvorn' },
  { name: 'ackUrl', description: 'One-click acknowledge link (open alerts only)' },
  { name: 'resolveUrl', description: 'One-click resolve link (open alerts only)' },
  { name: 'alertId', description: 'Alert number, or null' },
  { name: 'monitorId', description: 'Monitor id, or null' },
  { name: 'dedupKey', description: 'Stable key for the alert or notice (use it to update one ticket or incident)' },
  { name: 'fields', description: 'Fields by name: {{fields.Service}}, {{fields.[Response time]}}' },
  { name: 'fieldList', description: 'Fields as a list: {{#each fieldList}}{{name}}: {{value}}{{/each}}' },
  { name: 'data', description: 'Raw objects (alert, monitor ...) as sent in webhook payloads' },
  { name: 'triggered', description: 'true for new problems (triggered, down, degraded, reminder)' },
  { name: 'acknowledged', description: 'true when someone acknowledged' },
  { name: 'resolved', description: 'true for resolved alerts and recovered monitors' },
  { name: 'reminder', description: 'true for "still down" reminders' },
  { name: 'test', description: 'true for test messages' },
  { name: 'notice', description: 'true for notices (news nobody has to act on)' },
  { name: 'emoji', description: 'State emoji (🔴 🟡 ✅ ...)' },
  { name: 'color', description: 'State color as #rrggbb' },
  { name: 'now', description: 'Send time (ISO 8601)' },
  { name: 'baseUrl', description: 'Your Opsvorn URL' },
];

export const TEMPLATE_HELPERS: Array<{ name: string; description: string }> = [
  { name: '{{#if x}}…{{else if y}}…{{else}}…{{/if}}', description: 'Conditionals; {{#unless x}} negates' },
  { name: '{{#each list}}…{{else}}…{{/each}}', description: 'Loops over lists or objects; {{@index}}, {{@key}}, {{@first}}, {{@last}}' },
  { name: '{{{raw}}}', description: 'Inserts a value without escaping' },
  { name: 'upper, lower, trim', description: '{{upper severity}}' },
  { name: 'truncate', description: '{{truncate text 140}}' },
  { name: 'date', description: '{{date now "YYYY-MM-DD HH:mm"}}, "iso", "unix" or "unixms" (UTC)' },
  { name: 'json', description: '{{json fields}} inserts JSON (pass true to pretty-print)' },
  { name: 'default', description: '{{default fields.Region "global"}}' },
  { name: 'urlencode, replace, join, len, lookup', description: '{{replace title "[" ""}}, {{join list ", "}}' },
  { name: 'eq, ne, gt, lt, and, or, not', description: '{{#if (eq severity "critical")}}…{{/if}}' },
];

/** The variables a channel template can use; documented in docs/notification-channels.md. */
export function templateVars(msg: OutMessage, env: { baseUrl: string; now: Date }): Record<string, unknown> {
  return {
    title: msg.title,
    text: msg.text,
    shortText: msg.shortText,
    severity: msg.severity,
    state: msg.state,
    kind: msg.kind,
    url: msg.url,
    ackUrl: msg.ackUrl ?? '',
    resolveUrl: msg.resolveUrl ?? '',
    alertId: msg.alertId ?? null,
    monitorId: msg.monitorId ?? null,
    dedupKey: dedupOf(msg) ?? '',
    fields: Object.fromEntries(msg.fields.map((f) => [f.name, f.value])),
    fieldList: msg.fields.map((f) => ({ name: f.name, value: f.value })),
    data: msg.data ?? {},
    triggered: ['triggered', 'down', 'reminder', 'degraded'].includes(msg.state),
    acknowledged: msg.state === 'acknowledged',
    resolved: isResolved(msg),
    reminder: msg.state === 'reminder',
    test: msg.state === 'test' && msg.kind === 'test',
    notice: msg.kind === 'notice',
    emoji: emoji(msg),
    color: color(msg),
    now: env.now.toISOString(),
    baseUrl: env.baseUrl,
  };
}

/** Applies a channel's optional title and body templates to the message every provider renders. */
export function applyTemplates(config: Record<string, unknown>, msg: OutMessage, env: { baseUrl: string; now: Date }): OutMessage {
  const titleTpl = s(config.titleTemplate).trim();
  const bodyTpl = s(config.bodyTemplate).trim();
  if (!titleTpl && !bodyTpl) return msg;
  const vars = templateVars(msg, env);
  const out: OutMessage = { ...msg };
  if (titleTpl) out.title = renderTemplate(titleTpl, vars).trim() || msg.title;
  if (bodyTpl) {
    const text = renderTemplate(bodyTpl, vars).trim();
    out.text = text;
    out.shortText = text.slice(0, 640) || msg.shortText;
    out.fields = [];
  }
  return out;
}
