// Certificate inventory persistence: DTO mappers, change detection and run-length scan history.
import { and, desc, eq, getTableColumns, gte, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { alerts, certChanges, certCtEntries, certDomains, certEndpoints, certScans, locations, monitors, services } from '../../db/schema';
import { monitorLocations } from '../../engine/ingest';
import { sha256 } from '../../lib/crypto';
import { ONLINE_MS } from '../../runner/calls';
import {
  CERT_ENDPOINT_KINDS,
  CERT_GRADES,
  CERT_STATUSES,
  DAY_MS,
  GRADE_RANK,
  expiryLevel,
  formatHostPort,
  isCertGrade,
  type CertChange,
  type CertChangeKind,
  type CertChangeSeverity,
  type CertDomain,
  type CertEndpoint,
  type CertEndpointDetail,
  type CertEndpointKind,
  type CertGrade,
  type CertScanResult,
  type CertScanRun,
  type CertSettings,
  type CertSource,
  type CertStatus,
  type CertSummary,
  type CertificateInfo,
  type CtEntry,
  type CtFlag,
  type CtState,
  domainStatusOf,
} from '../../shared/certs';
import { endpointStatus, topIssues, trustFailure } from './grade';

export type EndpointRow = typeof certEndpoints.$inferSelect;
/** An endpoint row without the (large) last scan result. */
export type EndpointCore = Omit<EndpointRow, 'lastResult'>;
export type DomainRow = typeof certDomains.$inferSelect;
export type ChangeRow = typeof certChanges.$inferSelect;
export type CtRow = typeof certCtEntries.$inferSelect;

const ms = (d: Date | null | undefined): number | null => (d ? d.getTime() : null);
const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export const issuerName = (c: Pick<CertificateInfo, 'issuerOrganization' | 'issuerCommonName' | 'issuer'>): string => c.issuerOrganization ?? c.issuerCommonName ?? c.issuer;
export const subjectName = (c: Pick<CertificateInfo, 'commonName' | 'sans' | 'subject'>): string => c.commonName ?? c.sans[0] ?? c.subject;
export const keyLabel = (c: Pick<CertificateInfo, 'keyType' | 'keyBits' | 'keyCurve'>): string =>
  c.keyType === 'EC' ? `EC ${c.keyCurve ?? `${c.keyBits ?? '?'}-bit`}` : c.keyBits ? `${c.keyType} ${c.keyBits}` : c.keyType;

/** Display name of an endpoint: host[:port], plus the SNI name when it differs. */
export function endpointName(e: { host: string; port: number; servername?: string | null }): string {
  const base = formatHostPort(e.host, e.port);
  return e.servername && e.servername !== e.host ? `${base} (SNI ${e.servername})` : base;
}

/** Dedup key prefix for alerts about an endpoint. */
export function endpointAlertKey(e: { host: string; port: number; servername: string }, what: 'expiry' | 'policy'): string {
  return `certs:${e.host}:${e.port}${e.servername && e.servername !== e.host ? `/${e.servername}` : ''}:${what}`;
}

export function domainAlertKey(domain: string, what: 'expiry' | 'status'): string {
  return `certs:domain:${domain}:${what}`;
}

// ---------------------------------------------------------------------------------------------
// DTO mappers

const STATUS_RANK: Record<CertStatus, number> = { pending: 0, ok: 1, warning: 2, critical: 3, error: 4 };

/** The stored status (from the last scan) made worse by time: certificates get closer to expiry between scans. */
export function liveStatus(stored: CertStatus, notAfter: Date | null, now = Date.now()): CertStatus {
  if (stored === 'error' || stored === 'pending' || !notAfter) return stored;
  const left = (notAfter.getTime() - now) / DAY_MS;
  const byExpiry: CertStatus = left <= 7 ? 'critical' : left <= 30 ? 'warning' : 'ok';
  return STATUS_RANK[byExpiry] > STATUS_RANK[stored] ? byExpiry : stored;
}

export function toEndpoint(r: EndpointCore, { serviceName, scannedFrom }: { serviceName: string | null; scannedFrom: string | null }, thresholds: number[], now = Date.now()): CertEndpoint {
  return {
    id: r.id,
    host: r.host,
    port: r.port,
    servername: r.servername,
    address: r.address,
    locationId: r.locationId,
    scannedFrom,
    label: r.label,
    kind: (CERT_ENDPOINT_KINDS as readonly string[]).includes(r.kind) ? (r.kind as CertEndpointKind) : 'https',
    source: r.source as CertSource,
    monitorIds: r.monitorIds ?? [],
    tags: r.tags ?? [],
    enabled: r.enabled,
    serviceId: r.serviceId,
    serviceName,
    serviceLocked: r.serviceLocked,
    status: liveStatus((CERT_STATUSES as readonly string[]).includes(r.status) ? (r.status as CertStatus) : 'pending', r.notAfter, now),
    grade: isCertGrade(r.grade) ? r.grade : null,
    score: r.score,
    issues: r.issues ?? [],
    trustProblem: r.trustProblem,
    notBefore: ms(r.notBefore),
    notAfter: ms(r.notAfter),
    fingerprint: r.fingerprint,
    serial: r.serial,
    subject: r.subject,
    issuer: r.issuer,
    protocol: r.protocol,
    lastScanAt: ms(r.lastScanAt),
    nextScanAt: ms(r.nextScanAt),
    lastError: r.lastError,
    consecutiveFailures: r.consecutiveFailures,
    expiryLevel: r.notAfter ? expiryLevel(r.notAfter.getTime(), thresholds, now) : null,
    lastChangeAt: ms(r.lastChangeAt),
    orphaned: r.orphaned,
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
  };
}

export function toChange(r: ChangeRow, ep: { host: string; port: number }): CertChange {
  return {
    id: r.id,
    endpointId: r.endpointId,
    host: ep.host,
    port: ep.port,
    at: r.at.getTime(),
    kind: r.kind as CertChangeKind,
    severity: r.severity as CertChangeSeverity,
    expected: r.expected,
    title: r.title,
    detail: r.detail,
    before: r.before ?? null,
    after: r.after ?? null,
  };
}

function toRun(r: typeof certScans.$inferSelect): CertScanRun {
  return {
    id: r.id,
    at: r.at.getTime(),
    lastAt: r.lastAt.getTime(),
    count: r.count,
    ok: r.ok,
    error: r.error,
    grade: isCertGrade(r.grade) ? r.grade : null,
    score: r.score,
    fingerprint: r.fingerprint,
    serial: r.serial,
    notAfter: ms(r.notAfter),
    issuer: r.issuer,
    protocol: r.protocol,
    durationMs: r.durationMs,
  };
}

export function toDomain(
  r: DomainRow,
  extra: { serviceName: string | null; ctOpen: number; ctTotal: number; endpoints: number; observedIssuers: string[] },
  now = Date.now(),
): CertDomain {
  return {
    id: r.id,
    domain: r.domain,
    source: r.source === 'auto' ? 'auto' : 'manual',
    serviceId: r.serviceId,
    serviceName: extra.serviceName,
    status: domainStatusOf({ lastCheckedAt: ms(r.lastCheckedAt), expiresAt: ms(r.expiresAt), statuses: r.statuses ?? [], lastError: r.lastError }, now),
    registrar: r.registrar,
    registeredAt: ms(r.registeredAt),
    expiresAt: ms(r.expiresAt),
    lastChangedAt: ms(r.lastChangedAt),
    statuses: r.statuses ?? [],
    nameservers: r.nameservers ?? [],
    dnssec: r.dnssec,
    rdapUrl: r.rdapUrl,
    caa: r.caa ?? null,
    lastCheckedAt: ms(r.lastCheckedAt),
    nextCheckAt: ms(r.nextCheckAt),
    lastError: r.lastError,
    expiryLevel: r.expiryLevel,
    watchCt: r.watchCt,
    allowedIssuers: r.allowedIssuers ?? [],
    observedIssuers: extra.observedIssuers,
    ctLastPolledAt: ms(r.ctLastPolledAt),
    ctLastError: r.ctLastError,
    ctOpen: extra.ctOpen,
    ctTotal: extra.ctTotal,
    endpoints: extra.endpoints,
    createdAt: r.createdAt.getTime(),
  };
}

export function toCtEntry(r: CtRow, domain: string, seenHost: string | null): CtEntry {
  return {
    id: r.id,
    domainId: r.domainId,
    domain,
    logId: r.logId,
    serial: r.serial,
    issuer: r.issuer,
    commonName: r.commonName,
    names: r.names ?? [],
    notBefore: ms(r.notBefore),
    notAfter: ms(r.notAfter),
    loggedAt: ms(r.loggedAt),
    seenEndpointId: r.seenEndpointId,
    seenHost,
    flags: (r.flags ?? []) as CtFlag[],
    state: r.state as CtState,
    baseline: r.baseline,
    firstSeenAt: r.firstSeenAt.getTime(),
    acknowledgedBy: r.acknowledgedBy,
    acknowledgedAt: ms(r.acknowledgedAt),
  };
}

// ---------------------------------------------------------------------------------------------
// Queries

async function serviceNames(ctx: Ctx): Promise<Map<string, string>> {
  const list = await ctx.db.select({ id: services.id, name: services.name }).from(services);
  return new Map(list.map((s) => [s.id, s.name]));
}

// Every column but the (large) last scan result.
const { lastResult: _lastResult, ...LIST_COLUMNS } = getTableColumns(certEndpoints);

/** Hides tombstones: discovered endpoints deleted by hand, kept so discovery does not re-add them. */
export const visibleEndpoint = ne(certEndpoints.source, 'ignored');

/** Endpoint rows (without their last scan result), optionally filtered. */
export async function endpointRows(ctx: Ctx, where?: SQL): Promise<EndpointCore[]> {
  return ctx.db
    .select({ ...LIST_COLUMNS })
    .from(certEndpoints)
    .where(where ? and(visibleEndpoint, where) : visibleEndpoint)
    .orderBy(certEndpoints.host, certEndpoints.port, certEndpoints.servername);
}

/**
 * Where each endpoint is scanned from: the location chosen for it, otherwise Opsvorn (null), or a
 * private location when its monitors run nowhere else.
 */
export async function scanLocations(ctx: Ctx, list: Pick<EndpointRow, 'id' | 'locationId' | 'monitorIds'>[]): Promise<Map<string, string | null>> {
  const own = ctx.config.locationId;
  const linked = [...new Set(list.flatMap((e) => (e.locationId ? [] : e.monitorIds)))];
  const remote = linked.length ? await ctx.db.select({ id: locations.id, seen: locations.lastSeenAt }).from(locations).where(ne(locations.id, own)) : [];
  const runs = remote.length
    ? await ctx.db
        .select({ id: monitors.id, type: monitors.type, locations: monitors.locations })
        .from(monitors)
        .where(linked.length > 500 ? undefined : inArray(monitors.id, linked))
    : [];
  const online = new Map(remote.map((l) => [l.id, Boolean(l.seen && Date.now() - l.seen.getTime() < ONLINE_MS)]));
  const runsAt = new Map(runs.map((m) => [m.id, monitorLocations(m, own)]));
  return new Map(
    list.map((e) => {
      if (e.locationId) return [e.id, e.locationId];
      const at = e.monitorIds.flatMap((id) => runsAt.get(id) ?? []);
      return [e.id, at.length && at.every((id) => online.has(id)) ? (at.find((id) => online.get(id)) ?? at[0]!) : null];
    }),
  );
}

export async function listEndpoints(ctx: Ctx, settings: CertSettings, now = Date.now()): Promise<CertEndpoint[]> {
  const [list, names] = await Promise.all([endpointRows(ctx), serviceNames(ctx)]);
  const from = await scanLocations(ctx, list);
  return list.map((r) => toEndpoint(r, { serviceName: r.serviceId ? (names.get(r.serviceId) ?? null) : null, scannedFrom: from.get(r.id) ?? null }, settings.thresholds, now));
}

export async function listDomains(ctx: Ctx, endpoints?: Array<{ host: string; issuer: string | null }>): Promise<CertDomain[]> {
  const [list, names, ct, eps] = await Promise.all([
    ctx.db.select().from(certDomains).where(ne(certDomains.source, 'ignored')).orderBy(certDomains.domain),
    serviceNames(ctx),
    ctx.db
      .select({
        domainId: certCtEntries.domainId,
        total: sql<number>`count(*)::int`,
        open: sql<number>`(count(*) filter (where ${certCtEntries.state} = 'open'))::int`,
      })
      .from(certCtEntries)
      .groupBy(certCtEntries.domainId),
    endpoints ? Promise.resolve(endpoints) : ctx.db.select({ host: certEndpoints.host, issuer: certEndpoints.issuer }).from(certEndpoints).where(visibleEndpoint),
  ]);
  const ctBy = new Map(ct.map((c) => [c.domainId, c]));
  const tracked = new Set(list.map((d) => d.domain));
  const perDomain = new Map<string, { endpoints: number; issuers: Set<string> }>();
  for (const e of eps) {
    // Count the host under every tracked domain it belongs to (itself or any parent).
    const labels = e.host.split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const d = labels.slice(i).join('.');
      if (!tracked.has(d)) continue;
      const agg = perDomain.get(d) ?? { endpoints: 0, issuers: new Set<string>() };
      agg.endpoints += 1;
      if (e.issuer?.trim()) agg.issuers.add(e.issuer.trim());
      perDomain.set(d, agg);
    }
  }
  return list.map((d) =>
    toDomain(d, {
      serviceName: d.serviceId ? (names.get(d.serviceId) ?? null) : null,
      ctOpen: Number(ctBy.get(d.id)?.open ?? 0),
      ctTotal: Number(ctBy.get(d.id)?.total ?? 0),
      endpoints: perDomain.get(d.domain)?.endpoints ?? 0,
      observedIssuers: [...(perDomain.get(d.domain)?.issuers ?? [])].sort(),
    }),
  );
}

