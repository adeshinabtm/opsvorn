// Feature flags: the model, its validation and the evaluator, shared by the server (OFREP, the
// simulator), the web editor and, mirrored in plain JavaScript, the SDK (flags/sdk/opsvorn-flags.js,
// kept in lockstep by test/flags-unit.test.ts). Keep this file free of Node-only imports.

export const FLAG_TYPES = ['boolean', 'string', 'number', 'json'] as const;
export type FlagType = (typeof FLAG_TYPES)[number];

/** Rollout weights are in thousandths of a percent: 100000 is everyone. */
export const ROLLOUT_SCALE = 100_000;

export const FLAG_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const VARIATION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SEGMENT_KEY_RE = FLAG_KEY_RE;
export const ENV_KEY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Words used by the API's own paths (/api/v1/flags/segments…), so they cannot be flag keys. */
export const RESERVED_FLAG_KEYS = ['segments', 'sdk-keys', 'environments', 'changes', 'rollouts', 'experiments', 'code-refs', 'overview', 'hygiene', 'new'];

export const LIMITS = {
  variations: 20,
  rules: 100,
  conditions: 30,
  conditionValues: 1000,
  targetValues: 10_000,
  segmentValues: 10_000,
  prerequisites: 10,
  regexLength: 500,
  /** Longer attribute values are cut before regex and text operators run. */
  matchInputLength: 4096,
} as const;

export interface FlagVariation {
  key: string;
  value: unknown;
  name?: string;
  description?: string;
}

export const CONDITION_OPS = [
  'in',
  'contains',
  'starts_with',
  'ends_with',
  'matches',
  'lt',
  'lte',
  'gt',
  'gte',
  'semver_eq',
  'semver_lt',
  'semver_lte',
  'semver_gt',
  'semver_gte',
  'before',
  'after',
  'in_segment',
  'exists',
] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export const CONDITION_OP_LABELS: Record<ConditionOp, string> = {
  in: 'is one of',
  contains: 'contains',
  starts_with: 'starts with',
  ends_with: 'ends with',
  matches: 'matches regex',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  semver_eq: 'semver =',
  semver_lt: 'semver <',
  semver_lte: 'semver ≤',
  semver_gt: 'semver >',
  semver_gte: 'semver ≥',
  before: 'is before',
  after: 'is after',
  in_segment: 'is in segment',
  exists: 'is set',
};

export interface FlagCondition {
  /** Context attribute; dotted paths reach nested objects ("user.plan"). "targetingKey" (or "key") is the unit. */
  attribute: string;
  op: ConditionOp;
  values: string[];
  negate?: boolean;
}

export interface RolloutWeight {
  variation: string;
  /** 0–100000 (thousandths of a percent); the weights of a rollout add up to 100000. */
  weight: number;
}

export interface FlagRollout {
  /** Attribute hashed into a bucket; defaults to the targeting key. */
  bucketBy?: string;
  weights: RolloutWeight[];
}

/** What a rule (or the default rule) serves: one variation, or a sticky percentage split. */
export interface FlagServe {
  variation?: string;
  rollout?: FlagRollout;
}

export interface FlagRule {
  id: string;
  name?: string;
  /** All must match. */
  conditions: FlagCondition[];
  serve: FlagServe;
}

export interface FlagTarget {
  variation: string;
  /** Targeting keys served this variation before any rule runs. */
  values: string[];
}

export interface FlagPrerequisite {
  flagKey: string;
  /** The prerequisite flag must be on and serve one of these. */
  variations: string[];
}

/** One environment's state of a flag. */
export interface FlagEnvConfig {
  enabled: boolean;
  offVariation: string;
  /** The default rule, served when no target or rule matches. */
  fallthrough: FlagServe;
  rules: FlagRule[];
  targets: FlagTarget[];
  prerequisites: FlagPrerequisite[];
}

/** A flag compiled for one environment, as evaluated by the server and by SDKs. */
export interface FlagDefinition extends FlagEnvConfig {
  key: string;
  type: FlagType;
  salt: string;
  version: number;
  variations: FlagVariation[];
  clientSide: boolean;
}

export interface SegmentRule {
  id: string;
  conditions: FlagCondition[];
}

export interface SegmentDefinition {
  key: string;
  /** Always in the segment (wins over `excluded`). */
  included: string[];
  /** Never in the segment, even when a rule matches. */
  excluded: string[];
  /** A context is in the segment when any rule matches (conditions within a rule are ANDed). */
  rules: SegmentRule[];
}

/** Everything an SDK needs to evaluate locally: GET /flags/v1/config. */
export interface FlagsSnapshot {
  flags: Record<string, FlagDefinition>;
  segments: Record<string, SegmentDefinition>;
}

export interface FlagsConfigDocument extends FlagsSnapshot {
  environment: string;
  revision: number;
  generatedAt: string;
}

export type EvalContext = Record<string, unknown>;

/** OpenFeature resolution reasons, plus PREREQUISITE_FAILED (the off variation is served). */
export const EVAL_REASONS = ['TARGETING_MATCH', 'SPLIT', 'DEFAULT', 'DISABLED', 'PREREQUISITE_FAILED', 'ERROR'] as const;
export type EvalReason = (typeof EVAL_REASONS)[number];

export const EVAL_ERROR_CODES = ['FLAG_NOT_FOUND', 'TYPE_MISMATCH', 'TARGETING_KEY_MISSING', 'PARSE_ERROR', 'INVALID_CONTEXT', 'GENERAL'] as const;
export type EvalErrorCode = (typeof EVAL_ERROR_CODES)[number];

