import { asc, eq } from 'drizzle-orm';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { ingestKeys, scrapeTargets, users } from '../db/schema';
import { errorMessage, HttpError, notFound } from '../lib/util';
import {
  INTAKE_SOURCES,
  TELEMETRY_SIGNALS,
  type CreatedIngestKey,
  type IngestKey,
  type IntakeEndpoints,
  type IntakeSetup,
  type IntakeSource,
  type RetentionResponse,
  SCRAPE_LIMITS,
  type ScrapePreview,
  type ScrapeStatus,
  type ScrapeTarget,
  type SourceSummary,
  type UsagePoint,
  type UsageResponse,
  type UsageSeries,
  type UsageTotals,
} from '../shared/intake';
import { DEFAULT_TELEMETRY_RETENTION, type TelemetrySignal } from '../shared/telemetry';
import {
  decodeBody,
  decodeSnappyProtobuf,
  intakeLimits,
  isJsonType,
  isProtobufType,
  looksLikeJson,
  mediaType,
  parseJsonBody,
  registerRawBodies,
  unsupportedType,
} from '../telemetry/intake/body';
import { normalizeOrigins } from '../telemetry/analytics/sources';
import { applyCors, browserOrigins, preflight, serverOrigins, setBrowserOrigins } from '../telemetry/intake/cors';
import {
  type DatadogLogDefaults,
  decodeSeriesV2Proto,
  decodeSketches,
  parseCheckRuns,
  parseDatadogLogs,
  parseDistributionPoints,
  parseSeriesV1,
  parseSeriesV2Json,
} from '../telemetry/intake/datadog';
import { cumulativeTracker, type Delivery, deliver } from '../telemetry/intake/deliver';
import { authenticateIntake, extractIntakeKey, generateIngestKey, invalidateIngestKey } from '../telemetry/intake/keys';
import { convertLoki, decodeLokiProto, type LokiPush, parseLokiJson } from '../telemetry/intake/loki';
import { type Converted, convertLogs, convertMetrics, convertSpans } from '../telemetry/intake/otlp-convert';
import { decodeLogsJson, decodeMetricsJson, decodeTracesJson } from '../telemetry/intake/otlp-json';
import { countDataPoints } from '../telemetry/intake/otlp-model';
import { decodeLogsProto, decodeMetricsProto, decodeTracesProto, encodeExportResponse, encodeRpcStatus } from '../telemetry/intake/otlp-proto';
import { ProtoError } from '../telemetry/intake/protobuf';
import { convertWriteRequest, decodeWriteRequest, rememberFamilies, remoteWriteFamilies } from '../telemetry/intake/remote-write';
import { previewScrape, scrapeScheduler, type ScrapeTargetRow } from '../telemetry/intake/scrape';
import { HeaderSecretError, maskHeaders, openHeaders, storeHeaders } from '../telemetry/intake/secrets';
import { statsdConfig } from '../telemetry/intake/statsd-config';
import { querySourceUsage, queryUsage, usageMeter } from '../telemetry/intake/usage';
import { convertZipkinSpans, decodeZipkinProto, parseZipkinJson } from '../telemetry/intake/zipkin';
import { intakeListeners } from '../telemetry/intake/listeners';
// Mounts /profiling/v1/input on the APM agent port and under /datadog/:apiKey.
import '../telemetry/profiling/agent-route';
import { registerProfilingIntake } from '../telemetry/profiling/intake';
import { forgetProfileRetention } from '../telemetry/profiling/store';
import { looksLikeDatadogSpans, parseDatadogSpans } from '../telemetry/mobile/ddspans';
import { getTelemetryRetention, setTelemetryRetention, TELEMETRY_RETENTION_LIMITS } from '../telemetry/retention';
import type { SpanInput } from '../telemetry/types';
import { recordAgentHeartbeats } from '../telemetry/wire/host-metadata';
import { audit, parse, pid, type Routes, zId } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Bucket sizes (hours) for usage charts: the smallest giving at most ~125 buckets is used. */
const USAGE_STEPS_H = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 168];

export const INTAKE_ENDPOINTS: IntakeEndpoints = {
  otlpTraces: '/v1/traces',
  otlpMetrics: '/v1/metrics',
  otlpLogs: '/v1/logs',
  datadogSeriesV1: '/api/v1/series',
  datadogSeriesV2: '/api/v2/series',
  datadogLogs: '/api/v2/logs',
  datadogValidate: '/api/v1/validate',
  prometheusRemoteWrite: '/api/v1/prom/write',
  loki: '/loki/api/v1/push',
  zipkin: '/api/v2/spans',
};

