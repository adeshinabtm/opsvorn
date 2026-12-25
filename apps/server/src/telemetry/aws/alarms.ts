// CloudWatch alarms → Opsvorn alerts. Alarm state changes arrive as SNS notifications (the alarm JSON
// in "Message"), as raw JSON (SNS raw message delivery) or as EventBridge "CloudWatch Alarm State
// Change" events. ALARM triggers, OK resolves (dedup key = alarm ARN), INSUFFICIENT_DATA is
// ignored unless the integration URL says otherwise.
import type { IntegrationEvent } from '../../api/integrations';
import { sha256 } from '../../lib/crypto';
import { AWS_REGIONS, awsAlarmConsoleUrl, awsMetricName, awsRegionName, parseArn } from '../../shared/aws';
import type { Severity } from '../../shared/types';

export interface CloudWatchAlarm {
  name: string;
  arn: string | null;
  description: string | null;
  account: string | null;
  /** Region code (us-east-1). */
  region: string | null;
  state: string;
  previousState: string | null;
  reason: string | null;
  /** When the state changed, epoch ms. */
  changedAt: number | null;
  namespace: string | null;
  metric: string | null;
  statistic: string | null;
  dimensions: Record<string, string>;
  periodSeconds: number | null;
  evaluationPeriods: number | null;
  datapointsToAlarm: number | null;
  comparison: string | null;
  threshold: number | null;
  treatMissingData: string | null;
  /** Metric math alarms: "id: expression" or "id: Namespace Metric (stat)". */
  queries: string[];
  composite: { rule: string; triggeringAlarms: string[] } | null;
  via: 'sns' | 'eventbridge';
}

export type InsufficientDataAction = 'ignore' | 'trigger' | 'resolve';

export interface AlarmEventOptions {
  insufficientData?: InsufficientDataAction;
  /** Severity forced by the integration URL (?severity=). */
  severity?: Severity | null;
  topicArn?: string | null;
}

const OPERATORS: Record<string, string> = {
  GreaterThanOrEqualToThreshold: '>=',
  GreaterThanThreshold: '>',
  LessThanThreshold: '<',
  LessThanOrEqualToThreshold: '<=',
  LessThanLowerOrGreaterThanUpperThreshold: 'outside the band',
  LessThanLowerThreshold: 'below the band',
  GreaterThanUpperThreshold: 'above the band',
};

