// The JSON condition language shared by built-in declarative rules and custom rules.
//
// A condition is evaluated against a resource document: the resource's normalized config with
// `name`, `region` and `tags` added at the top level. Evaluation returns the outcome plus the
// evidence (concrete paths and actual values) that explains it, so findings can show exactly
// which setting failed.
import { z } from 'zod';
import { CONDITION_OPERATORS, type ConditionOp, type PostureCondition, type PostureEvidence } from '../../shared/posture';

export interface CondEnv {
  /** Reference time for age operators (ms). */
  now: number;
}

export interface CondResult {
  ok: boolean;
  evidence: PostureEvidence[];
}

// ------------------------------------------------------------------------------------ paths

interface Resolved {
  path: string;
  value: unknown;
}

const SEGMENT_RE = /([^.[\]]+)|\[(\*|\d+)\]/g;

export function parsePath(path: string): Array<string | number | '*'> {
  const out: Array<string | number | '*'> = [];
  for (const m of path.matchAll(SEGMENT_RE)) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] === '*') out.push('*');
    else out.push(Number(m[2]));
  }
  return out;
}

const join = (base: string, seg: string | number): string =>
  typeof seg === 'number' ? `${base}[${seg}]` : base ? `${base}.${seg}` : seg;

/** Resolves a path to every concrete location it addresses (`[*]` fans out over arrays). */
export function resolvePath(doc: unknown, path: string): Resolved[] {
  let frontier: Resolved[] = [{ path: '', value: doc }];
  for (const seg of parsePath(path)) {
    const next: Resolved[] = [];
    for (const cur of frontier) {
      const v = cur.value;
      if (seg === '*') {
        if (Array.isArray(v)) v.forEach((el, i) => next.push({ path: join(cur.path, i), value: el }));
        else if (v && typeof v === 'object') for (const [k, el] of Object.entries(v)) next.push({ path: join(cur.path, k), value: el });
        continue;
      }
      if (typeof seg === 'number') {
        next.push({ path: join(cur.path, seg), value: Array.isArray(v) ? v[seg] : undefined });
        continue;
      }
      next.push({ path: join(cur.path, seg), value: v && typeof v === 'object' ? (v as Record<string, unknown>)[seg] : undefined });
    }
    frontier = next;
  }
  return frontier;
}

/** Single-value lookup (first match). */
export function getPath(doc: unknown, path: string): unknown {
  return resolvePath(doc, path)[0]?.value;
}

// ------------------------------------------------------------------------------------ operators

const isEmpty = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === '' ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'string' && b.trim() !== '') return a === Number(b);
  if (typeof b === 'number' && typeof a === 'string' && a.trim() !== '') return b === Number(a);
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN);

function timeOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e11 ? v : v * 1000;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  if (v instanceof Date) return v.getTime();
  return null;
}

const regexCache = new Map<string, RegExp | null>();
function regex(pattern: unknown): RegExp | null {
  if (typeof pattern !== 'string' || pattern.length > 500) return null;
  if (!regexCache.has(pattern)) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    if (regexCache.size > 500) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return regexCache.get(pattern)!;
}