const OTLP_PATHS = new Set(['/v1/traces', '/v1/metrics', '/v1/logs']);
/** Endpoints browser SDKs post to directly (CORS preflight routes). */
const BROWSER_PATHS = ['/v1/traces', '/v1/metrics', '/v1/logs', '/api/v2/logs', '/api/v2/spans', '/zipkin/api/v2/spans'];

/** google.rpc.Code for an HTTP status (OTLP error responses carry a Status message). */
function grpcCode(status: number): number {
  if (status === 400 || status === 415) return 3; // INVALID_ARGUMENT
  if (status === 401) return 16; // UNAUTHENTICATED
  if (status === 403) return 7; // PERMISSION_DENIED
  if (status === 404) return 5; // NOT_FOUND
  if (status === 413 || status === 429) return 8; // RESOURCE_EXHAUSTED
  if (status === 503 || status === 502) return 14; // UNAVAILABLE
  return 13; // INTERNAL
}

type OtlpFormat = 'proto' | 'json';

/** RUM client tokens (`vrc_…`, see api/mobile.ts) on Datadog's default log and trace paths. */
const CLIENT_TOKEN_PREFIX = 'vrc_';
const CLIENT_TOKEN_ROUTES: Record<string, string> = { '/api/v2/logs': '/api/v2/rum/logs', '/api/v2/spans': '/api/v2/rum/spans' };

/**
 * Telemetry intake endpoints, mounted at the root (not under /api/v1) so standard clients work
 * unchanged: OTLP/HTTP (/v1/traces, /v1/metrics, /v1/logs), Datadog-compatible
 * (/api/v1/series, /api/v2/series, /api/v2/logs), Prometheus remote write, Loki, Zipkin…
 * Authenticated with ingest keys, not sessions. Owned by the intake area.
 */
