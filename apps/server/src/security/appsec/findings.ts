import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { appsecFindings, appsecPackages, appsecRuntimePackages, appsecVulns, serviceDefinitions, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { evaluateLicense, licenseCategory } from './licenses';
import type { VulnMatch } from './osv';
import { pkgKey } from './osv';
import { ruleName } from './rules';
import type { AppsecFinding, AppsecSeverity, FindingDetail, FindingKind, FindingList, FindingStatus, FindingUpdate, VulnRecord } from './types';
import { FINDING_KINDS, FINDING_STATUSES } from './types';
import { comparatorFor, describeRanges, type OsvAffected } from './versions';

export type FindingRow = typeof appsecFindings.$inferSelect;

const BATCH = 500;
const SEV_ORDER: AppsecSeverity[] = ['critical', 'high', 'medium', 'low'];

export function lowerSeverity(s: AppsecSeverity): AppsecSeverity {
  const i = SEV_ORDER.indexOf(s);
  return SEV_ORDER[Math.min(SEV_ORDER.length - 1, i + 1)]!;
}

export const vulnSeverity = (s: string): AppsecSeverity => (SEV_ORDER.includes(s as AppsecSeverity) ? (s as AppsecSeverity) : 'medium');

export interface DesiredFinding {
  kind: FindingKind;
  key: string;
  service: string | null;
  title: string;
  severity: AppsecSeverity;
  score: number | null;
  ruleId: string;
  ecosystem?: string | null;
  packageName?: string | null;
  packageVersion?: string | null;
  fixedVersion?: string | null;
  reachable?: boolean;
  reachableEvidence?: string | null;
  details: Record<string, unknown>;
}

export interface ReconcileResult {
  opened: number;
  reopened: number;
  fixed: number;
  open: number;
}

/**
 * Makes the stored findings of one scope match what was just detected: new findings open, known ones are
 * refreshed (fixed ones reopen), and open ones no longer detected are marked fixed. False positives stay.
 */
export async function reconcileFindings(ctx: Ctx, scope: SQL, desired: DesiredFinding[], now = new Date()): Promise<ReconcileResult> {
  const existing = await ctx.db.select({ id: appsecFindings.id, key: appsecFindings.key, status: appsecFindings.status }).from(appsecFindings).where(scope);
  const byKey = new Map(existing.map((e) => [e.key, e]));
  const want = new Map(desired.map((d) => [d.key, d]));
  const result: ReconcileResult = { opened: 0, reopened: 0, fixed: 0, open: 0 };
  for (const d of want.values()) {
    const e = byKey.get(d.key);
    if (!e) result.opened++;
    else if (e.status === 'fixed') result.reopened++;
    if (!e || e.status === 'fixed' || e.status === 'open' || e.status === 'in_progress') result.open++;
  }
  const list = [...want.values()];
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    await ctx.db
      .insert(appsecFindings)
      .values(
        chunk.map((d) => ({
          kind: d.kind,
          key: d.key,
          service: d.service,
          title: d.title.slice(0, 500),
          severity: d.severity,
          score: d.score,
          status: 'open',
          ruleId: d.ruleId,
          ecosystem: d.ecosystem ?? null,
          packageName: d.packageName ?? null,
          packageVersion: d.packageVersion ?? null,
          fixedVersion: d.fixedVersion ?? null,
          reachable: d.reachable ?? false,
          reachableEvidence: d.reachableEvidence ?? null,
          details: d.details,
          firstSeen: now,
          lastSeen: now,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: appsecFindings.key,
        set: {
          title: sql`excluded.title`,
          severity: sql`excluded.severity`,
          score: sql`excluded.score`,
          packageVersion: sql`excluded.package_version`,
          fixedVersion: sql`excluded.fixed_version`,
          reachable: sql`excluded.reachable`,
          reachableEvidence: sql`excluded.reachable_evidence`,
          details: sql`excluded.details`,
          lastSeen: sql`excluded.last_seen`,
          updatedAt: sql`case when ${appsecFindings.status} = 'fixed' then excluded.updated_at else ${appsecFindings.updatedAt} end`,
          statusReason: sql`case when ${appsecFindings.status} = 'fixed' then (case when ${appsecFindings.fixedAt} is null then 'Still detected after being marked fixed' else 'Reintroduced' end) else ${appsecFindings.statusReason} end`,
          statusAt: sql`case when ${appsecFindings.status} = 'fixed' then excluded.updated_at else ${appsecFindings.statusAt} end`,
          statusBy: sql`case when ${appsecFindings.status} = 'fixed' then null else ${appsecFindings.statusBy} end`,
          fixedAt: sql`case when ${appsecFindings.status} = 'fixed' then null else ${appsecFindings.fixedAt} end`,
          status: sql`case when ${appsecFindings.status} = 'fixed' then 'open' else ${appsecFindings.status} end`,
        },
      });
  }
  const gone = existing.filter((e) => !want.has(e.key) && e.status !== 'fixed' && e.status !== 'false_positive').map((e) => e.id);
  for (let i = 0; i < gone.length; i += BATCH) {
    await ctx.db
      .update(appsecFindings)
      .set({ status: 'fixed', fixedAt: now, statusAt: now, statusBy: null, statusReason: 'No longer detected', updatedAt: now })
      .where(inArray(appsecFindings.id, gone.slice(i, i + BATCH)));
  }
  result.fixed = gone.length;
  return result;
}

// -------------------------------------------------------------------------- dependency findings

export interface ServicePackage {
  ecosystem: string;
  name: string;
  version: string;
  license: string;
  direct: boolean;
  dev: boolean;
  manifest: string;
}

const RUNTIME_LABEL: Record<string, string> = { runtime: 'loaded by the running service', stack: 'seen in a production stack trace', scope: 'instrumented at runtime' };

/** Vulnerability and license findings for one service, from its packages and their OSV matches. */
export async function dependencyFindings(ctx: Ctx, service: string, pkgs: ServicePackage[], matches: Map<string, VulnMatch[]>, licenseDeny: string[]): Promise<DesiredFinding[]> {
  const runtime = await ctx.db.select().from(appsecRuntimePackages).where(eq(appsecRuntimePackages.service, service));
  const loaded = new Map(runtime.map((r) => [`${r.ecosystem}|${r.name}`, r]));
  type Group = { pkgs: ServicePackage[]; match: VulnMatch[] };
  const vulnGroups = new Map<string, Group>();
  const licenseGroups = new Map<string, ServicePackage[]>();
  for (const p of pkgs) {
    for (const m of matches.get(pkgKey(p)) ?? []) {
      const key = `vuln|${service}|${p.ecosystem}|${p.name}|${m.vuln.id}`;
      const g = vulnGroups.get(key) ?? { pkgs: [], match: [] };
      g.pkgs.push(p);
      g.match.push(m);
      vulnGroups.set(key, g);
    }
    if (p.license && licenseDeny.length && evaluateLicense(p.license, licenseDeny).violation) {
      const key = `license|${service}|${p.ecosystem}|${p.name}`;
      licenseGroups.set(key, [...(licenseGroups.get(key) ?? []), p]);
    }
  }
  const out: DesiredFinding[] = [];
  for (const [key, g] of vulnGroups) {
    const p0 = g.pkgs[0]!;
    const v = g.match[0]!.vuln;
    const cmp = comparatorFor(p0.ecosystem);
    const versions = [...new Set(g.pkgs.map((p) => p.version))].sort(cmp);
    const fixes = g.match.map((m) => m.fixed).filter((f): f is string => !!f).sort(cmp);
    const devOnly = g.pkgs.every((p) => p.dev);
    const direct = g.pkgs.some((p) => p.direct);
    const rt = loaded.get(`${p0.ecosystem}|${p0.name}`);
    let severity = vulnSeverity(v.severity);
    if (devOnly) severity = lowerSeverity(severity);
    out.push({
      kind: 'vulnerability',
      key,
      service,
      title: `${p0.name}@${versions[0]}: ${v.summary || v.id}`,
      severity,
      score: v.cvssScore,
      ruleId: v.id,
      ecosystem: p0.ecosystem,
      packageName: p0.name,
      packageVersion: versions.join(', ').slice(0, 200),
      fixedVersion: fixes[fixes.length - 1] ?? null,
      reachable: !!rt && !devOnly,
      reachableEvidence: rt && !devOnly ? `${RUNTIME_LABEL[rt.source] ?? 'seen at runtime'}${rt.version ? ` (version ${rt.version})` : ''}` : null,
      details: {
        summary: v.summary,
        aliases: v.aliases,
        versions,
        manifests: [...new Set(g.pkgs.map((p) => p.manifest))],
        direct,
        dev: devOnly,
        cvssVector: v.cvssVector,
        ranges: g.match[0]!.ranges,
        vulnSeverity: v.severity,
        ...(rt ? { runtime: { source: rt.source, lastSeen: rt.lastSeen.toISOString(), version: rt.version || null } } : {}),
      },
    });
  }
  for (const [key, list] of licenseGroups) {
    const p0 = list[0]!;
    const verdict = evaluateLicense(p0.license, licenseDeny);
    const cat = licenseCategory(p0.license);
    const devOnly = list.every((p) => p.dev);
    let severity: AppsecSeverity = cat === 'network_copyleft' ? 'high' : 'medium';
    if (devOnly) severity = 'low';
    out.push({
      kind: 'license',
      key,
      service,
      title: `${p0.name}: ${p0.license} is not allowed by the license policy`,
      severity,
      score: null,
      ruleId: verdict.denied[0] ?? p0.license,
      ecosystem: p0.ecosystem,
      packageName: p0.name,
      packageVersion: [...new Set(list.map((p) => p.version))].join(', ').slice(0, 200),
      details: { license: p0.license, category: cat, denied: verdict.denied, manifests: [...new Set(list.map((p) => p.manifest))], direct: list.some((p) => p.direct), dev: devOnly },
    });
  }
  return out;
}

/** Scope of the dependency findings of one service. */
export const dependencyScope = (service: string) => and(eq(appsecFindings.service, service), inArray(appsecFindings.kind, ['vulnerability', 'license']))!;

/** Scope of the IaC or secret findings of one artifact. */
export const artifactScope = (kind: 'iac' | 'secret', service: string | null, filename: string) =>
  and(eq(appsecFindings.kind, kind), service ? eq(appsecFindings.service, service) : isNull(appsecFindings.service), sql`${appsecFindings.details}->>'filename' = ${filename}`)!;

// ------------------------------------------------------------------------------------------ queries

const statusUser = alias(users, 'status_user');
const assignee = alias(users, 'assignee');

const findingColumns = {
  f: appsecFindings,
  team: serviceDefinitions.team,
  statusUserName: statusUser.name,
  assigneeName: assignee.name,
  assigneeEmail: assignee.email,
};

type JoinedFinding = { f: FindingRow; team: string | null; statusUserName: string | null; assigneeName: string | null; assigneeEmail: string | null };

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toFinding(r: JoinedFinding): AppsecFinding {
  const f = r.f;
  return {
    id: f.id,
    kind: f.kind as FindingKind,
    key: f.key,
    service: f.service,
    team: r.team,
    title: f.title,
    severity: vulnSeverity(f.severity),
    score: f.score,
    status: f.status as FindingStatus,
    statusReason: f.statusReason,
    statusUntil: iso(f.statusUntil),
    statusBy: f.statusBy ? { id: f.statusBy, name: r.statusUserName ?? '' } : null,
    statusAt: iso(f.statusAt),
    assignee: f.assigneeId ? { id: f.assigneeId, name: r.assigneeName ?? '', email: r.assigneeEmail ?? '' } : null,
    ruleId: f.ruleId,
    ecosystem: f.ecosystem,
    packageName: f.packageName,
    packageVersion: f.packageVersion,
    fixedVersion: f.fixedVersion,
    reachable: f.reachable,
    reachableEvidence: f.reachableEvidence,
    details: f.details,
    caseId: f.caseId,
    caseUrl: f.caseUrl,
    firstSeen: f.firstSeen.toISOString(),
    lastSeen: f.lastSeen.toISOString(),
    fixedAt: iso(f.fixedAt),
    updatedAt: f.updatedAt.toISOString(),
  };
}

function joinedFindings(ctx: Ctx) {
  return ctx.db
    .select(findingColumns)
    .from(appsecFindings)
    .leftJoin(serviceDefinitions, eq(serviceDefinitions.service, appsecFindings.service))
    .leftJoin(statusUser, eq(statusUser.id, appsecFindings.statusBy))
    .leftJoin(assignee, eq(assignee.id, appsecFindings.assigneeId));
}

export interface FindingFilters {
  kind?: FindingKind[];
  status?: FindingStatus[];
  severity?: AppsecSeverity[];
  service?: string[];
  team?: string[];
  ecosystem?: string[];
  reachable?: boolean;
  assigneeId?: string;
  /** Vulnerability id, license, IaC or secret rule. */
  ruleId?: string;
  q?: string;
  sort?: 'severity' | 'score' | 'first_seen' | 'last_seen' | 'service';
  limit: number;
  offset: number;
}

const severityRank = sql`case ${appsecFindings.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 else 0 end`;

function filterConds(f: FindingFilters, skip: 'status' | 'severity' | 'kind' | null): SQL[] {
  const c: SQL[] = [];
  if (f.kind?.length && skip !== 'kind') c.push(inArray(appsecFindings.kind, f.kind));
  if (f.status?.length && skip !== 'status') c.push(inArray(appsecFindings.status, f.status));
  if (f.severity?.length && skip !== 'severity') c.push(inArray(appsecFindings.severity, f.severity));
  if (f.service?.length) c.push(inArray(appsecFindings.service, f.service));
  if (f.team?.length) c.push(sql`${appsecFindings.service} in (select ${serviceDefinitions.service} from ${serviceDefinitions} where ${inArray(serviceDefinitions.team, f.team)})`);
  if (f.ecosystem?.length) c.push(inArray(appsecFindings.ecosystem, f.ecosystem));
  if (f.reachable !== undefined) c.push(eq(appsecFindings.reachable, f.reachable));
  if (f.assigneeId) c.push(eq(appsecFindings.assigneeId, f.assigneeId));
  if (f.ruleId) c.push(eq(appsecFindings.ruleId, f.ruleId));
  if (f.q?.trim()) {
    const like = `%${f.q.trim().toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    c.push(
      or(
        sql`lower(${appsecFindings.title}) like ${like}`,
        sql`lower(${appsecFindings.ruleId}) like ${like}`,
        sql`lower(coalesce(${appsecFindings.packageName}, '')) like ${like}`,
        sql`lower(coalesce(${appsecFindings.service}, '')) like ${like}`,
        sql`lower(${appsecFindings.details}::text) like ${like}`,
      )!,
    );
  }
  return c;
}

export async function listFindings(ctx: Ctx, f: FindingFilters): Promise<FindingList> {
  const where = and(...filterConds(f, null));
  const order =
    f.sort === 'score'
      ? [sql`${appsecFindings.score} desc nulls last`, desc(severityRank)]
      : f.sort === 'first_seen'
        ? [desc(appsecFindings.firstSeen)]
        : f.sort === 'last_seen'
          ? [desc(appsecFindings.lastSeen)]
          : f.sort === 'service'
            ? [asc(appsecFindings.service), desc(severityRank)]
            : [desc(severityRank), desc(appsecFindings.reachable), sql`${appsecFindings.score} desc nulls last`, desc(appsecFindings.lastSeen)];
  const list = await joinedFindings(ctx)
    .where(where)
    .orderBy(...order, asc(appsecFindings.id))
    .limit(f.limit)
    .offset(f.offset);
  const [total] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(appsecFindings).where(where);
  const count = async (col: typeof appsecFindings.severity | typeof appsecFindings.status | typeof appsecFindings.kind, skip: 'status' | 'severity' | 'kind') => {
    const rows = await ctx.db
      .select({ k: col, n: sql<number>`count(*)::int` })
      .from(appsecFindings)
      .where(and(...filterConds(f, skip)))
      .groupBy(col);
    return new Map(rows.map((r) => [r.k, Number(r.n)]));
  };
  const [bySev, byStatus, byKind] = await Promise.all([count(appsecFindings.severity, 'severity'), count(appsecFindings.status, 'status'), count(appsecFindings.kind, 'kind')]);
  return {
    findings: list.map(toFinding),
    total: Number(total?.n ?? 0),
    counts: {
      severity: Object.fromEntries(SEV_ORDER.map((s) => [s, bySev.get(s) ?? 0])) as FindingList['counts']['severity'],
      status: Object.fromEntries(FINDING_STATUSES.map((s) => [s, byStatus.get(s) ?? 0])) as FindingList['counts']['status'],
      kind: Object.fromEntries(FINDING_KINDS.map((s) => [s, byKind.get(s) ?? 0])) as FindingList['counts']['kind'],
    },
  };
}

export async function getFinding(ctx: Ctx, id: string): Promise<AppsecFinding> {
  const [row] = await joinedFindings(ctx).where(eq(appsecFindings.id, id));
  if (!row) throw notFound('finding');
  return toFinding(row);
}

export function vulnRecord(v: typeof appsecVulns.$inferSelect): VulnRecord {
  const pkgs = new Map<string, VulnRecord['packages'][number]>();
  for (const a of v.affected as OsvAffected[]) {
    const eco = (a.package?.ecosystem ?? '').split(':')[0]!;
    const name = a.package?.name ?? '';
    const k = `${eco}|${name}`;
    const entry = pkgs.get(k) ?? { ecosystem: eco, name, ranges: [], fixed: [] };
    entry.ranges.push(...describeRanges(a));
    for (const r of a.ranges ?? []) for (const e of r.events ?? []) if (e.fixed) entry.fixed.push(e.fixed);
    pkgs.set(k, entry);
  }
  return {
    id: v.id,
    aliases: v.aliases,
    summary: v.summary,
    details: v.details,
    severity: (['critical', 'high', 'medium', 'low'].includes(v.severity) ? v.severity : 'unknown') as VulnRecord['severity'],
    cvssScore: v.cvssScore,
    cvssVector: v.cvssVector,
    packages: [...pkgs.values()].map((p) => ({ ...p, ranges: [...new Set(p.ranges)].slice(0, 20), fixed: [...new Set(p.fixed)].slice(0, 20) })),
    references: v.references,
    published: iso(v.published),
    modified: iso(v.modified),
    withdrawn: iso(v.withdrawn),
    source: v.source === 'import' ? 'import' : 'osv',
    fetchedAt: v.fetchedAt.toISOString(),
  };
}

function remediationFor(f: AppsecFinding): string {
  const d = f.details;
  switch (f.kind) {
    case 'vulnerability': {
      const direct = d.direct === true;
      if (!f.fixedVersion) return `No fixed version of ${f.packageName} is published yet. Check the advisory for workarounds, or remove or replace the dependency.`;
      return direct
        ? `Upgrade ${f.packageName} to ${f.fixedVersion} or later in ${(d.manifests as string[] | undefined)?.[0] ?? 'the manifest'}.`
        : `${f.packageName} is a transitive dependency: upgrade the package that pulls it in, or pin ${f.packageName} to ${f.fixedVersion} or later with an override/resolution.`;
    }
    case 'license':
      return `Replace ${f.packageName} with a dependency under an allowed license, get a legal exception (accept the risk with a reason), or adjust the license policy in settings.`;
    default:
      return typeof d.remediation === 'string' ? d.remediation : '';
  }
}

export function findingMarkdown(f: AppsecFinding, baseUrl: string, remediation: string, vuln: VulnRecord | null): string {
  const lines = [
    `## ${f.title}`,
    '',
    `- **Kind:** ${f.kind}`,
    `- **Severity:** ${f.severity}${f.score !== null ? ` (CVSS ${f.score.toFixed(1)})` : ''}`,
    `- **Service:** ${f.service ?? '(none)'}${f.team ? ` (team ${f.team})` : ''}`,
  ];
  if (f.packageName) lines.push(`- **Package:** ${f.ecosystem}/${f.packageName} ${f.packageVersion ?? ''}`.trimEnd());
  if (f.fixedVersion) lines.push(`- **Fixed in:** ${f.fixedVersion}`);
  if (f.reachable) lines.push(`- **Reachable:** yes, ${f.reachableEvidence ?? 'seen at runtime'}`);
  if (f.kind === 'iac' || f.kind === 'secret') lines.push(`- **Location:** ${String(f.details.filename ?? '')} ${String(f.details.location ?? '')}`.trimEnd());
  lines.push(`- **First seen:** ${f.firstSeen}`, '', '### Remediation', '', remediation);
  if (vuln) {
    lines.push('', '### Advisory', '', `${vuln.id}${vuln.aliases.length ? ` (${vuln.aliases.join(', ')})` : ''}`);
    for (const r of vuln.references.slice(0, 5)) lines.push(`- ${r.url}`);
  }
  lines.push('', `[Open in Opsvorn](${baseUrl.replace(/\/$/, '')}/app-security/findings?id=${f.id})`);
  return lines.join('\n');
}

export async function findingDetail(ctx: Ctx, id: string): Promise<FindingDetail> {
  const finding = await getFinding(ctx, id);
  let vuln: VulnRecord | null = null;
  if (finding.kind === 'vulnerability') {
    const [v] = await ctx.db.select().from(appsecVulns).where(eq(appsecVulns.id, finding.ruleId));
    vuln = v ? vulnRecord(v) : null;
  }
  const related = await joinedFindings(ctx)
    .where(and(eq(appsecFindings.ruleId, finding.ruleId), eq(appsecFindings.kind, finding.kind), ne(appsecFindings.id, id), notInArray(appsecFindings.status, ['fixed', 'false_positive'])))
    .orderBy(desc(severityRank), asc(appsecFindings.service))
    .limit(50);
  const manifests =
    finding.packageName && finding.service
      ? await ctx.db
          .select({ manifest: appsecPackages.manifest, direct: appsecPackages.direct, dev: appsecPackages.dev, sbomId: appsecPackages.sbomId })
          .from(appsecPackages)
          .where(and(eq(appsecPackages.service, finding.service), eq(appsecPackages.ecosystem, finding.ecosystem ?? ''), eq(appsecPackages.name, finding.packageName)))
      : [];
  const remediation = remediationFor(finding);
  return {
    finding,
    vuln,
    related: related.map(toFinding),
    manifests: [...new Map(manifests.map((m) => [m.manifest, m])).values()],
    remediation,
    markdown: findingMarkdown(finding, ctx.config.baseUrl, remediation, vuln),
  };
}

/** Applies a workflow change to findings. Returns the number of findings changed. */
export async function updateFindings(ctx: Ctx, ids: string[], patch: FindingUpdate, userId: string | null): Promise<number> {
  if (!ids.length) return 0;
  const now = new Date();
  const set: Partial<typeof appsecFindings.$inferInsert> = { updatedAt: now };
  if (patch.status) {
    const reason = patch.reason?.trim() || null;
    if ((patch.status === 'risk_accepted' || patch.status === 'false_positive') && !reason) throw badRequest(`a reason is required to mark findings as ${patch.status.replace('_', ' ')}`);
    let until: Date | null = null;
    if (patch.status === 'risk_accepted' && patch.until) {
      until = new Date(patch.until);
      if (Number.isNaN(until.getTime())) throw badRequest('invalid risk acceptance expiry');
      if (until.getTime() <= now.getTime()) throw badRequest('the risk acceptance expiry must be in the future');
    }
    Object.assign(set, { status: patch.status, statusReason: reason, statusUntil: until, statusBy: userId, statusAt: now, fixedAt: patch.status === 'fixed' ? now : null });
  } else if (patch.reason !== undefined) {
    set.statusReason = patch.reason?.trim() || null;
  }
  if (patch.assigneeId !== undefined) {
    if (patch.assigneeId) {
      const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, patch.assigneeId));
      if (!u) throw badRequest('unknown assignee');
    }
    set.assigneeId = patch.assigneeId;
  }
  let changed = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const res = await ctx.db.update(appsecFindings).set(set).where(inArray(appsecFindings.id, ids.slice(i, i + BATCH))).returning({ id: appsecFindings.id });
    changed += res.length;
  }
  return changed;
}

