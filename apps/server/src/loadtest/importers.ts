// Turning what teams already have into load tests: curl commands, HAR recordings, OpenAPI 3 specs,
// Postman v2.1 collections, k6 scripts, Opsvorn API/HTTP monitors and exported Opsvorn tests. Every
// importer is a pure function returning a draft the editor shows before anything is saved.
import { parse as parseYaml } from 'yaml';
import type { Assertion } from '../shared/types';
import {
  type FlowStep,
  type GroupStep,
  type HttpMethod,
  HTTP_METHODS,
  type HttpStep,
  type KeyValue,
  type LoadExtraction,
  type LoadTest,
  type LoadTestConfig,
  newStepId,
  type Scenario,
  TEMPLATES,
  type ThresholdSpec,
} from '../shared/loadtest';
import { analyzeScript, issueText } from './k6';
import { normalizeConfig, normalizeNotify, normalizeSchedule } from './model';

export const IMPORT_SOURCES = ['curl', 'har', 'openapi', 'postman', 'k6', 'monitor', 'opsvorn'] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export interface ImportedOperation {
  id: string;
  method: string;
  path: string;
  summary: string;
  tag: string | null;
}

/** A draft test: what the editor opens with. Nothing is saved until the user saves it. */
export interface ImportResult {
  /** "script" for k6 scripts; flows otherwise. */
  kind?: LoadTest['kind'];
  name: string;
  description: string;
  tags: string[];
  config: LoadTestConfig;
  /** Requests turned into steps. */
  steps: number;
  warnings: string[];
  /** OpenAPI: every operation in the spec, for picking a subset. */
  operations?: ImportedOperation[];
}

/** The load an imported flow starts with: a smoke test the user scales up in the editor. */
function draftScenario(name: string, flow: FlowStep[]): Scenario {
  return { name, executor: TEMPLATES.smoke.executor(2), flow };
}

const DEFAULT_THRESHOLDS: ThresholdSpec[] = TEMPLATES.smoke.thresholds.map((t) => ({ ...t }));

function draft(name: string, baseUrl: string, flow: FlowStep[], extra: Partial<LoadTestConfig> = {}): LoadTestConfig {
  return {
    baseUrl,
    variables: {},
    scenarios: [draftScenario('default', flow)],
    thresholds: DEFAULT_THRESHOLDS.map((t) => ({ ...t })),
    dataFiles: [],
    options: {},
    ...extra,
  };
}

function countRequests(steps: FlowStep[]): number {
  let n = 0;
  for (const s of steps) n += s.kind === 'group' ? countRequests(s.steps) : s.kind === 'http' ? 1 : 0;
  return n;
}

const asMethod = (m: string | undefined | null): HttpMethod => {
  const up = String(m ?? 'GET').toUpperCase();
  return (HTTP_METHODS as readonly string[]).includes(up) ? (up as HttpMethod) : 'GET';
};

function stepName(method: string, url: string): string {
  try {
    const u = new URL(url, 'http://x');
    return `${method} ${decodeURIComponent(u.pathname) || '/'}`;
  } catch {
    return `${method} ${url}`.slice(0, 120);
  }
}

const statusCheck = (status: number): Assertion => ({ source: 'status', operator: 'eq', target: status });

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Uses the most common origin as the base URL and makes URLs on it relative. */
function factorBaseUrl(steps: HttpStep[]): string {
  const counts = new Map<string, number>();
  for (const s of steps) {
    const o = originOf(s.url);
    if (o) counts.set(o, (counts.get(o) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!top) return '';
  for (const s of steps) {
    if (originOf(s.url) === top) s.url = s.url.slice(top.length) || '/';
  }
  return top;
}

function allHttp(steps: FlowStep[]): HttpStep[] {
  const out: HttpStep[] = [];
  for (const s of steps) {
    if (s.kind === 'http') out.push(s);
    else if (s.kind === 'group') out.push(...allHttp(s.steps));
  }
  return out;
}

/** Body and content type as a step stores them: JSON and form bodies get their own types. */
function bodyOf(contentType: string | null, text: string | null | undefined): Pick<HttpStep, 'bodyType' | 'body' | 'form'> & { dropContentType: boolean } {
  if (text === null || text === undefined || text === '') return { bodyType: 'none', dropContentType: false };
  const ct = (contentType ?? '').toLowerCase();
  const looksJson = /^\s*[[{]/.test(text);
  if (ct.includes('json') || (!ct && looksJson)) {
    let body = text;
    try {
      body = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Keep it as typed (it may contain {{templates}}).
    }
    return { bodyType: 'json', body, dropContentType: !ct || ct.startsWith('application/json') };
  }
  if (ct.includes('x-www-form-urlencoded') || (!ct && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(text))) {
    const form: KeyValue[] = [];
    for (const pair of text.split('&')) {
      if (!pair) continue;
      const i = pair.indexOf('=');
      const dec = (s: string) => {
        try {
          return decodeURIComponent(s.replace(/\+/g, ' '));
        } catch {
          return s;
        }
      };
      form.push({ name: dec(i < 0 ? pair : pair.slice(0, i)), value: dec(i < 0 ? '' : pair.slice(i + 1)) });
    }
    return { bodyType: 'form', form, dropContentType: true };
  }
  return { bodyType: 'raw', body: text, dropContentType: false };
}

const SKIP_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'upgrade-insecure-requests', 'priority', 'if-none-match', 'if-modified-since', 'te', 'keep-alive', 'transfer-encoding']);

function keepHeader(name: string): boolean {
  const n = name.toLowerCase();
  return !n.startsWith(':') && !n.startsWith('sec-') && !SKIP_HEADERS.has(n);
}

function httpStep(fields: Partial<HttpStep> & Pick<HttpStep, 'method' | 'url'>): HttpStep {
  const step: HttpStep = { kind: 'http', id: newStepId(), name: fields.name || stepName(fields.method, fields.url), method: fields.method, url: fields.url };
  for (const k of ['query', 'headers', 'bodyType', 'body', 'form', 'checks', 'extract', 'think', 'timeoutMs', 'followRedirects', 'expectedStatus'] as const) {
    const v = fields[k];
    if (v === undefined || (Array.isArray(v) && !v.length)) continue;
    (step as unknown as Record<string, unknown>)[k] = v;
  }
  if (step.bodyType === 'none') delete step.bodyType;
  return step;
}

// ---------------------------------------------------------------- curl

/** Splits a shell command into words: quotes, $'…' strings, escapes and line continuations. */
export function shellWords(input: string): string[] {
  const s = input.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const out: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, j < 0 ? s.length : j);
      i = j < 0 ? s.length : j + 1;
      has = true;
    } else if (c === '$' && s[i + 1] === "'") {
      i += 2;
      while (i < s.length && s[i] !== "'") {
        if (s[i] === '\\' && i + 1 < s.length) {
          const e = s[i + 1]!;
          const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' };
          if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 2, i + 4))) {
            cur += String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16));
            i += 4;
          } else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
            cur += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            cur += simple[e] ?? e;
            i += 2;
          }
        } else cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1]!)) {
          cur += s[i + 1];
          i += 2;
        } else cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[i + 1];
      i += 2;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
      i++;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** Splits pasted text into curl commands (each starts on a line beginning with "curl"). */
