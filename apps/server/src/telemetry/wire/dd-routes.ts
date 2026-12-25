// The Datadog APM endpoints a tracer expects from the Datadog Agent on port 8126: trace payloads
// (v0.3, v0.4, v0.5, v0.7), /info, client stats, telemetry and the DogStatsD proxy. Registered on
// the APM agent port (agent-port.ts) and, keyed, under /datadog/:apiKey on the main port
// (api/wire-intake.ts). Authentication is the caller's job.
import { createHash } from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { VERSION } from '../../version';
import { type IntakeLimits, mediaType } from '../intake/body';
import { deliver } from '../intake/deliver';
import { ProtoError } from '../intake/protobuf';
import { statsdConfig } from '../intake/statsd-config';
import { decodeDdStats, recordDdStats } from './agent-payload';
import { decodeWireBody } from './body';
import { convertDdPayloads, DD_TRACE_VERSIONS, DdDecodeError, type DdTraceVersion, ddRequestMeta, ddSamplingState, decodeDdTraces, traceReply } from './dd-traces';
import { receiveDogstatsd } from './dogstatsd';
import { MsgpackError } from './msgpack';
import { centralStrategyFor, defaultEnvFor, samplingControl } from './sampling';

/** What /info advertises: only what Opsvorn implements (no /v0.6/stats, so tracers do not drop priority-0 traces). */
export const TRACER_ENDPOINTS = ['/v0.3/traces', '/v0.4/traces', '/v0.5/traces', '/v0.7/traces', '/telemetry/proxy/', '/dogstatsd/v2/proxy', '/info'];

export interface TracerRouteOptions {
  ctx: Ctx;
  limits: IntakeLimits;
  /** Host for spans that name none (the tracer's machine when known), per request. */
  defaultHost?: (req: FastifyRequest) => string | null;
}

/** Registers more agent endpoints on a scope whose request bodies arrive as raw Buffers (see decodeWireBody). */
export type AgentRoute = (app: FastifyInstance, opts: { ctx: Ctx; limits: IntakeLimits }) => void | Promise<void>;

const agentRoutes: Array<{ register: AgentRoute; endpoints: string[] }> = [];

/**
 * Mounts more Datadog Agent endpoints (e.g. profiling's `/profiling/v1/input`) wherever tracers find
 * their agent: the APM agent port and `/datadog/:apiKey` on the main port, behind the same
 * authentication. Call at module load, before the server starts; `endpoints` are advertised in /info.
 */
export function registerAgentPortRoute(register: AgentRoute, endpoints: string[] = []): void {
  agentRoutes.push({ register, endpoints });
}

/** Malformed payloads (bad msgpack, JSON or protobuf) are the client's fault. */
export function isPayloadError(err: unknown): boolean {
  return err instanceof DdDecodeError || err instanceof MsgpackError || err instanceof ProtoError;
}

