// Syslog and Graphite listener configuration (environment variables) and their setup entries
// for GET /telemetry/setup.
import fs from 'node:fs';
import type { ListenerSetup } from '../../shared/intake';
import { listenerError } from './status';

export interface ListenerAuthConfig {
  /** Key every message is accepted under (OPSVORN_<X>_INGEST_KEY), verified at startup. */
  ingestKey: string | null;
  /** OPSVORN_<X>_ALLOW_UNAUTHENTICATED=true: accept keyless messages on a non-loopback bind. */
  allowUnauthenticated: boolean;
}

export interface SyslogConfig extends ListenerAuthConfig {
  host: string;
  /** TCP and UDP port (OPSVORN_SYSLOG_PORT); null when only TLS is enabled. */
  port: number | null;
  /** TLS port (OPSVORN_SYSLOG_TLS_PORT) with OPSVORN_SYSLOG_TLS_CERT / OPSVORN_SYSLOG_TLS_KEY. */
  tlsPort: number | null;
  tls: { cert: string; key: string } | null;
  /** Problems found in the configuration (reported in setup and logged at startup). */
  problems: string[];
  maxMessageBytes: number;
  maxConnections: number;
  idleTimeoutMs: number;
}

export interface GraphiteConfig extends ListenerAuthConfig {
  host: string;
  port: number;
  /** OPSVORN_GRAPHITE_TEMPLATES: one template per line or separated by ";". */
  templates: string[];
  maxLineBytes: number;
  maxConnections: number;
  idleTimeoutMs: number;
}

const truthy = (v: string | undefined) => ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase());

function port(raw: string | undefined): number | null | 'invalid' {
  const t = raw?.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 'invalid';
}

