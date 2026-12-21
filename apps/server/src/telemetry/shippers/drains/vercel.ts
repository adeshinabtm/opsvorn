// Vercel: log drains (JSON array or NDJSON, x-vercel-signature HMAC-SHA1), derived request
// metrics from the proxy fields, and deployment webhooks as change events.
import type { ChangeEventInput } from '../../intake/changes';
import { isObject, normalizeSpanId, normalizeTraceId } from '../../intake/common';
import type { LogStatus } from '../../types';
import { levelOf, LruMap, mergeJsonMessage, num, setAttr, statusClass, str } from '../common';
import { DerivedMetrics } from './derived';
import {
  addError,
  checkAuthorization,
  type DrainInput,
  DrainError,
  type DrainOutput,
  drainEnv,
  drainService,
  emptyOutput,
  header,
  hexSignatureMatches,
  hmac,
  metricTags,
  newLog,
  parseJsonRecords,
} from './common';

/** Request ids already counted, per drain (one request can produce several log lines). */
const seenRequests = new LruMap<string, true>(50_000);
const REPORT_RE = /^REPORT\b.*?(?<!Billed |Init )Duration: ([\d.]+) ms/;
const MAX_REQUEST_MS = 15 * 60_000;

/** Verifies x-vercel-signature (hex HMAC-SHA1 of the raw body) when a secret is set. */
export function verifyVercelSignature(input: DrainInput, secret: string | undefined): void {
  if (!secret) return;
  const got = header(input.headers, 'x-vercel-signature');
  const ok = hexSignatureMatches(hmac('sha1', secret, input.raw), got) || (input.body !== input.raw && hexSignatureMatches(hmac('sha1', secret, input.body), got));
  if (!ok) throw new DrainError(403, got ? 'x-vercel-signature does not match the signing secret' : 'Missing x-vercel-signature header', 'invalid_signature');
}

function levelStatus(level: string | null): LogStatus | null {
  if (!level) return null;
  if (level === 'fatal') return 'critical';
  if (level === 'warning') return 'warn';
  return levelOf(level);
}

