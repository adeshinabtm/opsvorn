// What processes with the live debugger send: how they do with their probes, and what log points recorded.
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { debuggerInstances, debuggerProbes, debuggerProbeStatus, debuggerSnapshots } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  PROBE_STATES,
  type ProbeFrame,
  type ProbeSnapshot,
  type ProbeSnapshotDetail,
  type ProbeValue,
  probeValueText,
} from '../../shared/debugger';
import { writeLogs } from '../logs/store';
import type { LogInput } from '../types';
import { scanLog } from '../pipelines/sds';
import { getPipelinesConfig } from '../pipelines/state';

const HEARTBEAT_MS = 10_000;
const DAY = 86_400_000;
const MAX_VALUES = 3000;
const MAX_DEPTH = 8;
const SKIPPED = new Set(['depth', 'redacted', 'getter', 'proxy', 'limit', 'error']);

/** Cuts a text and replaces what PostgreSQL can't store. */
const clean = (s: string, max: number) => s.slice(0, max).replace(/\0|\p{Cs}/gu, '\ufffd');
const text = (max: number) => z.string().transform((s) => clean(s, max));
const optional = (max: number) => text(max).nullish().transform((v) => v?.trim() || null);
const required = (max: number) => text(max).transform((v) => v.trim()).pipe(z.string().min(1));
const line = z.number().int().min(1).max(100_000_000);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const identity = {
  service: required(200),
  env: optional(200),
  version: optional(200),
  host: optional(255),
  language: text(40).default(''),
  instance: required(200),
};

export const zPoll = z.object({ ...identity, sdk_version: optional(60) });

export const zStatus = z.object({
  ...identity,
  probes: z
    .array(
      z.object({
        id: z.string().uuid(),
        revision: z.number().int().min(0),
        state: z.enum(PROBE_STATES),
        message: optional(1000),
        file: optional(1000),
        line: line.nullish().transform((v) => v ?? null),
        source: z
          .array(z.object({ line, text: text(500) }))
          .max(40)
          .nullish()
          .transform((v) => (v?.length ? v : null)),
        hits: count.default(0),
        dropped: count.default(0),
      }),
    )
    .max(100),
});

export const zSnapshots = z.object({
  ...identity,
  snapshots: z
    .array(
      z.object({
        probe: z.string().uuid(),
        revision: z.number().int().min(0).default(0),
        at: z.number(),
        message: text(8000),
        trace: z.string().regex(/^[0-9a-f]{32}$/).nullish().catch(null),
        span: z.string().regex(/^[0-9a-f]{16}$/).nullish().catch(null),
        variables: z.record(z.string(), z.unknown()).nullish(),
        stack: z
          .array(z.object({ function: text(300).default(''), file: optional(1000), line: line.nullish().transform((v) => v ?? null), library: z.boolean().optional() }))
          .max(100)
          .nullish(),
      }),
    )
    .max(100),
});

const SEEN = new WeakMap<Ctx, Map<string, number>>();

/** Notes that a process is there. */
export async function heartbeat(ctx: Ctx, p: z.infer<typeof zPoll>, now = Date.now()): Promise<void> {
  let seen = SEEN.get(ctx);
  if (!seen) SEEN.set(ctx, (seen = new Map()));
  const key = JSON.stringify([p.instance, p.service, p.env, p.version, p.host]);
  if (now - (seen.get(key) ?? 0) < HEARTBEAT_MS) return;
  if (seen.size > 20_000) seen.clear();
  seen.set(key, now);
  const values = { service: p.service, env: p.env, version: p.version, host: p.host, language: p.language, sdkVersion: p.sdk_version, lastSeenAt: new Date(now) };
  await ctx.db
    .insert(debuggerInstances)
    .values({ id: p.instance, ...values, firstSeenAt: new Date(now) })
    .onConflictDoUpdate({ target: debuggerInstances.id, set: values });
}

