// Deterministic synthetic traffic for the insights tests: entry spans per minute with chosen error
// rates, latencies and versions, written through the real span store.
import type { Ctx } from '../src/engine/context';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { hexId, span } from './apm-fixtures';

export const MIN = 60_000;
export const HOUR = 3_600_000;

/** Small seeded PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let ids = 1_000_000;
const nextId = (len: number) => hexId(len, ++ids);

export interface Traffic {
  service: string;
  env?: string;
  route?: string;
  from: number;
  to: number;
  /** Entry spans per minute. */
  perMinute: number;
  /** Error probability (0–1) at t. Errors are spread evenly unless `noise` is set. */
  errorRate?: (t: number) => number;
  /** Duration at t, ms. */
  latencyMs?: (t: number, r: () => number) => number;
  version?: (t: number) => string | null;
  host?: (t: number, r: () => number) => string;
  /** Extra attributes; `error` tells whether the span failed. */
  attrs?: (t: number, error: boolean, r: () => number) => Record<string, unknown>;
  /**
   * Downstream client call made by each request (it fails with the request when `failsWith` is set).
   * `peer` is the client span's peer.service (the service name by default).
   */
  downstream?: { service: string; name: string; failsWith?: boolean; peer?: string };
  /** Draw errors at random (binomial noise) instead of spreading them evenly. */
  noise?: boolean;
  seed?: number;
  keep?: boolean;
  weight?: number;
}

/** Builds the spans of a traffic spec (entry span + optional downstream client and server spans). */
export function trafficSpans(t: Traffic): SpanInput[] {
  const r = rng(t.seed ?? 7);
  const out: SpanInput[] = [];
  let acc = 0;
  const route = t.route ?? '/api/orders';
  for (let minute = Math.floor(t.from / MIN) * MIN; minute < t.to; minute += MIN) {
    for (let i = 0; i < t.perMinute; i++) {
      const at = minute + Math.floor(((i + 0.5) * MIN) / t.perMinute);
      if (at < t.from || at >= t.to) continue;
      const p = t.errorRate?.(at) ?? 0;
      let error: boolean;
      if (t.noise) error = r() < p;
      else {
        acc += p;
        error = acc >= 1;
        if (error) acc -= 1;
      }
      const durationMs = t.latencyMs?.(at, r) ?? 40 + 20 * r();
      const traceId = nextId(32);
      const rootId = nextId(16);
      const version = t.version?.(at) ?? null;
      out.push(
        span({
          traceId,
          spanId: rootId,
          service: t.service,
          env: t.env ?? 'prod',
          name: `GET ${route}`,
          kind: 'server',
          startUs: at * 1000,
          durationUs: Math.round(durationMs * 1000),
          status: error ? 'error' : 'ok',
          statusMessage: error ? 'request failed' : null,
          host: t.host?.(at, r) ?? `${t.service}-host-${1 + Math.floor(r() * 3)}`,
          version,
          attributes: { 'http.method': 'GET', 'http.route': route, 'http.status_code': error ? 500 : 200, ...(t.attrs?.(at, error, r) ?? {}) },
        }),
      );
      if (t.downstream) {
        const failed = error && !!t.downstream.failsWith;
        const clientId = nextId(16);
        out.push(
          span({
            traceId,
            spanId: clientId,
            parentSpanId: rootId,
            service: t.service,
            env: t.env ?? 'prod',
            name: t.downstream.name,
            kind: 'client',
            startUs: at * 1000 + 1000,
            durationUs: Math.round(durationMs * 600),
            status: failed ? 'error' : 'ok',
            version,
            attributes: { 'peer.service': t.downstream.peer ?? t.downstream.service, 'http.method': 'POST', 'http.url': `http://${t.downstream.service}/charge`, 'http.status_code': failed ? 503 : 200 },
          }),
          span({
            traceId,
            spanId: nextId(16),
            parentSpanId: clientId,
            service: t.downstream.service,
            env: t.env ?? 'prod',
            name: 'POST /charge',
            kind: 'server',
            startUs: at * 1000 + 2000,
            durationUs: Math.round(durationMs * 500),
            status: failed ? 'error' : 'ok',
            statusMessage: failed ? 'upstream provider timeout' : null,
            attributes: { 'http.method': 'POST', 'http.route': '/charge', 'http.status_code': failed ? 503 : 200 },
          }),
        );
      }
    }
  }
  return out;
}

/** Writes a traffic spec through the span store, in batches. */
export async function writeTraffic(ctx: Ctx, t: Traffic): Promise<number> {
  const spans = trafficSpans(t);
  for (let i = 0; i < spans.length; i += 2000) {
    const res = await writeSpans(ctx, spans.slice(i, i + 2000), { keep: t.keep ?? false, weight: t.weight ?? 1 });
    if (res.rejected) throw new Error(`rejected spans: ${res.errors?.join('; ')}`);
  }
  return spans.length;
}

/** A detection "now" aligned so windows are whole 2-minute buckets ending at `end`. */
export function alignedNow(end: number): number {
  return Math.floor(end / (2 * MIN)) * 2 * MIN + 30_000;
}