function bounded(raw: string | undefined, def: number, min: number, max: number): number {
  const n = Number(raw?.trim());
  return raw?.trim() && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

/** A PEM given inline or as a file path. */
function pem(raw: string | undefined, what: string, problems: string[]): string | null {
  const t = raw?.trim();
  if (!t) return null;
  if (t.includes('-----BEGIN')) return t.replace(/\\n/g, '\n');
  try {
    return fs.readFileSync(t, 'utf8');
  } catch (err) {
    problems.push(`cannot read ${what} file: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    return null;
  }
}

/** True for 127.0.0.0/8, ::1 and localhost: such binds need no authentication. */
export function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === '::ffff:127.0.0.1';
}

/** Syslog listener settings; null when neither OPSVORN_SYSLOG_PORT nor OPSVORN_SYSLOG_TLS_PORT is set. */
export function syslogConfig(env: NodeJS.ProcessEnv = process.env): SyslogConfig | null {
  const problems: string[] = [];
  const plain = port(env.OPSVORN_SYSLOG_PORT);
  const tlsPortRaw = port(env.OPSVORN_SYSLOG_TLS_PORT);
  if (plain === null && tlsPortRaw === null) return null;
  if (plain === 'invalid') problems.push('OPSVORN_SYSLOG_PORT must be a port number (1-65535)');
  if (tlsPortRaw === 'invalid') problems.push('OPSVORN_SYSLOG_TLS_PORT must be a port number (1-65535)');
  let tlsPort = typeof tlsPortRaw === 'number' ? tlsPortRaw : null;
  let tls: SyslogConfig['tls'] = null;
  if (tlsPort !== null) {
    const cert = pem(env.OPSVORN_SYSLOG_TLS_CERT, 'OPSVORN_SYSLOG_TLS_CERT', problems);
    const key = pem(env.OPSVORN_SYSLOG_TLS_KEY, 'OPSVORN_SYSLOG_TLS_KEY', problems);
    if (cert && key) tls = { cert, key };
    else {
      if (!env.OPSVORN_SYSLOG_TLS_CERT?.trim() || !env.OPSVORN_SYSLOG_TLS_KEY?.trim()) {
        problems.push('OPSVORN_SYSLOG_TLS_PORT needs OPSVORN_SYSLOG_TLS_CERT and OPSVORN_SYSLOG_TLS_KEY (PEM or file path)');
      }
      tlsPort = null;
    }
  }
  return {
    host: env.OPSVORN_SYSLOG_HOST?.trim() || '127.0.0.1',
    port: typeof plain === 'number' ? plain : null,
    tlsPort,
    tls,
    problems,
    ingestKey: env.OPSVORN_SYSLOG_INGEST_KEY?.trim() || null,
    allowUnauthenticated: truthy(env.OPSVORN_SYSLOG_ALLOW_UNAUTHENTICATED),
    maxMessageBytes: bounded(env.OPSVORN_SYSLOG_MAX_MESSAGE_BYTES, 64 * 1024, 480, 1024 * 1024),
    maxConnections: bounded(env.OPSVORN_SYSLOG_MAX_CONNECTIONS, 1000, 1, 100_000),
    idleTimeoutMs: bounded(env.OPSVORN_SYSLOG_IDLE_TIMEOUT_SECONDS, 600, 10, 86_400) * 1000,
  };
}

/** Graphite plaintext listener settings; null when OPSVORN_GRAPHITE_PORT is unset or invalid. */
export function graphiteConfig(env: NodeJS.ProcessEnv = process.env): GraphiteConfig | null {
  const p = port(env.OPSVORN_GRAPHITE_PORT);
  if (typeof p !== 'number') return null;
  return {
    host: env.OPSVORN_GRAPHITE_HOST?.trim() || '127.0.0.1',
    port: p,
    templates: (env.OPSVORN_GRAPHITE_TEMPLATES ?? '')
      .split(/[;\n]/)
      .map((t) => t.trim())
      .filter(Boolean),
    ingestKey: env.OPSVORN_GRAPHITE_INGEST_KEY?.trim() || null,
    allowUnauthenticated: truthy(env.OPSVORN_GRAPHITE_ALLOW_UNAUTHENTICATED),
    maxLineBytes: 64 * 1024,
    maxConnections: bounded(env.OPSVORN_GRAPHITE_MAX_CONNECTIONS, 1000, 1, 100_000),
    idleTimeoutMs: bounded(env.OPSVORN_GRAPHITE_IDLE_TIMEOUT_SECONDS, 600, 10, 86_400) * 1000,
  };
}

/** How a listener authenticates, from its bind address and env. */
export type ListenerAuthMode = 'listener-key' | 'message-key' | 'open';

export function listenerAuthMode(host: string, cfg: ListenerAuthConfig): ListenerAuthMode {
  if (cfg.ingestKey) return 'listener-key';
  if (isLoopback(host) || cfg.allowUnauthenticated) return 'open';
  return 'message-key';
}

export function syslogListenerSetup(env: NodeJS.ProcessEnv = process.env): ListenerSetup {
  const cfg = syslogConfig(env);
  if (!cfg) return { enabled: false, host: env.OPSVORN_SYSLOG_HOST?.trim() || '127.0.0.1', port: null, extra: { udp: null, tlsPort: null }, tls: false };
  return {
    enabled: cfg.port !== null || cfg.tlsPort !== null,
    host: cfg.host,
    port: cfg.port,
    extra: {
      udp: cfg.port,
      tlsPort: cfg.tlsPort,
      auth: listenerAuthMode(cfg.host, cfg),
      maxMessageBytes: cfg.maxMessageBytes,
      error: listenerError('syslog') ?? (cfg.problems.length ? cfg.problems.join('; ') : null),
    },
    tls: cfg.tlsPort !== null,
  };
}

export function graphiteListenerSetup(env: NodeJS.ProcessEnv = process.env): ListenerSetup {
  const cfg = graphiteConfig(env);
  if (!cfg) {
    const invalid = port(env.OPSVORN_GRAPHITE_PORT) === 'invalid';
    return {
      enabled: false,
      host: env.OPSVORN_GRAPHITE_HOST?.trim() || '127.0.0.1',
      port: null,
      extra: { udp: null, error: invalid ? 'OPSVORN_GRAPHITE_PORT must be a port number (1-65535)' : null },
    };
  }
  return {
    enabled: true,
    host: cfg.host,
    port: cfg.port,
    extra: { udp: cfg.port, auth: listenerAuthMode(cfg.host, cfg), templates: cfg.templates.length, error: listenerError('graphite') },
  };
}
