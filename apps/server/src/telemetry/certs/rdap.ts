// Domain registration expiry and status over RDAP (the JSON successor of WHOIS), plus CAA records.
import { promises as dnsPromises } from 'node:dns';
import { and, asc, eq, isNull, lte, ne, or } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certDomains } from '../../db/schema';
import { errorMessage, waitText } from '../../lib/util';
import { domainStatusOf, type CertSettings } from '../../shared/certs';
import { syncDomainAlerts } from './alerts';
import { refreshCtFlags } from './ct';
import { loadCertSettings } from './settings';
import type { DomainRow } from './store';

export interface RdapInfo {
  registrar: string | null;
  registeredAt: number | null;
  expiresAt: number | null;
  lastChangedAt: number | null;
  statuses: string[];
  nameservers: string[];
  dnssec: boolean | null;
  url: string;
}

const HOUR_MS = 3_600_000;
const BOOTSTRAP_TTL_MS = 24 * HOUR_MS;
const bootstrapCache = new Map<string, { at: number; services: Array<[string[], string[]]> }>();

async function getJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { headers: { accept: 'application/rdap+json, application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** RDAP base URL serving a domain, from the IANA bootstrap registry (cached for a day). */
export async function rdapBaseFor(domain: string, bootstrapUrl: string, timeoutMs: number): Promise<string | null> {
  let entry = bootstrapCache.get(bootstrapUrl);
  if (!entry || Date.now() - entry.at > BOOTSTRAP_TTL_MS) {
    try {
      const { status, body } = await getJson(bootstrapUrl, timeoutMs);
      const services = (body as { services?: unknown })?.services;
      if (status !== 200 || !Array.isArray(services)) throw new Error(`the RDAP bootstrap registry returned HTTP ${status}`);
      entry = { at: Date.now(), services: services as Array<[string[], string[]]> };
      bootstrapCache.set(bootstrapUrl, entry);
    } catch (err) {
      if (!entry) throw err;
    }
  }
  const labels = domain.toLowerCase().split('.');
  // Longest matching suffix wins ("co.uk" before "uk").
  for (let i = 1; i < labels.length; i++) {
    const suffix = labels.slice(i).join('.');
    for (const [suffixes, urls] of entry.services) {
      if (suffixes.some((s) => s.toLowerCase() === suffix)) {
        const url = urls.find((u) => u.startsWith('https://')) ?? urls[0];
        if (url) return url.endsWith('/') ? url : `${url}/`;
      }
    }
  }
  return null;
}

/** For tests. */
export function clearRdapBootstrapCache(): void {
  bootstrapCache.clear();
}

const dateOf = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

function vcardName(entity: Record<string, any>): string | null {
  const props: unknown[] = Array.isArray(entity.vcardArray?.[1]) ? entity.vcardArray[1] : [];
  for (const p of props) {
    if (Array.isArray(p) && p[0] === 'fn' && typeof p[3] === 'string' && p[3].trim()) return p[3].trim();
  }
  return null;
}

function findRegistrar(entities: unknown): string | null {
  if (!Array.isArray(entities)) return null;
  for (const e of entities as Array<Record<string, any>>) {
    if (Array.isArray(e.roles) && e.roles.includes('registrar')) return vcardName(e) ?? (typeof e.handle === 'string' ? e.handle : null);
  }
  for (const e of entities as Array<Record<string, any>>) {
    const nested = findRegistrar(e.entities);
    if (nested) return nested;
  }
  return null;
}

/** Extracts the interesting parts of an RDAP domain response. */
export function parseRdapDomain(body: unknown, url: string): RdapInfo {
  const b = (body ?? {}) as Record<string, any>;
  const events: Array<Record<string, any>> = Array.isArray(b.events) ? b.events : [];
  const event = (action: string) => dateOf(events.find((e) => String(e.eventAction).toLowerCase() === action)?.eventDate);
  return {
    registrar: findRegistrar(b.entities),
    registeredAt: event('registration'),
    expiresAt: event('expiration'),
    lastChangedAt: event('last changed'),
    statuses: Array.isArray(b.status) ? b.status.filter((s: unknown): s is string => typeof s === 'string') : [],
    nameservers: Array.isArray(b.nameservers)
      ? [...new Set<string>(b.nameservers.map((n: Record<string, unknown>) => String(n.ldhName ?? n.unicodeName ?? '').toLowerCase().replace(/\.$/, '')).filter(Boolean))].sort()
      : [],
    dnssec: typeof b.secureDNS?.delegationSigned === 'boolean' ? b.secureDNS.delegationSigned : null,
    url,
  };
}

export class RdapError extends Error {
  constructor(
    message: string,
    readonly retryMs: number,
  ) {
    super(message);
  }
}

export async function rdapLookup(domain: string, settings: Pick<CertSettings, 'rdapBootstrapUrl' | 'timeoutMs'>): Promise<RdapInfo> {
  let base: string | null;
  try {
    base = await rdapBaseFor(domain, settings.rdapBootstrapUrl, settings.timeoutMs);
  } catch (err) {
    throw new RdapError(`RDAP bootstrap failed: ${errorMessage(err)}`, HOUR_MS);
  }
  const tld = domain.split('.').pop();
  if (!base) throw new RdapError(`The .${tld} registry does not offer RDAP`, 7 * 24 * HOUR_MS);
  const url = `${base}domain/${encodeURIComponent(domain)}`;
  let res: { status: number; body: unknown };
  try {
    res = await getJson(url, settings.timeoutMs);
  } catch (err) {
    const msg = err instanceof Error && err.name === 'TimeoutError' ? `timed out after ${waitText(settings.timeoutMs)}` : errorMessage(err);
    throw new RdapError(`RDAP lookup failed: ${msg}`, HOUR_MS);
  }
  if (res.status === 404) throw new RdapError('Not found in the registry (is the domain registered?)', 12 * HOUR_MS);
  if (res.status === 429) throw new RdapError('Rate limited by the RDAP server; retrying later', 6 * HOUR_MS);
  if (res.status !== 200 || !res.body || typeof res.body !== 'object') throw new RdapError(`The RDAP server answered HTTP ${res.status}`, 2 * HOUR_MS);
  return parseRdapDomain(res.body, url);
}

// ---- CAA

type CaaResolver = (domain: string) => Promise<Array<{ issue?: string; issuewild?: string }>>;
const dnsCaa: CaaResolver = (domain) => new dnsPromises.Resolver({ timeout: 3000, tries: 2 }).resolveCaa(domain);
let caaResolver: CaaResolver = dnsCaa;

/** Replaces the CAA lookup (tests, the demo). Pass null to restore DNS. */
export function setCaaResolver(fn: CaaResolver | null): void {
  caaResolver = fn ?? dnsCaa;
}

/** CA domains allowed to issue for the domain: [] when no CAA record exists (any CA), null when DNS failed. */
export async function lookupCaa(domain: string): Promise<string[] | null> {
  try {
    const records = await caaResolver(domain);
    const out = new Set<string>();
    for (const r of records) {
      for (const v of [r.issue, r.issuewild]) {
        const ca = typeof v === 'string' ? v.split(';')[0]!.trim().toLowerCase() : '';
        if (ca) out.add(ca);
      }
    }
    return [...out].sort();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENODATA' || code === 'ENOTFOUND' ? [] : null;
  }
}

// ---- Checks

function jitter(ms: number): number {
  return Math.round(ms * (0.9 + Math.random() * 0.2));
}

/** Looks a domain up now, stores the result and syncs its alerts. */
export async function checkDomain(ctx: Ctx, id: string, settings?: CertSettings): Promise<DomainRow | null> {
  const s = settings ?? (await loadCertSettings(ctx.db));
  let caaChanged = false;
  const row = await ctx.mutex.run(`certs:domain:${id}`, async () => {
    const [d] = await ctx.db.select().from(certDomains).where(eq(certDomains.id, id));
    if (!d || d.source === 'ignored') return null;
    const now = Date.now();
    const caa = await lookupCaa(d.domain);
    let set: Partial<typeof certDomains.$inferInsert>;
    try {
      const info = await rdapLookup(d.domain, s);
      set = {
        registrar: info.registrar,
        registeredAt: info.registeredAt ? new Date(info.registeredAt) : null,
        expiresAt: info.expiresAt ? new Date(info.expiresAt) : null,
        lastChangedAt: info.lastChangedAt ? new Date(info.lastChangedAt) : null,
        statuses: info.statuses,
        nameservers: info.nameservers,
        dnssec: info.dnssec,
        rdapUrl: info.url,
        lastError: info.expiresAt ? null : 'The registry did not publish an expiration date',
        nextCheckAt: new Date(now + jitter(s.rdapIntervalHours * HOUR_MS)),
      };
    } catch (err) {
      const retry = err instanceof RdapError ? err.retryMs : HOUR_MS;
      set = { lastError: errorMessage(err), nextCheckAt: new Date(now + jitter(Math.min(retry, Math.max(s.rdapIntervalHours * HOUR_MS, HOUR_MS)))) };
    }
    if (caa !== null) {
      set.caa = caa;
      caaChanged = JSON.stringify([...caa].sort()) !== JSON.stringify([...(d.caa ?? [])].sort());
    }
    set.lastCheckedAt = new Date(now);
    const merged = { ...d, ...set } as DomainRow;
    set.status = domainStatusOf({ lastCheckedAt: now, expiresAt: merged.expiresAt?.getTime() ?? null, statuses: merged.statuses ?? [], lastError: merged.lastError }, now);
    const [updated] = await ctx.db.update(certDomains).set(set).where(eq(certDomains.id, id)).returning();
    if (!updated) return null;
    return syncDomainAlerts(ctx, updated, s);
  });
  // CAA records name the CAs allowed to issue: they change which CT entries look unexpected.
  if (row && caaChanged && row.ctBaselined) await refreshCtFlags(ctx, id);
  return row;
}

/** Checks domains that are due. Returns how many were looked up. */
export async function checkDueDomains(ctx: Ctx, limit = 20): Promise<number> {
  const settings = await loadCertSettings(ctx.db);
  if (!settings.rdapEnabled) return 0;
  const due = await ctx.db
    .select({ id: certDomains.id })
    .from(certDomains)
    .where(and(ne(certDomains.source, 'ignored'), or(isNull(certDomains.nextCheckAt), lte(certDomains.nextCheckAt, new Date()))))
    .orderBy(asc(certDomains.domain))
    .limit(limit);
  for (const d of due) {
    try {
      await checkDomain(ctx, d.id, settings);
    } catch (err) {
      ctx.log.warn(`certificates: domain check failed: ${errorMessage(err)}`);
    }
  }
  return due.length;
}

