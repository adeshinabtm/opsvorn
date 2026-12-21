// Keeps the inventory in step with the uptime monitors: every TLS endpoint a monitor checks is
// scanned too (and pages the monitor's service), and registrable domains get expiry tracking.
import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certDomains, certEndpoints, monitors } from '../../db/schema';
import { isStartTlsKind, isValidHost, publicDomain, type CertEndpointKind, type CertSettings } from '../../shared/certs';
import { PROTOCOL_SPECS, portOf } from '../../shared/protocols';
import type { ProtocolType } from '../../shared/types';
import { resolveDomainAlerts } from './alerts';
import { loadCertSettings } from './settings';
import { visibleEndpoint } from './store';

export interface DiscoveredTarget {
  host: string;
  port: number;
  servername: string;
  kind: CertEndpointKind;
}

const HTTPS_PORTS = new Set([443, 8443, 4443, 9443]);
const kindFor = (port: number): CertEndpointKind => (HTTPS_PORTS.has(port) ? 'https' : 'tls');

function substitute(text: string, vars: Record<string, string> | undefined): string | null {
  const out = text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, name: string) => vars?.[name] ?? m);
  return /\{\{/.test(out) ? null : out;
}

function fromUrl(raw: string): DiscoveredTarget | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host || !isValidHost(host)) return null;
  return { host, port: u.port ? Number(u.port) : 443, servername: '', kind: 'https' };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

const MAIL_SECURITY = new Set(['tls', 'starttls', 'none']);

/**
 * The certificate a protocol monitor sees: implicit TLS is scanned as plain TLS, an upgrade with
 * the protocol's STARTTLS. Null when the monitor does not use TLS or skips verification (like
 * HTTP monitors with ignoreTls, so a deliberately unverified endpoint does not page).
 */
