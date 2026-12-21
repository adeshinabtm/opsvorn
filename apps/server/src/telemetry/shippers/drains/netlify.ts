// Netlify: log drains to a general HTTP endpoint (JSON or NDJSON: traffic, functions, edge
// functions, server, deploy and WAF logs) and deploy notifications (X-Webhook-Signature JWS).
import crypto from 'node:crypto';
import type { ChangeEventInput } from '../../intake/changes';
import { isObject } from '../../intake/common';
import type { LogStatus } from '../../types';
import { httpLogStatus, levelOf, mergeJsonMessage, num, setAttr, statusClass, str } from '../common';
import { DerivedMetrics } from './derived';
import {
  addError,
  anyTime,
  checkAuthorization,
  type DrainInput,
  DrainError,
  type DrainOutput,
  drainEnv,
  drainService,
  emptyOutput,
  header,
  metricTags,
  newLog,
  parseJsonRecords,
  safeEqual,
} from './common';

const REPORT_RE = /(?<!Billed |Init )Duration: ([\d.]+) ms/;

function urlPath(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname;
  } catch {
    return url.split('?')[0] ?? url;
  }
}

function levelStatus(level: string | null): LogStatus | null {
  if (!level || level.toUpperCase() === 'REPORT') return null;
  return levelOf(level);
}

