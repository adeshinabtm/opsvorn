// Background loops of the traces area: span/stat retention, the cross-batch dependency resolver and
// (on PGlite) table maintenance.
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { getTelemetryRetention } from '../retention';
import type { TelemetryRuntime } from '../runtime';
import { maintainTraceTables } from './maintenance';
import { addDep, edgeForPair, upsertDeps, type DepAgg } from './store';
import { DAY, hourRetentionDays, minuteRetentionDays } from './stats';

const DELETE_BATCH = 5000;
/** Upper bound of batches per table and run so one retention pass never monopolizes the database. */
const MAX_DELETE_BATCHES = 200;
const LINK_BATCH = 2000;
/** A resolver run keeps taking full batches for at most this long; the rest waits for the next run. */
const LINK_RUN_BUDGET_MS = 5_000;
/** Pending links whose parent has not arrived after this long are given up. */
const LINK_TTL_MS = 10 * 60_000;

async function deleteBatched(ctx: Ctx, table: SQL, where: SQL): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const res = await ctx.db.execute(sql`delete from ${table} where ctid in (select ctid from ${table} where ${where} limit ${DELETE_BATCH}) returning 1 as x`);
    const n = rows(res).length;
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

export interface TraceRetentionResult {
  spans: number;
  stats: number;
  deps: number;
  errorStats: number;
}

/**
 * Retention: spans follow spansDays; minute stats/dependencies keep max(spansDays, 7) days; hourly
 * stats/dependencies and error occurrences keep max(metricsRollupDays, 30) days. Error issues are kept.
 */
export async function applyTraceRetention(ctx: Ctx, now = Date.now()): Promise<TraceRetentionResult> {
  const r = await getTelemetryRetention(ctx);
  const at = (days: number) => sql`${new Date(now - days * DAY).toISOString()}::timestamptz`;
  const minuteCut = at(minuteRetentionDays(r.spansDays));
  const hourCut = at(hourRetentionDays(r.metricsRollupDays));
  const t = (name: string) => sql.raw(name);
  return {
    spans: await deleteBatched(ctx, t('spans'), sql`start_time < ${at(r.spansDays)}`),
    stats:
      (await deleteBatched(ctx, t('apm_stats'), sql`res = 60 and ts < ${minuteCut}`)) +
      (await deleteBatched(ctx, t('apm_stats'), sql`res = 3600 and ts < ${hourCut}`)),
    deps:
      (await deleteBatched(ctx, t('apm_deps'), sql`res = 60 and ts < ${minuteCut}`)) +
      (await deleteBatched(ctx, t('apm_deps'), sql`res = 3600 and ts < ${hourCut}`)),
    errorStats: await deleteBatched(ctx, t('error_stats'), sql`ts < ${hourCut}`),
  };
}

interface PendingRow {
  trace_id: string;
  span_id: string;
  service: string;
  kind: string;
  peer_service: string | null;
  status: string;
  duration_ms: number;
  env: string | null;
  start_us: number;
  p_service: string;
  p_kind: string;
  p_peer: string | null;
  p_status: string;
  p_duration: number;
}

/** Resolves up to LINK_BATCH pending links whose parent is stored; returns how many were found and claimed. */
async function resolveLinkBatch(ctx: Ctx): Promise<{ found: number; claimed: number }> {
  const pending = rows<PendingRow>(
    await ctx.db.execute(sql`
      select l.trace_id, l.span_id, l.service, l.kind, l.peer_service, l.status, l.duration_ms::float8 as duration_ms, l.env,
        (extract(epoch from l.start_time) * 1000000)::float8 as start_us,
        p.service as p_service, p.kind as p_kind, p.peer_service as p_peer, p.status as p_status, p.duration_ms::float8 as p_duration
      from apm_pending_links l
      join spans p on p.trace_id = l.trace_id and p.span_id = l.parent_span_id
      order by l.ingested_at
      limit ${LINK_BATCH}`),
  );
  if (!pending.length) return { found: 0, claimed: 0 };
  const byKey = new Map(pending.map((p) => [`${p.trace_id}:${p.span_id}`, p]));
  let claimedCount = 0;
  await ctx.db.transaction(async (tx) => {
    // Keys travel as two comma-separated lists (ids are hex): long row-constructor IN lists fail on PGlite.
    const claimed = rows<{ trace_id: string; span_id: string }>(
      await tx.execute(sql`
        delete from apm_pending_links
        where (trace_id, span_id) in (
          select * from unnest(string_to_array(${pending.map((p) => p.trace_id).join(',')}, ','), string_to_array(${pending.map((p) => p.span_id).join(',')}, ','))
        )
        returning trace_id, span_id`),
    );
    const deps = new Map<string, DepAgg>();
    for (const c of claimed) {
      const p = byKey.get(`${c.trace_id}:${c.span_id}`);
      if (!p) continue;
      const edge = edgeForPair(
        { service: p.p_service, kind: p.p_kind, peerService: p.p_peer, status: p.p_status, durationMs: Number(p.p_duration) },
        { service: p.service, kind: p.kind, peerService: p.peer_service, status: p.status, durationMs: Number(p.duration_ms), env: p.env, startUs: Number(p.start_us) },
      );
      if (edge) addDep(deps, edge);
    }
    await upsertDeps(tx, deps);
    claimedCount = claimed.length;
  });
  return { found: pending.length, claimed: claimedCount };
}

/**
 * Records the dependencies of server/consumer spans whose parent arrived in another write batch (or
 * was written after them), from apm_pending_links. Each link is claimed by deleting it in the same
 * transaction as the dependency upsert, so concurrent or repeated runs never double count. Links whose
 * parent has not arrived within LINK_TTL_MS are dropped.
 */
export async function resolvePendingLinks(ctx: Ctx, now = Date.now()): Promise<{ resolved: number; expired: number }> {
  const started = Date.now();
  let resolved = 0;
  for (;;) {
    const batch = await resolveLinkBatch(ctx);
    resolved += batch.claimed;
    if (batch.found < LINK_BATCH || Date.now() - started > LINK_RUN_BUDGET_MS) break;
  }
  const expired = await deleteBatched(ctx, sql.raw('apm_pending_links'), sql`ingested_at < ${new Date(now - LINK_TTL_MS).toISOString()}::timestamptz`);
  return { resolved, expired };
}

/** Background loops and listeners for the traces area (see ../runtime.ts). */
export const tracesRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'apm-links', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => resolvePendingLinks(ctx) },
    { name: 'apm-retention', intervalMs: 10 * 60_000, leaderOnly: true, firstDelayMs: 90_000, fn: () => applyTraceRetention(ctx) },
    // Postgres has autovacuum; embedded PGlite needs explicit VACUUM/ANALYZE (see maintenance.ts).
    ...(ctx.dbKind === 'pglite'
      ? [{ name: 'apm-maintenance', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => maintainTraceTables(ctx) }]
      : []),
  ],
  services: () => [],
};
