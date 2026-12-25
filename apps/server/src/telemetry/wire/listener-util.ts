// Environment parsing, client address checks and status reporting shared by the wire listeners
// (OTLP/gRPC, the APM agent port and Fluent Forward).
import net from 'node:net';
import { errorMessage } from '../../lib/util';
import type { Ctx } from '../../engine/context';
import type { IntakeListener } from '../../shared/intake';
import type { TelemetryService } from '../runtime';

export interface ListenerSettings<T> {
  /** Null when the listener is off or misconfigured. */
  config: T | null;
  /** What is wrong with the settings. */
  error: string | null;
  /** The configured address, for the setup guides. */
  host: string;
  port: number | null;
}

/** A listener port variable: null when unset, an error when it is not a port number. */
export function envPort(env: NodeJS.ProcessEnv, name: string): { port: number | null; error: string | null } {
  const raw = env[name]?.trim();
  if (!raw) return { port: null, error: null };
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port < 1 || port > 65535) return { port: null, error: `${name} must be a port number between 1 and 65535 (got "${raw}")` };
  return { port, error: null };
}

export function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name]?.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

/** A whole number from the environment, or the default when unset or outside [min, max]. */
export function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

const unmapped = (address: string): string => {
  const a = address.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return a.startsWith('::ffff:') && net.isIPv4(a.slice(7)) ? a.slice(7) : a;
};

/** True for bind hosts and client addresses that belong to this machine only (127.0.0.0/8, ::1, localhost). */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const a = unmapped(address);
  return a === 'localhost' || a === '::1' || (net.isIPv4(a) && a.startsWith('127.'));
}

/** `host:port` with IPv6 hosts in brackets. */
export const hostPort = (host: string, port: number | null): string => `${net.isIPv6(host) ? `[${host}]` : host}:${port ?? '?'}`;

export interface AllowList {
  /** Normalized ranges, e.g. 10.0.0.0/8. */
  ranges: string[];
  allows(address: string | undefined): boolean;
}

/**
 * Parses a comma-separated list of IP addresses and CIDR ranges (10.0.0.0/8, 192.168.1.20, fd00::/8).
 * Returns no list when the variable is empty, and an error naming the entries that are not valid.
 */
export function parseAllowList(name: string, raw: string | undefined): { list: AllowList | null; error: string | null } {
  if (!raw?.trim()) return { list: null, error: null };
  const block = new net.BlockList();
  const ranges: string[] = [];
  const bad: string[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const [address = '', prefixRaw, ...rest] = entry.split('/');
    const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
    const max = family === 'ipv4' ? 32 : 128;
    const prefix = prefixRaw === undefined ? max : /^\d{1,3}$/.test(prefixRaw) ? Number(prefixRaw) : -1;
    if (!family || rest.length || prefix < 0 || prefix > max) {
      bad.push(entry);
      continue;
    }
    block.addSubnet(address, prefix, family);
    ranges.push(`${address}/${prefix}`);
  }
  if (bad.length) return { list: null, error: `${name}: ${bad.map((b) => `"${b}"`).join(', ')} ${bad.length === 1 ? 'is not an IP address or CIDR range' : 'are not IP addresses or CIDR ranges'}` };
  if (!ranges.length) return { list: null, error: null };
  return {
    list: {
      ranges,
      allows(address) {
        if (!address) return false;
        const a = unmapped(address);
        const family = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
        return family !== null && block.check(a, family);
      },
    },
    error: null,
  };
}

/** A readable reason for a failed listen(). */
export function listenErrorMessage(err: unknown, port: number): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'EADDRINUSE') return `port ${port} is already in use`;
  if (code === 'EACCES') return `permission denied (ports below 1024 need extra privileges)`;
  if (code === 'EADDRNOTAVAIL') return 'the address is not available on this machine';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the host name does not resolve';
  return errorMessage(err);
}

// ---------------------------------------------------------------- status for /telemetry/setup

export interface ListenerStatus {
  /** The bound port (the configured one, or the OS-assigned one when configured as 0). */
  port: number | null;
  /** Why the listener is not running although it is configured. */
  error: string | null;
}

// One Opsvorn instance per process in production; tests start listeners directly.
const statuses = new Map<IntakeListener, ListenerStatus>();

export function listenerStatus(id: IntakeListener): ListenerStatus | undefined {
  return statuses.get(id);
}

export function setListenerStatus(id: IntakeListener, status: ListenerStatus | null): void {
  if (status) statuses.set(id, status);
  else statuses.delete(id);
}

interface Listener {
  readonly port: number | null;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Runs a listener as an engine service and reports its state for the setup guides. A configuration
 * error or a failed bind (EADDRINUSE...) makes start() throw: the engine logs it and keeps running.
 */
export function listenerService(ctx: Ctx, id: IntakeListener, name: string, settings: { error: string | null; create: (() => Listener) | null }): TelemetryService {
  let listener: Listener | null = null;
  return {
    name,
    async start() {
      if (listener) return;
      if (settings.error) {
        setListenerStatus(id, { port: null, error: settings.error });
        throw new Error(settings.error);
      }
      if (!settings.create) return;
      const created = settings.create();
      try {
        await created.start();
      } catch (err) {
        setListenerStatus(id, { port: null, error: errorMessage(err) });
        throw err;
      }
      listener = created;
      setListenerStatus(id, { port: created.port, error: null });
    },
    async stop() {
      const running = listener;
      listener = null;
      if (!running) return;
      setListenerStatus(id, null);
      await running.stop().catch((err: unknown) => ctx.log.warn(`${name}: stop failed: ${errorMessage(err)}`));
    },
  };
}
