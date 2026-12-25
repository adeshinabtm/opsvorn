// Code findings for release gates: new findings of a commit by severity. The quality team's
// deploy gate consumes this through its CodeFindingsSource interface (bound by the integrator).
import { eq, or, sql } from 'drizzle-orm';
import { codesecRepos } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { CODE_SEVERITIES, type CodeSeverity, type FindingKind } from '../../shared/codesec';
import { gateFindings, latestScansForCommit, type GateFinding } from './gate';
import { normalizeRepoName, type RepoRow } from './store';

const R = codesecRepos;

export interface NewFindingsQuery {
  /** owner/name or a clone URL. */
  repo: string;
  commit: string;
  /** Compare with this commit's scans; defaults to each scan's own baseline. */
  baseCommit?: string | null;
  pr?: number | null;
}

export interface NewFinding {
  id: string;
  ruleId: string;
  severity: CodeSeverity;
  kind: FindingKind;
  title: string;
  path: string;
  line: number;
  reachable: boolean;
}

export interface NewFindings {
  repo: string;
  commit: string;
  /** Commit the diff was computed against (null: each scan's own baseline, or none). */
  baseCommit: string | null;
  /** pending while a scan of the commit is still queued or running. */
  status: 'complete' | 'pending' | 'failed';
  bySeverity: Record<CodeSeverity, number>;
  secrets: number;
  findings: NewFinding[];
}

function zero(): Record<CodeSeverity, number> {
  return Object.fromEntries(CODE_SEVERITIES.map((s) => [s, 0])) as Record<CodeSeverity, number>;
}

async function repoByName(ctx: Ctx, input: string): Promise<RepoRow | null> {
  const name = normalizeRepoName(input);
  if (!name) return null;
  const [repo] = await ctx.db.select().from(R).where(eq(R.name, name));
  return repo ?? null;
}

/** New findings of a commit by severity; null when the repository or the commit was never scanned. */
export async function listNewFindings(ctx: Ctx, q: NewFindingsQuery): Promise<NewFindings | null> {
  const repo = await repoByName(ctx, q.repo);
  const commit = q.commit.trim().toLowerCase();
  if (!repo || !commit) return null;
  let scans = await latestScansForCommit(ctx, repo.id, commit, q.pr);
  if (!scans.length && q.pr != null) scans = await latestScansForCommit(ctx, repo.id, commit);
  if (!scans.length) return null;
  const result: NewFindings = { repo: repo.name, commit, baseCommit: null, status: 'complete', bySeverity: zero(), secrets: 0, findings: [] };
  if (scans.some((s) => s.status === 'queued' || s.status === 'running')) return { ...result, status: 'pending' };
  if (scans.some((s) => s.status === 'failed')) result.status = 'failed';
  const done = scans.filter((s) => s.status === 'completed');
  const head = await gateFindings(
    ctx.db,
    done.map((s) => s.id),
  );
  let fresh: GateFinding[] = head.filter((f) => f.isNew);
  const baseCommit = q.baseCommit?.trim().toLowerCase();
  if (baseCommit && baseCommit !== commit) {
    const base = (await latestScansForCommit(ctx, repo.id, baseCommit)).filter((s) => s.status === 'completed');
    if (base.length) {
      const seen = new Set(
        (
          await gateFindings(
            ctx.db,
            base.map((s) => s.id),
          )
        ).map((f) => f.fingerprint),
      );
      fresh = head.filter((f) => !seen.has(f.fingerprint));
      result.baseCommit = baseCommit;
    }
  }
  for (const f of fresh) {
    result.bySeverity[f.severity]++;
    if (f.kind === 'secret') result.secrets++;
  }
  result.findings = fresh.map((f) => ({ id: f.id, ruleId: f.ruleId, severity: f.severity, kind: f.kind, title: f.title, path: f.path, line: f.line, reachable: f.reachable }));
  return result;
}

/** Structural twin of the quality gate's subject (only the fields used here). */
export interface CodeGateSubject {
  repo?: string | null;
  sha?: string | null;
  base?: string | null;
  pr?: number | null;
  service?: string | null;
}

/** Structural twin of the quality gate's FindingsSummary. */
export interface CodeFindingsSummary {
  counts: Partial<Record<'critical' | 'high' | 'medium' | 'low', number>>;
  items: string[];
  source: string;
}

/**
 * CodeFindingsSource implementation for release gates. Finds the repository by name, or by a
 * service mapped to it, and summarizes the commit's new findings; null means no data.
 */
export async function codeFindingsSummary(ctx: Ctx, q: CodeGateSubject): Promise<CodeFindingsSummary | null> {
  if (!q.sha) return null;
  let repo = q.repo ? normalizeRepoName(q.repo) : null;
  if (!repo && q.service) {
    const svc = JSON.stringify([q.service]);
    const [row] = await ctx.db
      .select({ name: R.name })
      .from(R)
      .where(or(sql`${R.services}::jsonb @> ${svc}::jsonb`, sql`${R.autoServices}::jsonb @> ${svc}::jsonb`))
      .limit(1);
    repo = row?.name ?? null;
  }
  if (!repo) return null;
  const res = await listNewFindings(ctx, { repo, commit: q.sha, baseCommit: q.base ?? null, pr: q.pr ?? null });
  if (!res || res.status === 'pending') return null;
  const counts: CodeFindingsSummary['counts'] = {};
  for (const s of ['critical', 'high', 'medium', 'low'] as const) if (res.bySeverity[s]) counts[s] = res.bySeverity[s];
  const items = res.findings.slice(0, 20).map((f) => `${f.severity.toUpperCase()} ${f.ruleId} ${f.path}:${f.line}${f.reachable ? ' (production)' : ''}`);
  if (res.status === 'failed') items.push('A scan of this commit failed; results may be incomplete');
  return { counts, items, source: 'Opsvorn code security' };
}