function netlifyRecord(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, metrics: DerivedMetrics | null): void {
  const { drain, now } = input;
  const ts = anyTime(r.timestamp) ?? now;
  const service = drainService(drain);
  const env = drainEnv(drain);
  const logType = str(r.log_type) ?? (isObject(r.action) && isObject(r.request) ? 'waf' : null);
  const level = str(r.level);
  const a: Record<string, unknown> = {};
  let message = '';
  let status: LogStatus = levelStatus(level) ?? 'info';
  setAttr(a, 'netlify.log_type', logType);
  setAttr(a, 'netlify.site_id', str(r.site_id));
  setAttr(a, 'netlify.account_id', str(r.account_id));
  setAttr(a, 'netlify.deploy_id', str(r.deploy_id));
  setAttr(a, 'netlify.branch', str(r.branch));
  setAttr(a, 'http.request_id', str(r.request_id));
  setAttr(a, 'netlify.level', level);

  if (logType === 'traffic') {
    const code = num(r.status_code);
    const url = str(r.url, 4096);
    const method = str(r.method);
    status = httpLogStatus(code);
    message = `${method ?? ''} ${url ?? ''} ${code ?? ''}`.replace(/\s+/g, ' ').trim();
    setAttr(a, 'http.method', method);
    setAttr(a, 'http.url', url);
    if (code !== null) a['http.status_code'] = code;
    setAttr(a, 'http.referer', str(r.referrer, 2048));
    setAttr(a, 'http.useragent', str(r.user_agent, 1024));
    setAttr(a, 'network.client.ip', str(r.client_ip));
    setAttr(a, 'network.client.geoip.country.iso_code', str(r.country));
    setAttr(a, 'http.content_type', str(r.content_type));
    const duration = num(r.duration);
    if (duration !== null) a.duration_ms = duration;
    const reqSize = num(r.request_size);
    const resSize = num(r.response_size);
    if (reqSize !== null) a['http.request_bytes'] = reqSize;
    if (resSize !== null) a['http.response_bytes'] = resSize;
    const rule = str(r.firewall_rule);
    if (rule && rule !== '-') a['netlify.firewall_rule'] = rule;
    setAttr(a, 'netlify.block_reason', str(r.block_reason));
    if (isObject(r.rate_limit)) setAttr(a, 'netlify.rate_limit.rule_id', str(r.rate_limit.rule_id));
    if (isObject(r.waf)) {
      setAttr(a, 'netlify.waf.outcome', str(r.waf.outcome));
      setAttr(a, 'netlify.waf.rule_id', str(r.waf.rule_id));
      setAttr(a, 'netlify.waf.policy_id', str(r.waf.policy_id));
    }
    if (metrics) {
      metrics.count('netlify.requests', ts, { status_class: statusClass(code), method });
      if (duration !== null) metrics.dist('netlify.request.duration', ts, {}, duration, 'millisecond');
      if (resSize !== null && resSize >= 0) metrics.count('netlify.response.bytes', ts, {}, resSize, 'byte');
      if (code !== null && code >= 500) metrics.count('netlify.errors', ts, { log_type: 'traffic' });
    }
  } else if (logType === 'functions') {
    const edge = str(r.function_type) === 'edge';
    message = typeof r.message === 'string' ? r.message : typeof r.content === 'string' ? r.content : '';
    const code = num(r.status_code);
    setAttr(a, 'netlify.function.name', str(r.function_name));
    setAttr(a, 'netlify.function.type', str(r.function_type));
    setAttr(a, 'http.method', str(r.method));
    setAttr(a, 'http.url', str(r.path, 2048) ?? str(r.request_path, 2048));
    if (code !== null) a['http.status_code'] = code;
    const duration = num(r.duration);
    if (duration !== null) a.duration_ms = duration;
    if (!levelStatus(level) && code !== null && code >= 500) status = 'error';
    if (metrics) {
      const report = level?.toUpperCase() === 'REPORT' ? REPORT_RE.exec(message) : null;
      const ms = report ? Number(report[1]) : level?.toUpperCase() === 'REPORT' ? duration : null;
      if (ms !== null && !edge) metrics.dist('netlify.function.duration', ts, { function: str(r.function_name) }, ms, 'millisecond');
      if (status === 'error' || status === 'critical') metrics.count('netlify.errors', ts, { log_type: edge ? 'edge_functions' : 'functions', function: str(r.function_name) });
    }
  } else if (logType === 'deploys') {
    message = typeof r.message === 'string' ? r.message : '';
    setAttr(a, 'netlify.deploy_section', str(r.deploy_section));
  } else if (logType === 'waf') {
    const action = isObject(r.action) ? r.action : {};
    const req = isObject(r.request) ? r.request : {};
    const res = isObject(r.response) ? r.response : {};
    const actionType = str(action.type);
    const code = num(res.status);
    message = `WAF ${actionType ?? 'evaluated'} ${str(req.method) ?? ''} ${str(req.url, 4096) ?? ''}`.replace(/\s+/g, ' ').trim();
    status = actionType === 'BLOCK' ? 'warn' : 'info';
    setAttr(a, 'netlify.waf.action', actionType);
    setAttr(a, 'netlify.waf.policy_id', str(r.policy_id));
    setAttr(a, 'http.request_id', str(req.id));
    setAttr(a, 'http.method', str(req.method));
    setAttr(a, 'http.url', str(req.url, 4096));
    setAttr(a, 'network.client.ip', str(req.client_ip) ?? str(req.connection_ip));
    if (code !== null) a['http.status_code'] = code;
    if (Array.isArray(r.rule_sets)) a['netlify.waf.rule_sets'] = r.rule_sets.slice(0, 10);
    if (metrics) metrics.count('netlify.waf.requests', ts, { action: actionType });
  } else {
    message = typeof r.message === 'string' ? r.message : typeof r.content === 'string' ? r.content : JSON.stringify(r).slice(0, 4096);
    setAttr(a, 'netlify.instance_id', str(r.instance_id));
    if (logType !== 'server') {
      for (const [k, v] of Object.entries(r)) if (!(k in a) && k !== 'message' && k !== 'timestamp' && k !== 'content') setAttr(a, `netlify.${k}`, typeof v === 'object' ? v : str(v, 1024));
    }
  }
  const log = newLog(drain, 'netlify', { timestamp: ts, message, status, service, env });
  Object.assign(log.attributes, a);
  const deployId = str(r.deploy_id);
  if (deployId) log.tags.version ??= deployId;
  if (logType === 'functions' || logType === 'server' || logType === 'deploys') mergeJsonMessage(log, { hasTimestamp: true });
  out.logs.push(log);
}

export function handleNetlifyLogs(input: DrainInput): DrainOutput {
  checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  out.invalid += parsed.invalid;
  if (parsed.error) addError(out, parsed.error);
  const metrics = input.drain.config.derivedMetrics ? new DerivedMetrics(metricTags(input.drain, drainService(input.drain), drainEnv(input.drain))) : null;
  for (const r of parsed.records) netlifyRecord(input, r, out, metrics);
  if (metrics) out.metrics = metrics.samples();
  return out;
}

const b64url = (s: string) => Buffer.from(s, 'base64url');

