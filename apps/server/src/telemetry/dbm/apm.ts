// APM ⇄ DBM: the services and traces whose client spans ran a normalized query.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { querySignature, type DbmCallers, type DbmCallerService, type DbmCallerTrace } from '../../shared/dbm';
import { at, ms, num, rows } from './sql';

const SCAN_LIMIT = 5000;
const TRACE_LIMIT = 10;
const POSTGRES_SYSTEMS = ['postgresql', 'postgres'];

interface SpanRow {
  trace_id: string;
  span_id: string;
  service: string;
  resource: string;
  duration_ms: number | string;
  start_time: unknown;
  status: string;
  env: string | null;
  statement: string | null;
}

/** Signature of a span's statement; the cache keeps repeated statements cheap. */
function signer(): (statement: string) => string {
  const cache = new Map<string, string>();
  return (statement) => {
    let sig = cache.get(statement);
    if (sig === undefined) {
      sig = querySignature(statement);
      if (cache.size < 20_000) cache.set(statement, sig);
    }
    return sig;
  };
}

function p95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
}

/**
 * Client spans from APM whose statement normalizes to `signature`. Statements are obfuscated at intake
 * (literals become `?`), which normalizes to the same signature as pg_stat_statements' `$1` text.
 * `table` narrows the scan to statements that mention it.
 */
export async function callersOf(ctx: Ctx, signature: string, opts: { from: number; to: number; table?: string | null }): Promise<DbmCallers> {
  const needle = opts.table ? `%${opts.table.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const list = await rows<SpanRow>(
    ctx.db,
    sql`SELECT trace_id, span_id, service, resource, duration_ms, start_time, status, env,
          coalesce(attributes->>'db.query.text', attributes->>'db.statement') AS statement
        FROM spans
        WHERE start_time >= ${at(opts.from)} AND start_time < ${at(opts.to)}
          AND kind = 'client'
          AND coalesce(attributes->>'db.system', attributes->>'db.system.name') IN (${sql.join(
            POSTGRES_SYSTEMS.map((s) => sql`${s}`),
            sql`, `,
          )})
          AND coalesce(attributes->>'db.query.text', attributes->>'db.statement') IS NOT NULL
          ${needle ? sql`AND coalesce(attributes->>'db.query.text', attributes->>'db.statement') ILIKE ${needle}` : sql``}
        ORDER BY start_time DESC
        LIMIT ${SCAN_LIMIT + 1}`,
  );
  const truncated = list.length > SCAN_LIMIT;
  const scanned = truncated ? list.slice(0, SCAN_LIMIT) : list;
  const sign = signer();
  const byService = new Map<string, { env: string | null; durations: number[]; errors: number }>();
  const matches: DbmCallerTrace[] = [];
  for (const r of scanned) {
    if (!r.statement || sign(r.statement) !== signature) continue;
    const durationMs = num(r.duration_ms);
    const error = r.status === 'error';
    const key = `${r.service}\u0000${r.env ?? ''}`;
    const agg = byService.get(key) ?? { env: r.env, durations: [], errors: 0 };
    agg.durations.push(durationMs);
    if (error) agg.errors++;
    byService.set(key, agg);
    matches.push({ traceId: r.trace_id, spanId: r.span_id, service: r.service, resource: r.resource, durationMs, start: ms(r.start_time), error });
  }
  const services: DbmCallerService[] = [...byService.entries()]
    .map(([key, a]) => ({
      service: key.split('\u0000')[0]!,
      env: a.env,
      spans: a.durations.length,
      avgMs: a.durations.reduce((s, d) => s + d, 0) / a.durations.length,
      p95Ms: p95(a.durations),
      errors: a.errors,
    }))
    .sort((a, b) => b.spans - a.spans);
  const seen = new Set<string>();
  const traces = matches
    .sort((a, b) => Number(b.error) - Number(a.error) || b.durationMs - a.durationMs)
    .filter((t) => (seen.has(t.traceId) ? false : (seen.add(t.traceId), true)))
    .slice(0, TRACE_LIMIT);
  return { services, traces, scanned: scanned.length, truncated };
}
