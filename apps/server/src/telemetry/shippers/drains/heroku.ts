// Heroku: HTTPS log drains (application/logplex-1: octet-counted RFC 5424 frames), router and
// runtime metrics derived from the logs, release change events, and optional app webhooks.
import type { ChangeEventInput, ChangeKind } from '../../intake/changes';
import { isObject } from '../../intake/common';
import type { LogStatus } from '../../types';
import { levelOf, LruMap, mergeJsonMessage, setAttr, statusClass, str } from '../common';
import { SyslogFramer } from '../framing';
import { parseSyslog } from '../syslog';
import { DerivedMetrics } from './derived';
import {
  addError,
  checkAuthorization,
  type DrainInput,
  DrainError,
  type DrainOutput,
  drainEnv,
  drainService,
  durationMs,
  emptyOutput,
  header,
  hmac,
  metricTags,
  newLog,
  parseJsonRecords,
  parseLogfmt,
  safeEqual,
} from './common';

const MAX_FRAME = 64 * 1024;
const RELEASE_PAIR_MS = 2 * 60_000;

interface PendingAction {
  at: number;
  verb: string;
  text: string;
  author: string;
}

/** Per-drain memory of the last release-related action line ("Deploy abc123 by …"). */
const pendingActions = new LruMap<string, PendingAction>(5000);

// API lines read "Deploy 3f9c2ab by user dev@acme.dev" (older apps omit "user").
const RELEASE_RE = /^Release (v\d+) created by (?:user )?(.+)$/;
const ACTION_RE = /^(Deploy|Rollback|Set|Remove|Attach|Detach|Add|Update|Promote|Enable|Disable)\b(.*) by (?:user )?(\S+)$/;
const SCALE_RE = /^Scaled? to (.+) by (?:user )?(\S+)$/;
const L2MET_RE = /^(sample|count|measure)#(.+)$/;
const HEROKU_ERROR_RE = /\bError ([HLR]\d{2})\b|State changed from \w+ to crashed|\bcrashed\b/;
const LEVEL_PREFIX_RE = /^\s*\[?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRIT|CRITICAL|ALERT|EMERG)\]?[\s:|-]/;
const EXIT_RE = /^Process exited with status (\d+)/;

/** Value and unit of an l2met / log-runtime-metrics value: "21.00MB", "348836pages", "12ms". */
export function herokuValue(raw: string): { value: number; unit: string | null } | null {
  const m = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)([A-Za-z%]*)$/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  switch (m[2]!.toLowerCase()) {
    case '':
      return { value: n, unit: null };
    case 'b':
    case 'byte':
    case 'bytes':
      return { value: n, unit: 'byte' };
    case 'kb':
      return { value: n * 1024, unit: 'byte' };
    case 'mb':
      return { value: n * 1024 ** 2, unit: 'byte' };
    case 'gb':
      return { value: n * 1024 ** 3, unit: 'byte' };
    case 'ms':
      return { value: n, unit: 'millisecond' };
    case 's':
      return { value: n * 1000, unit: 'millisecond' };
    case 'us':
      return { value: n / 1000, unit: 'millisecond' };
    case '%':
      return { value: n, unit: 'percent' };
    default:
      return { value: n, unit: null };
  }
}

const metricKey = (k: string) => k.replace(/-/g, '_');