/** Keeps the state of the current revision of each probe, and adds what the process counted since its last report. */
export async function saveStatus(ctx: Ctx, body: z.infer<typeof zStatus>): Promise<void> {
  if (!body.probes.length) return;
  const reports = [...new Map(body.probes.map((p) => [p.id, p])).values()];
  await ctx.db.transaction(async (tx) => {
    const ids = reports.map((p) => p.id);
    // In one order for every process, so that two reports never wait for each other.
    const probes = await tx
      .select({ id: debuggerProbes.id, revision: debuggerProbes.revision })
      .from(debuggerProbes)
      .where(and(inArray(debuggerProbes.id, ids), eq(debuggerProbes.service, body.service)))
      .orderBy(debuggerProbes.id)
      .for('update');
    const before = await tx
      .select()
      .from(debuggerProbeStatus)
      .where(and(eq(debuggerProbeStatus.instance, body.instance), inArray(debuggerProbeStatus.probeId, ids)));
    for (const { id, revision } of probes) {
      const report = reports.find((r) => r.id === id)!;
      if (report.revision !== revision) continue;
      const last = before.find((s) => s.probeId === id && s.revision === revision);
      const { id: _, source, ...rest } = report;
      const hits = Math.max(rest.hits, last?.hits ?? 0);
      const dropped = Math.max(rest.dropped, last?.dropped ?? 0);
      const values = { ...rest, hits, dropped, source: source ?? last?.source ?? null, updatedAt: new Date() };
      await tx
        .insert(debuggerProbeStatus)
        .values({ probeId: id, instance: body.instance, ...values })
        .onConflictDoUpdate({ target: [debuggerProbeStatus.probeId, debuggerProbeStatus.instance], set: values });
      const more = hits - (last?.hits ?? 0);
      const moreDropped = dropped - (last?.dropped ?? 0);
      if (more || moreDropped) {
        await tx
          .update(debuggerProbes)
          .set({ hits: sql`${debuggerProbes.hits} + ${more}`, dropped: sql`${debuggerProbes.dropped} + ${moreDropped}` })
          .where(eq(debuggerProbes.id, id));
      }
    }
  });
}

/** Rebuilds a recorded value from what was sent, so that nothing unexpected is stored or shown. */
export function readValue(raw: unknown, budget = { left: MAX_VALUES }, depth = 0): ProbeValue {
  if (!raw || typeof raw !== 'object' || --budget.left < 0 || depth > MAX_DEPTH) return { type: '', skipped: 'limit' };
  const v = raw as Record<string, unknown>;
  const out: ProbeValue = { type: typeof v.type === 'string' ? clean(v.type, 100) : '' };
  if (typeof v.value === 'string') out.value = clean(v.value, 2000);
  if (typeof v.size === 'number' && v.size >= 0) out.size = v.size;
  if (typeof v.skipped === 'string' && SKIPPED.has(v.skipped)) out.skipped = v.skipped as ProbeValue['skipped'];
  const nested = (x: unknown) => readValue(x, budget, depth + 1);
  if (v.fields && typeof v.fields === 'object') out.fields = readFields(v.fields, budget, depth + 1);
  else if (Array.isArray(v.items)) out.items = v.items.slice(0, Math.max(0, budget.left)).map(nested);
  else if (Array.isArray(v.entries)) {
    out.entries = v.entries.filter((e): e is [unknown, unknown] => Array.isArray(e) && e.length === 2).slice(0, Math.max(0, budget.left)).map(([k, x]) => [nested(k), nested(x)]);
  }
  return out;
}

function readFields(raw: object, budget = { left: MAX_VALUES }, depth = 0): Record<string, ProbeValue> {
  const entries: Array<[string, ProbeValue]> = [];
  for (const [name, value] of Object.entries(raw)) {
    if (budget.left <= 0) break;
    entries.push([clean(name, 200), readValue(value, budget, depth)]);
  }
  return Object.fromEntries(entries);
}

const NUMBERS = new Set(['number', 'int', 'float']);
const BOOLEANS = new Set(['boolean', 'bool']);
const NOTHING = new Set(['null', 'undefined', 'NoneType']);

/** The value as attributes of a log: searchable as @vars.order.total:>100. */
function plain(v: ProbeValue): unknown {
  if (v.skipped) return v.skipped === 'redacted' ? '[redacted]' : undefined;
  if (v.fields) return Object.fromEntries(Object.entries(v.fields).map(([k, f]) => [k, plain(f)]));
  if (v.items) return v.items.map((i) => plain(i) ?? null);
  if (v.entries) return Object.fromEntries(v.entries.map(([k, x]) => [k.value ?? probeValueText(k), plain(x)]));
  if (NOTHING.has(v.type)) return null;
  if (BOOLEANS.has(v.type)) return v.value === 'true' || v.value === 'True';
  if (NUMBERS.has(v.type) && v.value !== undefined && Number.isFinite(Number(v.value))) return Number(v.value);
  return v.value;
}

