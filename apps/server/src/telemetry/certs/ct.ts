// Certificate transparency watch: every publicly trusted certificate is logged, so polling the
// logs (through crt.sh) reveals certificates issued for a domain that nobody deployed, or that a
// CA other than the expected ones issued.
import { and, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certCtEntries, certDomains, certEndpoints } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import { CT_FLAG_LABELS, DAY_MS, dnField, issuerLabel, type CertSettings, type CtFlag, type CtListResponse, type CtState } from '../../shared/certs';
import { sendNotice } from './alerts';
import { markDue } from './engine';
import { normalizeSerial } from './scanner';
import { loadCertSettings } from './settings';
import { toCtEntry, visibleEndpoint, type CtRow, type DomainRow } from './store';

const MAX_ENTRIES = 5000;
const CHUNK = 500;

interface CrtShRecord {
  issuer_name?: unknown;
  common_name?: unknown;
  name_value?: unknown;
  id?: unknown;
  entry_timestamp?: unknown;
  not_before?: unknown;
  not_after?: unknown;
  serial_number?: unknown;
}

export interface CtCert {
  logId: string;
  serial: string;
  issuer: string;
  commonName: string | null;
  names: string[];
  notBefore: number | null;
  notAfter: number | null;
  loggedAt: number | null;
}