export const intakeRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  const fromServer = serverOrigins();
  const allowedOrigins = async (req: FastifyRequest) => (req.headers.origin ? [...fromServer, ...(await browserOrigins(ctx))] : fromServer);
  const formats = new WeakMap<FastifyRequest, OtlpFormat>();
  const body = { bodyLimit: limits.maxBodyBytes };

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req, reply) => {
    applyCors(await allowedOrigins(req), req, reply);
    if (req.method === 'OPTIONS') return;
    // Datadog SDKs send logs and traces with the app's client token to these default paths; the
    // mobile intake owns client tokens (per-app rate limits and allowed origins), so send them there.
    const clientRoute = CLIENT_TOKEN_ROUTES[req.routeOptions.url ?? ''];
    if (clientRoute && extractIntakeKey(req)?.startsWith(CLIENT_TOKEN_PREFIX)) {
      const at = req.url.indexOf('?');
      return reply.code(307).header('location', clientRoute + (at >= 0 ? req.url.slice(at) : '')).send();
    }
    await authenticateIntake(ctx, req);
  });

  app.addHook('onClose', async () => {
    await usageMeter(ctx)
      .close()
      .catch((err: unknown) => ctx.log.warn(`intake: final usage flush failed: ${errorMessage(err)}`));
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') message = `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB`;
    else if (err instanceof ProtoError) {
      status = 400;
      message = `Invalid protobuf payload: ${err.message}`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The URL may carry an API key (query parameter or legacy path): log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    if (OTLP_PATHS.has(req.routeOptions.url ?? '')) {
      const format = formats.get(req) ?? (isProtobufType(mediaType(req)) ? 'proto' : 'json');
      if (format === 'proto') return reply.code(status).type('application/x-protobuf').send(encodeRpcStatus(grpcCode(status), message));
      return reply.code(status).send({ code: grpcCode(status), message, error: message });
    }
    return reply.code(status).send({ error: message });
  });

  for (const path of BROWSER_PATHS) app.options(path, async (req, reply) => preflight(await allowedOrigins(req), req, reply));

  // ------------------------------------------------------------ OTLP/HTTP

  /** Decodes the body and picks the OTLP encoding from Content-Type (sniffed when absent). */
  async function otlpBody(req: FastifyRequest): Promise<{ buffer: Buffer; format: OtlpFormat }> {
    const mt = mediaType(req);
    let format: OtlpFormat | null = isProtobufType(mt) ? 'proto' : isJsonType(mt) ? 'json' : null;
    if (format) formats.set(req, format);
    else if (mt) throw unsupportedType(mt, 'application/x-protobuf or application/json');
    const { buffer } = await decodeBody(req, limits);
    if (!format) {
      format = looksLikeJson(buffer) ? 'json' : 'proto';
      formats.set(req, format);
    }
    return { buffer, format };
  }

  function otlpReply(reply: FastifyReply, format: OtlpFormat, field: 'rejectedSpans' | 'rejectedLogRecords' | 'rejectedDataPoints', d: Delivery) {
    const message = d.rejected > 0 ? d.errors.join('; ') : '';
    if (format === 'proto') return reply.code(200).type('application/x-protobuf').send(encodeExportResponse(d.rejected, message));
    if (!d.rejected) return reply.code(200).send({});
    return reply.code(200).send({ partialSuccess: { [field]: d.rejected, errorMessage: message } });
  }

  app.post('/v1/traces', body, async (req, reply) => {
    const { buffer, format } = await otlpBody(req);
    const groups = format === 'proto' ? decodeTracesProto(buffer) : decodeTracesJson(parseJsonBody(buffer));
    const d = await deliver(ctx, 'spans', 'otlp', convertSpans(groups), buffer.length);
    return otlpReply(reply, format, 'rejectedSpans', d);
  });

  app.post('/v1/logs', body, async (req, reply) => {
    const { buffer, format } = await otlpBody(req);
    const groups = format === 'proto' ? decodeLogsProto(buffer) : decodeLogsJson(parseJsonBody(buffer));
    const d = await deliver(ctx, 'logs', 'otlp', convertLogs(groups), buffer.length);
    return otlpReply(reply, format, 'rejectedLogRecords', d);
  });

  app.post('/v1/metrics', body, async (req, reply) => {
    const { buffer, format } = await otlpBody(req);
    const groups = format === 'proto' ? decodeMetricsProto(buffer) : decodeMetricsJson(parseJsonBody(buffer));
    const tracker = cumulativeTracker(ctx);
    const { result: converted, undo } = tracker.record(() => convertMetrics(groups, tracker));
    const d = await deliver(ctx, 'metrics', 'otlp', { ...converted, undo }, buffer.length, countDataPoints(groups));
    return otlpReply(reply, format, 'rejectedDataPoints', d);
  });

  // ------------------------------------------------------------ Datadog-compatible

  /** `status` with `payload` (or an empty body); 400 when nothing in the payload was usable. */
  function acceptReply(reply: FastifyReply, d: Delivery, invalid: number, status: number, payload?: object) {
    if (d.received > 0 && invalid >= d.received) {
      const error = d.errors.join('; ') || 'No valid data in payload';
      return reply.code(400).send({ error, errors: d.errors.length ? d.errors : [error] });
    }
    return payload ? reply.code(status).send(payload) : reply.code(status).send();
  }

  /** 202 `{}` like Datadog. */
  const datadogReply = (reply: FastifyReply, d: Delivery, invalid: number, status = 202) => acceptReply(reply, d, invalid, status, {});

  async function jsonBody(req: FastifyRequest): Promise<{ json: unknown; bytes: number }> {
    const mt = mediaType(req);
    if (isProtobufType(mt) && mt !== 'application/octet-stream') throw unsupportedType(mt, 'application/json');
    const { buffer } = await decodeBody(req, limits);
    return { json: parseJsonBody(buffer), bytes: buffer.length };
  }

  app.get('/api/v1/validate', async () => ({ valid: true }));

  app.post('/api/v1/series', body, async (req, reply) => {
    const { json, bytes } = await jsonBody(req);
    const c = parseSeriesV1(json);
    return datadogReply(reply, await deliver(ctx, 'metrics', 'datadog', c, bytes), c.invalid);
  });

  app.post('/api/v2/series', body, async (req, reply) => {
    const mt = mediaType(req);
    const { buffer } = await decodeBody(req, limits);
    const proto = mt === 'application/x-protobuf' || mt === 'application/protobuf' || (!isJsonType(mt) && buffer.length > 0 && !looksLikeJson(buffer));
    const c = proto ? decodeSeriesV2Proto(buffer) : parseSeriesV2Json(parseJsonBody(buffer));
    return datadogReply(reply, await deliver(ctx, 'metrics', 'datadog', c, buffer.length), c.invalid);
  });

  app.post('/api/beta/sketches', body, async (req, reply) => {
    const { buffer } = await decodeBody(req, limits);
    const c = decodeSketches(buffer);
    return datadogReply(reply, await deliver(ctx, 'metrics', 'datadog', c, buffer.length), c.invalid);
  });

  app.post('/api/v1/distribution_points', body, async (req, reply) => {
    const { json, bytes } = await jsonBody(req);
    const c = parseDistributionPoints(json);
    return datadogReply(reply, await deliver(ctx, 'metrics', 'datadog', c, bytes), c.invalid);
  });

  app.post('/api/v1/check_run', body, async (req, reply) => {
    const { json, bytes } = await jsonBody(req);
    const c = parseCheckRuns(json);
    const delivery = await deliver(ctx, 'metrics', 'datadog', c, bytes);
    await recordAgentHeartbeats(ctx, json);
    return datadogReply(reply, delivery, c.invalid);
  });

  // Datadog Agent metadata (/intake, /api/v1/metadata, /api/v2/host_metadata): see api/wire-intake.ts.

  async function datadogLogs(req: FastifyRequest, reply: FastifyReply, status: number) {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const defaults: DatadogLogDefaults = { ddsource: str(q.ddsource), ddtags: str(q.ddtags), service: str(q.service), hostname: str(q.hostname) };
    const mt = mediaType(req);
    if (isProtobufType(mt) && mt !== 'application/octet-stream') throw unsupportedType(mt, 'application/json, application/x-ndjson or text/plain');
    const { buffer } = await decodeBody(req, limits);
    const c = parseDatadogLogs(buffer, mt, defaults);
    return datadogReply(reply, await deliver(ctx, 'logs', 'datadog', c, buffer.length), c.invalid, status);
  }

  app.post('/api/v2/logs', body, (req, reply) => datadogLogs(req, reply, 202));
  // Legacy HTTP log intake (key in the path or a header).
  app.post('/v1/input', body, (req, reply) => datadogLogs(req, reply, 200));
  app.post('/v1/input/:apiKey', body, (req, reply) => datadogLogs(req, reply, 200));

  // ------------------------------------------------------------ Zipkin v2

  async function zipkinSpans(req: FastifyRequest, reply: FastifyReply) {
    const mt = mediaType(req);
    if (mt && !isJsonType(mt) && !isProtobufType(mt) && mt !== 'text/plain') {
      throw unsupportedType(mt, 'application/json (Zipkin v2 JSON) or application/x-protobuf (Zipkin proto3); Thrift is not supported');
    }
    const { buffer } = await decodeBody(req, limits);
    const proto = isProtobufType(mt) ? !(mt === 'application/octet-stream' && looksLikeJson(buffer)) : !isJsonType(mt) && buffer.length > 0 && !looksLikeJson(buffer);
    if (!proto && looksLikeDatadogSpans(buffer)) {
      // Datadog mobile SDK traces share this path: newline-delimited {"spans":[…],"env":…} envelopes.
      const q = (req.query ?? {}) as Record<string, unknown>;
      const dd = parseDatadogSpans(buffer, { source: typeof q.ddsource === 'string' ? q.ddsource : null, tags: typeof q.ddtags === 'string' ? q.ddtags : null });
      return datadogReply(reply, await deliver(ctx, 'spans', 'datadog', dd, buffer.length), dd.invalid);
    }
    let c: Converted<SpanInput>;
    if (proto) c = convertZipkinSpans(decodeZipkinProto(buffer));
    else {
      const parsed = parseZipkinJson(parseJsonBody(buffer));
      c = convertZipkinSpans(parsed.spans, parsed);
    }
    return acceptReply(reply, await deliver(ctx, 'spans', 'zipkin', c, buffer.length), c.invalid, 202);
  }

  app.post('/api/v2/spans', body, zipkinSpans);
  app.post('/zipkin/api/v2/spans', body, zipkinSpans);

  // ------------------------------------------------------------ Loki push

  app.post('/loki/api/v1/push', body, async (req, reply) => {
    const mt = mediaType(req);
    const decoded = await decodeBody(req, limits);
    let push: LokiPush;
    let bytes = decoded.buffer.length;
    if (isJsonType(mt) || (!mt && looksLikeJson(decoded.buffer))) push = parseLokiJson(parseJsonBody(decoded.buffer));
    else if (!mt || isProtobufType(mt)) ({ value: push, bytes } = decodeSnappyProtobuf(decoded, limits, decodeLokiProto));
    else throw unsupportedType(mt, 'application/x-protobuf (snappy-compressed PushRequest) or application/json');
    const c = convertLoki(push);
    return acceptReply(reply, await deliver(ctx, 'logs', 'loki', c, bytes), c.invalid, 204);
  });

  // ------------------------------------------------------------ Prometheus remote write 1.0

  async function remoteWrite(req: FastifyRequest, reply: FastifyReply) {
    if (/proto\s*=\s*"?io\.prometheus\.write\.v2\.request/i.test(String(req.headers['content-type'] ?? ''))) {
      throw new HttpError(415, 'Remote write 2.0 (io.prometheus.write.v2.Request) is not supported; send remote write 1.0 (prometheus.WriteRequest)');
    }
    const mt = mediaType(req);
    if (mt && !isProtobufType(mt)) throw unsupportedType(mt, 'application/x-protobuf (a snappy-compressed prometheus.WriteRequest)');
    const { value, bytes } = decodeSnappyProtobuf(await decodeBody(req, limits), limits, decodeWriteRequest);
    const families = remoteWriteFamilies(ctx);
    rememberFamilies(families, value.metadata);
    const tracker = cumulativeTracker(ctx);
    const { result: c, undo } = tracker.record(() => convertWriteRequest(value, { tracker, families, now: Date.now() }));
    return acceptReply(reply, await deliver(ctx, 'metrics', 'prometheus', { ...c, undo }, bytes, c.points), c.invalid, 204);
  }

  app.post('/api/v1/prom/write', body, remoteWrite);
  app.post('/prometheus/api/v1/write', body, remoteWrite);

  // ------------------------------------------------------------ profiles (Datadog, Pyroscope, native)

  registerProfilingIntake(app, ctx, limits, body);
};

