import { readFile } from 'node:fs/promises';
import { desc, sql } from 'drizzle-orm';
import { requireRole } from '../auth';
import { hosts } from '../db/schema';
import { sha256 } from '../lib/crypto';
import { forbidden, HttpError } from '../lib/util';
import { ingestRunnerMetrics } from '../telemetry/hosts/runner-metrics';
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
      .from(hosts).where(sql`${hosts.tags} ->> 'opsvorn_agent' = 'true'`).orderBy(desc(hosts.lastReportAt)).limit(100);
    return list.map((h) => ({
      name: h.name, lastReportAt: h.lastReportAt, version: h.meta.agentVersion, provider: h.tags.cloud_provider,
      region: h.tags.cloud_region, service: h.tags.service, env: h.tags.env,
    }));
  });
  app.post('/agent/metrics', async (req, reply) => {
    const principal = await authenticateIntake(ctx, req);
    if (principal.kind !== 'ingest_key') throw forbidden('Opsvorn Agent requires a write-only ingest key.');
    return reply.code(202).send(await ingestRunnerMetrics(ctx, null, req.body));
  });
};

/** Agent OTLP and change events use the existing intake routes. */
export const agentRootRoutes: Routes = () => {};
