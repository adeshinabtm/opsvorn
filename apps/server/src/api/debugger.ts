// Live debugger: log points and metric points (docs/live-debugger.md).
//   under /api/v1       people, with a session or API key
//   /v1/debugger/…      processes, with an ingest key
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { debuggerProbes } from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import { MAX_PROBE_MINUTES } from '../shared/debugger';
import { heartbeat, listSnapshots, saveSnapshots, saveStatus, snapshotDetail, zPoll, zSnapshots, zStatus } from '../telemetry/debugger/intake';
import { activeProbes, assertRoom, changesBehaviour, debuggerServices, forgetActiveProbes, listProbes, loadProbe, probeDetail, probeValues, type ProbeRow, zProbe } from '../telemetry/debugger/probes';
import { decodeBody, intakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { audit, clampInt, parse, pid, type Routes } from './helpers';

const zFilter = z.object({ service: z.string().trim().max(200).optional(), state: z.enum(['active', 'ended']).optional() });
const zSnapshotQuery = z.object({ limit: z.string().optional(), before: z.string().uuid().optional(), q: z.string().trim().max(200).optional() });
/** `enabled: false` stops a probe; `minutes` starts it again for that long. The rest changes what it does. */
const zPatch = z.looseObject({ enabled: z.boolean().optional(), minutes: z.number().int().min(1).max(MAX_PROBE_MINUTES).optional() });

const until = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const place = (p: ProbeRow) => ({ name: p.name, service: p.service, at: `${p.file}:${p.line}` });

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const debuggerRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  app.get('/debugger/services', viewer, () => debuggerServices(ctx));
  app.get('/debugger/probes', viewer, (req) => listProbes(ctx, parse(zFilter, req.query)));

  app.post('/debugger/probes', responder, async (req, reply) => {
    const input = parse(zProbe, req.body);
    await assertRoom(ctx, input.service);
    const [row] = await ctx.db
      .insert(debuggerProbes)
      .values({ ...probeValues(input), expiresAt: until(input.minutes), createdBy: req.user?.id ?? null })
      .returning();
    forgetActiveProbes(ctx);
    await audit(ctx, req, 'debugger_probe.create', 'debugger_probe', row!.id, place(row!));
    return reply.code(201).send(await probeDetail(ctx, row!.id));
  });

  app.get('/debugger/probes/:id', viewer, async (req) => {
    const probe = await probeDetail(ctx, pid(req));
    if (!probe) throw notFound('Probe');
    return probe;
  });

  app.patch('/debugger/probes/:id', responder, async (req) => {
    const cur = await loadProbe(ctx, pid(req));
    if (!cur) throw notFound('Probe');
    const { enabled, minutes, ...patch } = parse(zPatch, req.body);
    const { name, kind, service, env, file, line, condition, message, capture, metric } = cur;
    const values = probeValues(parse(zProbe, { name, kind, service, env, file, line, condition, message, capture, metric, ...patch }));
    const next = {
      ...values,
      enabled: enabled ?? (minutes ? true : cur.enabled),
      expiresAt: minutes ? until(minutes) : cur.expiresAt,
      revision: changesBehaviour(cur, values) ? cur.revision + 1 : cur.revision,
      updatedAt: new Date(),
    };
    if (enabled && next.expiresAt.getTime() <= Date.now()) throw badRequest('The time of this probe is over: say for how many minutes it runs again');
    if (next.enabled && next.expiresAt.getTime() > Date.now()) await assertRoom(ctx, next.service, cur.id);
    const [row] = await ctx.db.update(debuggerProbes).set(next).where(eq(debuggerProbes.id, cur.id)).returning();
    if (!row) throw notFound('Probe');
    forgetActiveProbes(ctx);
    await audit(ctx, req, 'debugger_probe.update', 'debugger_probe', row.id, { ...place(row), enabled: row.enabled });
    return probeDetail(ctx, row.id);
  });

  app.delete('/debugger/probes/:id', responder, async (req, reply) => {
    const [row] = await ctx.db.delete(debuggerProbes).where(eq(debuggerProbes.id, pid(req))).returning();
    if (!row) throw notFound('Probe');
    forgetActiveProbes(ctx);
    await audit(ctx, req, 'debugger_probe.delete', 'debugger_probe', row.id, place(row));
    return reply.code(204).send();
  });

  app.get('/debugger/probes/:id/snapshots', viewer, async (req) => {
    const q = parse(zSnapshotQuery, req.query);
    return listSnapshots(ctx, pid(req), { limit: clampInt(q.limit, 50, 1, 200), before: q.before, q: q.q || undefined });
  });
  app.get<{ Params: { id: string; snapshot: string } }>('/debugger/probes/:id/snapshots/:snapshot', viewer, async (req) => {
    const snapshot = await snapshotDetail(ctx, pid(req), parse(z.string().uuid(), req.params.snapshot));
    if (!snapshot) throw notFound('Snapshot');
    return snapshot;
  });
};

const unquote = (tag: string) => tag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

/** What the SDKs call, with an ingest key. */
export const debuggerRootRoutes: Routes = (root, { ctx }) =>
  void root.register(async (app) => {
    const limits = intakeLimits();
    const body = { bodyLimit: limits.maxBodyBytes };
    registerRawBodies(app, limits);
    app.addHook('onRequest', async (req) => {
      await authenticateIntake(ctx, req);
    });

    app.get('/v1/debugger/probes', async (req, reply) => {
      const process = parse(zPoll, req.query);
      await heartbeat(ctx, process);
      const { probes, etag } = await activeProbes(ctx, process.service, process.env);
      reply.header('etag', `"${etag}"`).header('cache-control', 'private, no-cache');
      const known = String(req.headers['if-none-match'] ?? '').split(',').map(unquote);
      return known.includes(etag) ? reply.code(304).send() : { probes };
    });

    app.post('/v1/debugger/status', body, async (req, reply) => {
      const { buffer } = await decodeBody(req, limits);
      await saveStatus(ctx, parse(zStatus, parseJsonBody(buffer)));
      return reply.code(202).send({});
    });

    app.post('/v1/debugger/snapshots', body, async (req, reply) => {
      const { buffer } = await decodeBody(req, limits);
      return reply.code(202).send(await saveSnapshots(ctx, parse(zSnapshots, parseJsonBody(buffer))));
    });
  });