// crt.sh timestamps are UTC without a zone designator.
function utc(v: unknown): number | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v}Z`);
  return Number.isFinite(t) ? t : null;
}

export function parseCrtSh(r: CrtShRecord): CtCert | null {
  const serial = typeof r.serial_number === 'string' ? normalizeSerial(r.serial_number) : '';
  if (!serial) return null;
  const names = typeof r.name_value === 'string' ? r.name_value.split(/\s+/).map((n) => n.trim().toLowerCase()).filter(Boolean) : [];
  const cn = typeof r.common_name === 'string' && r.common_name.trim() ? r.common_name.trim().toLowerCase() : null;
  return {
    logId: r.id === undefined || r.id === null ? '' : String(r.id),
    serial,
    issuer: typeof r.issuer_name === 'string' ? r.issuer_name.trim() : '',
    commonName: cn,
    names: [...new Set(cn ? [cn, ...names] : names)].sort(),
    notBefore: utc(r.not_before),
    notAfter: utc(r.not_after),
    loggedAt: utc(r.entry_timestamp),
  };
}

async function fetchCrtSh(base: string, q: string, timeoutMs: number): Promise<CrtShRecord[]> {
  const url = `${base}/?q=${encodeURIComponent(q)}&output=json&exclude=expired&deduplicate=Y`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Opsvorn certificate monitor' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(err instanceof Error && err.name === 'TimeoutError' ? `crt.sh did not answer within ${Math.round(timeoutMs / 1000)} s` : `crt.sh is unreachable: ${errorMessage(err)}`);
  }
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`crt.sh answered HTTP ${res.status}${res.status === 429 || res.status === 503 ? ' (busy, retrying later)' : ''}`);
  const text = await res.text();
  if (!text.trim()) return [];
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('crt.sh returned a response that is not JSON');
  }
  if (!Array.isArray(body)) throw new Error('crt.sh returned an unexpected response');
  return body as CrtShRecord[];
}

/** Unexpired certificates logged for the domain and its subdomains, newest first. */
export async function searchCt(domain: string, settings: Pick<CertSettings, 'ctBaseUrl' | 'timeoutMs'>): Promise<CtCert[]> {
  const timeout = Math.min(90_000, Math.max(30_000, settings.timeoutMs * 4));
  const [exact, wild] = await Promise.all([fetchCrtSh(settings.ctBaseUrl, domain, timeout), fetchCrtSh(settings.ctBaseUrl, `%.${domain}`, timeout)]);
  const byKey = new Map<string, CtCert>();
  for (const rec of [...exact, ...wild]) {
    const c = parseCrtSh(rec);
    if (!c) continue;
    const key = `${c.serial}|${c.issuer}`;
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, c);
    else {
      // Precertificate and certificate entries: keep the earliest log time and every name.
      prev.names = [...new Set([...prev.names, ...c.names])].sort();
      if (c.loggedAt !== null && (prev.loggedAt === null || c.loggedAt < prev.loggedAt)) prev.loggedAt = c.loggedAt;
    }
  }
  return [...byKey.values()].sort((a, b) => (b.loggedAt ?? 0) - (a.loggedAt ?? 0)).slice(0, MAX_ENTRIES);
}

// ---- Expectations

/** CAA issuer domains → substrings of the issuer names of the CAs behind them. */
const CAA_ISSUERS: Record<string, string[]> = {
  'letsencrypt.org': ["let's encrypt"],
  'pki.goog': ['google trust services'],
  'digicert.com': ['digicert', 'geotrust', 'thawte', 'rapidssl'],
  'symantec.com': ['digicert', 'symantec'],
  'geotrust.com': ['geotrust', 'digicert'],
  'thawte.com': ['thawte', 'digicert'],
  'rapidssl.com': ['rapidssl', 'digicert'],
  'quovadisglobal.com': ['quovadis', 'digicert'],
  'amazon.com': ['amazon'],
  'amazontrust.com': ['amazon'],
  'awstrust.com': ['amazon'],
  'amazonaws.com': ['amazon'],
  'sectigo.com': ['sectigo', 'comodo', 'usertrust'],
  'comodoca.com': ['sectigo', 'comodo', 'usertrust'],
  'comodo.com': ['sectigo', 'comodo', 'usertrust'],
  'usertrust.com': ['usertrust', 'sectigo'],
  'globalsign.com': ['globalsign'],
  'godaddy.com': ['godaddy', 'starfield'],
  'starfieldtech.com': ['starfield', 'godaddy'],
  'zerossl.com': ['zerossl'],
  'buypass.com': ['buypass'],
  'buypass.no': ['buypass'],
  'ssl.com': ['ssl.com', 'ssl corporation'],
  'entrust.net': ['entrust'],
  'affirmtrust.com': ['affirmtrust', 'entrust'],
  'identrust.com': ['identrust'],
  'microsoft.com': ['microsoft'],
  'apple.com': ['apple'],
  'certum.pl': ['certum', 'asseco'],
  'certum.eu': ['certum', 'asseco'],
  'harica.gr': ['harica', 'hellenic academic'],
  'actalis.it': ['actalis'],
  'telesec.de': ['telesec', 't-systems'],
  'trustwave.com': ['trustwave'],
  'networksolutions.com': ['network solutions'],
};

export interface IssuerExpectations {
  /** Lowercase substrings, any of which makes an issuer expected. */
  patterns: string[];
  /** Where the expectations come from (shown in notices and the UI). */
  basis: 'configured' | 'observed' | 'none';
}

/** Issuer names of the certificates served by the domain's endpoints. */
async function observedIssuers(ctx: Ctx, domain: string): Promise<string[]> {
  const rows = await ctx.db
    .selectDistinct({ issuer: certEndpoints.issuer })
    .from(certEndpoints)
    .where(and(visibleEndpoint, sql`${certEndpoints.issuer} is not null`, or(eq(certEndpoints.host, domain), sql`${certEndpoints.host} like ${`%.${domain}`}`)));
  return rows.map((r) => r.issuer!.trim()).filter(Boolean);
}

/** Issuers expected for a domain: configured ones plus CAA-authorised CAs, else those seen on its endpoints. */
export async function issuerExpectations(ctx: Ctx, d: Pick<DomainRow, 'domain' | 'allowedIssuers' | 'caa'>): Promise<IssuerExpectations> {
  const configured = new Set<string>();
  for (const a of d.allowedIssuers ?? []) if (a.trim()) configured.add(a.trim().toLowerCase());
  for (const ca of d.caa ?? []) {
    const mapped = CAA_ISSUERS[ca.toLowerCase()];
    if (mapped) for (const m of mapped) configured.add(m);
    else {
      const stem = ca.toLowerCase().split('.')[0];
      if (stem) configured.add(stem);
    }
  }
  if (configured.size) return { patterns: [...configured], basis: 'configured' };
  const patterns = (await observedIssuers(ctx, d.domain)).map((i) => i.toLowerCase());
  return patterns.length ? { patterns, basis: 'observed' } : { patterns: [], basis: 'none' };
}

export function issuerExpected(issuer: string, exp: IssuerExpectations): boolean | null {
  if (exp.basis === 'none') return null;
  const dn = issuer.toLowerCase();
  const org = (dnField(issuer, 'O') ?? '').toLowerCase();
  const cn = (dnField(issuer, 'CN') ?? '').toLowerCase();
  return exp.patterns.some((p) => dn.includes(p) || (org && p.includes(org)) || (cn && p === cn));
}

export function ctFlagsFor(cert: Pick<CtCert, 'issuer'>, seen: boolean, deploymentKnown: boolean, exp: IssuerExpectations): CtFlag[] {
  const flags: CtFlag[] = [];
  if (!seen && deploymentKnown) flags.push('unknown_cert');
  if (issuerExpected(cert.issuer, exp) === false) flags.push('unexpected_issuer');
  return flags;
}

/** Endpoints serving each serial (scanned leaf certificates). */
async function servingBySerial(ctx: Ctx, serials: string[]): Promise<Map<string, { id: string; host: string }>> {
  const out = new Map<string, { id: string; host: string }>();
  const unique = [...new Set(serials)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const rows = await ctx.db
      .select({ id: certEndpoints.id, host: certEndpoints.host, serial: certEndpoints.serial })
      .from(certEndpoints)
      .where(and(visibleEndpoint, inArray(certEndpoints.serial, unique.slice(i, i + CHUNK))));
    for (const r of rows) if (r.serial && !out.has(r.serial)) out.set(r.serial, { id: r.id, host: r.host });
  }
  return out;
}

async function domainHasEndpoints(ctx: Ctx, domain: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: certEndpoints.id })
    .from(certEndpoints)
    .where(and(visibleEndpoint, sql`${certEndpoints.lastScanAt} is not null`, or(eq(certEndpoints.host, domain), sql`${certEndpoints.host} like ${`%.${domain}`}`)))
    .limit(1);
  return !!row;
}

/**
 * Next state when flags change: open entries close once nothing is left to look at; entries
 * reopen when a configured issuer policy newly rules their issuer out.
 */
function nextState(current: CtState, before: CtFlag[], after: CtFlag[], exp: IssuerExpectations): CtState {
  if (current === 'open' && !after.length) return 'ok';
  if (current === 'ok' && exp.basis === 'configured' && after.includes('unexpected_issuer') && !before.includes('unexpected_issuer')) return 'open';
  return current;
}

/** Recomputes sightings and flags of a domain's stored entries (deployments, new expectations). */
async function reevaluateDomain(ctx: Ctx, d: DomainRow, entries?: CtRow[]): Promise<number> {
  const list = entries ?? (await ctx.db.select().from(certCtEntries).where(eq(certCtEntries.domainId, d.id)));
  if (!list.length) return 0;
  const [exp, serving, known] = await Promise.all([issuerExpectations(ctx, d), servingBySerial(ctx, list.map((e) => e.serial)), domainHasEndpoints(ctx, d.domain)]);
  let changed = 0;
  for (const e of list) {
    const seen = serving.get(e.serial) ?? null;
    const before = (e.flags ?? []) as CtFlag[];
    const flags = ctFlagsFor(e, !!seen, known, exp);
    const state = nextState(e.state as CtState, before, flags, exp);
    if ((seen?.id ?? null) === e.seenEndpointId && flags.join() === before.join() && state === e.state) continue;
    await ctx.db.update(certCtEntries).set({ seenEndpointId: seen?.id ?? null, flags, state }).where(eq(certCtEntries.id, e.id));
    changed += 1;
  }
  return changed;
}

export interface CtPollResult {
  found: number;
  added: number;
  open: number;
  baseline: boolean;
}

/**
 * Polls the logs for one domain. The first successful poll records a baseline without notices;
 * later certificates that are flagged open and are announced to the notice channels.
 */
export async function pollCt(ctx: Ctx, domainId: string, settings?: CertSettings): Promise<CtPollResult | null> {
  const s = settings ?? (await loadCertSettings(ctx.db));
  return ctx.mutex.run(`certs:ct:${domainId}`, async () => {
    const [d] = await ctx.db.select().from(certDomains).where(eq(certDomains.id, domainId));
    if (!d || d.source === 'ignored') return null;
    const now = new Date();
    let certs: CtCert[];
    try {
      certs = await searchCt(d.domain, s);
    } catch (err) {
      await ctx.db.update(certDomains).set({ ctLastPolledAt: now, ctLastError: errorMessage(err) }).where(eq(certDomains.id, d.id));
      throw err;
    }
    const existing = await ctx.db.select().from(certCtEntries).where(eq(certCtEntries.domainId, d.id));
    const have = new Set(existing.map((e) => `${e.serial}|${e.issuer}`));
    const fresh = certs.filter((c) => !have.has(`${c.serial}|${c.issuer}`));
    const baseline = !d.ctBaselined;
    const [exp, serving, known] = await Promise.all([issuerExpectations(ctx, d), servingBySerial(ctx, fresh.map((c) => c.serial)), domainHasEndpoints(ctx, d.domain)]);
    const rows = fresh.map((c) => {
      const seen = serving.get(c.serial) ?? null;
      const flags = ctFlagsFor(c, !!seen, known, exp);
      // The baseline only opens certificates from unexpected issuers: older undeployed ones are noise.
      const state: CtState = flags.length && (!baseline || flags.includes('unexpected_issuer')) ? 'open' : 'ok';
      return {
        domainId: d.id,
        logId: c.logId,
        serial: c.serial,
        issuer: c.issuer,
        commonName: c.commonName,
        names: c.names,
        notBefore: c.notBefore ? new Date(c.notBefore) : null,
        notAfter: c.notAfter ? new Date(c.notAfter) : null,
        loggedAt: c.loggedAt ? new Date(c.loggedAt) : null,
        seenEndpointId: seen?.id ?? null,
        flags,
        state,
        baseline,
        firstSeenAt: now,
      };
    });
    const inserted: CtRow[] = [];
    for (let i = 0; i < rows.length; i += CHUNK) {
      inserted.push(...(await ctx.db.insert(certCtEntries).values(rows.slice(i, i + CHUNK)).onConflictDoNothing().returning()));
    }
    await reevaluateDomain(ctx, d, existing);
    await ctx.db.update(certDomains).set({ ctLastPolledAt: now, ctLastError: null, ctBaselined: true }).where(eq(certDomains.id, d.id));
    // A renewal is usually deployed within minutes: rescan the endpoints it names rather than
    // reporting it as undeployed.
    const names = [...new Set(inserted.filter((r) => (r.flags ?? []).includes('unknown_cert')).flatMap((r) => r.names ?? []))].filter((n) => !n.startsWith('*.'));
    if (!baseline && names.length) {
      const eps = await ctx.db.select({ id: certEndpoints.id }).from(certEndpoints).where(inArray(certEndpoints.host, names.slice(0, CHUNK)));
      if (eps.length) await markDue(ctx, eps.map((e) => e.id));
    }
    await announcePending(ctx, s, d.id, now.getTime());
    const [open] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(certCtEntries)
      .where(and(eq(certCtEntries.domainId, d.id), eq(certCtEntries.state, 'open')));
    return { found: certs.length, added: inserted.length, open: Number(open?.n ?? 0), baseline };
  });
}

/** Undeployed certificates get this long to show up on an endpoint before they are announced. */
export const CT_DEPLOY_GRACE_MS = DAY_MS;

/**
 * Announces open entries not announced yet: unexpected issuers right away, undeployed
 * certificates once the deployment grace period has passed. Baseline entries are never announced.
 */
export async function announcePending(ctx: Ctx, settings: CertSettings, domainId?: string, now = Date.now()): Promise<number> {
  const pending = await ctx.db
    .select()
    .from(certCtEntries)
    .where(
      and(
        eq(certCtEntries.state, 'open'),
        eq(certCtEntries.baseline, false),
        isNull(certCtEntries.notifiedAt),
        domainId ? eq(certCtEntries.domainId, domainId) : undefined,
        or(sql`${certCtEntries.flags}::text like '%unexpected_issuer%'`, lte(certCtEntries.firstSeenAt, new Date(now - CT_DEPLOY_GRACE_MS))),
      ),
    );
  if (!pending.length) return 0;
  const byDomain = new Map<string, CtRow[]>();
  for (const e of pending) byDomain.set(e.domainId, [...(byDomain.get(e.domainId) ?? []), e]);
  const domains = await ctx.db.select().from(certDomains).where(inArray(certDomains.id, [...byDomain.keys()]));
  for (const d of domains) {
    const list = byDomain.get(d.id)!;
    try {
      await announceCt(ctx, settings, d, list, await issuerExpectations(ctx, d));
    } catch (err) {
      ctx.log.warn(`certificates: CT notice for ${d.domain} failed: ${errorMessage(err)}`);
    }
    await ctx.db
      .update(certCtEntries)
      .set({ notifiedAt: new Date(now) })
      .where(inArray(certCtEntries.id, list.map((e) => e.id)));
  }
  return pending.length;
}

async function announceCt(ctx: Ctx, settings: CertSettings, d: DomainRow, opened: CtRow[], exp: IssuerExpectations): Promise<void> {
  const unexpected = opened.filter((e) => (e.flags ?? []).includes('unexpected_issuer'));
  const lines = opened.slice(0, 10).map((e) => {
    const flags = ((e.flags ?? []) as CtFlag[]).map((f) => CT_FLAG_LABELS[f].toLowerCase()).join('; ');
    return `• ${e.commonName ?? e.names[0] ?? e.serial} from ${issuerLabel(e.issuer)}${flags ? ` (${flags})` : ''}`;
  });
  if (opened.length > lines.length) lines.push(`…and ${opened.length - lines.length} more`);
  const expectedNote =
    exp.basis === 'configured' ? 'Expected issuers come from the domain settings and its CAA records.' : exp.basis === 'observed' ? 'Expected issuers are the ones seen on your endpoints.' : '';
  await sendNotice(ctx, settings, {
    title: `${opened.length === 1 ? 'New certificate' : `${opened.length} new certificates`} for ${d.domain} in certificate transparency logs`,
    text: [lines.join('\n'), 'If you did not request these certificates, revoke them through the issuing CA and review who can obtain certificates for the domain.', expectedNote]
      .filter(Boolean)
      .join('\n\n'),
    url: `/certificates/transparency?domain=${d.id}`,
    severity: unexpected.length ? 'warning' : 'info',
    fields: [
      { name: 'Domain', value: d.domain },
      { name: 'Certificates', value: String(opened.length) },
      ...(unexpected.length ? [{ name: 'Unexpected issuer', value: [...new Set(unexpected.map((e) => issuerLabel(e.issuer)))].join(', ') }] : []),
    ],
    dedupKey: `certs:ct:${d.id}:${opened[0]!.id}`,
    data: { certDomain: d.domain, ctEntryIds: opened.map((e) => e.id) },
  });
}

/** Polls watched domains whose interval has elapsed (a few per pass; crt.sh is slow). */
export async function pollDueCt(ctx: Ctx, limit = 3): Promise<number> {
  const settings = await loadCertSettings(ctx.db);
  if (!settings.ctEnabled) return 0;
  const cutoff = new Date(Date.now() - settings.ctIntervalHours * 3_600_000);
  const due = await ctx.db
    .select({ id: certDomains.id, domain: certDomains.domain })
    .from(certDomains)
    .where(and(eq(certDomains.watchCt, true), ne(certDomains.source, 'ignored'), or(isNull(certDomains.ctLastPolledAt), lte(certDomains.ctLastPolledAt, cutoff))))
    .orderBy(sql`${certDomains.ctLastPolledAt} asc nulls first`)
    .limit(limit);
  for (const d of due) {
    try {
      await pollCt(ctx, d.id, settings);
    } catch (err) {
      ctx.log.warn(`certificates: CT poll for ${d.domain} failed: ${errorMessage(err)}`);
    }
  }
  return due.length;
}

/**
 * Clears "not deployed" flags once a certificate shows up on a scanned endpoint, then announces
 * entries whose grace period ran out.
 */
export async function reconcileCt(ctx: Ctx, settings?: CertSettings, now = Date.now()): Promise<number> {
  const open = await ctx.db
    .select({ domainId: certCtEntries.domainId })
    .from(certCtEntries)
    .where(and(eq(certCtEntries.state, 'open'), sql`${certCtEntries.flags}::text like '%unknown_cert%'`))
    .groupBy(certCtEntries.domainId);
  let changed = 0;
  if (open.length) {
    const domains = await ctx.db
      .select()
      .from(certDomains)
      .where(inArray(certDomains.id, open.map((o) => o.domainId)));
    for (const d of domains) changed += await ctx.mutex.run(`certs:ct:${d.id}`, () => reevaluateDomain(ctx, d));
  }
  await announcePending(ctx, settings ?? (await loadCertSettings(ctx.db)), undefined, now);
  return changed;
}

/** Adds an issuer to a domain's expected issuers and closes entries it explains. */
export async function allowIssuer(ctx: Ctx, domainId: string, issuer: string): Promise<DomainRow | null> {
  const name = (dnField(issuer, 'O') ?? dnField(issuer, 'CN') ?? issuer).trim();
  return ctx.mutex.run(`certs:ct:${domainId}`, async () => {
    const [d] = await ctx.db.select().from(certDomains).where(and(eq(certDomains.id, domainId), ne(certDomains.source, 'ignored')));
    if (!d) return null;
    if (!name || (d.allowedIssuers ?? []).includes(name)) return d;
    // The first configured issuer replaces the observed ones as the expectation: keep those allowed.
    const seed = (await issuerExpectations(ctx, d)).basis === 'observed' ? await observedIssuers(ctx, d.domain) : [];
    const [updated] = await ctx.db
      .update(certDomains)
      .set({ allowedIssuers: [...new Set([...(d.allowedIssuers ?? []), ...seed, name])] })
      .where(eq(certDomains.id, d.id))
      .returning();
    await reevaluateDomain(ctx, updated!);
    return updated!;
  });
}

/** Recomputes a domain's CT flags, e.g. after its expected issuers or CAA records changed. */
export async function refreshCtFlags(ctx: Ctx, domainId: string): Promise<number> {
  return ctx.mutex.run(`certs:ct:${domainId}`, async () => {
    const [d] = await ctx.db.select().from(certDomains).where(and(eq(certDomains.id, domainId), ne(certDomains.source, 'ignored')));
    return d ? reevaluateDomain(ctx, d) : 0;
  });
}

/** CT entries (open ones first, newest first) and the domains they belong to. */
export async function listCt(ctx: Ctx, opts: { domainId?: string; state?: CtState; limit?: number } = {}): Promise<CtListResponse> {
  const where = and(
    ne(certDomains.source, 'ignored'),
    opts.domainId ? eq(certCtEntries.domainId, opts.domainId) : undefined,
    opts.state ? eq(certCtEntries.state, opts.state) : undefined,
  );
  const [list, domains] = await Promise.all([
    ctx.db
      .select({ entry: certCtEntries, domain: certDomains.domain, seenHost: certEndpoints.host })
      .from(certCtEntries)
      .innerJoin(certDomains, eq(certDomains.id, certCtEntries.domainId))
      .leftJoin(certEndpoints, eq(certEndpoints.id, certCtEntries.seenEndpointId))
      .where(where)
      .orderBy(sql`case ${certCtEntries.state} when 'open' then 0 when 'acknowledged' then 1 else 2 end`, sql`${certCtEntries.loggedAt} desc nulls last`, desc(certCtEntries.firstSeenAt))
      .limit(Math.min(Math.max(opts.limit ?? 500, 1), MAX_ENTRIES)),
    ctx.db
      .select({ id: certDomains.id, domain: certDomains.domain, watchCt: certDomains.watchCt, ctLastPolledAt: certDomains.ctLastPolledAt, ctLastError: certDomains.ctLastError })
      .from(certDomains)
      .where(ne(certDomains.source, 'ignored'))
      .orderBy(certDomains.domain),
  ]);
  return {
    entries: list.map((r) => toCtEntry(r.entry, r.domain, r.seenHost)),
    domains: domains.map((d) => ({ ...d, ctLastPolledAt: d.ctLastPolledAt ? d.ctLastPolledAt.getTime() : null })),
  };
}

export async function acknowledgeCt(ctx: Ctx, ids: string[], by: string): Promise<number> {
  if (!ids.length) return 0;
  const updated = await ctx.db
    .update(certCtEntries)
    .set({ state: 'acknowledged', acknowledgedBy: by, acknowledgedAt: new Date() })
    .where(and(inArray(certCtEntries.id, ids), eq(certCtEntries.state, 'open')))
    .returning({ id: certCtEntries.id });
  return updated.length;
}

/** Forgets certificates that expired a month ago (the logs are only searched for unexpired ones). */
export async function pruneCt(ctx: Ctx, now = Date.now()): Promise<void> {
  await ctx.db.delete(certCtEntries).where(lt(certCtEntries.notAfter, new Date(now - 30 * DAY_MS)));
}