function curlCommands(text: string): string[] {
  const joined = text.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const out: string[] = [];
  for (const line of joined.split(/\r?\n/)) {
    const t = line.trim().replace(/^\$\s+/, '');
    if (/^curl(\.exe)?\s/i.test(t)) out.push(t);
    else if (out.length && t) out[out.length - 1] += `\n${line}`;
  }
  return out;
}

const CURL_VALUE_FLAGS = new Set([
  '-X', '--request', '-H', '--header', '-d', '--data', '--data-ascii', '--data-raw', '--data-binary', '--data-urlencode', '--json', '-F', '--form', '--form-string',
  '-u', '--user', '-b', '--cookie', '-A', '--user-agent', '-e', '--referer', '--url', '-o', '--output', '-m', '--max-time', '--connect-timeout', '-w', '--write-out',
  '-x', '--proxy', '--retry', '-c', '--cookie-jar', '-T', '--upload-file', '-E', '--cert', '--cacert', '--key', '-r', '--range', '-z', '--time-cond', '--resolve',
]);
const CURL_SHORT_BOOL = new Set(['s', 'S', 'v', 'i', 'L', 'k', 'G', 'I', 'f', 'N', 'g', '#', '0', '1', '2', '3', '4', '6', 'q', 'n', 'j', 'l', 'O', 'R', 'Z']);

interface CurlParse {
  step: HttpStep;
  insecure: boolean;
  warnings: string[];
}