/** One logplex frame → log record (+ metrics and change events). */
function handleFrame(input: DrainInput, frame: string, out: DrainOutput, metrics: DerivedMetrics, actions: PendingAction[], releases: Array<{ at: number; version: string; author: string }>): void {
  const { drain, now } = input;
  const msg = parseSyslog(frame, now, { noStructuredData: true });
  const ts = msg.timestamp ?? now;
  const source = msg.appName ?? 'app';
  const proc = msg.procId ?? '';
  const service = drainService(drain);
  const env = drainEnv(drain);
  let status: LogStatus = 'info';
  const log = newLog(drain, 'heroku', { timestamp: ts, message: msg.message, status, service, env });
  setAttr(log.attributes, 'heroku.source', source);
  setAttr(log.attributes, 'heroku.process', proc);
  const dot = proc.indexOf('.');
  if (dot > 0 && /^\w+\.\d+$/.test(proc)) setAttr(log.attributes, 'heroku.dyno_type', proc.slice(0, dot));
  const text = msg.message;
  const fields = text.includes('=') ? parseLogfmt(text) : {};
  const derive = drain.config.derivedMetrics;

  if (source === 'heroku' && proc === 'router') {
    const code = Number(fields.status);
    const httpStatus = Number.isFinite(code) && fields.status ? code : null;
    status = fields.at === 'error' ? 'error' : httpStatus !== null && httpStatus >= 500 ? 'error' : httpStatus !== null && httpStatus >= 400 ? 'warn' : 'info';
    setAttr(log.attributes, 'http.method', fields.method);
    setAttr(log.attributes, 'http.url', fields.path);
    setAttr(log.attributes, 'http.host', fields.host);
    if (httpStatus !== null) log.attributes['http.status_code'] = httpStatus;
    setAttr(log.attributes, 'http.request_id', fields.request_id);
    setAttr(log.attributes, 'network.client.ip', fields.fwd?.split(',')[0]?.trim());
    setAttr(log.attributes, 'heroku.router.dyno', fields.dyno);
    setAttr(log.attributes, 'heroku.router.protocol', fields.protocol);
    const connect = durationMs(fields.connect);
    const serviceMs = durationMs(fields.service);
    if (connect !== null) log.attributes['heroku.router.connect_ms'] = connect;
    if (serviceMs !== null) log.attributes['heroku.router.service_ms'] = serviceMs;
    const bytes = Number(fields.bytes);
    if (fields.bytes && Number.isFinite(bytes)) log.attributes['http.response_bytes'] = bytes;
    setAttr(log.attributes, 'heroku.error.code', fields.code);
    setAttr(log.attributes, 'heroku.error.desc', fields.desc);
    setAttr(log.attributes, 'heroku.router.sock', fields.sock);
    if (derive && (fields.method || httpStatus !== null)) {
      const dyno = fields.dyno && fields.dyno !== 'none' ? fields.dyno : null;
      metrics.count('heroku.router.requests', ts, { status_class: statusClass(httpStatus), dyno, method: fields.method });
      if (serviceMs !== null) metrics.dist('heroku.router.service', ts, { dyno }, serviceMs, 'millisecond');
      if (connect !== null) metrics.dist('heroku.router.connect', ts, { dyno }, connect, 'millisecond');
      if (fields.code) metrics.count('heroku.router.errors', ts, { code: fields.code, dyno });
      if (fields.bytes && Number.isFinite(bytes)) metrics.count('heroku.router.bytes', ts, { dyno }, bytes, 'byte');
    }
  } else if (source === 'heroku' || proc === 'heroku-postgres' || proc === 'heroku-redis') {
    const err = HEROKU_ERROR_RE.exec(text);
    if (err) {
      status = 'error';
      setAttr(log.attributes, 'heroku.error.code', err[1]);
    }
    const exit = EXIT_RE.exec(text);
    if (exit && exit[1] !== '0' && status === 'info') status = 'warn';
    if (derive) herokuSamples(proc, source, fields, ts, metrics);
  } else if (source === 'app' && proc === 'api') {
    const rel = RELEASE_RE.exec(text);
    const act = rel ? null : ACTION_RE.exec(text);
    const scale = rel || act ? null : SCALE_RE.exec(text);
    if (rel) releases.push({ at: ts, version: rel[1]!, author: rel[2]!.trim() });
    else if (act) actions.push({ at: ts, verb: act[1]!, text: `${act[1]}${act[2]}`.trim(), author: act[3]! });
    else if (scale) {
      out.changes.push({
        timestamp: ts,
        kind: 'infrastructure',
        title: `Scaled ${service}: ${scale[1]}`,
        service,
        env,
        tags: { ...drain.config.tags },
        source: 'heroku',
        author: scale[2]!,
        alertType: 'info',
        dedupKey: `heroku:${drain.id}:scale:${ts}`,
      });
    }
  } else {
    if (!mergeJsonMessage(log, { hasTimestamp: msg.timestamp !== null })) {
      const lvl = fields.level ?? fields.lvl ?? fields.severity;
      const prefix = LEVEL_PREFIX_RE.exec(text);
      status = levelOf(lvl) ?? (prefix ? levelOf(prefix[1]) : null) ?? 'info';
      if (Object.keys(fields).length && derive) l2met(fields, ts, metrics);
    } else status = log.status;
    log.service = log.service || service;
  }
  log.status = status;
  out.logs.push(log);
}

