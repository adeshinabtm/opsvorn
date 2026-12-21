// Error logs into issues: error and critical logs that carry an exception (Datadog's error.kind /
// error.message / error.stack attributes, OpenTelemetry's exception.* attributes, or a stack trace in
// the message) become error events of source "logs". The consumer follows logs.id with a cursor; ids
// are only read once they were assigned at least `lagMs` ago, so rows of slow inserts aren't skipped.
import { sql } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { getPath, isPlainObject } from '../logs/attrs';
import { getJsonCursor, setJsonCursor } from './cursor';
import { iso, ingestErrorEvents } from './ingest';
import type { ErrorEventInput, ErrorUser } from './types';
import { MINUTE, num, rows } from './util';

const CURSOR = 'logs';
export const ERROR_LOG_STATUSES = ['error', 'critical'];

export interface LogRow {
  id: number | string;
  ts: Date | string | number;
  status: string;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown> | null;
  tags: Record<string, string> | null;
  traceId: string | null;
  spanId: string | null;
}

const STACK_RE = /\n\s+at\s+\S|Traceback \(most recent call last\)|\n\s+File "[^"]+", line \d+|\n\s*at [\w$.<>]+\([\w$.]+\.java:\d+\)|goroutine \d+ \[/;

const str = (attrs: Record<string, unknown>, ...paths: string[]): string | null => {
  for (const p of paths) {
    const v = getPath(attrs, p);
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  }
  return null;
};

/** The error event a log stands for, or null when it doesn't describe an exception. */
export function logErrorEvent(row: LogRow): ErrorEventInput | null {
  if (!ERROR_LOG_STATUSES.includes(row.status)) return null;
  const attrs = isPlainObject(row.attributes) ? row.attributes : {};
  const type = str(attrs, 'error.kind', 'error.type', 'exception.type', 'error.class', 'exc_info.type');
  const attrMessage = str(attrs, 'error.message', 'exception.message', 'error.msg');
  let stack = str(attrs, 'error.stack', 'exception.stacktrace', 'error.stack_trace', 'stack_trace', 'stacktrace', 'exc_info');
  const message = row.message ?? '';
  if (!stack && STACK_RE.test(message)) stack = message;
  if (!type && !stack) return null;
  const tags: Record<string, unknown> = { ...(row.tags ?? {}) };
  if (row.host) tags.host = row.host;
  if (row.source) tags.logger_source = row.source;
  const logger = str(attrs, 'logger.name', 'logger', 'log.logger');
  if (logger) tags.logger = logger;
  const userId = str(attrs, 'usr.id', 'user.id', 'enduser.id');
  const email = str(attrs, 'usr.email', 'user.email');
  const username = str(attrs, 'usr.name', 'user.name');
  const user: ErrorUser | null = userId || email ? { ...(userId ? { id: userId } : {}), ...(email ? { email } : {}), ...(username ? { username } : {}) } : null;
  const firstLine = message.split('\n', 1)[0]!.trim();
  return {
    eventId: `log-${row.id}`,
    ts: row.ts instanceof Date ? row.ts.getTime() : (row.ts as number | string),
    source: 'logs',
    service: row.service || row.source || 'unknown',
    env: row.env,
    release: str(attrs, 'version', 'service.version', 'dd.version') ?? row.tags?.version ?? null,
    platform: str(attrs, 'process.runtime.name', 'telemetry.sdk.language', 'language'),
    level: row.status === 'critical' ? 'fatal' : 'error',
    errorType: type,
    message: attrMessage ?? (stack === message ? null : firstLine || null),
    stack,
    handled: true,
    user,
    traceId: row.traceId,
    spanId: row.spanId,
    url: str(attrs, 'http.url', 'url.full', 'http.target'),
    resource: str(attrs, 'http.route', 'resource', 'resource_name'),
    tags,
    context: { log: { id: String(row.id), status: row.status, message: message.slice(0, 2000) } },
  };
}

interface LogsCursor {
  /** Last log id read. */
  after: number;
  /** The newest id seen at `at`: ids up to it are safe to read once `at` is `lagMs` old. */
  pending?: { id: number; at: number };
}

export interface ConsumeLogsOptions {
  now?: number;
  lagMs?: number;
  limit?: number;
}

/** Reads new error logs into issues. Returns logs read and events accepted. */
export async function consumeErrorLogs(ctx: Ctx, opts: ConsumeLogsOptions = {}): Promise<{ read: number; accepted: number }> {
  const now = opts.now ?? Date.now();
  const lagMs = opts.lagMs ?? 5000;
  const limit = opts.limit ?? 1000;
  const [top] = rows<{ id: unknown }>(await ctx.db.execute(sql`select max(${logs.id}) as id from ${logs}`));
  const maxId = num(top?.id);
  let cur = await getJsonCursor<LogsCursor>(ctx, CURSOR);
  if (!cur) {
    // Start with the logs of the last 10 minutes.
    const [first] = rows<{ id: unknown }>(await ctx.db.execute(sql`select min(${logs.id}) as id from ${logs} where ${logs.ts} >= ${iso(now - 10 * MINUTE)}`));
    cur = { after: first?.id === null || first?.id === undefined ? maxId : num(first.id) - 1 };
  }
  const horizon = lagMs <= 0 ? maxId : cur.pending && cur.pending.at <= now - lagMs ? cur.pending.id : cur.after;
  let read = 0;
  let accepted = 0;
  let after = cur.after;
  if (horizon > cur.after) {
    const list = await ctx.db
      .select({
        id: logs.id,
        ts: logs.ts,
        status: logs.status,
        service: logs.service,
        host: logs.host,
        source: logs.source,
        env: logs.env,
        message: logs.message,
        attributes: logs.attributes,
        tags: logs.tags,
        traceId: logs.traceId,
        spanId: logs.spanId,
      })
      .from(logs)
      .where(
        sql`${logs.id} > ${cur.after} and ${logs.id} <= ${horizon} and ${logs.status} in (${sql.join(
          ERROR_LOG_STATUSES.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      )
      .orderBy(logs.id)
      .limit(limit);
    read = list.length;
    const events = list.map(logErrorEvent).filter((e): e is ErrorEventInput => !!e);
    if (events.length) accepted = (await ingestErrorEvents(ctx, events, { source: 'logs', now })).accepted;
    after = list.length >= limit ? Number(list[list.length - 1]!.id) : horizon;
  }
  const pending = lagMs <= 0 ? undefined : cur.pending && cur.pending.at > now - lagMs ? cur.pending : maxId > after ? { id: maxId, at: now } : undefined;
  await setJsonCursor(ctx, CURSOR, { after, ...(pending ? { pending } : {}) } satisfies LogsCursor);
  return { read, accepted };
}