export function parseCurl(command: string): CurlParse {
  const words = shellWords(command);
  if (!/^curl(\.exe)?$/i.test(words[0] ?? '')) throw new Error('Not a curl command');
  const warnings: string[] = [];
  let method: string | null = null;
  const headers: KeyValue[] = [];
  const data: string[] = [];
  let url: string | null = null;
  let get = false;
  let head = false;
  let follow = false;
  let insecure = false;
  let json = false;
  let timeoutMs: number | undefined;
  const flags: Array<[string, string | null]> = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === '|' || w === ';' || w === '&&' || w === '>' || w === '||') break;
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq > 0 ? w.slice(0, eq) : w;
      if (CURL_VALUE_FLAGS.has(name)) flags.push([name, eq > 0 ? w.slice(eq + 1) : (words[++i] ?? '')]);
      else flags.push([name, null]);
    } else if (w.startsWith('-') && w.length > 1) {
      // -XPOST, -H'…', -sSL, -sX POST
      for (let j = 1; j < w.length; j++) {
        const f = `-${w[j]}`;
        if (CURL_VALUE_FLAGS.has(f)) {
          const rest = w.slice(j + 1);
          flags.push([f, rest || (words[++i] ?? '')]);
          break;
        }
        if (!CURL_SHORT_BOOL.has(w[j]!)) warnings.push(`Ignored the curl option ${f}`);
        flags.push([f, null]);
      }
    } else if (url === null) url = w;
  }
  for (const [f, v] of flags) {
    switch (f) {
      case '-X':
      case '--request':
        method = (v ?? '').toUpperCase();
        break;
      case '-H':
      case '--header': {
        const i = (v ?? '').indexOf(':');
        if (i > 0) headers.push({ name: v!.slice(0, i).trim(), value: v!.slice(i + 1).trim() });
        break;
      }
      case '-d':
      case '--data':
      case '--data-ascii':
      case '--data-binary':
      case '--data-raw':
        if (v?.startsWith('@') && f !== '--data-raw') warnings.push(`The body refers to a file (${v}); paste its content into the step`);
        else data.push(f === '-d' || f === '--data' || f === '--data-ascii' ? (v ?? '').replace(/\r?\n/g, '') : (v ?? ''));
        break;
      case '--data-urlencode': {
        const val = v ?? '';
        const i = val.indexOf('=');
        data.push(i < 0 ? encodeURIComponent(val) : `${val.slice(0, i)}=${encodeURIComponent(val.slice(i + 1))}`);
        break;
      }
      case '--json':
        data.push(v ?? '');
        json = true;
        break;
      case '-F':
      case '--form':
      case '--form-string':
        warnings.push('Multipart form fields (-F) are not supported; the step sends them URL-encoded');
        data.push(v ?? '');
        break;
      case '-u':
      case '--user':
        headers.push({ name: 'Authorization', value: `Basic ${Buffer.from(v ?? '').toString('base64')}` });
        break;
      case '-b':
      case '--cookie':
        if (v && v.includes('=')) headers.push({ name: 'Cookie', value: v });
        break;
      case '-A':
      case '--user-agent':
        headers.push({ name: 'User-Agent', value: v ?? '' });
        break;
      case '-e':
      case '--referer':
        headers.push({ name: 'Referer', value: v ?? '' });
        break;
      case '--url':
        url = v;
        break;
      case '-m':
      case '--max-time':
        if (Number(v) > 0) timeoutMs = Math.round(Number(v) * 1000);
        break;
      case '-G':
      case '--get':
        get = true;
        break;
      case '-I':
      case '--head':
        head = true;
        break;
      case '-L':
      case '--location':
        follow = true;
        break;
      case '-k':
      case '--insecure':
        insecure = true;
        break;
    }
  }
  if (!url) throw new Error('The curl command has no URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  let body: string | null = data.length ? data.join('&') : null;
  if (get && body !== null) {
    url += (url.includes('?') ? '&' : '?') + body;
    body = null;
  }
  const finalMethod = asMethod(method ?? (head ? 'HEAD' : body !== null ? 'POST' : 'GET'));
  let contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? null;
  if (json && !contentType) {
    contentType = 'application/json';
    if (!headers.some((h) => h.name.toLowerCase() === 'accept')) headers.push({ name: 'Accept', value: 'application/json' });
  }
  const b = bodyOf(contentType ?? (body !== null && !/^\s*[[{]/.test(body) ? 'application/x-www-form-urlencoded' : null), body);
  const kept = headers.filter((h) => !(b.dropContentType && h.name.toLowerCase() === 'content-type') && (h.name.toLowerCase() === 'cookie' || keepHeader(h.name)));
  return {
    step: httpStep({ method: finalMethod, url, headers: kept, bodyType: b.bodyType, body: b.body, form: b.form, followRedirects: follow ? true : undefined, timeoutMs }),
    insecure,
    warnings,
  };
}

export function importCurl(text: string): ImportResult {
  const commands = curlCommands(text);
  if (!commands.length) throw new Error('Paste one or more curl commands (each starting with "curl")');
  const warnings: string[] = [];
  const steps: HttpStep[] = [];
  let insecure = false;
  for (const [i, c] of commands.entries()) {
    try {
      const p = parseCurl(c);
      steps.push(p.step);
      insecure ||= p.insecure;
      warnings.push(...p.warnings.map((w) => (commands.length > 1 ? `Command ${i + 1}: ${w}` : w)));
    } catch (err) {
      warnings.push(`Command ${i + 1} was skipped: ${(err as Error).message}`);
    }
  }
  if (!steps.length) throw new Error(warnings[0] ?? 'No curl command could be read');
  const baseUrl = factorBaseUrl(steps);
  const host = baseUrl ? new URL(baseUrl).host : 'curl';
  return {
    name: `${host} (curl)`,
    description: `Imported from ${steps.length} curl command${steps.length === 1 ? '' : 's'}.`,
    tags: ['imported'],
    config: draft(host, baseUrl, steps, { options: insecure ? { insecureTls: true } : {} }),
    steps: steps.length,
    warnings: [...new Set(warnings)],
  };
}

// ---------------------------------------------------------------- HAR

interface HarHeader {
  name: string;
  value: string;
}
interface HarEntry {
  pageref?: string;
  startedDateTime: string;
  time?: number;
  request: { method: string; url: string; headers?: HarHeader[]; postData?: { mimeType?: string; text?: string; params?: Array<{ name: string; value?: string }> } };
  response?: { status?: number; content?: { mimeType?: string }; headers?: HarHeader[] };
  _resourceType?: string;
}

const STATIC_EXT = /\.(js|mjs|css|png|jpe?g|gif|svg|ico|webp|avif|bmp|woff2?|ttf|otf|eot|map|mp4|webm|mp3|wav|ogg|pdf)(\?|$)/i;
const STATIC_TYPES = /^(image|font|audio|video)\/|^text\/css|javascript|ecmascript|application\/(x-)?font|application\/wasm/i;
const STATIC_RESOURCE = new Set(['stylesheet', 'script', 'image', 'font', 'media', 'manifest', 'texttrack', 'ping', 'other', 'websocket', 'eventsource']);

function isStatic(e: HarEntry): boolean {
  if (e._resourceType && STATIC_RESOURCE.has(e._resourceType) && e._resourceType !== 'other') return true;
  const mime = e.response?.content?.mimeType ?? '';
  return STATIC_TYPES.test(mime) || STATIC_EXT.test(e.request.url.split('#')[0]!);
}

const hostOf = (url: string) => new URL(url).hostname.toLowerCase();
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'ltd', 'mil', 'ne', 'net', 'or', 'org', 'plc']);

/** The registrable part of a host, roughly: shop.example.com and api.example.com are one site; so are a.shop.co.uk and shop.co.uk. */
export function siteOf(host: string): string {
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  const labels = host.replace(/\.$/, '').split('.');
  const n = labels.length > 2 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-n).join('.');
}

/** Requests to sites other than the recorded pages' are analytics, ads and widgets: someone else's servers. */
function dropThirdParty(entries: HarEntry[], warnings: string[]): HarEntry[] {
  const docs = entries.filter((e) => e._resourceType === 'document' || /^text\/html/i.test(e.response?.content?.mimeType ?? ''));
  const sites = new Set((docs.length ? docs : entries.slice(0, 1)).map((e) => siteOf(hostOf(e.request.url))));
  const kept = entries.filter((e) => sites.has(siteOf(hostOf(e.request.url))));
  const others = entries.filter((e) => !kept.includes(e));
  if (others.length) {
    const hosts = [...new Set(others.map((e) => hostOf(e.request.url)))];
    const more = hosts.length > 3 ? ` and ${hosts.length - 3} more` : '';
    warnings.push(`Dropped ${others.length} request${others.length === 1 ? '' : 's'} to third-party hosts (${hosts.slice(0, 3).join(', ')}${more})`);
  }
  return kept;
}