const s = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** "2024-03-01T10:00:00.000+0000" (CloudWatch's format) or ISO. */
export function parseAlarmTime(v: unknown): number | null {
  const raw = s(v);
  if (!raw) return null;
  const iso = raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Region code from a long name ("US East (N. Virginia)", "EU (Ireland)"). */
function regionFromName(name: string | null): string | null {
  if (!name) return null;
  if (/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(name)) return name;
  const norm = (x: string) => x.toLowerCase().replace(/^eu \(/, 'europe (').replace(/\s+/g, ' ').trim();
  const n = norm(name);
  return AWS_REGIONS.find((r) => norm(r.name) === n)?.code ?? null;
}

function dimensionsFrom(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(v)) {
    for (const d of v) {
      const o = obj(d);
      const name = s(o?.name ?? o?.Name);
      if (name) out[name] = String(o?.value ?? o?.Value ?? '');
    }
  } else {
    const o = obj(v);
    if (o) for (const [k, val] of Object.entries(o)) if (typeof val === 'string' || typeof val === 'number') out[k] = String(val);
  }
  return out;
}

/** An alarm from the JSON CloudWatch publishes to SNS (or posts raw); null when it is not one. */
export function alarmFromSns(o: Record<string, unknown>): CloudWatchAlarm | null {
  const name = s(o.AlarmName);
  const state = s(o.NewStateValue);
  if (!name || !state) return null;
  const arn = s(o.AlarmArn);
  const parsedArn = arn ? parseArn(arn) : null;
  const trigger = obj(o.Trigger);
  const alarm: CloudWatchAlarm = {
    name,
    arn,
    description: s(o.AlarmDescription),
    account: s(o.AWSAccountId) ?? (parsedArn?.account || null),
    region: (parsedArn?.region || null) ?? regionFromName(s(o.Region)),
    state,
    previousState: s(o.OldStateValue),
    reason: s(o.NewStateReason),
    changedAt: parseAlarmTime(o.StateChangeTime),
    namespace: s(trigger?.Namespace),
    metric: s(trigger?.MetricName),
    statistic: s(trigger?.ExtendedStatistic) ?? s(trigger?.Statistic),
    dimensions: dimensionsFrom(trigger?.Dimensions),
    periodSeconds: num(trigger?.Period),
    evaluationPeriods: num(trigger?.EvaluationPeriods),
    datapointsToAlarm: num(trigger?.DatapointsToAlarm),
    comparison: s(trigger?.ComparisonOperator),
    threshold: num(trigger?.Threshold),
    treatMissingData: s(trigger?.TreatMissingData),
    queries: [],
    composite: null,
    via: 'sns',
  };
  if (Array.isArray(trigger?.Metrics)) {
    for (const m of trigger.Metrics as unknown[]) {
      const q = obj(m);
      if (!q) continue;
      const id = s(q.Id) ?? 'm';
      const expr = s(q.Expression);
      const stat = obj(q.MetricStat);
      const metric = obj(stat?.Metric);
      if (expr) alarm.queries.push(`${id}: ${expr}`);
      else if (metric) {
        alarm.queries.push(`${id}: ${s(metric.Namespace) ?? ''} ${s(metric.MetricName) ?? ''} (${s(stat?.Stat) ?? '?'})`.trim());
        if (!alarm.metric && q.ReturnData !== false) {
          alarm.namespace = s(metric.Namespace);
          alarm.metric = s(metric.MetricName);
          alarm.statistic = s(stat?.Stat);
          alarm.dimensions = dimensionsFrom(metric.Dimensions);
          alarm.periodSeconds = num(stat?.Period);
        }
      }
    }
  }
  const rule = s(o.AlarmRule);
  if (rule) {
    const children = Array.isArray(o.TriggeringChildren) ? (o.TriggeringChildren as unknown[]) : [];
    alarm.composite = { rule, triggeringAlarms: children.map((c) => s(obj(c)?.Arn) ?? s(c)).filter((x): x is string => Boolean(x)) };
  }
  return alarm;
}

/** An alarm from an EventBridge "CloudWatch Alarm State Change" event; null when it is not one. */
export function alarmFromEventBridge(ev: Record<string, unknown>): CloudWatchAlarm | null {
  if (ev['detail-type'] !== 'CloudWatch Alarm State Change') return null;
  const d = obj(ev.detail);
  const name = s(d?.alarmName);
  const stateObj = obj(d?.state);
  const state = s(stateObj?.value);
  if (!d || !name || !state) return null;
  const resources = Array.isArray(ev.resources) ? ev.resources : [];
  const arn = s(resources[0]);
  const config = obj(d.configuration);
  let reasonData: Record<string, unknown> | null = null;
  try {
    reasonData = obj(JSON.parse(String(stateObj?.reasonData ?? 'null')));
  } catch {
    reasonData = null;
  }
  const alarm: CloudWatchAlarm = {
    name,
    arn,
    description: s(config?.description),
    account: s(ev.account),
    region: s(ev.region) ?? (arn ? parseArn(arn)?.region || null : null),
    state,
    previousState: s(obj(d.previousState)?.value),
    reason: s(stateObj?.reason),
    changedAt: parseAlarmTime(stateObj?.timestamp) ?? parseAlarmTime(ev.time),
    namespace: null,
    metric: null,
    statistic: s(reasonData?.statistic),
    dimensions: {},
    periodSeconds: num(reasonData?.period),
    evaluationPeriods: null,
    datapointsToAlarm: null,
    comparison: null,
    threshold: num(reasonData?.threshold),
    treatMissingData: null,
    queries: [],
    composite: null,
    via: 'eventbridge',
  };
  const metrics = Array.isArray(config?.metrics) ? (config.metrics as unknown[]) : [];
  for (const m of metrics) {
    const q = obj(m);
    const stat = obj(q?.metricStat);
    const metric = obj(stat?.metric);
    const expr = s(q?.expression);
    const id = s(q?.id) ?? 'm';
    if (expr) alarm.queries.push(`${id}: ${expr}`);
    else if (metric) {
      if (metrics.length > 1) alarm.queries.push(`${id}: ${s(metric.namespace) ?? ''} ${s(metric.name) ?? ''} (${s(stat?.stat) ?? '?'})`.trim());
      if (!alarm.metric && q?.returnData !== false) {
        alarm.namespace = s(metric.namespace);
        alarm.metric = s(metric.name);
        alarm.statistic = s(stat?.stat) ?? alarm.statistic;
        alarm.dimensions = dimensionsFrom(metric.dimensions);
        alarm.periodSeconds = num(stat?.period) ?? alarm.periodSeconds;
      }
    }
  }
  const rule = s(config?.alarmRule);
  if (rule) {
    const triggering = Array.isArray(reasonData?.triggeringAlarms) ? (reasonData.triggeringAlarms as unknown[]) : [];
    alarm.composite = { rule, triggeringAlarms: triggering.map((t) => s(obj(t)?.arn) ?? s(t)).filter((x): x is string => Boolean(x)) };
  }
  return alarm;
}

// ---------------------------------------------------------------- severity

const SEVERITY_WORDS: Record<string, Severity> = {
  p1: 'critical',
  sev1: 'critical',
  sev0: 'critical',
  critical: 'critical',
  crit: 'critical',
  p2: 'high',
  sev2: 'high',
  high: 'high',
  major: 'high',
  error: 'high',
  p3: 'warning',
  sev3: 'warning',
  warning: 'warning',
  warn: 'warning',
  minor: 'warning',
  p4: 'info',
  p5: 'info',
  sev4: 'info',
  sev5: 'info',
  info: 'info',
  low: 'info',
};

const word = (raw: string): Severity | undefined => SEVERITY_WORDS[raw.toLowerCase().replace(/[-_\s]/g, '')];
/** Words that mark a severity on their own inside an alarm name ("high-cpu" or "low-disk" do not). */
const NAME_TOKENS = new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'sev0', 'sev1', 'sev2', 'sev3', 'sev4', 'sev5', 'critical', 'warning', 'info']);