/** log-runtime-metrics (dynos) and Heroku Postgres / Redis metrics lines. */
function herokuSamples(proc: string, source: string, fields: Record<string, string>, ts: number, metrics: DerivedMetrics): void {
  const keys = Object.keys(fields).filter((k) => L2MET_RE.test(k));
  if (!keys.length) return;
  let prefix: string;
  const tags: Record<string, string | null | undefined> = {};
  if (proc === 'heroku-postgres') {
    prefix = 'heroku.postgres';
    tags.addon = fields.addon;
    tags.database = fields.source;
  } else if (proc === 'heroku-redis') {
    prefix = 'heroku.redis';
    tags.addon = fields.addon;
    tags.database = fields.source;
  } else if (source === 'heroku') {
    prefix = 'heroku.dyno';
    const dyno = fields.source ?? proc;
    tags.dyno = dyno;
    const dot = dyno.indexOf('.');
    if (dot > 0) tags.dyno_type = dyno.slice(0, dot);
  } else return;
  for (const k of keys) {
    const m = L2MET_RE.exec(k)!;
    const v = herokuValue(fields[k]!);
    if (!v) continue;
    const name = `${prefix}.${metricKey(m[2]!)}`;
    if (m[1] === 'count') metrics.count(name, ts, tags, v.value, v.unit ?? undefined);
    else if (m[1] === 'measure') metrics.dist(name, ts, tags, v.value, v.unit ?? undefined);
    else metrics.gauge(name, ts, tags, v.value, v.unit ?? undefined);
  }
}

/** l2met conventions in app logs: count#, sample#, measure# (with an optional source=). */
function l2met(fields: Record<string, string>, ts: number, metrics: DerivedMetrics): void {
  for (const [k, raw] of Object.entries(fields)) {
    const m = L2MET_RE.exec(k);
    if (!m) continue;
    const v = herokuValue(raw);
    if (!v) continue;
    const tags = { source: fields.source };
    if (m[1] === 'count') metrics.count(m[2]!, ts, tags, v.value, v.unit ?? undefined);
    else if (m[1] === 'measure') metrics.dist(m[2]!, ts, tags, v.value, v.unit ?? undefined);
    else metrics.gauge(m[2]!, ts, tags, v.value, v.unit ?? undefined);
  }
}

const CONFIG_VERBS = new Set(['Set', 'Remove', 'Attach', 'Detach', 'Add', 'Update', 'Enable', 'Disable']);

/** Pairs release lines with the action that caused them; returns the update of the remembered action. */
function releaseEvents(input: DrainInput, out: DrainOutput, actions: PendingAction[], releases: Array<{ at: number; version: string; author: string }>): (() => void) | undefined {
  const { drain } = input;
  const service = drainService(drain);
  const env = drainEnv(drain);
  const remembered = pendingActions.get(drain.id);
  const pool = [...(remembered ? [remembered] : []), ...actions].sort((a, b) => a.at - b.at);
  let consumedRemembered = false;
  for (const rel of releases) {
    let idx = -1;
    let best = Infinity;
    pool.forEach((a, i) => {
      const d = Math.abs(a.at - rel.at);
      if (d <= RELEASE_PAIR_MS && d < best) {
        best = d;
        idx = i;
      }
    });
    const action = idx >= 0 ? pool.splice(idx, 1)[0]! : null;
    if (action && action === remembered) consumedRemembered = true;
    const kind: ChangeKind = action && CONFIG_VERBS.has(action.verb) ? 'config' : 'deployment';
    const tags: Record<string, string> = { ...drain.config.tags };
    const commit = action?.verb === 'Deploy' ? /^Deploy ([0-9a-f]{7,40})\b/.exec(action.text)?.[1] : undefined;
    if (commit) tags.commit = commit;
    const event: ChangeEventInput = {
      timestamp: rel.at,
      kind,
      title: action ? `${service} ${rel.version}: ${action.text}` : `${service} ${rel.version} released`,
      text: action ? `${action.text} by ${action.author}` : `Release ${rel.version} created by ${rel.author}`,
      service,
      env,
      version: rel.version,
      tags,
      source: 'heroku',
      author: rel.author,
      alertType: 'success',
      dedupKey: `heroku:${drain.id}:${rel.version}`,
    };
    out.changes.push(event);
  }
  const left = pool.filter((a) => a !== remembered);
  const next = left.length ? left[left.length - 1]! : consumedRemembered ? null : undefined;
  if (next === undefined) return undefined;
  return () => (next ? pendingActions.set(drain.id, next) : pendingActions.delete(drain.id));
}