export interface EvalResult {
  key: string;
  /** Undefined when the evaluation failed (the caller's default applies). */
  value: unknown;
  variant?: string;
  reason: EvalReason;
  errorCode?: EvalErrorCode;
  errorDetails?: string;
  ruleId?: string;
  ruleIndex?: number;
  version?: number;
  /** 0–99999 when a percentage rollout bucketed the context. */
  bucket?: number;
}

export interface ExplainCondition {
  attribute: string;
  op: ConditionOp;
  values: string[];
  negate: boolean;
  actual: unknown;
  matched: boolean;
}

export interface ExplainStep {
  kind: 'disabled' | 'prerequisite' | 'target' | 'rule' | 'fallthrough' | 'split' | 'error';
  label: string;
  matched: boolean;
  detail?: string;
  ruleId?: string;
  conditions?: ExplainCondition[];
}

// ------------------------------------------------------------------------------------- hashing

/**
 * 32-bit FNV-1a over the UTF-8 bytes of `input`, finished with the MurmurHash3 fmix32 avalanche so
 * nearby inputs ("user-1", "user-2") spread evenly. Lone surrogates are encoded as three bytes.
 */
export function flagHash(input: string): number {
  let h = 0x811c9dc5;
  const add = (b: number) => {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  };
  for (let i = 0; i < input.length; i++) {
    let c = input.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < input.length) {
      const d = input.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) add(c);
    else if (c < 0x800) {
      add(0xc0 | (c >> 6));
      add(0x80 | (c & 63));
    } else if (c < 0x10000) {
      add(0xe0 | (c >> 12));
      add(0x80 | ((c >> 6) & 63));
      add(0x80 | (c & 63));
    } else {
      add(0xf0 | (c >> 18));
      add(0x80 | ((c >> 12) & 63));
      add(0x80 | ((c >> 6) & 63));
      add(0x80 | (c & 63));
    }
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Sticky bucket 0–99999 for a unit: the same flag, salt and unit always land in the same bucket. */
export function flagBucket(flagKey: string, salt: string, unit: string): number {
  return Math.floor((flagHash(`${flagKey}.${salt}.${unit}`) / 4294967296) * ROLLOUT_SCALE);
}

// -------------------------------------------------------------------------------------- semver

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: Array<string | number>;
}

