// Ingestion statistics for Ingestion control: spans received, stored and estimated (weighted) per
// minute, service, environment and sampling mechanism, plus the bytes they arrived in. deliver()
// records every span batch in memory; the wire runtime flushes the counters to sampling_stats (an
// additive upsert, so several instances can share the table) and the adaptive sampler reads them.
import { lt, sql } from 'drizzle-orm';
import { samplingStats } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { SpanInput } from '../types';

export interface SamplingCounts {
  spans: number;
  keptSpans: number;
  estSpans: number;
  traces: number;
  keptTraces: number;
  estTraces: number;
  bytes: number;
}

export interface SamplingStatRow extends SamplingCounts {
  /** Minute bucket, epoch ms. */
  ts: number;
  service: string;
  env: string;
  mechanism: string;
}

const MINUTE = 60_000;
/** Spans dated further from now than this are counted in the current minute. */
const MAX_PAST_MS = 6 * 3_600_000;
const MAX_FUTURE_MS = 10 * MINUTE;
/** Rows kept in memory between flushes; the oldest minutes are dropped beyond this. */
const MAX_ROWS = 20_000;
const UPSERT_CHUNK = 500;

export class SamplingStatsTracker {
  private rows = new Map<string, SamplingStatRow>();

  /** Counts one delivered span batch; `bytes` is the request size, shared evenly by its spans. */
  record(spans: SpanInput[], bytes: number, now = Date.now()): void {
    if (!spans.length) return;
    const share = Number.isFinite(bytes) && bytes > 0 ? bytes / spans.length : 0;
    const current = Math.floor(now / MINUTE) * MINUTE;
    for (const s of spans) {
      const startMs = s.startUs / 1000;
      const ts = Number.isFinite(startMs) && startMs >= now - MAX_PAST_MS && startMs <= now + MAX_FUTURE_MS ? Math.floor(startMs / MINUTE) * MINUTE : current;
      const service = typeof s.service === 'string' && s.service ? s.service : 'unknown_service';
      const env = s.env ?? '';
      const mechanism = s.sampling ?? 'none';
      const key = `${ts}|${service}|${env}|${mechanism}`;
      let row = this.rows.get(key);
      if (!row) {
        row = { ts, service, env, mechanism, spans: 0, keptSpans: 0, estSpans: 0, traces: 0, keptTraces: 0, estTraces: 0, bytes: 0 };
        this.rows.set(key, row);
      }
      const weight = typeof s.weight === 'number' && s.weight >= 1 ? Math.min(10_000, Math.floor(s.weight)) : 1;
      const kept = s.keep !== false;
      row.spans += 1;
      row.estSpans += weight;
      row.bytes += share;
      if (kept) row.keptSpans += 1;
      if (!s.parentSpanId) {
        row.traces += 1;
        row.estTraces += weight;
        if (kept) row.keptTraces += 1;
      }
    }
    if (this.rows.size > MAX_ROWS) this.trim();
  }

  private trim(): void {
    const sorted = [...this.rows.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (const [key] of sorted.slice(0, this.rows.size - MAX_ROWS)) this.rows.delete(key);
  }

  get size(): number {
    return this.rows.size;
  }

  /** Takes the pending rows (restore() them if writing fails). */
  drain(): SamplingStatRow[] {
    const out = [...this.rows.values()];
    this.rows.clear();
    return out;
  }

  /** Adds rows back after a failed flush. */
  restore(rows: SamplingStatRow[]): void {
    for (const r of rows) {
      const key = `${r.ts}|${r.service}|${r.env}|${r.mechanism}`;
      const cur = this.rows.get(key);
      if (!cur) this.rows.set(key, { ...r });
      else {
        cur.spans += r.spans;
        cur.keptSpans += r.keptSpans;
        cur.estSpans += r.estSpans;
        cur.traces += r.traces;
        cur.keptTraces += r.keptTraces;
        cur.estTraces += r.estTraces;
        cur.bytes += r.bytes;
      }
    }
    if (this.rows.size > MAX_ROWS) this.trim();
  }
}

const trackers = new WeakMap<Ctx, SamplingStatsTracker>();

export function samplingStatsTracker(ctx: Ctx): SamplingStatsTracker {
  let t = trackers.get(ctx);
  if (!t) {
    t = new SamplingStatsTracker();
    trackers.set(ctx, t);
  }
  return t;
}

/** Writes the pending counters to sampling_stats. Returns the number of rows written. */
export async function flushSamplingStats(ctx: Ctx): Promise<number> {
  const tracker = samplingStatsTracker(ctx);
  const rows = tracker.drain();
  if (!rows.length) return 0;
  rows.sort((a, b) => a.ts - b.ts || a.service.localeCompare(b.service) || a.env.localeCompare(b.env) || a.mechanism.localeCompare(b.mechanism));
  let i = 0;
  try {
    for (; i < rows.length; i += UPSERT_CHUNK) {
      const part = rows.slice(i, i + UPSERT_CHUNK).map((r) => ({
        ts: new Date(r.ts),
        service: r.service,
        env: r.env,
        mechanism: r.mechanism,
        spans: r.spans,
        keptSpans: r.keptSpans,
        estSpans: r.estSpans,
        traces: r.traces,
        keptTraces: r.keptTraces,
        estTraces: r.estTraces,
        bytes: Math.round(r.bytes),
      }));
      await ctx.db
        .insert(samplingStats)
        .values(part)
        .onConflictDoUpdate({
          target: [samplingStats.ts, samplingStats.service, samplingStats.env, samplingStats.mechanism],
          set: {
            spans: sql`${samplingStats.spans} + excluded.spans`,
            keptSpans: sql`${samplingStats.keptSpans} + excluded.kept_spans`,
            estSpans: sql`${samplingStats.estSpans} + excluded.est_spans`,
            traces: sql`${samplingStats.traces} + excluded.traces`,
            keptTraces: sql`${samplingStats.keptTraces} + excluded.kept_traces`,
            estTraces: sql`${samplingStats.estTraces} + excluded.est_traces`,
            bytes: sql`${samplingStats.bytes} + excluded.bytes`,
          },
        });
    }
  } catch (err) {
    tracker.restore(rows.slice(i));
    throw err;
  }
  return rows.length;
}

/** Deletes statistics older than the retention (default 30 days). */
export async function pruneSamplingStats(ctx: Ctx, retentionDays = 30): Promise<void> {
  await ctx.db.delete(samplingStats).where(lt(samplingStats.ts, new Date(Date.now() - retentionDays * 86_400_000)));
}
