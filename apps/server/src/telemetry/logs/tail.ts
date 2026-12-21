// Live tail: an in-process hub fed by writeLogs (instant) plus a database poll on Postgres so that
// logs written by other instances show up too. Each session filters, rate-limits and streams logs.
import { and, asc, gt, sql } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { LOG_LIMITS, type LogEntry } from '../../shared/logs';
import { compileSearchMatcher, type SearchNode } from '../../shared/search';
import { compileSearchSql } from '../search/sql';
import { entryToMatchRecord, LOG_ENTRY_COLUMNS, type LogEntryRow, rowToEntry } from './entry';
import { LOG_SEARCH_MATCH, LOG_SEARCH_SQL, type LogMatchRecord } from './search';

export interface TailItem {
  entry: LogEntry;
  record: LogMatchRecord;
}

type Listener = (items: TailItem[]) => void;

const HUBS = new WeakMap<Ctx, Set<Listener>>();

function hub(ctx: Ctx): Set<Listener> {
  let set = HUBS.get(ctx);
  if (!set) {
    set = new Set();
    HUBS.set(ctx, set);
  }
  return set;
}

export function hasTailSubscribers(ctx: Ctx): boolean {
  return (HUBS.get(ctx)?.size ?? 0) > 0;
}

export function subscribeTail(ctx: Ctx, fn: Listener): () => void {
  const set = hub(ctx);
  set.add(fn);
  return () => set.delete(fn);
}

/** Called by writeLogs with freshly inserted logs (ascending by id). */
export function publishTail(ctx: Ctx, items: TailItem[]) {
  const set = HUBS.get(ctx);
  if (!set || items.length === 0) return;
  for (const fn of set) {
    try {
      fn(items);
    } catch (err) {
      ctx.log.warn(`log tail listener failed: ${String(err)}`);
    }
  }
}

export interface TailSink {
  event(name: 'ready' | 'logs' | 'dropped', data: unknown): void;
  comment(text: string): void;
}

export interface TailSessionOptions {
  node: SearchNode;
  query: string;
  sink: TailSink;
  /** Flush interval; each flush sends at most tailMaxPerSecond × interval logs. */
  flushMs?: number;
  heartbeatMs?: number;
  /** Database poll interval (defaults to 2 s on Postgres, off on embedded PGlite); 0 disables it. */
  pollMs?: number;
}

const SENT_MEMORY = 5_000;

/** Starts streaming matching logs to a sink; returns a stop function. */
export function startTailSession(ctx: Ctx, opts: TailSessionOptions): () => void {
  const match = compileSearchMatcher(opts.node, LOG_SEARCH_MATCH);
  const flushMs = opts.flushMs ?? 500;
  const perFlush = Math.max(1, Math.round((LOG_LIMITS.tailMaxPerSecond * flushMs) / 1000));
  const buffer: LogEntry[] = [];
  const sent = new Set<string>();
  let dropped = 0;
  let stopped = false;

  const remember = (id: string) => {
    sent.add(id);
    if (sent.size > SENT_MEMORY) {
      const oldest = sent.values().next().value;
      if (oldest !== undefined) sent.delete(oldest);
    }
  };

  const accept = (items: TailItem[]) => {
    for (const item of items) {
      if (sent.has(item.entry.id)) continue;
      let ok = false;
      try {
        ok = match(item.record);
      } catch {
        ok = false;
      }
      if (!ok) continue;
      remember(item.entry.id);
      buffer.push(item.entry);
    }
    // Keep memory bounded between flushes; the newest logs win.
    if (buffer.length > perFlush * 4) {
      const extra = buffer.length - perFlush * 4;
      buffer.splice(0, extra);
      dropped += extra;
    }
  };

  const unsubscribe = subscribeTail(ctx, accept);

  const flush = () => {
    if (buffer.length > perFlush) {
      const extra = buffer.length - perFlush;
      buffer.splice(0, extra);
      dropped += extra;
    }
    if (dropped > 0) {
      opts.sink.event('dropped', { count: dropped });
      dropped = 0;
    }
    if (buffer.length > 0) {
      buffer.sort((a, b) => (a.timestamp === b.timestamp ? compareIds(a.id, b.id) : a.timestamp < b.timestamp ? -1 : 1));
      opts.sink.event('logs', { logs: buffer.splice(0, buffer.length) });
    }
  };

  const timers: NodeJS.Timeout[] = [];
  timers.push(setInterval(flush, flushMs));
  timers.push(setInterval(() => opts.sink.comment('ping'), opts.heartbeatMs ?? 15_000));

  const pollMs = opts.pollMs ?? (ctx.dbKind === 'postgres' ? 2_000 : 0);
  if (pollMs > 0) {
    let cursor: number | null = null;
    let polling = false;
    const where = compileSearchSql(opts.node, LOG_SEARCH_SQL);
    const limit = LOG_LIMITS.tailMaxPerSecond;
    const poll = async () => {
      if (polling || stopped) return;
      polling = true;
      try {
        if (cursor === null) {
          const [row] = await ctx.db.select({ max: sql<string | null>`max(${logs.id})::text` }).from(logs);
          cursor = Number(row?.max ?? 0);
          return;
        }
        const list = await ctx.db
          .select(LOG_ENTRY_COLUMNS)
          .from(logs)
          .where(and(gt(logs.id, cursor), where))
          .orderBy(asc(logs.id))
          .limit(limit + 1);
        if (stopped || list.length === 0) return;
        if (list.length > limit) {
          // Too much to keep up with: skip ahead to the newest log.
          const [row] = await ctx.db.select({ max: sql<string | null>`max(${logs.id})::text` }).from(logs);
          cursor = Math.max(cursor, Number(row?.max ?? 0));
          dropped += list.length;
          return;
        }
        cursor = Number(list[list.length - 1]!.id);
        accept(
          list.map((r) => {
            const entry = rowToEntry(r as LogEntryRow);
            return { entry, record: entryToMatchRecord(entry) };
          }),
        );
      } catch (err) {
        ctx.log.warn(`log tail poll failed: ${String(err)}`);
      } finally {
        polling = false;
      }
    };
    void poll();
    timers.push(setInterval(() => void poll(), pollMs));
  }

  opts.sink.event('ready', { query: opts.query });

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    for (const t of timers) clearInterval(t);
    buffer.length = 0;
  };
}

function compareIds(a: string, b: string): number {
  return a.length === b.length ? (a < b ? -1 : a > b ? 1 : 0) : a.length - b.length;
}
