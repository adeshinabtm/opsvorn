// Read side and triage for code security: repositories, scans, findings, the overview and the
// secrets inventory. Comments and ignore notes are redacted; secrets are only ever a masked preview.
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { codesecFindingEvents, codesecFindings, codesecRepos, codesecScans, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import {
  ACTIVE_STATES,
  CODE_SEVERITIES,
  FINDING_STATES,
  IGNORE_REASON_LABELS,
  SEVERITY_RANK,
  cweName,
  type CodeFindingDetail,
  type CodeFindingSummary,
  type CodeFindingsPage,
  type CodeLanguage,
  type CodeRepoDetail,
  type CodeRepoSummary,
  type CodeScanSummary,
  type CodeSecOverview,
  type CodeSecretSummary,
  type CodeSeverity,
  type FindingEvent,
  type FindingKind,
  type FindingState,
  type FlowStep,
  type GateResult,
  type GateSummary,
  type IgnoreReason,
  type ProductionContext,
  type SecretInfo,
} from '../../shared/codesec';
import { resolveFindingAlerts } from './alerting';
import type { SarifFindingInput } from './sarif';
import { priorityOf, slaDue } from './scoring';
import { redactSecrets } from './secrets';
import { getCodeSecSettings, ruleInfoFor, ruleStates } from './settings';
import { clip } from './text';
import { loadTypeScript } from './ts-engine';

export type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];
export type Db = Ctx['db'] | Tx;
export type FindingRow = typeof codesecFindings.$inferSelect;
export type ScanRow = typeof codesecScans.$inferSelect;
export type RepoRow = typeof codesecRepos.$inferSelect;
export type EventInsert = typeof codesecFindingEvents.$inferInsert;

const F = codesecFindings;
const R = codesecRepos;
const S = codesecScans;
const E = codesecFindingEvents;
const ACTIVE = [...ACTIVE_STATES];
const ACTIVE_SET = new Set<string>(ACTIVE_STATES);
const DAY = 86_400_000;

export interface Actor {
  userId: string | null;
  name: string;
}

export const SYSTEM_ACTOR: Actor = { userId: null, name: 'Opsvorn' };

function iso(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function zeroSev(): Record<CodeSeverity, number> {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const SEV_RANK = sql`CASE ${F.severity} WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END`;

// ---------------------------------------------------------------- repositories

const SEGMENT = /^[a-z0-9_.][a-z0-9_.-]{0,99}$/;

/** "https://github.com/Acme/Checkout.git", "git@github.com:acme/checkout" and "acme/checkout" all become "acme/checkout". */
export function normalizeRepoName(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s || s.length > 500) return null;
  let host: string | null = null;
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/.exec(s);
  const scp = /^(?:[^@/\s]+@)?([a-z0-9.-]+\.[a-z]{2,}):(?!\d+\/)(.*)$/.exec(s);
  if (url) [host, s] = [url[1]!, url[2]!];
  else if (scp) [host, s] = [scp[1]!, scp[2]!];
  else if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\//.test(s) && s.split('/')[0]!.includes('.')) {
    host = s.split('/')[0]!;
    s = s.slice(host.length + 1);
  }
  s = s.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  s = s.split('/-/')[0]!;
  let parts = s.split('/').filter(Boolean);
  if (host && /(^|\.)(github\.com|bitbucket\.org)$/.test(host)) parts = parts.slice(0, 2);
  if (parts.length < 2 || parts.length > 5) return null;
  if (parts.some((p) => p === '.' || p === '..' || !SEGMENT.test(p))) return null;
  return parts.join('/');
}

/** Clone URLs are shown as links: drop credentials, query and fragment; scp-style becomes https. */
export function sanitizeRepoUrl(input: string): string | null {
  const s = input.trim();
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}):(?!\d+\/)(.+)$/.exec(s);
  try {
    const u = new URL(scp ? `https://${scp[1]}/${scp[2]}` : s);
    if (u.protocol === 'ssh:' || u.protocol === 'git:') u.protocol = 'https:';
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return clip(u.toString().replace(/\.git$/, '').replace(/\/$/, ''), 500);
  } catch {
    return null;
  }
}

export async function ensureRepo(
  db: Db,
  input: { name: string; url?: string | null; defaultBranch?: string | null; branch?: string | null; pr?: number | null },
): Promise<RepoRow> {
  const name = normalizeRepoName(input.name);
  if (!name) throw badRequest('Repository must look like owner/name or a clone URL');
  const url = input.url ? sanitizeRepoUrl(input.url) : null;
  const [existing] = await db.select().from(R).where(eq(R.name, name));
  if (existing) {
    const patch: Partial<RepoRow> = {};
    if (url && url !== existing.url) patch.url = url;
    if (input.defaultBranch && input.defaultBranch !== existing.defaultBranch) patch.defaultBranch = input.defaultBranch;
    if (!Object.keys(patch).length) return existing;
    const [updated] = await db
      .update(R)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(R.id, existing.id))
      .returning();
    return updated ?? existing;
  }
  const defaultBranch = input.defaultBranch || (input.pr == null && input.branch ? input.branch : 'main');
  const [created] = await db.insert(R).values({ name, url, defaultBranch }).onConflictDoNothing().returning();
  if (created) return created;
  const [again] = await db.select().from(R).where(eq(R.name, name));
  return again!;
}