export function handleHerokuLogs(input: DrainInput): DrainOutput {
  checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const metrics = new DerivedMetrics(metricTags(input.drain, drainService(input.drain), drainEnv(input.drain)));
  const actions: PendingAction[] = [];
  const releases: Array<{ at: number; version: string; author: string }> = [];
  const framer = new SyslogFramer(MAX_FRAME);
  const emit = (frame: Buffer) => {
    const text = frame.toString('utf8').replace(/\r?\n$/, '');
    if (text.trim()) handleFrame(input, text, out, metrics, actions, releases);
  };
  framer.push(input.body, emit);
  framer.end(emit);
  if (framer.stats.truncated) addError(out, `${framer.stats.truncated} frame(s) longer than ${MAX_FRAME} bytes were truncated`);
  const declared = Number(header(input.headers, 'logplex-msg-count'));
  if (Number.isFinite(declared) && declared > out.logs.length) {
    out.invalid += declared - out.logs.length;
    addError(out, `Logplex-Msg-Count was ${declared} but ${out.logs.length} message(s) could be read`);
  }
  out.commit = releaseEvents(input, out, actions, releases);
  out.metrics = metrics.samples();
  return out;
}

/** Heroku app webhooks (api:release, api:build): Heroku-Webhook-Hmac-SHA256 = base64 HMAC-SHA256 of the body. */
export function handleHerokuWebhook(input: DrainInput): DrainOutput {
  const { drain, raw } = input;
  const secret = drain.secrets.webhookSecret;
  if (secret) {
    const got = header(input.headers, 'heroku-webhook-hmac-sha256');
    const want = hmac('sha256', secret, raw).toString('base64');
    if (!got || !safeEqual(got, want)) throw new DrainError(403, 'Heroku-Webhook-Hmac-SHA256 does not match the webhook secret', 'invalid_signature');
  } else checkAuthorization(drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  if (parsed.error) throw new DrainError(400, `Invalid webhook payload: ${parsed.error}`, 'invalid_payload');
  for (const payload of parsed.records) {
    const ev = herokuWebhookEvent(input, payload);
    if (ev) out.changes.push(ev);
  }
  return out;
}

function herokuWebhookEvent(input: DrainInput, p: Record<string, unknown>): ChangeEventInput | null {
  const { drain, now } = input;
  const resource = str(p.resource);
  const data = isObject(p.data) ? p.data : null;
  if (!data || (resource !== 'release' && resource !== 'build')) return null;
  const status = str(data.status);
  if (status !== 'succeeded' && status !== 'failed') return null;
  const app = isObject(data.app) ? str(data.app.name) : null;
  const service = drainService(drain, app);
  const env = drainEnv(drain);
  const actor = isObject(p.actor) ? str(p.actor.email) : null;
  const user = isObject(data.user) ? str(data.user.email) : null;
  const at = Date.parse(String(data.updated_at ?? data.created_at ?? p.created_at ?? '')) || now;
  const tags: Record<string, string> = { ...drain.config.tags };
  const ok = status === 'succeeded';
  if (resource === 'release') {
    const version = typeof data.version === 'number' ? `v${data.version}` : str(data.version);
    const description = str(data.description, 500);
    const commit = description ? /^Deploy ([0-9a-f]{7,40})\b/.exec(description)?.[1] : undefined;
    if (commit) tags.commit = commit;
    const config = description ? /^(Set|Remove) .* config vars?/.test(description) : false;
    return {
      timestamp: at,
      kind: config ? 'config' : 'deployment',
      title: ok ? `${service} ${version ?? 'release'}${description ? `: ${description}` : ''}` : `${service} release ${version ?? ''} failed`.replace(/\s+/g, ' '),
      text: description ?? undefined,
      service,
      env,
      version,
      tags,
      source: 'heroku',
      author: user ?? actor,
      alertType: ok ? 'success' : 'error',
      dedupKey: version ? `heroku:${drain.id}:${version}` : str(data.id) ? `heroku:release:${str(data.id)}` : null,
    };
  }
  const blob = isObject(data.source_blob) ? data.source_blob : {};
  const commit = str(blob.version);
  if (commit) tags.commit = commit;
  return {
    timestamp: at,
    kind: 'deployment',
    title: `${service} build ${ok ? 'succeeded' : 'failed'}${commit ? ` (${commit.slice(0, 12)})` : ''}`,
    text: str(blob.version_description, 500) ?? undefined,
    service,
    env,
    version: commit,
    tags,
    source: 'heroku',
    author: user ?? actor,
    alertType: ok ? 'success' : 'error',
    dedupKey: str(data.id) ? `heroku:build:${str(data.id)}:${status}` : null,
  };
}