function protocolTarget(type: ProtocolType, c: Record<string, any>): DiscoveredTarget | null {
  if (c.ignoreTls === true) return null;
  let kind: CertEndpointKind | null = null;
  let cfg = c;
  switch (type) {
    case 'smtp':
    case 'imap':
    case 'pop3': {
      // Same defaults as the checks: SMTP submission upgrades, IMAP and POP3 use implicit TLS.
      const security = MAIL_SECURITY.has(c.security) ? c.security : type === 'smtp' ? 'starttls' : 'tls';
      cfg = { ...c, security };
      kind = security === 'tls' ? 'tls' : security === 'starttls' ? type : null;
      break;
    }
    case 'ftp':
      kind = c.security === 'implicit' ? 'tls' : c.security === 'explicit' ? 'ftp' : null;
      break;
    case 'ldap':
      kind = c.security === 'ldaps' ? 'tls' : c.security === 'starttls' ? 'ldap' : null;
      break;
    case 'postgres':
      // "require" encrypts without verifying the certificate.
      kind = c.ssl === 'verify' ? 'postgres' : null;
      break;
    case 'mysql':
      kind = c.tls === true ? 'mysql' : null;
      break;
    case 'grpc':
    case 'redis':
    case 'mongodb':
    case 'rabbitmq':
    case 'mqtt':
      kind = c.tls === true ? 'tls' : null;
      break;
    default:
      return null;
  }
  const host = str(c.host)?.toLowerCase().replace(/\.$/, '');
  const port = Number(portOf(PROTOCOL_SPECS[type], cfg));
  if (!kind || !host || !isValidHost(host) || !Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  return { host, port, servername: '', kind };
}

/** TLS endpoints a monitor checks. */
export function monitorTargets(m: { type: string; config: Record<string, unknown> | null }): DiscoveredTarget[] {
  const c = (m.config ?? {}) as Record<string, any>;
  const out: DiscoveredTarget[] = [];
  const add = (t: DiscoveredTarget | null) => {
    if (t && !out.some((o) => o.host === t.host && o.port === t.port && o.servername === t.servername)) out.push(t);
  };
  if (m.type in PROTOCOL_SPECS && m.type !== 'websocket') {
    add(protocolTarget(m.type as ProtocolType, c));
    return out;
  }
  switch (m.type) {
    case 'websocket':
      if (!c.ignoreTls && str(c.url)) add(fromUrl(c.url));
      break;
    case 'http':
      if (!c.ignoreTls && str(c.url)) add(fromUrl(c.url));
      break;
    case 'tls': {
      const host = str(c.host)?.toLowerCase().replace(/\.$/, '');
      const port = Number(c.port ?? 443);
      if (host && isValidHost(host) && Number.isInteger(port) && port > 0 && port < 65536) {
        const sni = str(c.servername)?.toLowerCase() ?? '';
        add({ host, port, servername: sni && sni !== host ? sni : '', kind: kindFor(port) });
      }
      break;
    }
    case 'tcp': {
      const host = str(c.host)?.toLowerCase().replace(/\.$/, '');
      const port = Number(c.port);
      if (c.tls === true && host && isValidHost(host) && Number.isInteger(port) && port > 0 && port < 65536) add({ host, port, servername: '', kind: kindFor(port) });
      break;
    }
    case 'api':
      for (const step of Array.isArray(c.steps) ? c.steps : []) {
        const url = str(step?.url);
        if (!url || step?.ignoreTls) continue;
        const resolved = substitute(url, c.variables);
        if (resolved) add(fromUrl(resolved));
      }
      break;
    case 'browser': {
      for (const step of Array.isArray(c.steps) ? c.steps : []) {
        const url = step?.action === 'goto' ? str(step.value) : null;
        const resolved = url ? substitute(url, c.variables) : null;
        if (resolved) add(fromUrl(resolved));
      }
      const script = str(c.script);
      if (script) for (const m2 of script.matchAll(/https:\/\/[^\s'"`<>)\]}]+/g)) if (!m2[0].includes('${')) add(fromUrl(m2[0]));
      break;
    }
  }
  return out;
}

const keyOf = (t: { host: string; port: number; servername: string }) => `${t.host}|${t.port}|${t.servername}`;

export interface DiscoveryResult {
  created: number;
  updated: number;
  orphaned: number;
  domainsCreated: number;
  domainsRemoved: number;
}

/** Adds endpoints for monitored TLS targets, links monitors, flags orphans and tracks domains. */
export async function discover(ctx: Ctx, settings?: CertSettings): Promise<DiscoveryResult> {
  const s = settings ?? (await loadCertSettings(ctx.db));
  const result: DiscoveryResult = { created: 0, updated: 0, orphaned: 0, domainsCreated: 0, domainsRemoved: 0 };
  return ctx.mutex.run('certs:discover', async () => {
    const found = new Map<string, DiscoveredTarget & { monitorIds: string[]; serviceId: string | null }>();
    const list = await ctx.db.select({ id: monitors.id, type: monitors.type, config: monitors.config, enabled: monitors.enabled, serviceId: monitors.serviceId }).from(monitors);
    for (const m of list) {
      if (!m.enabled) continue;
      for (const t of monitorTargets(m)) {
        const k = keyOf(t);
        const f = found.get(k) ?? { ...t, monitorIds: [], serviceId: null };
        // A protocol monitor that upgrades with STARTTLS knows better than a plain TLS check.
        if (isStartTlsKind(t.kind) && !isStartTlsKind(f.kind)) f.kind = t.kind;
        f.monitorIds.push(m.id);
        f.serviceId ??= m.serviceId;
        found.set(k, f);
      }
    }

    const existing = await ctx.db.select({
      id: certEndpoints.id,
      host: certEndpoints.host,
      port: certEndpoints.port,
      servername: certEndpoints.servername,
      source: certEndpoints.source,
      monitorIds: certEndpoints.monitorIds,
      serviceId: certEndpoints.serviceId,
      serviceLocked: certEndpoints.serviceLocked,
      orphaned: certEndpoints.orphaned,
    }).from(certEndpoints);
    const byKey = new Map(existing.map((e) => [keyOf(e), e]));
    const now = new Date();

    const gone: string[] = [];
    for (const e of existing) {
      const f = found.get(keyOf(e));
      if (e.source === 'ignored') {
        // A tombstone is only needed while some monitor still targets the endpoint.
        if (!f) gone.push(e.id);
        continue;
      }
      const monitorIds = f ? [...f.monitorIds].sort() : [];
      const orphaned = e.source === 'monitor' && !f;
      const serviceId = !e.serviceLocked && f?.serviceId && (e.source === 'monitor' || !e.serviceId) ? f.serviceId : e.serviceId;
      const same = monitorIds.join(',') === [...(e.monitorIds ?? [])].sort().join(',') && orphaned === e.orphaned && serviceId === e.serviceId;
      if (same) continue;
      await ctx.db.update(certEndpoints).set({ monitorIds, orphaned, serviceId, updatedAt: now }).where(eq(certEndpoints.id, e.id));
      if (orphaned && !e.orphaned) result.orphaned++;
      else result.updated++;
    }

    // Only while still a tombstone: it may have been added back by hand meanwhile.
    for (let i = 0; i < gone.length; i += 500) await ctx.db.delete(certEndpoints).where(and(inArray(certEndpoints.id, gone.slice(i, i + 500)), eq(certEndpoints.source, 'ignored')));

    if (s.autoDiscover) {
      const fresh = [...found.entries()].filter(([k]) => !byKey.has(k)).map(([, f]) => f);
      for (let i = 0; i < fresh.length; i += 500) {
        const rows = await ctx.db
          .insert(certEndpoints)
          .values(
            fresh.slice(i, i + 500).map((f) => ({
              host: f.host,
              port: f.port,
              servername: f.servername,
              kind: f.kind,
              source: 'monitor',
              monitorIds: [...f.monitorIds].sort(),
              serviceId: f.serviceId,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: certEndpoints.id });
        result.created += rows.length;
      }
    }

    if (s.autoDiscoverDomains) {
      const hosts = await ctx.db.select({ host: certEndpoints.host }).from(certEndpoints).where(visibleEndpoint);
      const wanted = new Set(hosts.map((h) => publicDomain(h.host)).filter((d): d is string => !!d));
      const domains = await ctx.db.select({ id: certDomains.id, domain: certDomains.domain, source: certDomains.source }).from(certDomains);
      const have = new Set(domains.map((d) => d.domain));
      const add = [...wanted].filter((d) => !have.has(d));
      for (let i = 0; i < add.length; i += 500) {
        const rows = await ctx.db
          .insert(certDomains)
          .values(add.slice(i, i + 500).map((domain) => ({ domain, source: 'auto' })))
          .onConflictDoNothing()
          .returning({ id: certDomains.id });
        result.domainsCreated += rows.length;
      }
      // Domains deleted by hand stay as hidden 'ignored' rows so discovery does not bring them back,
      // until no endpoint needs them any more.
      const stale = domains.filter((d) => (d.source === 'auto' || d.source === 'ignored') && !wanted.has(d.domain)).map((d) => d.id);
      for (const id of stale) {
        const removed = await ctx.mutex.run(`certs:domain:${id}`, async () => {
          // Re-read under the lock: the domain may have been added back by hand meanwhile.
          const [d] = await ctx.db.select().from(certDomains).where(eq(certDomains.id, id));
          if (!d || (d.source !== 'auto' && d.source !== 'ignored')) return null;
          await resolveDomainAlerts(ctx, d);
          await ctx.db.delete(certDomains).where(eq(certDomains.id, id));
          return d.source;
        });
        if (removed === 'auto') result.domainsRemoved++;
      }
    }
    return result;
  });
}
