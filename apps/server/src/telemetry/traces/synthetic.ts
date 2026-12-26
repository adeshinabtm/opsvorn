// Synthetic ↔ APM correlation: HTTP, API, browser and mobile HTTP steps send a W3C traceparent whose parent-id is
// the id of a synthetic client span. After a result is stored, those spans are written here so the backend
// trace that continues the header hangs under the check's own span(s).
import type { Ctx } from '../../engine/context';
import type { CheckOutcome, SyntheticSpan } from '../../shared/types';
import type { SpanInput } from '../types';
import { SYNTHETICS_SERVICE, isSpanId, isTraceId, normalizePath } from './derive';
import { writeSpans } from './store';

export { SYNTHETICS_SERVICE };

export interface SyntheticMonitor {
  id: string;
  name: string;
  type: string;
}

/** scheme://host/path without credentials or query string (which may carry secrets). */
export function safeUrl(raw: string | undefined): { url: string; host: string; path: string } | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return { url: `${u.protocol}//${u.host}${u.pathname}`, host: u.host, path: u.pathname || '/' };
  } catch {
    return null;
  }
}

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT']);

/** Network steps (TCP, TLS, DNS, ping) report their protocol where HTTP steps report a method. */
function networkProtocol(s: SyntheticSpan): string | null {
  const method = (s.method ?? 'GET').toUpperCase();
  return HTTP_METHODS.has(method) ? null : method.toLowerCase();
}

/** A network step's target (tcp://host:port, dns://name…) as host[:port][/path], without credentials or query. */
function networkTarget(raw: string | undefined): { target: string; host: string } | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return { target: `${u.host}${path}`.slice(0, 200), host: u.hostname.replace(/^\[|\]$/g, '') };
  } catch {
    return null;
  }
}

function clientResource(s: SyntheticSpan): string {
  const method = (s.method ?? 'GET').toUpperCase();
  if (networkProtocol(s)) {
    const t = networkTarget(s.url);
    return t ? `${method} ${t.target}` : method;
  }
  const u = safeUrl(s.url);
  return u ? `${method} ${u.host}${normalizePath(u.path)}` : method;
}

function requestAttributes(s: SyntheticSpan): Record<string, unknown> {
  const protocol = networkProtocol(s);
  if (protocol) {
    const t = networkTarget(s.url);
    return { 'network.protocol.name': protocol, ...(t ? { 'opsvorn.step.target': t.target, 'server.address': t.host } : {}) };
  }
  const u = safeUrl(s.url);
  return {
    'http.method': (s.method ?? 'GET').toUpperCase(),
    ...(u ? { 'http.url': u.url, 'server.address': u.host.replace(/:\d+$/, '') } : {}),
    ...(s.statusCode ? { 'http.status_code': s.statusCode } : {}),
  };
}

const validTiming = (s: SyntheticSpan) => isSpanId(s.spanId) && Number.isFinite(s.startUs) && s.startUs > 0 && Number.isFinite(s.durationUs) && s.durationUs >= 0;

/** The APM spans of one check result (empty when the outcome carries no synthetic trace). */
export function syntheticSpans(monitor: SyntheticMonitor, locationId: string, outcome: CheckOutcome): SpanInput[] {
  const trace = outcome.details?.trace;
  const traceId = outcome.traceId?.toLowerCase();
  if (!trace || !isTraceId(traceId) || !validTiming(trace)) return [];
  const down = outcome.status === 'down';
  const common = {
    'opsvorn.monitor.id': monitor.id,
    'opsvorn.monitor.name': monitor.name,
    'opsvorn.monitor.type': monitor.type,
    'opsvorn.location': locationId,
    'opsvorn.check.status': outcome.status,
    synthetic: true,
  };
  const assertions = outcome.details?.assertions;
  const base = {
    traceId,
    service: SYNTHETICS_SERVICE,
    env: null,
    host: locationId,
    version: null,
    resourceAttributes: { 'service.name': SYNTHETICS_SERVICE, 'telemetry.sdk.name': 'opsvorn' },
    events: [],
    links: [],
  } satisfies Partial<SpanInput>;

  if (!trace.steps) {
    return [
      {
        ...base,
        spanId: trace.spanId,
        parentSpanId: null,
        name: 'synthetics.http',
        resource: clientResource(trace),
        kind: 'client',
        startUs: trace.startUs,
        durationUs: trace.durationUs,
        status: down ? 'error' : 'ok',
        statusMessage: down ? outcome.message : null,
        attributes: {
          ...common,
          ...requestAttributes(trace),
          ...(assertions?.length ? { 'opsvorn.assertions': `${assertions.filter((a) => a.passed).length}/${assertions.length} passed` } : {}),
        },
      },
    ];
  }

  const steps = trace.steps.filter(validTiming);
  const browser = monitor.type === 'browser';
  const mobile = monitor.type === 'mobile';
  const kind = browser ? 'browser' : mobile ? 'mobile' : 'api';
  return [
    {
      ...base,
      spanId: trace.spanId,
      parentSpanId: null,
      name: `synthetics.${kind}`,
      resource: monitor.name.slice(0, 200) || (browser ? 'Browser test' : mobile ? 'Mobile app test' : 'API test'),
      kind: 'internal',
      startUs: trace.startUs,
      durationUs: trace.durationUs,
      status: down ? 'error' : 'ok',
      statusMessage: down ? outcome.message : null,
      attributes: { ...common, 'opsvorn.steps': steps.length },
    },
    ...steps.map(
      (s, i): SpanInput => ({
        ...base,
        spanId: s.spanId,
        parentSpanId: trace.spanId,
        name: `synthetics.${kind}.step`,
        resource: clientResource(s),
        kind: 'client',
        startUs: s.startUs,
        durationUs: s.durationUs,
        status: s.error ? 'error' : 'ok',
        statusMessage: s.error ?? null,
        attributes: { ...common, ...requestAttributes(s), 'opsvorn.step.name': s.name ?? `Step ${i + 1}`, 'opsvorn.step.index': i + 1 },
      }),
    ),
  ];
}

/**
 * Records the synthetic spans of a stored check result. Called fire-and-forget after the result
 * transaction commits; callers swallow the returned promise's rejection.
 */
export async function recordSyntheticTrace(ctx: Ctx, monitor: SyntheticMonitor, locationId: string, outcome: CheckOutcome): Promise<void> {
  if (!outcome.traceId || !outcome.details?.trace) return;
  const spans = syntheticSpans(monitor, locationId, outcome);
  if (spans.length) await writeSpans(ctx, spans);
}
