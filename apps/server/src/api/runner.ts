import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { certEndpoints, dataobsConnections, dbmInstances, locations, monitorLocationState, monitors, networkDevices, networkPathTests } from '../db/schema';
import { PUSH_LOCATION } from '../engine/heartbeat';
import { ingestResult } from '../engine/ingest';
import { randomToken, sha256 } from '../lib/crypto';
import { visibleEndpoint } from '../telemetry/certs/store';
import { ingestRunnerMetrics } from '../telemetry/hosts/runner-metrics';
import { badRequest, conflict, HttpError, notFound, unauthorized } from '../lib/util';
import { answerCall, hasCalls, noteRunner, onCallActivity, ONLINE_MS, takeCalls } from '../runner/calls';
import { applyTaskEvents, hasTaskWork, onTaskActivity, remoteCancels, takeRemoteTasks, taskCounts, type TaskEvent } from '../runner/tasks';
import { VERSION } from '../version';
import { audit, parse, rows, type Routes } from './helpers';

const LOCATION_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const MAX_WAIT_MS = 25_000;

interface LocationRead {
  kind: 'database' | 'device' | 'path' | 'warehouse' | 'certificate';
  id: string;
  name: string;
  locationId: string;
}

const locationParams = z.object({ id: z.string().regex(LOCATION_ID_RE, 'Invalid location id') });
const lid = (req: FastifyRequest) => parse(locationParams, req.params).id;

const outcomeSchema = z.object({
  status: z.enum(['up', 'down']),
  latencyMs: z.number().min(0).max(10_000_000),
  message: z.string().max(5000).default(''),
  details: z.record(z.string(), z.unknown()).optional(),
  traceId: z.string().max(100).optional(),
  artifactBase64: z.string().max(12_000_000).optional(),
});

const resultsSchema = z.object({
  results: z.array(z.object({ jobId: z.string().min(1).max(100), outcome: outcomeSchema })).max(100),
});

const taskId = z.string().min(1).max(100);
const taskEventsSchema = z.object({
  events: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ taskId, type: z.literal('progress'), at: z.number(), data: z.unknown() }),
        z.object({ taskId, type: z.literal('log'), at: z.number(), level: z.enum(['info', 'warn', 'error']).default('info'), message: z.string().max(8000) }),
        z.object({ taskId, type: z.literal('heartbeat'), at: z.number() }),
        z.object({
          taskId,
          type: z.literal('result'),
          at: z.number(),
          status: z.enum(['succeeded', 'failed', 'cancelled', 'timed_out']),
          result: z.unknown().optional(),
          error: z.string().max(8000).optional(),
        }),
      ]),
    )
    .max(1000),
});

// Step screenshots (JPEG) and visual-diff images (PNG) of a scheduled browser check on a runner.
const MAX_ARTIFACT_BASE64 = 8 * 1024 * 1024;
const MAX_ARTIFACTS_PER_JOB = 200;
const IMAGE_MAGIC = { jpg: [0xff, 0xd8, 0xff], png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] } as const;
const artifactSchema = z.object({
  jobId: z.string().min(1).max(100),
  ext: z.enum(['jpg', 'png']),
  base64: z
    .string()
    .min(16)
    .max(MAX_ARTIFACT_BASE64)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Invalid base64'),
});

const newRunnerToken = () => `vgr_${randomToken(24)}`;

