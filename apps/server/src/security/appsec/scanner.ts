import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { appsecRuntimePackages } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { attr, normalizePath } from '../../telemetry/traces/derive';
import { recordEndpoints, type EndpointObservation } from './inventory';
import { clientIp, isPrivateIp, matchesAny, parseCidr, type IpNet } from './ip';
import { parsePurl, purlPackage } from './parsers';
import { BehaviorTracker, bodyParams, detectPayloads, isLoginRequest, loginOutcome, queryParams, type HttpSample } from './rules';
import { refreshReachability } from './sca';
import { appsecSettings, getScanState, setScanState, type ScanState } from './settings';
import { recordDetections, type Detection } from './signals';
import type { AppsecSettings, AttackRule } from './types';
import { normalizeName, normalizeVersion } from './versions';

// Incremental scanner over stored telemetry. Reads the spans and logs tables in insertion-safe
// order (keyset watermarks kept in settings) and derives the API inventory, runtime dependency
// evidence and attack detections. Spans are read with a lag so late-committing batches are seen.

export const SPAN_LAG_MS = 120_000;
const FIRST_LOOKBACK_MS = 86_400_000;
const BATCH = 2000;

export interface ScanOptions {
  /** Only scan spans older than this (default 120 s); tests and seeds pass 0. */
  lagMs?: number;
  /** Stop after this much work and continue on the next run (default 20 s). */
  budgetMs?: number;
  batch?: number;
  now?: Date;
}

export interface ScanSummary {
  spans: number;
  logs: number;
  requests: number;
  endpoints: number;
  detections: number;
  signalsOpened: number;
  paged: number;
  blocked: number;
  runtimePackages: number;
}

interface SpanRow {
  trace_id: string;
  span_id: string;
  service: string;
  resource: string;
  kind: string;
  is_entry: boolean;
  status: string;
  env: string | null;
  http_status: number | null;
  attributes: Record<string, unknown> | null;
  resource_attributes: Record<string, unknown> | null;
  events: Array<{ name?: string; attributes?: Record<string, unknown> }> | null;
  /** Sampling weight: how many requests this span stands for. */
  weight?: number | string | null;
  wm: string;
  ms: number | string;
}

interface LogRow {
  id: number | string;
  ms: number | string;
  service: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown> | null;
}

type DetectionBase = Omit<Detection, 'rule' | 'severity' | 'location' | 'payload' | 'sourceKey'> & { keyPrefix: string };

interface ScannerState {
  tracker: BehaviorTracker<DetectionBase>;
  /** ecosystem|service|name → last upsert (ms), so steady traffic does not rewrite rows. */
  runtimeSeen: Map<string, number>;
}

const states = new WeakMap<Ctx, ScannerState>();

function scannerState(ctx: Ctx, settings: AppsecSettings): ScannerState {
  const config = {
    windowMs: settings.detection.windowMinutes * 60_000,
    bruteForceThreshold: settings.detection.bruteForceThreshold,
    credentialStuffingUsers: settings.detection.credentialStuffingUsers,
  };
  let st = states.get(ctx);
  if (!st) {
    st = { tracker: new BehaviorTracker<DetectionBase>(config), runtimeSeen: new Map() };
    states.set(ctx, st);
  } else st.tracker.config = config;
  return st;
}

/** Forgets idle addresses; called by housekeeping. */
export function pruneScannerState(ctx: Ctx, now = Date.now()): void {
  const st = states.get(ctx);
  if (!st) return;
  st.tracker.prune(now);
  for (const [k, t] of st.runtimeSeen) if (t < now - 3_600_000) st.runtimeSeen.delete(k);
}

// ------------------------------------------------------------------------------- attribute helpers

function str(a: Record<string, unknown>, ...keys: string[]): string | null {
  const v = attr(a, ...keys);
  if (v === undefined || v === null) return null;
  const s = (Array.isArray(v) ? v.join(',') : String(v)).trim();
  return s || null;
}

function flag(a: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  const v = attr(a, ...keys);
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return undefined;
}

/** Splits a request target or absolute URL into path and query. */
export function splitTarget(raw: string | null): { path: string | null; query: string | null } {
  if (!raw) return { path: null, query: null };
  let t = raw.trim();
  const abs = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(t);
  if (abs) t = t.slice(abs[0].length) || '/';
  const hash = t.indexOf('#');
  if (hash >= 0) t = t.slice(0, hash);
  const q = t.indexOf('?');
  return q >= 0 ? { path: t.slice(0, q) || '/', query: t.slice(q + 1) || null } : { path: t || '/', query: null };
}

const HEADER_PREFIXES = ['http.request.header.', 'http.request.headers.'];

