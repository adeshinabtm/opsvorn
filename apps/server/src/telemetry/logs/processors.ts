// Log pipeline processors. Each processor config is compiled once per pipeline version (regular
// expressions, grok rules, queries, expressions) into a function that transforms a WorkingLog in
// place. Configuration problems surface as ProcessorConfigError at compile time (and therefore at
// validation time in the API); run() may still throw on unexpected input, which the pipeline
// runner counts and isolates.
import { LOG_PROCESSOR_LABELS, type LogProcessor, type LogProcessorType, type LogStatus, type RedactPreset } from '../../shared/logs';
import { compileSearchMatcher, parseNumber, tryParseSearch } from '../../shared/search';
import { compileExpression } from './arithmetic';
import { type Attrs, attrPath, cleanName, deletePath, getPath, isPlainObject, setPath, stringify } from './attrs';
import { hashUnit } from './fingerprint';
import { compileGrokRule, matchGrok } from './grok';
import { LOG_SEARCH_MATCH } from './search';
import { parseUserAgent } from './useragent';
import { normalizeSpanId, normalizeTraceId, parseLogDate, statusFrom } from './values';

/** A log while it moves through pipelines (normalized; attributes are a private deep copy). */
export interface WorkingLog {
  timestamp: number;
  status: LogStatus;
  message: string;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  attributes: Attrs;
  tags: Record<string, string>;
  traceId: string | null;
  spanId: string | null;
}

export class ProcessorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProcessorConfigError';
  }
}

/** ok: applied · skipped: disabled or filtered out · nomatch: nothing to do · dropped: log excluded. */
export type ProcessorOutcome = 'ok' | 'skipped' | 'nomatch' | 'dropped';

export interface CompiledProcessor {
  index: number;
  type: LogProcessorType;
  label: string;
  enabled: boolean;
  run(log: WorkingLog): ProcessorOutcome;
}

type Body = (log: WorkingLog) => Exclude<ProcessorOutcome, 'skipped'>;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Compiles a search query into an in-memory matcher; null for an empty query (matches every log). */
export function compileQuery(query: string | null | undefined): ((log: WorkingLog) => boolean) | null {
  const q = (query ?? '').trim();
  if (!q) return null;
  const parsed = tryParseSearch(q);
  if (parsed.error) throw new ProcessorConfigError(`Invalid query "${q}": ${parsed.error.message}`);
  if (parsed.node.type === 'all') return null;
  return compileSearchMatcher(parsed.node, LOG_SEARCH_MATCH);
}

const RESERVED: Record<string, (log: WorkingLog) => unknown> = {
  message: (l) => l.message,
  status: (l) => l.status,
  service: (l) => l.service,
  host: (l) => l.host,
  source: (l) => l.source,
  env: (l) => l.env,
  trace_id: (l) => l.traceId,
  span_id: (l) => l.spanId,
};

/**
 * Reads a field by its search name: "@http.method" (attribute), "service" (reserved field),
 * "tags.team" or "team" (tag). A bare name that is not a tag falls back to the attribute.
 */
export function readField(log: WorkingLog, field: string): unknown {
  if (field.startsWith('@')) return getPath(log.attributes, field.slice(1));
  const reserved = RESERVED[field];
  if (reserved) return reserved(log);
  if (field.startsWith('tags.')) return log.tags[field.slice(5)];
  return log.tags[field] ?? getPath(log.attributes, field);
}

const scalarText = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;

/** Reader for processors whose source is "message" (the log message) or an attribute path. */
function sourceReader(source: string | undefined, fallback: string): (log: WorkingLog) => string | undefined {
  const path = source?.trim() || fallback;
  if (path === 'message') return (log) => log.message;
  const p = attrPath(path);
  if (!p) throw new ProcessorConfigError('Source is empty');
  return (log) => scalarText(getPath(log.attributes, p));
}

const joinPath = (prefix: string | undefined, path: string) => {
  const p = prefix ? attrPath(prefix.trim()) : '';
  return p ? `${p}.${path}` : path;
};

function requireTarget(target: string | undefined, what = 'Target'): string {
  const t = attrPath((target ?? '').trim());
  if (!t) throw new ProcessorConfigError(`${what} attribute is required`);
  return t;
}

function requireSources(sources: string[] | undefined): string[] {
  const list = (sources ?? []).map((s) => attrPath(s.trim())).filter(Boolean);
  if (list.length === 0) throw new ProcessorConfigError('Add at least one source attribute');
  return list;
}

