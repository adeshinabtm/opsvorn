import { sql } from 'drizzle-orm';
import { spans } from '../../db/schema';
import type { SqlSearchSchema } from '../search/sql';

const duration = { sql: sql`${spans.durationMs}`, type: 'duration_ms' } as const;
const httpStatus = { sql: sql`${spans.httpStatus}`, type: 'number' } as const;
const resource = { sql: sql`${spans.resource}`, type: 'text' } as const;
const operation = { sql: sql`${spans.name}`, type: 'text' } as const;
const peerService = { sql: sql`${spans.peerService}`, type: 'text' } as const;
const entry = { sql: sql`${spans.isEntry}`, type: 'boolean' } as const;
const fingerprint = { sql: sql`${spans.errorFingerprint}`, type: 'text', lowercase: true } as const;

/**
 * Search fields for the spans table. Other names (with or without "@") are looked up in the span
 * attributes, then the resource attributes.
 */
export const SPAN_SEARCH_SQL: SqlSearchSchema = {
  fields: {
    service: { sql: sql`${spans.service}`, type: 'text' },
    env: { sql: sql`${spans.env}`, type: 'text' },
    host: { sql: sql`${spans.host}`, type: 'text' },
    version: { sql: sql`${spans.version}`, type: 'text' },
    status: { sql: sql`${spans.status}`, type: 'text', lowercase: true },
    kind: { sql: sql`${spans.kind}`, type: 'text', lowercase: true },
    resource,
    resource_name: resource,
    name: operation,
    operation_name: operation,
    trace_id: { sql: sql`${spans.traceId}`, type: 'text', lowercase: true },
    span_id: { sql: sql`${spans.spanId}`, type: 'text', lowercase: true },
    parent_id: { sql: sql`${spans.parentSpanId}`, type: 'text', lowercase: true },
    peer_service: peerService,
    'peer.service': peerService,
    '@peer.service': peerService,
    entry,
    top_level: entry,
    root: { sql: sql`(${spans.parentSpanId} is null)`, type: 'boolean' },
    error_fingerprint: fingerprint,
    'error.fingerprint': fingerprint,
    '@error.fingerprint': fingerprint,
    duration,
    '@duration': duration,
    'http.status_code': httpStatus,
    '@http.status_code': httpStatus,
    '@http.response.status_code': httpStatus,
    timestamp: { sql: sql`${spans.startTime}`, type: 'timestamp' },
  },
  attributes: [sql`${spans.attributes}`, sql`${spans.resourceAttributes}`],
  text: { columns: [sql`${spans.resource}`, sql`${spans.name}`] },
};