/** Request headers recorded on a span (OTel http.request.header.* arrays or Datadog http.request.headers.*). */
function requestHeaders(a: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(a)) {
    const prefix = HEADER_PREFIXES.find((p) => k.startsWith(p));
    if (!prefix || v === null || v === undefined) continue;
    const name = k.slice(prefix.length).toLowerCase().replace(/_/g, '-');
    out[name] = (Array.isArray(v) ? v.map(String).join(', ') : String(v)).slice(0, 4096);
  }
  for (const prefix of ['http.request.header', 'http.request.headers']) {
    const nested = attr(a, prefix);
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
        if (v !== null && v !== undefined) out[k.toLowerCase().replace(/_/g, '-')] = (Array.isArray(v) ? v.map(String).join(', ') : String(v)).slice(0, 4096);
      }
    }
  }
  return out;
}

const IP_KEYS = ['client.address', 'http.client_ip', 'network.client.ip', 'http.client.ip', 'net.sock.peer.addr', 'net.peer.ip', 'network.peer.address'];
const UA_KEYS = ['user_agent.original', 'http.user_agent', 'http.useragent'];
const USER_KEYS = ['enduser.id', 'usr.id', 'user.id'];
const LOGIN_USER_KEYS = [
  'appsec.events.users.login.failure.usr.id',
  'appsec.events.users.login.success.usr.id',
  'appsec.events.users.login.failure.usr.login',
  'appsec.events.users.login.success.usr.login',
  'opsvorn.login.user',
  'usr.login',
];
const AUTH_HEADERS = ['authorization', 'cookie', 'x-api-key', 'proxy-authorization', 'x-auth-token'];

function loginInfo(a: Record<string, unknown>, method: string | null, path: string | null, route: string | null, status: number | null, userId: string | null): HttpSample['login'] {
  const explicit = {
    success: flag(a, 'appsec.events.users.login.success.track', 'opsvorn.login.success'),
    failure: flag(a, 'appsec.events.users.login.failure.track'),
  };
  const hasExplicit = explicit.success !== undefined || explicit.failure !== undefined;
  if (!hasExplicit && !isLoginRequest(method, path, route)) return null;
  const success = loginOutcome(explicit, status);
  if (success === null) return null;
  return { user: str(a, ...LOGIN_USER_KEYS) ?? userId, success };
}

// ----------------------------------------------------------------------------------------- samples

export interface SpanSample {
  sample: HttpSample;
  route: string | null;
  /** True when the route came from the framework (http.route) rather than the URL. */
  explicitRoute: boolean;
  /** Request headers were captured (auth evidence is meaningful). */
  headersCaptured: boolean;
}

/** HTTP request info of a server span; null when the span is not an HTTP request. */
export function spanHttpSample(s: { resource: string; kind: string; is_entry: boolean; http_status: number | null; attributes: Record<string, unknown> | null }, ts: number): SpanSample | null {
  const a = s.attributes ?? {};
  const resourceMethod = /^([A-Z]{3,7}) (\/\S*)$/.exec(s.resource);
  const method = (str(a, 'http.request.method', 'http.method') ?? resourceMethod?.[1] ?? null)?.toUpperCase() ?? null;
  if (!method || (s.kind !== 'server' && !s.is_entry)) return null;
  const explicit = str(a, 'http.route');
  const route = explicit ?? resourceMethod?.[2] ?? null;
  let { path, query } = splitTarget(str(a, 'http.target', 'url.full', 'http.url'));
  path = str(a, 'url.path') ?? path;
  query = str(a, 'url.query') ?? query;
  const headers = requestHeaders(a);
  const ip = clientIp(IP_KEYS.map((k) => attr(a, k)), headers['x-forwarded-for'] ?? attr(a, 'http.forwarded_for')) ?? '';
  const status = s.http_status ?? null;
  const userId = str(a, ...USER_KEYS);
  const sample: HttpSample = {
    ts,
    ip,
    method,
    path,
    query,
    route,
    status,
    userAgent: str(a, ...UA_KEYS) ?? headers['user-agent'] ?? null,
    userId,
    headers,
    body: str(a, 'http.request.body', 'http.request.body.content'),
    login: null,
  };
  sample.login = loginInfo(a, method, path, route, status, userId);
  return { sample, route, explicitRoute: !!explicit, headersCaptured: Object.keys(headers).length > 0 };
}