/** One domain with its CT counts and endpoint count. */
export async function domainDto(ctx: Ctx, d: DomainRow): Promise<CertDomain> {
  const [[ct], dsvc, eps] = await Promise.all([
    ctx.db
      .select({ total: sql<number>`count(*)::int`, open: sql<number>`(count(*) filter (where ${certCtEntries.state} = 'open'))::int` })
      .from(certCtEntries)
      .where(eq(certCtEntries.domainId, d.id)),
    d.serviceId ? ctx.db.select({ name: services.name }).from(services).where(eq(services.id, d.serviceId)) : Promise.resolve([]),
    ctx.db
      .select({ issuer: certEndpoints.issuer })
      .from(certEndpoints)
      .where(and(visibleEndpoint, sql`(${certEndpoints.host} = ${d.domain} or ${certEndpoints.host} like ${`%.${d.domain}`})`)),
  ]);
  const observedIssuers = [...new Set(eps.map((e) => e.issuer?.trim() ?? '').filter(Boolean))].sort();
  return toDomain(d, { serviceName: dsvc[0]?.name ?? null, ctOpen: Number(ct?.open ?? 0), ctTotal: Number(ct?.total ?? 0), endpoints: eps.length, observedIssuers });
}

export async function summarize(ctx: Ctx, endpoints: CertEndpoint[], domains: CertDomain[], now = Date.now()): Promise<CertSummary> {
  const byStatus = Object.fromEntries(CERT_STATUSES.map((s) => [s, 0])) as Record<CertStatus, number>;
  const byGrade = Object.fromEntries(CERT_GRADES.map((g) => [g, 0])) as Record<CertGrade, number>;
  const issuers = new Map<string, number>();
  let expired = 0;
  let expiring7 = 0;
  let expiring30 = 0;
  let untrusted = 0;
  let nextExpiry: CertSummary['nextExpiry'] = null;
  for (const e of endpoints) {
    byStatus[e.status] += 1;
    if (!e.enabled) continue;
    if (e.grade) byGrade[e.grade] += 1;
    if (e.issuer) issuers.set(e.issuer, (issuers.get(e.issuer) ?? 0) + 1);
    if (e.trustProblem) untrusted += 1;
    if (e.notAfter === null) continue;
    const left = (e.notAfter - now) / DAY_MS;
    if (left <= 0) expired += 1;
    else {
      if (left <= 7) expiring7 += 1;
      if (left <= 30) expiring30 += 1;
      if (!nextExpiry || e.notAfter < nextExpiry.notAfter) nextExpiry = { id: e.id, host: e.host, port: e.port, notAfter: e.notAfter };
    }
  }
  const [[ctOpen], [changes]] = await Promise.all([
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(certCtEntries)
      .innerJoin(certDomains, eq(certDomains.id, certCtEntries.domainId))
      .where(and(eq(certCtEntries.state, 'open'), ne(certDomains.source, 'ignored'))),
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(certChanges)
      .innerJoin(certEndpoints, eq(certEndpoints.id, certChanges.endpointId))
      .where(and(gte(certChanges.at, new Date(now - 7 * DAY_MS)), eq(certChanges.expected, false), visibleEndpoint)),
  ]);
  return {
    total: endpoints.length,
    enabled: endpoints.filter((e) => e.enabled).length,
    byStatus,
    byGrade,
    expired,
    expiring7,
    expiring30,
    untrusted,
    nextExpiry,
    issuers: [...issuers.entries()].map(([issuer, count]) => ({ issuer, count })).sort((a, b) => b.count - a.count || a.issuer.localeCompare(b.issuer)),
    domains: {
      total: domains.length,
      expiring30: domains.filter((d) => d.expiresAt !== null && d.expiresAt > now && d.expiresAt - now <= 30 * DAY_MS).length,
      expired: domains.filter((d) => d.expiresAt !== null && d.expiresAt <= now).length,
      errors: domains.filter((d) => d.status === 'error').length,
    },
    ctOpen: Number(ctOpen?.n ?? 0),
    changes7d: Number(changes?.n ?? 0),
  };
}

