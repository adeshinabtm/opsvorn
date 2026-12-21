// Custom evaluations (LLM-as-a-judge results, user feedback…) submitted through the API.
import { sql, type SQL } from 'drizzle-orm';
import { llmEvaluations, llmSpans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { LlmEvaluation, LlmEvaluationInput, LlmEvaluationSummary, LlmMetricType } from '../../shared/llm';
import { chunks, ms, num, numOrNull, rows, textArray } from './sql';

export const MAX_EVALUATIONS_PER_REQUEST = 1000;

const E = llmEvaluations;

type Row = Record<string, unknown>;

function toEvaluation(r: Row): LlmEvaluation {
  const type = r.metric_type as LlmMetricType;
  const value = type === 'score' ? num(r.score_value) : type === 'boolean' ? Boolean(r.boolean_value) : String(r.categorical_value ?? '');
  return {
    traceId: r.trace_id as string,
    spanId: r.span_id as string,
    label: r.label as string,
    metricType: type,
    value,
    tags: (r.tags as Record<string, string>) ?? {},
    source: (r.source as string) ?? '',
    timestamp: ms(r.timestamp),
  };
}

/**
 * Stores evaluations; the latest timestamp wins per (span, label). `matched` counts evaluations
 * whose span is a known LLM span (others are kept: the span may arrive later or have expired).
 */
export async function submitEvaluations(
  ctx: Pick<Ctx, 'db'>,
  items: LlmEvaluationInput[],
  source: string,
  now = Date.now(),
): Promise<{ accepted: number; matched: number }> {
  const latest = new Map<string, LlmEvaluationInput & { timestamp: number }>();
  for (const it of items) {
    const item = { ...it, traceId: it.traceId.toLowerCase(), spanId: it.spanId.toLowerCase(), timestamp: it.timestamp ?? now };
    const key = `${item.traceId}:${item.spanId}:${item.label}`;
    const prev = latest.get(key);
    if (!prev || prev.timestamp <= item.timestamp) latest.set(key, item);
  }
  const list = [...latest.values()];
  for (const part of chunks(list, 500)) {
    await ctx.db
      .insert(E)
      .values(
        part.map((e) => ({
          traceId: e.traceId,
          spanId: e.spanId,
          label: e.label,
          metricType: e.metricType,
          scoreValue: e.metricType === 'score' ? Number(e.value) : null,
          categoricalValue: e.metricType === 'categorical' ? String(e.value) : null,
          booleanValue: e.metricType === 'boolean' ? Boolean(e.value) : null,
          tags: e.tags ?? {},
          source,
          timestamp: new Date(e.timestamp),
        })),
      )
      .onConflictDoUpdate({
        target: [E.traceId, E.spanId, E.label],
        set: {
          metricType: sql`excluded.metric_type`,
          scoreValue: sql`excluded.score_value`,
          categoricalValue: sql`excluded.categorical_value`,
          booleanValue: sql`excluded.boolean_value`,
          tags: sql`excluded.tags`,
          source: sql`excluded.source`,
          timestamp: sql`excluded.timestamp`,
        },
        setWhere: sql`${E.timestamp} <= excluded.timestamp`,
      });
  }
  let matched = 0;
  const traceIds = [...new Set(list.map((e) => e.traceId))];
  const known = new Set<string>();
  for (const part of chunks(traceIds, 500)) {
    const found = await rows<{ trace_id: string; span_id: string }>(
      ctx.db,
      sql`select ${llmSpans.traceId} as trace_id, ${llmSpans.spanId} as span_id from ${llmSpans} where ${llmSpans.traceId} = any(${textArray(part)}::text[])`,
    );
    for (const f of found) known.add(`${f.trace_id}:${f.span_id}`);
  }
  for (const e of list) if (known.has(`${e.traceId}:${e.spanId}`)) matched++;
  return { accepted: items.length, matched };
}

const COLUMNS = sql`${E.traceId} as trace_id, ${E.spanId} as span_id, ${E.label} as label, ${E.metricType} as metric_type, ${E.scoreValue} as score_value,
  ${E.categoricalValue} as categorical_value, ${E.booleanValue} as boolean_value, ${E.tags} as tags, ${E.source} as source, ${E.timestamp} as timestamp`;

/** Evaluations of a trace (optionally one span), oldest first. */
export async function evaluationsFor(ctx: Pick<Ctx, 'db'>, traceIds: string[], spanId?: string): Promise<LlmEvaluation[]> {
  if (!traceIds.length) return [];
  const found = await rows(
    ctx.db,
    sql`select ${COLUMNS} from ${E} where ${E.traceId} = any(${textArray(traceIds)}::text[])${spanId ? sql` and ${E.spanId} = ${spanId}` : sql``}
      order by ${E.timestamp}, ${E.label} limit 2000`,
  );
  return found.map(toEvaluation);
}

/**
 * Per-label summaries of evaluations in a time range; `spanCond` (over llm_spans) keeps evaluations
 * of matching spans only.
 */
export async function evaluationSummaries(ctx: Pick<Ctx, 'db'>, from: number, to: number, spanCond?: SQL): Promise<LlmEvaluationSummary[]> {
  const where = sql`${E.timestamp} >= ${new Date(from).toISOString()}::timestamptz and ${E.timestamp} < ${new Date(to).toISOString()}::timestamptz${
    spanCond
      ? sql` and exists (select 1 from ${llmSpans} where ${llmSpans.traceId} = ${E.traceId} and ${llmSpans.spanId} = ${E.spanId} and ${spanCond})`
      : sql``
  }`;
  const [summary, top] = await Promise.all([
    rows(
      ctx.db,
      sql`select ${E.label} as label, ${E.metricType} as metric_type, count(*) as n, avg(${E.scoreValue}) as avg_score,
        avg(case when ${E.booleanValue} then 1.0 else 0.0 end) filter (where ${E.metricType} = 'boolean') as true_share
        from ${E} where ${where} group by 1, 2 order by n desc, label limit 30`,
    ),
    rows(
      ctx.db,
      sql`select ${E.label} as label, ${E.categoricalValue} as value, count(*) as n from ${E}
        where ${where} and ${E.metricType} = 'categorical' group by 1, 2 order by n desc, 2 limit 300`,
    ),
  ]);
  return summary.map((r) => {
    const type = r.metric_type as LlmMetricType;
    return {
      label: r.label as string,
      metricType: type,
      count: num(r.n),
      avg: type === 'score' ? numOrNull(r.avg_score) : type === 'boolean' ? numOrNull(r.true_share) : null,
      top:
        type === 'categorical'
          ? top
              .filter((t) => t.label === r.label)
              .slice(0, 5)
              .map((t) => ({ value: String(t.value ?? ''), count: num(t.n) }))
          : [],
    };
  });
}
