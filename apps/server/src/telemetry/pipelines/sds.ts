// Sensitive Data Scanner: library patterns with validators (Luhn, IBAN mod-97…), custom regex rules
// with keyword proximity, and the redact / mask / hash / tag actions. Strings are rewritten
// copy-on-write, so the caller's objects are never changed; the matched values are never stored,
// only counted (findings).
import crypto from 'node:crypto';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  PIPELINE_LIMITS,
  type PipelineSignal,
  SDS_DEFAULT_TARGETS,
  SDS_EVENT_TAG,
  SDS_LIBRARY_BY_ID,
  type SdsAction,
  type SdsScanMatch,
  type SdsTargets,
  sdsRuleSlug,
} from '../../shared/pipelines';
import { type Attrs, isPlainObject } from '../logs/attrs';
import type { WorkingLog } from '../logs/processors';
import { adapterFor, deepCopy, mutableSpan, PipelineConfigError, type Matcher, type SpanWork } from './fields';

// ---------------------------------------------------------------- validators

const digitsOf = (s: string) => s.replace(/[^0-9]/g, '');

export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** Issuer identification number ranges and lengths of the major card networks. */
export function cardIssuer(digits: string): string | null {
  const n = digits.length;
  const p2 = Number(digits.slice(0, 2));
  const p3 = Number(digits.slice(0, 3));
  const p4 = Number(digits.slice(0, 4));
  const p6 = Number(digits.slice(0, 6));
  if (digits[0] === '4' && (n === 13 || n === 16 || n === 19)) return 'visa';
  if (((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) && n === 16) return 'mastercard';
  if ((p2 === 34 || p2 === 37) && n === 15) return 'amex';
  if ((p4 === 6011 || (p3 >= 644 && p3 <= 649) || p2 === 65 || (p6 >= 622126 && p6 <= 622925)) && n >= 16 && n <= 19) return 'discover';
  if (p4 >= 3528 && p4 <= 3589 && n >= 16 && n <= 19) return 'jcb';
  if (((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39) && n >= 14 && n <= 19) return 'diners';
  if (p2 === 62 && n >= 16 && n <= 19) return 'unionpay';
  if ((p2 === 50 || (p2 >= 56 && p2 <= 69)) && n >= 12 && n <= 19) return 'maestro';
  return null;
}

export function isCardNumber(value: string): boolean {
  const digits = digitsOf(value);
  return digits.length >= 12 && digits.length <= 19 && cardIssuer(digits) !== null && luhn(digits);
}

/** IBAN lengths per country (ISO 13616 registry). */
const IBAN_LENGTHS: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24,
  DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28,
  HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20,
  LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29,
  RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22,
  VG: 24, XK: 20,
};

export function ibanChecksum(iban: string): boolean {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 && code <= 90 ? String(code - 55) : code >= 48 && code <= 57 ? ch : null;
    if (v === null) return false;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** Length of the match to keep when it starts with a valid IBAN (trailing words are cut off), else 0. */
function ibanLength(value: string): number {
  const expected = IBAN_LENGTHS[value.slice(0, 2)];
  if (!expected) return 0;
  let compact = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === ' ') continue;
    compact += ch;
    if (compact.length === expected) return ibanChecksum(compact) ? i + 1 : 0;
  }
  return 0;
}

/** AWS secret keys are base64-like: require mixed case and a digit or symbol. */
const awsSecretLike = (v: string) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9/+]/.test(v);

/** Returns how many characters of the match to keep (0 rejects it). */
type Validator = (value: string) => number;

const VALIDATORS: Record<string, Validator> = {
  credit_card: (v) => (isCardNumber(v) ? v.length : 0),
  iban: ibanLength,
  ipv6: (v) => (v !== '::' && net.isIPv6(v) ? v.length : 0),
  aws_secret_key: (v) => (awsSecretLike(v) ? v.length : 0),
};

