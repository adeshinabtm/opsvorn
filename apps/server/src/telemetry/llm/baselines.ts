// Per-model latency, cost and token baselines (p95 over the last 24 hours) used by the slow and
// expensive checks. Refreshed in the background so ingest never waits for them.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { num, numOrNull, rows } from './sql';

export interface ModelBaseline {
  /** Successful calls in the window. */
  n: number;
  p95DurationMs: number;
  p95CostUsd: number | null;
  p95Tokens: number | null;
}

const WINDOW_MS = 24 * 3600_000;
const store = new WeakMap<object, Map<string, ModelBaseline>>();

export function getBaselines(ctx: Pick<Ctx, 'db'>): Map<string, ModelBaseline> {
  return store.get(ctx.db) ?? new Map();
}

export async function refreshLlmBaselines(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<Map<string, ModelBaseline>> {
  const res = await rows(
    ctx.db,
    sql`
    select model,
           count(*)::int as n,
           percentile_cont(0.95) within group (order by duration_ms) as p95_duration,
           percentile_cont(0.95) within group (order by cost_usd) as p95_cost,
           percentile_cont(0.95) within group (order by total_tokens) as p95_tokens
    from llm_spans
    where start_time >= ${new Date(now - WINDOW_MS).toISOString()}::timestamptz
      and start_time <= ${new Date(now).toISOString()}::timestamptz
      and kind in ('llm', 'embedding') and status = 'ok' and model is not null
    group by model
    order by count(*) desc
    limit 2000`,
  );
  const map = new Map<string, ModelBaseline>();
  for (const r of res) {
    map.set(String(r.model), { n: num(r.n), p95DurationMs: num(r.p95_duration), p95CostUsd: numOrNull(r.p95_cost), p95Tokens: numOrNull(r.p95_tokens) });
  }
  store.set(ctx.db, map);
  return map;
}