const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parses "1.2.3", "v1.2", "2" and "1.0.0-rc.1+build"; missing minor/patch parts are 0. */
export function parseSemver(input: string): Semver | null {
  const m = SEMVER_RE.exec(input.trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  if (pre.some((p) => p === '')) return null;
  return { major: Number(m[1]), minor: Number(m[2] ?? 0), patch: Number(m[3] ?? 0), pre };
}

/** Semantic Versioning 2.0 precedence: -1, 0 or 1. */
export function compareSemver(a: Semver, b: Semver): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// ------------------------------------------------------------------------------------ matching

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** The unit being evaluated: `targetingKey`, or `key` for LaunchDarkly-style contexts. */
export function targetingKeyOf(ctx: EvalContext): string | undefined {
  const v = ctx.targetingKey ?? ctx.key;
  if (typeof v === 'string') return v === '' ? undefined : v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/** Reads an attribute: an exact key first, then a dotted path into nested objects. */
export function contextValue(ctx: EvalContext, attribute: string): unknown {
  if (attribute === 'targetingKey' || attribute === 'key') return targetingKeyOf(ctx);
  if (hasOwn(ctx, attribute)) return ctx[attribute];
  if (!attribute.includes('.')) return undefined;
  let cur: unknown = ctx;
  for (const part of attribute.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function scalarText(v: unknown): string | null {
  if (typeof v === 'string') return v.length > LIMITS.matchInputLength ? v.slice(0, LIMITS.matchInputLength) : v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v === 'boolean') return String(v);
  return null;
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Epoch milliseconds from a number (ms) or a date string. */
function toTime(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    if (/^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const regexCache = new Map<string, RegExp | null>();

export function compileFlagRegex(pattern: string): RegExp | null {
  if (regexCache.has(pattern)) return regexCache.get(pattern) ?? null;
  let re: RegExp | null = null;
  if (pattern.length <= LIMITS.regexLength) {
    try {
      re = new RegExp(pattern);
    } catch {
      re = null;
    }
  }
  if (regexCache.size >= 1000) regexCache.clear();
  regexCache.set(pattern, re);
  return re;
}

function matchOne(op: ConditionOp, v: unknown, values: string[]): boolean {
  switch (op) {
    case 'in': {
      const s = scalarText(v);
      return s !== null && values.includes(s);
    }
    case 'contains':
    case 'starts_with':
    case 'ends_with': {
      const s = scalarText(v);
      if (s === null) return false;
      return values.some((x) => (op === 'contains' ? s.includes(x) : op === 'starts_with' ? s.startsWith(x) : s.endsWith(x)));
    }
    case 'matches': {
      const s = scalarText(v);
      return s !== null && values.some((x) => compileFlagRegex(x)?.test(s) === true);
    }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const n = toNumber(v);
      if (n === null) return false;
      return values.some((x) => {
        const y = toNumber(x);
        if (y === null) return false;
        return op === 'lt' ? n < y : op === 'lte' ? n <= y : op === 'gt' ? n > y : n >= y;
      });
    }
    case 'semver_eq':
    case 'semver_lt':
    case 'semver_lte':
    case 'semver_gt':
    case 'semver_gte': {
      const s = scalarText(v);
      const a = s === null ? null : parseSemver(s);
      if (!a) return false;
      return values.some((x) => {
        const b = parseSemver(x);
        if (!b) return false;
        const c = compareSemver(a, b);
        return op === 'semver_eq' ? c === 0 : op === 'semver_lt' ? c < 0 : op === 'semver_lte' ? c <= 0 : op === 'semver_gt' ? c > 0 : c >= 0;
      });
    }
    case 'before':
    case 'after': {
      const t = toTime(v);
      if (t === null) return false;
      return values.some((x) => {
        const y = toTime(x);
        return y !== null && (op === 'before' ? t < y : t > y);
      });
    }
    default:
      return false;
  }
}

const MAX_DEPTH = 10;

/**
 * Whether a condition holds. A missing attribute never matches (even negated), except for
 * "is set", whose negation matches it. Array attributes match when any element does.
 */
export function matchCondition(snap: FlagsSnapshot, cond: FlagCondition, ctx: EvalContext, depth = 0): boolean {
  if (cond.op === 'in_segment') {
    const r = cond.values.some((k) => segmentContains(snap, k, ctx, depth + 1));
    return cond.negate ? !r : r;
  }
  const actual = contextValue(ctx, cond.attribute);
  if (cond.op === 'exists') {
    const r = actual !== undefined && actual !== null;
    return cond.negate ? !r : r;
  }
  if (actual === undefined || actual === null) return false;
  const list = Array.isArray(actual) ? actual : [actual];
  const r = list.some((v) => matchOne(cond.op, v, cond.values));
  return cond.negate ? !r : r;
}

export function segmentContains(snap: FlagsSnapshot, key: string, ctx: EvalContext, depth = 0): boolean {
  const seg = hasOwn(snap.segments, key) ? snap.segments[key] : undefined;
  if (!seg || depth > MAX_DEPTH) return false;
  const unit = targetingKeyOf(ctx);
  if (unit !== undefined && seg.included.includes(unit)) return true;
  if (unit !== undefined && seg.excluded.includes(unit)) return false;
  return seg.rules.some((r) => r.conditions.length > 0 && r.conditions.every((c) => matchCondition(snap, c, ctx, depth)));
}

// ------------------------------------------------------------------------------------ evaluate

function variationValue(flag: FlagDefinition, key: string | undefined): { ok: boolean; value: unknown } {
  const v = flag.variations.find((x) => x.key === key);
  return v ? { ok: true, value: v.value } : { ok: false, value: undefined };
}

function errorResult(key: string, code: EvalErrorCode, details: string, version?: number): EvalResult {
  return { key, value: undefined, reason: 'ERROR', errorCode: code, errorDetails: details, ...(version !== undefined ? { version } : {}) };
}

/** The variation a single-weight (100%) rollout serves, so it needs no bucketing. */
function wholeRollout(rollout: FlagRollout): string | null {
  const full = rollout.weights.find((w) => w.weight >= ROLLOUT_SCALE);
  return full ? full.variation : null;
}

function serve(
  flag: FlagDefinition,
  s: FlagServe,
  ctx: EvalContext,
  reason: 'TARGETING_MATCH' | 'DEFAULT',
  extra: Pick<EvalResult, 'ruleId' | 'ruleIndex'>,
  trace: ExplainStep[] | null,
): EvalResult {
  let variant = s.variation;
  let bucket: number | undefined;
  let finalReason: EvalReason = reason;
  if (variant === undefined && s.rollout) {
    const whole = wholeRollout(s.rollout);
    if (whole !== null) variant = whole;
    else {
      const attr = s.rollout.bucketBy || 'targetingKey';
      const raw = contextValue(ctx, attr);
      const unit = typeof raw === 'string' && raw !== '' ? raw : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : undefined;
      if (unit === undefined) {
        trace?.push({ kind: 'error', label: `No "${attr}" to bucket by`, matched: false });
        return errorResult(flag.key, 'TARGETING_KEY_MISSING', `The context has no "${attr}" for the percentage rollout`, flag.version);
      }
      bucket = flagBucket(flag.key, flag.salt, unit);
      let sum = 0;
      for (const w of s.rollout.weights) {
        sum += w.weight;
        if (bucket < sum) {
          variant = w.variation;
          break;
        }
      }
      // Weights that add up to less than 100% leave the top buckets to the last variation.
      if (variant === undefined) variant = s.rollout.weights[s.rollout.weights.length - 1]?.variation;
      finalReason = 'SPLIT';
      trace?.push({ kind: 'split', label: `Bucket ${(bucket / 1000).toFixed(3)}% by ${attr}`, matched: true, detail: `→ ${variant ?? '?'}` });
    }
  }
  const v = variationValue(flag, variant);
  if (!v.ok) return errorResult(flag.key, 'GENERAL', `Unknown variation "${variant ?? ''}"`, flag.version);
  return {
    key: flag.key,
    value: v.value,
    variant,
    reason: finalReason,
    version: flag.version,
    ...extra,
    ...(bucket !== undefined ? { bucket } : {}),
  };
}

function evaluateDefinition(snap: FlagsSnapshot, flag: FlagDefinition, ctx: EvalContext, trace: ExplainStep[] | null, stack: string[]): EvalResult {
  const off = (reason: 'DISABLED' | 'PREREQUISITE_FAILED'): EvalResult => {
    const v = variationValue(flag, flag.offVariation);
    if (!v.ok) return errorResult(flag.key, 'GENERAL', `Unknown off variation "${flag.offVariation}"`, flag.version);
    return { key: flag.key, value: v.value, variant: flag.offVariation, reason, version: flag.version };
  };
  if (!flag.enabled) {
    trace?.push({ kind: 'disabled', label: 'Flag is off in this environment', matched: true, detail: `→ ${flag.offVariation}` });
    return off('DISABLED');
  }
  for (const pre of flag.prerequisites) {
    const dep = hasOwn(snap.flags, pre.flagKey) ? snap.flags[pre.flagKey] : undefined;
    let ok = false;
    let detail: string;
    if (!dep) detail = `${pre.flagKey} does not exist`;
    else if (stack.includes(dep.key) || stack.length > MAX_DEPTH) detail = 'Circular prerequisite';
    else {
      const r = evaluateDefinition(snap, dep, ctx, null, [...stack, dep.key]);
      ok = (r.reason === 'TARGETING_MATCH' || r.reason === 'SPLIT' || r.reason === 'DEFAULT') && r.variant !== undefined && pre.variations.includes(r.variant);
      detail = r.reason === 'ERROR' ? `${pre.flagKey}: ${r.errorDetails ?? 'error'}` : `${pre.flagKey} served ${r.variant ?? '?'} (${r.reason})`;
    }
    trace?.push({ kind: 'prerequisite', label: `Prerequisite ${pre.flagKey} serves ${pre.variations.join(' or ')}`, matched: ok, detail });
    if (!ok) return off('PREREQUISITE_FAILED');
  }
  const unit = targetingKeyOf(ctx);
  if (flag.targets.length) {
    const hit = unit === undefined ? undefined : flag.targets.find((t) => t.values.includes(unit));
    trace?.push({ kind: 'target', label: 'Individual targets', matched: !!hit, detail: hit ? `${unit} → ${hit.variation}` : unit === undefined ? 'No targeting key' : `${unit} is not listed` });
    if (hit) return serve(flag, { variation: hit.variation }, ctx, 'TARGETING_MATCH', {}, null);
  }
  for (let i = 0; i < flag.rules.length; i++) {
    const rule = flag.rules[i]!;
    let matched = rule.conditions.length > 0;
    const conds: ExplainCondition[] | null = trace ? [] : null;
    for (const c of rule.conditions) {
      const m = matchCondition(snap, c, ctx);
      conds?.push({ attribute: c.attribute, op: c.op, values: c.values, negate: !!c.negate, actual: c.op === 'in_segment' ? targetingKeyOf(ctx) : contextValue(ctx, c.attribute), matched: m });
      if (!m) {
        matched = false;
        if (!trace) break;
      }
    }
    trace?.push({ kind: 'rule', label: rule.name || `Rule ${i + 1}`, matched, ruleId: rule.id, ...(conds ? { conditions: conds } : {}) });
    if (matched) return serve(flag, rule.serve, ctx, 'TARGETING_MATCH', { ruleId: rule.id, ruleIndex: i }, trace);
  }
  trace?.push({ kind: 'fallthrough', label: 'Default rule', matched: true, detail: describeServe(flag.fallthrough) });
  return serve(flag, flag.fallthrough, ctx, 'DEFAULT', {}, trace);
}

/**
 * Evaluates one flag for a context. Unknown flags give FLAG_NOT_FOUND; failures leave `value`
 * undefined so the caller's default applies. With `explain`, `trace` lists every step taken.
 */
export function evaluateFlag(snap: FlagsSnapshot, key: string, ctx: EvalContext, opts: { explain?: boolean } = {}): EvalResult & { trace?: ExplainStep[] } {
  const trace: ExplainStep[] | null = opts.explain ? [] : null;
  const flag = hasOwn(snap.flags, key) ? snap.flags[key] : undefined;
  if (!flag) return { ...errorResult(key, 'FLAG_NOT_FOUND', `Flag "${key}" was not found`), ...(trace ? { trace } : {}) };
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return { ...errorResult(key, 'INVALID_CONTEXT', 'The context must be an object'), ...(trace ? { trace } : {}) };
  const res = evaluateDefinition(snap, flag, ctx, trace, [flag.key]);
  return trace ? { ...res, trace } : res;
}

/** Type check for typed getters (OpenFeature TYPE_MISMATCH). */
export function valueMatchesType(type: FlagType, value: unknown): boolean {
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return value !== undefined;
}

// ---------------------------------------------------------------------------------- validation

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Validates a flag's variations against its type; returns an error message or null. */
export function validateVariations(type: FlagType, variations: FlagVariation[]): string | null {
  if (variations.length < 2 && type === 'boolean') return 'A boolean flag needs a true and a false variation';
  if (!variations.length) return 'Add at least one variation';
  if (variations.length > LIMITS.variations) return `At most ${LIMITS.variations} variations`;
  const keys = new Set<string>();
  const values = new Set<string>();
  for (const v of variations) {
    if (!VARIATION_KEY_RE.test(v.key)) return `Invalid variation key "${v.key}" (letters, digits, ".", "_" and "-")`;
    if (keys.has(v.key)) return `Duplicate variation key "${v.key}"`;
    keys.add(v.key);
    if (!valueMatchesType(type, v.value)) return `Variation "${v.key}" must be a ${type === 'json' ? 'JSON value' : type}`;
    if (type === 'json' && v.value === null) return `Variation "${v.key}" must not be null`;
    const text = JSON.stringify(v.value);
    if (text.length > 32_768) return `Variation "${v.key}" is larger than 32 KB`;
    if (values.has(text)) return `Variations "${v.key}" and another one have the same value`;
    values.add(text);
  }
  if (type === 'boolean' && (variations.length !== 2 || !values.has('true') || !values.has('false'))) return 'A boolean flag has exactly one true and one false variation';
  return null;
}

/** Problems with one condition (operator values that can never match), or null. */
export function validateCondition(c: FlagCondition, segmentKeys?: ReadonlySet<string>): string | null {
  if (!CONDITION_OPS.includes(c.op)) return `Unknown operator "${c.op}"`;
  if (c.op !== 'in_segment' && !c.attribute.trim()) return 'Every condition needs an attribute';
  if (c.op === 'exists') return null;
  if (!c.values.length) return `"${c.attribute || 'segment'} ${CONDITION_OP_LABELS[c.op]}" needs at least one value`;
  if (c.values.length > LIMITS.conditionValues) return `At most ${LIMITS.conditionValues} values per condition`;
  for (const v of c.values) {
    if (c.op === 'matches' && !compileFlagRegex(v)) return `Invalid regular expression: ${v}`;
    if (c.op.startsWith('semver_') && !parseSemver(v)) return `"${v}" is not a semantic version`;
    if (['lt', 'lte', 'gt', 'gte'].includes(c.op) && toNumber(v) === null) return `"${v}" is not a number`;
    if ((c.op === 'before' || c.op === 'after') && toTime(v) === null) return `"${v}" is not a date`;
    if (c.op === 'in_segment' && segmentKeys && !segmentKeys.has(v)) return `Segment "${v}" does not exist`;
  }
  return null;
}

export function validateServe(s: FlagServe, variationKeys: ReadonlySet<string>, where: string): string | null {
  if (s.variation !== undefined && s.rollout !== undefined) return `${where}: serve a variation or a rollout, not both`;
  if (s.variation !== undefined) return variationKeys.has(s.variation) ? null : `${where}: unknown variation "${s.variation}"`;
  if (!s.rollout) return `${where}: choose what to serve`;
  if (!s.rollout.weights.length) return `${where}: the rollout has no variations`;
  let sum = 0;
  const seen = new Set<string>();
  for (const w of s.rollout.weights) {
    if (!variationKeys.has(w.variation)) return `${where}: unknown variation "${w.variation}"`;
    if (seen.has(w.variation)) return `${where}: "${w.variation}" appears twice in the rollout`;
    seen.add(w.variation);
    if (!Number.isInteger(w.weight) || w.weight < 0 || w.weight > ROLLOUT_SCALE) return `${where}: weights are whole numbers from 0 to ${ROLLOUT_SCALE}`;
    sum += w.weight;
  }
  if (sum !== ROLLOUT_SCALE) return `${where}: rollout percentages add up to ${sum / 1000}%, not 100%`;
  return null;
}

/** Semantic checks of an environment config; returns an error message or null. */
export function validateEnvConfig(
  cfg: FlagEnvConfig,
  variations: FlagVariation[],
  refs: { segmentKeys?: ReadonlySet<string>; flagKeys?: ReadonlySet<string>; selfKey?: string } = {},
): string | null {
  const keys = new Set(variations.map((v) => v.key));
  if (!keys.has(cfg.offVariation)) return `Unknown off variation "${cfg.offVariation}"`;
  const fall = validateServe(cfg.fallthrough, keys, 'Default rule');
  if (fall) return fall;
  if (cfg.rules.length > LIMITS.rules) return `At most ${LIMITS.rules} rules`;
  const ruleIds = new Set<string>();
  for (let i = 0; i < cfg.rules.length; i++) {
    const r = cfg.rules[i]!;
    const where = r.name || `Rule ${i + 1}`;
    if (!r.id) return `${where} has no id`;
    if (ruleIds.has(r.id)) return `${where}: duplicate rule id`;
    ruleIds.add(r.id);
    if (!r.conditions.length) return `${where} needs at least one condition`;
    if (r.conditions.length > LIMITS.conditions) return `${where}: at most ${LIMITS.conditions} conditions`;
    for (const c of r.conditions) {
      const err = validateCondition(c, refs.segmentKeys);
      if (err) return `${where}: ${err}`;
    }
    const s = validateServe(r.serve, keys, where);
    if (s) return s;
  }
  let total = 0;
  const targeted = new Set<string>();
  for (const t of cfg.targets) {
    if (!keys.has(t.variation)) return `Targets: unknown variation "${t.variation}"`;
    for (const v of t.values) {
      if (targeted.has(v)) return `"${v}" is targeted twice`;
      targeted.add(v);
    }
    total += t.values.length;
  }
  if (total > LIMITS.targetValues) return `At most ${LIMITS.targetValues} individual targets`;
  if (cfg.prerequisites.length > LIMITS.prerequisites) return `At most ${LIMITS.prerequisites} prerequisites`;
  for (const p of cfg.prerequisites) {
    if (refs.selfKey && p.flagKey === refs.selfKey) return 'A flag cannot be its own prerequisite';
    if (refs.flagKeys && !refs.flagKeys.has(p.flagKey)) return `Prerequisite flag "${p.flagKey}" does not exist`;
    if (!p.variations.length) return `Prerequisite ${p.flagKey}: choose at least one variation`;
  }
  return null;
}

export function validateSegment(seg: Pick<SegmentDefinition, 'included' | 'excluded' | 'rules'>, segmentKeys?: ReadonlySet<string>): string | null {
  if (seg.included.length + seg.excluded.length > LIMITS.segmentValues) return `At most ${LIMITS.segmentValues} included and excluded keys`;
  if (seg.rules.length > LIMITS.rules) return `At most ${LIMITS.rules} rules`;
  for (const [i, r] of seg.rules.entries()) {
    if (!r.conditions.length) return `Rule ${i + 1} needs at least one condition`;
    for (const c of r.conditions) {
      const err = validateCondition(c, segmentKeys);
      if (err) return `Rule ${i + 1}: ${err}`;
    }
  }
  return null;
}

// --------------------------------------------------------------------------------- descriptions

/** A weight as a percentage: one decimal for readability, up to three near 0% and 100% so tiny shares stay visible. */
const pct = (weight: number) => {
  const p = weight / 1000;
  return `${Number(p.toFixed(p >= 1 && p <= 99 ? 1 : 3))}%`;
};

export function describeServe(s: FlagServe): string {
  if (s.variation !== undefined) return s.variation;
  if (!s.rollout) return '—';
  const whole = wholeRollout(s.rollout);
  if (whole !== null) return whole;
  return s.rollout.weights
    .filter((w) => w.weight > 0)
    .map((w) => `${w.variation} ${pct(w.weight)}`)
    .join(' / ');
}

/** The variation everyone gets, or null when targeting or a split serves more than one. */
export function singleServedVariation(cfg: FlagEnvConfig): string | null {
  if (!cfg.enabled) return cfg.offVariation;
  if (cfg.rules.length || cfg.targets.length || cfg.prerequisites.length) return null;
  if (cfg.fallthrough.variation !== undefined) return cfg.fallthrough.variation;
  return cfg.fallthrough.rollout ? wholeRollout(cfg.fallthrough.rollout) : null;
}

/** Share (0–100) of the default rule's traffic given `variation`. */
export function servePercent(s: FlagServe, variation: string): number {
  if (s.variation !== undefined) return s.variation === variation ? 100 : 0;
  const w = s.rollout?.weights.find((x) => x.variation === variation);
  return w ? w.weight / 1000 : 0;
}

/** Default rule for a progressive rollout step: `percent` of units get `variation`, the rest `baseline`. */
export function rolloutServe(variation: string, baseline: string, percent: number, bucketBy?: string): FlagServe {
  const weight = Math.round(Math.min(100, Math.max(0, percent)) * 1000);
  if (weight >= ROLLOUT_SCALE || variation === baseline) return { variation };
  if (weight <= 0) return { variation: baseline };
  return { rollout: { ...(bucketBy ? { bucketBy } : {}), weights: [{ variation, weight }, { variation: baseline, weight: ROLLOUT_SCALE - weight }] } };
}

export function getServe(cfg: FlagEnvConfig, ruleId: string | null): FlagServe | null {
  if (!ruleId) return cfg.fallthrough;
  return cfg.rules.find((r) => r.id === ruleId)?.serve ?? null;
}

/** A copy of the config with one rule's (or the default rule's) serve replaced. */
export function withServe(cfg: FlagEnvConfig, ruleId: string | null, s: FlagServe): FlagEnvConfig {
  if (!ruleId) return { ...cfg, fallthrough: s };
  return { ...cfg, rules: cfg.rules.map((r) => (r.id === ruleId ? { ...r, serve: s } : r)) };
}

export function defaultEnvConfig(onVariation: string, offVariation: string): FlagEnvConfig {
  return { enabled: false, offVariation, fallthrough: { variation: onVariation }, rules: [], targets: [], prerequisites: [] };
}

/** Normalizes a parsed config so optional fields are present (stored JSON may predate a field). */
export function normalizeEnvConfig(raw: unknown, fallbackOff: string, fallbackOn: string): FlagEnvConfig {
  const r = isRecord(raw) ? raw : {};
  const serveOf = (v: unknown): FlagServe => {
    if (!isRecord(v)) return { variation: fallbackOn };
    if (typeof v.variation === 'string') return { variation: v.variation };
    if (isRecord(v.rollout) && Array.isArray(v.rollout.weights)) {
      const weights = (v.rollout.weights as unknown[]).filter(isRecord).map((w) => ({ variation: String(w.variation ?? ''), weight: Number(w.weight ?? 0) }));
      return { rollout: { ...(typeof v.rollout.bucketBy === 'string' && v.rollout.bucketBy ? { bucketBy: v.rollout.bucketBy } : {}), weights } };
    }
    return { variation: fallbackOn };
  };
  const conds = (v: unknown): FlagCondition[] =>
    Array.isArray(v)
      ? v.filter(isRecord).map((c) => ({
          attribute: String(c.attribute ?? ''),
          op: (CONDITION_OPS as readonly string[]).includes(String(c.op)) ? (c.op as ConditionOp) : 'in',
          values: Array.isArray(c.values) ? c.values.map(String) : [],
          ...(c.negate ? { negate: true } : {}),
        }))
      : [];
  return {
    enabled: r.enabled === true,
    offVariation: typeof r.offVariation === 'string' ? r.offVariation : fallbackOff,
    fallthrough: serveOf(r.fallthrough),
    rules: Array.isArray(r.rules)
      ? r.rules.filter(isRecord).map((x, i) => ({
          id: typeof x.id === 'string' && x.id ? x.id : `rule-${i + 1}`,
          ...(typeof x.name === 'string' && x.name ? { name: x.name } : {}),
          conditions: conds(x.conditions),
          serve: serveOf(x.serve),
        }))
      : [],
    targets: Array.isArray(r.targets) ? r.targets.filter(isRecord).map((t) => ({ variation: String(t.variation ?? ''), values: Array.isArray(t.values) ? t.values.map(String) : [] })) : [],
    prerequisites: Array.isArray(r.prerequisites)
      ? r.prerequisites.filter(isRecord).map((p) => ({ flagKey: String(p.flagKey ?? ''), variations: Array.isArray(p.variations) ? p.variations.map(String) : [] }))
      : [],
  };
}

/** Human summary of what changed between two configs of the same environment. */
export function diffEnvConfig(before: FlagEnvConfig | null, after: FlagEnvConfig): string[] {
  if (!before) return ['Created'];
  const out: string[] = [];
  if (before.enabled !== after.enabled) out.push(after.enabled ? 'Turned on' : 'Turned off');
  if (before.offVariation !== after.offVariation) out.push(`Off variation ${before.offVariation} → ${after.offVariation}`);
  const fb = describeServe(before.fallthrough);
  const fa = describeServe(after.fallthrough);
  if (fb !== fa || JSON.stringify(before.fallthrough) !== JSON.stringify(after.fallthrough)) out.push(`Default rule ${fb} → ${fa}`);
  const ruleText = (r: FlagRule) => JSON.stringify({ c: r.conditions, s: r.serve, n: r.name ?? '' });
  const beforeRules = new Map(before.rules.map((r) => [r.id, r]));
  const afterIds = new Set(after.rules.map((r) => r.id));
  let added = 0;
  let changed = 0;
  for (const r of after.rules) {
    const prev = beforeRules.get(r.id);
    if (!prev) added++;
    else if (ruleText(prev) !== ruleText(r)) changed++;
  }
  const removed = before.rules.filter((r) => !afterIds.has(r.id)).length;
  if (added) out.push(`${added} rule${added === 1 ? '' : 's'} added`);
  if (removed) out.push(`${removed} rule${removed === 1 ? '' : 's'} removed`);
  if (changed) out.push(`${changed} rule${changed === 1 ? '' : 's'} changed`);
  if (!added && !removed && !changed && before.rules.map((r) => r.id).join() !== after.rules.map((r) => r.id).join()) out.push('Rules reordered');
  if (JSON.stringify(before.targets) !== JSON.stringify(after.targets)) {
    const n = after.targets.reduce((s, t) => s + t.values.length, 0);
    out.push(`Individual targets updated (${n})`);
  }
  if (JSON.stringify(before.prerequisites) !== JSON.stringify(after.prerequisites)) out.push('Prerequisites updated');
  return out.length ? out : ['No changes'];
}

// ------------------------------------------------------------------------------------ API types

export interface FlagEnvironment {
  key: string;
  name: string;
  color: string;
  /** Changes other than turning a flag off need approval from a second person. */
  requireApproval: boolean;
  /** Production environments drive hygiene checks and the list's headline state. */
  production: boolean;
  position: number;
  revision: number;
}

export interface FlagGuard {
  monitorIds: string[];
  sloIds: string[];
  /** pause: hold the rollout where it is; rollback: serve the baseline to everyone. */
  action: 'pause' | 'rollback';
  /** Notification channels told when a guard trips. */
  channelIds: string[];
  /** Also open an alert on the flag's service, paging its on-call. */
  page: boolean;
  /**
   * Trip when spans tagged `feature_flag.<key>` show an error rate for the new variation this
   * many percentage points above the baseline's (null: off).
   */
  errorRateDelta: number | null;
  /** Minimum spans per variation before the error-rate guard decides. */
  minSamples: number;
}

export const DEFAULT_GUARD: FlagGuard = { monitorIds: [], sloIds: [], action: 'rollback', channelIds: [], page: false, errorRateDelta: null, minSamples: 50 };

export interface UserRef {
  id: string;
  name: string;
  email: string;
}

export type StaleReason = 'fully_rolled_out' | 'unused' | 'never_evaluated';

export interface FlagEnvSummary {
  enabled: boolean;
  /** Short description of what is served, e.g. "on 25% / off 75%". */
  serving: string;
  rules: number;
  targets: number;
  version: number;
  updatedAt: string;
  rollout: { id: string; percent: number; status: RolloutStatus } | null;
  pending: number;
  scheduled: number;
  lastEvaluatedAt: string | null;
}

export interface FlagSummary {
  id: string;
  key: string;
  name: string;
  description: string;
  type: FlagType;
  tags: string[];
  owner: UserRef | null;
  temporary: boolean;
  clientSide: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  envs: Record<string, FlagEnvSummary>;
  stale: StaleReason[];
  /** Evaluations over the last 24 hours (all environments). */
  evaluations24h: number;
}

export interface FlagEnvDetail extends FlagEnvSummary {
  config: FlagEnvConfig;
  updatedBy: UserRef | null;
}

export interface FlagDetail extends Omit<FlagSummary, 'envs'> {
  variations: FlagVariation[];
  defaultOnVariation: string;
  defaultOffVariation: string;
  serviceId: string | null;
  guard: FlagGuard;
  version: number;
  envs: Record<string, FlagEnvDetail>;
  /** Flags that list this one as a prerequisite. */
  dependents: string[];
  experiments: Array<{ id: string; name: string; status: ExperimentStatus; envKey: string }>;
}

export interface FlagListResponse {
  flags: FlagSummary[];
  environments: FlagEnvironment[];
  stats: { total: number; archived: number; onInProduction: number; activeRollouts: number; pendingApprovals: number; stale: number; temporary: number };
  tags: string[];
}

export const CHANGE_STATUSES = ['applied', 'pending', 'scheduled', 'rejected', 'cancelled', 'failed'] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export type FlagChangeKind = 'create' | 'settings' | 'config' | 'toggle' | 'archive' | 'restore' | 'rollout' | 'guard';

export interface FlagChange {
  id: string;
  flagKey: string;
  flagName: string | null;
  envKey: string | null;
  kind: FlagChangeKind;
  status: ChangeStatus;
  summary: string;
  comment: string;
  before: unknown;
  after: unknown;
  baseVersion: number | null;
  requestedBy: UserRef | null;
  /** Set for changes made by Opsvorn itself: "rollout", "guard" or "schedule". */
  actor: string | null;
  reviewedBy: UserRef | null;
  reviewComment: string | null;
  reviewedAt: string | null;
  scheduledFor: string | null;
  appliedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface ChangeOutcome {
  status: ChangeStatus;
  change: FlagChange;
}

export const ROLLOUT_STATUSES = ['running', 'paused', 'completed', 'rolled_back', 'cancelled'] as const;
export type RolloutStatus = (typeof ROLLOUT_STATUSES)[number];

export interface RolloutStep {
  percent: number;
  /** Minutes to hold this step before the next one (the last step needs none). */
  minutes: number;
}

export const DEFAULT_ROLLOUT_STEPS: RolloutStep[] = [
  { percent: 1, minutes: 30 },
  { percent: 5, minutes: 60 },
  { percent: 25, minutes: 120 },
  { percent: 50, minutes: 240 },
  { percent: 100, minutes: 0 },
];

export interface RolloutEvent {
  at: string;
  type: 'started' | 'step' | 'paused' | 'resumed' | 'completed' | 'rolled_back' | 'cancelled' | 'guard';
  percent: number;
  message: string;
  actor: string | null;
}

export interface FlagRolloutInfo {
  id: string;
  flagKey: string;
  flagName: string;
  envKey: string;
  ruleId: string | null;
  variation: string;
  baseline: string;
  steps: RolloutStep[];
  currentStep: number;
  percent: number;
  status: RolloutStatus;
  nextStepAt: string | null;
  guard: FlagGuard;
  reason: string | null;
  events: RolloutEvent[];
  startedBy: UserRef | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface FlagSegment {
  id: string;
  key: string;
  name: string;
  description: string;
  included: string[];
  excluded: string[];
  rules: SegmentRule[];
  tags: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Flags whose rules use this segment. */
  usedBy: string[];
}

export interface FlagSdkKey {
  id: string;
  name: string;
  envKey: string;
  kind: 'server' | 'client';
  prefix: string;
  allowedOrigins: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface FlagCodeRef {
  repository: string;
  branch: string;
  commit: string | null;
  flagKey: string;
  path: string;
  line: number;
  snippet: string;
  updatedAt: string;
}

export interface HygieneItem {
  key: string;
  name: string;
  owner: UserRef | null;
  temporary: boolean;
  reasons: StaleReason[];
  /** Variation served to everyone in production, when there is one. */
  servedVariation: string | null;
  /** Since when production has served that single variation. */
  since: string | null;
  lastEvaluatedAt: string | null;
  codeRefs: number;
  createdAt: string;
}

export interface VariantSeries {
  variant: string;
  points: Array<[number, number]>;
  total: number;
}

export interface FlagImpactRow {
  variant: string;
  requests: number;
  errorRate: number | null;
  p95: number | null;
}

export interface FlagImpact {
  attribute: string;
  rows: FlagImpactRow[];
  /** Error rate and p95 over time, per variant. */
  errorRate: Array<{ variant: string; points: Array<[number, number | null]> }>;
  latency: Array<{ variant: string; points: Array<[number, number | null]> }>;
  warnings: string[];
}

// --------------------------------------------------------------------------------- experiments

export type ExperimentStatus = 'draft' | 'running' | 'stopped';

export interface ExperimentMetric {
  id: string;
  name: string;
  /**
   * conversion: share of units with at least one event. mean: average value per unit; for events a
   * unit's value is the sum of its event values (0 without any), for spans the unit's average value
   * (units without spans are left out).
   */
  kind: 'conversion' | 'mean';
  /** spans: a span search; events: SDK track() events with this name. */
  source: 'spans' | 'events';
  /** Span search (source spans) or event name (source events). */
  query: string;
  /** Span attribute holding the unit (the flag's targeting key), e.g. "@usr.id". */
  unitField: string;
  /** For mean metrics on spans: the measured field ("@duration", "@cart.value"); events use their value. */
  valueField?: string;
  /** Whether an increase is good (conversion) or bad (latency, errors). */
  higherIsBetter: boolean;
}

export interface ExperimentVariantResult {
  variant: string;
  units: number;
  /** Conversions (units with an event) or the sum of values. */
  conversions: number;
  mean: number;
  stddev: number;
  /** Relative change vs the control, as a fraction (0.12 = +12%). */
  lift: number | null;
  /** Confidence interval of the absolute difference vs the control. */
  ci: [number, number] | null;
  pValue: number | null;
  significant: boolean;
  /** better | worse | inconclusive | control */
  verdict: 'control' | 'better' | 'worse' | 'inconclusive';
}

export interface ExperimentMetricResult {
  metricId: string;
  name: string;
  kind: ExperimentMetric['kind'];
  test: 'two-proportion z-test' | "Welch's t-test";
  variants: ExperimentVariantResult[];
}

export interface ExperimentResults {
  computedAt: string;
  units: number;
  /** Units seen with two different variants (left out of the analysis). */
  mixedUnits: number;
  srm: { pValue: number; expected: Record<string, number>; observed: Record<string, number>; mismatch: boolean } | null;
  metrics: ExperimentMetricResult[];
  daily: Array<{ day: string; units: Record<string, number> }>;
}

export interface FlagExperiment {
  id: string;
  name: string;
  hypothesis: string;
  flagKey: string;
  flagName: string;
  envKey: string;
  status: ExperimentStatus;
  controlVariation: string;
  /** Variations in the test (the control included). */
  variations: string[];
  metrics: ExperimentMetric[];
  confidence: number;
  startedAt: string | null;
  stoppedAt: string | null;
  decision: string | null;
  createdBy: UserRef | null;
  createdAt: string;
  updatedAt: string;
  units: number;
}
