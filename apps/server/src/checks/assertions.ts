import { JSONPath } from 'jsonpath-plus';
import type { Assertion, AssertionResult, Extraction } from '../shared/types';

export interface ResponseContext {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  latencyMs: number;
}

/** Parses "200-299,301,302" into inclusive ranges. */
export function parseStatusRanges(spec: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const part of spec.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(\d{3})(?:\s*-\s*(\d{3}))?$/.exec(p);
    if (!m) throw new Error(`Invalid status range "${p}"`);
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    ranges.push([Math.min(lo, hi), Math.max(lo, hi)]);
  }
  return ranges;
}

export function statusMatches(code: number, spec = '200-299'): boolean {
  return parseStatusRanges(spec).some(([lo, hi]) => code >= lo && code <= hi);
}

export function jsonQuery(json: unknown, path: string): unknown[] {
  const normalized = path.startsWith('$') ? path : `$.${path}`;
  const result = JSONPath({ path: normalized, json: json as object, wrap: true, eval: 'safe' }) as unknown[];
  return Array.isArray(result) ? result : [];
}

function tryParseJson(body: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

function resolveActual(a: Assertion, ctx: ResponseContext, json: () => { ok: boolean; value?: unknown }): { found: boolean; value: unknown } {
  switch (a.source) {
    case 'status':
      return { found: true, value: ctx.statusCode };
    case 'latency':
      return { found: true, value: ctx.latencyMs };
    case 'body':
      return { found: true, value: ctx.body };
    case 'header': {
      const key = (a.property ?? '').toLowerCase();
      const value = ctx.headers[key];
      return { found: value !== undefined, value };
    }
    case 'json': {
      const parsed = json();
      if (!parsed.ok) return { found: false, value: undefined };
      const matches = jsonQuery(parsed.value, a.property || '$');
      return { found: matches.length > 0, value: matches.length === 1 ? matches[0] : matches.length ? matches : undefined };
    }
  }
}

const isNumeric = (v: unknown) => v !== null && v !== '' && typeof v !== 'boolean' && !Number.isNaN(Number(v));
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function compare(op: Assertion['operator'], actual: unknown, found: boolean, target: unknown): boolean {
  switch (op) {
    case 'exists':
      return found && actual !== undefined && actual !== null;
    case 'not_exists':
      return !found || actual === undefined || actual === null;
    case 'eq':
    case 'neq': {
      const equal =
        found && isNumeric(actual) && isNumeric(target) && typeof actual !== 'object'
          ? Number(actual) === Number(target)
          : found && asText(actual) === String(target);
      return op === 'eq' ? equal : !equal;
    }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      if (!found || !isNumeric(actual) || !isNumeric(target)) return false;
      const x = Number(actual);
      const y = Number(target);
      return op === 'lt' ? x < y : op === 'lte' ? x <= y : op === 'gt' ? x > y : x >= y;
    }
    case 'contains':
      return found && asText(actual).includes(String(target ?? ''));
    case 'not_contains':
      return !found || !asText(actual).includes(String(target ?? ''));
    case 'matches':
      try {
        return found && new RegExp(String(target ?? '')).test(asText(actual));
      } catch {
        return false;
      }
  }
}

const OP_LABEL: Record<Assertion['operator'], string> = {
  eq: '=',
  neq: '≠',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  contains: 'contains',
  not_contains: 'does not contain',
  matches: 'matches',
  exists: 'exists',
  not_exists: 'does not exist',
};

export function describeAssertion(a: Assertion): string {
  const subject = a.source === 'header' || a.source === 'json' ? `${a.source} ${a.property ?? ''}`.trim() : a.source;
  const needsTarget = a.operator !== 'exists' && a.operator !== 'not_exists';
  return `${subject} ${OP_LABEL[a.operator]}${needsTarget ? ` ${JSON.stringify(a.target ?? '')}` : ''}`;
}

export function evaluateAssertions(assertions: Assertion[], ctx: ResponseContext): AssertionResult[] {
  let parsed: { ok: boolean; value?: unknown } | undefined;
  const json = () => (parsed ??= tryParseJson(ctx.body));
  return assertions.map((assertion) => {
    const { found, value } = resolveActual(assertion, ctx, json);
    const passed = compare(assertion.operator, value, found, assertion.target);
    const actual = assertion.source === 'body' ? undefined : value;
    const shown = assertion.source === 'body' ? '' : ` (actual: ${found ? truncate(asText(value), 120) : 'missing'})`;
    return { assertion, passed, actual, message: `${describeAssertion(assertion)}${passed ? '' : shown}` };
  });
}

export function extractValues(extractions: Extraction[] | undefined, ctx: ResponseContext): Record<string, string> {
  const out: Record<string, string> = {};
  if (!extractions?.length) return out;
  let parsed: { ok: boolean; value?: unknown } | undefined;
  for (const ex of extractions) {
    let value: unknown;
    if (ex.source === 'status') value = ctx.statusCode;
    else if (ex.source === 'header') value = ctx.headers[(ex.path ?? '').toLowerCase()];
    else if (ex.source === 'json') {
      parsed ??= tryParseJson(ctx.body);
      if (parsed.ok) value = jsonQuery(parsed.value, ex.path || '$')[0];
    } else if (ex.source === 'body_regex' && ex.path) {
      try {
        const m = new RegExp(ex.path).exec(ctx.body);
        value = m ? (m[1] ?? m[0]) : undefined;
      } catch {
        value = undefined;
      }
    }
    if (value !== undefined && value !== null) out[ex.name] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return out;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
