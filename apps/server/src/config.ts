import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHostTags } from './shared/infrastructure';
import type { Organization } from './shared/hosting';

const serverRoot = fileURLToPath(new URL('..', import.meta.url));

export interface Config {
  port: number;
  host: string;
  baseUrl: string;
  /** Assigned by the hosted gateway, never derived from request headers. */
  organization?: Organization;
  /** postgres://... — when absent an embedded PGlite (Postgres in WASM) database is used */
  databaseUrl?: string;
  /** Directory for the embedded DB, secrets and artifacts. ':memory:' keeps everything in memory (tests). */
  dataDir: string;
  /** Gives the embedded DB its own thread even when it is in memory; with a directory it always has one. */
  databaseThread?: boolean;
  secret?: string;
  /** Secrets used before the current one; what was encrypted with them can still be opened. */
  previousSecrets: string[];
  /** Start although some credentials can't be decrypted any more. */
  secretLost: boolean;
  /** Run background engines (scheduler, escalations, notifications). */
  engine: boolean;
  /** ID of the built-in probe location executed by this server process. */
  locationId: string;
  locationName: string;
  maxConcurrentChecks: number;
  maxConcurrentBrowsers: number;
  retentionDays: number;
  /** Multiplier applied to engine loop intervals; tests use a small value to run quickly. */
  tickScale: number;
  minIntervalSeconds: number;
  webDist: string;
  adminEmail?: string;
  adminPassword?: string;
  browserExecutablePath?: string;
  metricsToken?: string;
  /** Days of Real User Monitoring sessions and events to keep. */
  rumRetentionDays: number;
  /** RUM events per second accepted per client token (bursts of up to 10x are allowed). */
  rumRateLimit: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  /** Collect this machine's CPU, memory, disk and network metrics (the built-in Opsvorn agent). */
  hostMetrics: boolean;
  /** Host name reported by the built-in collector (default: the OS host name). */
  hostName: string;
  /** Tags of this host, e.g. { env: 'prod', role: 'monitoring' }. */
  hostTags: Record<string, string>;
  /** Hosts not seen for this many days leave the infrastructure inventory. */
  hostRetentionDays: number;
  /**
   * Which proxies to trust for X-Forwarded-For/-Proto/-Host (client IP, HTTPS detection, rate limits).
   * true trusts every hop, false none; a number trusts that many hops; a string is a comma-separated
   * list of addresses or CIDR ranges.
   */
  trustProxy: boolean | number | string;
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;

/** Reads an env var, treating empty or blank values (common in copied .env files) as unset. */
function envStr(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

/** OPSVORN_TRUST_PROXY: true/false, a hop count, or comma-separated addresses/CIDRs. Defaults to true. */
function envTrustProxy(): boolean | number | string {
  const raw = envStr('OPSVORN_TRUST_PROXY');
  if (raw === undefined || raw.toLowerCase() === 'true') return true;
  if (raw.toLowerCase() === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',');
}

function envInt(name: string, fallback: number, min: number): number {
  const raw = envStr(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min} (got "${raw}")`);
  return n;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const port = overrides.port ?? envInt('PORT', 3000, 0);
  const logLevel = envStr('OPSVORN_LOG_LEVEL') ?? 'info';
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) {
    throw new Error(`OPSVORN_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${logLevel}")`);
  }
  const cfg: Config = {
    port,
    host: envStr('HOST') ?? '0.0.0.0',
    baseUrl: (envStr('OPSVORN_BASE_URL') ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    databaseUrl: envStr('DATABASE_URL'),
    dataDir: envStr('OPSVORN_DATA_DIR') ?? path.join(serverRoot, 'data'),
    secret: envStr('OPSVORN_SECRET'),
    previousSecrets: (envStr('OPSVORN_PREVIOUS_SECRET') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    secretLost: envStr('OPSVORN_SECRET_LOST') === 'true',
    engine: envStr('OPSVORN_ENGINE') !== 'false',
    locationId: envStr('OPSVORN_LOCATION_ID') ?? 'local',
    locationName: envStr('OPSVORN_LOCATION_NAME') ?? (envStr('OPSVORN_HOSTED_ORIGIN') ? 'Opsvorn' : 'Local (server)'),
    maxConcurrentChecks: envInt('OPSVORN_MAX_CONCURRENT_CHECKS', 50, 1),
    maxConcurrentBrowsers: envInt('OPSVORN_MAX_CONCURRENT_BROWSERS', 2, 1),
    retentionDays: envInt('OPSVORN_RETENTION_DAYS', 90, 1),
    tickScale: 1,
    minIntervalSeconds: envInt('OPSVORN_MIN_INTERVAL_SECONDS', 10, 1),
    webDist: envStr('OPSVORN_WEB_DIST') ?? path.resolve(serverRoot, '../web/dist'),
    adminEmail: envStr('OPSVORN_ADMIN_EMAIL'),
    adminPassword: envStr('OPSVORN_ADMIN_PASSWORD'),
    browserExecutablePath: envStr('OPSVORN_BROWSER_PATH'),
    metricsToken: envStr('OPSVORN_METRICS_TOKEN'),
    rumRetentionDays: envInt('OPSVORN_RUM_RETENTION_DAYS', 30, 1),
    rumRateLimit: envInt('OPSVORN_RUM_RATE_LIMIT', 200, 1),
    logLevel: logLevel as Config['logLevel'],
    // Off under test runners so test servers don't report the developer's machine.
    hostMetrics: envStr('OPSVORN_HOST_METRICS') !== 'false' && process.env.NODE_ENV !== 'test' && !process.env.VITEST,
    hostName: (envStr('OPSVORN_HOSTNAME') ?? os.hostname()).slice(0, 255),
    hostTags: parseHostTags(envStr('OPSVORN_HOST_TAGS')),
    hostRetentionDays: envInt('OPSVORN_HOST_RETENTION_DAYS', 7, 1),
    trustProxy: envTrustProxy(),
  };
  return { ...cfg, ...overrides };
}