/** Links a finding to the case created for it. */
export async function setFindingCase(ctx: Ctx, id: string, caseId: string, caseUrl: string | null): Promise<void> {
  const res = await ctx.db.update(appsecFindings).set({ caseId: caseId.slice(0, 200), caseUrl: caseUrl?.slice(0, 1000) ?? null, updatedAt: new Date() }).where(eq(appsecFindings.id, id)).returning({ id: appsecFindings.id });
  if (!res.length) throw notFound('finding');
}

export interface CaseProjectRef {
  id: string;
  key: string;
  name: string;
}

const SECURITY_PROJECT = /\b(?:app\s?sec|sec|secops|security|vuln\w*)\b/i;

/**
 * Chooses the case project for a finding from `GET /api/v1/case-projects`: the requested one (id, or
 * key in any case), otherwise the first open project that looks like a security project, otherwise the
 * first open project.
 */
export function pickCaseProject(list: unknown, requested?: string): CaseProjectRef | undefined {
  const projects = (Array.isArray(list) ? (list as unknown[]) : []).flatMap((v) => {
    const p = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
    return p && typeof p.id === 'string' && typeof p.key === 'string'
      ? [{ id: p.id, key: p.key, name: typeof p.name === 'string' ? p.name : p.key, archived: p.archived === true }]
      : [];
  });
  const pick = (p: (typeof projects)[number] | undefined) => (p ? { id: p.id, key: p.key, name: p.name } : undefined);
  const want = requested?.trim();
  if (want) return pick(projects.find((p) => p.id === want || p.key.toUpperCase() === want.toUpperCase()));
  const open = projects.filter((p) => !p.archived);
  return pick(open.find((p) => SECURITY_PROJECT.test(`${p.key} ${p.name}`)) ?? open[0]);
}

/** Reopens findings whose risk acceptance expired. */
export async function expireRiskAcceptance(ctx: Ctx, now = new Date()): Promise<number> {
  const res = await ctx.db
    .update(appsecFindings)
    .set({ status: 'open', statusReason: 'Risk acceptance expired', statusUntil: null, statusAt: now, statusBy: null, updatedAt: now })
    .where(and(eq(appsecFindings.status, 'risk_accepted'), sql`${appsecFindings.statusUntil} is not null and ${appsecFindings.statusUntil} <= ${now.toISOString()}::timestamptz`))
    .returning({ id: appsecFindings.id });
  return res.length;
}

export const attackRuleName = ruleName;
