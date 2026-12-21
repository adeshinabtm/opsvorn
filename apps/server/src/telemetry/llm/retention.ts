// LLM Observability retention: spans, content and interactions by start time, evaluations by
// submission time, all after telemetry retention's llmDays.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { getTelemetryRetention } from '../retention';
import { rows } from './sql';

const DAY = 86_400_000;
const DELETE_BATCH = 5000;
/** Upper bound of batches per table and run so one pass never monopolizes the database. */
const MAX_DELETE_BATCHES = 200;

async function deleteBatched(ctx: Pick<Ctx, 'db'>, table: string, where: SQL): Promise<number> {
  const t = sql.raw(table);
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const n = (await rows(ctx.db, sql`delete from ${t} where ctid in (select ctid from ${t} where ${where} limit ${DELETE_BATCH}) returning 1 as x`)).length;
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

export interface LlmRetentionResult {
  spans: number;
  content: number;
  traces: number;
  evaluations: number;
}

export async function applyLlmRetention(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<LlmRetentionResult> {
  const { llmDays } = await getTelemetryRetention(ctx);
  const cut = sql`${new Date(now - llmDays * DAY).toISOString()}::timestamptz`;
  return {
    content: await deleteBatched(ctx, 'llm_span_content', sql`start_time < ${cut}`),
    spans: await deleteBatched(ctx, 'llm_spans', sql`start_time < ${cut}`),
    // an interaction goes once its last span has expired
    traces: await deleteBatched(ctx, 'llm_traces', sql`end_time < ${cut}`),
    evaluations: await deleteBatched(ctx, 'llm_evaluations', sql`timestamp < ${cut}`),
  };
}
