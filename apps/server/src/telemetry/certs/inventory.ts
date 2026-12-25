// Inventory edits (API, demo): endpoints and domains, including the tombstones left by deletions.
import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certCtEntries, certDomains, certEndpoints } from '../../db/schema';
import { conflict } from '../../lib/util';
import { formatHostPort, isIpAddress, isValidHost, kindForPort, parseImportText, type CertEndpointKind, type CertImportResult } from '../../shared/certs';
import { resolveDomainAlerts, syncDomainAlerts, syncEndpointAlerts } from './alerts';
import { refreshCtFlags } from './ct';
import { loadCertSettings } from './settings';
import { endpointName, endpointRows, type DomainRow } from './store';

const CHUNK = 500;

export { kindForPort };

/** Normalized SNI name: '' when it is the host itself. */
export function sniFor(host: string, servername: string | null | undefined): string {
  const s = (servername ?? '').trim().toLowerCase().replace(/\.$/, '');
  return s === host ? '' : s;
}

/** SNI names must be hostnames: clients never send an IP address as SNI. */
export const isValidSni = (s: string): boolean => s === '' || (isValidHost(s) && !isIpAddress(s));

export interface NewEndpoint {
  host: string;
  port: number;
  servername?: string | null;
  address?: string | null;
  locationId?: string | null;
  label?: string | null;
  kind?: CertEndpointKind;
  tags?: string[];
  enabled?: boolean;
  serviceId?: string | null;
  source?: 'manual' | 'import';
}

function endpointValues(input: NewEndpoint) {
  const host = input.host.trim().toLowerCase().replace(/\.$/, '');
  return {
    host,
    port: input.port,
    servername: sniFor(host, input.servername),
    address: input.address?.trim() || null,
    locationId: input.locationId ?? null,
    label: input.label?.trim() || null,
    kind: input.kind ?? kindForPort(input.port),
    tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))],
    enabled: input.enabled ?? true,
    serviceId: input.serviceId ?? null,
    serviceLocked: !!input.serviceId,
    source: input.source ?? 'manual',
  };
}

/**
 * Adds an endpoint (due for a scan right away). A tombstone of the same target is revived, keeping
 * its history. Throws 409 when the endpoint is already in the inventory.
 */
export async function createEndpoint(ctx: Ctx, input: NewEndpoint): Promise<string> {
  const values = endpointValues(input);
  const [existing] = await ctx.db
    .select({ id: certEndpoints.id, source: certEndpoints.source })
    .from(certEndpoints)
    .where(and(eq(certEndpoints.host, values.host), eq(certEndpoints.port, values.port), eq(certEndpoints.servername, values.servername)));
  if (existing && existing.source !== 'ignored') throw conflict(`${endpointName(values)} is already in the inventory`);
  if (existing) {
    const [revived] = await ctx.db
      .update(certEndpoints)
      .set({ ...values, orphaned: false, nextScanAt: null, updatedAt: new Date() })
      .where(and(eq(certEndpoints.id, existing.id), eq(certEndpoints.source, 'ignored')))
      .returning({ id: certEndpoints.id });
    if (revived) return revived.id;
  }
  const [row] = await ctx.db.insert(certEndpoints).values(values).onConflictDoNothing().returning({ id: certEndpoints.id });
  if (!row) throw conflict(`${endpointName(values)} is already in the inventory`);
  return row.id;
}

/**
 * Bulk import: one endpoint per line (host, host:port, URL or CSV host,port,sni,label).
 * Existing endpoints are counted and left alone.
 */
