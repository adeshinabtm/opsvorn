// Ingestion sampling (Ingestion control) types shared by the server and the web UI.

/** How a span's sampling probability reached Opsvorn. */
export const SAMPLING_MECHANISMS = ['opsvorn', 'otel', 'jaeger', 'datadog'] as const;
export type SamplingMechanism = (typeof SAMPLING_MECHANISMS)[number];

export const SAMPLING_MECHANISM_LABELS: Record<SamplingMechanism | 'none', string> = {
  opsvorn: 'Opsvorn SDK',
  otel: 'OTel tracestate',
  jaeger: 'Jaeger sampler',
  datadog: 'Datadog sampling',
  none: 'None (all spans)',
};

/** fixed: a sample rate; adaptive: a target of kept traces per second per matching service. */
export const SAMPLING_RULE_MODES = ['fixed', 'adaptive'] as const;
export type SamplingRuleMode = (typeof SAMPLING_RULE_MODES)[number];

/** Where an effective sampling rate comes from. */
export const SAMPLING_RATE_SOURCES = ['rule', 'adaptive', 'default', 'client'] as const;
export type SamplingRateSource = (typeof SAMPLING_RATE_SOURCES)[number];

export const MIN_SAMPLE_RATE = 0.0001;
export const MAX_TARGET_TPS = 100_000;
/** Adjusted counts (weights) are clamped to 1..MAX_SPAN_WEIGHT. */
export const MAX_SPAN_WEIGHT = 10_000;

export interface SamplingRule {
  id: string;
  /** Service name or glob (`*` any run of characters, `?` one character). */
  service: string;
  /** Environment or glob; `*` matches any environment, including none. */
  env: string;
  /**
   * Optional exact operation (span name of the trace root); null applies to the whole service.
   * Exact only: the Jaeger strategies that carry operation rates to tracers cannot express patterns.
   */
  operation: string | null;
  mode: SamplingRuleMode;
  /** fixed mode: probability in [0, 1]. */
  sampleRate: number | null;
  /** adaptive mode: traces per second to keep, per matching service and environment. */
  targetTps: number | null;
  /** Lower numbers are evaluated first among equally specific rules. */
  priority: number;
  enabled: boolean;
  description: string;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SamplingRuleInput {
  service: string;
  env?: string;
  operation?: string | null;
  mode: SamplingRuleMode;
  sampleRate?: number | null;
  targetTps?: number | null;
  priority?: number;
  enabled?: boolean;
  description?: string;
}

/** The rate Opsvorn serves to a service's tracers and SDKs. */
export interface ResolvedRate {
  rate: number;
  source: Exclude<SamplingRateSource, 'client'>;
  ruleId: string | null;
}

export interface SamplingOverviewRow {
  service: string;
  env: string;
  /** Spans received per second (including counted-only spans, e.g. Datadog priority-0 traces). */
  ingestedSpansPerSec: number;
  /** Spans stored per second. */
  keptSpansPerSec: number;
  /** Estimated spans per second before any sampling (sum of adjusted counts). */
  estimatedSpansPerSec: number;
  /** Trace roots received per second. */
  ingestedTracesPerSec: number;
  keptTracesPerSec: number;
  estimatedTracesPerSec: number;
  /** Kept spans / estimated spans over the window. */
  effectiveRate: number;
  effectiveSource: SamplingRateSource;
  /** The rate Opsvorn currently serves for this service. */
  configured: ResolvedRate;
  /** Sampling mechanisms seen in the window, most spans first. */
  mechanisms: Array<SamplingMechanism | 'none'>;
  bytes: number;
  bytesPerDay: number;
  /** Estimated spans per second per bucket over the window (oldest first), for the trend sparkline. */
  trend: number[];
  /** The adaptive target governing the service, with the traffic its current rate was computed from. */
  adaptive: { targetTps: number; observedTps: number | null; updatedAt: string | null } | null;
}

export interface SamplingOverview {
  from: string;
  to: string;
  bucketSeconds: number;
  rows: SamplingOverviewRow[];
  totals: {
    ingestedSpansPerSec: number;
    keptSpansPerSec: number;
    estimatedSpansPerSec: number;
    bytesPerDay: number;
  };
  /** Global adaptive target (traces/s per service) applied to services without a matching rule. */
  defaultTargetTps: number | null;
}

export interface SamplingSettings {
  /** Traces per second to keep for each service no rule matches; null keeps everything. */
  defaultTargetTps: number | null;
  updatedAt: string | null;
  updatedByName: string | null;
}

/** A service and environment a rule being edited would affect (POST /api/v1/sampling/rules/preview). */
export interface SamplingPreviewRow {
  service: string;
  env: string;
  /** Estimated traces per second started by the service over the last hour (before sampling). */
  tracesPerSec: number;
  /** Whether the rule matches the service (false: the rule being edited applies today but would no longer match). */
  matches: boolean;
  current: ResolvedRate;
  /** The rate after saving the rule (adaptive rates projected from the last hour's traffic). */
  next: ResolvedRate;
  /** The more specific rule that takes precedence when the rule matches but does not apply. */
  shadowedBy: string | null;
}

export interface SamplingPreview {
  rows: SamplingPreviewRow[];
  /** Services and environments with traffic in the last day that were checked. */
  considered: number;
}

const globCache = new Map<string, RegExp>();

/** Glob match for service, env and operation patterns (`*` and `?`, case-sensitive). */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (!/[*?]/.test(pattern)) return pattern === value;
  let re = globCache.get(pattern);
  if (!re) {
    re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's');
    if (globCache.size >= 2_000) globCache.clear();
    globCache.set(pattern, re);
  }
  return re.test(value);
}

/** Specificity of a pattern: exact names beat globs, longer literal parts beat shorter ones. */
export function patternSpecificity(pattern: string): number {
  if (pattern === '*' || pattern === '') return 0;
  const literal = pattern.replace(/[*?]/g, '').length;
  return /[*?]/.test(pattern) ? 1 + literal : 10_000 + literal;
}

export function validateSamplingRule(input: SamplingRuleInput): string | null {
  const service = typeof input.service === 'string' ? input.service.trim() : '';
  if (!service) return 'Service is required (use * for every service)';
  if (service.length > 200) return 'Service pattern is too long';
  if (input.env !== undefined && (typeof input.env !== 'string' || input.env.length > 200)) return 'Environment must be text';
  if (input.operation !== undefined && input.operation !== null && (typeof input.operation !== 'string' || input.operation.length > 300)) return 'Operation must be text';
  if (typeof input.operation === 'string' && /[*?]/.test(input.operation)) return 'Operation must be an exact span name: tracers cannot match * or ? patterns';
  if (input.mode === 'fixed') {
    const r = input.sampleRate;
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0 || r > 1) return 'Sample rate must be between 0 and 1';
  } else if (input.mode === 'adaptive') {
    const t = input.targetTps;
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > MAX_TARGET_TPS) return `Target must be between 0 and ${MAX_TARGET_TPS} traces per second`;
    if (input.operation) return 'Adaptive rules apply to whole services; remove the operation';
  } else return 'Mode must be fixed or adaptive';
  if (input.priority !== undefined && (!Number.isInteger(input.priority) || Math.abs(input.priority) > 1_000_000)) return 'Priority must be a whole number';
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 500)) return 'Description is too long';
  return null;
}