// ================================================================ admin API (/api/v1)

const zName = z.string().trim().min(1, 'Name is required').max(100);

const keyColumns = {
  id: ingestKeys.id,
  name: ingestKeys.name,
  prefix: ingestKeys.prefix,
  createdById: ingestKeys.createdBy,
  createdByName: users.name,
  lastUsedAt: ingestKeys.lastUsedAt,
  createdAt: ingestKeys.createdAt,
};

type KeyRow = { id: string; name: string; prefix: string; createdById: string | null; createdByName: string | null; lastUsedAt: Date | null; createdAt: Date };

function toIngestKey(r: KeyRow): IngestKey {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    createdBy: r.createdById ? { id: r.createdById, name: r.createdByName ?? 'Unknown' } : null,
    lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  };
}

/** Epoch milliseconds or an ISO date from a query parameter. */
function timeParam(raw: unknown, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const s = String(raw).trim();
  const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  if (!Number.isFinite(n)) throw new HttpError(400, `Invalid "${name}" time`);
  return n;
}

const emptyTotals = (): UsageTotals => ({ count: 0, bytes: 0, rejected: 0 });

function addTotals(into: UsageTotals, r: UsageTotals): void {
  into.count += r.count;
  into.bytes += r.bytes;
  into.rejected += r.rejected;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toScrapeTarget(r: ScrapeTargetRow): ScrapeTarget {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    enabled: r.enabled,
    intervalSeconds: r.intervalSeconds,
    timeoutMs: r.timeoutMs,
    tags: r.tags,
    headers: maskHeaders(r.headers),
    metricPrefix: r.metricPrefix,
    nextScrapeAt: iso(r.nextScrapeAt),
    lastScrapeAt: iso(r.lastScrapeAt),
    lastStatus: r.lastStatus === 'ok' || r.lastStatus === 'error' ? (r.lastStatus as ScrapeStatus) : null,
    lastError: r.lastError,
    lastDurationMs: r.lastDurationMs,
    lastSampleCount: r.lastSampleCount,
    createdAt: r.createdAt.toISOString(),
  };
}