/**
 * Severity from alarm naming conventions: a bracketed tag in the name or description ("[P2]",
 * "(warning)", "[high]"), a token of the name ("p1-api-latency", "db-cpu-critical", "SEV-2 queue
 * depth"), or "severity: high" / "priority=P3" in the description. Defaults to critical.
 */
export function alarmSeverity(name: string, description: string | null = null): Severity {
  for (const text of [name, description ?? '']) {
    for (const m of text.matchAll(/[[(]\s*([A-Za-z]+[-_ ]?\d?)\s*[\])]/g)) {
      const sev = word(m[1]!);
      if (sev) return sev;
    }
  }
  for (const m of name.matchAll(/\bsev[-_ ]?(\d)\b/gi)) {
    const sev = word(`sev${m[1]}`);
    if (sev) return sev;
  }
  for (const token of name.split(/[^A-Za-z0-9]+/)) {
    if (NAME_TOKENS.has(token.toLowerCase())) return word(token)!;
  }
  const kv = /\b(?:severity|priority|sev)\s*[:=]\s*([A-Za-z]+[-_]?\d?)/i.exec(description ?? '');
  if (kv) {
    const sev = word(kv[1]!);
    if (sev) return sev;
  }
  return 'critical';
}

// ---------------------------------------------------------------- alert event

const MAX_DEDUP = 255;

/** cloudwatch:<alarm ARN> (hashed when longer than an alert dedup key may be). */
export function alarmDedupKey(a: CloudWatchAlarm): string {
  const id = a.arn ?? `${a.account ?? 'unknown'}:${a.region ?? 'unknown'}:${a.name}`;
  const key = `cloudwatch:${id}`;
  return key.length <= MAX_DEDUP ? key : `cloudwatch:${sha256(id).slice(0, 40)}`;
}

function fmtNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1e6) / 1e6);
}