export async function endpointDetail(ctx: Ctx, id: string, settings: CertSettings): Promise<CertEndpointDetail | null> {
  const [row] = await ctx.db.select().from(certEndpoints).where(and(eq(certEndpoints.id, id), visibleEndpoint));
  if (!row) return null;
  // The most specific tracked domain the host belongs to (itself or any parent), as listDomains counts it.
  const labels = row.host.toLowerCase().replace(/\.$/, '').split('.');
  const parents = labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
  const [from, svc, changes, history, mons, domainRows, open] = await Promise.all([
    scanLocations(ctx, [row]),
    row.serviceId ? ctx.db.select({ name: services.name }).from(services).where(eq(services.id, row.serviceId)) : Promise.resolve([]),
    ctx.db.select().from(certChanges).where(eq(certChanges.endpointId, id)).orderBy(desc(certChanges.at)).limit(100),
    ctx.db.select().from(certScans).where(eq(certScans.endpointId, id)).orderBy(desc(certScans.at)).limit(100),
    row.monitorIds.length ? ctx.db.select({ id: monitors.id, name: monitors.name, type: monitors.type }).from(monitors).where(inArray(monitors.id, row.monitorIds)) : Promise.resolve([]),
    parents.length ? ctx.db.select().from(certDomains).where(and(inArray(certDomains.domain, parents), ne(certDomains.source, 'ignored'))) : Promise.resolve([]),
    ctx.db
      .select({ id: alerts.id, summary: alerts.summary, severity: alerts.severity, status: alerts.status, createdAt: alerts.createdAt })
      .from(alerts)
      .where(and(inArray(alerts.dedupKey, [endpointAlertKey(row, 'expiry'), endpointAlertKey(row, 'policy')]), ne(alerts.status, 'resolved')))
      .orderBy(desc(alerts.createdAt)),
  ]);
  const best = domainRows.sort((a, b) => b.domain.length - a.domain.length)[0];
  const domain = best ? await domainDto(ctx, best) : null;
  return {
    endpoint: toEndpoint(row, { serviceName: svc[0]?.name ?? null, scannedFrom: from.get(row.id) ?? null }, settings.thresholds),
    result: (row.lastResult as unknown as CertScanResult | null) ?? null,
    changes: changes.map((c) => toChange(c, row)),
    history: history.map(toRun),
    monitors: mons,
    domain,
    alerts: open.map((a) => ({ ...a, createdAt: a.createdAt.getTime() })),
  };
}