/** Cheap checks that let most strings skip a library rule's regex. */
const PREFILTERS: Record<string, (text: string) => boolean> = {
  email: (t) => t.includes('@'),
  url_password: (t) => t.includes('://'),
  private_key: (t) => t.includes('PRIVATE KEY'),
  jwt: (t) => t.includes('eyJ'),
  github_token: (t) => t.includes('gh') || t.includes('github_pat_'),
  slack_token: (t) => t.includes('xox'),
  slack_webhook: (t) => t.includes('hooks.slack.com'),
  stripe_key: (t) => t.includes('k_live_') || t.includes('k_test_'),
  google_api_key: (t) => t.includes('AIza'),
  aws_access_key: (t) => t.includes('AKIA') || t.includes('ASIA') || t.includes('ABIA') || t.includes('ACCA'),
  ipv4: (t) => t.includes('.'),
  ipv6: (t) => t.includes(':'),
  us_ssn: (t) => t.includes('-'),
  bearer_token: (t) => /bearer/i.test(t),
};

/** Shortest string a library rule can match. */
const MIN_LENGTH: Record<string, number> = {
  credit_card: 12, iban: 15, us_ssn: 11, email: 6, phone: 9, ipv4: 7, ipv6: 3, aws_access_key: 20, aws_secret_key: 40, github_token: 40,
  slack_token: 15, slack_webhook: 50, stripe_key: 24, jwt: 18, bearer_token: 19, google_api_key: 39, private_key: 27, url_password: 8,
};

// ---------------------------------------------------------------- rules

export interface SdsRuleRow {
  id: string;
  name: string;
  libraryId: string | null;
  pattern: string;
  keywords: string[];
  proximity: number;
  signals: string[];
  scope: string;
  targets: SdsTargets;
  action: string;
  replacement: string;
  maskKeep: number;
  enabled: boolean;
}

export interface CompiledSdsRule {
  id: string;
  name: string;
  /** Value written to the sensitive_data tag. */
  slug: string;
  action: SdsAction;
  signals: Set<PipelineSignal>;
  scopeLog: Matcher<WorkingLog> | null;
  scopeSpan: Matcher<SpanWork> | null;
  targets: SdsTargets;
  /** Attribute paths (without "@") when targets.attributes is "paths". */
  paths: string[];
  find(text: string): Array<[number, number]>;
  replace(value: string): string;
}


/** Quantified groups that themselves contain a quantifier, e.g. (a+)+ or (\w+\s?)*: exponential backtracking. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/;

/** Splits a leading inline flag group ("(?i)") off a custom pattern (JavaScript has no inline flags). */
function inlineFlags(pattern: string): { source: string; flags: string } {
  const m = /^\(\?([imsu]+)\)/.exec(pattern);
  if (!m) return { source: pattern, flags: '' };
  return { source: pattern.slice(m[0].length), flags: [...new Set(m[1]!.split(''))].join('') };
}

const ADVERSARIAL = ['a', 'A', '1', '0', ' ', '-', '.', '_', 'a1', 'aA', '1 ', 'a.', 'a@'];

/**
 * Validates a custom regular expression: syntax, length, no empty matches, and no catastrophic
 * backtracking (nested quantifiers are refused; a timed dry run on adversarial inputs catches others).
 */
export function checkCustomPattern(pattern: string): RegExp {
  const p = pattern.trim();
  if (!p) throw new PipelineConfigError('A pattern is required');
  if (p.length > PIPELINE_LIMITS.maxPatternLength) throw new PipelineConfigError(`The pattern is longer than ${PIPELINE_LIMITS.maxPatternLength} characters`);
  const { source, flags } = inlineFlags(p);
  let re: RegExp;
  try {
    re = new RegExp(source, `gd${flags}`);
  } catch (err) {
    throw new PipelineConfigError(`Invalid regular expression: ${err instanceof Error ? err.message.replace(/^Invalid regular expression: /, '') : String(err)}`);
  }
  if (NESTED_QUANTIFIER.test(source)) throw new PipelineConfigError('Nested quantifiers such as (a+)+ can take exponential time on some inputs; rewrite the pattern without them');
  if (re.test('')) throw new PipelineConfigError('The pattern matches the empty string');
  for (const [len, budget] of [
    [20, 25],
    [400, 60],
  ] as const) {
    for (const unit of ADVERSARIAL) {
      const input = unit.repeat(Math.ceil(len / unit.length)) + '!\u0000';
      const started = performance.now();
      re.lastIndex = 0;
      for (let i = 0; i < 50 && re.exec(input); i++);
      if (performance.now() - started > budget) throw new PipelineConfigError('The pattern backtracks heavily on some inputs (catastrophic backtracking); make it more specific');
    }
  }
  re.lastIndex = 0;
  return re;
}