export async function listRepos(ctx: Ctx, opts: { ids?: string[] } = {}): Promise<CodeRepoSummary[]> {
  const repos = await ctx.db
    .select()
    .from(R)
    .where(opts.ids ? inArray(R.id, opts.ids) : undefined)
    .orderBy(asc(R.name))
    .limit(1000);
  if (!repos.length) return [];
  const ids = repos.map((x) => x.id);
  const [counts, latest] = await Promise.all([
    ctx.db
      .select({ repoId: F.repoId, severity: F.severity, kind: F.kind, reachable: F.reachable, n: sql<number>`count(*)::int` })
      .from(F)
      .innerJoin(R, and(eq(R.id, F.repoId), eq(F.branch, R.defaultBranch)))
      .where(and(inArray(F.repoId, ids), inArray(F.state, ACTIVE)))
      .groupBy(F.repoId, F.severity, F.kind, F.reachable),
    ctx.db
      .selectDistinctOn([S.repoId], { repoId: S.repoId, createdAt: S.createdAt, status: S.status, commit: S.commit })
      .from(S)
      .where(inArray(S.repoId, ids))
      .orderBy(S.repoId, desc(S.createdAt)),
  ]);
  const latestBy = new Map(latest.map((x) => [x.repoId, x]));
  return repos.map((repo) => {
    const open = zeroSev();
    let secrets = 0;
    let reachable = 0;
    for (const c of counts) {
      if (c.repoId !== repo.id) continue;
      const n = Number(c.n);
      if (c.severity in open) open[c.severity as CodeSeverity] += n;
      if (c.kind === 'secret') secrets += n;
      if (c.reachable) reachable += n;
    }
    const last = latestBy.get(repo.id);
    return {
      id: repo.id,
      name: repo.name,
      url: repo.url,
      defaultBranch: repo.defaultBranch,
      services: [...new Set([...repo.services, ...repo.autoServices])],
      team: repo.team,
      lastScanAt: iso(last?.createdAt),
      lastScanStatus: last?.status ?? null,
      lastCommit: last?.commit ?? null,
      open,
      openTotal: Object.values(open).reduce((a, b) => a + b, 0),
      secrets,
      reachable,
      createdAt: repo.createdAt.toISOString(),
    };
  });
}

export async function getRepoRow(db: Db, id: string): Promise<RepoRow> {
  const [repo] = await db.select().from(R).where(eq(R.id, id));
  if (!repo) throw notFound('Repository');
  return repo;
}

