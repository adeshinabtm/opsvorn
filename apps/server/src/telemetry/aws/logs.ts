// CloudWatch Logs subscription payloads (delivered gzipped by Data Firehose) → logs. The log
// group decides the service and source (/aws/lambda/<function> → lambda, /ecs/<family> → ecs…);
// Lambda groups also yield enhanced metrics, trails yield change events and VPC flow logs are
// parsed into network attributes.
import { isObject, normalizeSpanId, normalizeTraceId, decimalIdToHex } from '../intake/common';
import type { LogInput, LogStatus } from '../types';
import { normalizeLogStatus } from '../types';
import { type AwsBatch, batchError, batchSeen } from './batch';
import { type AwsEventDefaults, cloudTrailRecord, isCloudTrailRecord } from './cloudtrail';
import { flowLogRecord, looksLikeFlowLog, parseFlowLogFormat } from './flowlogs';
import { lambdaLog, type LambdaTrackers, xrayToTraceId } from './lambda';

export interface AwsLogDefaults extends AwsEventDefaults {
  source?: string | null;
  /** LogFormat of the VPC flow logs sent through this delivery stream. */
  flowlogFormat?: string | null;
}

export interface LogGroupInfo {
  service: string | null;
  source: string;
  /** Function name of a /aws/lambda/ group. */
  lambda?: string;
  flowlogs?: boolean;
  cloudtrail?: boolean;
  tags: Record<string, string>;
}

type Rule = [RegExp, (m: RegExpExecArray) => Omit<LogGroupInfo, 'tags'> & { tags?: Record<string, string> }];