const hashKey = (secret: string) => crypto.createHash('sha256').update(`vigil:sds-hash:${secret}`).digest();

/** Masks letters and digits, keeping separators and the last `keep` letters or digits. */
export function maskValue(value: string, keep: number): string {
  let alnum = 0;
  for (const ch of value) if (/[\p{L}\p{N}]/u.test(ch)) alnum++;
  // Never reveal the whole value: at least one character is masked.
  const keepFrom = alnum - Math.min(Math.max(0, keep), Math.max(0, alnum - 1));
  let seen = 0;
  let out = '';
  for (const ch of value) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      out += seen >= keepFrom ? ch : '*';
      seen++;
    } else out += ch;
  }
  return out;
}

/** Compiles a stored rule. Throws PipelineConfigError when the rule is unusable. */
export function compileSdsRule(row: SdsRuleRow, secret: string, opts: { trusted?: boolean } = {}): CompiledSdsRule {
  const lib = row.libraryId ? SDS_LIBRARY_BY_ID[row.libraryId] : undefined;
  if (row.libraryId && !lib) throw new PipelineConfigError(`Unknown library pattern "${row.libraryId}"`);
  let regex: RegExp;
  if (lib) regex = new RegExp(lib.pattern, `gd${lib.flags ?? ''}`);
  else if (opts.trusted) {
    const { source, flags } = inlineFlags(row.pattern.trim());
    regex = new RegExp(source, `gd${flags}`);
  } else regex = checkCustomPattern(row.pattern);
  const group = lib?.group ?? 0;
  const keywords = (row.keywords.length ? row.keywords : lib?.keywordsRequired ? (lib.keywords ?? []) : [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, PIPELINE_LIMITS.maxKeywords);
  const proximity = Math.max(1, Math.min(200, row.proximity || 40));
  const longestKeyword = keywords.reduce((n, k) => Math.max(n, k.length), 0);
  const validate = lib ? VALIDATORS[lib.id] : undefined;
  const prefilter = lib ? PREFILTERS[lib.id] : undefined;
  const minLength = lib ? (MIN_LENGTH[lib.id] ?? 1) : 1;
  const action = (['redact', 'mask', 'hash', 'tag'].includes(row.action) ? row.action : 'redact') as SdsAction;
  const key = action === 'hash' ? hashKey(secret) : null;

  const find = (text: string): Array<[number, number]> => {
    if (text.length < minLength) return [];
    if (prefilter && !prefilter(text)) return [];
    const lower = keywords.length ? text.toLowerCase() : '';
    if (keywords.length && !keywords.some((k) => lower.includes(k))) return [];
    const out: Array<[number, number]> = [];
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        regex.lastIndex++;
        continue;
      }
      const span = group ? m.indices?.[group] : ([m.index, m.index + m[0].length] as [number, number]);
      if (!span) continue;
      let [start, end] = span;
      if (validate) {
        const keep = validate(text.slice(start, end));
        if (!keep) continue;
        end = start + keep;
      }
      if (keywords.length) {
        // A keyword must end at most `proximity` characters before the match.
        const window = lower.slice(Math.max(0, start - proximity - longestKeyword), start);
        if (!keywords.some((k) => window.includes(k))) continue;
      }
      out.push([start, end]);
      if (out.length >= 500) break;
    }
    return out;
  };

  const replace = (value: string): string => {
    switch (action) {
      case 'redact':
        return row.replacement;
      case 'mask':
        return maskValue(value, row.maskKeep);
      case 'hash':
        return `sha256:${crypto.createHmac('sha256', key!).update(value).digest('hex').slice(0, 16)}`;
      default:
        return value;
    }
  };

  const signals = new Set((row.signals.length ? row.signals : ['logs', 'spans']).filter((s): s is PipelineSignal => s === 'logs' || s === 'spans'));
  const targets: SdsTargets = { ...SDS_DEFAULT_TARGETS, ...(isPlainObject(row.targets) ? row.targets : {}) };
  const scopeLog = signals.has('logs') ? adapterFor('logs').compile(row.scope) : null;
  const scopeSpan = signals.has('spans') ? adapterFor('spans').compile(row.scope) : null;
  return {
    id: row.id,
    name: row.name,
    slug: sdsRuleSlug(row.name),
    action,
    signals,
    scopeLog,
    scopeSpan,
    targets,
    paths: targets.attributes === 'paths' ? targets.paths.map((p) => p.trim().replace(/^@/, '')).filter(Boolean) : [],
    find,
    replace,
  };
}