export async function getRepoDetail(ctx: Ctx, id: string): Promise<CodeRepoDetail> {
  const repo = await getRepoRow(ctx.db, id);
  const [[summary], branchScans, openByBranch, pullScans, scans, [routeScan]] = await Promise.all([
    listRepos(ctx, { ids: [id] }),
    ctx.db
      .selectDistinctOn([S.branch], { branch: S.branch, createdAt: S.createdAt, commit: S.commit })
      .from(S)
      .where(and(eq(S.repoId, id), isNull(S.pr)))
      .orderBy(S.branch, desc(S.createdAt))
      .limit(100),
    ctx.db
      .select({ branch: F.branch, n: sql<number>`count(*)::int` })
      .from(F)
      .where(and(eq(F.repoId, id), inArray(F.state, ACTIVE)))
      .groupBy(F.branch),
    ctx.db
      .selectDistinctOn([S.pr], { pr: S.pr, title: S.prTitle, branch: S.branch, createdAt: S.createdAt, commit: S.commit, gate: S.gate, counts: S.counts })
      .from(S)
      .where(and(eq(S.repoId, id), isNotNull(S.pr)))
      .orderBy(S.pr, desc(S.createdAt))
      .limit(100),
    listScans(ctx, { repoId: id, limit: 25 }),
    ctx.db
      .select({ routes: S.routes })
      .from(S)
      .where(and(eq(S.repoId, id), eq(S.branch, repo.defaultBranch), eq(S.kind, 'sast'), eq(S.status, 'completed')))
      .orderBy(desc(S.createdAt))
      .limit(1),
  ]);
  const openBy = new Map(openByBranch.map((x) => [x.branch, Number(x.n)]));
  const branches = branchScans
    .map((b) => ({ branch: b.branch, isDefault: b.branch === repo.defaultBranch, lastScanAt: b.createdAt.toISOString(), lastCommit: b.commit, open: openBy.get(b.branch) ?? 0 }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || b.lastScanAt.localeCompare(a.lastScanAt));
  const pulls = pullScans
    .map((p) => ({
      pr: p.pr!,
      title: p.title,
      branch: p.branch,
      lastScanAt: p.createdAt.toISOString(),
      commit: p.commit,
      gate: gateSummaryOf(p.gate),
      newFindings: Number((p.counts as { new?: number }).new ?? 0),
    }))
    .sort((a, b) => b.lastScanAt.localeCompare(a.lastScanAt));
  return {
    ...summary!,
    autoServices: repo.autoServices,
    contextAt: iso(repo.contextAt),
    branches,
    pulls,
    scans: scans.items,
    routes: routeScan?.routes.length ?? 0,
  };
}

export async function updateRepo(ctx: Ctx, id: string, patch: { services?: string[]; defaultBranch?: string; team?: string | null; url?: string | null }): Promise<CodeRepoDetail> {
  await getRepoRow(ctx.db, id);
  const set: Partial<RepoRow> = { updatedAt: new Date() };
  if (patch.services) set.services = [...new Set(patch.services.map((x) => x.trim()).filter(Boolean))].slice(0, 20);
  if (patch.defaultBranch) set.defaultBranch = patch.defaultBranch;
  if (patch.team !== undefined) set.team = patch.team;
  if (patch.url !== undefined) {
    if (patch.url && !sanitizeRepoUrl(patch.url)) throw badRequest('Repository URL must be an http(s) or git clone URL');
    set.url = patch.url ? sanitizeRepoUrl(patch.url) : null;
  }
  await ctx.db.update(R).set(set).where(eq(R.id, id));
  return getRepoDetail(ctx, id);
}

export async function deleteRepo(ctx: Ctx, id: string): Promise<RepoRow> {
  const repo = await getRepoRow(ctx.db, id);
  const alerted = await ctx.db
    .select()
    .from(F)
    .where(and(eq(F.repoId, id), isNotNull(F.alertedAt)));
  await resolveFindingAlerts(ctx, alerted, 'Repository removed from code security');
  await ctx.db.delete(R).where(eq(R.id, id));
  return repo;
}

// ---------------------------------------------------------------- scans

export function gateSummaryOf(g: unknown): GateSummary | null {
  if (!g || typeof g !== 'object') return null;
  const gate = g as Partial<GateResult>;
  if (gate.status !== 'passed' && gate.status !== 'failed') return null;
  return {
    status: gate.status,
    summary: String(gate.summary ?? ''),
    violations: Array.isArray(gate.violations) ? gate.violations.length : 0,
    evaluatedAt: String(gate.evaluatedAt ?? ''),
  };
}

export function toScanSummary(row: ScanRow, repo: string): CodeScanSummary {
  return {
    id: row.id,
    repoId: row.repoId,
    repo,
    branch: row.branch,
    commit: row.commit,
    baseBranch: row.baseBranch,
    baseCommit: row.baseCommit,
    pr: row.pr,
    prTitle: row.prTitle,
    kind: row.kind as CodeScanSummary['kind'],
    tool: row.tool,
    status: row.status as CodeScanSummary['status'],
    error: row.error,
    source: row.source,
    stats: row.stats,
    counts: row.counts,
    gate: gateSummaryOf(row.gate),
    createdAt: row.createdAt.toISOString(),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
  };
}

export interface ScanFilter {
  repoId?: string;
  branch?: string;
  pr?: number;
  commit?: string;
  status?: string;
  kind?: string;
  limit?: number;
  offset?: number;
}

export async function listScans(ctx: Ctx, q: ScanFilter = {}): Promise<{ items: CodeScanSummary[]; total: number }> {
  const where = and(
    q.repoId ? eq(S.repoId, q.repoId) : undefined,
    q.branch ? eq(S.branch, q.branch) : undefined,
    q.pr != null ? eq(S.pr, q.pr) : undefined,
    q.commit ? eq(S.commit, q.commit) : undefined,
    q.status ? eq(S.status, q.status) : undefined,
    q.kind ? eq(S.kind, q.kind) : undefined,
  );
  const [list, [total]] = await Promise.all([
    ctx.db
      .select({ s: S, repo: R.name })
      .from(S)
      .innerJoin(R, eq(R.id, S.repoId))
      .where(where)
      .orderBy(desc(S.createdAt), asc(S.id))
      .limit(q.limit ?? 50)
      .offset(q.offset ?? 0),
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(S)
      .where(where),
  ]);
  return { items: list.map((x) => toScanSummary(x.s, x.repo)), total: Number(total?.n ?? 0) };
}

export async function getScanRow(db: Db, id: string): Promise<ScanRow & { repo: string }> {
  const [row] = await db.select({ s: S, repo: R.name }).from(S).innerJoin(R, eq(R.id, S.repoId)).where(eq(S.id, id));
  if (!row) throw notFound('Scan');
  return { ...row.s, repo: row.repo };
}

export async function getScan(ctx: Ctx, id: string): Promise<CodeScanSummary & { routes: Array<Record<string, unknown>> }> {
  const row = await getScanRow(ctx.db, id);
  return { ...toScanSummary(row, row.repo), routes: row.routes.slice(0, 500) };
}

// ---------------------------------------------------------------- findings

export function toFindingSummary(r: FindingRow, repo: string, assigneeName: string | null, now = Date.now()): CodeFindingSummary {
  return {
    id: r.id,
    repoId: r.repoId,
    repo,
    branch: r.branch,
    fingerprint: r.fingerprint,
    kind: r.kind as FindingKind,
    ruleId: r.ruleId,
    ruleName: r.ruleName,
    tool: r.tool,
    title: r.title,
    message: r.message,
    severity: r.severity as CodeSeverity,
    cwe: r.cwe,
    owasp: r.owasp,
    language: r.language as CodeLanguage,
    path: r.path,
    line: r.line,
    endLine: r.endLine,
    state: r.state as FindingState,
    ignoreReason: (r.ignoreReason as IgnoreReason | null) ?? null,
    ignoreComment: r.ignoreComment,
    ignoredUntil: iso(r.ignoredUntil),
    assigneeId: r.assigneeId,
    assigneeName,
    production: (r.production as ProductionContext | null) ?? null,
    priority: r.priority,
    reducedFidelity: r.reducedFidelity,
    secret: (r.secret as SecretInfo | null) ?? null,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    fixedAt: iso(r.fixedAt),
    slaDueAt: iso(r.slaDueAt),
    slaBreached: !!r.slaDueAt && ACTIVE_SET.has(r.state) && r.slaDueAt.getTime() < now,
    introducedIn: r.introducedBranch ? { pr: r.introducedPr, commit: r.introducedCommit, branch: r.introducedBranch } : null,
  };
}

export const FINDING_SORTS = ['priority', 'severity', 'newest', 'oldest', 'sla', 'path', 'updated'] as const;
export type FindingSort = (typeof FINDING_SORTS)[number];

export interface FindingFilter {
  repoId?: string;
  /** Default branches when omitted; "all" for every branch. */
  branch?: string;
  scanId?: string;
  /** With scanId: only findings absent from the scan's baseline. */
  onlyNew?: boolean;
  /** "active" (default): new, open, reopened. */
  state?: 'active' | 'all' | FindingState[];
  severity?: CodeSeverity[];
  kind?: FindingKind;
  ruleId?: string;
  tool?: string;
  cwe?: string[];
  language?: string;
  reachable?: boolean;
  assigneeId?: string | 'none';
  q?: string;
  path?: string;
  slaBreached?: boolean;
  secretHash?: string;
  sort?: FindingSort;
  limit?: number;
  offset?: number;
}

function findingWhere(q: FindingFilter, now: Date): SQL | undefined {
  const c: Array<SQL | undefined> = [];
  if (q.repoId) c.push(eq(F.repoId, q.repoId));
  if (q.scanId) {
    c.push(sql`${F.id} IN (SELECT finding_id FROM codesec_scan_findings WHERE scan_id = ${q.scanId}${q.onlyNew ? sql` AND is_new` : sql``})`);
  } else if (q.branch === 'all') {
    // every branch
  } else if (q.branch) c.push(eq(F.branch, q.branch));
  else c.push(eq(F.branch, R.defaultBranch));
  const state = q.state ?? 'active';
  if (state === 'active') c.push(inArray(F.state, ACTIVE));
  else if (Array.isArray(state) && state.length) c.push(inArray(F.state, state));
  if (q.severity?.length) c.push(inArray(F.severity, q.severity));
  if (q.kind) c.push(eq(F.kind, q.kind));
  if (q.ruleId) c.push(eq(F.ruleId, q.ruleId));
  if (q.tool) c.push(eq(F.tool, q.tool));
  if (q.cwe?.length) c.push(or(...q.cwe.map((cwe) => sql`${F.cwe} @> ${JSON.stringify([cwe])}::jsonb`)));
  if (q.language) c.push(eq(F.language, q.language));
  if (q.reachable !== undefined) c.push(eq(F.reachable, q.reachable));
  if (q.assigneeId === 'none') c.push(isNull(F.assigneeId));
  else if (q.assigneeId) c.push(eq(F.assigneeId, q.assigneeId));
  if (q.secretHash) c.push(eq(F.secretHash, q.secretHash));
  if (q.path) c.push(ilike(F.path, `${escapeLike(q.path)}%`));
  if (q.slaBreached) c.push(and(isNotNull(F.slaDueAt), lt(F.slaDueAt, now), inArray(F.state, ACTIVE)));
  if (q.q?.trim()) {
    const pat = `%${escapeLike(q.q.trim().slice(0, 200))}%`;
    c.push(or(ilike(F.title, pat), ilike(F.path, pat), ilike(F.ruleId, pat), ilike(F.message, pat), ilike(F.fingerprint, pat)));
  }
  return and(...c);
}

function findingOrder(sort: FindingSort = 'priority'): SQL[] {
  switch (sort) {
    case 'severity':
      return [desc(SEV_RANK), desc(F.priority), desc(F.lastSeenAt), asc(F.id)];
    case 'newest':
      return [desc(F.firstSeenAt), desc(SEV_RANK), asc(F.id)];
    case 'oldest':
      return [asc(F.firstSeenAt), desc(SEV_RANK), asc(F.id)];
    case 'sla':
      return [sql`${F.slaDueAt} ASC NULLS LAST`, desc(SEV_RANK), asc(F.id)];
    case 'path':
      return [asc(F.path), asc(F.line), asc(F.id)];
    case 'updated':
      return [desc(F.updatedAt), asc(F.id)];
    default:
      return [desc(F.priority), desc(SEV_RANK), desc(F.lastSeenAt), asc(F.id)];
  }
}

export async function listFindings(ctx: Ctx, q: FindingFilter = {}): Promise<CodeFindingsPage> {
  const now = new Date();
  const where = findingWhere(q, now);
  const [list, [total]] = await Promise.all([
    ctx.db
      .select({ f: F, repo: R.name, assignee: users.name })
      .from(F)
      .innerJoin(R, eq(R.id, F.repoId))
      .leftJoin(users, eq(users.id, F.assigneeId))
      .where(where)
      .orderBy(...findingOrder(q.sort))
      .limit(q.limit ?? 50)
      .offset(q.offset ?? 0),
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(F)
      .innerJoin(R, eq(R.id, F.repoId))
      .where(where),
  ]);
  const items = list.map((x) => toFindingSummary(x.f, x.repo, x.assignee, now.getTime()));
  if (q.scanId && items.length) {
    const marks = await ctx.db.execute(
      sql`SELECT finding_id, is_new FROM codesec_scan_findings WHERE scan_id = ${q.scanId} AND finding_id IN (${sql.join(
        items.map((i) => sql`${i.id}`),
        sql`, `,
      )})`,
    );
    const isNew = new Map(((marks as unknown as { rows?: Array<{ finding_id: string; is_new: boolean }> }).rows ?? []).map((m) => [m.finding_id, !!m.is_new]));
    for (const i of items) i.isNew = isNew.get(i.id) ?? false;
  }
  return { items, total: Number(total?.n ?? 0) };
}

function toEvent(e: typeof E.$inferSelect): FindingEvent {
  return { id: e.id, at: e.createdAt.toISOString(), kind: e.kind as FindingEvent['kind'], actor: e.actor, note: e.note, scanId: e.scanId, commit: e.commit };
}

export async function getFindingRow(db: Db, id: string): Promise<FindingRow> {
  const [row] = await db.select().from(F).where(eq(F.id, id));
  if (!row) throw notFound('Finding');
  return row;
}

export async function getFinding(ctx: Ctx, id: string): Promise<CodeFindingDetail> {
  const [row] = await ctx.db
    .select({ f: F, repo: R.name, assignee: users.name })
    .from(F)
    .innerJoin(R, eq(R.id, F.repoId))
    .leftJoin(users, eq(users.id, F.assigneeId))
    .where(eq(F.id, id));
  if (!row) throw notFound('Finding');
  const [events, rule] = await Promise.all([
    ctx.db.select().from(E).where(eq(E.findingId, id)).orderBy(desc(E.createdAt), desc(E.id)).limit(200),
    row.f.tool === 'opsvorn' ? ruleInfoFor(ctx, row.f.ruleId) : Promise.resolve(null),
  ]);
  return {
    ...toFindingSummary(row.f, row.repo, row.assignee),
    snippet: row.f.snippet,
    excerpt: row.f.excerpt ?? null,
    flow: row.f.flow as unknown as FlowStep[],
    fix: row.f.fix,
    autofix: row.f.autofix,
    help: row.f.help,
    helpUri: row.f.helpUri,
    rule,
    events: events.map(toEvent),
    meta: row.f.meta,
  };
}

export async function insertEvents(db: Db, events: EventInsert[]): Promise<void> {
  for (let i = 0; i < events.length; i += 500) await db.insert(E).values(events.slice(i, i + 500));
}

export interface FindingPatch {
  /** Set to ignore (with a reason), null to restore. */
  ignore?: { reason: Exclude<IgnoreReason, 'inline'>; comment?: string | null; until?: string | null } | null;
  assigneeId?: string | null;
  /** Manual severity for these findings; null returns to the rule's severity. */
  severity?: CodeSeverity | null;
}

/** Triage. Ignoring follows the finding to every branch (same fingerprint) and a revoked secret to every location. */
export async function updateFindings(ctx: Ctx, ids: string[], patch: FindingPatch, actor: Actor): Promise<number> {
  const unique = [...new Set(ids)];
  if (!unique.length) return 0;
  if (unique.length > 200) throw badRequest('At most 200 findings at a time');
  const list = await ctx.db.select().from(F).where(inArray(F.id, unique));
  if (!list.length) throw notFound('Finding');
  const now = new Date();
  if (patch.ignore?.until) {
    const until = Date.parse(patch.ignore.until);
    if (!Number.isFinite(until) || until <= now.getTime()) throw badRequest('Ignore until must be a future date');
  }
  let assigneeName: string | null = null;
  if (patch.assigneeId) {
    const [u] = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, patch.assigneeId));
    if (!u) throw badRequest('Assignee not found');
    assigneeName = u.name;
  }
  const events: EventInsert[] = [];
  const resolve: FindingRow[] = [];
  const ev = (findingId: string, kind: FindingEvent['kind'], note: string | null): EventInsert => ({ findingId, kind, userId: actor.userId, actor: actor.name, note });
  // Loaded before the transaction: PGlite serialises queries, so ctx.db must not be used inside it.
  const [settings, states] = patch.severity !== undefined ? await Promise.all([getCodeSecSettings(ctx), ruleStates(ctx)]) : [null, null];
  // Distinct findings touched (a finding whose assignee and severity both change counts once).
  const changed = new Set<string>();
  await ctx.db.transaction(async (tx) => {
    if (patch.ignore !== undefined) {
      const pairs = new Set(list.map((x) => `${x.repoId}\u0000${x.fingerprint}`));
      const hashes = patch.ignore?.reason === 'revoked' ? [...new Set(list.map((x) => x.secretHash).filter((h): h is string => !!h))] : [];
      const related = await tx
        .select()
        .from(F)
        .where(or(inArray(F.fingerprint, [...new Set(list.map((x) => x.fingerprint))]), hashes.length ? inArray(F.secretHash, hashes) : undefined));
      const targets = related.filter((t) => pairs.has(`${t.repoId}\u0000${t.fingerprint}`) || (t.secretHash && hashes.includes(t.secretHash)));
      if (patch.ignore) {
        const { reason } = patch.ignore;
        const comment = patch.ignore.comment?.trim() ? clip(redactSecrets(patch.ignore.comment.trim()), 1000) : null;
        const until = patch.ignore.until ? new Date(patch.ignore.until) : null;
        const ids2 = targets.map((t) => t.id);
        if (ids2.length) {
          await tx
            .update(F)
            .set({ state: 'ignored', ignoreReason: reason, ignoreComment: comment, ignoredUntil: until, ignoredBy: actor.userId, updatedAt: now })
            .where(inArray(F.id, ids2));
        }
        const note = `${IGNORE_REASON_LABELS[reason]}${until ? ` until ${until.toISOString().slice(0, 10)}` : ''}${comment ? `: ${comment}` : ''}`;
        for (const t of targets) {
          events.push(ev(t.id, 'ignored', note));
          if (t.alertedAt) resolve.push(t);
        }
        for (const t of targets) changed.add(t.id);
      } else {
        const ignored = targets.filter((t) => t.state === 'ignored');
        const present = ignored.filter((t) => t.present).map((t) => t.id);
        const absent = ignored.filter((t) => !t.present).map((t) => t.id);
        const clear = { ignoreReason: null, ignoreComment: null, ignoredUntil: null, ignoredBy: null, updatedAt: now };
        if (present.length) await tx.update(F).set({ ...clear, state: 'open' }).where(inArray(F.id, present));
        if (absent.length) await tx.update(F).set({ ...clear, state: 'fixed', fixedAt: sql`coalesce(${F.fixedAt}, now())` }).where(inArray(F.id, absent));
        for (const t of ignored) events.push(ev(t.id, 'unignored', t.ignoreReason === 'inline' ? 'Inline suppression overridden (the next scan re-applies it while the comment stays)' : null));
        for (const t of ignored) changed.add(t.id);
      }
    }
    if (patch.assigneeId !== undefined) {
      const moved = list.filter((x) => x.assigneeId !== patch.assigneeId);
      if (moved.length) {
        await tx
          .update(F)
          .set({ assigneeId: patch.assigneeId, updatedAt: now })
          .where(
            inArray(
              F.id,
              moved.map((x) => x.id),
            ),
          );
      }
      for (const x of moved) events.push(ev(x.id, 'assigned', assigneeName ? `Assigned to ${assigneeName}` : 'Unassigned'));
      for (const x of moved) changed.add(x.id);
    }
    if (patch.severity !== undefined && settings && states) {
      for (const x of list) {
        const meta = { ...x.meta };
        if (patch.severity) meta.manualSeverity = patch.severity;
        else delete meta.manualSeverity;
        const severity = patch.severity ?? states.get(x.ruleId)?.severityOverride ?? (x.baseSeverity as CodeSeverity);
        if (severity === x.severity && meta.manualSeverity === x.meta.manualSeverity) continue;
        await tx
          .update(F)
          .set({
            severity,
            meta,
            slaDueAt: slaDue(x.firstSeenAt, severity, settings.sla),
            priority: priorityOf(severity, x.production as ProductionContext | null, { inTests: !!x.meta.inTests }),
            updatedAt: now,
          })
          .where(eq(F.id, x.id));
        events.push(ev(x.id, 'severity', patch.severity ? `Severity set to ${severity} (was ${x.severity})` : `Severity returned to ${severity}`));
        changed.add(x.id);
      }
    }
    await insertEvents(tx, events);
  });
  if (resolve.length) await resolveFindingAlerts(ctx, resolve, 'Finding ignored in code security');
  return changed.size;
}