const COMBINED_LOG =
  /^(\S+) \S+ (\S+) \[[^\]]+\] "([A-Z]{3,7}) (\S+)(?: HTTP\/[\d.]+)?" (\d{3}) \S+(?: "([^"]*)" "([^"]*)")?/;

/** HTTP request info of an access log (structured attributes or common/combined log format). */
export function logHttpSample(l: { message: string; attributes: Record<string, unknown> | null }, ts: number): HttpSample | null {
  const a = l.attributes ?? {};
  let method = str(a, 'http.method', 'http.request.method');
  let target = str(a, 'http.url_details.path') ? null : str(a, 'http.url', 'url.full', 'http.target');
  let path = str(a, 'url.path', 'http.url_details.path');
  let query = str(a, 'url.query');
  let status = Number(attr(a, 'http.status_code', 'http.response.status_code')) || null;
  let ip = clientIp(IP_KEYS.map((k) => attr(a, k)), attr(a, 'http.request.header.x-forwarded-for', 'http.request.headers.x-forwarded-for', 'http.x_forwarded_for')) ?? '';
  let userAgent = str(a, ...UA_KEYS);
  let referer: string | null = str(a, 'http.referer', 'http.request.header.referer');
  if (!method) {
    const m = COMBINED_LOG.exec(l.message);
    if (!m) return null;
    ip = clientIp([m[1]]) ?? '';
    method = m[3]!;
    target = m[4]!;
    status = Number(m[5]);
    referer = m[6] && m[6] !== '-' ? m[6] : null;
    userAgent = m[7] && m[7] !== '-' ? m[7] : null;
  }
  if (target) {
    const t = splitTarget(target);
    path ??= t.path;
    query ??= t.query;
  }
  if (!query) {
    const qs = attr(a, 'http.url_details.queryString');
    if (qs && typeof qs === 'object') {
      query = Object.entries(qs as Record<string, unknown>)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
    }
  }
  const headers: Record<string, string> = {};
  if (referer) headers.referer = referer;
  const route = str(a, 'http.route');
  const userId = str(a, ...USER_KEYS);
  const sample: HttpSample = { ts, ip, method: method.toUpperCase(), path, query, route, status, userAgent, userId, headers, body: null, login: null };
  sample.login = loginInfo(a, sample.method, path, route, status, userId);
  return sample;
}

// --------------------------------------------------------------------------------------------- PII

const PII_KEY =
  /(^|[._\-[])(e-?mail(_?address)?|phone(_?number)?|mobile|msisdn|ssn|social_?security(_?number)?|national_?id|tax_?id|vat_?(id|number)|passport(_?number)?|driver_?licen[cs]e|(date_?of_?)?birth(_?date|day)?|dob|card_?(number|num|no)|credit_?card|cc_?num(ber)?|cvv|cvc|iban|bank_?account|account_?number|routing_?number|(first|last|full|given|family|sur)_?name|street(_?address)?|postal_?code|post_?code|zip(_?code)?|address(_?line\d?)?)($|[._\-\]])/i;

// OpenTelemetry semantic-convention namespaces: their keys describe the transport (client.address is
// an IP, not a postal address), never application data.
const SEMCONV_NAMESPACES = new Set(['client', 'server', 'network', 'net', 'url', 'http', 'user_agent', 'otel', 'telemetry', 'host', 'peer', 'destination', 'source', 'rpc', 'messaging', 'db', 'k8s', 'container', 'process', 'service', 'cloud', 'exception', 'code', 'thread', 'tls']);

/** Attribute and parameter names that suggest personal data travels through an endpoint. */
export function piiKeys(a: Record<string, unknown>, sample: HttpSample): string[] {
  const out = new Set<string>();
  for (const k of Object.keys(a)) {
    if (SEMCONV_NAMESPACES.has(k.split('.')[0]!)) continue;
    if (PII_KEY.test(k)) out.add(k.slice(0, 100));
  }
  for (const [k] of [...queryParams(sample.query), ...bodyParams(sample.body)]) if (PII_KEY.test(k)) out.add(k.slice(0, 100));
  return [...out].slice(0, 30);
}

// -------------------------------------------------------------------------------- runtime packages

export interface RuntimePackage {
  service: string;
  ecosystem: string;
  name: string;
  version: string;
  env: string;
  source: 'runtime' | 'stack' | 'scope';
}

const LANG_ECOSYSTEM: Record<string, string> = {
  nodejs: 'npm',
  node: 'npm',
  javascript: 'npm',
  webjs: 'npm',
  python: 'PyPI',
  go: 'Go',
  ruby: 'RubyGems',
  java: 'Maven',
  dotnet: 'NuGet',
  php: 'Packagist',
  rust: 'crates.io',
  dart: 'Pub',
  erlang: 'Hex',
  elixir: 'Hex',
};

const ECOSYSTEM_ALIASES: Record<string, string> = {
  npm: 'npm',
  pypi: 'PyPI',
  go: 'Go',
  golang: 'Go',
  maven: 'Maven',
  'crates.io': 'crates.io',
  cargo: 'crates.io',
  rubygems: 'RubyGems',
  gem: 'RubyGems',
  nuget: 'NuGet',
  packagist: 'Packagist',
  composer: 'Packagist',
  pub: 'Pub',
  hex: 'Hex',
};

/** Parses one runtime dependency entry: a purl, "eco:name@version" or "name@version". */
export function parseDependencyEntry(raw: string, defaultEcosystem: string | null): { ecosystem: string; name: string; version: string } | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('pkg:')) {
    const p = parsePurl(s);
    if (!p) return null;
    const { ecosystem, name } = purlPackage(p);
    return { ecosystem, name: normalizeName(ecosystem, name), version: normalizeVersion(ecosystem, p.version) };
  }
  let eco = defaultEcosystem;
  let rest = s;
  const prefixed = /^([A-Za-z][\w.]*):(.+)$/.exec(s);
  if (prefixed && ECOSYSTEM_ALIASES[prefixed[1]!.toLowerCase()]) {
    eco = ECOSYSTEM_ALIASES[prefixed[1]!.toLowerCase()]!;
    rest = prefixed[2]!;
  }
  if (!eco) return null;
  const at = rest.lastIndexOf('@');
  const sep = at > 0 ? at : eco === 'PyPI' ? rest.indexOf('==') : -1;
  const name = sep > 0 ? rest.slice(0, sep) : rest;
  const version = sep > 0 ? rest.slice(sep + (rest[sep] === '=' ? 2 : 1)) : '';
  if (!/^[@\w][\w@./:+-]*$/.test(name) || name.length > 200) return null;
  return { ecosystem: eco, name: normalizeName(eco, name), version: normalizeVersion(eco, version.trim()) };
}