/** Error responses for the wire HTTP routes: `{error}` JSON, 400 for malformed payloads, retry-after on 503/429. */
export function installWireErrorHandler(app: FastifyInstance, ctx: Ctx, limits: IntakeLimits): void {
  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') message = `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB`;
    else if (isPayloadError(err)) {
      status = 400;
      message = `Invalid payload: ${err.message}`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The URL may carry an API key (/datadog/:apiKey/...): log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'datadog intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

/** The Datadog Agent's /info document, reduced to what Opsvorn implements. */
export function agentInfo(extraEndpoints: string[] = []): Record<string, unknown> {
  const statsd = statsdConfig();
  return {
    version: `opsvorn-${VERSION}`,
    git_commit: '',
    endpoints: [...TRACER_ENDPOINTS, ...extraEndpoints],
    feature_flags: [],
    // Tracers send every trace, so priority-0 traces are counted in trace metrics.
    client_drop_p0s: false,
    span_meta_structs: true,
    long_running_spans: false,
    span_events: true,
    evp_proxy_allowed_headers: [],
    config: {
      default_env: 'none',
      target_tps: 10,
      max_eps: 200,
      receiver_port: 8126,
      receiver_socket: '',
      connection_limit: 0,
      receiver_timeout: 0,
      max_request_bytes: 0,
      statsd_port: statsd?.port ?? 0,
      max_memory: 0,
      max_cpu: 0,
      analyzed_spans_by_service: {},
      obfuscation: {},
    },
    peer_tags: [],
    span_kinds_stats_computed: [],
    obfuscation_version: 0,
  };
}

/** Registers the tracer endpoints on a scope (paths relative to its prefix). */
export function registerTracerRoutes(app: FastifyInstance, opts: TracerRouteOptions): void {
  const { ctx, limits } = opts;
  const body = { bodyLimit: limits.maxBodyBytes };
  const control = samplingControl(ctx);

  async function traces(version: DdTraceVersion, req: FastifyRequest, reply: FastifyReply) {
    const { buffer } = await decodeWireBody(req, limits);
    const payload = decodeDdTraces(version, buffer, mediaType(req));
    const converted = convertDdPayloads([payload], {
      source: 'tracer',
      meta: ddRequestMeta(req.headers),
      defaultHost: opts.defaultHost?.(req) ?? null,
      sampling: ddSamplingState(ctx),
    });
    control.noteSeen(converted.roots);
    await deliver(ctx, 'spans', 'datadog', converted, buffer.length);
    const r = traceReply(version, await control.datadogRates(), first(req.headers['datadog-rates-payload-version']));
    return reply.code(200).headers(r.headers).type(r.contentType).send(r.body);
  }

  for (const version of DD_TRACE_VERSIONS) {
    const handler = (req: FastifyRequest, reply: FastifyReply) => traces(version, req, reply);
    app.put(`/${version}/traces`, body, handler);
    app.post(`/${version}/traces`, body, handler);
  }

  // Deprecated service metadata (tracers before 2019): accepted and dropped.
  for (const path of ['/v0.3/services', '/v0.4/services']) {
    app.put(path, body, async (_req, reply) => reply.code(200).type('text/plain; charset=utf-8').send('OK\n'));
    app.post(path, body, async (_req, reply) => reply.code(200).type('text/plain; charset=utf-8').send('OK\n'));
  }

  app.get('/info', async (_req, reply) => reply.code(200).send(agentInfo(agentRoutes.flatMap((r) => r.endpoints))));

  // Client-computed stats are not advertised; a tracer that sends them anyway is counted.
  app.put('/v0.6/stats', body, async (req, reply) => stats(req, reply));
  app.post('/v0.6/stats', body, async (req, reply) => stats(req, reply));
  async function stats(req: FastifyRequest, reply: FastifyReply) {
    const { buffer } = await decodeWireBody(req, limits);
    if (buffer.length) recordDdStats(ctx, decodeDdStats(buffer));
    return reply.code(200).type('text/plain; charset=utf-8').send('OK\n');
  }

  // Tracer telemetry (configuration and dependency reports for Datadog's backend): dropped.
  app.post('/telemetry/proxy/*', body, async (_req, reply) => reply.code(202).send({}));

  app.post('/dogstatsd/v2/proxy', body, async (req, reply) => {
    const { buffer } = await decodeWireBody(req, limits);
    receiveDogstatsd(ctx, buffer);
    return reply.code(200).type('text/plain; charset=utf-8').send('');
  });
  app.post('/dogstatsd/v1/proxy', body, async (req, reply) => {
    const { buffer } = await decodeWireBody(req, limits);
    receiveDogstatsd(ctx, buffer);
    return reply.code(200).type('text/plain; charset=utf-8').send('');
  });

  // Remote configuration is not available (dd-trace-js polls it whatever /info says).
  const noConfig = async (_req: FastifyRequest, reply: FastifyReply) => reply.code(404).send({ error: 'Remote configuration is not available' });
  app.get('/v0.7/config', noConfig);
  app.post('/v0.7/config', body, noConfig);

  registerJaegerSamplingRoute(app, ctx);

  for (const route of agentRoutes) void app.register(async (scope) => route.register(scope, { ctx, limits }));
}

/** True when an If-None-Match header (a list of entity tags, or *) matches the ETag (weak comparison). */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const bare = (t: string) => t.trim().replace(/^W\//, '');
  return raw.split(',').some((t) => t.trim() === '*' || bare(t) === bare(etag));
}

/**
 * Jaeger remote sampling (`GET /sampling?service=<name>[&env=<env>]`): the strategy for a service
 * as Jaeger's SamplingStrategyResponse JSON, the contract the Opsvorn SDKs and Jaeger HTTP samplers
 * poll. Without `env` (Jaeger samplers never send one) the service's busiest environment is used
 * (see defaultEnvFor); `env=` with an empty value means spans without an environment. Cacheable for
 * 30 s, with an ETag for conditional requests. 404 while no rule or adaptive target applies, so
 * clients keep their own sampling settings (see centralStrategyFor).
 */
export function registerJaegerSamplingRoute(app: FastifyInstance, ctx: Ctx): void {
  app.get('/sampling', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const service = typeof q.service === 'string' ? q.service.trim() : '';
    const envParam = typeof q.env === 'string' ? q.env.trim() : undefined;
    if (!service) throw new HttpError(400, "'service' parameter must be provided");
    if (service.length > 200 || (envParam?.length ?? 0) > 200) throw new HttpError(400, 'service and env must be at most 200 characters');
    const snapshot = await samplingControl(ctx).snapshot();
    const env = envParam ?? defaultEnvFor(snapshot, service);
    const strategy = centralStrategyFor(snapshot, service, env);
    reply.header('cache-control', 'private, max-age=30');
    if (!strategy) {
      const where = env ? `service "${service}" in environment "${env}"` : `service "${service}"`;
      return reply.code(404).send({ error: `No sampling rule or adaptive target applies to ${where}: keep the local sampling settings` });
    }
    const json = JSON.stringify(strategy);
    const etag = `"${createHash('sha1').update(json).digest('hex').slice(0, 20)}"`;
    reply.header('etag', etag);
    if (etagMatches(req.headers['if-none-match'], etag)) return reply.code(304).send();
    return reply.code(200).type('application/json').send(json);
  });
}
