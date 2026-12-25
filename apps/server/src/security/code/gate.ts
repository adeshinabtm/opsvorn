// The CI gate: evaluates a scan (or every tool's latest scan of a commit) against the gate policy
// and renders a GitHub check-run payload with annotations and a pull request comment.
import { and, desc, eq, inArray } from 'drizzle-orm';
import { codesecFindings, codesecRepos, codesecScanFindings, codesecScans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import {
  CODE_SEVERITIES,
  SEVERITY_RANK,
  cweName,
  type CodeScanCounts,
  type CodeSeverity,
  type FindingKind,
  type GatePolicy,
  type GateResult,
  type GateViolation,
  type GitHubCheckRun,
} from '../../shared/codesec';
import { getCodeSecSettings } from './settings';
import { normalizeRepoName, type ScanRow } from './store';

const F = codesecFindings;
const S = codesecScans;
const SF = codesecScanFindings;
const R = codesecRepos;
export const CHECK_NAME = 'Opsvorn Code Security';
const MAX_ANNOTATIONS = 50;
const COMMENT_ROWS = 25;

const SEVERITY_LABEL: Record<CodeSeverity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };

export interface GateFinding {
  id: string;
  fingerprint: string;
  ruleId: string;
  severity: CodeSeverity;
  kind: FindingKind;
  title: string;
  message: string;
  cwe: string[];
  path: string;
  line: number;
  endLine: number;
  reachable: boolean;
  requestsPerDay: number | null;
  isNew: boolean;
}

function zero(): Record<CodeSeverity, number> {
  return Object.fromEntries(CODE_SEVERITIES.map((s) => [s, 0])) as Record<CodeSeverity, number>;
}

function link(ctx: Ctx, id: string): string {
  return `${ctx.config.baseUrl.replace(/\/$/, '')}/code-security/findings/${id}`;
}

function list(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Merges a partial policy into the configured one. */
export function mergePolicy(base: GatePolicy, patch?: Partial<GatePolicy> | null): GatePolicy {
  if (!patch) return base;
  return {
    failOn: Array.isArray(patch.failOn) ? patch.failOn.filter((s) => CODE_SEVERITIES.includes(s)) : base.failOn,
    failOnSecrets: typeof patch.failOnSecrets === 'boolean' ? patch.failOnSecrets : base.failOnSecrets,
    onlyNew: typeof patch.onlyNew === 'boolean' ? patch.onlyNew : base.onlyNew,
    productionOnly: typeof patch.productionOnly === 'boolean' ? patch.productionOnly : base.productionOnly,
  };
}

function policyText(p: GatePolicy): string {
  const scope = p.onlyNew ? 'new ' : '';
  const severities = [...p.failOn].sort((a, b) => SEVERITY_RANK[b] - SEVERITY_RANK[a]);
  const parts: string[] = [];
  if (severities.length) parts.push(`${scope}${list(severities)} findings${p.productionOnly ? ' in production-reachable code' : ''}`);
  if (p.failOnSecrets) parts.push(`${scope}secrets`);
  return parts.length ? `fails on ${list(parts)}` : 'the gate never fails';
}

/** Whether a finding breaks the policy (secrets: failOnSecrets, wherever they are). */
export function violates(f: Pick<GateFinding, 'kind' | 'severity' | 'reachable' | 'isNew'>, p: GatePolicy): boolean {
  if (p.onlyNew && !f.isNew) return false;
  if (f.kind === 'secret') return p.failOnSecrets;
  if (p.productionOnly && !f.reachable) return false;
  return p.failOn.includes(f.severity);
}

/** What the scans reported, one entry per finding, without suppressed or ignored findings. */
export async function gateFindings(db: Ctx['db'], scanIds: string[]): Promise<GateFinding[]> {
  if (!scanIds.length) return [];
  const rows = await db
    .select({
      id: F.id,
      fingerprint: F.fingerprint,
      ruleId: F.ruleId,
      severity: F.severity,
      kind: F.kind,
      title: F.title,
      message: F.message,
      cwe: F.cwe,
      path: F.path,
      line: F.line,
      endLine: F.endLine,
      reachable: F.reachable,
      production: F.production,
      state: F.state,
      isNew: SF.isNew,
      suppressed: SF.suppressed,
    })
    .from(SF)
    .innerJoin(F, eq(F.id, SF.findingId))
    .where(inArray(SF.scanId, scanIds));
  const byFp = new Map<string, GateFinding>();
  for (const r of rows) {
    // Triage after the scan still counts: a finding ignored since then no longer blocks.
    if (r.suppressed || r.state === 'ignored') continue;
    const rpd = (r.production as { requestsPerDay?: number } | null)?.requestsPerDay;
    const f: GateFinding = {
      id: r.id,
      fingerprint: r.fingerprint,
      ruleId: r.ruleId,
      severity: r.severity as CodeSeverity,
      kind: r.kind as FindingKind,
      title: r.title,
      message: r.message,
      cwe: r.cwe,
      path: r.path,
      line: r.line,
      endLine: r.endLine,
      reachable: r.reachable,
      requestsPerDay: typeof rpd === 'number' ? rpd : null,
      isNew: r.isNew,
    };
    const prev = byFp.get(`${f.ruleId}\0${f.fingerprint}`);
    if (!prev || (f.isNew && !prev.isNew)) byFp.set(`${f.ruleId}\0${f.fingerprint}`, f);
  }
  return [...byFp.values()].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || Number(b.reachable) - Number(a.reachable) || a.path.localeCompare(b.path) || a.line - b.line);
}

