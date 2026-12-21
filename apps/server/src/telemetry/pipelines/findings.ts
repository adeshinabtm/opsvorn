// Sensitive Data Scanner findings: counts per hour, rule, signal, service and field, accumulated on
// each node and added to sds_findings every 10 seconds. The matched values are never kept. The hour
// is the event's own, so late and backfilled events count where they happened (and the links to the
// logs of an hour find them).
import { inArray, sql } from 'drizzle-orm';
import { sdsFindings, sdsRules } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { PipelineSignal } from '../../shared/pipelines';
import type { Finding } from './sds';

const HOUR = 3_600_000;
/** Findings are kept for 30 days (runtime.ts prunes older hours). */
const KEEP_MS = 30 * 24 * HOUR;
const MAX_CELLS = 20_000;
const CHUNK = 500;

interface Cell {
  hour: number;
  ruleId: string;
  signal: PipelineSignal;
  service: string;
  field: string;
  count: number;
  events: number;
}

/** "@user.cards.0.number" style paths are kept as is; very long fields are cut. */
const fieldKey = (f: string) => (f.length > 200 ? f.slice(0, 200) : f);

/** When an event's findings count: its own time, or `now` when that is in the future or too old to keep. */
export function findingTime(eventMs: number, now: number): number {
  return Number.isFinite(eventMs) && eventMs <= now && eventMs > now - KEEP_MS ? eventMs : now;
}

export class FindingsAccumulator {
  private cells = new Map<string, Cell>();
  overflow = 0;

  /** Adds one event's findings (each rule and field counts the event once), in the hour of `at`. */
  add(signal: PipelineSignal, service: string | null, findings: Finding[], at: number): void {
    if (!findings.length) return;
    const hour = Math.floor(at / HOUR) * HOUR;
    const svc = (service ?? '').slice(0, 200);
    const seen = new Set<string>();
    for (const f of findings) {
      const field = fieldKey(f.field);
      const key = `${hour}|${f.rule.id}|${signal}|${svc}|${field}`;
      let c = this.cells.get(key);
      if (!c) {
        if (this.cells.size >= MAX_CELLS) {
          this.overflow += f.count;
          continue;
        }
        this.cells.set(key, (c = { hour, ruleId: f.rule.id, signal, service: svc, field, count: 0, events: 0 }));
      }
      c.count += f.count;
      if (!seen.has(key)) {
        seen.add(key);
        c.events++;
      }
    }
  }

  get size(): number {
    return this.cells.size;
  }

  private restore(cells: Cell[]): void {
    for (const c of cells) {
      const key = `${c.hour}|${c.ruleId}|${c.signal}|${c.service}|${c.field}`;
      const cur = this.cells.get(key);
      if (cur) {
        cur.count += c.count;
        cur.events += c.events;
      } else this.cells.set(key, c);
    }
  }

  async flush(ctx: Ctx): Promise<number> {
    if (!this.cells.size) return 0;
    let cells = [...this.cells.values()];
    this.cells = new Map();
    let written = 0;
    try {
      // Rules deleted since the scan have no row to reference any more.
      const ids = [...new Set(cells.map((c) => c.ruleId))];
      const live = new Set((await ctx.db.select({ id: sdsRules.id }).from(sdsRules).where(inArray(sdsRules.id, ids))).map((r) => r.id));
      cells = cells.filter((c) => live.has(c.ruleId));
      for (let i = 0; i < cells.length; i += CHUNK) {
        const part = cells.slice(i, i + CHUNK);
        await ctx.db
          .insert(sdsFindings)
          .values(part.map((c) => ({ hour: new Date(c.hour), ruleId: c.ruleId, signal: c.signal, service: c.service, field: c.field, count: c.count, events: c.events })))
          .onConflictDoUpdate({
            target: [sdsFindings.hour, sdsFindings.ruleId, sdsFindings.signal, sdsFindings.service, sdsFindings.field],
            set: { count: sql`${sdsFindings.count} + excluded.count`, events: sql`${sdsFindings.events} + excluded.events` },
          });
        written += part.length;
      }
    } catch (err) {
      this.restore(cells.slice(written));
      throw err;
    }
    return written;
  }
}