export async function listChanges(ctx: Ctx, opts: { since?: number; limit?: number; unexpectedOnly?: boolean; endpointId?: string } = {}): Promise<CertChange[]> {
  const where = [
    visibleEndpoint,
    opts.since ? gte(certChanges.at, new Date(opts.since)) : undefined,
    opts.unexpectedOnly ? eq(certChanges.expected, false) : undefined,
    opts.endpointId ? eq(certChanges.endpointId, opts.endpointId) : undefined,
  ].filter((w) => w !== undefined);
  const list = await ctx.db
    .select({ change: certChanges, host: certEndpoints.host, port: certEndpoints.port })
    .from(certChanges)
    .innerJoin(certEndpoints, eq(certEndpoints.id, certChanges.endpointId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(certChanges.at))
    .limit(Math.min(Math.max(opts.limit ?? 200, 1), 1000));
  return list.map((r) => toChange(r.change, r));
}

// ---------------------------------------------------------------------------------------------
// Change detection

export interface PrevState {
  fingerprint: string | null;
  serial: string | null;
  notAfter: number | null;
  issuer: string | null;
  grade: CertGrade | null;
  consecutiveFailures: number;
  /** Last successful scan. */
  result: CertScanResult | null;
}

export interface ChangeDraft {
  kind: CertChangeKind;
  severity: CertChangeSeverity;
  expected: boolean;
  title: string;
  detail: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export function prevStateOf(row: EndpointRow): PrevState {
  const result = (row.lastResult as unknown as CertScanResult | null) ?? null;
  return {
    fingerprint: row.fingerprint,
    serial: row.serial,
    notAfter: ms(row.notAfter),
    issuer: row.issuer,
    grade: isCertGrade(row.grade) ? row.grade : null,
    consecutiveFailures: row.consecutiveFailures,
    result: result && result.ok ? result : null,
  };
}

function snapshot(c: CertificateInfo | null, grade: CertGrade | null, fallback?: PrevState): Record<string, unknown> {
  if (!c && fallback) return { serial: fallback.serial, fingerprint: fallback.fingerprint, notAfter: fallback.notAfter, issuer: fallback.issuer, grade: fallback.grade };
  if (!c) return {};
  return { subject: subjectName(c), serial: c.serial, fingerprint: c.fingerprint256, notBefore: c.notBefore, notAfter: c.notAfter, issuer: issuerName(c), key: keyLabel(c), grade };
}

// Items whose state follows from the passage of time or describes, rather than judges, the endpoint.
const NEUTRAL_ITEMS = new Set(['expiry', 'negotiated', 'lifetime']);

function problemItems(r: CertScanResult | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const i of r?.gradeItems ?? []) if ((i.status === 'fail' || i.status === 'warn') && !NEUTRAL_ITEMS.has(i.id)) out.set(i.id, i.issue ?? i.label);
  return out;
}

/** Compares a scan with the previous state; returns the changes worth recording. */
export function detectChanges(prev: PrevState, next: CertScanResult, opts: { renewalWindowDays: number; unreachableAfter: number }, now = next.at): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const add = (d: ChangeDraft) => out.push(d);
  if (!next.ok || !next.chain[0]) {
    const failures = prev.consecutiveFailures + 1;
    if (failures === opts.unreachableAfter && prev.fingerprint) {
      add({
        kind: 'unreachable',
        severity: 'warning',
        expected: false,
        title: `Unreachable for ${plural(failures, 'scan')}`,
        detail: `${next.error ?? 'The TLS handshake failed'}. The last certificate seen (serial ${prev.serial ?? '?'}) is still tracked for expiry.`,
        before: snapshot(null, prev.grade, prev),
        after: { error: next.error },
      });
    }
    return out;
  }

  const leaf = next.chain[0];
  const after = snapshot(leaf, next.grade);
  if (prev.consecutiveFailures >= opts.unreachableAfter && prev.fingerprint) {
    add({ kind: 'recovered', severity: 'info', expected: true, title: 'Reachable again', detail: `The endpoint answered again after ${plural(prev.consecutiveFailures, 'failed scan')}.`, before: null, after: null });
  }
  if (!prev.fingerprint) {
    add({
      kind: 'first_seen',
      severity: 'info',
      expected: true,
      title: `First seen: ${subjectName(leaf)} from ${issuerName(leaf)}`,
      detail: `Valid ${day(leaf.notBefore)} to ${day(leaf.notAfter)}, ${keyLabel(leaf)}, serial ${leaf.serial}.`,
      before: null,
      after,
    });
    return out;
  }

  const prevLeaf = prev.result?.chain[0] ?? null;
  const before = snapshot(prevLeaf, prev.grade, prev);
  if (prev.fingerprint !== leaf.fingerprint256) {
    const oldNotAfter = prev.notAfter ?? prevLeaf?.notAfter ?? null;
    const daysLeft = oldNotAfter === null ? null : Math.floor((oldNotAfter - now) / DAY_MS);
    const renewal = daysLeft !== null && daysLeft <= opts.renewalWindowDays && leaf.notAfter > (oldNotAfter ?? 0);
    if (renewal) {
      add({
        kind: 'renewed',
        severity: 'info',
        expected: true,
        title: `Renewed, now valid until ${day(leaf.notAfter)}`,
        detail: `The previous certificate (serial ${prev.serial ?? '?'}) ${daysLeft! < 0 ? `had expired ${plural(-daysLeft!, 'day')} earlier` : `had ${plural(daysLeft!, 'day')} left`}. New serial ${leaf.serial} from ${issuerName(leaf)}.`,
        before,
        after,
      });
    } else {
      add({
        kind: 'replaced',
        severity: 'warning',
        expected: false,
        title: daysLeft === null ? 'Certificate replaced' : `Replaced ${plural(daysLeft, 'day')} before expiry`,
        detail: `A different certificate is being served (serial ${leaf.serial} from ${issuerName(leaf)}, valid until ${day(leaf.notAfter)}) although the previous one${oldNotAfter ? ` (valid until ${day(oldNotAfter)})` : ''} was not yet inside the ${opts.renewalWindowDays}-day renewal window. Confirm the change was planned: an unexpected certificate can mean a misrouted load balancer or an interception proxy.`,
        before,
        after,
      });
    }
    const newIssuer = issuerName(leaf);
    if (prev.issuer && prev.issuer !== newIssuer) {
      add({
        kind: 'issuer_changed',
        severity: 'warning',
        expected: false,
        title: `Issuer changed from ${prev.issuer} to ${newIssuer}`,
        detail: 'The certificate now comes from a different certificate authority. Check that the switch was intended and that CAA records allow it.',
        before,
        after,
      });
    }
    if (prevLeaf && (prevLeaf.keyType !== leaf.keyType || prevLeaf.keyBits !== leaf.keyBits || prevLeaf.keyCurve !== leaf.keyCurve)) {
      add({ kind: 'key_changed', severity: 'info', expected: true, title: `Key changed from ${keyLabel(prevLeaf)} to ${keyLabel(leaf)}`, detail: 'The new certificate uses a different key type or size.', before, after });
    }
  }

  const wasBroken = prev.result ? trustFailure(prev.result, now) : null;
  const isBroken = trustFailure(next, now);
  if (isBroken && isBroken !== wasBroken) {
    add({
      kind: 'chain_broken',
      severity: 'critical',
      expected: false,
      title: `Stopped validating: ${isBroken}`,
      detail: wasBroken ? `Previously: ${wasBroken}.` : 'Clients that verify certificates now reject this endpoint.',
      before,
      after: { ...after, problem: isBroken },
    });
  } else if (wasBroken && !isBroken) {
    add({ kind: 'chain_fixed', severity: 'info', expected: true, title: 'Validates again', detail: `Resolved: ${wasBroken}.`, before: { ...before, problem: wasBroken }, after });
  }

  if (prev.grade && next.grade && prev.grade !== next.grade) {
    const was = problemItems(prev.result);
    const now_ = problemItems(next);
    if (GRADE_RANK[next.grade] < GRADE_RANK[prev.grade]) {
      const added = [...now_.entries()].filter(([id]) => !was.has(id)).map(([, issue]) => issue);
      if (added.length || !prev.result) {
        add({
          kind: 'grade_dropped',
          severity: next.grade === 'F' ? 'critical' : 'warning',
          expected: false,
          title: `Grade dropped from ${prev.grade} to ${next.grade}`,
          detail: added.length ? `New findings: ${added.join(', ')}.` : 'The TLS configuration got weaker.',
          before,
          after,
        });
      }
    } else {
      const fixed = [...was.entries()].filter(([id]) => !now_.has(id)).map(([, issue]) => issue);
      if (fixed.length || !prev.result) {
        add({
          kind: 'grade_improved',
          severity: 'info',
          expected: true,
          title: `Grade improved from ${prev.grade} to ${next.grade}`,
          detail: fixed.length ? `Fixed: ${fixed.join(', ')}.` : 'The TLS configuration got stronger.',
          before,
          after,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Persisting a scan

export function scanSignature(r: CertScanResult): string {
  const leaf = r.chain[0];
  return sha256(`${r.ok}|${r.ok ? '' : (r.error ?? '')}|${leaf?.fingerprint256 ?? ''}|${r.grade ?? ''}|${r.score ?? ''}|${r.protocol ?? ''}`).slice(0, 32);
}

/** Stores a scan: updates the endpoint, extends or starts a history run, and records changes. */
export async function applyScan(ctx: Ctx, row: EndpointRow, result: CertScanResult, settings: CertSettings): Promise<{ row: EndpointRow; changes: ChangeRow[] } | null> {
  const now = result.at;
  const drafts = detectChanges(prevStateOf(row), result, settings, now);
  const leaf = result.ok ? (result.chain[0] ?? null) : null;
  const interval = settings.scanIntervalMinutes * 60_000;
  // ±10% jitter spreads endpoints added together across the interval.
  const nextScanAt = new Date(Date.now() + Math.round(interval * (0.9 + Math.random() * 0.2)));
  const set: Partial<typeof certEndpoints.$inferInsert> = {
    lastScanAt: new Date(now),
    nextScanAt,
    consecutiveFailures: leaf ? 0 : row.consecutiveFailures + 1,
    lastError: leaf ? null : (result.error ?? 'Scan failed'),
    updatedAt: new Date(),
  };
  if (leaf) {
    Object.assign(set, {
      status: endpointStatus(result, now),
      grade: result.grade,
      score: result.score,
      issues: topIssues(result.gradeItems),
      trustProblem: trustFailure(result, now),
      notBefore: new Date(leaf.notBefore),
      notAfter: new Date(leaf.notAfter),
      fingerprint: leaf.fingerprint256,
      serial: leaf.serial,
      subject: subjectName(leaf),
      issuer: issuerName(leaf),
      protocol: result.protocol,
      lastResult: result as unknown as Record<string, unknown>,
    } satisfies Partial<typeof certEndpoints.$inferInsert>);
  } else {
    set.status = 'error';
  }
  if (drafts.length) set.lastChangeAt = new Date(now);
  const [updated] = await ctx.db.update(certEndpoints).set(set).where(and(eq(certEndpoints.id, row.id), visibleEndpoint)).returning();
  // Deleted while the scan ran.
  if (!updated) return null;

  const signature = scanSignature(result);
  const [last] = await ctx.db.select({ id: certScans.id, signature: certScans.signature }).from(certScans).where(eq(certScans.endpointId, row.id)).orderBy(desc(certScans.at)).limit(1);
  if (last && last.signature === signature) {
    await ctx.db
      .update(certScans)
      .set({ lastAt: new Date(now), count: sql`${certScans.count} + 1`, durationMs: result.durationMs })
      .where(eq(certScans.id, last.id));
  } else {
    await ctx.db.insert(certScans).values({
      endpointId: row.id,
      at: new Date(now),
      lastAt: new Date(now),
      signature,
      ok: result.ok,
      error: result.ok ? null : result.error,
      grade: result.grade,
      score: result.score,
      fingerprint: leaf?.fingerprint256 ?? null,
      serial: leaf?.serial ?? null,
      notAfter: leaf ? new Date(leaf.notAfter) : null,
      issuer: leaf ? issuerName(leaf) : null,
      protocol: result.protocol,
      durationMs: result.durationMs,
    });
  }

  const changes = drafts.length ? await ctx.db.insert(certChanges).values(drafts.map((d) => ({ ...d, endpointId: row.id, at: new Date(now) }))).returning() : [];
  return { row: updated, changes };
}

/** Drops scan history and old changes past retention. */
export async function pruneHistory(ctx: Ctx, settings: CertSettings, now = Date.now()): Promise<void> {
  await ctx.db.delete(certScans).where(lt(certScans.lastAt, new Date(now - settings.historyDays * DAY_MS)));
  await ctx.db.delete(certChanges).where(lt(certChanges.at, new Date(now - Math.max(settings.historyDays, 365) * DAY_MS)));
  // CT entries for certificates long expired are no longer interesting unless someone still has to look at them.
  await ctx.db.delete(certCtEntries).where(and(lt(certCtEntries.notAfter, new Date(now - 30 * DAY_MS)), ne(certCtEntries.state, 'open')));
}
