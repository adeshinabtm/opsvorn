// A per-request AsyncLocalStorage slot, like @fastify/request-context: values recorded while a
// request is handled (the authenticated ingest key) are visible to code deeper in the same request
// without threading them through every call. Fastify parses bodies from stream events, which run in
// the socket's async context, so the scope is re-entered before validation.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface RequestScope {
  /** The ingest or API key that authenticated this request (intake routes), for usage attribution. */
  ingestKeyId: string | null;
}

const storage = new AsyncLocalStorage<RequestScope>();
const resources = new WeakMap<FastifyRequest, AsyncResource>();

/** Adds the hooks that give every request on `app` its own scope. Call before registering routes. */
export function installRequestScope(app: FastifyInstance): void {
  app.addHook('onRequest', (req, _reply, done) => {
    storage.run({ ingestKeyId: null }, () => {
      resources.set(req, new AsyncResource('opsvorn.request'));
      done();
    });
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
export function runInRequestScope<T>(fn: () => T): T {
  return storage.run({ ingestKeyId: null }, fn);
}