export async function importEndpoints(ctx: Ctx, text: string, opts: { serviceId?: string | null; locationId?: string | null; tags?: string[] } = {}): Promise<CertImportResult> {
  const { entries, errors } = parseImportText(text);
  const valid = entries.filter((e) => {
    if (e.servername && !isValidSni(e.servername.toLowerCase())) {
      errors.push({ line: e.line, text: [formatHostPort(e.host, e.port), e.servername].join(' '), error: 'Invalid SNI name (a hostname, not an IP address)' });
      return false;
    }
    return true;
  });
  const drafts = valid.map((e) =>
    endpointValues({ host: e.host, port: e.port, servername: e.servername, label: e.label, kind: e.kind, serviceId: opts.serviceId, locationId: opts.locationId, tags: opts.tags, source: 'import' }),
  );
  const keyOf = (e: { host: string; port: number; servername: string }) => `${e.host}|${e.port}|${e.servername}`;
  const known = new Map<string, { id: string; source: string }>();
  const hosts = [...new Set(drafts.map((d) => d.host))];
  for (let i = 0; i < hosts.length; i += CHUNK) {
    const list = await ctx.db
      .select({ id: certEndpoints.id, host: certEndpoints.host, port: certEndpoints.port, servername: certEndpoints.servername, source: certEndpoints.source })
      .from(certEndpoints)
      .where(inArray(certEndpoints.host, hosts.slice(i, i + CHUNK)));
    for (const r of list) known.set(keyOf(r), r);
  }
  let existing = 0;
  const ids: string[] = [];
  const fresh: typeof drafts = [];
  const seen = new Set<string>();
  for (const d of drafts) {
    const k = keyOf(d);
    if (seen.has(k)) continue;
    seen.add(k);
    const row = known.get(k);
    if (!row) fresh.push(d);
    else if (row.source !== 'ignored') existing++;
    else {
      const [revived] = await ctx.db
        .update(certEndpoints)
        .set({ ...d, orphaned: false, nextScanAt: null, updatedAt: new Date() })
        .where(and(eq(certEndpoints.id, row.id), eq(certEndpoints.source, 'ignored')))
        .returning({ id: certEndpoints.id });
      if (revived) ids.push(revived.id);
      else fresh.push(d);
    }
  }
  for (let i = 0; i < fresh.length; i += CHUNK) {
    const rows = await ctx.db.insert(certEndpoints).values(fresh.slice(i, i + CHUNK)).onConflictDoNothing().returning({ id: certEndpoints.id });
    ids.push(...rows.map((r) => r.id));
    existing += fresh.slice(i, i + CHUNK).length - rows.length;
  }
  errors.sort((a, b) => a.line - b.line);
  return { created: ids.length, existing, errors, ids };
}

export interface EndpointPatch {
  label?: string | null;
  address?: string | null;
  locationId?: string | null;
  kind?: CertEndpointKind;
  tags?: string[];
  enabled?: boolean;
  serviceId?: string | null;
}

/**
 * Edits an endpoint and re-syncs its alerts (disabling resolves them, a new service moves them).
 * Returns whether it should be rescanned (connection details changed or it was re-enabled), or
 * null when the endpoint does not exist.
 */
export async function updateEndpoint(ctx: Ctx, id: string, patch: EndpointPatch): Promise<{ rescan: boolean } | null> {
  const settings = await loadCertSettings(ctx.db);
  return ctx.mutex.run(`certs:alerts:${id}`, async () => {
    const [row] = await endpointRows(ctx, eq(certEndpoints.id, id));
    if (!row) return null;
    const set: Partial<typeof certEndpoints.$inferInsert> = { updatedAt: new Date() };
    if (patch.label !== undefined) set.label = patch.label?.trim() || null;
    if (patch.address !== undefined) set.address = patch.address?.trim() || null;
    if (patch.locationId !== undefined) set.locationId = patch.locationId;
    if (patch.kind !== undefined) set.kind = patch.kind;
    if (patch.tags !== undefined) set.tags = [...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))];
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.serviceId !== undefined) {
      set.serviceId = patch.serviceId;
      // Clearing the service lets discovery link the monitors' service again.
      set.serviceLocked = patch.serviceId !== null;
    }
    const rescan =
      (set.address !== undefined && set.address !== row.address) ||
      (set.locationId !== undefined && set.locationId !== row.locationId) ||
      (set.kind !== undefined && set.kind !== row.kind) ||
      (set.enabled === true && !row.enabled);
    if (rescan) set.nextScanAt = null;
    const [updated] = await ctx.db.update(certEndpoints).set(set).where(eq(certEndpoints.id, id)).returning();
    if (!updated) return null;
    await syncEndpointAlerts(ctx, updated, settings);
    return { rescan };
  });
}

// ---------------------------------------------------------------------------------------------
// Domains

export interface DomainInput {
  domain: string;
  serviceId?: string | null;
  watchCt?: boolean;
  allowedIssuers?: string[];
}

const issuerList = (list: string[]) => [...new Set(list.map((s) => s.trim()).filter(Boolean))];

