// Grok-style parsing: regular expressions with named, reusable patterns. A rule such as
//   %{IPORHOST:network.client.ip} - %{NOTSPACE:user} \[%{HTTPDATE:date}\] %{INT:http.status_code:int}
// expands every %{NAME} from the pattern library (shared/logs.ts GROK_PATTERNS, plus per-processor
// extras) and turns %{NAME:attribute} into a capture stored at that attribute path, optionally
// converted with :int, :float, :bool or :json. Plain named groups (?<name>…) are captured too.
import { GROK_PATTERNS } from '../../shared/logs';

export type GrokCast = 'int' | 'float' | 'bool' | 'json' | 'string';

interface Capture {
  group: string;
  path: string;
  cast: GrokCast;
}

export interface GrokRule {
  source: string;
  re: RegExp;
  captures: Capture[];
}

export class GrokError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrokError';
  }
}

const TOKEN = /%\{([A-Za-z_][A-Za-z0-9_]*)(?::([^:}]+))?(?::(int|integer|float|number|bool|boolean|json|string))?\}/g;
const MAX_EXPANDED = 64 * 1024;
const GROUP_PREFIX = 'g__';

const CASTS: Record<string, GrokCast> = {
  int: 'int',
  integer: 'int',
  float: 'float',
  number: 'float',
  bool: 'bool',
  boolean: 'bool',
  json: 'json',
  string: 'string',
};

/** Compiles one rule. Throws GrokError for unknown patterns, cycles or invalid regular expressions. */
export function compileGrokRule(rule: string, opts: { patterns?: Record<string, string>; partial?: boolean } = {}): GrokRule {
  const library = opts.patterns ?? {};
  const captures: Capture[] = [];
  let groups = 0;

  const expand = (pattern: string, stack: string[]): string =>
    pattern.replace(TOKEN, (_m, name: string, attr: string | undefined, cast: string | undefined) => {
      const def = Object.prototype.hasOwnProperty.call(library, name)
        ? library[name]
        : Object.prototype.hasOwnProperty.call(GROK_PATTERNS, name)
          ? GROK_PATTERNS[name]
          : undefined;
      if (def === undefined) throw new GrokError(`Unknown grok pattern %{${name}}`);
      if (stack.includes(name)) throw new GrokError(`Grok pattern %{${name}} refers to itself`);
      if (stack.length > 24) throw new GrokError('Grok patterns are nested too deeply');
      const inner = expand(def, [...stack, name]);
      const path = attr?.trim();
      if (!path) return `(?:${inner})`;
      const group = `${GROUP_PREFIX}${groups++}`;
      captures.push({ group, path: path.startsWith('@') ? path.slice(1) : path, cast: CASTS[cast ?? 'string'] ?? 'string' });
      return `(?<${group}>${inner})`;
    });

  let body = expand(rule, []);
  if (body.length > MAX_EXPANDED) throw new GrokError('Grok rule is too long once expanded');
  // Python-style named groups are accepted too.
  body = body.replace(/\(\?P</g, '(?<');
  let re: RegExp;
  try {
    re = new RegExp(opts.partial ? body : `^(?:${body})$`, 's');
  } catch (err) {
    throw new GrokError(`Invalid grok rule: ${(err as Error).message.replace(/^Invalid regular expression: /, '')}`);
  }
  // User-written named groups become attributes as well ("__" stands for ".").
  for (const m of body.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)) {
    const name = m[1]!;
    if (name.startsWith(GROUP_PREFIX)) continue;
    captures.push({ group: name, path: name.replace(/__/g, '.'), cast: 'string' });
  }
  return { source: rule, re, captures };
}

export function castGrokValue(value: string, cast: GrokCast): unknown {
  switch (cast) {
    case 'int': {
      const n = /^\s*[+-]?\d+\s*$/.test(value) ? Number.parseInt(value, 10) : Math.trunc(Number(value));
      return Number.isFinite(n) && value.trim() !== '' ? n : value;
    }
    case 'float': {
      const n = Number(value);
      return Number.isFinite(n) && value.trim() !== '' ? n : value;
    }
    case 'bool': {
      const v = value.trim().toLowerCase();
      if (v === 'true' || v === 'yes' || v === 'on' || v === '1') return true;
      if (v === 'false' || v === 'no' || v === 'off' || v === '0') return false;
      return value;
    }
    case 'json':
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    case 'string':
      return value;
  }
}

/**
 * Tries the rules in order and returns the extracted [path, value] pairs of the first rule that
 * matches (optional groups that did not participate are omitted), or null when none matches.
 */
export function matchGrok(rules: GrokRule[], value: string): Array<[string, unknown]> | null {
  for (const rule of rules) {
    const m = rule.re.exec(value);
    if (!m) continue;
    const out: Array<[string, unknown]> = [];
    const seen = new Set<string>();
    for (const c of rule.captures) {
      const raw = m.groups?.[c.group];
      if (raw === undefined || seen.has(c.path)) continue;
      seen.add(c.path);
      out.push([c.path, castGrokValue(raw, c.cast)]);
    }
    return out;
  }
  return null;
}