/** Packages a service declares through the `appsec.dependencies` (or `opsvorn.dependencies`) resource attribute. */
export function declaredDependencies(res: Record<string, unknown>): Array<{ ecosystem: string; name: string; version: string }> {
  const lang = str(res, 'telemetry.sdk.language', 'process.runtime.name', 'language');
  const eco = lang ? (LANG_ECOSYSTEM[lang.toLowerCase()] ?? null) : null;
  const out = new Map<string, { ecosystem: string; name: string; version: string }>();
  for (const [k, v] of Object.entries(res)) {
    if (!/^(appsec|opsvorn)\.dependencies(\.\d+)?$/.test(k)) continue;
    const items = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? (v.trim().startsWith('[') ? safeJsonList(v) : v.split(/[\s,;]+/)) : [];
    for (const item of items) {
      const p = parseDependencyEntry(item, eco);
      if (p) out.set(`${p.ecosystem}|${p.name}`, p);
      if (out.size >= 2000) break;
    }
  }
  return [...out.values()];
}

function safeJsonList(v: string): string[] {
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return v.split(/[\s,;]+/);
  }
}

const PY_MODULES: Record<string, string> = {
  yaml: 'pyyaml',
  pil: 'pillow',
  jwt: 'pyjwt',
  dateutil: 'python-dateutil',
  bs4: 'beautifulsoup4',
  sklearn: 'scikit-learn',
  cv2: 'opencv-python',
  crypto: 'pycryptodome',
  openssl: 'pyopenssl',
  attr: 'attrs',
  dns: 'dnspython',
  jose: 'python-jose',
  multipart: 'python-multipart',
  magic: 'python-magic',
  dotenv: 'python-dotenv',
  google: '',
  _pytest: 'pytest',
  pkg_resources: 'setuptools',
};

