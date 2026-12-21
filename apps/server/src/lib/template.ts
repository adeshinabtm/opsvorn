import crypto from 'node:crypto';

const BUILTINS: Record<string, () => string> = {
  $timestamp: () => String(Date.now()),
  $isoTimestamp: () => new Date().toISOString(),
  $uuid: () => crypto.randomUUID(),
  $randomInt: () => String(crypto.randomInt(0, 1_000_000)),
};

/** Template functions called as `{{ name(arg, …) }}`; quotes around arguments are optional. */
export type TemplateFunctions = Record<string, (args: string[]) => string>;

const DIGITS = '0123456789';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randomFrom(alphabet: string, n: string | undefined): string {
  const len = Math.min(Math.max(Number(n) || 8, 1), 256);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[crypto.randomInt(0, alphabet.length)];
  return out;
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** Parses offsets such as `+1d`, `-10m`, `90s` or `0` into milliseconds. */
export function parseOffset(raw: string | undefined): number {
  const text = (raw ?? '').trim();
  if (!text) return 0;
  const m = /^([+-])?\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/.exec(text);
  if (!m) throw new Error(`Invalid offset "${text}"`);
  const value = Number(m[2]) * UNIT_MS[m[3] ?? 's']!;
  return m[1] === '-' ? -value : value;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Formats a date with YYYY, MM, DD, HH, mm, ss and SSS tokens (UTC), or `iso` / `unix`. */
export function formatDate(date: Date, format = 'YYYY-MM-DD'): string {
  if (format === 'iso') return date.toISOString();
  if (format === 'unix') return String(Math.floor(date.getTime() / 1000));
  return format.replace(/YYYY|MM|DD|HH|mm|ss|SSS/g, (token) => {
    switch (token) {
      case 'YYYY':
        return String(date.getUTCFullYear());
      case 'MM':
        return pad(date.getUTCMonth() + 1);
      case 'DD':
        return pad(date.getUTCDate());
      case 'HH':
        return pad(date.getUTCHours());
      case 'mm':
        return pad(date.getUTCMinutes());
      case 'ss':
        return pad(date.getUTCSeconds());
      default:
        return pad(date.getUTCMilliseconds(), 3);
    }
  });
}

/** Generators available in every template (see TEMPLATE_HELPERS in shared/synthetics.ts). */
const GENERATORS: TemplateFunctions = {
  numeric: ([n]) => randomFrom(DIGITS, n),
  alphabetic: ([n]) => randomFrom(LETTERS, n),
  alphanumeric: ([n]) => randomFrom(LETTERS + DIGITS, n),
  uuid: () => crypto.randomUUID(),
  date: ([offset, format]) => formatDate(new Date(Date.now() + parseOffset(offset)), format || 'YYYY-MM-DD'),
  timestamp: ([offset, unit]) => {
    const ms = Date.now() + parseOffset(offset);
    return unit === 'ms' ? String(Math.round(ms)) : String(Math.floor(ms / 1000));
  },
};

function splitArgs(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(',').map((a) => a.trim().replace(/^(['"])(.*)\1$/, '$2'));
}

const TEMPLATE_RE = /\{\{\s*([$\w.-]+)\s*(?:\(([^(){}]*)\))?\s*\}\}/g;

/**
 * Replaces `{{name}}` placeholders with variables or built-ins, and `{{ fn(args) }}` with generator
 * (or caller-supplied) functions; unknown names are left untouched.
 */
export function interpolate(input: string, vars: Record<string, string> = {}, fns?: TemplateFunctions): string {
  return input.replace(TEMPLATE_RE, (match, name: string, args: string | undefined) => {
    if (args !== undefined) {
      const fn = fns && Object.hasOwn(fns, name) ? fns[name] : Object.hasOwn(GENERATORS, name) ? GENERATORS[name] : undefined;
      if (!fn) return match;
      try {
        return fn(splitArgs(args));
      } catch {
        return match;
      }
    }
    if (Object.hasOwn(BUILTINS, name)) return BUILTINS[name]!();
    if (Object.hasOwn(vars, name)) return vars[name]!;
    if (name === 'uuid') return crypto.randomUUID();
    return match;
  });
}

export function interpolateRecord(record: Record<string, string> | undefined, vars: Record<string, string>, fns?: TemplateFunctions) {
  if (!record) return undefined;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, interpolate(String(v), vars, fns)]));
}
