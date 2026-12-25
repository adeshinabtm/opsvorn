import type { FastifyRequest } from 'fastify';
import { intakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { deliver } from '../telemetry/intake/deliver';
import { authenticateIntake } from '../telemetry/intake/keys';
import { recordHosts } from '../telemetry/hosts/store';
import { decodeAgentPayload, decodeDdStats, recordDdStats } from '../telemetry/wire/agent-payload';
import { decodeWireBody } from '../telemetry/wire/body';
import { installWireErrorHandler, registerJaegerSamplingRoute, registerTracerRoutes } from '../telemetry/wire/dd-routes';
import { convertDdPayloads, ddSamplingState } from '../telemetry/wire/dd-traces';
import { hostsFromDatadogMetadata } from '../telemetry/wire/host-metadata';
import { samplingControl } from '../telemetry/wire/sampling';
import type { Routes } from './helpers';

/** Agents sending the indexed trace format are reported in the server log at most this often. */
const INDEXED_WARN_EVERY_MS = 10 * 60_000;
const indexedWarnedAt = new WeakMap<object, number>();

/**
 * Wire-protocol routes on the main port, at the root like the other intake endpoints:
 * - Datadog tracing libraries, keyed by path: `DD_TRACE_AGENT_URL=https://opsvorn.example.com/datadog/<key>`
 *   (the same endpoints as the APM agent port, see telemetry/wire/dd-routes.ts);
 * - Datadog Agent forwarding (dual shipping): `/api/v0.2/traces` (AgentPayload), `/api/v0.2/stats`
 *   and host metadata (`/intake`, `/api/v1/metadata`, `/api/v2/host_metadata`);
 * - Jaeger remote sampling: `GET /sampling?service=<name>`.
 * Authenticated with ingest keys (DD-API-KEY and the other key headers, ?api-key= or the path).
 */
export const wireIntakeRoutes: Routes = async (app, { ctx }) => {
  const limits = intakeLimits();
  const body = { bodyLimit: limits.maxBodyBytes };

  registerRawBodies(app, limits);
  app.addHook('onRequest', async (req) => {
    await authenticateIntake(ctx, req);
  });
  installWireErrorHandler(app, ctx, limits);

  // The Opsvorn Agent passes on what tracers send, and names its machine.
  const defaultHost = (req: FastifyRequest) => (typeof req.headers['x-opsvorn-host'] === 'string' && req.headers['x-opsvorn-host'].slice(0, 255)) || null;
  await app.register(async (scope) => registerTracerRoutes(scope, { ctx, limits, defaultHost }), { prefix: '/datadog/:apiKey' });
  registerJaegerSamplingRoute(app, ctx);

  // Traces the Agent kept (it drops priority-0 traces and reports them only in stats).
  app.post('/api/v0.2/traces', body, async (req, reply) => {
    const { buffer } = await decodeWireBody(req, limits);
    const payload = decodeAgentPayload(buffer);
    const converted = convertDdPayloads(payload.tracerPayloads, {
      source: 'agent',
      defaultHost: payload.hostName || null,
      defaultEnv: payload.env || null,
      sampling: ddSamplingState(ctx),
    });
    if (payload.unsupportedPayloads > 0) {
      const reason = `${payload.unsupportedPayloads} tracer payloads use the indexed format (trace API v1.0), which Opsvorn does not read`;
      converted.invalid += payload.unsupportedPayloads;
      converted.errors.push(reason);
      const now = Date.now();
      if (now - (indexedWarnedAt.get(ctx) ?? 0) >= INDEXED_WARN_EVERY_MS) {
        indexedWarnedAt.set(ctx, now);
        ctx.log.warn(`Datadog Agent${payload.hostName ? ` on ${payload.hostName}` : ''}: ${reason}; their spans were dropped`);
      }
    }
    samplingControl(ctx).noteSeen(converted.roots);
    await deliver(ctx, 'spans', 'datadog', converted, buffer.length);
    return reply.code(202).send({});
  });

  // APM stats computed by the Agent: counted (Opsvorn derives its own trace metrics from spans).
  app.post('/api/v0.2/stats', body, async (req, reply) => {
    const { buffer } = await decodeWireBody(req, limits);
    if (buffer.length) recordDdStats(ctx, decodeDdStats(buffer));
    return reply.code(202).send({});
  });

  // Datadog Agent metadata: the host payload (/intake/) and inventories (/api/v1/metadata) update the
  // host inventory; other payloads (checks, processes...) are accepted and ignored.
  async function metadata(req: FastifyRequest) {
    const { buffer } = await decodeWireBody(req, limits);
    if (!buffer.length) return;
    const reports = hostsFromDatadogMetadata(parseJsonBody(buffer));
    if (reports.length) await recordHosts(ctx, reports);
  }
  for (const path of ['/intake', '/api/v1/metadata', '/api/v2/host_metadata']) {
    app.post(path, body, async (req, reply) => {
      await metadata(req);
      return reply.code(202).send({});
    });
  }
};