export function importHar(input: string | Record<string, unknown>, opts: { keepStatic?: boolean; minThinkSec?: number } = {}): ImportResult {
  let har: { log?: { entries?: HarEntry[]; pages?: Array<{ id: string; title?: string }>; creator?: { name?: string } } };
  try {
    har = typeof input === 'string' ? JSON.parse(input) : (input as typeof har);
  } catch {
    throw new Error('The HAR file is not valid JSON');
  }
  const entries = (har.log?.entries ?? []).filter((e) => e?.request?.url && /^https?:/i.test(e.request.url));
  if (!entries.length) throw new Error('The HAR file has no HTTP requests');
  entries.sort((a, b) => Date.parse(a.startedDateTime) - Date.parse(b.startedDateTime));
  const warnings: string[] = [];
  const httpOnly = entries.filter((e) => (opts.keepStatic || !isStatic(e)) && e.response?.status !== 101 && e.response?.status !== 0);
  const dropped = entries.length - httpOnly.length;
  if (dropped) warnings.push(`Dropped ${dropped} static asset${dropped === 1 ? '' : 's'} and non-HTTP request${dropped === 1 ? '' : 's'} (images, scripts, styles, fonts)`);
  if (!httpOnly.length) throw new Error('Every request in the HAR file is a static asset; import again keeping static assets');
  const kept = opts.keepStatic ? httpOnly : dropThirdParty(httpOnly, warnings);
  const pages = new Map((har.log?.pages ?? []).map((p) => [p.id, p.title || p.id]));
  const minThink = opts.minThinkSec ?? 0.5;
  const groups = new Map<string, GroupStep>();
  const flow: FlowStep[] = [];
  let prev: { step: HttpStep; end: number } | null = null;
  let cookies = false;
  for (const e of kept) {
    const headers = (e.request.headers ?? []).filter((h) => keepHeader(h.name)).map((h) => ({ name: h.name, value: h.value }));
    if ((e.request.headers ?? []).some((h) => h.name.toLowerCase() === 'cookie')) cookies = true;
    const ct = (e.request.headers ?? []).find((h) => h.name.toLowerCase() === 'content-type')?.value ?? e.request.postData?.mimeType ?? null;
    const text = e.request.postData?.text ?? (e.request.postData?.params?.length ? e.request.postData.params.map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value ?? '')}`).join('&') : null);
    const b = bodyOf(ct, text);
    const status = e.response?.status ?? 0;
    const step = httpStep({
      method: asMethod(e.request.method),
      url: e.request.url,
      headers: headers.filter((h) => !(b.dropContentType && h.name.toLowerCase() === 'content-type')),
      bodyType: b.bodyType,
      body: b.body,
      form: b.form,
      checks: status >= 200 && status < 400 ? [statusCheck(status)] : [],
      expectedStatus: status >= 400 ? String(status) : undefined,
    });
    const start = Date.parse(e.startedDateTime);
    if (prev) {
      const gap = (start - prev.end) / 1000;
      if (gap >= minThink) prev.step.think = { min: Math.round(Math.min(gap, 60) * 10) / 10 };
    }
    prev = { step, end: start + Math.max(0, e.time ?? 0) };
    const page = e.pageref ? pages.get(e.pageref) : undefined;
    if (page) {
      let g = groups.get(page);
      if (!g) {
        let name = page;
        try {
          if (/^https?:\/\//.test(page)) name = new URL(page).pathname || page;
        } catch {
          // keep the title
        }
        g = { kind: 'group', id: newStepId(), name: `Page ${name}`.slice(0, 120), steps: [] };
        groups.set(page, g);
        flow.push(g);
      }
      g.steps.push(step);
    } else flow.push(step);
  }
  if (cookies) warnings.push('Cookie headers were dropped: each VU keeps its own cookie jar, so log in as part of the flow');
  const flat = allHttp(flow);
  const baseUrl = factorBaseUrl(flat);
  const host = baseUrl ? new URL(baseUrl).host : 'recording';
  return {
    name: `${host} (recording)`,
    description: `Imported from a HAR recording: ${flat.length} request${flat.length === 1 ? '' : 's'}${groups.size ? ` on ${groups.size} page${groups.size === 1 ? '' : 's'}` : ''}, with the recorded pauses as think time.`,
    tags: ['imported', 'har'],
    config: draft(host, baseUrl, flow.length === 1 && flow[0]!.kind === 'group' ? flow[0]!.steps : flow),
    steps: flat.length,
    warnings,
  };
}

// ---------------------------------------------------------------- OpenAPI 3

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const OPENAPI_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

function resolveRef(spec: Json, v: unknown, depth = 0): Json | null {
  if (!isObj(v)) return null;
  if (typeof v.$ref === 'string' && depth < 20) {
    const ref = v.$ref;
    if (!ref.startsWith('#/')) return null;
    let cur: unknown = spec;
    for (const part of ref.slice(2).split('/')) cur = isObj(cur) ? cur[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
    return resolveRef(spec, cur, depth + 1);
  }
  return v;
}

/** An example value for a JSON schema: its example, default or enum, else one built from its type. */
export function schemaExample(spec: Json, schemaIn: unknown, depth = 0, name = ''): unknown {
  const schema = resolveRef(spec, schemaIn);
  if (!schema || depth > 6) return null;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.allOf)) {
    const merged: Json = {};
    for (const part of schema.allOf) {
      const v = schemaExample(spec, part, depth + 1, name);
      if (isObj(v)) Object.assign(merged, v);
    }
    return merged;
  }
  for (const k of ['oneOf', 'anyOf'] as const) {
    const list = schema[k];
    if (Array.isArray(list) && list.length) return schemaExample(spec, list[0], depth + 1, name);
  }
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  if (type === 'object' || (!type && isObj(schema.properties))) {
    const out: Json = {};
    const props = isObj(schema.properties) ? schema.properties : {};
    for (const [k, v] of Object.entries(props).slice(0, 40)) {
      const pv = resolveRef(spec, v);
      if (pv?.readOnly === true) continue;
      out[k] = schemaExample(spec, v, depth + 1, k);
    }
    return out;
  }
  if (type === 'array') return [schemaExample(spec, schema.items, depth + 1, name)];
  if (type === 'integer' || type === 'number') {
    const min = typeof schema.minimum === 'number' ? schema.minimum : null;
    return min !== null ? min : type === 'integer' ? 1 : 1.5;
  }
  if (type === 'boolean') return true;
  switch (schema.format) {
    case 'uuid':
      return '{{$uuid}}';
    case 'date-time':
      return '{{$isoTimestamp}}';
    case 'date':
      return '2025-01-01';
    case 'email':
      return 'loadtest+{{$vu}}@example.com';
    case 'uri':
    case 'url':
      return 'https://example.com';
    case 'int64':
    case 'int32':
      return 1;
  }
  return name ? `${name}` : 'string';
}

function paramValue(spec: Json, p: Json): string {
  const v = p.example ?? (isObj(p.examples) ? (Object.values(p.examples).map((e) => resolveRef(spec, e)?.value).find((x) => x !== undefined) ?? undefined) : undefined) ?? schemaExample(spec, p.schema, 0, String(p.name ?? ''));
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Specs come as JSON or YAML. */
function parseSpec(text: string): Json {
  let spec: unknown;
  try {
    spec = JSON.parse(text);
  } catch {
    try {
      spec = parseYaml(text);
    } catch (err) {
      throw new Error(`The spec is neither JSON nor valid YAML: ${String((err as Error)?.message ?? err).split('\n')[0]}`);
    }
  }
  if (!isObj(spec)) throw new Error('This is not an OpenAPI 3 spec');
  return spec;
}

export function importOpenApi(input: string | Json, opts: { operations?: string[] | null; baseUrl?: string } = {}): ImportResult {
  const spec = typeof input === 'string' ? parseSpec(input) : input;
  const version = String(spec.openapi ?? spec.swagger ?? '');
  if (!version.startsWith('3')) throw new Error(version ? `OpenAPI ${version} is not supported; use an OpenAPI 3 spec` : 'This is not an OpenAPI 3 spec (no "openapi" field)');
  const paths = isObj(spec.paths) ? spec.paths : {};
  const operations: ImportedOperation[] = [];
  const steps: HttpStep[] = [];
  const variables: Record<string, string> = {};
  const warnings: string[] = [];
  const wanted = opts.operations?.length ? new Set(opts.operations) : null;
  for (const [path, itemRaw] of Object.entries(paths)) {
    const item = resolveRef(spec, itemRaw);
    if (!item) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const m of OPENAPI_METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      const id = `${m.toUpperCase()} ${path}`;
      const summary = String(op.summary ?? op.operationId ?? '');
      operations.push({ id, method: m.toUpperCase(), path, summary, tag: Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : null });
      if (wanted ? !wanted.has(id) : op.deprecated === true) continue;
      const params = [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])].map((p) => resolveRef(spec, p)).filter((p): p is Json => Boolean(p));
      let url = path;
      const query: KeyValue[] = [];
      const headers: KeyValue[] = [];
      for (const p of params) {
        const name = String(p.name ?? '');
        if (!name) continue;
        if (p.in === 'path') {
          const v = name.replace(/[^A-Za-z0-9_]/g, '_');
          variables[v] ??= paramValue(spec, p);
          url = url.replace(`{${name}}`, `{{${v}}}`);
        } else if (p.in === 'query' && (p.required === true || p.example !== undefined)) query.push({ name, value: paramValue(spec, p) });
        else if (p.in === 'header' && p.required === true) headers.push({ name, value: paramValue(spec, p) });
      }
      const rb = resolveRef(spec, op.requestBody);
      let bodyType: HttpStep['bodyType'] = 'none';
      let body: string | undefined;
      let form: KeyValue[] | undefined;
      if (rb && isObj(rb.content)) {
        const content = rb.content;
        const jsonType = Object.keys(content).find((k) => k.includes('json'));
        const formType = Object.keys(content).find((k) => k.includes('x-www-form-urlencoded'));
        if (jsonType) {
          const media = resolveRef(spec, content[jsonType]) ?? {};
          const ex = media.example ?? (isObj(media.examples) ? Object.values(media.examples).map((e) => resolveRef(spec, e)?.value).find((x) => x !== undefined) : undefined) ?? schemaExample(spec, media.schema);
          bodyType = 'json';
          body = JSON.stringify(ex ?? {}, null, 2);
        } else if (formType) {
          const media = resolveRef(spec, content[formType]) ?? {};
          const ex = schemaExample(spec, media.schema);
          bodyType = 'form';
          form = isObj(ex) ? Object.entries(ex).map(([k, v]) => ({ name: k, value: typeof v === 'string' ? v : JSON.stringify(v) })) : [];
        } else if (Object.keys(content).length) warnings.push(`${id}: request bodies of type ${Object.keys(content)[0]} are left empty`);
      }
      const responses = isObj(op.responses) ? Object.keys(op.responses) : [];
      const ok = responses.find((r) => /^2\d\d$/.test(r)) ?? responses.find((r) => /^2XX$/i.test(r));
      steps.push(
        httpStep({
          name: summary ? summary.slice(0, 120) : id,
          method: asMethod(m),
          url,
          query,
          headers,
          bodyType,
          body,
          form,
          checks: ok && /^\d+$/.test(ok) ? [statusCheck(Number(ok))] : [],
        }),
      );
    }
  }
  if (!operations.length) throw new Error('The spec has no operations');
  if (!steps.length && wanted) throw new Error('None of the picked operations are in the spec');
  const servers = Array.isArray(spec.servers) ? spec.servers.filter(isObj) : [];
  let baseUrl = opts.baseUrl ?? '';
  if (!baseUrl && servers[0]) {
    let u = String(servers[0].url ?? '');
    const vars = isObj(servers[0].variables) ? servers[0].variables : {};
    for (const [k, v] of Object.entries(vars)) if (isObj(v)) u = u.replace(`{${k}}`, String(v.default ?? ''));
    if (/^https?:\/\//.test(u)) baseUrl = u.replace(/\/$/, '');
    else if (u && u !== '/') {
      warnings.push(`The spec's server URL "${u}" is relative: set the base URL to your host and keep the path`);
      for (const s of steps) s.url = `${u.replace(/\/$/, '')}${s.url}`;
    }
  }
  const schemes = isObj(spec.components) && isObj(spec.components.securitySchemes) ? Object.values(spec.components.securitySchemes).map((s) => resolveRef(spec, s)).filter(Boolean) : [];
  if (schemes.some((s) => s!.type === 'http' && String(s!.scheme).toLowerCase() === 'bearer') || schemes.some((s) => s!.type === 'oauth2' || s!.type === 'openIdConnect')) {
    for (const s of steps) s.headers = [...(s.headers ?? []), { name: 'Authorization', value: 'Bearer {{secrets.TOKEN}}' }];
    warnings.push('The API uses bearer tokens: add a secret named TOKEN');
  } else {
    const apiKey = schemes.find((s) => s!.type === 'apiKey' && s!.in === 'header');
    if (apiKey) {
      for (const s of steps) s.headers = [...(s.headers ?? []), { name: String(apiKey.name), value: '{{secrets.API_KEY}}' }];
      warnings.push(`The API uses an API key header (${String(apiKey.name)}): add a secret named API_KEY`);
    }
  }
  if (steps.length > 50 && !wanted) warnings.push(`The flow has ${steps.length} steps: pick the operations a real client calls together`);
  const info = isObj(spec.info) ? spec.info : {};
  const title = String(info.title ?? 'API');
  return {
    name: `${title} (OpenAPI)`,
    description: String(info.description ?? '').slice(0, 500) || `Imported from the ${title} OpenAPI spec.`,
    tags: ['imported', 'openapi'],
    config: draft(title, baseUrl, steps, { variables }),
    steps: steps.length,
    warnings,
    operations,
  };
}

