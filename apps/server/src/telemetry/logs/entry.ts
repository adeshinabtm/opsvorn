// The public shape of a stored log (LogEntry) and the columns that produce it.
import { sql } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { LogEntry, LogStatus } from '../../shared/logs';
import type { LogMatchRecord } from './search';

/** Columns selected for log entries; ids and timestamps are converted in SQL (int8 → text, ms). */
export const LOG_ENTRY_COLUMNS = {
  id: sql<string>`${logs.id}::text`.as('id'),
  ts: sql<number>`(extract(epoch from ${logs.ts}) * 1000)::float8`.as('ts'),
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
  fingerprint: logs.fingerprint,
};

export interface LogEntryRow {
  id: string;
  ts: number | string;
  status: string;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  traceId: string | null;
  spanId: string | null;
  fingerprint: string | null;
}

export function rowToEntry(row: LogEntryRow): LogEntry {
  return {
    id: String(row.id),
    timestamp: new Date(Number(row.ts)).toISOString(),
    status: row.status as LogStatus,
    service: row.service,
    host: row.host,
    source: row.source,
    env: row.env,
    message: row.message,
    attributes: row.attributes ?? {},
    tags: row.tags ?? {},
    traceId: row.traceId,
    spanId: row.spanId,
    fingerprint: row.fingerprint,
  };
}

/** The in-memory search record of an entry (live tail matching). */
export function entryToMatchRecord(e: LogEntry): LogMatchRecord {
  return {
    timestamp: Date.parse(e.timestamp),
    status: e.status,
    message: e.message,
    service: e.service,
    host: e.host,
    source: e.source,
    env: e.env,
    attributes: e.attributes,
    tags: e.tags,
    traceId: e.traceId,
    spanId: e.spanId,
    fingerprint: e.fingerprint,
  };
}