export function applyOp(op: ConditionOp, actual: unknown, expected: unknown, env: CondEnv): boolean {
  switch (op) {
    case 'eq':
      return looseEq(actual, expected);
    case 'ne':
      return !looseEq(actual, expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = num(actual);
      const b = num(expected);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
    case 'in':
      return Array.isArray(expected) && expected.some((e) => looseEq(actual, e));
    case 'not_in':
      return !(Array.isArray(expected) && expected.some((e) => looseEq(actual, e)));
    case 'contains':
    case 'not_contains': {
      let has = false;
      if (Array.isArray(actual)) has = actual.some((e) => looseEq(e, expected));
      else if (typeof actual === 'string') has = typeof expected === 'string' && actual.includes(expected);
      else if (actual && typeof actual === 'object') has = typeof expected === 'string' && expected in (actual as object);
      return op === 'contains' ? has : !has;
    }
    case 'matches': {
      const re = regex(expected);
      return !!re && typeof actual !== 'object' && actual !== undefined && actual !== null && re.test(String(actual).slice(0, 10_000));
    }
    case 'starts_with':
      return typeof actual === 'string' && typeof expected === 'string' && actual.startsWith(expected);
    case 'ends_with':
      return typeof actual === 'string' && typeof expected === 'string' && actual.endsWith(expected);
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'not_exists':
      return actual === undefined || actual === null;
    case 'empty':
      return isEmpty(actual);
    case 'not_empty':
      return !isEmpty(actual);
    case 'older_than_days':
    case 'newer_than_days': {
      const t = timeOf(actual);
      const days = num(expected);
      if (t === null || Number.isNaN(days)) return false;
      const age = (env.now - t) / 86_400_000;
      return op === 'older_than_days' ? age > days : age <= days;
    }
  }
}

const OP_TEXT: Record<ConditionOp, string> = {
  eq: '=',
  ne: '≠',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  in: 'one of',
  not_in: 'not one of',
  contains: 'contains',
  not_contains: 'does not contain',
  matches: 'matches',
  starts_with: 'starts with',
  ends_with: 'ends with',
  exists: 'is set',
  not_exists: 'is not set',
  empty: 'is empty',
  not_empty: 'is not empty',
  older_than_days: 'older than (days)',
  newer_than_days: 'within (days)',
};

const UNARY = new Set<ConditionOp>(['exists', 'not_exists', 'empty', 'not_empty']);

export function describeOp(op: ConditionOp, value: unknown): string {
  if (UNARY.has(op)) return OP_TEXT[op];
  return `${OP_TEXT[op]} ${typeof value === 'string' ? value : JSON.stringify(value)}`;
}

function compact(v: unknown): unknown {
  if (typeof v === 'string' && v.length > 300) return `${v.slice(0, 300)}…`;
  if (v && typeof v === 'object') {
    const s = JSON.stringify(v);
    if (s.length > 600) return `${s.slice(0, 600)}…`;
  }
  return v;
}

// ------------------------------------------------------------------------------------ evaluation

const prefixed = (prefix: string, ev: PostureEvidence[]): PostureEvidence[] =>
  ev.map((e) => ({ ...e, path: e.path ? (e.path.startsWith('[') ? `${prefix}${e.path}` : `${prefix}.${e.path}`) : prefix }));

export function evaluate(cond: PostureCondition, doc: unknown, env: CondEnv): CondResult {
  if ('all' in cond) {
    const results = cond.all.map((c) => evaluate(c, doc, env));
    const ok = results.every((r) => r.ok);
    // A passing `all` keeps its children's evidence so `none: [{all: …}]` can show what matched.
    return { ok, evidence: (ok ? results : results.filter((r) => !r.ok)).flatMap((r) => r.evidence) };
  }
  if ('any' in cond) {
    const results = cond.any.map((c) => evaluate(c, doc, env));
    const ok = results.some((r) => r.ok);
    return { ok, evidence: (ok ? results.filter((r) => r.ok) : results).flatMap((r) => r.evidence) };
  }
  if ('none' in cond) {
    const results = cond.none.map((c) => evaluate(c, doc, env));
    const hits = results.filter((r) => r.ok);
    return {
      ok: hits.length === 0,
      evidence: hits.flatMap((r) => r.evidence.map((e) => ({ ...e, expected: e.expected ? `not (${e.expected})` : 'not matching' }))),
    };
  }
  if ('some' in cond || 'every' in cond) {
    const resolved = resolvePath(doc, cond.path);
    const elements: Resolved[] = [];
    for (const r of resolved) {
      if (Array.isArray(r.value)) r.value.forEach((el, i) => elements.push({ path: `${r.path}[${i}]`, value: el }));
    }
    if ('some' in cond) {
      const matching = elements.map((el) => ({ el, res: evaluate(cond.some, el.value, env) })).filter((x) => x.res.ok);
      if (!matching.length)
        return { ok: false, evidence: [{ path: cond.path, actual: `${elements.length} element(s), none matching`, expected: 'at least one matching element' }] };
      return {
        ok: true,
        evidence: matching.slice(0, 20).flatMap((m) => {
          const ev = m.res.evidence.length ? m.res.evidence : [{ path: '', actual: compact(m.el.value), expected: 'matching element' }];
          return prefixed(m.el.path, ev);
        }),
      };
    }
    const failing = elements.map((el) => ({ el, res: evaluate(cond.every, el.value, env) })).filter((x) => !x.res.ok);
    return {
      ok: failing.length === 0,
      evidence: failing.slice(0, 20).flatMap((f) => {
        const ev = f.res.evidence.length ? f.res.evidence : [{ path: '', actual: compact(f.el.value), expected: 'element to match' }];
        return prefixed(f.el.path, ev);
      }),
    };
  }
  const resolved = resolvePath(doc, cond.path);
  const values = resolved.length ? resolved : [{ path: cond.path, value: undefined }];
  const hits = values.filter((r) => applyOp(cond.op, r.value, cond.value, env));
  const ok = hits.length > 0;
  const shown = ok ? hits : values;
  return {
    ok,
    evidence: shown.slice(0, 20).map((r) => ({ path: r.path || cond.path, actual: compact(r.value ?? null), expected: describeOp(cond.op, cond.value) })),
  };
}

// ------------------------------------------------------------------------------------ validation

const leaf = z.object({
  path: z.string().min(1).max(300),
  op: z.enum(CONDITION_OPERATORS),
  value: z.unknown().optional(),
});

export const conditionSchema: z.ZodType<PostureCondition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).min(1).max(50) }).strict(),
    z.object({ any: z.array(conditionSchema).min(1).max(50) }).strict(),
    z.object({ none: z.array(conditionSchema).min(1).max(50) }).strict(),
    z.object({ path: z.string().min(1).max(300), some: conditionSchema }).strict(),
    z.object({ path: z.string().min(1).max(300), every: conditionSchema }).strict(),
    leaf.strict(),
  ]),
) as z.ZodType<PostureCondition>;