// ---------------------------------------------------------------- Postman v2.1

interface PmKv {
  key?: string;
  value?: unknown;
  disabled?: boolean;
  type?: string;
}
interface PmRequest {
  method?: string;
  url?: string | { raw?: string; query?: PmKv[] };
  header?: PmKv[] | string;
  body?: { mode?: string; raw?: string; urlencoded?: PmKv[]; formdata?: PmKv[]; graphql?: { query?: string; variables?: string }; options?: { raw?: { language?: string } } };
  auth?: PmAuth;
}
interface PmAuth {
  type?: string;
  bearer?: PmKv[] | Record<string, unknown>;
  basic?: PmKv[] | Record<string, unknown>;
  apikey?: PmKv[] | Record<string, unknown>;
}
interface PmItem {
  name?: string;
  item?: PmItem[];
  request?: PmRequest | string;
  event?: unknown[];
  auth?: PmAuth;
}

const PM_DYNAMIC: Record<string, string> = {
  $guid: '{{$uuid}}',
  $randomUUID: '{{$uuid}}',
  $timestamp: '{{$timestamp}}',
  $isoTimestamp: '{{$isoTimestamp}}',
  $randomInt: '{{$randomInt(0,1000)}}',
};

function pmText(v: unknown, warnings: Set<string>): string {
  const s = v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  return s.replace(/\{\{\s*(\$[A-Za-z]+)\s*\}\}/g, (all, name: string) => {
    const mapped = PM_DYNAMIC[name];
    if (!mapped) warnings.add(`Postman's ${name} has no equivalent; replace it in the steps`);
    return mapped ?? all;
  });
}

