import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { requireRole } from '../auth';
import { hosts } from '../db/schema';
import { sha256 } from '../lib/crypto';
import { forbidden, HttpError } from '../lib/util';
import { hostStatus } from '../shared/infrastructure';
import { ingestRunnerMetrics } from '../telemetry/hosts/runner-metrics';
import { relayFromAgent } from '../telemetry/intake/agent-relay';
import { decodeBody, intakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import type { Routes } from './helpers';

const bundle = new URL('../../dist/agent/opsvorn-agent.mjs', import.meta.url);

export const agentRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  app.get('/agent/download', viewer, async (_req, reply) => {
    const code = await readFile(bundle, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') throw new HttpError(503, 'The Opsvorn Agent bundle is missing. Run pnpm build before serving downloads.');
      throw err;
    });
    return reply.type('text/javascript; charset=utf-8').header('cache-control', 'private, no-store')
      .header('content-disposition', 'attachment; filename="opsvorn-agent.mjs"').header('x-content-sha256', sha256(code)).send(code);
  });
  app.get('/agent/hosts', viewer, async () => {
    const list = await ctx.db.select({ name: hosts.name, lastReportAt: hosts.lastReportAt, meta: hosts.meta, tags: hosts.tags })
      .from(hosts).where(sql`${hosts.tags} ->> 'opsvorn_agent' = 'true'`).orderBy(sql`${hosts.lastReportAt} desc nulls last`, hosts.name).limit(100);
    const now = Date.now();
    return list.map((h) => ({
      name: h.name, lastReportAt: h.lastReportAt, status: h.lastReportAt ? hostStatus(h.lastReportAt, now) : 'down',
      version: h.meta.agentVersion, provider: h.tags.cloud_provider ?? h.meta.cloud?.provider,
      region: h.tags.cloud_region ?? h.meta.cloud?.region, service: h.tags.service, env: h.tags.env,
    }));
  });
  const requireIngestKey = async (req: FastifyRequest) => {
    if ((await authenticateIntake(ctx, req)).kind !== 'ingest_key') throw forbidden('Opsvorn Agent requires a write-only ingest key.');
  };
  app.post('/agent/metrics', async (req, reply) => {
    await requireIngestKey(req);
    return reply.code(202).send(await ingestRunnerMetrics(ctx, null, req.body));
  });
  app.register(async (scope) => {
    const limits = intakeLimits();
    registerRawBodies(scope, limits);
    scope.post('/agent/relay', { onRequest: requireIngestKey, bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
      const { buffer } = await decodeBody(req, limits);
      return reply.code(202).send(await relayFromAgent(ctx, parseJsonBody(buffer)));
    });
  });
};

/** Agent OTLP and change events use the existing intake routes. */
export const agentRootRoutes: Routes = () => {};