const has = (v: unknown) => v !== undefined && v !== null;

function userRegExp(pattern: string, flags: string): RegExp {
  try {
    return new RegExp(pattern.replace(/\(\?P</g, '(?<'), flags);
  } catch (err) {
    throw new ProcessorConfigError(`Invalid regular expression: ${errorText(err).replace(/^Invalid regular expression: /, '')}`);
  }
}

const NUMERIC = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const toNumberish = (v: string): string | number => (v.length <= 15 && NUMERIC.test(v) ? Number(v) : v);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const KV_KEY = /^[A-Za-z_@][\w.@-]{0,99}$/;
const MAX_KV_PAIRS = 200;

// ------------------------------------------------------------------------------------- redaction

const SENSITIVE_KEY = /^(?:password|passwd|pwd|pass|secret|token|api[_-]?key|apikey|x-api-key|authorization|auth|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|session[_-]?id|cookie|set-cookie|credentials?)$/i;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

type Replacer = (s: string) => string;

function presetReplacers(preset: RedactPreset, replacement: string): Replacer[] {
  const all = (re: RegExp, fn: (m: string, ...g: string[]) => string = () => replacement): Replacer => (s) => s.replace(re, fn as (m: string) => string);
  switch (preset) {
    case 'email':
      return [all(/(?<![\w.%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g)];
    case 'credit_card':
      // Card numbers start with 2–6 (Mastercard, Amex, Visa, Discover…) and pass the Luhn check.
      return [
        all(/(?<![\d-])[2-6](?:[ -]?\d){12,18}(?![\d-])/g, (m) => {
          const digits = m.replace(/\D/g, '');
          return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? replacement : m;
        }),
      ];
    case 'ipv4':
      return [all(/(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.]*\d)/g)];
    case 'bearer_token':
      return [all(/\b(Bearer|Basic|Token|Digest)(\s+)[A-Za-z0-9\-._~+/]{8,}=*/gi, (_m, scheme, space) => `${scheme}${space}${replacement}`)];
    case 'jwt':
      return [all(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g)];
    case 'api_key':
      return [
        all(
          /\b((?:api[_-]?key|apikey|x-api-key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|secret|token)["']?\s*[:=]\s*["']?)([^\s"'&,;}\]]+)/gi,
          (_m, prefix) => `${prefix}${replacement}`,
        ),
        // Well-known credential formats.
        all(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g),
        all(/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g),
        all(/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g),
        all(/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g),
        all(/\bsk-[A-Za-z0-9_-]{20,}\b/g),
        all(/\bAIza[0-9A-Za-z_-]{35}\b/g),
      ];
  }
}

// ------------------------------------------------------------------------------------- URLs

function parseUrlDetails(raw: string): Attrs | null {
  const s = raw.trim().slice(0, 8192);
  if (!s) return null;
  let url: URL;
  let relative = false;
  try {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) url = new URL(s);
    else {
      url = new URL(s.startsWith('/') ? s : `/${s}`, 'http://relative.invalid');
      relative = true;
    }
  } catch {
    return null;
  }
  const out: Attrs = {};
  if (!relative) {
    out.scheme = url.protocol.replace(/:$/, '');
    out.host = url.hostname;
    if (url.port) out.port = Number(url.port);
  }
  out.path = url.pathname;
  const query: Attrs = {};
  let n = 0;
  for (const [k, v] of url.searchParams) {
    if (k === '__proto__' || ++n > 100) continue;
    const prev = query[k];
    if (prev === undefined) query[k] = v;
    else if (Array.isArray(prev)) prev.push(v);
    else query[k] = [prev, v];
  }
  if (n > 0) out.queryString = query;
  if (url.hash.length > 1) out.fragment = url.hash.slice(1);
  return out;
}

// ------------------------------------------------------------------------------------- compile

