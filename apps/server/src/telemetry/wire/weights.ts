// Per-span sampling weights (adjusted counts). A span kept with probability p stands for 1/p spans;
// writeSpans scales trace metrics, dependency stats and error counts by SpanInput.weight, so request
// counts and error rates stay right when clients sample. Sources, in order of preference:
//   - Opsvorn SDKs: the span attribute `opsvorn.sample_rate` (kept on the span, so the trace view shows it);
//   - OpenTelemetry tracestate `ot=th:<hex>` (probability 1 - th/2^56) or the older `ot=p:<n>` (2^-n);
//   - Jaeger samplers: `sampler.type=probabilistic` with `sampler.param` (Jaeger clients), or the
//     `jaeger.sampler.type` / `jaeger.sampler.param` pair of OpenTelemetry Go's jaegerremote sampler;
//   - Datadog: `_sample_rate` × `_dd1.sr.rapre`, and the priority sampling rates when priority-0
//     traces were dropped before reaching Opsvorn (see datadogKeepRate).
// A span's own rate wins; spans without one take their trace's rate (the root's when the root is in
// the same batch), since Jaeger and Datadog only annotate the trace root.
import { MAX_SPAN_WEIGHT, type SamplingMechanism } from '../../shared/sampling';
import type { SpanInput } from '../types';

export interface SampleInfo {
  /** Probability in (0, 1] the span was kept with. */
  rate: number;
  mechanism: SamplingMechanism;
}

export const OPSVORN_SAMPLE_RATE_ATTR = 'opsvorn.sample_rate';

const TWO_56 = 2 ** 56;

/** A probability in (0, 1], or undefined. Accepts numbers, numeric strings and bigints. */
export function probability(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'bigint' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : undefined;
}

/** round(1 / rate), clamped to 1..10000 (1 for rates outside (0, 1]). */
export function weightForRate(rate: number): number {
  if (!(rate > 0 && rate <= 1)) return 1;
  return Math.min(MAX_SPAN_WEIGHT, Math.max(1, Math.round(1 / rate)));
}

/**
 * The sampling probability recorded in a W3C tracestate's `ot` member: `th:<1-14 hex digits>` is the
 * rejection threshold T (trailing zeros removed; probability = (2^56 - T) / 2^56), `p:<0-62>` the
 * older power-of-two encoding (probability 2^-p; 63 means "never" and is ignored).
 */
export function rateFromTraceState(traceState: string | null | undefined): number | undefined {
  if (!traceState) return undefined;
  for (const member of traceState.split(',')) {
    const eq = member.indexOf('=');
    if (eq < 0 || member.slice(0, eq).trim() !== 'ot') continue;
    let p: number | undefined;
    for (const field of member.slice(eq + 1).trim().split(';')) {
      const colon = field.indexOf(':');
      if (colon < 0) continue;
      const key = field.slice(0, colon);
      const value = field.slice(colon + 1);
      if (key === 'th' && /^[0-9a-f]{1,14}$/.test(value)) {
        const t = BigInt(`0x${value.padEnd(14, '0')}`);
        return Number((1n << 56n) - t) / TWO_56;
      }
      if (key === 'p' && /^\d{1,2}$/.test(value) && Number(value) <= 62) p = 2 ** -Number(value);
    }
    return p;
  }
  return undefined;
}

/**
 * The rate a Jaeger sampler recorded on a trace root: `sampler.type` / `sampler.param` (Jaeger
 * clients) or `jaeger.sampler.type` / `jaeger.sampler.param` (OpenTelemetry Go's jaegerremote).
 */
export function rateFromJaegerTags(attrs: Record<string, unknown>): number | undefined {
  for (const prefix of ['sampler.', 'jaeger.sampler.']) {
    if (attrs[`${prefix}type`] === 'probabilistic') return probability(attrs[`${prefix}param`]);
  }
  return undefined;
}

/** Sampling information on an OpenTelemetry (or Zipkin/Jaeger-converted) span. */
export function otelSampleInfo(attrs: Record<string, unknown>, traceState?: string | null): SampleInfo | undefined {
  const opsvorn = probability(attrs[OPSVORN_SAMPLE_RATE_ATTR]);
  if (opsvorn !== undefined) return { rate: opsvorn, mechanism: 'opsvorn' };
  const ot = rateFromTraceState(traceState);
  if (ot !== undefined) return { rate: ot, mechanism: 'otel' };
  const jaeger = rateFromJaegerTags(attrs);
  if (jaeger !== undefined) return { rate: jaeger, mechanism: 'jaeger' };
  return undefined;
}

export interface DatadogRateOptions {
  /** True when priority-0 traces were dropped before reaching Opsvorn (Datadog Agent forwarding). */
  droppedPriorityZero: boolean;
  /** The chunk's sampling priority, when known. */
  priority?: number | null;
}

/**
 * The probability a Datadog trace chunk reached Opsvorn, from its root span's metrics, as the Datadog
 * Agent weighs traces (pkg/trace/sampler: weight = 1 / (`_sample_rate` × `_dd1.sr.rapre`)). Priority
 * sampling rates (`_dd.rule_psr` × `_dd.limit_psr`, else `_dd.agent_psr`) only apply when priority-0
 * traces were dropped upstream; tracers talking to Opsvorn send every trace (`client_drop_p0s: false`),
 * so priority-0 traces are counted there themselves. Manually kept traces (priority 2) were not sampled.
 */
export function datadogKeepRate(metrics: Record<string, unknown>, opts: DatadogRateOptions): number | undefined {
  const client = probability(metrics._sample_rate) ?? 1;
  const pre = probability(metrics['_dd1.sr.rapre']) ?? 1;
  let prio = 1;
  if (opts.droppedPriorityZero && !(typeof opts.priority === 'number' && opts.priority >= 2)) {
    const rule = probability(metrics['_dd.rule_psr']);
    if (rule !== undefined) prio = rule * (probability(metrics['_dd.limit_psr']) ?? 1);
    else prio = probability(metrics['_dd.agent_psr']) ?? 1;
  }
  const rate = client * pre * prio;
  return rate < 1 ? rate : undefined;
}

/**
 * Sets weight and sampling on spans from their own sample information (same index), falling back to
 * their trace's: the root's when the root is in the batch, else the first span in the trace that has
 * one. Spans of unsampled traces are left untouched (weight 1).
 */
export function applySampleInfo(spans: SpanInput[], own: Array<SampleInfo | undefined>): void {
  const byTrace = new Map<string, { info: SampleInfo; root: boolean }>();
  spans.forEach((s, i) => {
    const info = own[i];
    if (!info) return;
    const root = !s.parentSpanId;
    const cur = byTrace.get(s.traceId);
    if (!cur || (root && !cur.root)) byTrace.set(s.traceId, { info, root });
  });
  if (!byTrace.size) return;
  spans.forEach((s, i) => {
    const info = own[i] ?? byTrace.get(s.traceId)?.info;
    if (!info) return;
    s.weight = weightForRate(info.rate);
    s.sampling = info.mechanism;
  });
}