/** Lookup results and CT state of a domain that has never been checked. */
const FRESH_DOMAIN = {
  status: 'pending',
  registrar: null,
  registeredAt: null,
  expiresAt: null,
  lastChangedAt: null,
  statuses: [],
  nameservers: [],
  dnssec: null,
  rdapUrl: null,
  caa: null,
  lastCheckedAt: null,
  nextCheckAt: null,
  lastError: null,
  expiryLevel: null,
  statusAlert: null,
  alertServiceId: null,
  ctLastPolledAt: null,
  ctLastError: null,
  ctBaselined: false,
} satisfies Partial<typeof certDomains.$inferInsert>;

/** Tracks a domain (looked up on the next pass). Reviving a deleted one keeps nothing from before. */
export async function addDomain(ctx: Ctx, input: DomainInput): Promise<DomainRow> {
  const values = {
    domain: input.domain,
    source: 'manual',
    serviceId: input.serviceId ?? null,
    watchCt: input.watchCt ?? true,
    allowedIssuers: issuerList(input.allowedIssuers ?? []),
  };
  const [existing] = await ctx.db.select({ id: certDomains.id, source: certDomains.source }).from(certDomains).where(eq(certDomains.domain, input.domain));
  if (existing && existing.source !== 'ignored') throw conflict(`${input.domain} is already tracked`);
  if (existing) {
    // Under the domain lock so discovery cannot drop the tombstone while it is being revived.
    const revived = await ctx.mutex.run(`certs:domain:${existing.id}`, async () => {
      const [row] = await ctx.db
        .update(certDomains)
        .set({ ...values, ...FRESH_DOMAIN, createdAt: new Date() })
        .where(and(eq(certDomains.id, existing.id), eq(certDomains.source, 'ignored')))
        .returning();
      return row;
    });
    if (revived) return revived;
  }
  const [row] = await ctx.db.insert(certDomains).values(values).onConflictDoNothing().returning();
  if (!row) throw conflict(`${input.domain} is already tracked`);
  return row;
}

/** Edits a domain; an auto-discovered one becomes manual so discovery leaves it alone. */
export async function updateDomain(ctx: Ctx, id: string, patch: Omit<DomainInput, 'domain'>): Promise<DomainRow | null> {
  const settings = await loadCertSettings(ctx.db);
  let issuersChanged = false;
  const row = await ctx.mutex.run(`certs:domain:${id}`, async () => {
    const [d] = await ctx.db.select().from(certDomains).where(eq(certDomains.id, id));
    if (!d || d.source === 'ignored') return null;
    const set: Partial<typeof certDomains.$inferInsert> = { source: 'manual' };
    if (patch.serviceId !== undefined) set.serviceId = patch.serviceId;
    if (patch.watchCt !== undefined) set.watchCt = patch.watchCt;
    if (patch.allowedIssuers !== undefined) {
      set.allowedIssuers = issuerList(patch.allowedIssuers);
      issuersChanged = JSON.stringify([...set.allowedIssuers].sort()) !== JSON.stringify([...(d.allowedIssuers ?? [])].sort());
    }
    const [updated] = await ctx.db.update(certDomains).set(set).where(eq(certDomains.id, id)).returning();
    return updated ? syncDomainAlerts(ctx, updated, settings) : null;
  });
  if (row && issuersChanged) await refreshCtFlags(ctx, id);
  return row;
}

/**
 * Stops tracking a domain: alerts are resolved and CT findings dropped. The row stays as a hidden
 * tombstone so discovery does not add the domain back.
 */
export async function deleteDomain(ctx: Ctx, id: string): Promise<boolean> {
  const done = await ctx.mutex.run(`certs:domain:${id}`, () =>
    ctx.mutex.run(`certs:ct:${id}`, async () => {
      const [d] = await ctx.db.select().from(certDomains).where(eq(certDomains.id, id));
      if (!d || d.source === 'ignored') return false;
      await resolveDomainAlerts(ctx, d);
      await ctx.db.delete(certCtEntries).where(eq(certCtEntries.domainId, id));
      await ctx.db
        .update(certDomains)
        .set({ source: 'ignored', watchCt: false, expiryLevel: null, statusAlert: null, alertServiceId: null, ctBaselined: false, ctLastPolledAt: null, ctLastError: null })
        .where(eq(certDomains.id, id));
      return true;
    }),
  );
  return done;
}
