import { querySignature } from '@shared/dbm';

const POSTGRES_SYSTEMS = new Set(['postgresql', 'postgres']);
const HOUR = 3_600_000;

/**
 * The Database Monitoring page of the normalized query a PostgreSQL client span ran, or null.
 * Matches spans the way the server does (telemetry/dbm/apm.ts) so both directions agree.
 */
export function dbmQueryHref(span: { kind: string; start: number; attributes: Record<string, unknown> }, now = Date.now()): string | null {
  if (span.kind !== 'client') return null;
  const a = span.attributes;
  const system = a['db.system'] ?? a['db.system.name'];
  const statement = a['db.query.text'] ?? a['db.statement'];
  if (typeof system !== 'string' || !POSTGRES_SYSTEMS.has(system) || typeof statement !== 'string' || !statement.trim()) return null;
  const path = `/databases/queries/${querySignature(statement)}`;
  // Recent spans fit the page's default live range; older ones open the hours around the span.
  if (now - span.start < 3 * HOUR) return path;
  const from = Math.floor(span.start - 2 * HOUR);
  return `${path}?from=${from}&to=${Math.min(now, from + 4 * HOUR)}`;
}