const HOP_HEADERS = new Set(['connection', 'content-length', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

const zScrapeTarget = z.object({
  name: zName,
  url: z.string().trim().min(1, 'URL is required').max(2000).refine(isHttpUrl, 'Enter an http:// or https:// URL'),
  enabled: z.boolean(),
  intervalSeconds: z.number().int().min(SCRAPE_LIMITS.intervalSeconds[0]).max(SCRAPE_LIMITS.intervalSeconds[1]),
  timeoutMs: z.number().int().min(SCRAPE_LIMITS.timeoutMs[0]).max(SCRAPE_LIMITS.timeoutMs[1]),
  tags: z
    .record(z.string().trim().min(1, 'Tag names cannot be empty').max(100), z.string().max(250))
    .refine((o) => Object.keys(o).length <= 50, 'At most 50 tags'),
  headers: z
    .record(z.string().trim().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/, 'Invalid header name'), z.string().max(8000).regex(/^[^\r\n\0]*$/, 'Header values cannot contain line breaks'))
    .refine((o) => Object.keys(o).length <= 20, 'At most 20 headers')
    .refine((o) => !Object.keys(o).some((k) => HOP_HEADERS.has(k.toLowerCase())), 'Connection-level headers (Connection, Content-Length…) cannot be set'),
  metricPrefix: z
    .string()
    .trim()
    .max(100)
    .regex(/^(?:[a-zA-Z_:][a-zA-Z0-9_:.]*)?$/, 'The prefix may contain letters, digits, "_", ":" and "." and cannot start with a digit')
    .nullable()
    .transform((v) => v || null),
});
const zScrapeCreate = zScrapeTarget.partial().required({ name: true, url: true });
const zScrapeTest = zScrapeTarget.partial().required({ url: true }).extend({ id: zId.optional() });

/** Moves `user:password@` credentials from a URL into an Authorization header (unless one is set). */
function splitUrlCredentials(rawUrl: string, headers: Record<string, string>): { url: string; headers: Record<string, string> } {
  const u = new URL(rawUrl);
  if (!u.username && !u.password) return { url: rawUrl, headers };
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  u.username = '';
  u.password = '';
  const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
  return { url: u.toString(), headers: hasAuth ? headers : { ...headers, Authorization: `Basic ${auth}` } };
}

/** Ingest keys, Prometheus scrape targets, retention and usage under /api/v1. Owned by the intake area. */
export const intakeAdminRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ ingest keys

  async function loadKey(id: string): Promise<KeyRow | undefined> {
    const [row] = await ctx.db.select(keyColumns).from(ingestKeys).leftJoin(users, eq(users.id, ingestKeys.createdBy)).where(eq(ingestKeys.id, id));
    return row;
  }

  app.get('/ingest-keys', admin, async () => {
    const list = await ctx.db.select(keyColumns).from(ingestKeys).leftJoin(users, eq(users.id, ingestKeys.createdBy)).orderBy(asc(ingestKeys.createdAt));
    return list.map(toIngestKey);
  });

  app.post('/ingest-keys', admin, async (req): Promise<CreatedIngestKey> => {
    const { name } = parse(z.object({ name: zName }), req.body);
    const { token, prefix, hash } = generateIngestKey();
    const [row] = await ctx.db.insert(ingestKeys).values({ name, prefix, keyHash: hash, createdBy: req.user!.id }).returning({ id: ingestKeys.id });
    await audit(ctx, req, 'create', 'ingest_key', row!.id, { name });
    return { key: toIngestKey((await loadKey(row!.id))!), token };
  });

  app.patch('/ingest-keys/:id', admin, async (req) => {
    const id = pid(req);
    const { name } = parse(z.object({ name: zName }), req.body);
    const [row] = await ctx.db.update(ingestKeys).set({ name }).where(eq(ingestKeys.id, id)).returning({ keyHash: ingestKeys.keyHash });
    if (!row) throw notFound('Ingest key');
    invalidateIngestKey(ctx, row.keyHash);
    await audit(ctx, req, 'update', 'ingest_key', id, { name });
    return toIngestKey((await loadKey(id))!);
  });

  app.delete('/ingest-keys/:id', admin, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(ingestKeys).where(eq(ingestKeys.id, id)).returning({ name: ingestKeys.name, keyHash: ingestKeys.keyHash });
    if (!row) throw notFound('Ingest key');
    invalidateIngestKey(ctx, row.keyHash);
    await audit(ctx, req, 'delete', 'ingest_key', id, { name: row.name });
    return { ok: true };
  });

  // ------------------------------------------------------------ scrape targets

  async function loadTarget(id: string): Promise<ScrapeTargetRow> {
    const [row] = await ctx.db.select().from(scrapeTargets).where(eq(scrapeTargets.id, id));
    if (!row) throw notFound('Scrape target');
    return row;
  }

  /** The timeout never exceeds the interval (like Prometheus' scrape_timeout ≤ scrape_interval). */
  const clampTimeout = (timeoutMs: number, intervalSeconds: number) => Math.max(SCRAPE_LIMITS.timeoutMs[0], Math.min(timeoutMs, intervalSeconds * 1000));

  app.get('/telemetry/scrape-targets', viewer, async () => {
    const list = await ctx.db.select().from(scrapeTargets).orderBy(asc(scrapeTargets.name), asc(scrapeTargets.createdAt));
    return list.map(toScrapeTarget);
  });

  app.get('/telemetry/scrape-targets/:id', viewer, async (req) => toScrapeTarget(await loadTarget(pid(req))));

  app.post('/telemetry/scrape-targets', admin, async (req) => {
    const input = parse(zScrapeCreate, req.body);
    const { url, headers } = splitUrlCredentials(input.url, input.headers ?? {});
    const intervalSeconds = input.intervalSeconds ?? 30;
    const [row] = await ctx.db
      .insert(scrapeTargets)
      .values({
        name: input.name,
        url,
        enabled: input.enabled ?? true,
        intervalSeconds,
        timeoutMs: clampTimeout(input.timeoutMs ?? 10_000, intervalSeconds),
        tags: input.tags ?? {},
        headers: storeHeaders(ctx.secret, headers),
        metricPrefix: input.metricPrefix ?? null,
        nextScrapeAt: new Date(),
      })
      .returning();
    await audit(ctx, req, 'create', 'scrape_target', row!.id, { name: row!.name, url: row!.url });
    return toScrapeTarget(row!);
  });

  app.patch('/telemetry/scrape-targets/:id', admin, async (req) => {
    const prev = await loadTarget(pid(req));
    const input = parse(zScrapeTarget.partial(), req.body);
    const split = input.url !== undefined ? splitUrlCredentials(input.url, input.headers ?? maskHeaders(prev.headers)) : null;
    const headersIn = split && split.url !== input.url ? split.headers : input.headers;
    const intervalSeconds = input.intervalSeconds ?? prev.intervalSeconds;
    const next = {
      name: input.name ?? prev.name,
      url: split?.url ?? prev.url,
      enabled: input.enabled ?? prev.enabled,
      intervalSeconds,
      timeoutMs: clampTimeout(input.timeoutMs ?? prev.timeoutMs, intervalSeconds),
      tags: input.tags ?? prev.tags,
      headers: headersIn !== undefined ? storeHeaders(ctx.secret, headersIn, prev.headers) : prev.headers,
      metricPrefix: input.metricPrefix !== undefined ? input.metricPrefix : prev.metricPrefix,
    };
    const changed = (Object.keys(next) as Array<keyof typeof next>).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]));
    // Scrape right away so the effect of the change shows up immediately.
    const [row] = await ctx.db
      .update(scrapeTargets)
      .set({ ...next, nextScrapeAt: new Date() })
      .where(eq(scrapeTargets.id, prev.id))
      .returning();
    if (!row) throw notFound('Scrape target');
    if (changed.length) await audit(ctx, req, 'update', 'scrape_target', row.id, { name: row.name, changed });
    return toScrapeTarget(row);
  });

  app.delete('/telemetry/scrape-targets/:id', admin, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(scrapeTargets).where(eq(scrapeTargets.id, id)).returning({ name: scrapeTargets.name, url: scrapeTargets.url });
    if (!row) throw notFound('Scrape target');
    await audit(ctx, req, 'delete', 'scrape_target', id, { name: row.name, url: row.url });
    return { ok: true };
  });

  // Fetches and parses once without storing anything; `id` reuses a saved target's masked headers.
  app.post('/telemetry/scrape-targets/test', admin, async (req): Promise<ScrapePreview> => {
    const input = parse(zScrapeTest, req.body);
    const prev = input.id ? await loadTarget(input.id) : null;
    const { url, headers } = splitUrlCredentials(input.url, input.headers ?? (prev ? maskHeaders(prev.headers) : {}));
    const intervalSeconds = input.intervalSeconds ?? prev?.intervalSeconds ?? 30;
    let opened: Record<string, string>;
    try {
      opened = openHeaders(ctx.secret, storeHeaders(ctx.secret, headers, prev?.headers));
    } catch (err) {
      if (err instanceof HeaderSecretError) throw new HttpError(400, err.message);
      throw err;
    }
    return previewScrape({ url, headers: opened, timeoutMs: clampTimeout(input.timeoutMs ?? prev?.timeoutMs ?? 10_000, intervalSeconds) });
  });

  app.post('/telemetry/scrape-targets/:id/scrape', responder, async (req) => {
    const row = await loadTarget(pid(req));
    await scrapeScheduler(ctx).run(row);
    return toScrapeTarget(await loadTarget(row.id));
  });

  // ------------------------------------------------------------ usage

  app.get('/telemetry/usage', viewer, async (req): Promise<UsageResponse> => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const now = Date.now();
    const to = Math.min(timeParam(q.to, 'to') ?? now, now + HOUR);
    let from = timeParam(q.from, 'from') ?? to - 7 * DAY;
    if (from >= to) throw new HttpError(400, '"from" must be before "to"');
    from = Math.max(from, to - 400 * DAY);
    const span = to - from;
    const requested = Number(q.step);
    const auto = (USAGE_STEPS_H.find((h) => span / (h * HOUR) <= 125) ?? Math.ceil(span / 125 / DAY) * 24) * HOUR;
    const step = Math.max(HOUR, Number.isFinite(requested) && requested > 0 ? Math.ceil(requested / HOUR) * HOUR : auto, Math.ceil(span / 1000 / HOUR) * HOUR);
    const start = Math.floor(from / step) * step;

    await usageMeter(ctx)
      .flush()
      .catch(() => undefined);
    const rows = await queryUsage(ctx, start, to, step);

    const times: number[] = [];
    for (let t = start; t < to; t += step) times.push(t);
    const index = new Map(times.map((t, i) => [t, i]));
    const series = <K extends string>(key: K): UsageSeries<K> => ({ key, ...emptyTotals(), points: times.map((t) => ({ t, ...emptyTotals() })) });
    const bySignal = new Map(TELEMETRY_SIGNALS.map((s) => [s, series(s)]));
    const bySource = new Map<IntakeSource, UsageSeries<IntakeSource> & { signals: TelemetrySignal[] }>();
    const totals = emptyTotals();
    for (const r of rows) {
      const i = index.get(r.t);
      if (i === undefined) continue;
      let src = bySource.get(r.source);
      if (!src) {
        src = { ...series(r.source), signals: [] };
        bySource.set(r.source, src);
      }
      if (!src.signals.includes(r.signal)) src.signals.push(r.signal);
      for (const s of [bySignal.get(r.signal), src]) {
        if (!s) continue;
        addTotals(s, r);
        addTotals(s.points[i] as UsagePoint, r);
      }
      addTotals(totals, r);
    }
    return {
      from: start,
      to,
      step,
      totals,
      bySignal: [...bySignal.values()],
      bySource: [...bySource.values()]
        .map((src) => ({ ...src, signals: src.signals.sort((a, b) => TELEMETRY_SIGNALS.indexOf(a) - TELEMETRY_SIGNALS.indexOf(b)) }))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)),
    };
  });

  app.get('/telemetry/sources', viewer, async (): Promise<SourceSummary[]> => {
    await usageMeter(ctx)
      .flush()
      .catch(() => undefined);
    const now = Date.now();
    const elapsed = (now % HOUR) / HOUR;
    const rows = await querySourceUsage(ctx, now);
    const out = new Map<IntakeSource, SourceSummary>();
    for (const r of rows) {
      if (!(INTAKE_SOURCES as readonly string[]).includes(r.source)) continue;
      let s = out.get(r.source);
      if (!s) {
        s = { source: r.source, signals: [], lastSeenAt: null, lastHour: 0, lastDay: 0, bytesLastDay: 0, rejectedLastDay: 0 };
        out.set(r.source, s);
      }
      if (!s.signals.includes(r.signal)) s.signals.push(r.signal);
      const seen = r.lastSeenAt?.toISOString() ?? null;
      if (seen && (!s.lastSeenAt || seen > s.lastSeenAt)) s.lastSeenAt = seen;
      s.lastHour += Math.round(r.current + r.previous * (1 - elapsed));
      s.lastDay += r.day;
      s.bytesLastDay += r.bytesDay;
      s.rejectedLastDay += r.rejectedDay;
    }
    for (const s of out.values()) s.signals.sort((a, b) => TELEMETRY_SIGNALS.indexOf(a) - TELEMETRY_SIGNALS.indexOf(b));
    return [...out.values()].sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''));
  });

  // ------------------------------------------------------------ retention

  const retentionResponse = async (): Promise<RetentionResponse> => ({
    retention: await getTelemetryRetention(ctx),
    defaults: { ...DEFAULT_TELEMETRY_RETENTION },
    limits: TELEMETRY_RETENTION_LIMITS,
  });

  app.get('/telemetry/retention', viewer, retentionResponse);

  app.put('/telemetry/retention', admin, async (req) => {
    const days = (key: keyof typeof TELEMETRY_RETENTION_LIMITS) => {
      const [min, max] = TELEMETRY_RETENTION_LIMITS[key];
      return z.number().int().min(min, `${key} must be at least ${min}`).max(max, `${key} must be at most ${max}`).optional();
    };
    const patch = parse(
      z.object({
        metricsRawDays: days('metricsRawDays'),
        metricsRollupDays: days('metricsRollupDays'),
        logsDays: days('logsDays'),
        spansDays: days('spansDays'),
        profilesDays: days('profilesDays'),
        llmDays: days('llmDays'),
      }),
      req.body,
    );
    const before = await getTelemetryRetention(ctx);
    const after = await setTelemetryRetention(ctx, patch);
    forgetProfileRetention(ctx);
    const changes = Object.fromEntries(
      (Object.keys(after) as Array<keyof typeof after>).filter((k) => before[k] !== after[k]).map((k) => [k, { from: before[k], to: after[k] }]),
    );
    await audit(ctx, req, 'update', 'telemetry_retention', null, changes);
    return retentionResponse();
  });

  // ------------------------------------------------------------ setup

  app.get('/telemetry/setup', viewer, async (): Promise<IntakeSetup> => {
    const statsd = statsdConfig();
    return {
      baseUrl: ctx.config.baseUrl,
      endpoints: INTAKE_ENDPOINTS,
      statsd: { enabled: statsd !== null, host: statsd?.host ?? '127.0.0.1', port: statsd?.port ?? null },
      listeners: intakeListeners(),
      limits: intakeLimits(),
      corsOrigins: [...new Set([...serverOrigins(), ...(await browserOrigins(ctx))])],
      browserOrigins: await browserOrigins(ctx),
    };
  });

  app.put('/telemetry/browser-origins', admin, async (req) => {
    const body = parse(z.object({ origins: z.array(z.string().trim().min(1).max(300)).max(50) }), req.body);
    const origins = normalizeOrigins(body.origins);
    const before = await browserOrigins(ctx);
    await setBrowserOrigins(ctx, origins);
    await audit(ctx, req, 'update', 'browser_origins', null, { from: before, to: origins });
    return { origins };
  });
};