export async function addComment(ctx: Ctx, id: string, text: string, actor: Actor): Promise<FindingEvent> {
  await getFindingRow(ctx.db, id);
  const note = clip(redactSecrets(text.trim()), 4000);
  if (!note) throw badRequest('Comment is empty');
  const [row] = await ctx.db.insert(E).values({ findingId: id, kind: 'comment', userId: actor.userId, actor: actor.name, note }).returning();
  return toEvent(row!);
}

// ---------------------------------------------------------------- overview

export async function overview(ctx: Ctx): Promise<CodeSecOverview> {
  const now = new Date();
  const onDefault = and(eq(R.id, F.repoId), eq(F.branch, R.defaultBranch));
  const since30 = new Date(now.getTime() - 30 * DAY);
  const [bySev, byState, cweRows, langRows, trendRows, repos, top, recent, ts] = await Promise.all([
    ctx.db
      .select({
        severity: F.severity,
        n: sql<number>`count(*)::int`,
        reachable: sql<number>`count(*) FILTER (WHERE ${F.reachable})::int`,
        secrets: sql<number>`count(*) FILTER (WHERE ${F.kind} = 'secret')::int`,
        breached: sql<number>`count(*) FILTER (WHERE ${F.slaDueAt} < ${now})::int`,
      })
      .from(F)
      .innerJoin(R, onDefault)
      .where(inArray(F.state, ACTIVE))
      .groupBy(F.severity),
    ctx.db
      .select({ state: F.state, n: sql<number>`count(*)::int`, fixed30: sql<number>`count(*) FILTER (WHERE ${F.fixedAt} >= ${since30})::int` })
      .from(F)
      .innerJoin(R, onDefault)
      .groupBy(F.state),
    ctx.db.execute(sql`
      SELECT c AS cwe, count(*)::int AS n
      FROM codesec_findings f
      JOIN codesec_repos r ON r.id = f.repo_id AND f.branch = r.default_branch
      CROSS JOIN LATERAL jsonb_array_elements_text(f.cwe) AS c
      WHERE f.state IN ('new', 'open', 'reopened')
      GROUP BY c ORDER BY n DESC, c LIMIT 10`),
    ctx.db
      .select({ language: F.language, n: sql<number>`count(*)::int` })
      .from(F)
      .innerJoin(R, onDefault)
      .where(inArray(F.state, ACTIVE))
      .groupBy(F.language)
      .orderBy(desc(sql`count(*)`)),
    ctx.db
      .select({ firstSeenAt: F.firstSeenAt, fixedAt: F.fixedAt, state: F.state })
      .from(F)
      .innerJoin(R, onDefault)
      .where(or(inArray(F.state, ACTIVE), gte(F.fixedAt, since30), gte(F.firstSeenAt, since30)))
      .limit(20_000),
    listRepos(ctx),
    listFindings(ctx, { sort: 'priority', limit: 10 }),
    listScans(ctx, { limit: 10 }),
    loadTypeScript(),
  ]);
  const open = zeroSev();
  let reachable = 0;
  let reachableCritical = 0;
  let secrets = 0;
  let slaBreached = 0;
  for (const r of bySev) {
    if (r.severity in open) open[r.severity as CodeSeverity] = Number(r.n);
    reachable += Number(r.reachable);
    if (r.severity === 'critical') reachableCritical += Number(r.reachable);
    secrets += Number(r.secrets);
    slaBreached += Number(r.breached);
  }
  const states = Object.fromEntries(FINDING_STATES.map((s) => [s, 0])) as Record<FindingState, number>;
  let fixed30d = 0;
  for (const r of byState) {
    if (r.state in states) states[r.state as FindingState] = Number(r.n);
    if (r.state === 'fixed') fixed30d += Number(r.fixed30);
  }
  const cweTop = ((cweRows as unknown as { rows?: Array<{ cwe: string; n: number }> }).rows ?? []).map((r) => ({ cwe: r.cwe, name: cweName(r.cwe), count: Number(r.n) }));
  return {
    open,
    openTotal: CODE_SEVERITIES.reduce((a, s) => a + open[s], 0),
    reachable,
    reachableCritical,
    secrets,
    fixed30d,
    slaBreached,
    byState: states,
    cweTop,
    languages: langRows.map((r) => ({ language: r.language as CodeLanguage, count: Number(r.n) })),
    repos,
    trend: trendOf(trendRows, now),
    top: top.items,
    recentScans: recent.items,
    engine: { typescript: ts !== null },
  };
}