function pmField(list: PmKv[] | Record<string, unknown> | undefined, key: string): string | undefined {
  if (!list) return undefined;
  if (Array.isArray(list)) {
    const v = list.find((x) => x.key === key)?.value;
    return v === undefined ? undefined : String(v);
  }
  const v = list[key];
  return v === undefined ? undefined : String(v);
}

function pmAuthHeader(auth: PmAuth | undefined, warnings: Set<string>): KeyValue | null {
  if (!auth?.type || auth.type === 'noauth') return null;
  if (auth.type === 'bearer') return { name: 'Authorization', value: `Bearer ${pmText(pmField(auth.bearer, 'token') ?? '', warnings)}` };
  if (auth.type === 'basic') {
    const user = pmField(auth.basic, 'username') ?? '';
    const pass = pmField(auth.basic, 'password') ?? '';
    if (/\{\{/.test(user + pass)) {
      warnings.add('Basic auth built from variables: replace the Authorization header with the encoded value or a secret');
      return { name: 'Authorization', value: 'Basic {{secrets.BASIC_AUTH}}' };
    }
    return { name: 'Authorization', value: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` };
  }
  if (auth.type === 'apikey' && (pmField(auth.apikey, 'in') ?? 'header') === 'header') {
    return { name: pmField(auth.apikey, 'key') ?? 'X-API-Key', value: pmText(pmField(auth.apikey, 'value') ?? '', warnings) };
  }
  warnings.add(`Postman ${auth.type} auth is not converted; add the header it sends`);
  return null;
}

export function importPostman(input: string | Json): ImportResult {
  let col: { info?: { name?: string; description?: unknown; schema?: string }; item?: PmItem[]; variable?: PmKv[]; auth?: PmAuth };
  try {
    col = typeof input === 'string' ? JSON.parse(input) : (input as typeof col);
  } catch {
    throw new Error('The collection is not valid JSON');
  }
  if (!Array.isArray(col.item)) throw new Error('This is not a Postman collection (no "item" list)');
  if (col.info?.schema && !/v2\.[01]/.test(col.info.schema)) throw new Error('Export the collection as Postman Collection v2.1');
  const warnings = new Set<string>();
  const variables: Record<string, string> = {};
  for (const v of col.variable ?? []) if (v.key && !v.disabled) variables[v.key] = pmText(v.value, warnings);
  let scripts = 0;
  const convert = (items: PmItem[], parentAuth: PmAuth | undefined): FlowStep[] => {
    const out: FlowStep[] = [];
    for (const it of items) {
      if (Array.isArray(it.item)) {
        const steps = convert(it.item, it.auth ?? parentAuth);
        if (steps.length) out.push({ kind: 'group', id: newStepId(), name: (it.name ?? 'Folder').slice(0, 120), steps });
        continue;
      }
      if (!it.request) continue;
      if (Array.isArray(it.event) && it.event.length) scripts++;
      const req: PmRequest = typeof it.request === 'string' ? { method: 'GET', url: it.request } : it.request;
      const rawUrl = typeof req.url === 'string' ? req.url : (req.url?.raw ?? '');
      if (!rawUrl) continue;
      const headers: KeyValue[] = Array.isArray(req.header) ? req.header.filter((h) => h.key && !h.disabled).map((h) => ({ name: h.key!, value: pmText(h.value, warnings) })) : [];
      const auth = pmAuthHeader(req.auth ?? it.auth ?? parentAuth, warnings);
      if (auth && !headers.some((h) => h.name.toLowerCase() === auth.name.toLowerCase())) headers.push(auth);
      const ct = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? null;
      let b: ReturnType<typeof bodyOf> = { bodyType: 'none', dropContentType: false };
      const body = req.body;
      if (body?.mode === 'raw' && body.raw) b = bodyOf(ct ?? (body.options?.raw?.language === 'json' ? 'application/json' : null), pmText(body.raw, warnings));
      else if (body?.mode === 'urlencoded') b = { bodyType: 'form', form: (body.urlencoded ?? []).filter((f) => f.key && !f.disabled).map((f) => ({ name: f.key!, value: pmText(f.value, warnings) })), dropContentType: true };
      else if (body?.mode === 'formdata') {
        const fields = (body.formdata ?? []).filter((f) => f.key && !f.disabled);
        if (fields.some((f) => f.type === 'file')) warnings.add('File upload fields were dropped (multipart uploads are not supported)');
        b = { bodyType: 'form', form: fields.filter((f) => f.type !== 'file').map((f) => ({ name: f.key!, value: pmText(f.value, warnings) })), dropContentType: true };
      } else if (body?.mode === 'graphql' && body.graphql) {
        let vars: unknown = {};
        try {
          vars = body.graphql.variables ? JSON.parse(body.graphql.variables) : {};
        } catch {
          vars = {};
        }
        b = { bodyType: 'json', body: JSON.stringify({ query: body.graphql.query ?? '', variables: vars }, null, 2), dropContentType: true };
      }
      out.push(
        httpStep({
          name: (it.name ?? '').slice(0, 120) || undefined,
          method: asMethod(req.method),
          url: pmText(rawUrl, warnings),
          headers: headers.filter((h) => !(b.dropContentType && h.name.toLowerCase() === 'content-type')),
          bodyType: b.bodyType,
          body: b.body,
          form: b.form,
        }),
      );
    }
    return out;
  };
  let flow = convert(col.item, col.auth);
  if (scripts) warnings.add(`${scripts} request${scripts === 1 ? ' has' : 's have'} Postman test or pre-request scripts; add checks and extractions to the steps instead`);
  let baseUrl = '';
  const baseVar = Object.keys(variables).find((k) => /^(base_?url|baseUri|host|url)$/i.test(k));
  if (baseVar && /^https?:\/\//.test(variables[baseVar]!)) {
    baseUrl = variables[baseVar]!.replace(/\/$/, '');
    const prefix = `{{${baseVar}}}`;
    for (const s of allHttp(flow)) if (s.url.startsWith(prefix)) s.url = s.url.slice(prefix.length) || '/';
    delete variables[baseVar];
  } else baseUrl = factorBaseUrl(allHttp(flow));
  if (flow.length === 1 && flow[0]!.kind === 'group') flow = flow[0]!.steps;
  const n = countRequests(flow);
  if (!n) throw new Error('The collection has no requests');
  const name = col.info?.name ?? 'Postman collection';
  const desc = typeof col.info?.description === 'string' ? col.info.description : '';
  return {
    name,
    description: desc.slice(0, 500) || `Imported from the Postman collection “${name}”.`,
    tags: ['imported', 'postman'],
    config: draft(name, baseUrl, flow, { variables }),
    steps: n,
    warnings: [...warnings],
  };
}

// ---------------------------------------------------------------- monitors

export interface MonitorLike {
  name: string;
  type: string;
  timeoutMs?: number | null;
  config: Record<string, unknown>;
  tags?: string[];
}

function headerList(h: unknown): KeyValue[] {
  return isObj(h) ? Object.entries(h).map(([name, value]) => ({ name, value: String(value) })) : [];
}

const EXTRACT_SOURCES: Record<string, LoadExtraction['source']> = { json: 'json', header: 'header', body_regex: 'regex', status: 'status' };

export function importMonitor(m: MonitorLike): ImportResult {
  const warnings: string[] = [];
  const c = m.config ?? {};
  const steps: HttpStep[] = [];
  let variables: Record<string, string> = {};
  let insecure = false;
  if (m.type === 'api') {
    const list = Array.isArray(c.steps) ? (c.steps as Array<Record<string, unknown>>) : [];
    variables = isObj(c.variables) ? Object.fromEntries(Object.entries(c.variables).map(([k, v]) => [k, String(v)])) : {};
    for (const s of list) {
      const headers = headerList(s.headers);
      const ct = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? null;
      const b = bodyOf(ct, typeof s.body === 'string' ? s.body : null);
      insecure ||= s.ignoreTls === true;
      steps.push(
        httpStep({
          name: typeof s.name === 'string' ? s.name : undefined,
          method: asMethod(String(s.method ?? 'GET')),
          url: String(s.url ?? ''),
          headers: headers.filter((h) => !(b.dropContentType && h.name.toLowerCase() === 'content-type')),
          bodyType: b.bodyType,
          body: b.body,
          form: b.form,
          checks: Array.isArray(s.assertions) ? (s.assertions as Assertion[]) : [],
          extract: Array.isArray(s.extract)
            ? (s.extract as Array<{ name: string; source: string; path?: string }>)
                .filter((e) => EXTRACT_SOURCES[e.source])
                .map((e) => ({ name: e.name, source: EXTRACT_SOURCES[e.source]!, ...(e.path ? { path: e.path } : {}) }))
            : [],
          followRedirects: s.followRedirects === false ? false : undefined,
          timeoutMs: m.timeoutMs ?? undefined,
        }),
      );
    }
  } else if (m.type === 'http') {
    const headers = headerList(c.headers);
    const ct = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? null;
    const b = bodyOf(ct, typeof c.body === 'string' ? c.body : null);
    insecure = c.ignoreTls === true;
    const checks: Assertion[] = [];
    if (typeof c.keyword === 'string' && c.keyword) checks.push({ source: 'body', operator: c.invertKeyword === true ? 'not_contains' : 'contains', target: c.keyword });
    steps.push(
      httpStep({
        name: m.name.slice(0, 120),
        method: asMethod(String(c.method ?? 'GET')),
        url: String(c.url ?? ''),
        headers: headers.filter((h) => !(b.dropContentType && h.name.toLowerCase() === 'content-type')),
        bodyType: b.bodyType,
        body: b.body,
        form: b.form,
        checks,
        expectedStatus: typeof c.expectedStatus === 'string' && c.expectedStatus ? c.expectedStatus : undefined,
        followRedirects: c.followRedirects === false ? false : undefined,
        timeoutMs: m.timeoutMs ?? undefined,
      }),
    );
  } else throw new Error(`Only API and HTTP monitors can be imported (this one is a ${m.type} monitor)`);
  const usable = steps.filter((s) => s.url);
  if (!usable.length) throw new Error('The monitor has no requests');
  const baseUrl = factorBaseUrl(usable);
  return {
    name: `${m.name} (load)`,
    description: `Load test built from the “${m.name}” monitor's ${usable.length === 1 ? 'request' : `${usable.length} steps`}.`,
    tags: [...new Set(['imported', 'monitor', ...(m.tags ?? [])])],
    config: draft(m.name, baseUrl, usable, { variables, options: insecure ? { insecureTls: true } : {} }),
    steps: usable.length,
    warnings,
  };
}

// ---------------------------------------------------------------- Opsvorn JSON

export const EXPORT_FORMAT = 'opsvorn-load-test';

export interface LoadTestExport {
  format: typeof EXPORT_FORMAT;
  version: 1;
  exportedAt: string;
  test: Pick<LoadTest, 'name' | 'description' | 'tags' | 'kind' | 'apmService' | 'config' | 'locations' | 'schedule' | 'notify'> & {
    /** Secret names only; values never leave Opsvorn. */
    secrets: string[];
  };
}

export function exportTest(t: LoadTest): LoadTestExport {
  return {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    test: {
      name: t.name,
      description: t.description,
      tags: t.tags,
      kind: t.kind,
      apmService: t.apmService,
      config: t.config,
      locations: t.locations,
      schedule: t.schedule,
      // Channels are per installation.
      notify: { ...t.notify, channelIds: [] },
      secrets: Object.keys(t.secrets),
    },
  };
}

export interface OpsvornImport extends ImportResult {
  kind: LoadTest['kind'];
  apmService: string | null;
  locations: string[];
  schedule: LoadTest['schedule'];
  notify: LoadTest['notify'];
  secretNames: string[];
}

export function importOpsvorn(input: string | Json): OpsvornImport {
  let doc: Json;
  try {
    doc = typeof input === 'string' ? JSON.parse(input) : input;
  } catch {
    throw new Error('The file is not valid JSON');
  }
  const t = (doc.format === EXPORT_FORMAT || doc.format === 'opsvorn-load-test') && isObj(doc.test) ? doc.test : isObj(doc.config) ? doc : null;
  if (!t) throw new Error('This is not an exported Opsvorn load test');
  const config = normalizeConfig(t.config);
  const secretNames = Array.isArray(t.secrets) ? t.secrets.filter((s): s is string => typeof s === 'string') : isObj(t.secrets) ? Object.keys(t.secrets) : [];
  const warnings = secretNames.length ? [`Set the secret value${secretNames.length === 1 ? '' : 's'} again: ${secretNames.join(', ')}`] : [];
  const steps = config.scenarios.reduce((n, s) => n + countRequests(s.flow ?? []), 0);
  // Someone should look at an imported test before it runs on its own or pages anyone.
  const schedule = normalizeSchedule(t.schedule);
  const notify = normalizeNotify({ ...(isObj(t.notify) ? t.notify : {}), channelIds: [] });
  if (schedule?.enabled) warnings.push('The schedule was imported switched off');
  if (notify.page) warnings.push('Paging was imported switched off');
  return {
    name: String(t.name ?? 'Imported test'),
    description: String(t.description ?? ''),
    tags: Array.isArray(t.tags) ? t.tags.map(String) : [],
    config,
    steps,
    warnings,
    kind: t.kind === 'script' ? 'script' : 'flow',
    apmService: typeof t.apmService === 'string' ? t.apmService : null,
    locations: Array.isArray(t.locations) ? t.locations.map(String) : [],
    schedule: schedule && { ...schedule, enabled: false },
    notify: { ...notify, page: false },
    secretNames,
  };
}

// ---------------------------------------------------------------- k6

/** A k6 script stays a script test: Opsvorn runs the JavaScript and reads the load from its options. */
export function importK6(content: string): ImportResult {
  const script = content.replace(/\r\n?/g, '\n');
  if (!/\bfrom\s+['"]k6(?:\/[\w/-]+)?['"]|\brequire\s*\(\s*['"]k6/.test(script)) throw new Error('This doesn’t look like a k6 script: it imports nothing from k6');
  const analysis = analyzeScript(script);
  if (analysis.errors.length) {
    const more = analysis.errors.length - 1;
    throw new Error(`${issueText(analysis.errors[0]!)}${more ? ` (and ${more} more problem${more > 1 ? 's' : ''})` : ''}`);
  }
  const title = /^\s*\/\/\s*([^\n]{3,120})\n/.exec(script)?.[1]?.trim();
  const warnings = analysis.warnings.map(issueText);
  for (const f of analysis.files) warnings.push(`The script opens "${f}": add a data file with that name before saving`);
  return {
    kind: 'script',
    name: title && !/^(import|export|const|let)\b/.test(title) ? title : 'Imported k6 script',
    description: '',
    tags: ['k6'],
    config: { baseUrl: '', variables: {}, scenarios: analysis.scenarios, thresholds: analysis.thresholds, dataFiles: [], options: analysis.options, script },
    steps: analysis.requests,
    warnings,
  };
}

/** Dispatches an import by source. */
export function importFrom(source: Exclude<ImportSource, 'monitor'>, content: string, opts: { operations?: string[] | null; keepStatic?: boolean } = {}): ImportResult {
  switch (source) {
    case 'k6':
      return importK6(content);
    case 'curl':
      return importCurl(content);
    case 'har':
      return importHar(content, { keepStatic: opts.keepStatic });
    case 'openapi':
      return importOpenApi(content, { operations: opts.operations });
    case 'postman':
      return importPostman(content);
    case 'opsvorn':
      return importOpsvorn(content);
  }
}
