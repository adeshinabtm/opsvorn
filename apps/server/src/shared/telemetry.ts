// Telemetry types shared by the server and the web UI. Area-specific API types live next to this
// file (shared/metrics.ts, shared/logs.ts, shared/apm.ts, shared/intake.ts).

/** Normalized log levels, most to least severe. */
export const LOG_STATUSES = ['critical', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogStatus = (typeof LOG_STATUSES)[number];

export const METRIC_KINDS = ['gauge', 'count', 'rate', 'distribution'] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];

export const SPAN_KINDS = ['internal', 'server', 'client', 'producer', 'consumer'] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];
export type SpanStatus = 'unset' | 'ok' | 'error';

/** Telemetry signals, as reported on the usage page. */
export type TelemetrySignal = 'metrics' | 'logs' | 'spans' | 'profiles';

/** How long each kind of telemetry is kept (days). */
export interface TelemetryRetention {
  /** Raw metric points (fine-grained buckets). */
  metricsRawDays: number;
  /** Metric rollups (coarse buckets) used for long time ranges. */
  metricsRollupDays: number;
  logsDays: number;
  spansDays: number;
  /** Continuous profiler uploads (raw profiles and hourly rollups). */
  profilesDays: number;
  /** LLM Observability spans, message content, interactions and evaluations. */
  llmDays: number;
}

export const DEFAULT_TELEMETRY_RETENTION: TelemetryRetention = {
  metricsRawDays: 3,
  metricsRollupDays: 90,
  logsDays: 7,
  spansDays: 7,
  profilesDays: 7,
  llmDays: 30,
};

/** A time range in a telemetry query: epoch milliseconds, `to` exclusive. */
export interface TimeRange {
  from: number;
  to: number;
}