/** Stores snapshots, and their messages as logs of the service. */
export async function saveSnapshots(ctx: Ctx, body: z.infer<typeof zSnapshots>, now = Date.now()): Promise<{ accepted: number }> {
  if (!body.snapshots.length) return { accepted: 0 };
  const probes = await ctx.db
    .select()
    .from(debuggerProbes)
    .where(and(inArray(debuggerProbes.id, [...new Set(body.snapshots.map((s) => s.probe))]), eq(debuggerProbes.service, body.service)));
  const byId = new Map(probes.map((p) => [p.id, p]));
  const { rules } = (await getPipelinesConfig(ctx)).logs;

  const logs: LogInput[] = [];
  const rows: Array<typeof debuggerSnapshots.$inferInsert> = [];
  for (const s of body.snapshots) {
    const probe = byId.get(s.probe);
    if (!probe) continue;
    const at = s.at > now || s.at < now - DAY ? now : s.at;
    const variables = s.variables && Object.keys(s.variables).length ? readFields(s.variables) : null;
    const attributes = {
      probe: { id: probe.id, name: probe.name, file: probe.file, line: probe.line },
      ...(variables ? { vars: Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, plain(v)])) } : {}),
    };
    const place = { env: body.env, host: body.host, traceId: s.trace ?? null, spanId: s.span ?? null };
    logs.push({ timestamp: at, status: 'info', message: s.message, service: body.service, source: 'debugger', ...place, attributes, tags: body.version ? { version: body.version } : {} });
    // The sensitive data scanner reads what is kept here as it reads the log.
    const work = { timestamp: at, status: 'info' as const, message: s.message, service: body.service, source: 'debugger', ...place, attributes: { vars: variables ?? {} } as Record<string, unknown>, tags: {} };
    if (rules.length) scanLog(work, rules);
    rows.push({
      probeId: probe.id,
      revision: s.revision || probe.revision,
      at: new Date(at),
      message: work.message,
      version: body.version,
      instance: body.instance,
      ...place,
      variables: variables ? (work.attributes.vars as Record<string, ProbeValue>) : null,
      stack: (s.stack as ProbeFrame[] | null | undefined) ?? null,
    });
  }
  if (!rows.length) return { accepted: 0 };
  await ctx.db.insert(debuggerSnapshots).values(rows);
  for (const id of byId.keys()) {
    const newest = Math.max(...rows.filter((r) => r.probeId === id).map((r) => r.at.getTime()));
    if (Number.isFinite(newest)) {
      await ctx.db
        .update(debuggerProbes)
        .set({ lastSnapshotAt: new Date(newest) })
        .where(and(eq(debuggerProbes.id, id), or(sql`${debuggerProbes.lastSnapshotAt} is null`, lt(debuggerProbes.lastSnapshotAt, new Date(newest)))));
    }
  }
  await writeLogs(ctx, logs).catch((err) => ctx.log.error(`debugger: storing ${logs.length} logs of log points failed: ${errorMessage(err)}`));
  return { accepted: rows.length };
}

// ---------------------------------------------------------------- reading

const PREVIEW = 6;

export async function listSnapshots(ctx: Ctx, probeId: string, opts: { limit: number; before?: string; q?: string }): Promise<ProbeSnapshot[]> {
  const t = debuggerSnapshots;
  const like = opts.q ? `%${opts.q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const last = opts.before ? ctx.db.select({ at: t.at }).from(t).where(and(eq(t.id, opts.before), eq(t.probeId, probeId))) : null;
  const list = await ctx.db
    .select()
    .from(t)
    .where(
      and(
        eq(t.probeId, probeId),
        last ? sql`(${t.at}, ${t.id}) < ((${last}), ${opts.before}::uuid)` : undefined,
        like ? sql`(${t.message} ilike ${like} or ${t.variables}::text ilike ${like})` : undefined,
      ),
    )
    .orderBy(desc(t.at), desc(t.id))
    .limit(opts.limit);
  return list.map(({ stack: _, revision: __, variables, ...s }) => ({
    ...s,
    at: s.at.toISOString(),
    preview: Object.entries(variables ?? {})
      .slice(0, PREVIEW)
      .map(([name, v]) => [name, probeValueText(v).slice(0, 120)]),
    variables: Object.keys(variables ?? {}).length,
  }));
}

export async function snapshotDetail(ctx: Ctx, probeId: string, id: string): Promise<ProbeSnapshotDetail | null> {
  const t = debuggerSnapshots;
  const [row] = await ctx.db.select().from(t).where(and(eq(t.id, id), eq(t.probeId, probeId)));
  if (!row) return null;
  const { revision: _, ...s } = row;
  return { ...s, at: s.at.toISOString(), preview: [] };
}
