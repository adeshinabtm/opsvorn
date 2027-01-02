// A per-request AsyncLocalStorage slot, like @fastify/request-context: values recorded while a
// request is handled (the authenticated ingest key) are visible to code deeper in the same request
// without threading them through every call. Fastify parses bodies from stream events, which run in
// the socket's async context, so the scope is re-entered before validation.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withDbLane, type DbLane } from '../db/lanes';
import { readRequest } from '../shared/db-reads';

export interface RequestScope {
  /** The ingest or API key that authenticated this request (intake routes), for usage attribution. */
  ingestKeyId: string | null;
}

const storage = new AsyncLocalStorage<RequestScope>();
const resources = new WeakMap<FastifyRequest, AsyncResource>();

const core = [
  /^\/(?:api\/v1\/)?alerts(?:\/|$)/,
  /^\/(?:api\/v1\/)?incidents(?:\/|$)/,
  /^\/(?:api\/v1\/)?oncall(?:\/|$)/,
  /^\/(?:api\/v1\/)?paging(?:\/|$)/,
  /^\/(?:api\/v1\/)?notifications(?:\/|$)/,
  /^\/(?:api\/v1\/)?schedules(?:\/|$)/,
  /^\/(?:api\/v1\/)?escalation-policies(?:\/|$)/,
  /^\/(?:api\/v1\/)?auth(?:\/|$)/,
  /^\/(?:api\/v1\/)?runner(?:\/|$)/,
  /^\/(?:api\/v1\/)?integrations\/[^/]+\/(?:events|alertmanager|grafana|[^/]+)(?:\/|$)/,
  /^\/(?:api\/v1\/)?monitors\/bulk$/,
  /^\/(?:api\/v1\/)?monitors\/[^/]+\/(?:run|results|rotate-token|pause|resume)(?:\/|$)/,
  /^\/(?:api\/v1\/)?hb(?:\/|$)/,
  /^\/(?:api\/v1\/)?heartbeat(?:\/|$)/,
  /^\/(?:api\/v1\/)?actions\/[^/]+(?:\/|$)/,
  /^\/(?:api\/v1\/)?twilio(?:\/|$)/,
  /^\/(?:api\/v1\/)?inbound(?:\/|$)/,
  /^\/(?:api\/v1\/)?workflows\/hooks(?:\/|$)/,
  /^\/(?:api\/v1\/)?public\/status-domains(?:\/|$)/,
  /^\/v2\/enqueue(?:\/|$)/,
  /^\/api\/push(?:\/|$)/,
  /^\/(?:api\/v1\/)?healthz?$/,
  /^\/_opsvorn(?:\/|$)/,
];

const intake = [
  /^\/v1\/(?:traces|logs|metrics|input)(?:\/|$)/,
  /^\/api\/v1\/(?:validate|series|distribution_points|check_run|prom\/write)(?:\/|$)/,
  /^\/api\/v2\/(?:series|logs|spans|ci|dora|write)(?:\/|$)/,
  /^\/api\/v2\/(?:profile|host_metadata)(?:\/|$)/,
  /^\/api\/v1\/metadata(?:\/|$)/,
  /^\/profiling\/v1\/input(?:\/|$)/,
  /^\/v1\/profiles(?:\/|$)/,
  /^\/ingest(?:\/|$)/,
  /^\/api\/beta\/sketches(?:\/|$)/,
  /^\/api\/v0\.2\/(?:traces|stats)(?:\/|$)/,
  /^\/(?:zipkin\/)?api\/v2\/spans(?:\/|$)/,
  /^\/loki\/api\/v1\/push(?:\/|$)/,
  /^\/prometheus\/api\/v1\/write(?:\/|$)/,
  /^\/(?:aws|azure|gcp|k8s\/otlp)(?:\/|$)/,
  /^\/intake(?:\/|$)/,
  /^\/webhooks\/[^/]+\/[^/]+(?:\/|$)/,
  /^\/rum\/v1\/(?:events|replay)(?:\/|$)/,
  /^\/drains(?:\/|$)/,
  /^\/services\/collector(?:\/|$)/,
  /^\/elasticsearch(?:\/|$)/,
  /^\/influxdb(?:\/|$)/,
  /^\/datadog\/[^/]+(?:\/|$)/,
  /^\/segment\/v1(?:\/|$)/,
  /^\/api\/v1\/intake(?:\/|$)/,
];

/** GET and known read POSTs can be canceled; writes (including GETs that mutate) are never canceled. */
export function requestLane(method: string, path: string): { lane: DbLane; read: boolean } {
  const url = path.split('?')[0] ?? '/';
  const monitorWrite = method === 'POST' && /^\/(?:api\/v1\/)?monitors$/.test(url);
  const lane = monitorWrite || core.some((r) => r.test(url)) ? 'core' : intake.some((r) => r.test(url)) ? 'intake' : 'interactive';
  return { lane, read: readRequest(method, url) };
}

/** Adds the hooks that give every request on `app` its own scope. Call before registering routes. */
export function installRequestScope(app: FastifyInstance): void {
  app.addHook('onRequest', (req, reply, done) => {
    const { lane, read } = requestLane(req.method, req.routeOptions.url ?? req.url);
    const controller = new AbortController();
    const abort = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    if (read) {
      reply.raw.once('close', abort);
      req.raw.once('aborted', () => controller.abort());
    }
    storage.run({ ingestKeyId: null }, () => withDbLane(lane, read, () => {
      resources.set(req, new AsyncResource('opsvorn.request'));
      done();
    }, read ? controller.signal : undefined));
  });
  app.addHook('preValidation', (req, _reply, done) => {
    const resource = resources.get(req);
    if (resource) resource.runInAsyncScope(done, req.raw);
    else done();
  });
}

/** The current request's scope, or undefined outside a request (jobs, tests, gRPC). */
export const requestScope = (): RequestScope | undefined => storage.getStore();

/** Runs `fn` in a fresh scope (servers that are not Fastify, such as the OTLP gRPC listener). */
export function runInRequestScope<R>(fn: () => PromiseLike<R>): Promise<R>;
export function runInRequestScope<T>(fn: () => T): T;
export function runInRequestScope(fn: () => unknown): unknown {
  return storage.run({ ingestKeyId: null }, () => withDbLane('intake', false, fn));
}
