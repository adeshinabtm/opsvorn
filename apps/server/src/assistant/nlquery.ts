// Natural language → query for the logs, traces and metrics explorers. The built-in model maps the
// question with rules (services, statuses, HTTP codes, hosts, phrases, durations, aggregations,
// group-bys); real models get the grammar, the known services and candidate metrics and answer in
// JSON. Every query is checked with the same parsers the explorers use before it is returned.
import { z } from 'zod';
import type { AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import { errorMessage, forbidden } from '../lib/util';
import type { AiProviderRef, AiQueryResult, AiQuerySource } from '../shared/assistant';
import { defaultAggregator, tryParseMetricExpression } from '../shared/metrics-query';
import type { MetricNameSuggestion } from '../shared/metrics';
import { tryParseSearch } from '../shared/search';
import { listMetricNames, metricTagKeys } from '../telemetry/metrics/catalog';
import { rangeIn } from './demo-model';
import { extractJson, modelClient, ProviderError, type ChatMessage } from './providers';
import { DEMO_REF, getAiSettings, markProviderUsed, resolveProvider, type ResolvedProvider } from './settings';
import { knownServices, servicesInText } from './targets';
import { clip, lowerFirst, searchValue } from './tool-kit';
import { checkDailyLimit, costOf, recordUsage } from './usage';

export const querySchema = z.object({
  source: z.enum(['metrics', 'logs', 'spans']),
  text: z.string().trim().min(1).max(1000),
  current: z.string().max(4000).optional(),
});

interface Translation {
  query: string;
  explanation: string;
  range: string | null;
}

const and = (parts: string[]) => (parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);
const phrase = (s: string) => (/\s/.test(s) || !/^[\w.\-/*]+$/.test(s) ? `"${s.replace(/["\\]/g, '\\$&')}"` : s);

/** The question asks to narrow the query already in the explorer rather than start over. */
const REFINE = /^\s*(and|also|only|just|but|plus|add|exclude|excluding|without|except|now|narrow|filter|limit)\b/i;

// ------------------------------------------------------------------------------------------ logs + spans

const KEYWORDS: Array<[RegExp, string]> = [
  [/\btime[ds]?\s*out\b|\btimeouts?\b/i, 'timeout'],
  [/\bconnection refused\b/i, '"connection refused"'],
  [/\bconnection reset\b/i, '"connection reset"'],
  [/\bout of memory\b|\boom(?:killed)?\b/i, '"out of memory"'],
  [/\bdeadlocks?\b/i, 'deadlock'],
  [/\bpanics?\b/i, 'panic'],
  [/\brate.?limit(?:ed|ing)?\b|\bthrottl(?:ed|ing)\b/i, '"rate limit"'],
  [/\b(?:card )?declines?d?\b/i, 'declined'],
];

const STOP = new Set(
  'a an the and or of for from in on at to with by show me find get list all any some logs log traces trace spans span requests request that which where were was is are be been have has had last past hour hours minutes minute day days week today please what why how when who errors error'.split(
    ' ',
  ),
);

function searchFromText(text: string, source: 'logs' | 'spans', services: string[]): { parts: string[]; said: string[] } {
  const parts: string[] = [];
  const said: string[] = [];
  const lower = text.toLowerCase();

  // Services, with exclusions ("except search", "not checkout").
  const mentioned = servicesInText(text, services);
  const excluded = mentioned.filter((s) => new RegExp(`\\b(?:except|excluding|exclude|not|without|other than)\\s+(?:the\\s+)?${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
  const included = mentioned.filter((s) => !excluded.includes(s));
  if (included.length === 1) {
    parts.push(`service:${searchValue(included[0]!)}`);
    said.push(`service is ${included[0]}`);
  } else if (included.length > 1) {
    parts.push(`service:(${included.map(searchValue).join(' OR ')})`);
    said.push(`service is ${included.join(' or ')}`);
  }
  for (const s of excluded) {
    parts.push(`-service:${searchValue(s)}`);
    said.push(`service is not ${s}`);
  }

  // Status.
  if (source === 'logs') {
    const status = /\b(critical|fatal|panic)\b/i.test(text)
      ? 'critical'
      : /\b(errors?|erroring|failures?|failed|failing|exceptions?)\b/i.test(text)
        ? 'error'
        : /\b(warn|warnings?)\b/i.test(text)
          ? 'warn'
          : /\bdebug\b/i.test(text)
            ? 'debug'
            : /\binfo\b/i.test(text)
              ? 'info'
              : null;
    if (status === 'error' && /\b(warn|warnings?)\b/i.test(text)) {
      parts.push('status:(error OR warn)');
      said.push('status is error or warn');
    } else if (status) {
      parts.push(`status:${status}`);
      said.push(`status is ${status}`);
    }
  } else if (/\b(errors?|erroring|failures?|failed|failing|exceptions?|broken)\b/i.test(text)) {
    parts.push('status:error');
    said.push('the span failed');
  } else if (/\b(successful|succeeded|ok)\b/i.test(text)) {
    parts.push('status:ok');
    said.push('the span succeeded');
  }

  // HTTP status codes.
  const klass = /\b([1-5])xx\b/i.exec(text);
  const code = /\b(?:status|code|http|returned|returning|returns|with)\s*(?:code\s*)?([1-5]\d\d)\b/i.exec(text) ?? /\b([45]\d\d)s?\b(?=\s*(?:errors?|responses?|status|codes?))/i.exec(text);
  if (klass) {
    parts.push(`@http.status_code:[${klass[1]}00 TO ${klass[1]}99]`);
    said.push(`the HTTP status is ${klass[1]}xx`);
  } else if (code) {
    parts.push(`@http.status_code:${code[1]}`);
    said.push(`the HTTP status is ${code[1]}`);
  }

  // Latency (spans).
  if (source === 'spans') {
    const slow = /\b(?:slower than|longer than|over|above|more than|greater than|exceeding|at least|taking|took|>=?)\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i.exec(text);
    if (slow) {
      const u = slow[2]!.toLowerCase();
      const unit = u.startsWith('ms') || u.startsWith('milli') ? 'ms' : u.startsWith('m') ? 'm' : 's';
      parts.push(`@duration:>${slow[1]}${unit}`);
      said.push(`it took longer than ${slow[1]}${unit}`);
    } else if (/\bslow(?:est)?\b/i.test(text)) {
      parts.push('@duration:>1s');
      said.push('it took longer than 1s');
    }
    const endpoint = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w\-/.{}:]*)/i.exec(text);
    const path = endpoint ? null : /(?:^|\s)(\/[\w\-/.{}:]+)/.exec(text);
    if (endpoint) {
      parts.push(`resource_name:"${endpoint[1]!.toUpperCase()} ${endpoint[2]}"`);
      said.push(`the endpoint is ${endpoint[1]!.toUpperCase()} ${endpoint[2]}`);
    } else if (path) {
      parts.push(`resource_name:*${path[1]}*`);
      said.push(`the endpoint contains ${path[1]}`);
    }
  }

  // Environment.
  const env = /\b(?:in|on|from)\s+(prod|production|staging|stage|dev|development|qa)\b/i.exec(text) ?? /\b(prod|production|staging|dev|qa)\s+(?:env|environment)\b/i.exec(text);
  if (env) {
    const e = env[1]!.toLowerCase();
    const glob = e.startsWith('prod') ? 'prod*' : e.startsWith('stag') ? 'stag*' : e.startsWith('dev') ? 'dev*' : e;
    parts.push(`env:${glob}`);
    said.push(`the environment is ${e}`);
  }

  // Host and trace id.
  const host = /\bhosts?\s*(?:named|called|:|=)?\s*([a-z0-9][\w.\-*]*\d[\w.\-*]*|[a-z0-9][\w\-*]*-[\w.\-*]+)/i.exec(text);
  if (host) {
    parts.push(`host:${searchValue(host[1]!)}`);
    said.push(`the host is ${host[1]}`);
  }
  const traceId = /\b([0-9a-f]{32})\b/i.exec(text);
  if (traceId) {
    parts.push(`trace_id:${traceId[1]!.toLowerCase()}`);
    said.push(`the trace id is ${traceId[1]!.toLowerCase()}`);
  }

  // Calls to a hostname (spans) or mentions of it (logs).
  const domain = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|io|org|dev|cloud|internal|local|svc|co|ai|app))\b/i.exec(text.replace(/\S+@\S+/g, ''));
  if (domain && !mentioned.includes(domain[1]!)) {
    if (source === 'spans') {
      parts.push(`@peer.service:${searchValue(domain[1]!.toLowerCase())}`);
      said.push(`it calls ${domain[1]!.toLowerCase()}`);
    } else {
      parts.push(phrase(domain[1]!.toLowerCase()));
      said.push(`the message mentions ${domain[1]!.toLowerCase()}`);
    }
  }

  // Free text: quoted phrases, "mentioning …", well-known failure words.
  const quotedAll = [...text.matchAll(/["“']([^"”']{2,80})["”']/g)].map((m) => m[1]!.trim());
  for (const q of quotedAll) {
    parts.push(phrase(q));
    said.push(`the message contains "${q}"`);
  }
  if (!quotedAll.length) {
    const about = /\b(?:mentioning|containing|contains|matching|saying|about|with the (?:word|text|message)|that (?:say|mention|contain)s?)\s+([\w.\-]+(?:\s+[\w.\-]+)?)/i.exec(text);
    const words = about?.[1]?.split(/\s+/).filter((w) => !STOP.has(w.toLowerCase()) && !/^(last|past)$/i.test(w)) ?? [];
    if (words.length) {
      const p = words.join(' ');
      parts.push(phrase(p));
      said.push(`the message contains "${p}"`);
    }
    for (const [re, term] of KEYWORDS) {
      if (re.test(lower) && !parts.some((x) => x.toLowerCase().includes(term.replace(/"/g, '').split(' ')[0]!))) {
        parts.push(term);
        said.push(`the message mentions ${term.replace(/"/g, '')}`);
      }
    }
  }
  return { parts, said };
}

function translateSearch(source: 'logs' | 'spans', text: string, current: string | undefined, services: string[]): Translation {
  const { parts, said } = searchFromText(text, source, services);
  const noun = source === 'logs' ? 'Logs' : 'Spans';
  let query = parts.join(' ');
  let explanation = said.length ? `${noun} where ${and(said)}.` : '';
  if (!parts.length) {
    // Nothing recognized: search the significant words as text.
    const words = text
      .replace(/["“”']/g, ' ')
      .split(/[^\w.\-]+/)
      .filter((w) => w.length > 2 && !STOP.has(w.toLowerCase()) && !/^\d+[mhdw]?$/i.test(w))
      .slice(0, 3);
    query = words.map((w) => phrase(w.toLowerCase())).join(' ');
    explanation = words.length ? `${noun} containing ${words.map((w) => `"${w.toLowerCase()}"`).join(' and ')}.` : `All ${noun.toLowerCase()}: nothing in the question maps to a filter.`;
  }
  const cur = current?.trim();
  if (cur && REFINE.test(text) && query) {
    query = `${/\bOR\b/.test(cur) ? `(${cur})` : cur} ${query}`;
    explanation = `Narrowed the current query: ${lowerFirst(explanation)}`;
  }
  return { query, explanation, range: rangeIn(text) };
}

// ------------------------------------------------------------------------------------------ metrics

const METRIC_WORDS: Array<[RegExp, string[]]> = [
  [/\bcpu\b|\bprocessor\b/i, ['cpu']],
  [/\b(memory|mem|ram|heap|rss)\b/i, ['mem', 'memory', 'heap']],
  [/\b(disk|filesystem|storage|volume)\b/i, ['disk', 'filesystem']],
  [/\b(network|bandwidth|bytes (?:in|out|sent|received))\b/i, ['net', 'network']],
  [/\bload(?: average)?\b/i, ['load']],
  [/\b(latency|duration|response time|slow|slowness)\b/i, ['duration', 'latency']],
  [/\b(requests?|throughput|rps|hits|traffic|calls)\b/i, ['request', 'hits', 'calls']],
  [/\b(errors?|failures?|exceptions?)\b/i, ['error', 'fail']],
  [/\b(tokens?|llm|model)\b/i, ['token']],
  [/\b(queue|backlog|lag)\b/i, ['queue', 'lag']],
  [/\b(connections?|pool)\b/i, ['connection', 'pool']],
  [/\b(gc|garbage)\b/i, ['gc']],
  [/\b(uptime|availability)\b/i, ['uptime', 'up']],
];

const TAG_ALIASES = {
  service: ['service', 'service.name', 'service_name'],
  host: ['host', 'host.name', 'hostname'],
  env: ['env', 'deployment.environment', 'environment'],
  region: ['region', 'cloud.region', 'aws.region'],
  zone: ['zone', 'availability_zone', 'availability-zone', 'cloud.availability_zone'],
};
type TagKind = keyof typeof TAG_ALIASES;

/** Everyday words for a tag ("by machine", "per az"). */
const TAG_WORDS: Record<string, TagKind> = {
  service: 'service',
  app: 'service',
  application: 'service',
  host: 'host',
  machine: 'host',
  node: 'host',
  server: 'host',
  instance: 'host',
  env: 'env',
  environment: 'env',
  region: 'region',
  zone: 'zone',
  az: 'zone',
};

/** Words after "by" / "per" that are units or filler, not tags ("requests per second"). */
const NOT_TAGS = /^(\d+|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|far)$/i;

const PERCENTILE = /\b(?:p|percentile\s*)(50|75|90|95|99)\b|\b(50|75|90|95|99)(?:th)?\s*percentile\b/i;

/** The tag key on this metric that a group-by word means, with a note when it had to substitute or gave up. */
function groupKey(word: string, keys: Set<string>, keyFor: (kind: TagKind) => string | null): { key: string | null; note?: string } {
  if (keys.has(word)) return { key: word };
  const lower = word.toLowerCase();
  const forms = [...new Set([lower, lower.replace(/s$/, ''), lower.replace(/es$/, '')])];
  for (const f of forms) {
    const kind = TAG_WORDS[f];
    const key = (kind ? keyFor(kind) : null) ?? (keys.has(f) ? f : null);
    if (key) return { key };
  }
  // Dotted OpenTelemetry keys: "route" → http.route, "pod" → k8s.pod.name.
  for (const f of forms) {
    const key = [...keys].filter((k) => k.toLowerCase().split(/[._-]/).includes(f)).sort((a, b) => a.length - b.length)[0];
    if (key) return { key };
  }
  const zone = forms.includes('region') ? keyFor('zone') : null;
  if (zone) return { key: zone, note: 'It has no region tag, so availability zones stand in for regions.' };
  return { key: null, note: `It has no ${word} tag.` };
}

function aggregatorIn(text: string, type: string): { agg: string; said: string } | null {
  const pct = PERCENTILE.exec(text);
  if (pct && type === 'distribution') return { agg: `p${pct[1] ?? pct[2]}`, said: `p${pct[1] ?? pct[2]}` };
  if (/\bmedian\b/i.test(text) && type === 'distribution') return { agg: 'p50', said: 'Median (p50)' };
  if (pct || /\b(max|maximum|peak|highest|worst)\b/i.test(text)) return { agg: 'max', said: 'Maximum' };
  if (/\b(min|minimum|lowest)\b/i.test(text)) return { agg: 'min', said: 'Minimum' };
  if (/\b(average|avg|mean|typical)\b/i.test(text)) return { agg: 'avg', said: 'Average' };
  if (/\b(total|sum|overall|combined|number of|how many)\b/i.test(text)) return { agg: 'sum', said: 'Total' };
  return null;
}

async function candidateMetrics(ctx: Ctx, text: string, current: string | undefined): Promise<MetricNameSuggestion[]> {
  const seen = new Map<string, MetricNameSuggestion>();
  const add = (list: MetricNameSuggestion[]) => list.forEach((m) => seen.set(m.name, m));
  for (const m of text.matchAll(/\b([a-z][\w]*(?:\.[\w]+)+)\b/gi)) add(await listMetricNames(ctx, { q: m[1]!, limit: 5 }));
  for (const [re, words] of METRIC_WORDS) {
    if (!re.test(text)) continue;
    for (const w of words) add(await listMetricNames(ctx, { q: w, limit: 25 }));
  }
  if (!seen.size && current) {
    const name = /:([\w.]+)\{/.exec(current)?.[1];
    if (name) add(await listMetricNames(ctx, { q: name, limit: 1 }));
  }
  return [...seen.values()];
}

function scoreMetric(m: MetricNameSuggestion, text: string): number {
  const lower = text.toLowerCase();
  if (lower.includes(m.name.toLowerCase())) return 100;
  const segs = m.name.toLowerCase().split(/[._]/);
  let s = 0;
  for (const seg of segs) if (seg.length > 1 && new RegExp(`\\b${seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(lower)) s += 3;
  for (const [re, words] of METRIC_WORDS) if (re.test(text) && words.some((w) => m.name.toLowerCase().includes(w))) s += 4;
  // Prefer user-facing aggregates (http.server.*, system.cpu.user) over obscure internals.
  if (/^(system|http\.server|process|runtime)\./.test(m.name)) s += 1;
  if (/\b(errors?|failures?)\b/i.test(text) && /error|fail/.test(m.name)) s += 3;
  // Only distributions have percentiles, so a p95 question wants one.
  if (PERCENTILE.test(text) && m.type === 'distribution') s += 4;
  return s - segs.length * 0.1;
}

async function translateMetrics(ctx: Ctx, text: string, current: string | undefined, services: string[]): Promise<Translation & { error?: string }> {
  const candidates = await candidateMetrics(ctx, text, current);
  const ranked = candidates.map((m) => ({ m, s: scoreMetric(m, text) })).sort((a, b) => b.s - a.s);
  const tagKeys = new Map<string, Set<string>>();
  const keysOf = async (name: string) => {
    const keys = tagKeys.get(name) ?? new Set((await metricTagKeys(ctx, { metric: name, limit: 100 })).map((k) => k.key));
    tagKeys.set(name, keys);
    return keys;
  };
  const svc = servicesInText(text, services);
  if (svc.length) {
    // "checkout latency" can only be answered by a metric that carries a service tag.
    for (const r of ranked.slice(0, 4)) {
      const keys = await keysOf(r.m.name);
      if (TAG_ALIASES.service.some((k) => keys.has(k))) r.s += 3;
    }
    ranked.sort((a, b) => b.s - a.s);
  }
  const best = ranked[0];
  const range = rangeIn(text);
  if (!best) {
    return {
      query: current ?? '',
      explanation: 'No metric matches the question. Name the metric (for example system.cpu.user) or describe it with words like cpu, memory, latency or requests.',
      range,
      error: 'No matching metric',
    };
  }
  const metric = best.m;
  const keys = await keysOf(metric.name);
  const keyFor = (kind: TagKind) => TAG_ALIASES[kind].find((k) => keys.has(k)) ?? null;
  const said: string[] = [];
  const filters: string[] = [];

  const svcKey = keyFor('service');
  if (svc.length && svcKey) {
    filters.push(svc.length === 1 ? `${svcKey}:${svc[0]}` : `${svcKey} IN (${svc.join(', ')})`);
    said.push(`for ${svc.join(' and ')}`);
  }
  const host = /\bhost\s*(?:named|called|:|=)?\s*([\w.\-*]+)/i.exec(text);
  const hostKey = keyFor('host');
  if (host && hostKey && !/^(by|per|each)$/i.test(host[1]!)) {
    filters.push(`${hostKey}:${host[1]}`);
    said.push(`on host ${host[1]}`);
  }
  const env = /\b(?:in|on|from)\s+(prod|production|staging|stage|dev|development|qa)\b/i.exec(text);
  const envKey = keyFor('env');
  if (env && envKey) {
    const e = env[1]!.toLowerCase();
    filters.push(`${envKey}:${e.startsWith('prod') ? 'prod*' : e.startsWith('stag') ? 'stag*' : e.startsWith('dev') ? 'dev*' : e}`);
    said.push(`in ${e}`);
  }
  for (const m of text.matchAll(/\b([a-z][\w.-]*):([\w.\-*]+)/gi)) {
    if (m[1]!.includes('.') && !keys.has(m[1]!)) continue;
    if (keys.has(m[1]!) && !filters.some((f) => f.startsWith(`${m[1]}:`))) {
      filters.push(`${m[1]}:${m[2]}`);
      said.push(`where ${m[1]} is ${m[2]}`);
    }
  }

  const by: string[] = [];
  const notes: string[] = [];
  const serviceWords = new Set(services.map((s) => s.toLowerCase()));
  for (const m of text.matchAll(/\b(by|per|for each|each|broken down by|grouped by|split by)\s+([\w.\-]+)(?:\s+and\s+([\w.\-]+))?/gi)) {
    for (const word of [m[2], m[3]]) {
      if (!word || NOT_TAGS.test(word) || serviceWords.has(word.toLowerCase())) continue;
      const g = groupKey(word, keys, keyFor);
      if (g.key && !by.includes(g.key)) by.push(g.key);
      // "per request" is usually a rate rather than a group-by, so a missing tag after "per" goes unremarked.
      if (g.note && (g.key || m[1]!.toLowerCase() !== 'per') && !notes.includes(g.note)) notes.push(g.note);
    }
  }

  const agg = aggregatorIn(text, metric.type);
  const aggregator = agg?.agg ?? defaultAggregator(metric.type);
  let query = `${aggregator}:${metric.name}{${filters.join(', ') || '*'}}${by.length ? ` by {${by.join(', ')}}` : ''}`;
  if (metric.type === 'count' && /\b(per second|\/s|rate|per sec|rps)\b/i.test(text)) query += '.as_rate()';
  const top = /\btop\s+(\d{1,2})\b/i.exec(text) ?? /\b(\d{1,2})\s+(?:busiest|highest|worst|noisiest|slowest)\b/i.exec(text);
  if (top) {
    if (!by.length) {
      const k = keyFor('host') ?? keyFor('service');
      if (k) query = query.replace(/\}(\.as_rate\(\))?$/, `} by {${k}}$1`);
    }
    query = `top(${query}, ${Math.min(50, Number(top[1]))}, 'mean')`;
  }
  const head = `${agg?.said ?? (aggregator === 'sum' ? 'Total' : 'Average')} of ${metric.name}${metric.unit ? ` (${metric.unit})` : ''}`;
  const explanation = `${head}${said.length ? ` ${said.join(' ')}` : ''}${by.length ? `, split by ${by.join(' and ')}` : ''}${top ? `, keeping the top ${top[1]} series` : ''}.${notes.map((n) => ` ${n}`).join('')}`;
  return { query, explanation, range };
}

// ------------------------------------------------------------------------------------------ real models

const SEARCH_GRAMMAR = `Search syntax (Datadog-style):
- terms are field:value, ANDed by default: service:checkout status:error
- log fields: status (critical, error, warn, info, debug), service, host, source, env, message, trace_id
- span fields: service, env, host, version, status (ok, error), kind, resource_name (e.g. "GET /api/pay"), operation_name, @peer.service (called host such as api.stripe.com), @duration (e.g. @duration:>500ms), @http.status_code, trace_id
- attributes start with @: @http.status_code:>=500, @user.id:42
- comparisons > >= < <=; ranges @duration:[100ms TO 1s]; globs host:web-*; quoted phrases "connection reset"
- exclusion: -env:dev or NOT env:dev; value groups service:(web OR api); AND / OR / parentheses
- free words search the message text: timeout`;

const METRIC_GRAMMAR = `Metric query syntax:
  <aggregator>:<metric>{<filters>} by {<tags>}
- aggregators: avg, sum, min, max, count; p50/p75/p90/p95/p99 only for distribution metrics
- filters: {*} for everything, {env:prod, service:checkout} (comma = AND), !host:db-* excludes, service IN (a, b)
- group by: by {host} or by {service, env}
- modifiers: .as_rate() / .as_count() for counts, .rollup(max, 60)
- functions: top(<query>, 5, 'mean'), timeshift(<query>, '-1d'); formulas: (a / b) * 100
- examples: avg:system.cpu.user{env:prod} by {host}; sum:http.server.requests{service:checkout}.as_rate()
Only use metric names from the candidates list and tag keys that exist for that metric.`;

interface ModelAnswer {
  query?: string;
  explanation?: string;
  range?: string | null;
}

function validate(source: AiQuerySource, query: string): string | null {
  if (source === 'metrics') {
    if (!query.trim()) return 'The query is empty';
    const r = tryParseMetricExpression(query);
    return r.ok ? null : r.error;
  }
  const r = tryParseSearch(query);
  return r.error ? r.error.message : null;
}

async function translateWithModel(
  ctx: Ctx,
  p: ResolvedProvider,
  source: AiQuerySource,
  text: string,
  current: string | undefined,
  services: string[],
): Promise<{ t: Translation | null; error: string | null; tokensIn: number; tokensOut: number }> {
  const client = modelClient(p);
  let context = `Known services: ${services.slice(0, 60).join(', ') || '(none yet)'}`;
  if (source === 'metrics') {
    const cands = (await candidateMetrics(ctx, text, current)).sort((a, b) => scoreMetric(b, text) - scoreMetric(a, text)).slice(0, 25);
    const list = cands.length ? cands : await listMetricNames(ctx, { limit: 40 });
    const tags = list[0] ? (await metricTagKeys(ctx, { metric: list[0].name, limit: 30 })).map((k) => k.key) : [];
    context += `\nCandidate metrics (name, type, unit): ${list.map((m) => `${m.name} (${m.type}${m.unit ? `, ${m.unit}` : ''})`).join('; ') || '(none)'}`;
    if (tags.length) context += `\nTag keys of ${list[0]!.name}: ${tags.join(', ')}`;
  }
  if (current?.trim()) context += `\nQuery currently in the explorer (refine it when the request is a follow-up): ${current.trim()}`;
  const system = `You translate questions into ${source === 'metrics' ? 'metric queries' : `${source} search queries`} for Opsvorn's ${source === 'metrics' ? 'metrics' : source === 'logs' ? 'log' : 'trace'} explorer.
${source === 'metrics' ? METRIC_GRAMMAR : SEARCH_GRAMMAR}
${context}
Reply with JSON only: {"query": "...", "explanation": "one sentence in plain English", "range": "relative range such as 15m, 4h, 7d if the question mentions a time window, else null"}`;
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ];
  let tokensIn = 0;
  let tokensOut = 0;
  let lastError: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await client.complete({ json: true, maxTokens: 500, messages });
    tokensIn += res.tokensIn;
    tokensOut += res.tokensOut;
    const parsed = extractJson<ModelAnswer>(res.text);
    const query = typeof parsed?.query === 'string' ? parsed.query.trim() : '';
    lastError = parsed ? validate(source, query) : 'The model did not answer with JSON';
    if (!lastError) {
      const range = typeof parsed?.range === 'string' && /^\d+[mhdw]$/.test(parsed.range) ? parsed.range : rangeIn(text);
      return { t: { query, explanation: clip(parsed?.explanation ?? '', 400), range }, error: null, tokensIn, tokensOut };
    }
    messages.push({ role: 'assistant', content: res.text }, { role: 'user', content: `That query is invalid: ${lastError}. Reply with corrected JSON only.` });
  }
  return { t: null, error: lastError, tokensIn, tokensOut };
}

// ------------------------------------------------------------------------------------------ entry point

/** Turns a question into an explorer query; never returns a query that fails to parse as valid. */
export async function translateQuery(ctx: Ctx, user: AuthUser, body: z.infer<typeof querySchema>): Promise<AiQueryResult> {
  const settings = await getAiSettings(ctx);
  if (!settings.enabled) throw forbidden('The AI assistant is turned off');
  await checkDailyLimit(ctx, user, settings);
  const provider = await resolveProvider(ctx, 'nlquery', null, settings);
  const started = Date.now();
  const services = await knownServices(ctx);
  const rules = async (): Promise<Translation & { error?: string }> =>
    body.source === 'metrics' ? translateMetrics(ctx, body.text, body.current, services) : translateSearch(body.source, body.text, body.current, services);

  let t: Translation & { error?: string };
  let ref: AiProviderRef = provider.ref;
  let tokensIn = 0;
  let tokensOut = 0;
  let failure: string | null = null;
  if (provider.kind === 'demo') {
    t = await rules();
  } else {
    try {
      const r = await translateWithModel(ctx, provider, body.source, body.text, body.current, services);
      tokensIn = r.tokensIn;
      tokensOut = r.tokensOut;
      if (r.t) t = r.t;
      else {
        t = await rules();
        t.explanation = `${provider.ref.name} returned an invalid query (${clip(r.error, 120)}); used the built-in translation. ${t.explanation}`;
        ref = DEMO_REF;
      }
    } catch (err) {
      failure = err instanceof ProviderError ? err.message : errorMessage(err);
      t = await rules();
      t.explanation = `${provider.ref.name} is unavailable (${clip(failure, 120)}); used the built-in translation. ${t.explanation}`;
      ref = DEMO_REF;
    }
    await markProviderUsed(ctx, provider.ref, failure);
  }
  const error = t.error ?? validate(body.source, t.query);
  await recordUsage(ctx, {
    userId: user.id,
    feature: 'nlquery',
    via: user.via === 'api_key' ? 'api' : 'web',
    provider: provider.ref,
    tokensIn,
    tokensOut,
    costUsd: await costOf(ctx, provider, tokensIn, tokensOut),
    durationMs: Date.now() - started,
    ok: !failure,
  });
  return { source: body.source, query: t.query, valid: !error, error, explanation: t.explanation, range: t.range, provider: ref };
}