/** Third-party packages appearing in a stack trace (Node, Python, Ruby, Go). */
export function stackPackages(stack: string): Array<{ ecosystem: string; name: string; version: string }> {
  const out = new Map<string, { ecosystem: string; name: string; version: string }>();
  const add = (ecosystem: string, rawName: string, version = '') => {
    if (!rawName) return;
    const name = normalizeName(ecosystem, rawName);
    const k = `${ecosystem}|${name}`;
    const prev = out.get(k);
    if (!prev || (!prev.version && version)) out.set(k, { ecosystem, name, version: normalizeVersion(ecosystem, version) });
  };
  for (const line of stack.split('\n').slice(0, 200)) {
    const l = line.replace(/\\/g, '/');
    const pnpm = /node_modules\/\.pnpm\/((?:@[^/+]+\+)?[^/@]+)@([^/_(]+)/.exec(l);
    if (pnpm) add('npm', pnpm[1]!.replace('+', '/'), pnpm[2]!);
    const nm = l.lastIndexOf('node_modules/');
    if (nm >= 0) {
      const m = /^node_modules\/((?:@[^/]+\/)?[^/.][^/]*)\//.exec(l.slice(nm));
      if (m && !m[1]!.startsWith('.')) add('npm', m[1]!);
      continue;
    }
    const py = /(?:site|dist)-packages\/([A-Za-z_][\w]*)(?:\/|\.py)/.exec(l);
    if (py) {
      const mod = py[1]!.toLowerCase();
      const mapped = PY_MODULES[mod];
      if (mapped !== '') add('PyPI', mapped ?? mod.replace(/_/g, '-'));
      continue;
    }
    const gem = /\/gems\/([A-Za-z][\w-]*?)-(\d[\w.]*)\//.exec(l);
    if (gem) {
      add('RubyGems', gem[1]!, gem[2]!);
      continue;
    }
    const go = /((?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s@:]+)@(v\d[\w.+-]*)/.exec(l);
    if (go) add('Go', go[1]!.replace(/!([a-z])/g, (_m, c: string) => c.toUpperCase()), go[2]!);
  }
  return [...out.values()];
}

const NODE_CORE = new Set(['http', 'https', 'net', 'dns', 'fs', 'runtime-node', 'document-load', 'user-interaction', 'fetch', 'xml-http-request', 'long-task']);
const NODE_SCOPE_MAP: Record<string, string> = { 'redis-4': 'redis', 'nestjs-core': '@nestjs/core', hapi: '@hapi/hapi', grpc: '@grpc/grpc-js', 'aws-sdk': '', 'aws-lambda': '' };
const PY_STDLIB = new Set(['asgi', 'wsgi', 'dbapi', 'logging', 'threading', 'urllib', 'sqlite3', 'system-metrics', 'asyncio', 'httplib']);
const PY_SCOPE_MAP: Record<string, string> = {
  'aiohttp-client': 'aiohttp',
  'aiohttp-server': 'aiohttp',
  boto3sqs: 'boto3',
  grpc: 'grpcio',
  kafka: 'kafka-python',
  cassandra: 'cassandra-driver',
  mysql: 'mysql-connector-python',
  tortoiseorm: 'tortoise-orm',
};
const RUBY_SCOPE_MAP: Record<string, string> = { concurrentruby: 'concurrent-ruby', rubykafka: 'ruby-kafka', delayedjob: 'delayed_job', awssdk: 'aws-sdk', nethttp: '' };

/** The instrumented library behind an OpenTelemetry instrumentation scope name. */
export function scopePackage(scope: string): { ecosystem: string; name: string } | null {
  let m = /^@opentelemetry\/instrumentation-([\w.-]+)$/.exec(scope);
  if (m) {
    const id = m[1]!.toLowerCase();
    if (NODE_CORE.has(id)) return null;
    const name = NODE_SCOPE_MAP[id] ?? id;
    return name ? { ecosystem: 'npm', name } : null;
  }
  m = /^opentelemetry\.instrumentation\.([\w]+)$/.exec(scope);
  if (m) {
    const id = m[1]!.toLowerCase().replace(/_/g, '-');
    if (PY_STDLIB.has(id)) return null;
    return { ecosystem: 'PyPI', name: normalizeName('PyPI', PY_SCOPE_MAP[id] ?? id) };
  }
  m = /^go\.opentelemetry\.io\/contrib\/instrumentation\/(.+)\/otel\w+$/.exec(scope);
  if (m) return /^[a-z0-9-]+\.[a-z.]+\//.test(m[1]!) ? { ecosystem: 'Go', name: m[1]! } : null;
  m = /^OpenTelemetry::Instrumentation::(\w+)$/.exec(scope);
  if (m) {
    const id = m[1]!.toLowerCase();
    const name = RUBY_SCOPE_MAP[id] ?? id;
    return name ? { ecosystem: 'RubyGems', name } : null;
  }
  return null;
}

/** Upserts runtime evidence; returns how many rows were written. */
export async function recordRuntimePackages(ctx: Ctx, list: RuntimePackage[], now = new Date()): Promise<number> {
  const st = states.get(ctx);
  const merged = new Map<string, RuntimePackage>();
  const rank = { runtime: 3, stack: 2, scope: 1 } as const;
  for (const p of list) {
    const k = `${p.service}|${p.ecosystem}|${p.name}`;
    const prev = merged.get(k);
    if (!prev || rank[p.source] > rank[prev.source] || (!prev.version && p.version)) merged.set(k, p);
  }
  const fresh = [...merged.entries()].filter(([k]) => !st || (st.runtimeSeen.get(k) ?? 0) < now.getTime() - 3_600_000);
  for (let i = 0; i < fresh.length; i += 500) {
    await ctx.db
      .insert(appsecRuntimePackages)
      .values(fresh.slice(i, i + 500).map(([, p]) => ({ ...p, firstSeen: now, lastSeen: now })))
      .onConflictDoUpdate({
        target: [appsecRuntimePackages.service, appsecRuntimePackages.ecosystem, appsecRuntimePackages.name],
        set: {
          lastSeen: sql`greatest(${appsecRuntimePackages.lastSeen}, excluded.last_seen)`,
          version: sql`case when excluded.version <> '' then excluded.version else ${appsecRuntimePackages.version} end`,
          env: sql`case when excluded.env <> '' then excluded.env else ${appsecRuntimePackages.env} end`,
          source: sql`case when ${appsecRuntimePackages.source} = 'runtime' or excluded.source = 'scope' and ${appsecRuntimePackages.source} = 'stack' then ${appsecRuntimePackages.source} else excluded.source end`,
        },
      });
  }
  if (st) for (const [k] of fresh) st.runtimeSeen.set(k, now.getTime());
  return fresh.length;
}

// --------------------------------------------------------------------------------------- the scan

interface Collected {
  observations: EndpointObservation[];
  runtime: RuntimePackage[];
  detections: Detection[];
  requests: number;
}

function detect(st: ScannerState, allow: IpNet[], settings: AppsecSettings, sample: HttpSample, base: DetectionBase, out: Detection[]): void {
  if (!settings.detection.enabled) return;
  if (sample.ip && allow.length && matchesAny(sample.ip, allow)) return;
  const seen = new Set<string>();
  for (const m of detectPayloads(sample)) {
    if (seen.has(m.rule)) continue;
    seen.add(m.rule);
    out.push({ ...stripBase(base), rule: m.rule, severity: m.severity, location: m.location, payload: m.payload, sourceKey: `${base.keyPrefix}:${m.rule}` });
  }
  if (sample.login && sample.ip) {
    const matches = st.tracker.observe(sample.ip, { ts: sample.ts, user: sample.login.user, success: sample.login.success, ref: { ...base, userId: sample.login.user ?? base.userId } });
    for (const match of matches) {
      for (const at of match.attempts) {
        out.push({
          ...stripBase(at.ref),
          rule: match.rule as AttackRule,
          severity: match.severity,
          location: 'login',
          payload: `${at.success ? 'successful' : 'failed'} login${at.user ? ` as ${at.user}` : ''}: ${match.detail}`,
          sourceKey: `${at.ref.keyPrefix}:${match.rule}`,
        });
      }
    }
  }
}

function stripBase(b: DetectionBase): Omit<DetectionBase, 'keyPrefix'> {
  const { keyPrefix: _k, ...rest } = b;
  return rest;
}

function collectSpan(st: ScannerState, allow: IpNet[], settings: AppsecSettings, r: SpanRow, c: Collected): void {
  const ts = Number(r.ms);
  const a = r.attributes ?? {};
  const env = r.env ?? '';
  const http = spanHttpSample(r, ts);
  if (http) {
    const weight = Math.max(1, Math.round(Number(r.weight) || 1));
    c.requests += weight;
    const { sample } = http;
    const route = http.route ? http.route.slice(0, 300) : null;
    const skip = sample.method === 'OPTIONS' || !route || (!http.explicitRoute && (sample.status ?? 0) >= 400);
    if (!skip) {
      const hasAuth = !!sample.userId || AUTH_HEADERS.some((h) => sample.headers[h]);
      c.observations.push({
        service: r.service,
        method: sample.method!,
        route,
        ts: new Date(ts),
        auth: hasAuth ? weight : 0,
        unauth: !hasAuth && http.headersCaptured ? weight : 0,
        piiKeys: piiKeys(a, sample),
        public: !!sample.ip && !isPrivateIp(sample.ip),
        env: r.env,
        samplePath: sample.path ? normalizePath(sample.path) : null,
      });
    }
    detect(
      st,
      allow,
      settings,
      sample,
      {
        keyPrefix: `span:${r.trace_id}:${r.span_id}`,
        ts: new Date(ts),
        ip: sample.ip,
        service: r.service,
        env: r.env,
        method: sample.method,
        route: sample.route,
        path: sample.path,
        httpStatus: sample.status,
        userAgent: sample.userAgent,
        userId: sample.userId,
        traceId: r.trace_id,
        spanId: r.span_id,
        logId: null,
      },
      c.detections,
    );
  }
  if (r.status === 'error') {
    const stacks = [str(a, 'exception.stacktrace', 'error.stack')];
    for (const e of r.events ?? []) if (e?.attributes) stacks.push(str(e.attributes, 'exception.stacktrace'));
    for (const stack of stacks) if (stack) for (const p of stackPackages(stack)) c.runtime.push({ ...p, service: r.service, env, source: 'stack' });
  }
}

const emptySummary = (): ScanSummary => ({ spans: 0, logs: 0, requests: 0, endpoints: 0, detections: 0, signalsOpened: 0, paged: 0, blocked: 0, runtimePackages: 0 });
const emptyCollected = (): Collected => ({ observations: [], runtime: [], detections: [], requests: 0 });
const allowlistOf = (settings: AppsecSettings) => settings.detection.allowlist.map((v) => parseCidr(v)).filter((n): n is IpNet => !!n);

/** Stores what a batch produced: endpoints, runtime packages (then reachability) and detections. */
function flusher(ctx: Ctx, settings: AppsecSettings, summary: ScanSummary, now: Date) {
  return async (c: Collected) => {
    summary.requests += c.requests;
    summary.endpoints += await recordEndpoints(ctx, c.observations);
    const wrote = await recordRuntimePackages(ctx, c.runtime, now);
    summary.runtimePackages += wrote;
    if (wrote) await refreshReachability(ctx);
    const res = await recordDetections(ctx, settings, c.detections, now);
    summary.detections += res.events;
    summary.signalsOpened += res.signalsOpened;
    summary.paged += res.paged;
    summary.blocked += res.blocked;
  };
}

/** Collects a batch of spans (in time order); declared dependencies are read once per service. */
function collectSpans(st: ScannerState, allow: IpNet[], settings: AppsecSettings, list: SpanRow[], seenServices: Set<string>, c: Collected): void {
  for (const r of list) {
    collectSpan(st, allow, settings, r, c);
    if (!seenServices.has(r.service) && r.resource_attributes) {
      seenServices.add(r.service);
      for (const p of declaredDependencies(r.resource_attributes)) c.runtime.push({ ...p, service: r.service, env: r.env ?? '', source: 'runtime' });
    }
  }
}

/** Instrumentation scopes (database drivers, HTTP clients…) as runtime evidence without a version. */
async function recordScopes(ctx: Ctx, scopes: Array<{ service: string; scope: string; env: string | null }>, now: Date): Promise<number> {
  const runtime: RuntimePackage[] = [];
  for (const s of scopes) {
    const p = scopePackage(s.scope);
    if (p) runtime.push({ ...p, version: '', service: s.service, env: s.env ?? '', source: 'scope' });
  }
  const wrote = await recordRuntimePackages(ctx, runtime, now);
  if (wrote) await refreshReachability(ctx);
  return wrote;
}

const SPAN_COLUMNS = sql.raw(`trace_id, span_id, service, resource, kind, is_entry, status, env, http_status, attributes, resource_attributes, events, weight,
  to_char(start_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as wm,
  extract(epoch from start_time) * 1000 as ms`);

/** Scans new spans and access logs. Safe to run concurrently with ingestion; runs are serialized per process. */
export function runAppsecScan(ctx: Ctx, opts: ScanOptions = {}): Promise<ScanSummary> {
  return ctx.mutex.run('appsec-scan', () => scanOnce(ctx, opts));
}

/**
 * Scans the spans of the given traces now, regardless of the watermark (seeding, replays). Attack
 * events are keyed by span, so a repeated scan adds no events; endpoint counters are added again.
 */
export function scanTraces(ctx: Ctx, traceIds: string[], now = new Date()): Promise<ScanSummary> {
  return ctx.mutex.run('appsec-scan', async () => {
    const settings = await appsecSettings(ctx);
    const st = scannerState(ctx, settings);
    const allow = allowlistOf(settings);
    const summary = emptySummary();
    const flush = flusher(ctx, settings, summary, now);
    const ids = [...new Set(traceIds.filter((id) => /^[0-9a-f]{1,64}$/i.test(id)))];
    const list: SpanRow[] = [];
    const scopes = new Map<string, { service: string; scope: string; env: string | null }>();
    for (let i = 0; i < ids.length; i += 500) {
      const any = `{${ids.slice(i, i + 500).join(',')}}`;
      list.push(
        ...rows<SpanRow>(
          await ctx.db.execute(sql`select ${SPAN_COLUMNS} from spans where trace_id = any(${any}::text[]) and (kind = 'server' or is_entry or status = 'error')`),
        ),
      );
      const found = rows<{ service: string; scope: string; env: string | null }>(
        await ctx.db.execute(sql`
          select service, attributes->>'otel.scope.name' as scope, max(env) as env from spans
          where trace_id = any(${any}::text[]) and attributes->>'otel.scope.name' is not null group by 1, 2`),
      );
      for (const s of found) scopes.set(`${s.service}\0${s.scope}`, s);
    }
    list.sort((a, b) => Number(a.ms) - Number(b.ms) || a.trace_id.localeCompare(b.trace_id) || a.span_id.localeCompare(b.span_id));
    const seenServices = new Set<string>();
    for (let i = 0; i < list.length; i += BATCH) {
      const c = emptyCollected();
      collectSpans(st, allow, settings, list.slice(i, i + BATCH), seenServices, c);
      await flush(c);
    }
    summary.spans = list.length;
    summary.runtimePackages += await recordScopes(ctx, [...scopes.values()], now);
    return summary;
  });
}

async function scanOnce(ctx: Ctx, opts: ScanOptions): Promise<ScanSummary> {
  const now = opts.now ?? new Date();
  const lagMs = opts.lagMs ?? SPAN_LAG_MS;
  const budgetMs = opts.budgetMs ?? 20_000;
  const batch = opts.batch ?? BATCH;
  const started = Date.now();
  const settings = await appsecSettings(ctx);
  const st = scannerState(ctx, settings);
  const allow = allowlistOf(settings);
  const state: ScanState = await getScanState(ctx);
  const summary = emptySummary();
  const cutoff = new Date(now.getTime() - lagMs).toISOString();
  const floor = new Date(now.getTime() - FIRST_LOOKBACK_MS).toISOString();
  const flush = flusher(ctx, settings, summary, now);

  try {
    // Spans: keyset on (start_time, trace_id, span_id).
    let wm = state.spans && state.spans.ts >= floor ? state.spans : { ts: floor, traceId: '', spanId: '' };
    const spanStart = wm.ts;
    const seenServices = new Set<string>();
    for (;;) {
      const list = rows<SpanRow>(
        await ctx.db.execute(sql`
          select ${SPAN_COLUMNS}
          from spans
          where start_time >= ${wm.ts}::timestamptz
            and (start_time, trace_id, span_id) > (${wm.ts}::timestamptz, ${wm.traceId}, ${wm.spanId})
            and start_time <= ${cutoff}::timestamptz
            and (kind = 'server' or is_entry or status = 'error')
          order by start_time, trace_id, span_id
          limit ${batch}`),
      );
      if (!list.length) break;
      const c = emptyCollected();
      collectSpans(st, allow, settings, list, seenServices, c);
      await flush(c);
      summary.spans += list.length;
      const last = list[list.length - 1]!;
      wm = { ts: last.wm, traceId: last.trace_id, spanId: last.span_id };
      await setScanState(ctx, { ...state, spans: wm, lastRunAt: now.toISOString(), lastError: null });
      state.spans = wm;
      if (list.length < batch || Date.now() - started > budgetMs) break;
    }
    // Instrumentation scopes over the same window (client spans included: database drivers, HTTP clients…).
    if (wm.ts > spanStart) {
      const scopes = rows<{ service: string; scope: string; env: string | null }>(
        await ctx.db.execute(sql`
          select service, attributes->>'otel.scope.name' as scope, max(env) as env from spans
          where start_time > ${spanStart}::timestamptz and start_time <= ${wm.ts}::timestamptz and attributes->>'otel.scope.name' is not null
          group by 1, 2 limit 1000`),
      );
      summary.runtimePackages += await recordScopes(ctx, scopes, now);
    }

    // Access logs: id watermark, bounded by the highest id seen on the previous run so rows from
    // transactions still in flight are not skipped (lag 0 scans up to the current maximum).
    if (settings.detection.logs && settings.detection.enabled && Date.now() - started <= budgetMs) {
      const [{ max } = { max: 0 }] = rows<{ max: number | string | null }>(await ctx.db.execute(sql`select max(id) as max from logs`));
      const maxId = Number(max ?? 0);
      let lw: number;
      if (state.logs === null) {
        const [first] = rows<{ id: number | string }>(await ctx.db.execute(sql`select id from logs where ts >= ${floor}::timestamptz order by ts, id limit 1`));
        lw = first ? Number(first.id) - 1 : maxId;
      } else lw = state.logs;
      const hi = lagMs > 0 ? Math.min(maxId, state.logsSettled ?? lw) : maxId;
      while (lw < hi) {
        const list = rows<LogRow>(
          await ctx.db.execute(sql`
            select id, extract(epoch from ts) * 1000 as ms, service, env, message, attributes from logs
            where id > ${lw} and id <= ${hi} and span_id is null and ts >= ${floor}::timestamptz
              and (attributes::text like '%method%' or message like '%HTTP/%')
            order by id limit ${batch}`),
        );
        const c = emptyCollected();
        for (const l of list) {
          const sample = logHttpSample(l, Number(l.ms));
          if (!sample) continue;
          c.requests++;
          const id = Number(l.id);
          detect(
            st,
            allow,
            settings,
            sample,
            {
              keyPrefix: `log:${id}`,
              ts: new Date(sample.ts),
              ip: sample.ip,
              service: l.service || 'unknown',
              env: l.env,
              method: sample.method,
              route: sample.route,
              path: sample.path,
              httpStatus: sample.status,
              userAgent: sample.userAgent,
              userId: sample.userId,
              traceId: null,
              spanId: null,
              logId: id,
            },
            c.detections,
          );
        }
        await flush(c);
        summary.logs += list.length;
        lw = list.length < batch ? hi : Number(list[list.length - 1]!.id);
        if (Date.now() - started > budgetMs) break;
      }
      state.logs = lw;
      state.logsSettled = maxId;
    }
    await setScanState(ctx, { ...state, lastRunAt: now.toISOString(), lastError: null });
    return summary;
  } catch (err) {
    await setScanState(ctx, { ...state, lastRunAt: now.toISOString(), lastError: errorMessage(err) }).catch(() => undefined);
    throw err;
  }
}
