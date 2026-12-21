// {{variable}} templates in load test URLs, headers and bodies. Templates compile once per step and
// render per request. Lookup order: values extracted earlier in the iteration, the data row, the
// test's variables, then secrets.NAME and the built-ins (__VU, __ITER, __SCENARIO, __LOCATION).
// Functions: {{$uuid}}, {{$randomInt(1,100)}}, {{$randomString(8)}}, {{$randomItem(a,b,c)}},
// {{$timestamp}}, {{$timestampMs}}, {{$isoTimestamp}}, {{$vu}}, {{$iter}}. The "$" is optional
// ({{uuid}}, {{randomInt(1,100)}}): a bare name is a variable first and a function otherwise.
import crypto from 'node:crypto';

export interface TemplateScope {
  vars: Record<string, string>;
  row: Record<string, string> | null;
  test: Record<string, string>;
  secrets: Record<string, string>;
  vu: number;
  iter: number;
  scenario: string;
  location: string;
  /** Called once per unknown name. */
  missing?(name: string): void;
}

type Part = string | ((scope: TemplateScope) => string);

export type Template = (scope: TemplateScope) => string;

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function splitArgs(text: string): string[] {
  return text
    .split(',')
    .map((a) => a.trim().replace(/^(['"])(.*)\1$/, '$2'))
    .filter((a, i, all) => a !== '' || all.length > 1);
}

function fn(name: string, args: string[]): ((scope: TemplateScope) => string) | null {
  switch (name) {
    case 'uuid':
      return () => crypto.randomUUID();
    case 'randomInt': {
      const lo = Math.ceil(Number(args[0] ?? 0));
      const hi = Math.floor(Number(args[1] ?? 1_000_000));
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
      return () => String(lo + Math.floor(Math.random() * (Math.max(lo, hi) - lo + 1)));
    }
    case 'randomString': {
      const n = Math.min(1024, Math.max(1, Math.floor(Number(args[0] ?? 8)) || 8));
      return () => {
        let s = '';
        for (let i = 0; i < n; i++) s += ALNUM[Math.floor(Math.random() * ALNUM.length)];
        return s;
      };
    }
    case 'randomItem':
      return args.length ? () => args[Math.floor(Math.random() * args.length)]! : null;
    case 'timestamp':
      return () => String(Math.floor(Date.now() / 1000));
    case 'timestampMs':
      return () => String(Date.now());
    case 'isoTimestamp':
      return () => new Date().toISOString();
    case 'vu':
      return (s) => String(s.vu);
    case 'iter':
      return (s) => String(s.iter);
    default:
      return null;
  }
}

function lookup(name: string): (scope: TemplateScope) => string {
  if (name.startsWith('secrets.')) {
    const key = name.slice('secrets.'.length);
    return (s) => {
      const v = s.secrets[key];
      if (v === undefined) s.missing?.(name);
      return v ?? '';
    };
  }
  switch (name) {
    case '__VU':
      return (s) => String(s.vu);
    case '__ITER':
      return (s) => String(s.iter);
    case '__SCENARIO':
      return (s) => s.scenario;
    case '__LOCATION':
      return (s) => s.location;
  }
  const builtin = BARE_FUNCTIONS.has(name) ? fn(name, []) : null;
  return (s) => {
    const v = s.vars[name] ?? s.row?.[name] ?? s.test[name];
    if (v !== undefined) return v;
    if (builtin) return builtin(s);
    s.missing?.(name);
    return '';
  };
}

/** Functions that may be written without "$" and without arguments. */
const BARE_FUNCTIONS = new Set(['uuid', 'randomInt', 'randomString', 'timestamp', 'timestampMs', 'isoTimestamp', 'vu', 'iter']);
const BARE_CALL = /^([A-Za-z]+)\s*\((.*)\)$/;

/** Compiles a template; throws for unknown $functions. */
export function compileTemplate(text: string | undefined | null): Template {
  const src = text ?? '';
  if (!src.includes('{{')) return () => src;
  const parts: Part[] = [];
  let last = 0;
  for (const m of src.matchAll(TOKEN)) {
    if (m.index! > last) parts.push(src.slice(last, m.index));
    const expr = m[1]!;
    const bare = expr.startsWith('$') ? null : BARE_CALL.exec(expr);
    if (expr.startsWith('$') || bare) {
      const call = bare ?? /^\$([A-Za-z]+)\s*(?:\((.*)\))?$/.exec(expr);
      const f = call ? fn(call[1]!, call[2] !== undefined ? splitArgs(call[2]) : []) : null;
      if (!f) throw new Error(`Unknown template function {{${expr}}}`);
      parts.push(f);
    } else {
      parts.push(lookup(expr));
    }
    last = m.index! + m[0].length;
  }
  if (last < src.length) parts.push(src.slice(last));
  if (parts.length === 1 && typeof parts[0] === 'string') {
    const only = parts[0];
    return () => only;
  }
  return (scope) => {
    let out = '';
    for (const p of parts) out += typeof p === 'string' ? p : p(scope);
    return out;
  };
}

/** The variable names a template reads (not $functions or built-ins). */
export function templateNames(text: string | undefined | null): string[] {
  const names = new Set<string>();
  for (const m of (text ?? '').matchAll(TOKEN)) {
    const expr = m[1]!;
    if (!expr.startsWith('$') && !expr.startsWith('__') && !BARE_FUNCTIONS.has(expr) && !BARE_CALL.test(expr)) names.add(expr);
  }
  return [...names];
}

/** Renders once with plain values (used for static checks like the allowlist). */
export function renderStatic(text: string, vars: Record<string, string>): string {
  return (text ?? '').replace(TOKEN, (whole, expr: string) => (expr.startsWith('$') ? whole : (vars[expr] ?? whole)));
}