function toViolation(f: GateFinding): GateViolation {
  return { id: f.id, fingerprint: f.fingerprint, ruleId: f.ruleId, severity: f.severity, kind: f.kind, title: f.title, path: f.path, line: f.line, reachable: f.reachable };
}

function md(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

interface Subject {
  repo: string;
  commit: string | null;
  pr: number | null;
  scanId: string | null;
  baseline: GateResult['baseline'];
}

function pendingResult(subject: Subject, policy: GatePolicy, summary: string, failed = false): GateResult {
  const conclusion = failed ? 'failure' : 'neutral';
  const checkRun: GitHubCheckRun = {
    name: CHECK_NAME,
    head_sha: subject.commit ?? '',
    status: 'completed',
    conclusion,
    output: { title: summary, summary, text: '', annotations: [] },
  };
  return {
    status: failed ? 'failed' : 'pending',
    conclusion,
    summary,
    ...subject,
    policy,
    counts: { new: zero(), newSecrets: 0, fixed: 0, total: 0 },
    violations: [],
    checkRun,
    comment: `### ${CHECK_NAME}: ${failed ? 'failed' : 'pending'}\n\n${summary}\n`,
    evaluatedAt: new Date().toISOString(),
  };
}

function render(ctx: Ctx, subject: Subject, policy: GatePolicy, findings: GateFinding[], fixed: number): GateResult {
  const considered = policy.onlyNew ? findings.filter((f) => f.isNew) : findings;
  const violations = considered.filter((f) => violates(f, policy));
  const counts = { new: zero(), newSecrets: 0, fixed, total: findings.length };
  for (const f of findings) {
    if (!f.isNew) continue;
    counts.new[f.severity]++;
    if (f.kind === 'secret') counts.newSecrets++;
  }
  const failed = violations.length > 0;
  const scope = policy.onlyNew ? 'new ' : '';
  const blocking: string[] = [];
  for (const s of CODE_SEVERITIES) {
    const n = violations.filter((v) => v.kind !== 'secret' && v.severity === s).length;
    if (n) blocking.push(`${n} ${scope}${s}`);
  }
  const secretViolations = violations.filter((v) => v.kind === 'secret').length;
  let summary: string;
  if (failed) {
    const sast = blocking.length ? `${list(blocking)} finding${violations.length - secretViolations === 1 ? '' : 's'}` : '';
    const secrets = secretViolations ? `${secretViolations} ${scope}secret${secretViolations === 1 ? '' : 's'}` : '';
    summary = `Failed: ${list([sast, secrets].filter(Boolean))}`;
  } else {
    const below = considered.length;
    summary = below ? `Passed: ${plural(below, `${scope}finding`)} below the gate` : `Passed: no ${scope}findings`;
  }
  if (fixed) summary += `; ${fixed} fixed`;

  const annotated = [...violations, ...considered.filter((f) => !violations.includes(f))].slice(0, MAX_ANNOTATIONS);
  const annotations: GitHubCheckRun['output']['annotations'] = annotated.map((f) => {
    const level = violations.includes(f) ? 'failure' : SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium ? 'warning' : 'notice';
    const where = f.reachable ? (f.requestsPerDay ? ` Seen in production (${Math.round(f.requestsPerDay)} requests per day).` : ' Seen in production.') : '';
    return {
      path: f.path,
      start_line: f.line,
      end_line: Math.max(f.line, f.endLine),
      annotation_level: level,
      title: `${SEVERITY_LABEL[f.severity]}: ${f.title}`.slice(0, 255),
      message: `${f.message}${where}`.slice(0, 64_000),
      raw_details: `${f.ruleId}${f.cwe.length ? ` (${f.cwe.join(', ')})` : ''}\n${link(ctx, f.id)}`,
    };
  });

  const baselineText = subject.baseline
    ? `Compared with ${subject.baseline.branch}${subject.baseline.commit ? ` at ${subject.baseline.commit.slice(0, 12)}` : ''}.`
    : 'No earlier scan to compare with, so every finding counts as new.';
  const rows = (policy.onlyNew ? violations.concat(considered.filter((f) => !violations.includes(f))) : annotated).slice(0, COMMENT_ROWS);
  const lines = [`### ${CHECK_NAME}: ${failed ? 'failed' : 'passed'}`, '', summary + '.', ''];
  if (rows.length) {
    lines.push('| Severity | Finding | Location | Blocks |', '| --- | --- | --- | --- |');
    for (const f of rows) {
      const cwe = f.cwe[0] ? ` (${f.cwe[0]}: ${cweName(f.cwe[0])})` : '';
      const prod = f.reachable ? ', seen in production' : '';
      lines.push(`| ${SEVERITY_LABEL[f.severity]} | [${md(f.title)}](${link(ctx, f.id)})${md(cwe)}${prod} | \`${md(f.path)}:${f.line}\` | ${violations.includes(f) ? 'yes' : 'no'} |`);
    }
    const more = considered.length - rows.length;
    if (more > 0) lines.push('', `${plural(more, 'more finding')} in Opsvorn.`);
    lines.push('');
  }
  lines.push(`Policy: ${policyText(policy)}. ${baselineText}`);
  const comment = lines.join('\n') + '\n';
  const text = rows.map((f) => `- ${SEVERITY_LABEL[f.severity]} ${f.ruleId} ${f.path}:${f.line}: ${f.title}`).join('\n');
  const conclusion = failed ? 'failure' : 'success';
  return {
    status: failed ? 'failed' : 'passed',
    conclusion,
    summary,
    ...subject,
    policy,
    counts,
    violations: violations.map(toViolation),
    checkRun: {
      name: CHECK_NAME,
      head_sha: subject.commit ?? '',
      status: 'completed',
      conclusion,
      output: { title: summary.slice(0, 255), summary: `${summary}. Policy: ${policyText(policy)}. ${baselineText}`, text, annotations },
    },
    comment,
    evaluatedAt: new Date().toISOString(),
  };
}

function baselineOf(scan: ScanRow): GateResult['baseline'] {
  const b = (scan.stats as { baseline?: GateResult['baseline'] }).baseline;
  return b && typeof b === 'object' && typeof b.scanId === 'string' ? b : null;
}

async function evaluate(ctx: Ctx, repo: string, scans: ScanRow[], policy: GatePolicy, subject?: Partial<Subject>): Promise<GateResult> {
  const primary = scans.find((s) => s.tool === 'opsvorn') ?? scans[0]!;
  const base: Subject = { repo, commit: primary.commit, pr: primary.pr, scanId: primary.id, baseline: baselineOf(primary), ...subject };
  if (scans.some((s) => s.status === 'queued' || s.status === 'running')) return pendingResult(base, policy, 'Scan in progress');
  const failedScan = scans.find((s) => s.status === 'failed');
  if (failedScan) return pendingResult(base, policy, `Scan failed: ${failedScan.error ?? 'unknown error'}`, true);
  const findings = await gateFindings(
    ctx.db,
    scans.map((s) => s.id),
  );
  const fixed = scans.reduce((n, s) => n + Number((s.counts as Partial<CodeScanCounts>).fixed ?? 0), 0);
  return render(ctx, base, policy, findings, fixed);
}

/** Evaluates one scan and stores the result on it. */
export async function evaluateGate(ctx: Ctx, scanId: string, patch?: Partial<GatePolicy> | null): Promise<GateResult> {
  const [row] = await ctx.db.select({ s: S, repo: R.name }).from(S).innerJoin(R, eq(R.id, S.repoId)).where(eq(S.id, scanId));
  if (!row) throw notFound('Scan');
  const policy = mergePolicy((await getCodeSecSettings(ctx)).gate, patch);
  const result = await evaluate(ctx, row.repo, [row.s], policy);
  if ((row.s.status === 'completed' || row.s.status === 'failed') && !patch) await ctx.db.update(S).set({ gate: result as unknown as Record<string, unknown> }).where(eq(S.id, scanId));
  return result;
}

/** The combined gate of specific scans (an upload without a commit). */
export async function gateForScans(ctx: Ctx, scanIds: string[], patch?: Partial<GatePolicy> | null): Promise<GateResult> {
  if (!scanIds.length) throw notFound('Scan');
  const rows = await ctx.db.select({ s: S, repo: R.name }).from(S).innerJoin(R, eq(R.id, S.repoId)).where(inArray(S.id, scanIds));
  if (!rows.length) throw notFound('Scan');
  const policy = mergePolicy((await getCodeSecSettings(ctx)).gate, patch);
  return evaluate(
    ctx,
    rows[0]!.repo,
    rows.map((r) => r.s),
    policy,
  );
}

/** Latest scan of each tool for a commit (optionally of one pull request). */
export async function latestScansForCommit(ctx: Ctx, repoId: string, commit: string, pr?: number | null): Promise<ScanRow[]> {
  const rows = await ctx.db
    .select()
    .from(S)
    .where(and(eq(S.repoId, repoId), eq(S.commit, commit), pr != null ? eq(S.pr, pr) : undefined))
    .orderBy(desc(S.createdAt));
  const byTool = new Map<string, ScanRow>();
  for (const r of rows) if (!byTool.has(r.tool)) byTool.set(r.tool, r);
  return [...byTool.values()];
}

/** The gate of a commit across every tool's latest scan of it. */
export async function gateForCommit(ctx: Ctx, q: { repo: string; commit: string; pr?: number | null; policy?: Partial<GatePolicy> | null }): Promise<GateResult> {
  const name = normalizeRepoName(q.repo) ?? q.repo;
  const policy = mergePolicy((await getCodeSecSettings(ctx)).gate, q.policy);
  const subject: Subject = { repo: name, commit: q.commit, pr: q.pr ?? null, scanId: null, baseline: null };
  const [repo] = await ctx.db.select({ id: R.id, name: R.name }).from(R).where(eq(R.name, name));
  if (!repo) return pendingResult(subject, policy, 'Repository not scanned yet');
  let scans = await latestScansForCommit(ctx, repo.id, q.commit, q.pr);
  if (!scans.length && q.pr != null) scans = await latestScansForCommit(ctx, repo.id, q.commit);
  if (!scans.length) return pendingResult(subject, policy, 'Commit not scanned yet');
  return evaluate(ctx, repo.name, scans, policy, { pr: q.pr ?? scans[0]!.pr });
}
