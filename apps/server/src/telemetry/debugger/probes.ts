// Log points and metric points of the live debugger: what people create, and what processes get.
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { debuggerInstances, debuggerProbes, debuggerProbeStatus, debuggerSnapshots, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import {
  type AgentProbe,
  type DebuggerService,
  MAX_EXPRESSION,
  MAX_MESSAGE,
  MAX_PROBE_MINUTES,
  MAX_PROBES_PER_SERVICE,
  parseProbeExpression,
  parseProbeMessage,
  PROBE_KINDS,
  PROBE_METRIC_TYPES,
  type Probe,
  type ProbeDetail,
  type ProbeInstance,
  probeProblem,
  type ProbeState,
} from '../../shared/debugger';

/** A process asks for its probes every 5 seconds. */
export const ALIVE_MS = 30_000;
const CACHE_MS = 2_000;

export type ProbeRow = typeof debuggerProbes.$inferSelect;

const optional = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
const expression = (what: string) =>
  z
    .string()
    .trim()
    .max(MAX_EXPRESSION)
    .superRefine((v, c) => {
      const problem = v ? probeProblem(() => parseProbeExpression(v)) : null;
      if (problem) c.addIssue({ code: 'custom', message: `${what}: ${problem}` });
    });

export const zProbe = z
  .object({
    name: z.string().trim().max(200).default(''),
    kind: z.enum(PROBE_KINDS).default('log'),
    service: z.string().trim().min(1, 'Choose a service').max(200),
    env: optional(200),
    file: z
      .string()
      .trim()
      .min(1, 'Enter a file')
      .max(500)
      .transform((f) => f.replace(/^(\.[\\/])+/, ''))
      .refine((f) => /[^\\/]$/.test(f), 'Enter the path of a file'),
    line: z.number().int().min(1).max(10_000_000),
    condition: expression('Condition').default(''),
    message: z
      .string()
      .trim()
      .max(MAX_MESSAGE)
      .superRefine((v, c) => {
        const problem = probeProblem(() => parseProbeMessage(v));
        if (problem) c.addIssue({ code: 'custom', message: `Message: ${problem}` });
      })
      .default(''),
    capture: z.boolean().default(false),
    metric: z
      .object({
        name: z
          .string()
          .trim()
          .max(200)
          .regex(/^[A-Za-z][A-Za-z0-9_.]*$/, 'A metric name starts with a letter and has letters, digits, dots and underscores'),
        type: z.enum(PROBE_METRIC_TYPES).default('count'),
        value: expression('Value').default(''),
      })
      .nullish()
      .transform((m) => m ?? null),
    minutes: z.number().int().min(1).max(MAX_PROBE_MINUTES).default(60),
  })
  .superRefine((p, c) => {
    if (p.kind === 'log' && !p.message) c.addIssue({ code: 'custom', path: ['message'], message: 'Enter a message' });
    if (p.kind === 'metric' && !p.metric) c.addIssue({ code: 'custom', path: ['metric'], message: 'Enter the name of the metric' });
    if (p.kind === 'metric' && p.metric && p.metric.type !== 'count' && !p.metric.value) {
      c.addIssue({ code: 'custom', path: ['metric', 'value'], message: `A ${p.metric.type} needs a value, e.g. order.total` });
    }
  })
  .transform((p) => (p.kind === 'log' ? { ...p, metric: null } : { ...p, message: '', capture: false }));

export type ProbeInput = z.infer<typeof zProbe>;

const defaultName = (p: ProbeInput) => (p.kind === 'metric' && p.metric ? p.metric.name : `${p.file.split(/[\\/]/).at(-1)}:${p.line}`);

/** The columns that a probe's definition fills. */
export function probeValues(p: ProbeInput) {
  const { minutes: _, ...values } = p;
  return { ...values, name: p.name || defaultName(p) };
}

/** What a change of these columns means to a process: a new revision, which replaces the probe. */
export const changesBehaviour = (a: ProbeRow, b: ReturnType<typeof probeValues>) =>
  (['kind', 'service', 'env', 'file', 'line', 'condition', 'message', 'capture'] as const).some((k) => a[k] !== b[k]) ||
  JSON.stringify(a.metric && [a.metric.name, a.metric.type, a.metric.value]) !== JSON.stringify(b.metric && [b.metric.name, b.metric.type, b.metric.value]);

/** Refuses one more active probe than a process takes. */
export async function assertRoom(ctx: Ctx, service: string, except?: string): Promise<void> {
  const active = await ctx.db
    .select({ id: debuggerProbes.id })
    .from(debuggerProbes)
    .where(and(eq(debuggerProbes.service, service), eq(debuggerProbes.enabled, true), gt(debuggerProbes.expiresAt, new Date())));
  if (active.filter((p) => p.id !== except).length >= MAX_PROBES_PER_SERVICE) {
    throw badRequest(`${service} has ${MAX_PROBES_PER_SERVICE} active probes, the most a service can have. Stop one of them first`);
  }
}

// ---------------------------------------------------------------- for processes

function toAgent(p: ProbeRow): AgentProbe {
  return {
    id: p.id,
    revision: p.revision,
    kind: p.kind,
    file: p.file,
    line: p.line,
    ...(p.condition ? { condition: parseProbeExpression(p.condition) } : {}),
    ...(p.kind === 'log' ? { message: parseProbeMessage(p.message), capture: p.capture } : {}),
    ...(p.metric ? { metric: { name: p.metric.name, type: p.metric.type, ...(p.metric.value ? { value: parseProbeExpression(p.metric.value) } : {}) } } : {}),
    expiresAt: p.expiresAt.getTime(),
  };
}

type Active = Array<{ env: string | null; probe: AgentProbe }>;
const ACTIVE = new WeakMap<Ctx, Map<string, { at: number; probes: Promise<Active> }>>();

/** Has the next poll see a change at once; other server processes do so within two seconds. */
export function forgetActiveProbes(ctx: Ctx): void {
  ACTIVE.delete(ctx);
}

/** The probes a process of this service has to run now, with a tag that changes when they do. */
export async function activeProbes(ctx: Ctx, service: string, env: string | null): Promise<{ probes: AgentProbe[]; etag: string }> {
  const now = Date.now();
  let cache = ACTIVE.get(ctx);
  if (!cache) ACTIVE.set(ctx, (cache = new Map()));
  let entry = cache.get(service);
  if (!entry || now - entry.at > CACHE_MS) {
    if (cache.size > 1000) cache.clear();
    const probes = ctx.db
      .select()
      .from(debuggerProbes)
      .where(and(eq(debuggerProbes.service, service), eq(debuggerProbes.enabled, true), gt(debuggerProbes.expiresAt, new Date(now))))
      .orderBy(asc(debuggerProbes.createdAt), asc(debuggerProbes.id))
      .then((list) => list.map((p) => ({ env: p.env, probe: toAgent(p) })));
    entry = { at: now, probes };
    cache.set(service, entry);
    probes.catch(() => cache.delete(service));
  }
  const probes = (await entry.probes)
    .filter((p) => (p.env === null || p.env === env) && p.probe.expiresAt > now)
    .slice(0, MAX_PROBES_PER_SERVICE)
    .map((p) => p.probe);
  return { probes, etag: createHash('sha256').update(JSON.stringify(probes)).digest('hex').slice(0, 24) };
}

// ---------------------------------------------------------------- for people

const alive = () => new Date(Date.now() - ALIVE_MS);

async function present(ctx: Ctx, list: Array<ProbeRow & { creator: string | null }>): Promise<Probe[]> {
  if (!list.length) return [];
  const ids = list.map((p) => p.id);
  const [states, counts] = await Promise.all([
    ctx.db
      .select({
        probeId: debuggerProbeStatus.probeId,
        state: debuggerProbeStatus.state,
        n: sql<number>`count(*)::int`,
        problem: sql<string | null>`max(${debuggerProbeStatus.message}) filter (where ${debuggerProbeStatus.state} = 'error')`,
      })
      .from(debuggerProbeStatus)
      .innerJoin(debuggerProbes, and(eq(debuggerProbes.id, debuggerProbeStatus.probeId), eq(debuggerProbes.revision, debuggerProbeStatus.revision)))
      .innerJoin(debuggerInstances, and(eq(debuggerInstances.id, debuggerProbeStatus.instance), gt(debuggerInstances.lastSeenAt, alive())))
      .where(inArray(debuggerProbeStatus.probeId, ids))
      .groupBy(debuggerProbeStatus.probeId, debuggerProbeStatus.state),
    ctx.db
      .select({ probeId: debuggerSnapshots.probeId, n: sql<number>`count(*)::int` })
      .from(debuggerSnapshots)
      .where(inArray(debuggerSnapshots.probeId, ids))
      .groupBy(debuggerSnapshots.probeId),
  ]);
  const now = Date.now();
  return list.map((p) => {
    const own = states.filter((s) => s.probeId === p.id);
    const running = p.enabled && p.expiresAt.getTime() > now;
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      service: p.service,
      env: p.env,
      file: p.file,
      line: p.line,
      condition: p.condition,
      message: p.message,
      capture: p.capture,
      metric: p.metric,
      enabled: p.enabled,
      expiresAt: p.expiresAt.toISOString(),
      expired: p.expiresAt.getTime() <= now,
      createdBy: p.createdBy && p.creator ? { id: p.createdBy, name: p.creator } : null,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      hits: p.hits,
      snapshots: counts.find((c) => c.probeId === p.id)?.n ?? 0,
      lastSnapshotAt: p.lastSnapshotAt?.toISOString() ?? null,
      states: running ? (Object.fromEntries(own.map((s) => [s.state, s.n])) as Partial<Record<ProbeState, number>>) : {},
      problem: running ? (own.find((s) => s.state === 'error')?.problem ?? null) : null,
    };
  });
}