const GROUP_RULES: Rule[] = [
  // Lambda@Edge replicas log to /aws/lambda/us-east-1.<function> in each edge region.
  [/^\/aws\/lambda\/(?:[a-z]{2}(?:-gov)?-[a-z]+-\d+\.)?([^/]+)$/, (m) => ({ source: 'lambda', service: m[1]!, lambda: m[1]! })],
  [/^\/aws\/ecs\/containerinsights\/([^/]+)\//, (m) => ({ source: 'ecs', service: m[1]! })],
  [/^\/(?:aws\/)?ecs\/([^/]+)/, (m) => ({ source: 'ecs', service: m[1]! })],
  [/^\/aws\/rds\/(?:instance|cluster|proxy)\/([^/]+)(?:\/([^/]+))?/, (m) => ({ source: 'rds', service: m[1]!, tags: m[2] ? { log_type: m[2] } : {} })],
  [/^\/aws\/eks\/([^/]+)\/cluster/, (m) => ({ source: 'eks', service: m[1]! })],
  [/^\/aws\/containerinsights\/([^/]+)\/(application|dataplane|host|performance)/, (m) => ({ source: 'kubernetes', service: m[1]!, tags: { log_type: m[2]! } })],
  [/^API-Gateway-Execution-Logs_([^/]+)\/(.+)$/, (m) => ({ source: 'apigateway', service: m[1]!, tags: { stage: m[2]! } })],
  [/^\/aws\/api-?gateway\/(.+)$/i, (m) => ({ source: 'apigateway', service: m[1]!.split('/').pop()! })],
  [/^\/aws\/codebuild\/([^/]+)/, (m) => ({ source: 'codebuild', service: m[1]! })],
  [/^\/aws\/(?:vendedlogs\/)?states\/([^/]+)/, (m) => ({ source: 'stepfunctions', service: m[1]! })],
  [/^\/aws\/elasticbeanstalk\/([^/]+)/, (m) => ({ source: 'elasticbeanstalk', service: m[1]! })],
  [/^\/aws\/kinesisfirehose\/([^/]+)/, (m) => ({ source: 'firehose', service: m[1]! })],
  [/^\/aws\/appsync\/apis\/([^/]+)/, (m) => ({ source: 'appsync', service: m[1]! })],
  [/^\/aws\/msk\//, () => ({ source: 'kafka', service: null })],
  [/^\/aws\/batch\//, () => ({ source: 'batch', service: null })],
  [/^\/aws\/sagemaker\//, () => ({ source: 'sagemaker', service: null })],
  [/^\/aws\/route53/, () => ({ source: 'route53', service: null })],
  [/^\/aws\/(?:OpenSearchService|aes)\//, () => ({ source: 'opensearch', service: null })],
  [/^aws-waf-logs-(.+)$/, (m) => ({ source: 'waf', service: m[1]! })],
  [/flow-?logs?/i, () => ({ source: 'vpc', service: 'vpc', flowlogs: true })],
  [/cloudtrail/i, () => ({ source: 'cloudtrail', service: 'cloudtrail', cloudtrail: true })],
];

/** Service, source and tags of a log group. */
export function logGroupInfo(group: string): LogGroupInfo {
  for (const [re, fn] of GROUP_RULES) {
    const m = re.exec(group);
    if (m) {
      const r = fn(m);
      return { ...r, tags: r.tags ?? {} };
    }
  }
  const last = group.split('/').filter(Boolean).pop() ?? null;
  return { service: last, source: 'cloudwatch', tags: {} };
}

const LEVEL_WORDS: Record<string, LogStatus> = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  NOTICE: 'info',
  WARN: 'warn',
  WARNING: 'warn',
  ERROR: 'error',
  ERR: 'error',
  SEVERE: 'error',
  FATAL: 'critical',
  CRITICAL: 'critical',
  CRIT: 'critical',
  PANIC: 'critical',
  EMERGENCY: 'critical',
  ALERT: 'critical',
};
const LEVEL_RE = /(?:^|[\s[(|:])(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|SEVERE|FATAL|CRITICAL|CRIT|PANIC|EMERGENCY|ALERT)(?=$|[\s\]):|,-])/;

/** The level written near the start of a plain-text line ("2024-… ERROR …", "[WARN] …"). */
export function textLevel(message: string): LogStatus | null {
  const m = LEVEL_RE.exec(message.slice(0, 80));
  return m ? (LEVEL_WORDS[m[1]!] ?? null) : null;
}

const STATUS_KEYS = ['level', 'severity', 'log_level', 'loglevel', 'levelname', 'status', 'severity_text'];
const MESSAGE_KEYS = ['message', 'msg', 'log'];

function jsonStatus(v: unknown): LogStatus | null {
  // pino: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal. Other numbers (an HTTP
  // "status": 200…) are not levels.
  if (typeof v === 'number') return Number.isInteger(v) && v >= 10 && v <= 60 && v % 10 === 0 ? (['trace', 'debug', 'info', 'warn', 'error', 'critical'] as const)[v / 10 - 1]! : null;
  if (typeof v !== 'string' || !v.trim() || /^\d+$/.test(v.trim())) return null;
  const s = normalizeLogStatus(v, 'trace');
  return s === normalizeLogStatus(v, 'critical') ? s : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (t.length < 2 || t[0] !== '{' || t[t.length - 1] !== '}') return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

export interface MessageLogBase {
  service: string | null;
  source: string | null;
  env: string | null;
  tags: Record<string, string>;
  attributes: Record<string, unknown>;
  /** Fields set explicitly by the delivery (they win over the message's own). */
  fixed?: { service?: boolean; env?: boolean };
}

/**
 * A log line → LogInput. JSON objects become attributes; their message, level, service, env,
 * host and trace ids fill the reserved fields. Returns the parsed JSON (null for text).
 */
export function messageLog(message: string, timestamp: number, base: MessageLogBase): { log: LogInput; json: Record<string, unknown> | null } {
  const json = parseJsonObject(message);
  const log: LogInput = {
    timestamp,
    status: 'info',
    message: message.replace(/\r?\n$/, ''),
    service: base.service,
    source: base.source,
    env: base.env,
    attributes: { ...base.attributes },
    tags: { ...base.tags },
  };
  if (!json) {
    log.status = textLevel(message) ?? 'info';
    return { log, json: null };
  }
  const attrs: Record<string, unknown> = { ...json };
  for (const k of MESSAGE_KEYS) {
    const v = attrs[k];
    if (typeof v === 'string') {
      log.message = v;
      delete attrs[k];
      break;
    }
  }
  for (const k of STATUS_KEYS) {
    const s = attrs[k] !== undefined ? jsonStatus(attrs[k]) : null;
    if (s) {
      log.status = s;
      break;
    }
  }
  const service = str(attrs.service) ?? (isObject(attrs.service) ? str(attrs.service.name) : null);
  if (service && !base.fixed?.service) log.service = service;
  const env = str(attrs.env) ?? str(attrs.environment);
  if (env && !base.fixed?.env) log.env = env;
  log.host = str(attrs.host) ?? str(attrs.hostname);
  const dd = isObject(attrs.dd) ? attrs.dd : {};
  log.traceId =
    decimalIdToHex(attrs['dd.trace_id'] ?? dd.trace_id, 32) ??
    normalizeTraceId(attrs.trace_id ?? attrs.traceId ?? attrs.traceid) ??
    xrayToTraceId(attrs.xray_trace_id ?? attrs.traceid) ??
    null;
  log.spanId = decimalIdToHex(attrs['dd.span_id'] ?? dd.span_id, 16) ?? normalizeSpanId(attrs.span_id ?? attrs.spanId) ?? null;
  // Keep the delivery's attributes (aws.awslogs…) next to the message's own aws object, if any.
  const baseAws = isObject(base.attributes.aws) ? base.attributes.aws : null;
  Object.assign(log.attributes, attrs);
  if (baseAws) log.attributes.aws = { ...(isObject(attrs.aws) ? attrs.aws : {}), ...baseAws };
  return { log, json };
}

/** Tags of the AWS resource identified by CloudWatch dimensions (null when unknown). */
export type ResourceTagLookup = (account: string | null, region: string | null, dimensions: Record<string, string>) => Record<string, string> | null;

/** At most this many resource tags are added to each log (metrics keep the same number). */
const MAX_RESOURCE_TAGS = 20;

/** Resource tags of a log group, merged with those of its Lambda function; service and env split out. */
function groupResourceTags(
  lookup: ResourceTagLookup,
  account: string | null,
  region: string | null,
  group: string,
  info: LogGroupInfo,
): { tags: Record<string, string>; service: string | null; env: string | null } | null {
  if (!account || !region || !group) return null;
  const groupTags = lookup(account, region, { LogGroupName: group });
  const fnTags = info.lambda ? lookup(account, region, { FunctionName: info.lambda }) : null;
  if (!groupTags && !fnTags) return null;
  const merged = { ...(groupTags ?? {}), ...(fnTags ?? {}) };
  const tags = Object.fromEntries(Object.entries(merged).slice(0, MAX_RESOURCE_TAGS));
  return { tags, service: str(merged.service), env: str(merged.env) ?? str(merged.environment) };
}

/**
 * Decodes one CloudWatch Logs subscription payload into the batch. `resourceTags` finds the tags
 * of the log group (and of a Lambda group's function): their service and env tags name the logs
 * unless the delivery sets them, and the other tags are added to every log.
 */
export function decodeCwlPayload(p: Record<string, unknown>, d: AwsLogDefaults, b: AwsBatch, trackers: LambdaTrackers, resourceTags?: ResourceTagLookup): void {
  if (p.messageType === 'CONTROL_MESSAGE') return;
  if (p.messageType !== 'DATA_MESSAGE' || !Array.isArray(p.logEvents)) {
    batchError(b, 'not a CloudWatch Logs subscription payload (messageType DATA_MESSAGE with logEvents)');
    return;
  }
  const group = str(p.logGroup) ?? '';
  const stream = str(p.logStream) ?? '';
  const owner = str(p.owner) ?? d.account ?? null;
  const account = owner && /^\d{12}$/.test(owner) ? owner : (d.account ?? null);
  const info = logGroupInfo(group);
  const flowFields = parseFlowLogFormat(d.flowlogFormat) ?? undefined;
  const rt = resourceTags ? groupResourceTags(resourceTags, account, d.region ?? null, group, info) : null;
  const tags: Record<string, string> = { ...info.tags, ...(rt?.tags ?? {}), ...(d.tags ?? {}) };
  if (account) tags.aws_account = account;
  if (d.region) tags.region = d.region;
  const service = d.service ?? rt?.service ?? null;
  const env = d.env ?? rt?.env ?? null;
  const awslogs = { logGroup: group, logStream: stream, owner: owner ?? undefined };
  const base: MessageLogBase = {
    service: service ?? info.service,
    source: d.source ?? info.source,
    env,
    tags,
    attributes: { aws: { awslogs } },
    fixed: { service: !!d.service, env: !!d.env },
  };
  const lambdaFn = info.lambda ? { name: info.lambda, region: d.region ?? null, account, tags: { ...(rt?.tags ?? {}), ...lambdaTags(d) }, stream: `${group}|${stream}` } : null;
  let logs = 0;
  let changes = 0;
  for (const ev of p.logEvents) {
    if (!isObject(ev) || typeof ev.message !== 'string') {
      batchError(b, 'log event without a message');
      continue;
    }
    const ts = typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp) ? ev.timestamp : Date.now();
    const message = ev.message;
    if (!message.trim()) continue;
    if (!lambdaFn && (info.cloudtrail || message.startsWith('{"eventVersion"'))) {
      const rec = parseJsonObject(message);
      if (rec && isCloudTrailRecord(rec)) {
        const r = cloudTrailRecord(rec, { ...d, account: account ?? d.account }, ts);
        r.log.attributes.aws = { ...(isObject(r.log.attributes.aws) ? r.log.attributes.aws : {}), awslogs };
        b.logs.push(r.log);
        logs++;
        if (r.change) {
          b.changes.push(r.change);
          changes++;
        }
        continue;
      }
    }
    if (!lambdaFn && (info.flowlogs || flowFields || looksLikeFlowLog(message))) {
      const rec = flowLogRecord(message, ts, flowFields);
      if (rec) {
        rec.attributes.aws = { ...(rec.attributes.aws as Record<string, unknown>), awslogs };
        rec.tags = { ...tags, ...rec.tags };
        if (service) rec.service = service;
        if (env) rec.env = env;
        b.logs.push(rec);
        logs++;
        continue;
      }
    }
    const { log, json } = messageLog(message, ts, base);
    if (lambdaFn) {
      const metrics = lambdaLog(log, message, json, lambdaFn, trackers);
      for (const m of metrics) b.metrics.push(m);
    }
    b.logs.push(log);
    logs++;
  }
  batchSeen(b, account, 'logs', logs, { region: d.region });
  batchSeen(b, account, 'events', changes, { region: d.region });
}

function lambdaTags(d: AwsLogDefaults): Record<string, string> {
  const tags: Record<string, string> = {};
  if (d.service) tags.service = d.service;
  if (d.env) tags.env = d.env;
  return tags;
}
