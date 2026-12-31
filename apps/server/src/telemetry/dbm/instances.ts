// Instances: row → API shape, the sealed connection string, setup checks and connection tests.
import type { Ctx } from '../../engine/context';
import type { dbmInstances } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import {
  DBM_DEFAULT_OPTIONS,
  DBM_MAX_DATABASES,
  type DbmCheck,
  type DbmInstance,
  type DbmInstanceOptions,
  type DbmInstanceStatus,
  type DbmServerInfo,
  type DbmTestResult,
} from '../../shared/dbm';
import { openValue } from '../intake/secrets';
import { callLocation, isRemote, LocationUnavailable } from '../../runner/calls';
import { remoteDbmSource } from './remote';
import { createDbmSource, parseConnectionString, type DbmConnectionTarget, type DbmSource } from './source';

export type InstanceRow = typeof dbmInstances.$inferSelect;

const TEST_TIMEOUT_MS = 8000;

export function normalizeOptions(raw: unknown): DbmInstanceOptions {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const bool = (k: keyof DbmInstanceOptions) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : (DBM_DEFAULT_OPTIONS[k] as boolean));
  const secs = (k: 'longRunningSec' | 'idleInTransactionSec') => {
    const v = Number(o[k]);
    return Number.isFinite(v) && v >= 1 ? Math.min(86_400, Math.round(v)) : DBM_DEFAULT_OPTIONS[k];
  };
  const databases = Array.isArray(o.databases)
    ? [...new Set(o.databases.filter((d): d is string => typeof d === 'string' && d.trim() !== '').map((d) => d.trim()))].slice(0, DBM_MAX_DATABASES)
    : [];
  return {
    collectStatements: bool('collectStatements'),
    collectSamples: bool('collectSamples'),
    explainPlans: bool('explainPlans'),
    recommendations: bool('recommendations'),
    databases,
    longRunningSec: secs('longRunningSec'),
    idleInTransactionSec: secs('idleInTransactionSec'),
  };
}

function infoOf(raw: unknown): DbmServerInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const info = raw as DbmServerInfo;
  return typeof info.versionNum === 'number' ? info : null;
}