const withCreator = (ctx: Ctx) =>
  ctx.db.select({ probe: debuggerProbes, creator: users.name }).from(debuggerProbes).leftJoin(users, eq(users.id, debuggerProbes.createdBy));

export interface ProbeFilter {
  service?: string;
  /** Running now, or over: stopped or past its time. */
  state?: 'active' | 'ended';
}

export async function listProbes(ctx: Ctx, f: ProbeFilter = {}): Promise<Probe[]> {
  const running = and(eq(debuggerProbes.enabled, true), gt(debuggerProbes.expiresAt, new Date()));
  const list = await withCreator(ctx)
    .where(and(f.service ? eq(debuggerProbes.service, f.service) : undefined, f.state === 'active' ? running : f.state === 'ended' ? sql`not (${running})` : undefined))
    .orderBy(desc(debuggerProbes.createdAt))
    .limit(500);
  return present(ctx, list.map((r) => ({ ...r.probe, creator: r.creator })));
}

export async function loadProbe(ctx: Ctx, id: string): Promise<ProbeRow | undefined> {
  const [row] = await ctx.db.select().from(debuggerProbes).where(eq(debuggerProbes.id, id));
  return row;
}

export async function probeDetail(ctx: Ctx, id: string): Promise<ProbeDetail | null> {
  const [row] = await withCreator(ctx).where(eq(debuggerProbes.id, id));
  if (!row) return null;
  const [[probe], statuses] = await Promise.all([
    present(ctx, [{ ...row.probe, creator: row.creator }]),
    ctx.db
      .select({ status: debuggerProbeStatus, process: debuggerInstances })
      .from(debuggerProbeStatus)
      .leftJoin(debuggerInstances, eq(debuggerInstances.id, debuggerProbeStatus.instance))
      .where(and(eq(debuggerProbeStatus.probeId, id), eq(debuggerProbeStatus.revision, row.probe.revision)))
      .orderBy(desc(debuggerProbeStatus.updatedAt))
      .limit(200),
  ]);
  const since = Date.now() - ALIVE_MS;
  const instances = statuses.map(({ status: s, process: p }): ProbeInstance => {
    const seen = p?.lastSeenAt ?? s.updatedAt;
    return {
      instance: s.instance,
      host: p?.host ?? null,
      env: p?.env ?? null,
      version: p?.version ?? null,
      language: p?.language ?? '',
      state: s.state,
      message: s.message,
      file: s.file,
      line: s.line,
      hits: s.hits,
      dropped: s.dropped,
      lastSeenAt: seen.toISOString(),
      alive: seen.getTime() > since,
    };
  });
  instances.sort((a, b) => Number(b.alive) - Number(a.alive) || b.hits - a.hits || a.instance.localeCompare(b.instance));
  return { ...probe!, instances, source: statuses.find((s) => s.status.source?.length)?.status.source ?? null };
}