function vercelRecord(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, metrics: DerivedMetrics | null, counted: Set<string>): void {
  const { drain, now } = input;
  const proxy = isObject(r.proxy) ? r.proxy : null;
  const ts = num(r.timestamp) ?? now;
  const project = str(r.projectName) ?? str(r.projectId);
  const service = drainService(drain, project);
  const env = drainEnv(drain, str(r.customEnvironment) ?? str(r.environment));
  const source = str(r.source);
  const level = str(r.level)?.toLowerCase() ?? null;
  // statusCode -1 means the function crashed; proxy.statusCode -1 marks a background revalidation.
  const topCode = num(r.statusCode);
  const proxyCode = num(proxy?.statusCode);
  const statusCode = proxyCode !== null && proxyCode >= 0 ? proxyCode : topCode !== null && topCode >= 0 ? topCode : null;
  const method = str(proxy?.method);
  const path = str(proxy?.path, 2048) ?? str(r.path, 2048);
  const rawMessage = typeof r.message === 'string' ? r.message : null;
  const message = rawMessage ?? (proxy ? `${method ?? ''} ${path ?? ''} ${statusCode ?? ''}`.replace(/\s+/g, ' ').trim() : '');
  let status: LogStatus = levelStatus(level) ?? 'info';
  if (topCode === -1) status = 'error';
  else if (statusCode !== null && statusCode >= 500 && status === 'info' && source !== 'build') status = 'error';
  else if (!rawMessage && statusCode !== null && statusCode >= 400 && status === 'info') status = 'warn';
  const log = newLog(drain, 'vercel', { timestamp: ts, message, status, service, env });
  const deploymentId = str(r.deploymentId);
  if (deploymentId) log.tags.version ??= deploymentId;
  log.traceId = normalizeTraceId(r.traceId);
  log.spanId = normalizeSpanId(r.spanId);
  const a = log.attributes;
  setAttr(a, 'vercel.id', str(r.id));
  setAttr(a, 'vercel.source', source);
  setAttr(a, 'vercel.type', str(r.type));
  setAttr(a, 'vercel.project_id', str(r.projectId));
  setAttr(a, 'vercel.deployment_id', deploymentId);
  setAttr(a, 'vercel.build_id', str(r.buildId));
  setAttr(a, 'vercel.entrypoint', str(r.entrypoint, 1024));
  setAttr(a, 'vercel.branch', str(r.branch));
  setAttr(a, 'vercel.edge_type', str(r.edgeType));
  setAttr(a, 'vercel.invocation_id', str(r.invocationId));
  setAttr(a, 'vercel.region', str(r.executionRegion));
  setAttr(a, 'vercel.destination', str(r.destination, 2048));
  setAttr(a, 'vercel.level', level);
  setAttr(a, 'http.host', str(proxy?.host) ?? str(r.host));
  setAttr(a, 'http.url', path);
  setAttr(a, 'http.method', method);
  if (statusCode !== null) a['http.status_code'] = statusCode;
  setAttr(a, 'http.request_id', str(r.requestId));
  if (topCode === -1) a['vercel.function.crashed'] = true;
  if (proxyCode === -1) a['vercel.proxy.background_revalidation'] = true;
  if (proxy) {
    const ua = Array.isArray(proxy.userAgent) ? proxy.userAgent.filter((v) => typeof v === 'string').join(' ') : str(proxy.userAgent, 1024);
    setAttr(a, 'http.useragent', ua);
    setAttr(a, 'http.referer', str(proxy.referer, 2048));
    setAttr(a, 'network.client.ip', str(proxy.clientIp));
    setAttr(a, 'vercel.proxy.region', str(proxy.region));
    setAttr(a, 'vercel.proxy.scheme', str(proxy.scheme));
    setAttr(a, 'vercel.proxy.cache', str(proxy.vercelCache));
    setAttr(a, 'vercel.proxy.cache_id', str(proxy.cacheId));
    setAttr(a, 'vercel.proxy.path_type', str(proxy.pathType));
    setAttr(a, 'vercel.proxy.lambda_region', str(proxy.lambdaRegion));
    setAttr(a, 'vercel.proxy.waf_action', str(proxy.wafAction));
    setAttr(a, 'vercel.proxy.waf_rule_id', str(proxy.wafRuleId));
    setAttr(a, 'vercel.proxy.id', str(proxy.vercelId));
    const bytes = num(proxy.responseByteSize);
    if (bytes !== null) a['http.response_bytes'] = bytes;
  }
  if (rawMessage) mergeJsonMessage(log, { hasTimestamp: true });
  out.logs.push(log);

  if (!metrics) return;
  if (status === 'error' || status === 'critical') metrics.count('vercel.errors', ts, { source });
  const report = rawMessage ? REPORT_RE.exec(rawMessage) : null;
  if (report) metrics.dist('vercel.function.duration', ts, { entrypoint: str(r.entrypoint) }, Number(report[1]), 'millisecond');
  if (!proxy || proxyCode === -1) return;
  const requestId = str(r.requestId) ?? str(proxy.vercelId);
  if (requestId) {
    const key = `${drain.id}:${requestId}`;
    if (counted.has(key) || seenRequests.has(key)) return;
    counted.add(key);
  }
  const reqTs = num(proxy.timestamp) ?? ts;
  metrics.count('vercel.requests', reqTs, { status_class: statusClass(statusCode), method, cache: str(proxy.vercelCache), source });
  const duration = ts - reqTs;
  if (num(proxy.timestamp) !== null && duration >= 0 && duration <= MAX_REQUEST_MS) metrics.dist('vercel.request.duration', reqTs, { source }, duration, 'millisecond');
  const bytes = num(proxy.responseByteSize);
  if (bytes !== null && bytes >= 0) metrics.count('vercel.response.bytes', reqTs, { source }, bytes, 'byte');
}

export function handleVercelLogs(input: DrainInput): DrainOutput {
  verifyVercelSignature(input, input.drain.secrets.signingSecret);
  checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  out.invalid += parsed.invalid;
  if (parsed.error) addError(out, parsed.error);
  const first = parsed.records[0];
  const metrics = input.drain.config.derivedMetrics
    ? new DerivedMetrics(metricTags(input.drain, drainService(input.drain, first ? (str(first.projectName) ?? str(first.projectId)) : null), drainEnv(input.drain, first ? (str(first.customEnvironment) ?? str(first.environment)) : null)))
    : null;
  const counted = new Set<string>();
  for (const r of parsed.records) vercelRecord(input, r, out, metrics, counted);
  if (metrics) out.metrics = metrics.samples();
  if (counted.size) {
    out.commit = () => {
      for (const key of counted) seenRequests.set(key, true);
    };
  }
  return out;
}