export function toInstance(row: InstanceRow, serviceName: string | null = null): DbmInstance {
  const status = (row.enabled ? row.status : 'paused') as DbmInstanceStatus;
  return {
    id: row.id,
    name: row.name,
    engine: 'postgresql',
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
    locationId: row.locationId,
    env: row.env,
    tags: row.tags ?? {},
    serviceId: row.serviceId,
    serviceName,
    enabled: row.enabled,
    status,
    lastError: row.lastError,
    lastCollectedAt: row.lastCollectedAt?.getTime() ?? null,
    lastCheckedAt: row.lastCheckedAt?.getTime() ?? null,
    failures: row.failures,
    backoffUntil: row.backoffUntil?.getTime() ?? null,
    version: row.version,
    info: infoOf(row.info),
    checks: (row.checks ?? []) as unknown as DbmCheck[],
    options: normalizeOptions(row.options),
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** Decrypts the stored connection string (throws when the instance secret changed). */
export function connectionOf(ctx: Ctx, row: Pick<InstanceRow, 'connection'>): string {
  return openValue(ctx.secret, row.connection);
}

export function targetOf(ctx: Ctx, row: InstanceRow): DbmConnectionTarget {
  return {
    instanceId: row.id,
    name: row.name,
    connectionString: connectionOf(ctx, row),
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
  };
}

/** Longest a single read may take at a private location (a statement is stopped after 10 s). */
const READ_TIMEOUT_MS = 45_000;
/** Extra time for a private location to pick up and answer a call. */
const CALL_OVERHEAD_MS = 25_000;

/** Reads the database from Opsvorn, or through its private location. */
export function openSource(ctx: Ctx, target: DbmConnectionTarget, locationId?: string | null): DbmSource {
  if (!isRemote(ctx, locationId)) return createDbmSource(target);
  return remoteDbmSource((read, args) => callLocation(ctx, locationId, 'database', { connection: target.connectionString, read, args }, READ_TIMEOUT_MS));
}

/** The databases a collection inspects for tables, indexes and plans. */
export function databasesOf(info: DbmServerInfo, options: DbmInstanceOptions): string[] {
  const wanted = options.databases.length ? options.databases : [info.database];
  return wanted.filter((d) => d === info.database || info.databases.includes(d));
}

const major = (versionNum: number) => Math.floor(versionNum / 10_000);

/** What works and what to fix, from the server info of a successful connection. */
export function buildChecks(info: DbmServerInfo, latencyMs: number | null = null): DbmCheck[] {
  const checks: DbmCheck[] = [];
  checks.push({
    key: 'connect',
    label: 'Connection',
    ok: true,
    level: 'ok',
    detail: `Signed in as ${info.user} to ${info.database}${latencyMs !== null ? ` in ${Math.round(latencyMs)} ms` : ''}${info.isReplica ? ' (read replica)' : ''}`,
  });
  const v = major(info.versionNum);
  checks.push(
    v >= 12
      ? { key: 'version', label: 'PostgreSQL version', ok: true, level: 'ok', detail: `PostgreSQL ${info.version}` }
      : {
          key: 'version',
          label: 'PostgreSQL version',
          ok: false,
          level: 'warning',
          detail: `PostgreSQL ${info.version} is past end of life; some views may be missing`,
          fix: 'Upgrade to a supported PostgreSQL release (12 or newer).',
        },
  );
  checks.push(
    info.monitorRole
      ? { key: 'role', label: 'pg_monitor role', ok: true, level: 'ok', detail: `${info.user} can read every session and statement` }
      : {
          key: 'role',
          label: 'pg_monitor role',
          ok: false,
          level: 'warning',
          detail: `${info.user} is not a member of pg_monitor: other users' query texts show as <insufficient privilege> and are skipped`,
          fix: `GRANT pg_monitor TO ${info.user};`,
        },
  );
  if (info.statementsEnabled) {
    checks.push({ key: 'statements', label: 'pg_stat_statements', ok: true, level: 'ok', detail: 'Query metrics are collected every minute' });
  } else {
    const preloaded = (info.settings.shared_preload_libraries ?? '').includes('pg_stat_statements');
    const created = info.extensions.includes('pg_stat_statements');
    checks.push({
      key: 'statements',
      label: 'pg_stat_statements',
      ok: false,
      level: 'error',
      detail: info.statementsError ?? 'pg_stat_statements is not available: query metrics are off (sessions are still sampled)',
      fix: !preloaded
        ? "Add pg_stat_statements to shared_preload_libraries in postgresql.conf, restart, then run CREATE EXTENSION pg_stat_statements;"
        : !created
          ? 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'
          : `GRANT pg_read_all_stats TO ${info.user};`,
    });
  }
  const io = info.settings.track_io_timing;
  if (io !== undefined) {
    checks.push(
      io === 'on'
        ? { key: 'io_timing', label: 'track_io_timing', ok: true, level: 'ok', detail: 'Disk read time is measured per query' }
        : {
            key: 'io_timing',
            label: 'track_io_timing',
            ok: false,
            level: 'warning',
            detail: 'Off: queries report blocks read but not the time spent reading them',
            fix: 'ALTER SYSTEM SET track_io_timing = on; SELECT pg_reload_conf();',
          },
    );
  }
  const size = Number(info.settings.track_activity_query_size ?? 0);
  if (size > 0) {
    checks.push(
      size >= 2048
        ? { key: 'query_size', label: 'track_activity_query_size', ok: true, level: 'ok', detail: `Session queries are kept up to ${size} bytes` }
        : {
            key: 'query_size',
            label: 'track_activity_query_size',
            ok: false,
            level: 'warning',
            detail: `Only ${size} bytes: longer statements are truncated in samples and cannot be explained`,
            fix: 'ALTER SYSTEM SET track_activity_query_size = 4096; -- takes effect after a restart',
          },
    );
  }
  const generic = info.versionNum >= 160_000;
  checks.push(
    info.explainFunction || info.monitorRole
      ? {
          key: 'explain',
          label: 'Explain plans',
          ok: true,
          level: 'ok',
          detail: info.explainFunction
            ? generic
              ? `opsvorn.explain_statement() is installed: sampled statements and parameterized ($1) statements (generic plans) are explained`
              : `opsvorn.explain_statement() is installed: sampled statements with literal values are explained`
            : `Sampled statements with literal values are explained with the monitoring role’s own privileges (EXPLAIN without ANALYZE)${generic ? '; install opsvorn.explain_statement() to also plan parameterized ($1) statements' : ''}`,
        }
      : {
          key: 'explain',
          label: 'Explain plans',
          ok: false,
          level: 'warning',
          detail: 'Statements on tables the monitoring role cannot read are not explained',
          fix: 'Create the optional opsvorn.explain_statement() helper from the setup guide.',
        },
  );
  return checks;
}

/** Friendlier hints for the usual connection failures. */
export function connectionHint(message: string, remote = false): string | undefined {
  const m = message.toLowerCase();
  if (m.includes('econnrefused')) return 'Nothing is listening at that host and port: check the address and that PostgreSQL accepts TCP connections (listen_addresses).';
  if (m.includes('enotfound') || m.includes('eai_again')) return remote ? 'The host name does not resolve at that location.' : 'The host name does not resolve from Opsvorn. For a private name, choose a location in your own network.';
  if (m.includes('password authentication failed') || m.includes('no password supplied')) return 'Check the username and password (percent-encode special characters in the URL).';
  if (m.includes('pg_hba.conf')) return `Allow ${remote ? "the runner's" : "Opsvorn's"} address for this user in pg_hba.conf, then reload PostgreSQL.`;
  if (m.includes('does not exist') && m.includes('database')) return 'The database in the URL does not exist.';
  if (m.includes('ssl')) return 'Adjust sslmode in the connection string (e.g. ?sslmode=require or ?sslmode=disable).';
  if (m.includes('is a private address')) return 'Choose a location in your own network to reach it.';
  if (m.includes('timeout') || m.includes('timed out')) return remote ? 'No answer in time: check firewalls and security groups between the runner and the database.' : 'No answer in time: check firewalls and security groups between Opsvorn and the database, or choose a location in your own network.';
  return undefined;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Connects once with a connection string (not stored) and reports what works. */
export async function testConnection(ctx: Ctx, connectionString: string, opts: { instanceId?: string; name?: string; locationId?: string | null } = {}): Promise<DbmTestResult> {
  let parsed;
  try {
    parsed = parseConnectionString(connectionString);
  } catch (err) {
    const error = errorMessage(err);
    return { ok: false, latencyMs: null, error, info: null, checks: [{ key: 'connect', label: 'Connection', ok: false, level: 'error', detail: error }] };
  }
  const source = openSource(ctx, { instanceId: opts.instanceId ?? 'test', name: opts.name ?? 'test', connectionString, ...parsed }, opts.locationId);
  const started = performance.now();
  try {
    const info = await withTimeout(source.info(), TEST_TIMEOUT_MS + (isRemote(ctx, opts.locationId) ? CALL_OVERHEAD_MS : 0), 'Connecting');
    const latencyMs = Math.round(performance.now() - started);
    const checks = buildChecks(info, latencyMs);
    return { ok: true, latencyMs, error: null, info, checks };
  } catch (err) {
    const error = errorMessage(err);
    const fix = err instanceof LocationUnavailable ? undefined : connectionHint(error, isRemote(ctx, opts.locationId));
    return { ok: false, latencyMs: null, error, info: null, checks: [{ key: 'connect', label: 'Connection', ok: false, level: 'error', detail: error, ...(fix ? { fix } : {}) }] };
  } finally {
    await source.close().catch(() => undefined);
  }
}