export const runnerRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  // Artifacts uploaded per leased job, so a runner can't fill the artifact store through one lease.
  const uploads = new Map<string, { locationId: string; count: number }>();

  const authRunner = async (req: FastifyRequest) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer vgr_')) throw unauthorized('Runner token required');
    const [loc] = await ctx.db.select().from(locations).where(eq(locations.tokenHash, sha256(header.slice(7).trim())));
    if (!loc) throw unauthorized('Invalid runner token');
    return loc;
  };

  // The job queue lives in the leader's memory, so a follower has no jobs to hand out and no leases
  // to match results against. Refuse loudly so misrouted runners retry instead of starving silently.
  const requireLeader = () => {
    if (!ctx.isLeader()) {
      throw new HttpError(503, 'This instance is not the leader. Route /api/v1/runner/* to the leader (GET /api/v1/health?leader=1 returns 200 only there).');
    }
  };

  // ------------------------------------------------------------ runner protocol

  app.post('/runner/poll', async (req: FastifyRequest, reply: FastifyReply) => {
    const loc = await authRunner(req);
    requireLeader();
    const body = parse(
      z.object({
        max: z.number().int().min(1).max(50).default(5),
        waitMs: z.number().int().min(0).max(MAX_WAIT_MS).default(MAX_WAIT_MS),
        version: z.string().max(50).optional(),
        // Free task slots (runner/tasks.ts). Runners that never send it are never handed tasks.
        tasks: z.number().int().min(0).max(20).optional(),
        // Free slots for calls (runner/calls.ts), likewise.
        calls: z.number().int().min(0).max(50).optional(),
      }),
      req.body,
    );
    await ctx.db
      .update(locations)
      .set({ lastSeenAt: new Date(), ...(body.version ? { version: body.version } : {}) })
      .where(eq(locations.id, loc.id));
    const supportsTasks = body.tasks !== undefined;
    noteRunner(ctx, loc.id, body.calls !== undefined);
    const abort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) abort.abort();
    };
    reply.raw.on('close', onClose);
    try {
      let jobs;
      if ((supportsTasks && hasTaskWork(ctx, loc.id, body.tasks!)) || (body.calls && hasCalls(ctx, loc.id))) {
        jobs = await ctx.runners.poll(loc.id, body.max, 0, abort.signal);
      } else {
        // Wake the long poll when a call or a task is queued here, or one of this runner's tasks is cancelled.
        const wake = new AbortController();
        const unsubscribe = [
          ...(supportsTasks ? [onTaskActivity(ctx, loc.id, () => wake.abort())] : []),
          ...(body.calls ? [onCallActivity(ctx, loc.id, () => wake.abort())] : []),
        ];
        try {
          jobs = await ctx.runners.poll(loc.id, body.max, body.waitMs, AbortSignal.any([abort.signal, wake.signal]));
        } finally {
          for (const stop of unsubscribe) stop();
        }
      }
      if (abort.signal.aborted) return reply;
      const base = { location: { id: loc.id, name: loc.name }, serverVersion: VERSION, jobs };
      return {
        ...base,
        ...(supportsTasks ? { tasks: body.tasks ? takeRemoteTasks(ctx, loc.id, body.tasks) : [], cancel: remoteCancels(ctx, loc.id) } : {}),
        ...(body.calls ? { calls: takeCalls(ctx, loc.id, body.calls) } : {}),
      };
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  // The answer to a call this runner took from /runner/poll.
  app.post('/runner/calls', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const loc = await authRunner(req);
    requireLeader();
    const body = parse(z.object({ id: z.string().min(1).max(100), result: z.unknown().optional(), error: z.string().max(4000).optional() }), req.body);
    return { accepted: answerCall(ctx, loc.id, body) };
  });

  // Progress, logs, heartbeats and results of the long-running tasks this runner took from /runner/poll.
  app.post('/runner/task-events', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const loc = await authRunner(req);
    requireLeader();
    const body = parse(taskEventsSchema, req.body);
    const res = await applyTaskEvents(ctx, loc.id, body.events as TaskEvent[]);
    await ctx.db.update(locations).set({ lastSeenAt: new Date() }).where(eq(locations.id, loc.id));
    return res;
  });

  app.post('/runner/results', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const loc = await authRunner(req);
    requireLeader();
    const body = parse(resultsSchema, req.body);
    let accepted = 0;
    const rejected: string[] = [];
    for (const r of body.results) {
      const job = ctx.runners.complete(loc.id, r.jobId);
      uploads.delete(r.jobId);
      if (!job) {
        rejected.push(r.jobId);
        continue;
      }
      await ingestResult(ctx, {
        monitorId: job.monitorId,
        locationId: loc.id,
        outcome: { ...r.outcome, details: r.outcome.details as never },
      });
      accepted++;
    }
    await ctx.db.update(locations).set({ lastSeenAt: new Date() }).where(eq(locations.id, loc.id));
    return { accepted, rejected };
  });

  // A step screenshot or visual-diff image of a check this runner holds the lease for. The check's
  // result then names it in its steps, as the server's own scheduled runs do.
  app.post('/runner/artifacts', { bodyLimit: MAX_ARTIFACT_BASE64 + 4096 }, async (req) => {
    const loc = await authRunner(req);
    requireLeader();
    const body = parse(artifactSchema, req.body);
    if (!ctx.runners.leasedTo(loc.id, body.jobId)) throw conflict('That check is not leased to this location (it finished or expired)');
    const used = uploads.get(body.jobId)?.count ?? 0;
    if (used >= MAX_ARTIFACTS_PER_JOB) throw new HttpError(429, `A check can upload at most ${MAX_ARTIFACTS_PER_JOB} artifacts`);
    const head = Buffer.from(body.base64.slice(0, 16), 'base64');
    if (!IMAGE_MAGIC[body.ext].every((b, i) => head[i] === b)) throw badRequest(`The artifact is not a ${body.ext === 'jpg' ? 'JPEG' : 'PNG'} image`);
    uploads.set(body.jobId, { locationId: loc.id, count: used + 1 });
    if (uploads.size > 1000) for (const [id, u] of uploads) if (!ctx.runners.leasedTo(u.locationId, id)) uploads.delete(id);
    return { name: await ctx.artifacts.save(body.base64, body.ext) };
  });

  // Host metrics from the runner's built-in Opsvorn agent. Any instance can take them (no leader needed).
  app.post('/runner/metrics', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const loc = await authRunner(req);
    return ingestRunnerMetrics(ctx, loc, req.body);
  });

  // ------------------------------------------------------------ locations

  const load = async (id: string) => {
    const [loc] = await ctx.db.select().from(locations).where(eq(locations.id, id));
    if (!loc) throw notFound('Location');
    return loc;
  };

  /** What is read from private locations besides monitors: databases, network devices, paths, warehouses. */
  const readFrom = async (): Promise<LocationRead[]> => {
    const lists = await Promise.all([
      ctx.db.select({ id: dbmInstances.id, name: dbmInstances.name, locationId: dbmInstances.locationId }).from(dbmInstances).where(isNotNull(dbmInstances.locationId)),
      ctx.db.select({ id: networkDevices.id, name: networkDevices.name, locationId: networkDevices.locationId }).from(networkDevices).where(isNotNull(networkDevices.locationId)),
      ctx.db.select({ id: networkPathTests.id, name: networkPathTests.name, locationId: networkPathTests.locationId }).from(networkPathTests).where(isNotNull(networkPathTests.locationId)),
      ctx.db.select({ id: dataobsConnections.id, name: dataobsConnections.name, locationId: dataobsConnections.locationId }).from(dataobsConnections).where(isNotNull(dataobsConnections.locationId)),
      ctx.db
        .select({ id: certEndpoints.id, name: sql<string>`coalesce(${certEndpoints.label}, ${certEndpoints.host} || ':' || ${certEndpoints.port})`, locationId: certEndpoints.locationId })
        .from(certEndpoints)
        .where(and(isNotNull(certEndpoints.locationId), visibleEndpoint)),
    ]);
    const kinds: LocationRead['kind'][] = ['database', 'device', 'path', 'warehouse', 'certificate'];
    return lists.flatMap((list, i) => list.map((r) => ({ kind: kinds[i]!, id: r.id, name: r.name, locationId: r.locationId! })));
  };

  app.get('/locations', viewer, async () => {
    const [list, reads] = await Promise.all([ctx.db.select().from(locations).orderBy(asc(locations.createdAt)), readFrom()]);
    const usage = rows<{ id: string; n: number }>(
      await ctx.db.execute(sql`
        select coalesce(l.value, ${ctx.config.locationId}) as id, count(*)::int as n
        from monitors m left join lateral jsonb_array_elements_text(m.locations) l(value) on true
        where m.type <> 'heartbeat'
        group by 1`),
    );
    const counts = new Map(usage.map((u) => [u.id, u.n]));
    const now = Date.now();
    return list.map((l) => {
      const { tokenHash, ...rest } = l;
      const local = l.id === ctx.config.locationId;
      return {
        ...rest,
        local,
        hasToken: Boolean(tokenHash),
        online: local || Boolean(l.lastSeenAt && now - l.lastSeenAt.getTime() < ONLINE_MS),
        queued: ctx.runners.size(l.id),
        running: ctx.runners.leasedCount(l.id),
        tasks: taskCounts(ctx, l.id),
        monitorCount: counts.get(l.id) ?? 0,
        reads: reads.filter((r) => r.locationId === l.id).map(({ kind, id, name }) => ({ kind, id, name })),
      };
    });
  });

  app.post('/locations', admin, async (req) => {
    const body = parse(
      z.object({
        id: z.string().trim().toLowerCase().regex(LOCATION_ID_RE, 'Use lowercase letters, digits and dashes'),
        name: z.string().trim().min(1).max(100),
        region: z.string().trim().max(100).default(''),
      }),
      req.body,
    );
    if (body.id === ctx.config.locationId || body.id === PUSH_LOCATION) throw badRequest('This location id is reserved');
    const [existing] = await ctx.db.select({ id: locations.id }).from(locations).where(eq(locations.id, body.id));
    if (existing) throw conflict('A location with this id already exists');
    const token = newRunnerToken();
    const [loc] = await ctx.db
      .insert(locations)
      .values({ id: body.id, name: body.name, region: body.region, kind: 'private', tokenHash: sha256(token) })
      .returning();
    await audit(ctx, req, 'create', 'location', loc!.id, { name: loc!.name });
    const { tokenHash: _hash, ...rest } = loc!;
    return { location: rest, token };
  });

  app.patch('/locations/:id', admin, async (req) => {
    const loc = await load(lid(req));
    const body = parse(z.object({ name: z.string().trim().min(1).max(100).optional(), region: z.string().trim().max(100).optional() }), req.body);
    const [updated] = await ctx.db.update(locations).set(body).where(eq(locations.id, loc.id)).returning();
    await audit(ctx, req, 'update', 'location', loc.id);
    const { tokenHash: _hash, ...rest } = updated!;
    return rest;
  });

  app.post('/locations/:id/rotate-token', admin, async (req) => {
    const loc = await load(lid(req));
    if (loc.id === ctx.config.locationId) throw badRequest('The built-in location does not use a runner token');
    const token = newRunnerToken();
    await ctx.db.update(locations).set({ tokenHash: sha256(token) }).where(eq(locations.id, loc.id));
    await audit(ctx, req, 'rotate_token', 'location', loc.id);
    return { token };
  });

  app.delete('/locations/:id', admin, async (req) => {
    const loc = await load(lid(req));
    if (loc.id === ctx.config.locationId) throw new HttpError(400, 'The built-in location cannot be deleted');
    // These have one location each: without it Opsvorn would try to reach a private network itself.
    const reads = (await readFrom()).filter((r) => r.locationId === loc.id).map((r) => r.name);
    if (reads.length) {
      const names = reads.slice(0, 5).join(', ') + (reads.length > 5 ? ` and ${reads.length - 5} more` : '');
      throw conflict(`“${loc.name}” still reads ${names}. Choose another location for ${reads.length === 1 ? 'it' : 'them'} first.`);
    }
    await ctx.db
      .update(monitors)
      .set({ locations: sql`${monitors.locations} - ${loc.id}::text` })
      .where(sql`${monitors.locations} @> jsonb_build_array(${loc.id}::text)`);
    await ctx.db.delete(monitorLocationState).where(eq(monitorLocationState.locationId, loc.id));
    await ctx.db.delete(locations).where(eq(locations.id, loc.id));
    await audit(ctx, req, 'delete', 'location', loc.id, { name: loc.name });
    return { ok: true };
  });
};