// ---------------------------------------------------------------- scanning

export interface Finding {
  rule: CompiledSdsRule;
  field: string;
  count: number;
}

interface Hit {
  start: number;
  end: number;
  rule: CompiledSdsRule;
}

/** Scans one string with the given rules; returns the rewritten string (the same one when unchanged). */
export function scanString(text: string, rules: CompiledSdsRule[], field: string, findings: Finding[], matches?: SdsScanMatch[]): string {
  if (!text || !rules.length) return text;
  const scanned = text.length > PIPELINE_LIMITS.maxScanLength ? text.slice(0, PIPELINE_LIMITS.maxScanLength) : text;
  let hits: Hit[] | null = null;
  for (const rule of rules) {
    const found = rule.find(scanned);
    if (!found.length) continue;
    hits ??= [];
    for (const [start, end] of found) hits.push({ start, end, rule });
    findings.push({ rule, field, count: found.length });
  }
  if (!hits) return text;
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let pos = 0;
  let changed = false;
  for (const h of hits) {
    if (h.start < pos) continue;
    const value = text.slice(h.start, h.end);
    const next = h.rule.action === 'tag' ? value : h.rule.replace(value);
    if (next !== value) changed = true;
    out += text.slice(pos, h.start);
    matches?.push({ ruleId: h.rule.id, ruleName: h.rule.name, field, start: h.start, end: h.end, outStart: out.length, outEnd: out.length + next.length });
    out += next;
    pos = h.end;
  }
  return changed ? out + text.slice(pos) : text;
}

const pathCovered = (path: string, paths: string[]) => paths.some((p) => path === p || path.startsWith(`${p}.`));

/** Rules that scan attributes at this path. */
function attributeRules(rules: CompiledSdsRule[], path: string): CompiledSdsRule[] {
  let out: CompiledSdsRule[] | null = null;
  for (const r of rules) {
    const ok = r.targets.attributes === 'all' || (r.targets.attributes === 'paths' && pathCovered(path, r.paths));
    if (!ok) {
      out ??= rules.slice(0, rules.indexOf(r));
      continue;
    }
    out?.push(r);
  }
  return out ?? rules;
}

/** Walks attributes copy-on-write: unchanged subtrees keep their identity. */
function scanTree(v: unknown, path: string, prefix: string, rules: CompiledSdsRule[], findings: Finding[], depth: number): unknown {
  if (typeof v === 'string') {
    const applicable = attributeRules(rules, path);
    return applicable.length ? scanString(v, applicable, `${prefix}@${path}`, findings) : v;
  }
  if (depth > 16 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const next = scanTree(v[i], path, prefix, rules, findings, depth + 1);
      if (next !== v[i]) {
        out ??= v.slice();
        out[i] = next;
      }
    }
    return out ?? v;
  }
  if (!isPlainObject(v)) return v;
  let out: Attrs | null = null;
  for (const [k, x] of Object.entries(v)) {
    const next = scanTree(x, path ? `${path}.${k}` : k, prefix, rules, findings, depth + 1);
    if (next !== x) {
      out ??= { ...v };
      out[k] = next;
    }
  }
  return out ?? v;
}

const anyAttributes = (rules: CompiledSdsRule[]) => rules.some((r) => r.targets.attributes !== 'none');

function mergeTag(existing: string | undefined, slugs: Iterable<string>): string {
  const set = new Set((existing ?? '').split(',').filter(Boolean));
  for (const s of slugs) set.add(s);
  return [...set].sort().join(',');
}

export interface ScanOutcome {
  findings: Finding[];
  changed: boolean;
}