function compileBody(p: LogProcessor): Body {
  switch (p.type) {
    case 'grok': {
      const rules = (p.rules ?? []).map((r) => r.trim()).filter(Boolean);
      if (rules.length === 0) throw new ProcessorConfigError('Add at least one parsing rule');
      for (const name of Object.keys(p.patterns ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new ProcessorConfigError(`Invalid pattern name "${name}"`);
      }
      const compiled = rules.map((rule, i) => {
        try {
          return compileGrokRule(rule, { patterns: p.patterns, partial: p.partial });
        } catch (err) {
          throw new ProcessorConfigError(`Rule ${i + 1}: ${errorText(err)}`);
        }
      });
      const read = sourceReader(p.source, 'message');
      return (log) => {
        const v = read(log);
        if (v === undefined) return 'nomatch';
        const pairs = matchGrok(compiled, v);
        if (!pairs) return 'nomatch';
        for (const [path, value] of pairs) setPath(log.attributes, path, value);
        return 'ok';
      };
    }

    case 'regex': {
      if (!p.pattern?.trim()) throw new ProcessorConfigError('Pattern is required');
      const re = userRegExp(p.pattern, p.caseInsensitive ? 'si' : 's');
      const names = [...re.source.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)].map((m) => m[1]!);
      if (names.length === 0) throw new ProcessorConfigError('Use named groups, e.g. (?<http__method>[A-Z]+), to extract attributes');
      const targets = names.map((n) => [n, joinPath(p.target, n.replace(/__/g, '.'))] as const);
      const read = sourceReader(p.source, 'message');
      return (log) => {
        const v = read(log);
        if (v === undefined) return 'nomatch';
        const m = re.exec(v);
        if (!m?.groups) return 'nomatch';
        for (const [group, path] of targets) {
          const value = m.groups[group];
          if (value !== undefined) setPath(log.attributes, path, value);
        }
        return 'ok';
      };
    }

    case 'json': {
      const read = sourceReader(p.source, 'message');
      const target = p.target?.trim() ? attrPath(p.target.trim()) : null;
      const override = p.override ?? true;
      return (log) => {
        const v = read(log)?.trim();
        if (!v || !(v.startsWith('{') || v.startsWith('['))) return 'nomatch';
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          return 'nomatch';
        }
        if (target) {
          if (override || !has(getPath(log.attributes, target))) setPath(log.attributes, target, parsed);
          return 'ok';
        }
        if (!isPlainObject(parsed)) return 'nomatch';
        for (const [k, value] of Object.entries(parsed)) {
          if (k === '__proto__') continue;
          if (override || !has(log.attributes[k])) log.attributes[k] = value;
        }
        return 'ok';
      };
    }

    case 'kv': {
      const kvSep = p.kvSeparator ?? '=';
      const pairSep = p.pairSeparator ?? '';
      const quotes = [...new Set(p.quotes ?? `"'`)];
      if (!kvSep || kvSep.length > 5) throw new ProcessorConfigError('Key-value separator must be 1–5 characters');
      if (pairSep.length > 5) throw new ProcessorConfigError('Pair separator must be at most 5 characters');
      if (pairSep && pairSep === kvSep) throw new ProcessorConfigError('Separators must differ');
      if (quotes.length > 4 || quotes.some((q) => /[\w\s]/.test(q))) throw new ProcessorConfigError('Quotes must be up to 4 punctuation characters');
      const convert = p.convertNumbers ?? true;
      const override = p.override ?? true;
      const read = sourceReader(p.source, 'message');
      const unquote = (v: string) => {
        if (v.length >= 2 && quotes.includes(v[0]!) && v[v.length - 1] === v[0]) return v.slice(1, -1);
        return v;
      };
      const store = (log: WorkingLog, key: string, raw: string) => {
        const path = joinPath(p.target, key);
        if (!override && has(getPath(log.attributes, path))) return;
        setPath(log.attributes, path, convert ? toNumberish(raw) : raw);
      };

      if (pairSep) {
        return (log) => {
          const v = read(log);
          if (v === undefined) return 'nomatch';
          let n = 0;
          for (const part of v.split(pairSep)) {
            const at = part.indexOf(kvSep);
            if (at <= 0) continue;
            const key = part.slice(0, at).trim();
            if (!KV_KEY.test(key)) continue;
            store(log, key, unquote(part.slice(at + kvSep.length).trim()));
            if (++n >= MAX_KV_PAIRS) break;
          }
          return n > 0 ? 'ok' : 'nomatch';
        };
      }

      const quoted = quotes.map((q) => {
        const e = escapeRegExp(q);
        return `${e}((?:[^${e}\\\\]|\\\\.)*)${e}`;
      });
      const re = new RegExp(`(?<![\\w.@-])([A-Za-z_@][\\w.@-]{0,99})${escapeRegExp(kvSep)}(?:${[...quoted, '([^\\s]*)'].join('|')})`, 'g');
      return (log) => {
        const v = read(log);
        if (v === undefined) return 'nomatch';
        let n = 0;
        for (const m of v.matchAll(re)) {
          let value: string | undefined;
          for (let i = 2; i < m.length && value === undefined; i++) value = m[i];
          let raw = value ?? '';
          // An unquoted value does not include sentence punctuation: "user=bob, id=7".
          if (m[m.length - 1] !== undefined) raw = raw.replace(/[,;]$/, '');
          store(log, m[1]!, raw);
          if (++n >= MAX_KV_PAIRS) break;
        }
        return n > 0 ? 'ok' : 'nomatch';
      };
    }

    case 'remap': {
      const sourceType = p.sourceType ?? 'attribute';
      const targetType = p.targetType ?? 'attribute';
      const sources = (p.sources ?? []).map((s) => (sourceType === 'tag' ? s.trim().replace(/^tags\./, '') : attrPath(s.trim()))).filter(Boolean);
      if (sources.length === 0) throw new ProcessorConfigError('Add at least one source');
      const target = targetType === 'tag' ? (p.target ?? '').trim().replace(/^tags\./, '') : attrPath((p.target ?? '').trim());
      if (!target) throw new ProcessorConfigError('Target is required');
      const format = p.targetFormat ?? 'auto';
      const read = (log: WorkingLog, key: string, type: 'attribute' | 'tag') => (type === 'tag' ? log.tags[key] : getPath(log.attributes, key));
      const convert = (v: unknown): unknown => {
        switch (format) {
          case 'auto':
            return v;
          case 'string':
            return stringify(v);
          case 'integer': {
            const n = parseNumber(typeof v === 'string' ? v.trim() : v);
            return n === null ? undefined : Math.trunc(n);
          }
          case 'double':
            return parseNumber(typeof v === 'string' ? v.trim() : v) ?? undefined;
        }
      };
      return (log) => {
        let source: string | null = null;
        let value: unknown;
        for (const s of sources) {
          value = read(log, s, sourceType);
          if (has(value)) {
            source = s;
            break;
          }
        }
        if (source === null) return 'nomatch';
        const same = sourceType === targetType && source === target;
        if (!same && !(p.overrideOnConflict ?? false) && has(read(log, target, targetType))) return 'nomatch';
        const converted = convert(value);
        if (converted === undefined) return 'nomatch';
        if (!same && !(p.preserveSource ?? false)) {
          if (sourceType === 'tag') delete log.tags[source];
          else deletePath(log.attributes, source);
        }
        if (targetType === 'tag') log.tags[target] = stringify(converted);
        else setPath(log.attributes, target, converted);
        return 'ok';
      };
    }

    case 'status_remapper': {
      const sources = requireSources(p.sources);
      return (log) => {
        for (const s of sources) {
          const status = statusFrom(getPath(log.attributes, s), { pino: true });
          if (status) {
            log.status = status;
            return 'ok';
          }
        }
        return 'nomatch';
      };
    }

    case 'service_remapper': {
      const sources = requireSources(p.sources);
      return (log) => {
        for (const s of sources) {
          const name = cleanName(getPath(log.attributes, s));
          if (name) {
            log.service = name;
            return 'ok';
          }
        }
        return 'nomatch';
      };
    }

    case 'message_remapper': {
      const sources = requireSources(p.sources);
      return (log) => {
        for (const s of sources) {
          const v = getPath(log.attributes, s);
          if (has(v)) {
            log.message = stringify(v);
            return 'ok';
          }
        }
        return 'nomatch';
      };
    }

    case 'date_remapper': {
      const sources = requireSources(p.sources);
      const format = p.format ?? 'auto';
      return (log) => {
        for (const s of sources) {
          const ms = parseLogDate(getPath(log.attributes, s), format);
          if (ms !== null) {
            log.timestamp = ms;
            return 'ok';
          }
        }
        return 'nomatch';
      };
    }

    case 'trace_id_remapper': {
      const traces = (p.sources ?? []).map((s) => attrPath(s.trim())).filter(Boolean);
      const spans = (p.spanSources ?? []).map((s) => attrPath(s.trim())).filter(Boolean);
      if (traces.length === 0 && spans.length === 0) throw new ProcessorConfigError('Add a trace id or span id source');
      return (log) => {
        let changed = false;
        for (const s of traces) {
          const id = normalizeTraceId(getPath(log.attributes, s));
          if (id) {
            log.traceId = id;
            changed = true;
            break;
          }
        }
        for (const s of spans) {
          const id = normalizeSpanId(getPath(log.attributes, s));
          if (id) {
            log.spanId = id;
            changed = true;
            break;
          }
        }
        return changed ? 'ok' : 'nomatch';
      };
    }

    case 'category': {
      const target = requireTarget(p.target);
      if (!p.rules?.length) throw new ProcessorConfigError('Add at least one category');
      const rules = p.rules.map((r, i) => {
        try {
          return { match: compileQuery(r.query), value: r.value };
        } catch (err) {
          throw new ProcessorConfigError(`Category ${i + 1}: ${errorText(err)}`);
        }
      });
      return (log) => {
        for (const r of rules) {
          if (!r.match || r.match(log)) {
            setPath(log.attributes, target, r.value);
            return 'ok';
          }
        }
        return 'nomatch';
      };
    }

    case 'string_builder': {
      const target = requireTarget(p.target);
      const template = p.template ?? '';
      const parts: Array<{ text: string } | { ref: string }> = [];
      let last = 0;
      for (const m of template.matchAll(/%\{([^}]*)\}/g)) {
        if (m.index! > last) parts.push({ text: template.slice(last, m.index) });
        const ref = m[1]!.trim();
        if (!ref) throw new ProcessorConfigError('Empty %{} reference in template');
        parts.push({ ref });
        last = m.index! + m[0].length;
      }
      if (last < template.length) parts.push({ text: template.slice(last) });
      if (parts.length === 0) throw new ProcessorConfigError('Template is required');
      const replaceMissing = p.replaceMissing ?? false;
      return (log) => {
        let out = '';
        for (const part of parts) {
          if ('text' in part) {
            out += part.text;
            continue;
          }
          const v = readField(log, part.ref);
          if (!has(v)) {
            if (!replaceMissing) return 'nomatch';
            continue;
          }
          out += stringify(v);
        }
        setPath(log.attributes, target, out);
        return 'ok';
      };
    }

    case 'arithmetic': {
      const target = requireTarget(p.target);
      let expr: ReturnType<typeof compileExpression>;
      try {
        expr = compileExpression(p.expression ?? '');
      } catch (err) {
        throw new ProcessorConfigError(errorText(err));
      }
      const missing = p.replaceMissing ? 0 : null;
      return (log) => {
        const value = expr.evaluate((path) => parseNumber(getPath(log.attributes, path)), missing);
        if (value === null) return 'nomatch';
        setPath(log.attributes, target, value);
        return 'ok';
      };
    }

    case 'lookup': {
      const target = requireTarget(p.target);
      if (!p.source?.trim()) throw new ProcessorConfigError('Source attribute is required');
      const read = sourceReader(p.source, 'message');
      const entries = Object.entries(p.table ?? {});
      if (entries.length === 0 && p.defaultValue === undefined) throw new ProcessorConfigError('Add at least one lookup entry');
      const ci = p.caseInsensitive ?? false;
      const table = new Map(entries.map(([k, v]) => [ci ? k.toLowerCase() : k, v] as const));
      return (log) => {
        const v = read(log);
        if (v === undefined) return 'nomatch';
        const mapped = table.get(ci ? v.toLowerCase() : v) ?? p.defaultValue;
        if (mapped === undefined) return 'nomatch';
        setPath(log.attributes, target, mapped);
        return 'ok';
      };
    }

    case 'url_parser': {
      const read = sourceReader(p.source, 'http.url');
      const target = attrPath(p.target?.trim() || 'http.url_details');
      return (log) => {
        const v = read(log);
        const details = v ? parseUrlDetails(v) : null;
        if (!details) return 'nomatch';
        setPath(log.attributes, target, details);
        return 'ok';
      };
    }

    case 'user_agent_parser': {
      const read = sourceReader(p.source, 'http.useragent');
      const target = attrPath(p.target?.trim() || 'http.useragent_details');
      return (log) => {
        const v = read(log);
        if (!v) return 'nomatch';
        setPath(log.attributes, target, parseUserAgent(v));
        return 'ok';
      };
    }

    case 'exclusion': {
      const match = compileQuery(p.query);
      const rate = Math.min(1, Math.max(0, Number.isFinite(p.rate) ? p.rate! : 0));
      return (log) => {
        if (match && !match(log)) return 'nomatch';
        if (rate > 0 && hashUnit(sampleKey(log)) < rate) return 'ok';
        return 'dropped';
      };
    }

    case 'redact': {
      const replacement = p.replacement ?? '[REDACTED]';
      const presets = [...new Set(p.presets ?? [])];
      const replacers: Replacer[] = presets.flatMap((preset) => presetReplacers(preset, replacement));
      for (const [i, pattern] of (p.patterns ?? []).entries()) {
        if (!pattern) continue;
        const re = userRegExp(pattern, 'g');
        if (new RegExp(re.source).test('')) throw new ProcessorConfigError(`Pattern ${i + 1} matches empty text`);
        replacers.push((s) => s.replace(re, () => replacement));
      }
      if (replacers.length === 0) throw new ProcessorConfigError('Choose a preset or add a pattern to redact');
      const keys = presets.includes('api_key');
      const redact = (s: string) => {
        let out = s;
        for (const r of replacers) out = r(out);
        return out;
      };
      const sources = (p.sources ?? []).map((s) => s.trim()).filter(Boolean);
      const everything = sources.length === 0;
      const redactMessage = everything || sources.includes('message');
      const attributePaths = sources.filter((s) => s !== 'message').map(attrPath);

      return (log) => {
        let changed = false;
        const walk = (value: unknown, key: string | null): unknown => {
          if (typeof value === 'string') {
            const out = keys && key !== null && SENSITIVE_KEY.test(key) && value ? replacement : redact(value);
            if (out !== value) changed = true;
            return out;
          }
          if (typeof value === 'number' && keys && key !== null && SENSITIVE_KEY.test(key)) {
            changed = true;
            return replacement;
          }
          if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) value[i] = walk(value[i], key);
          } else if (isPlainObject(value)) {
            for (const k of Object.keys(value)) value[k] = walk(value[k], k);
          }
          return value;
        };
        if (redactMessage) {
          const m = redact(log.message);
          if (m !== log.message) {
            log.message = m;
            changed = true;
          }
        }
        if (everything) walk(log.attributes, null);
        else {
          for (const path of attributePaths) {
            const v = getPath(log.attributes, path);
            if (v === undefined) continue;
            const out = walk(v, path.split('.').pop() ?? path);
            if (out !== v) setPath(log.attributes, path, out);
          }
        }
        return changed ? 'ok' : 'nomatch';
      };
    }

    case 'add_tag': {
      const tags = Object.entries(p.tags ?? {}).filter(([k]) => k.trim() && k !== '__proto__');
      if (tags.length === 0) throw new ProcessorConfigError('Add at least one tag');
      const override = p.override ?? false;
      return (log) => {
        let changed = false;
        for (const [k, v] of tags) {
          if (!override && log.tags[k] !== undefined) continue;
          log.tags[k] = String(v);
          changed = true;
        }
        return changed ? 'ok' : 'nomatch';
      };
    }

    case 'set_attribute': {
      const attrs = Object.entries(p.attributes ?? {}).map(([k, v]) => [attrPath(k.trim()), v] as const);
      if (attrs.length === 0 || attrs.some(([k]) => !k)) throw new ProcessorConfigError('Add at least one attribute');
      const override = p.override ?? false;
      return (log) => {
        let changed = false;
        for (const [k, v] of attrs) {
          if (!override && has(getPath(log.attributes, k))) continue;
          setPath(log.attributes, k, v);
          changed = true;
        }
        return changed ? 'ok' : 'nomatch';
      };
    }
  }
}

/** Sampling identity: all logs of a trace share a decision; other logs hash their own content. */
function sampleKey(log: WorkingLog): string {
  return log.traceId ?? `${log.timestamp}\u0001${log.service ?? ''}\u0001${log.host ?? ''}\u0001${log.message.slice(0, 512)}`;
}

/** Compiles a processor; throws ProcessorConfigError for invalid configuration. */
export function compileProcessor(p: LogProcessor, index: number): CompiledProcessor {
  const label = p.name?.trim() || LOG_PROCESSOR_LABELS[p.type] || p.type;
  let filter: ((log: WorkingLog) => boolean) | null;
  try {
    filter = compileQuery(p.filter);
  } catch (err) {
    throw new ProcessorConfigError(`Filter: ${errorText(err)}`);
  }
  const body = compileBody(p);
  const enabled = p.enabled !== false;
  return {
    index,
    type: p.type,
    label,
    enabled,
    run(log) {
      if (!enabled || (filter && !filter(log))) return 'skipped';
      return body(log);
    },
  };
}
