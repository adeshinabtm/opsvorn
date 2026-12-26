// Evaluates one rule for a commit or a deployment, from what Opsvorn already knows about it.
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { monitors, qualityRules, slos, syntheticBatches, syntheticRuns } from '../db/schema';
import type { Ctx } from '../engine/context';
import { formatPercent, GATE_DEFAULTS, GATE_LIMITS, percentOf, type GateConfig, type GateRunState, type GateSubject } from '../shared/quality';
import { codeFindingsSummary } from '../security/code/source';
import { freezeServiceNames, releaseFreezes } from '../slo/freeze';
import { loadStatusRows } from '../slo/status';
import { repoKey } from '../telemetry/devtools/repo';
import { ciTestSummary, repoPathKey } from '../telemetry/devtools/sources';
import { listDeployments } from '../telemetry/insights/deployments';
import { patchCoverage } from './coverage';
import { baseOf, flagTotals, linesOfReport, reportOf } from './reports';

export type RuleRow = typeof qualityRules.$inferSelect;

export interface CheckContext {
  subject: GateSubject;
  startedAt: number;
  now: number;
  /** What was wrong already when the check began. */
  known?: GateRunState[string] | undefined;
}

export interface Verdict {
  outcome: 'passed' | 'failed' | 'no_data' | 'waiting';
  summary: string;
  items: string[];
  link: string | null;
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const noData = (summary: string): Verdict => ({ outcome: 'no_data', summary, items: [], link: null });
const verdict = (failed: boolean, summary: string, items: string[], link: string | null): Verdict => ({
  outcome: failed ? 'failed' : 'passed',
  summary,
  items: items.length > GATE_LIMITS.items ? [...items.slice(0, GATE_LIMITS.items - 1), `and ${items.length - GATE_LIMITS.items + 1} more`] : items,
  link,
});

const configOf = <K extends keyof GateConfig>(kind: K, rule: RuleRow): GateConfig[K] => ({ ...GATE_DEFAULTS[kind], ...(rule.config as object) });

async function tests(ctx: Ctx, c: GateConfig['tests'], s: GateSubject, now: number): Promise<Verdict> {
  const r = await ciTestSummary(ctx, { ...s, ignoreKnownFlaky: c.ignoreKnownFlaky }, now);
  if (!r) return noData('No test results for this commit');
  const counted = c.onlyNew ? r.newFailures.length : r.failed - r.knownFlakyFailures.length;
  const failed = counted > c.maxFailures;
  const flaky = c.maxNewFlaky !== null && r.newFlaky.length > c.maxNewFlaky;
  const parts = [r.failed ? `${count(r.failed, 'failure')} in ${count(r.total, 'test')}` : `${count(r.passed, 'test')} passed`];
  if (r.failed && c.onlyNew) parts.push(`${r.newFailures.length} of them new`);
  if (r.knownFlakyFailures.length) parts.push(`${r.knownFlakyFailures.length} known to be flaky`);
  if (r.newFlaky.length) parts.push(`${r.newFlaky.length} newly flaky`);
  return verdict(failed || flaky, parts.join(', '), [...(failed ? r.newFailures : []), ...(flaky ? r.newFlaky.map((n) => `${n} (flaky)`) : [])], '/ci?tab=tests');
}

async function coverage(ctx: Ctx, c: GateConfig['coverage'], s: GateSubject): Promise<Verdict> {
  const repo = s.repo && repoPathKey(s.repo);
  const report = repo && s.sha ? await reportOf(ctx, repo, s.sha) : null;
  const flagged = report && c.flag ? await flagTotals(ctx, report.id, c.flag) : null;
  if (!report || (c.flag && !flagged)) return noData(c.flag ? `No coverage with the flag ${c.flag} for this commit` : 'No coverage report for this commit');
  const total = percentOf(flagged ?? report);
  if (total === null) return noData('The coverage report has no lines');
  const problems: string[] = [];
  const parts = [`${formatPercent(total)} of all lines`];
  if (c.minTotal !== null && total < c.minTotal) problems.push(`${formatPercent(total)} of all lines, at least ${formatPercent(c.minTotal)} needed`);
  const base = c.maxDrop === null ? null : await baseOf(ctx, report);
  const before = base && percentOf(c.flag ? ((await flagTotals(ctx, base.id, c.flag)) ?? { lines: 0, covered: 0 }) : base);
  if (before != null) {
    const drop = before - total;
    if (Math.abs(drop) >= 0.05) parts.push(`${drop > 0 ? 'down' : 'up'} from ${formatPercent(before)}`);
    // Rounded, so that a drop shown as "1 point" passes a limit of one point.
    if (Math.round(drop * 100) / 100 > c.maxDrop!) problems.push(`Down from ${formatPercent(before)} at ${base!.sha.slice(0, 7)}, at most ${count(c.maxDrop!, 'point')} allowed`);
  }
  if (report.changes) {
    const lines = c.flag ? await linesOfReport(ctx, report.id, c.flag) : null;
    const patch = lines ? patchCoverage(lines, report.changes) : null;
    const totals = patch ?? (report.patchLines === null ? null : { lines: report.patchLines, covered: report.patchCovered ?? 0 });
    const changed = totals && percentOf(totals);
    if (totals && changed !== null) {
      parts.push(`${formatPercent(changed)} of ${count(totals.lines, 'changed line')}`);
      if (c.minPatch !== null && changed < c.minPatch) {
        problems.push(`${formatPercent(changed)} of the changed lines, at least ${formatPercent(c.minPatch)} needed`);
        const files = patch ?? patchCoverage((await linesOfReport(ctx, report.id)) ?? [], report.changes);
        for (const f of files.files.filter((x) => x.covered < x.lines)) problems.push(`${f.path}: lines ${f.missed.map(([a, b]) => (a === b ? a : `${a}–${b}`)).join(', ')}`.slice(0, 300));
      }
    }
  }
  return verdict(problems.length > 0, parts.join(', '), problems, `/quality/coverage/${report.id}`);
}

async function codeSecurity(ctx: Ctx, c: GateConfig['code_security'], s: GateSubject): Promise<Verdict> {
  const r = await codeFindingsSummary(ctx, s);
  if (!r) return noData('No finished code scan of this commit');
  const counted = c.severities.filter((x) => r.counts[x]);
  const summary = counted.length ? `New findings: ${counted.map((x) => `${r.counts[x]} ${x}`).join(', ')}` : `No new ${c.severities.join(' or ')} findings`;
  const shown = new Set(c.severities.map((x) => x.toUpperCase()));
  return verdict(counted.length > 0, summary, counted.length ? r.items.filter((i) => shown.has(i.split(' ')[0]!) || i.startsWith('A scan')) : [], '/code-security/findings');
}

/** The newest run of every suite that CI started for this commit. */
async function synthetics(ctx: Ctx, s: GateSubject): Promise<Verdict> {
  if (!s.sha) return noData('No commit given');
  const batches = await ctx.db
    .select()
    .from(syntheticBatches)
    .where(sql`starts_with(${syntheticBatches.metadata}->>'commit', ${s.sha})`)
    .orderBy(desc(syntheticBatches.createdAt))
    .limit(50);
  const repo = s.repo && repoPathKey(s.repo);
  const newest = new Map<string, (typeof batches)[number]>();
  for (const b of batches) {
    const own = repoKey(b.metadata.repository) ?? repoPathKey(b.metadata.repository ?? null);
    if (b.status === 'cancelled' || (repo && own && own !== repo)) continue;
    const key = b.suiteId ?? b.suiteName ?? '';
    if (!newest.has(key)) newest.set(key, b);
  }
  const list = [...newest.values()];
  if (!list.length) return noData('No synthetic tests ran for this commit');
  const link = list.length === 1 ? `/synthetics/ci/${list[0]!.id}` : '/synthetics/ci';
  const runs = await ctx.db
    .select({ name: syntheticRuns.testName, status: syntheticRuns.status, blocking: syntheticRuns.blocking, message: syntheticRuns.message })
    .from(syntheticRuns)
    .where(inArray(syntheticRuns.batchId, list.map((b) => b.id)));
  if (list.some((b) => b.status === 'running')) return { outcome: 'waiting', summary: `${count(runs.length, 'synthetic test')} still running`, items: [], link };
  const bad = runs.filter((r) => r.blocking && (r.status === 'failed' || r.status === 'error'));
  const summary = bad.length ? `${bad.length} of ${count(runs.length, 'synthetic test')} failed` : `${count(runs.length, 'synthetic test')} passed`;
  return verdict(bad.length > 0, summary, bad.map((r) => `${r.name}${r.message ? `: ${r.message}` : ''}`.slice(0, 300)), link);
}

async function version(ctx: Ctx, c: GateConfig['version'], s: GateSubject, check: CheckContext): Promise<Verdict> {
  if (!s.service || !s.version) return noData('The deployment has no service or version');
  const { versions } = await listDeployments(ctx, { service: s.service, env: s.env, from: check.startedAt - 24 * 3_600_000, to: check.now, now: check.now });
  const v = versions.find((x) => x.version === s.version);
  if (!v) return noData(`No traces of version ${s.version} yet`);
  const link = `/apm/services/${encodeURIComponent(s.service)}?tab=deployments${s.env ? `&env=${encodeURIComponent(s.env)}` : ''}`;
  if (!v.previous) return { ...noData('The first version seen in traces, nothing to compare it with'), link };
  if (v.verdict === 'insufficient_data') return { ...noData(`Too few requests to compare ${s.version} with ${v.previous}`), link };
  const slow = /\bp95\b/;
  const reasons = v.reasons.filter((r) => (slow.test(r) ? c.latency : c.errors));
  const summary = reasons.length ? `${s.version} is worse than ${v.previous}` : `${s.version} is as good as ${v.previous}`;
  return verdict(reasons.length > 0, summary, reasons, link);
}

const containsTag = (column: SQL | typeof monitors.tags, tags: string[]) => sql`${column}::jsonb ?| array[${sql.join(tags.map((t) => sql`${t}`), sql`, `)}]`;

/** The monitors a rule means: the chosen ones, else the ones of the service. */
export async function monitorsOf(ctx: Ctx, c: GateConfig['monitors'], s: GateSubject) {
  const picked: SQL[] = [];
  if (c.monitorIds.length) picked.push(inArray(monitors.id, c.monitorIds));
  if (c.tags.length) picked.push(containsTag(monitors.tags, c.tags));
  if (!picked.length && s.service) picked.push(containsTag(monitors.tags, [`service:${s.service}`]));
  if (!picked.length) return [];
  const list = await ctx.db
    .select({ id: monitors.id, name: monitors.name, status: monitors.status, message: monitors.lastMessage })
    .from(monitors)
    .where(and(eq(monitors.enabled, true), sql`(${sql.join(picked, sql` or `)})`))
    .orderBy(monitors.name)
    .limit(500);
  return list.map((m) => ({ ...m, alerting: m.status === 'down' || (c.includeDegraded && m.status === 'degraded') }));
}

async function monitorRule(ctx: Ctx, c: GateConfig['monitors'], check: CheckContext): Promise<Verdict> {
  const list = await monitorsOf(ctx, c, check.subject);
  if (!list.length) return noData(check.subject.service ? `No monitor has the tag service:${check.subject.service}` : 'The rule names no monitors');
  const before = new Set(check.known?.alerting ?? []);
  const bad = list.filter((m) => m.alerting && !before.has(m.id));
  const old = list.filter((m) => m.alerting && before.has(m.id)).length;
  const summary = bad.length
    ? `${bad.length} of ${count(list.length, 'monitor')} ${bad.length === 1 ? 'is' : 'are'} alerting`
    : old
      ? `No new alert; ${old} of ${count(list.length, 'monitor')} ${old === 1 ? 'was' : 'were'} alerting before the deployment`
      : `${count(list.length, 'monitor')} fine`;
  return verdict(bad.length > 0, summary, bad.map((m) => `${m.name}${m.message ? `: ${m.message}` : ''}`.slice(0, 300)), bad.length === 1 ? `/monitors/${bad[0]!.id}` : '/monitors');
}

async function budget(ctx: Ctx, c: GateConfig['slo'], s: GateSubject, now: number): Promise<Verdict> {
  const all = await ctx.db.select().from(slos).where(eq(slos.enabled, true));
  const service = s.service?.trim().toLowerCase();
  const list: typeof all = [];
  for (const o of all) {
    if (c.sloIds.length ? c.sloIds.includes(o.id) : service && (await freezeServiceNames(ctx, o.serviceId, o.tags)).includes(service)) list.push(o);
  }
  const freezes = s.service ? await releaseFreezes(ctx, s.service, now) : [];
  const problems = freezes.map((f) => `Releases of ${s.service} are frozen${f.reason ? `: ${f.reason}` : ''}`);
  if (!list.length && !problems.length) return noData(s.service ? `No SLO belongs to ${s.service}` : 'The rule names no SLOs');
  const status = await loadStatusRows(ctx, list.map((o) => o.id));
  let measured = 0;
  let low = 0;
  let lowest = Infinity;
  for (const o of list) {
    const left = (status.get(o.id) ?? []).flatMap((r) => (r.budgetRemaining === null ? [] : [r.budgetRemaining * 100]));
    if (!left.length) continue;
    measured++;
    const worst = Math.min(...left);
    lowest = Math.min(lowest, worst);
    if (worst <= 0 || worst < c.minBudget) {
      low++;
      problems.push(`${o.name}: ${worst <= 0 ? 'no error budget left' : `${formatPercent(worst)} of the error budget left, at least ${formatPercent(c.minBudget)} needed`}`);
    }
  }
  if (!measured && !problems.length) return noData(`${count(list.length, 'SLO')} without data yet`);
  const summary = freezes.length ? 'Releases are frozen' : low ? `${low} of ${count(measured, 'SLO')} ${low === 1 ? 'is' : 'are'} short of error budget` : `${formatPercent(lowest)} of the error budget left${measured > 1 ? ' or more' : ''}`;
  return verdict(problems.length > 0, summary, problems, list.length === 1 ? `/slos/${list[0]!.id}` : '/slos');
}

export async function evaluateRule(ctx: Ctx, rule: RuleRow, check: CheckContext): Promise<Verdict> {
  const s = check.subject;
  switch (rule.kind) {
    case 'tests':
      return tests(ctx, configOf('tests', rule), s, check.now);
    case 'coverage':
      return coverage(ctx, configOf('coverage', rule), s);
    case 'code_security':
      return codeSecurity(ctx, configOf('code_security', rule), s);
    case 'synthetics':
      return synthetics(ctx, s);
    case 'version':
      return version(ctx, configOf('version', rule), s, check);
    case 'monitors':
      return monitorRule(ctx, configOf('monitors', rule), check);
    case 'slo':
      return budget(ctx, configOf('slo', rule), s, check.now);
  }
}