const DEPLOYMENT_TYPES: Record<string, { verb: string; alert: ChangeEventInput['alertType'] }> = {
  'deployment.created': { verb: 'started', alert: 'info' },
  'deployment.succeeded': { verb: 'succeeded', alert: 'success' },
  'deployment.ready': { verb: 'is ready', alert: 'success' },
  'deployment.promoted': { verb: 'promoted', alert: 'success' },
  'deployment.error': { verb: 'failed', alert: 'error' },
  'deployment.canceled': { verb: 'canceled', alert: 'warning' },
};

/** Commit details from deployment meta (githubCommitSha, gitlabCommitRef, bitbucketRepo…). */
function commitMeta(meta: Record<string, unknown>): { sha: string | null; message: string | null; author: string | null; ref: string | null; repo: string | null } {
  const pick = (suffix: string) => {
    for (const [k, v] of Object.entries(meta)) if (k.endsWith(suffix) && typeof v === 'string' && v) return v;
    return null;
  };
  const org = pick('CommitOrg') ?? pick('Org');
  const repo = pick('CommitRepo') ?? pick('Repo');
  return {
    sha: pick('CommitSha'),
    message: pick('CommitMessage'),
    author: pick('CommitAuthorName') ?? pick('CommitAuthorLogin'),
    ref: pick('CommitRef'),
    repo: repo && org && !repo.includes('/') ? `${org}/${repo}` : repo,
  };
}

export function vercelDeploymentEvent(input: DrainInput, body: Record<string, unknown>): ChangeEventInput | null {
  const { drain, now } = input;
  const type = str(body.type);
  const spec = type ? DEPLOYMENT_TYPES[type] : undefined;
  const payload = isObject(body.payload) ? body.payload : null;
  if (!spec || !payload) return null;
  const deployment = isObject(payload.deployment) ? payload.deployment : {};
  const meta = isObject(deployment.meta) ? deployment.meta : {};
  const links = isObject(payload.links) ? payload.links : {};
  const name = str(deployment.name) ?? str(payload.name);
  const service = drainService(drain, name);
  const target = str(payload.target);
  const env = drainEnv(drain, target ?? (type === 'deployment.promoted' ? 'production' : 'preview'));
  const id = str(deployment.id);
  const commit = commitMeta(meta);
  const tags: Record<string, string> = { ...drain.config.tags };
  if (commit.sha) tags.commit = commit.sha;
  if (commit.ref) tags.branch = commit.ref;
  if (commit.repo) tags.repo = commit.repo;
  const url = str(links.deployment, 2048) ?? (str(deployment.url) ? `https://${str(deployment.url)}` : null);
  const lines: string[] = [];
  if (commit.message) lines.push(commit.message.split('\n')[0]!);
  if (commit.sha) lines.push(`Commit \`${commit.sha.slice(0, 12)}\`${commit.ref ? ` on \`${commit.ref}\`` : ''}${commit.repo ? ` (${commit.repo})` : ''}`);
  if (str(deployment.url)) lines.push(`https://${str(deployment.url)}`);
  return {
    timestamp: num(body.createdAt) ?? now,
    kind: 'deployment',
    title: `${type === 'deployment.promoted' ? 'Promotion' : 'Deployment'} of ${service}${env ? ` (${env})` : ''} ${spec.verb}`,
    text: lines.join('\n\n') || undefined,
    service,
    env,
    version: id,
    tags,
    source: 'vercel',
    url,
    author: commit.author,
    alertType: spec.alert,
    dedupKey: id ? `vercel:${id}:${type}` : str(body.id) ? `vercel:event:${str(body.id)}` : null,
  };
}

export function handleVercelWebhook(input: DrainInput): DrainOutput {
  const secret = input.drain.secrets.webhookSecret ?? input.drain.secrets.signingSecret;
  verifyVercelSignature(input, secret);
  if (!secret) checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  if (parsed.error || !parsed.records.length) throw new DrainError(400, `Invalid webhook payload${parsed.error ? `: ${parsed.error}` : ''}`, 'invalid_payload');
  for (const body of parsed.records) {
    const ev = vercelDeploymentEvent(input, body);
    if (ev) out.changes.push(ev);
  }
  return out;
}