/** Verifies an HS256 JWS from Netlify: signature, iss "netlify" and the body's SHA-256 claim. */
export function verifyNetlifyJws(token: string | null, secret: string, raw: Buffer, now = Date.now()): string | null {
  if (!token) return 'Missing X-Webhook-Signature header';
  const parts = token.split('.');
  if (parts.length !== 3) return 'X-Webhook-Signature is not a JWS';
  let head: unknown;
  let claims: unknown;
  try {
    head = JSON.parse(b64url(parts[0]!).toString('utf8'));
    claims = JSON.parse(b64url(parts[1]!).toString('utf8'));
  } catch {
    return 'X-Webhook-Signature is not a JWS';
  }
  if (!isObject(head) || head.alg !== 'HS256') return 'X-Webhook-Signature must be signed with HS256';
  const want = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const got = b64url(parts[2]!);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 'X-Webhook-Signature does not match the JWS secret';
  if (!isObject(claims) || claims.iss !== 'netlify') return 'X-Webhook-Signature was not issued by Netlify';
  if (typeof claims.exp === 'number' && claims.exp * 1000 < now - 5 * 60_000) return 'X-Webhook-Signature has expired';
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  if (typeof claims.sha256 !== 'string' || !safeEqual(claims.sha256.toLowerCase(), sha)) return 'The body does not match the sha256 claim of X-Webhook-Signature';
  return null;
}

const DEPLOY_STATES: Record<string, { verb: string; alert: ChangeEventInput['alertType'] } | undefined> = {
  ready: { verb: 'succeeded', alert: 'success' },
  error: { verb: 'failed', alert: 'error' },
  building: { verb: 'started', alert: 'info' },
  enqueued: { verb: 'queued', alert: 'info' },
  new: { verb: 'created', alert: 'info' },
  processing: { verb: 'processing', alert: 'info' },
  uploaded: { verb: 'uploaded', alert: 'info' },
  rejected: { verb: 'rejected', alert: 'warning' },
};

export function netlifyDeployEvent(input: DrainInput, d: Record<string, unknown>): ChangeEventInput | null {
  const { drain, now } = input;
  const id = str(d.id);
  const state = str(d.state);
  const spec = state ? DEPLOY_STATES[state] : undefined;
  if (!id || !spec) return null;
  const name = str(d.name);
  const service = drainService(drain, name);
  const context = str(d.context);
  const env = drainEnv(drain, context ? (context === 'production' ? 'production' : 'preview') : null);
  const tags: Record<string, string> = { ...drain.config.tags };
  const commit = str(d.commit_ref);
  const branch = str(d.branch);
  if (commit) tags.commit = commit;
  if (branch) tags.branch = branch;
  if (context) tags.context = context;
  const lines: string[] = [];
  if (str(d.title, 500)) lines.push(str(d.title, 500)!);
  if (commit) lines.push(`Commit \`${commit.slice(0, 12)}\`${branch ? ` on \`${branch}\`` : ''}`);
  if (state === 'error' && str(d.error_message, 1000)) lines.push(`Error: ${str(d.error_message, 1000)}`);
  const at = state === 'ready' ? (anyTime(d.published_at) ?? anyTime(d.updated_at)) : anyTime(d.updated_at) ?? anyTime(d.created_at);
  return {
    timestamp: at ?? now,
    kind: 'deployment',
    title: `Deploy of ${service}${context ? ` (${context})` : ''} ${spec.verb}`,
    text: lines.join('\n\n') || undefined,
    service,
    env,
    version: id,
    tags,
    source: 'netlify',
    url: str(d.admin_url, 2048) ? `${str(d.admin_url, 2048)}/deploys/${id}` : (str(d.deploy_ssl_url, 2048) ?? str(d.commit_url, 2048)),
    author: str(d.committer),
    alertType: spec.alert,
    dedupKey: `netlify:${id}:${state}`,
  };
}

export function handleNetlifyWebhook(input: DrainInput): DrainOutput {
  const secret = input.drain.secrets.jwsSecret;
  if (secret) {
    const problem = verifyNetlifyJws(header(input.headers, 'x-webhook-signature'), secret, input.raw, input.now);
    if (problem) throw new DrainError(403, problem, 'invalid_signature');
  } else checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  if (parsed.error || !parsed.records.length) throw new DrainError(400, `Invalid deploy notification${parsed.error ? `: ${parsed.error}` : ''}`, 'invalid_payload');
  for (const d of parsed.records) {
    const ev = netlifyDeployEvent(input, d);
    if (ev) out.changes.push(ev);
  }
  return out;
}