/** Structural limits and operator-specific checks beyond the zod shape. Returns an error or null. */
export function conditionProblem(cond: PostureCondition, depth = 0): string | null {
  if (depth > 8) return 'conditions may nest at most 8 levels deep';
  let nodes = 0;
  const walk = (c: PostureCondition, d: number): string | null => {
    nodes += 1;
    if (nodes > 200) return 'conditions may have at most 200 nodes';
    if (d > 8) return 'conditions may nest at most 8 levels deep';
    if ('all' in c) return c.all.reduce<string | null>((err, x) => err ?? walk(x, d + 1), null);
    if ('any' in c) return c.any.reduce<string | null>((err, x) => err ?? walk(x, d + 1), null);
    if ('none' in c) return c.none.reduce<string | null>((err, x) => err ?? walk(x, d + 1), null);
    if ('some' in c) return walk(c.some, d + 1);
    if ('every' in c) return walk(c.every, d + 1);
    if (!parsePath(c.path).length) return `invalid path "${c.path}"`;
    if (c.op === 'matches' && !regex(c.value)) return `invalid regular expression for "${c.path}"`;
    if ((c.op === 'in' || c.op === 'not_in') && !Array.isArray(c.value)) return `"${c.op}" needs an array value at "${c.path}"`;
    if ((c.op === 'older_than_days' || c.op === 'newer_than_days' || ['gt', 'gte', 'lt', 'lte'].includes(c.op)) && Number.isNaN(num(c.value)))
      return `"${c.op}" needs a number at "${c.path}"`;
    if (!UNARY.has(c.op) && c.value === undefined) return `"${c.op}" needs a value at "${c.path}"`;
    return null;
  };
  return walk(cond, depth);
}

/** Paths referenced by a condition (for docs and the rule editor). */
export function conditionPaths(cond: PostureCondition): string[] {
  if ('all' in cond) return cond.all.flatMap(conditionPaths);
  if ('any' in cond) return cond.any.flatMap(conditionPaths);
  if ('none' in cond) return cond.none.flatMap(conditionPaths);
  if ('some' in cond) return [cond.path, ...conditionPaths(cond.some).map((p) => `${cond.path}[*].${p}`)];
  if ('every' in cond) return [cond.path, ...conditionPaths(cond.every).map((p) => `${cond.path}[*].${p}`)];
  return [cond.path];
}