/** Scans a log in place (its message, attributes and tags). */
export function scanLog(log: WorkingLog, rules: CompiledSdsRule[]): ScanOutcome {
  const active = rules.filter((r) => !r.scopeLog || r.scopeLog(log));
  const findings: Finding[] = [];
  if (!active.length) return { findings, changed: false };
  let changed = false;
  const onMessage = active.filter((r) => r.targets.message);
  if (onMessage.length) {
    const next = scanString(log.message, onMessage, 'message', findings);
    if (next !== log.message) {
      log.message = next;
      changed = true;
    }
  }
  if (anyAttributes(active)) {
    const scoped = active.filter((r) => r.targets.attributes !== 'none');
    const next = scanTree(log.attributes, '', '', scoped, findings, 0) as Attrs;
    if (next !== log.attributes) {
      log.attributes = next;
      changed = true;
    }
  }
  const onTags = active.filter((r) => r.targets.tags);
  if (onTags.length) {
    for (const [k, v] of Object.entries(log.tags)) {
      if (k === SDS_EVENT_TAG) continue;
      const next = scanString(v, onTags, `tags.${k}`, findings);
      if (next !== v) {
        log.tags[k] = next;
        changed = true;
      }
    }
  }
  if (findings.length) {
    log.tags[SDS_EVENT_TAG] = mergeTag(log.tags[SDS_EVENT_TAG], findings.map((f) => f.rule.slug));
    changed = true;
  }
  return { findings, changed };
}

/** Scans a span (resource, status message, attributes, resource attributes and event attributes). */
export function scanSpan(w: SpanWork, rules: CompiledSdsRule[]): ScanOutcome {
  const active = rules.filter((r) => !r.scopeSpan || r.scopeSpan(w));
  const findings: Finding[] = [];
  if (!active.length) return { findings, changed: false };
  let changed = false;
  const span = w.span;
  const onText = active.filter((r) => r.targets.message);
  if (onText.length) {
    for (const field of ['resource', 'status_message'] as const) {
      const value = field === 'resource' ? span.resource : span.statusMessage;
      if (typeof value !== 'string' || !value) continue;
      const next = scanString(value, onText, field, findings);
      if (next !== value) {
        const s = mutableSpan(w);
        if (field === 'resource') s.resource = next;
        else s.statusMessage = next;
        changed = true;
      }
    }
  }
  if (anyAttributes(active)) {
    const scoped = active.filter((r) => r.targets.attributes !== 'none');
    const cur = w.span;
    const attrs = scanTree(cur.attributes, '', '', scoped, findings, 0) as Attrs;
    const resource = scanTree(cur.resourceAttributes, '', 'resource.', scoped, findings, 0) as Attrs;
    let events = cur.events;
    if (Array.isArray(events)) {
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (!e || !isPlainObject(e.attributes)) continue;
        const next = scanTree(e.attributes, '', 'events.', scoped, findings, 0) as Attrs;
        if (next !== e.attributes) {
          if (events === cur.events) events = events.slice();
          events[i] = { ...e, attributes: next };
        }
      }
    }
    if (attrs !== cur.attributes || resource !== cur.resourceAttributes || events !== cur.events) {
      // The scanned trees share unchanged parts with `cur`: copy them unless `cur` is already private.
      const wasCopied = w.copied;
      const s = mutableSpan(w);
      if (attrs !== cur.attributes) s.attributes = wasCopied ? attrs : deepCopy(attrs);
      if (resource !== cur.resourceAttributes) s.resourceAttributes = wasCopied ? resource : deepCopy(resource);
      if (events !== cur.events) s.events = wasCopied ? events : deepCopy(events);
      changed = true;
    }
  }
  if (findings.length) {
    const s = mutableSpan(w);
    const existing = s.attributes[SDS_EVENT_TAG];
    s.attributes[SDS_EVENT_TAG] = mergeTag(typeof existing === 'string' ? existing : undefined, findings.map((f) => f.rule.slug));
    changed = true;
  }
  return { findings, changed };
}

/** The scanner on a sample text, as in the rule editor's tester. */
export function scanSample(text: string, rules: CompiledSdsRule[]): { output: string; matches: SdsScanMatch[] } {
  const matches: SdsScanMatch[] = [];
  const output = scanString(text.slice(0, PIPELINE_LIMITS.maxScanLength), rules, 'message', [], matches);
  return { output, matches };
}