function trendOf(list: Array<{ firstSeenAt: Date; fixedAt: Date | null; state: string }>, now: Date): CodeSecOverview['trend'] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const out: CodeSecOverview['trend'] = [];
  for (let i = 29; i >= 0; i--) {
    const start = today - i * DAY;
    const end = start + DAY;
    let opened = 0;
    let fixed = 0;
    let open = 0;
    for (const r of list) {
      const first = r.firstSeenAt.getTime();
      const fixedAt = r.fixedAt?.getTime() ?? null;
      if (first >= start && first < end) opened++;
      if (fixedAt !== null && fixedAt >= start && fixedAt < end) fixed++;
      if (first < end && (fixedAt === null || fixedAt >= end) && r.state !== 'ignored') open++;
    }
    out.push({ day: new Date(start).toISOString().slice(0, 10), opened, fixed, open });
  }
  return out;
}

// ---------------------------------------------------------------- secrets

export async function secretsSummary(ctx: Ctx, q: { repoId?: string; active?: boolean } = {}): Promise<CodeSecretSummary[]> {
  const list = await ctx.db
    .select({
      id: F.id,
      repo: R.name,
      branch: F.branch,
      path: F.path,
      line: F.line,
      state: F.state,
      severity: F.severity,
      secret: F.secret,
      hash: F.secretHash,
      firstSeenAt: F.firstSeenAt,
      lastSeenAt: F.lastSeenAt,
      meta: F.meta,
    })
    .from(F)
    .innerJoin(R, eq(R.id, F.repoId))
    .where(and(eq(F.kind, 'secret'), isNotNull(F.secretHash), q.repoId ? eq(F.repoId, q.repoId) : undefined))
    .orderBy(desc(F.lastSeenAt))
    .limit(5000);
  const groups = new Map<string, CodeSecretSummary & { commitSet: Set<string> }>();
  for (const r of list) {
    const info = (r.secret ?? {}) as Partial<SecretInfo>;
    let g = groups.get(r.hash!);
    if (!g) {
      g = {
        hash: r.hash!,
        detector: info.detector ?? 'unknown',
        detectorName: info.detectorName ?? info.detector ?? 'Secret',
        preview: info.preview ?? '••••',
        length: info.length ?? 0,
        validation: info.validation ?? 'pattern',
        severity: r.severity as CodeSeverity,
        active: false,
        repos: [],
        locations: [],
        commits: 0,
        firstSeenAt: r.firstSeenAt.toISOString(),
        lastSeenAt: r.lastSeenAt.toISOString(),
        commitSet: new Set(),
      };
      groups.set(r.hash!, g);
    }
    if (ACTIVE_SET.has(r.state)) g.active = true;
    if (SEVERITY_RANK[r.severity as CodeSeverity] > SEVERITY_RANK[g.severity]) g.severity = r.severity as CodeSeverity;
    if (!g.repos.includes(r.repo)) g.repos.push(r.repo);
    if (g.locations.length < 25) g.locations.push({ findingId: r.id, repo: r.repo, branch: r.branch, path: r.path, line: r.line, state: r.state as FindingState, history: !!r.meta.history });
    for (const c of info.commits ?? []) g.commitSet.add(c);
    if (r.firstSeenAt.toISOString() < g.firstSeenAt) g.firstSeenAt = r.firstSeenAt.toISOString();
    if (r.lastSeenAt.toISOString() > g.lastSeenAt) g.lastSeenAt = r.lastSeenAt.toISOString();
  }
  return [...groups.values()]
    .map(({ commitSet, ...g }) => ({ ...g, commits: commitSet.size }))
    .filter((g) => q.active === undefined || g.active === q.active)
    .sort((a, b) => Number(b.active) - Number(a.active) || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.lastSeenAt.localeCompare(a.lastSeenAt));
}

