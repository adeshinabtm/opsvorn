import { sql } from 'drizzle-orm';
import { logs } from '../../db/schema';
import { getAttribute, type SearchMatchSchema } from '../../shared/search';
import type { SqlSearchSchema } from '../search/sql';
import type { LogInput } from '../types';

/** Search fields for the logs table. Bare names that are not listed here are tags; "@" names are attributes. */
export const LOG_SEARCH_SQL: SqlSearchSchema = {
  fields: {
    status: { sql: sql`${logs.status}`, type: 'text', lowercase: true },
    service: { sql: sql`${logs.service}`, type: 'text' },
    host: { sql: sql`${logs.host}`, type: 'text' },
    source: { sql: sql`${logs.source}`, type: 'text' },
    env: { sql: sql`${logs.env}`, type: 'text' },
    message: { sql: sql`${logs.message}`, type: 'text' },
    trace_id: { sql: sql`${logs.traceId}`, type: 'text', lowercase: true },
    span_id: { sql: sql`${logs.spanId}`, type: 'text', lowercase: true },
    fingerprint: { sql: sql`${logs.fingerprint}`, type: 'text', lowercase: true },
    timestamp: { sql: sql`${logs.ts}`, type: 'timestamp' },
  },
  tags: sql`${logs.tags}`,
  attributes: [sql`${logs.attributes}`],
  text: { tsvector: sql`${logs.search}`, columns: [sql`${logs.message}`] },
};

/** A log as matched in memory; the pattern fingerprint is only known once a log is finalized. */
export type LogMatchRecord = LogInput & { fingerprint?: string | null };

const LOG_FIELDS: Record<string, (r: LogMatchRecord) => unknown> = {
  status: (r) => r.status,
  service: (r) => r.service,
  host: (r) => r.host,
  source: (r) => r.source,
  env: (r) => r.env,
  message: (r) => r.message,
  trace_id: (r) => r.traceId,
  span_id: (r) => r.spanId,
  fingerprint: (r) => r.fingerprint,
  timestamp: (r) => new Date(r.timestamp),
};

/** In-memory equivalent of LOG_SEARCH_SQL (log pipelines, live tail). */
export const LOG_SEARCH_MATCH: SearchMatchSchema<LogMatchRecord> = {
  get(r, field) {
    const known = LOG_FIELDS[field];
    if (known) return known(r);
    if (field.startsWith('@')) return getAttribute(r.attributes, field.slice(1));
    return r.tags[field];
  },
  text: (r) => r.message,
  lowercaseFields: new Set(['status', 'trace_id', 'span_id', 'fingerprint']),
};