/** Services with processes that asked for probes in the last day, connected ones first. */
export async function debuggerServices(ctx: Ctx): Promise<DebuggerService[]> {
  const distinct = (column: unknown) => sql<string[]>`coalesce(array_agg(distinct ${column}) filter (where ${column} is not null), '{}')`;
  const connected = sql<number>`(count(*) filter (where ${debuggerInstances.lastSeenAt} > ${alive().toISOString()}::timestamptz))::int`;
  const list = await ctx.db
    .select({
      service: debuggerInstances.service,
      envs: distinct(debuggerInstances.env),
      languages: distinct(debuggerInstances.language),
      versions: distinct(debuggerInstances.version),
      instances: connected,
      lastSeenAt: sql<string>`max(${debuggerInstances.lastSeenAt})`,
    })
    .from(debuggerInstances)
    .groupBy(debuggerInstances.service)
    .orderBy(desc(connected), asc(debuggerInstances.service))
    .limit(500);
  return list.map((s) => ({ ...s, lastSeenAt: new Date(s.lastSeenAt).toISOString() }));
}

const KEEP_SNAPSHOTS = 500;
const DAY = 86_400_000;

/** Keeps the newest snapshots of every probe for two weeks, ended probes for a month and lost processes for a day. */
export async function debuggerHousekeeping(ctx: Ctx, now = Date.now()): Promise<void> {
  const before = (days: number) => new Date(now - days * DAY);
  await ctx.db.execute(sql`
    delete from ${debuggerSnapshots} using (
      select id, row_number() over (partition by probe_id order by at desc, id desc) as n from ${debuggerSnapshots}
    ) ranked
    where ranked.id = ${debuggerSnapshots}.id and ranked.n > ${KEEP_SNAPSHOTS}`);
  await ctx.db.delete(debuggerSnapshots).where(lt(debuggerSnapshots.at, before(14)));
  await ctx.db.delete(debuggerProbes).where(lt(debuggerProbes.expiresAt, before(30)));
  await ctx.db.delete(debuggerInstances).where(lt(debuggerInstances.lastSeenAt, before(1)));
  await ctx.db
    .delete(debuggerProbeStatus)
    .where(and(lt(debuggerProbeStatus.updatedAt, before(1)), sql`not exists (select 1 from ${debuggerInstances} i where i.id = ${debuggerProbeStatus.instance})`));
}