function conditionLine(a: CloudWatchAlarm): string | null {
  if (a.comparison === null && a.threshold === null) return null;
  const op = a.comparison ? (OPERATORS[a.comparison] ?? a.comparison) : 'vs';
  const what = a.metric ? `${a.statistic ? `${a.statistic} of ` : ''}${a.metric}` : 'value';
  let line = `${what} ${op} ${a.threshold !== null ? fmtNumber(a.threshold) : '?'}`;
  if (a.evaluationPeriods) {
    const n = a.datapointsToAlarm ?? a.evaluationPeriods;
    line += ` for ${n} of ${a.evaluationPeriods} period${a.evaluationPeriods === 1 ? '' : 's'}`;
  }
  if (a.periodSeconds) line += ` of ${a.periodSeconds} s`;
  if (a.treatMissingData) line += ` (missing data: ${a.treatMissingData})`;
  return line;
}

export function alarmConsoleUrl(a: CloudWatchAlarm): string | null {
  return a.region ? awsAlarmConsoleUrl(a.region, a.name) : null;
}

/** The alert event for an alarm state change, or null when the state is ignored. */
export function alarmEvent(a: CloudWatchAlarm, opts: AlarmEventOptions = {}): IntegrationEvent | null {
  let action: IntegrationEvent['action'];
  if (a.state === 'ALARM') action = 'trigger';
  else if (a.state === 'OK') action = 'resolve';
  else if (a.state === 'INSUFFICIENT_DATA') {
    const mode = opts.insufficientData ?? 'ignore';
    if (mode === 'ignore') return null;
    action = mode;
  } else return null;

  const regionLabel = a.region ? awsRegionName(a.region) : null;
  const where = regionLabel ? ` in ${regionLabel}` : '';
  const head = `${a.state === 'INSUFFICIENT_DATA' ? 'INSUFFICIENT_DATA' : a.state}: "${a.name}"${where}`;
  let summary = a.reason ? `${head}: ${a.reason}` : head;
  if (summary.length > 300) summary = `${summary.slice(0, 299)}…`;

  const consoleUrl = alarmConsoleUrl(a);
  const opsvornMetric = a.namespace && a.metric ? awsMetricName(a.namespace, a.metric) : null;
  const dims = Object.entries(a.dimensions);
  const lines: Array<string | null> = [
    a.reason,
    '',
    `Alarm: ${a.name}${a.arn ? ` (${a.arn})` : ''}`,
    a.description ? `Description: ${a.description}` : null,
    `State: ${a.previousState ? `${a.previousState} → ` : ''}${a.state}${a.changedAt ? ` at ${new Date(a.changedAt).toISOString()}` : ''}`,
    a.namespace && a.metric ? `Metric: ${a.namespace} ${a.metric}${opsvornMetric ? ` (in Opsvorn: ${opsvornMetric})` : ''}` : null,
    dims.length ? `Dimensions: ${dims.map(([k, v]) => `${k}=${v}`).join(', ')}` : null,
    conditionLine(a) ? `Condition: ${conditionLine(a)}` : null,
    a.queries.length ? `Queries:\n${a.queries.map((q) => `  ${q}`).join('\n')}` : null,
    a.composite ? `Rule: ${a.composite.rule}` : null,
    a.composite?.triggeringAlarms.length ? `Triggered by: ${a.composite.triggeringAlarms.join(', ')}` : null,
    a.account || a.region ? `Account: ${a.account ?? 'unknown'} · Region: ${a.region ?? 'unknown'}${regionLabel && regionLabel !== a.region ? ` (${regionLabel})` : ''}` : null,
    opts.topicArn ? `SNS topic: ${opts.topicArn}` : null,
    consoleUrl ? `Console: ${consoleUrl}` : null,
  ];
  const details = lines
    .filter((l): l is string => l !== null)
    .join('\n')
    .replace(/^\n+/, '');
  return {
    action,
    dedupKey: alarmDedupKey(a),
    summary,
    details,
    severity: opts.severity ?? alarmSeverity(a.name, a.description),
    meta: {
      alarmName: a.name,
      alarmArn: a.arn,
      state: a.state,
      previousState: a.previousState,
      stateChangedAt: a.changedAt ? new Date(a.changedAt).toISOString() : null,
      awsAccount: a.account,
      region: a.region,
      namespace: a.namespace,
      metric: a.metric,
      opsvornMetric,
      dimensions: a.dimensions,
      threshold: a.threshold,
      composite: a.composite !== null,
      consoleUrl,
      topicArn: opts.topicArn ?? null,
      via: a.via,
    },
  };
}
