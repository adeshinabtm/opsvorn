// Normalized telemetry records. The intake layer (OTLP, Datadog-compatible APIs, StatsD,
// Prometheus, Loki, Zipkin…) converts every wire format into these shapes and hands them to the
// stores: writeMetrics (metrics/store.ts), writeLogs (logs/store.ts) and writeSpans (traces/store.ts).
import type { SamplingMechanism } from '../shared/sampling';
import type { LogStatus, MetricKind, SpanKind, SpanStatus } from '../shared/telemetry';

export type { LogStatus, MetricKind, SpanKind, SpanStatus };

export interface MetricSample {
  /** Dotted metric name, e.g. "system.cpu.user" or "http.server.duration". */
  name: string;
  /**
   * gauge: a point-in-time value (bucketed with last/avg/min/max).
   * count: a delta since the previous submission (summed within buckets).
   * rate: a per-second value (treated like a gauge).
   * distribution: one observation, or a pre-aggregated set of observations via `summary`.
   */
  kind: MetricKind;
  /** Unix epoch milliseconds. */
  timestamp: number;
  /** Ignored when `summary` is set. */
  value: number;
  /** Pre-aggregated observations, e.g. from an OTLP histogram or a StatsD timer flush. */
  summary?: { count: number; sum: number; min: number; max: number };
  /** Tag set ("env" → "prod"). Valueless tags use the empty string. */
  tags: Record<string, string>;
  host?: string | null;
  unit?: string | null;
  description?: string | null;
}

export interface LogInput {
  /** Unix epoch milliseconds. */
  timestamp: number;
  status: LogStatus;
  message: string;
  service?: string | null;
  host?: string | null;
  source?: string | null;
  env?: string | null;
  /** Structured attributes (searchable as @path). */
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  /** 32 lowercase hex characters. */
  traceId?: string | null;
  /** 16 lowercase hex characters. */
  spanId?: string | null;
}

export interface SpanEventInput {
  /** Unix epoch microseconds. */
  timeUs: number;
  name: string;
  attributes: Record<string, unknown>;
}

export interface SpanLinkInput {
  traceId: string;
  spanId: string;
  attributes: Record<string, unknown>;
}

export interface SpanInput {
  /** 32 lowercase hex characters. */
  traceId: string;
  /** 16 lowercase hex characters. */
  spanId: string;
  parentSpanId?: string | null;
  service: string;
  name: string;
  /** Datadog-style resource; the store derives one (e.g. "GET /users/{id}") when absent. */
  resource?: string | null;
  kind: SpanKind;
  /** Unix epoch microseconds (exactly representable in a double). */
  startUs: number;
  durationUs: number;
  status: SpanStatus;
  statusMessage?: string | null;
  env?: string | null;
  host?: string | null;
  version?: string | null;
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  events: SpanEventInput[];
  links: SpanLinkInput[];
  /**
   * Adjusted count: how many spans this span stands for after upstream sampling, i.e.
   * round(1 / sample rate), clamped to 1..10000. Wins over the writeSpans `weight` option.
   */
  weight?: number;
  /**
   * false: count the span in trace metrics without storing it (e.g. a Datadog priority-0 trace).
   * Wins over the writeSpans `keep` option.
   */
  keep?: boolean;
  /** The sampling mechanism the weight was read from (Ingestion control statistics only). */
  sampling?: SamplingMechanism;
}

export interface WriteResult {
  accepted: number;
  rejected: number;
  /** A few human-readable reasons for rejected records. */
  errors?: string[];
}

const LOG_STATUS_ALIASES: Record<string, LogStatus> = {
  emerg: 'critical',
  emergency: 'critical',
  alert: 'critical',
  crit: 'critical',
  critical: 'critical',
  fatal: 'critical',
  panic: 'critical',
  err: 'error',
  error: 'error',
  severe: 'error',
  warn: 'warn',
  warning: 'warn',
  notice: 'info',
  info: 'info',
  information: 'info',
  informational: 'info',
  ok: 'info',
  success: 'info',
  debug: 'debug',
  dbg: 'debug',
  fine: 'debug',
  trace: 'trace',
  verbose: 'trace',
  finer: 'trace',
  finest: 'trace',
};

/**
 * Maps a level name (any common spelling), a syslog severity (0–7) or an OpenTelemetry
 * SeverityNumber (1–24) to a normalized log status.
 */
export function normalizeLogStatus(raw: unknown, fallback: LogStatus = 'info'): LogStatus {
  if (typeof raw === 'number' && Number.isFinite(raw)) return otelSeverity(raw) ?? fallback;
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().toLowerCase();
  if (!s) return fallback;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    // Bare 0–7 is a syslog severity; larger values are OpenTelemetry severity numbers.
    if (n <= 7) return (['critical', 'critical', 'critical', 'error', 'warn', 'info', 'info', 'debug'] as const)[n]!;
    return otelSeverity(n) ?? fallback;
  }
  return LOG_STATUS_ALIASES[s] ?? LOG_STATUS_ALIASES[s.replace(/[^a-z]/g, '')] ?? fallback;
}

function otelSeverity(n: number): LogStatus | null {
  if (n > 24) return null;
  if (n >= 21) return 'critical';
  if (n >= 17) return 'error';
  if (n >= 13) return 'warn';
  if (n >= 9) return 'info';
  if (n >= 5) return 'debug';
  if (n >= 1) return 'trace';
  return null;
}
