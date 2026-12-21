// AWS Lambda logs: platform lines (START, END, REPORT, INIT_START, or their JSON platform.*
// events), request ids in application lines, invocation errors, timeouts and out-of-memory kills,
// and the enhanced metrics computed from REPORT lines (aws.lambda.enhanced.*).
import { AWS_LAMBDA_ENHANCED as M, lambdaInvocationCost } from '../../shared/aws';
import { isObject, normalizeTraceId } from '../intake/common';
import type { MetricSampleInput } from '../metrics/store';
import type { LogInput, LogStatus } from '../types';
import type { LambdaRequest, TtlLru } from './state';

export interface LambdaFunction {
  name: string;
  region: string | null;
  account: string | null;
  /** Extra metric tags (service and env of the delivery). */
  tags: Record<string, string>;
  /** Execution environment (the log stream): invocations in one environment run one at a time. */
  stream: string;
}

export interface LambdaTrackers {
  requests: TtlLru<LambdaRequest>;
  runtimes: TtlLru<string>;
  /** Log stream → the request it is running (between START and REPORT). */
  streams: TtlLru<string>;
}

export interface LambdaReport {
  requestId: string;
  durationMs: number;
  billedDurationMs: number;
  memorySizeMb: number;
  maxMemoryUsedMb: number;
  initDurationMs: number | null;
  restoreDurationMs: number | null;
  /** success, error, failure or timeout (newer runtimes only). */
  status: string | null;
  errorType: string | null;
  traceId: string | null;
}

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const LEVELS = 'TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL';
// 2024-10-27T19:17:45.586Z\t<request id>\tINFO\tmessage (Node.js)
const NODE_LINE = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z)\\t(${UUID})\\t(${LEVELS})\\t([\\s\\S]*)$`);
// [INFO]\t2024-10-27T19:17:45.586Z\t<request id>\tmessage (Python)
const PYTHON_LINE = new RegExp(`^\\[(${LEVELS})\\]\\t(\\S+)\\t(${UUID})\\t([\\s\\S]*)$`);
// 2024-10-27T19:17:45.586Z <request id> Task timed out after 3.00 seconds
const TIMEOUT_LINE = new RegExp(`^\\S+\\s+(${UUID})\\s+Task timed out after ([\\d.]+) seconds`);
const ANY_UUID = new RegExp(UUID);
const START_LINE = new RegExp(`^START RequestId: (${UUID})(?:\\s+Version: (\\S+))?`);
const END_LINE = new RegExp(`^END RequestId: (${UUID})`);
const REPORT_LINE = new RegExp(`^REPORT RequestId: (${UUID})`);

/** Messages of invocations killed for running out of memory. */
export const OOM_PATTERNS = [
  'Runtime exited with error: signal: killed',
  'JavaScript heap out of memory',
  'java.lang.OutOfMemoryError',
  'MemoryError',
  'fatal error: runtime: out of memory',
  'failed to allocate memory',
  'Runtime.OutOfMemory',
];

export function isOutOfMemory(text: string): boolean {
  return OOM_PATTERNS.some((p) => text.includes(p));
}

/** X-Ray trace id (1-5759e988-bd862e3fe1be46a994272793) → 32 hex characters. */
export function xrayToTraceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^1-([0-9a-fA-F]{8})-([0-9a-fA-F]{24})$/.exec(raw.trim());
  return m ? normalizeTraceId(`${m[1]}${m[2]}`) : null;
}

/** Root=1-…;Parent=…;Sampled=1 (the X-Amzn-Trace-Id header) → trace id. */
export function xrayHeaderTraceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /(?:^|;)\s*Root=([^;]+)/.exec(raw);
  return m ? xrayToTraceId(m[1]) : null;
}

const numberAfter = (text: string, re: RegExp): number | null => {
  const m = re.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
};

/** Parses a plain-text REPORT line. */
export function parseReportLine(text: string): LambdaReport | null {
  const id = REPORT_LINE.exec(text);
  if (!id) return null;
  const duration = numberAfter(text, /(?<!(?:Billed|Init|Restore) )Duration: ([\d.]+) ms/);
  const billed = numberAfter(text, /Billed Duration: ([\d.]+) ms/);
  const memory = numberAfter(text, /Memory Size: (\d+) MB/);
  const used = numberAfter(text, /Max Memory Used: (\d+) MB/);
  if (duration === null || memory === null) return null;
  return {
    requestId: id[1]!.toLowerCase(),
    durationMs: duration,
    billedDurationMs: billed ?? Math.ceil(duration),
    memorySizeMb: memory,
    maxMemoryUsedMb: used ?? 0,
    initDurationMs: numberAfter(text, /Init Duration: ([\d.]+) ms/),
    restoreDurationMs: numberAfter(text, /(?<!Billed )Restore Duration: ([\d.]+) ms/),
    status: /Status: (\w+)/.exec(text)?.[1]?.toLowerCase() ?? null,
    errorType: /Error Type: ([\w.]+)/.exec(text)?.[1] ?? null,
    traceId: xrayToTraceId(/XRAY TraceId: ([\w-]+)/.exec(text)?.[1]),
  };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Parses a JSON platform.report event's record. */
export function parsePlatformReport(record: Record<string, unknown>): LambdaReport | null {
  const metrics = isObject(record.metrics) ? record.metrics : {};
  const requestId = typeof record.requestId === 'string' ? record.requestId.toLowerCase() : '';
  const duration = num(metrics.durationMs);
  const memory = num(metrics.memorySizeMB);
  if (!requestId || duration === null || memory === null) return null;
  const tracing = isObject(record.tracing) ? record.tracing : {};
  return {
    requestId,
    durationMs: duration,
    billedDurationMs: num(metrics.billedDurationMs) ?? Math.ceil(duration),
    memorySizeMb: memory,
    maxMemoryUsedMb: num(metrics.maxMemoryUsedMB) ?? 0,
    initDurationMs: num(metrics.initDurationMs),
    restoreDurationMs: num(metrics.restoreDurationMs),
    status: typeof record.status === 'string' ? record.status.toLowerCase() : null,
    errorType: typeof record.errorType === 'string' ? record.errorType : null,
    traceId: xrayHeaderTraceId(tracing.value),
  };
}

const fmtMs = (n: number) => `${Number(n.toFixed(2))} ms`;

/** The plain-text REPORT line for a JSON report (so both log formats read the same). */
export function reportMessage(r: LambdaReport): string {
  const parts = [
    `REPORT RequestId: ${r.requestId}`,
    `Duration: ${fmtMs(r.durationMs)}`,
    `Billed Duration: ${Math.round(r.billedDurationMs)} ms`,
    `Memory Size: ${r.memorySizeMb} MB`,
    `Max Memory Used: ${r.maxMemoryUsedMb} MB`,
  ];
  if (r.initDurationMs !== null) parts.push(`Init Duration: ${fmtMs(r.initDurationMs)}`);
  if (r.restoreDurationMs !== null) parts.push(`Restore Duration: ${fmtMs(r.restoreDurationMs)}`);
  if (r.status && r.status !== 'success') parts.push(`Status: ${r.status}`);
  if (r.errorType) parts.push(`Error Type: ${r.errorType}`);
  return parts.join('\t');
}

/** Enhanced metrics of one invocation. */
export function reportMetrics(r: LambdaReport, fn: LambdaFunction, timestamp: number, req: LambdaRequest | undefined, runtime: string | null): MetricSampleInput[] {
  const coldStart = r.initDurationMs !== null || r.restoreDurationMs !== null;
  const tags: Record<string, string> = { ...fn.tags, functionname: fn.name, memorysize: String(r.memorySizeMb), cold_start: String(coldStart) };
  if (fn.region) tags.region = fn.region;
  if (fn.account) tags.aws_account = fn.account;
  if (runtime) tags.runtime = runtime;
  if (req?.version && req.version !== '$LATEST') tags.executedversion = req.version;
  const timeout = r.status === 'timeout' || !!req?.timeout;
  const oom = !!req?.oom || r.errorType === 'Runtime.OutOfMemory';
  const error = timeout || oom || r.status === 'error' || r.status === 'failure' || !!req?.error;
  const count = (name: string, value: number, unit: string | null = null): MetricSampleInput => ({ name, kind: 'count', timestamp, value, tags, unit });
  const dist = (name: string, value: number, unit: string): MetricSampleInput => ({ name, kind: 'distribution', timestamp, value, observations: [value], tags, unit });
  const out: MetricSampleInput[] = [
    count(M.invocations, 1),
    dist(M.duration, r.durationMs / 1000, 'second'),
    dist(M.billedDuration, r.billedDurationMs / 1000, 'second'),
    dist(M.maxMemoryUsed, r.maxMemoryUsedMb, 'mebibyte'),
    { name: M.memorySize, kind: 'gauge', timestamp, value: r.memorySizeMb, tags, unit: 'mebibyte' },
    count(M.estimatedCost, lambdaInvocationCost(r.billedDurationMs, r.memorySizeMb), 'dollar'),
  ];
  if (coldStart) out.push(count(M.coldStarts, 1));
  if (r.initDurationMs !== null) out.push(dist(M.initDuration, r.initDurationMs / 1000, 'second'));
  if (error) out.push(count(M.errors, 1));
  if (timeout) out.push(count(M.timeouts, 1));
  if (oom) out.push(count(M.outOfMemory, 1));
  return out;
}

const levelStatus = (level: string): LogStatus => {
  const l = level.toUpperCase();
  if (l === 'ERROR') return 'error';
  if (l === 'FATAL' || l === 'CRITICAL') return 'critical';
  if (l === 'WARN' || l === 'WARNING') return 'warn';
  if (l === 'DEBUG') return 'debug';
  if (l === 'TRACE') return 'trace';
  return 'info';
};

const RUNTIME_FAILURE = /^(?:Invoke Error|Uncaught Exception|Unhandled Promise Rejection)\b/;

/**
 * True when the message is the runtime's report of a failed invocation (not just an error the
 * function logged). In the JSON log format (`envelope`), runtimeDone and report events carry the
 * invocation status, so only the Node.js runtime's own messages count there.
 */
function isInvocationError(text: string, json: Record<string, unknown> | null, envelope: boolean): boolean {
  if (/\t(?:Invoke Error|Uncaught Exception|Unhandled Promise Rejection) ?\t/.test(text)) return true;
  if (json && typeof json.message === 'string' && RUNTIME_FAILURE.test(json.message)) return true;
  if (envelope) return false;
  if (json && typeof json.errorType === 'string' && (typeof json.errorMessage === 'string' || Array.isArray(json.stackTrace) || Array.isArray(json.trace))) return true;
  return /^\[ERROR\]\s/.test(text) && text.includes('Traceback (most recent call last)');
}

/** A JSON-format application log: {"timestamp","level","message","requestId"|"AWSrequestId"}. */
const isJsonEnvelope = (json: Record<string, unknown> | null): boolean =>
  !!json && typeof json.level === 'string' && (typeof json.requestId === 'string' || typeof json.AWSrequestId === 'string' || typeof json.AWSRequestId === 'string');

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (t.length < 2 || t[0] !== '{' || t[t.length - 1] !== '}') return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

// "Invoke Error \t{json}": the Node.js runtime's console.error('Invoke Error', '\t' + JSON.stringify(err))
const FAILURE_DETAIL = /^(Invoke Error|Uncaught Exception|Unhandled Promise Rejection) ?\t(\{[\s\S]*\})\s*$/;

/** Sets the error attributes from {"errorType","errorMessage","stack"|"stackTrace"|"trace"} and the message to "<prefix>: Kind: message". */
function applyError(log: LogInput, detail: Record<string, unknown>, prefix: string | null): void {
  const kind = typeof detail.errorType === 'string' && detail.errorType ? detail.errorType : 'Error';
  const msg = typeof detail.errorMessage === 'string' ? detail.errorMessage : '';
  const trace = detail.stack ?? detail.stackTrace ?? detail.trace;
  const stack = Array.isArray(trace) ? trace.map(String).join('\n') : typeof trace === 'string' && trace ? trace : undefined;
  log.attributes.error = { kind, message: msg, ...(stack ? { stack } : {}) };
  log.message = `${prefix ? `${prefix}: ` : ''}${kind}${msg ? `: ${msg}` : ''}`;
}

function setAttr(log: LogInput, key: string, value: unknown): void {
  const lambda = isObject(log.attributes.lambda) ? log.attributes.lambda : {};
  lambda[key] = value;
  log.attributes.lambda = lambda;
}

/**
 * Applies Lambda conventions to a log from a /aws/lambda/<function> group (status, request id,
 * trace id, cleaned message) and returns the enhanced metrics when the log is a REPORT.
 * `json` is the parsed message when it was a JSON object (JSON log format).
 */
export function lambdaLog(log: LogInput, message: string, json: Record<string, unknown> | null, fn: LambdaFunction, t: LambdaTrackers): MetricSampleInput[] {
  // Lambda ends every log event with a newline; it is not part of the message.
  const raw = message.replace(/\r?\n$/, '');
  const runtimeKey = `${fn.account ?? ''}|${fn.region ?? ''}|${fn.name}`;
  let requestId: string | null = null;
  const touch = (id: string): LambdaRequest => {
    const prev = t.requests.get(id) ?? {};
    t.requests.set(id, prev);
    return prev;
  };
  let report: LambdaReport | null = null;

  if (json && typeof json.type === 'string' && json.type.startsWith('platform.')) {
    // JSON log format system events: {"time","type":"platform.report","record":{…}}
    const record = isObject(json.record) ? json.record : {};
    const type = json.type;
    requestId = typeof record.requestId === 'string' ? record.requestId.toLowerCase() : null;
    if (type === 'platform.initStart' && typeof record.runtimeVersion === 'string') {
      t.runtimes.set(runtimeKey, record.runtimeVersion);
      log.message = `INIT_START Runtime Version: ${record.runtimeVersion}`;
    } else if (type === 'platform.start' && requestId) {
      const req = touch(requestId);
      if (typeof record.version === 'string') req.version = record.version;
      const tracing = isObject(record.tracing) ? record.tracing : {};
      req.traceId = xrayHeaderTraceId(tracing.value) ?? req.traceId ?? null;
      t.streams.set(fn.stream, requestId);
      log.message = `START RequestId: ${requestId}${req.version ? ` Version: ${req.version}` : ''}`;
    } else if (type === 'platform.runtimeDone' && requestId) {
      const status = typeof record.status === 'string' ? record.status.toLowerCase() : 'success';
      if (status !== 'success') {
        const req = touch(requestId);
        req.error = true;
        if (status === 'timeout') req.timeout = true;
        if (typeof record.errorType === 'string' && isOutOfMemory(record.errorType)) req.oom = true;
        log.status = 'error';
      }
      log.message = `END RequestId: ${requestId}`;
    } else if (type === 'platform.report') {
      report = parsePlatformReport(record);
      if (report) log.message = reportMessage(report);
    } else if (type === 'platform.initReport' || type === 'platform.initRuntimeDone') {
      if (typeof record.status === 'string' && record.status !== 'success') log.status = 'error';
      log.message = `${type === 'platform.initReport' ? 'INIT_REPORT' : 'INIT_RUNTIME_DONE'}${record.status ? ` Status: ${String(record.status)}` : ''}${record.errorType ? ` Error Type: ${String(record.errorType)}` : ''}`;
    } else if (type === 'platform.logsDropped') {
      log.status = 'warn';
      log.message = `Lambda dropped logs: ${typeof record.reason === 'string' ? record.reason : 'buffer full'}`;
    } else {
      log.message = type;
    }
  } else if ((report = parseReportLine(raw))) {
    // Lambda ends every REPORT field with a tab; trailing ones are not part of the message.
    log.message = raw.replace(/[\t ]+$/gm, '');
  } else {
    let m: RegExpExecArray | null;
    if ((m = START_LINE.exec(raw))) {
      requestId = m[1]!.toLowerCase();
      const req = touch(requestId);
      if (m[2]) req.version = m[2];
      t.streams.set(fn.stream, requestId);
    } else if ((m = END_LINE.exec(raw))) {
      requestId = m[1]!.toLowerCase();
    } else if (raw.startsWith('INIT_START')) {
      const rv = /Runtime Version: (\S+)/.exec(raw)?.[1];
      if (rv) t.runtimes.set(runtimeKey, rv);
    } else if (raw.startsWith('INIT_REPORT')) {
      if (/Status: (?:error|timeout|failure)/.test(raw)) log.status = 'error';
    } else if ((m = TIMEOUT_LINE.exec(raw))) {
      requestId = m[1]!.toLowerCase();
      const req = touch(requestId);
      req.timeout = true;
      req.error = true;
      log.status = 'error';
    } else if ((m = NODE_LINE.exec(raw))) {
      requestId = m[2]!.toLowerCase();
      log.status = levelStatus(m[3]!);
      log.message = m[4]!;
      // Invoke Error \t{"errorType","errorMessage","stack":[…]} (the handler threw or rejected)
      const failure = FAILURE_DETAIL.exec(m[4]!);
      const detail = failure ? parseJson(failure[2]!) : null;
      if (failure && detail) applyError(log, detail, failure[1]!);
    } else if ((m = PYTHON_LINE.exec(raw))) {
      requestId = m[3]!.toLowerCase();
      log.status = levelStatus(m[1]!);
      log.message = m[4]!;
    } else if (json) {
      const id = json.requestId ?? json.AWSRequestId ?? json.AWSrequestId ?? json.function_request_id;
      if (typeof id === 'string' && ANY_UUID.test(id)) requestId = id.toLowerCase();
      log.traceId ??= xrayToTraceId(json.xray_trace_id);
      const body = json.message;
      const failure = typeof body === 'string' ? RUNTIME_FAILURE.exec(body) : null;
      if (typeof json.errorType === 'string' && typeof json.errorMessage === 'string') {
        // console.error('…', err) in the JSON log format: the error's fields sit next to the message,
        // which is only rewritten when it is the runtime's own report of the failure.
        const message = log.message;
        applyError(log, json, failure?.[0] ?? null);
        if (!failure) log.message = message;
      } else if (typeof body === 'string') {
        // The JSON log format formats console.error('Invoke Error', '\t{…}') into the message.
        const detailed = FAILURE_DETAIL.exec(body);
        const detail = detailed ? parseJson(detailed[2]!) : null;
        if (detailed && detail) applyError(log, detail, detailed[1]!);
      } else if (isObject(body) && typeof body.errorType === 'string') {
        // console.error(err) in the JSON log format: the message is the serialized error.
        applyError(log, body, null);
        delete log.attributes.message;
      }
    } else if (/^\[ERROR\]\s/.test(raw)) {
      log.status = 'error';
    }
    const inner = json ?? (log.message !== raw ? parseJson(log.message) : null);
    if (inner && inner !== json) {
      // console.log(JSON.stringify(…)) in a Node.js line.
      for (const [k, v] of Object.entries(inner)) if (!(k in log.attributes)) log.attributes[k] = v;
      const msg = inner.message ?? inner.msg;
      if (typeof msg === 'string') log.message = msg;
    }
    if (inner && typeof inner.errorType === 'string' && typeof inner.errorMessage === 'string' && inner.message === undefined && inner.msg === undefined) {
      // The runtime's report of an unhandled error: {"errorType","errorMessage","stackTrace":[…]}
      log.message = `${inner.errorType}: ${inner.errorMessage}`;
    }
    const invocationError = isInvocationError(raw, inner, isJsonEnvelope(json));
    const oom = isOutOfMemory(raw);
    if (invocationError || oom) {
      if (log.status !== 'critical') log.status = 'error';
      const id = requestId ?? t.streams.get(fn.stream) ?? null;
      if (id) {
        requestId = id;
        const req = touch(id);
        req.error = true;
        if (oom) req.oom = true;
      }
    }
  }

  let metrics: MetricSampleInput[] = [];
  if (report) {
    requestId = report.requestId;
    const req = t.requests.get(report.requestId);
    metrics = reportMetrics(report, fn, log.timestamp, req, t.runtimes.get(runtimeKey) ?? null);
    if (metrics.some((s) => s.name === M.errors)) log.status = 'error';
    log.traceId ??= report.traceId ?? req?.traceId ?? null;
    t.requests.delete(report.requestId);
    if (t.streams.get(fn.stream) === report.requestId) t.streams.delete(fn.stream);
    setAttr(log, 'duration_ms', report.durationMs);
    setAttr(log, 'billed_duration_ms', report.billedDurationMs);
    setAttr(log, 'max_memory_used_mb', report.maxMemoryUsedMb);
    setAttr(log, 'memory_size_mb', report.memorySizeMb);
    if (report.initDurationMs !== null) setAttr(log, 'init_duration_ms', report.initDurationMs);
    setAttr(log, 'cold_start', report.initDurationMs !== null || report.restoreDurationMs !== null);
  } else if (requestId) {
    log.traceId ??= t.requests.get(requestId)?.traceId ?? null;
  }
  if (requestId) setAttr(log, 'request_id', requestId);
  setAttr(log, 'function_name', fn.name);
  return metrics;
}