// ---------------------------------------------------------------- SARIF export

export async function findingsForSarif(ctx: Ctx, q: FindingFilter): Promise<{ items: SarifFindingInput[]; repo: RepoRow | null }> {
  const now = new Date();
  const list = await ctx.db
    .select({ f: F })
    .from(F)
    .innerJoin(R, eq(R.id, F.repoId))
    .where(findingWhere(q, now))
    .orderBy(...findingOrder('path'))
    .limit(10_000);
  const repo = q.repoId ? await getRepoRow(ctx.db, q.repoId) : null;
  return {
    repo,
    items: list.map(({ f }) => ({
      ruleId: f.ruleId,
      ruleName: f.ruleName,
      tool: f.tool,
      kind: f.kind as FindingKind,
      message: f.message,
      severity: f.severity as CodeSeverity,
      cwe: f.cwe,
      owasp: f.owasp,
      path: f.path,
      line: f.line,
      endLine: f.endLine,
      col: f.col,
      endCol: f.endCol,
      snippet: f.snippet,
      flow: f.flow as unknown as FlowStep[],
      fingerprint: f.fingerprint,
      state: f.state as FindingState,
      ignoreReason: f.ignoreReason,
      ignoreComment: f.ignoreComment,
      help: f.help,
      helpUri: f.helpUri,
      fix: f.fix,
      production: (f.production as ProductionContext | null) ?? null,
      priority: f.priority,
    })),
  };
}
