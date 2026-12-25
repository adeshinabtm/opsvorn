// Compliance and posture scores.
//
// Scores are resource based, like the "resources passing" figure of commercial CSPM tools: a resource
// is evaluated for a framework when at least one enabled rule mapped to the framework was evaluated on
// it, and it complies when none of those rules has an open, unmuted failing finding of low severity or
// above on it. Score = 100 × compliant resources / evaluated resources. Info findings and muted
// (accepted) findings never count against a resource. The overall posture score is the same formula
// over every enabled rule. Controls pass, fail or have no data depending on the rules mapped to them.
import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { postureAccounts, postureFindings, postureResources, postureTrend } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { rows } from '../../api/helpers';
import {
  FRAMEWORKS,
  POSTURE_SEVERITIES,
  SEVERITY_RANK,
  PROVIDER_LABELS,
  type ComplianceControl,
  type ComplianceFrameworkDetail,
  type ComplianceFrameworkSummary,
  type FrameworkId,
  type PostureProvider,
  type PostureSeverity,
} from '../../shared/posture';
import { compareControls, controlTitle } from './frameworks';
import type { Catalog } from './rules';
import type { RuleDef } from './types';
import { round1, utcDay } from './util';

/** One current evaluation (a pass, or an unresolved failure) of an enabled or disabled rule on a live resource. */
export interface EvalRow {
  ruleId: string;
  resourceId: string;
  accountId: string;
  provider: string;
  status: 'pass' | 'fail';
  muted: boolean;
  severity: PostureSeverity;
}

const asSeverity = (s: string): PostureSeverity => ((POSTURE_SEVERITIES as readonly string[]).includes(s) ? (s as PostureSeverity) : 'medium');

export async function loadEvalRows(ctx: Ctx): Promise<EvalRow[]> {
  const res = await ctx.db.execute(sql`
    select f.rule_id as "ruleId", f.resource_id as "resourceId", f.account_id as "accountId", f.provider, f.status,
           (f.muted_at is not null) as muted, f.severity
    from posture_findings f
    join posture_resources r on r.id = f.resource_id
    join posture_accounts a on a.id = f.account_id
    where r.deleted_at is null and a.enabled = true and (f.status = 'pass' or f.resolved_at is null)`);
  return rows<{ ruleId: string; resourceId: string; accountId: string; provider: string; status: string; muted: boolean; severity: string }>(res).map((r) => ({
    ...r,
    status: r.status === 'fail' ? 'fail' : 'pass',
    muted: r.muted === true || (r.muted as unknown) === 't',
    severity: asSeverity(r.severity),
  }));
}

/** An open failure that counts against compliance. */
export const counts = (r: EvalRow): boolean => r.status === 'fail' && !r.muted && SEVERITY_RANK[r.severity] >= SEVERITY_RANK.low;

export interface ResourceScore {
  score: number | null;
  pass: number;
  fail: number;
}

/** Resource-based score over the evaluations of the given rules. */
export function resourceScore(list: EvalRow[], ruleOk: (ruleId: string) => boolean): ResourceScore {
  const evaluated = new Set<string>();
  const failing = new Set<string>();
  for (const r of list) {
    if (!ruleOk(r.ruleId)) continue;
    evaluated.add(r.resourceId);
    if (counts(r)) failing.add(r.resourceId);
  }
  const pass = evaluated.size - failing.size;
  return { score: evaluated.size ? round1((100 * pass) / evaluated.size) : null, pass, fail: failing.size };
}

const enabledIds = (catalog: Catalog): Set<string> => new Set(catalog.rules.filter((r) => r.enabled !== false).map((r) => r.id));

/** The overall posture score (every enabled rule). */
export function postureScore(list: EvalRow[], catalog: Catalog): ResourceScore {
  const ids = enabledIds(catalog);
  return resourceScore(list, (id) => ids.has(id));
}

function frameworkRules(catalog: Catalog, fw: FrameworkId): RuleDef[] {
  return catalog.rules.filter((r) => r.enabled !== false && (r.frameworks[fw]?.length ?? 0) > 0);
}

interface RuleCounts {
  pass: number;
  fail: number;
  muted: number;
  counting: number;
}

function ruleCounts(list: EvalRow[]): Map<string, RuleCounts> {
  const out = new Map<string, RuleCounts>();
  for (const r of list) {
    const c = out.get(r.ruleId) ?? { pass: 0, fail: 0, muted: 0, counting: 0 };
    if (r.status === 'pass') c.pass++;
    else if (r.muted) c.muted++;
    else c.fail++;
    if (counts(r)) c.counting++;
    out.set(r.ruleId, c);
  }
  return out;
}

export interface FrameworkComputation {
  summary: ComplianceFrameworkSummary;
  controls: ComplianceControl[];
}

export function computeFramework(list: EvalRow[], catalog: Catalog, fw: FrameworkId, perRule = ruleCounts(list)): FrameworkComputation {
  const info = FRAMEWORKS.find((f) => f.id === fw)!;
  const rules = frameworkRules(catalog, fw);
  const ids = new Set(rules.map((r) => r.id));
  const score = resourceScore(list, (id) => ids.has(id));
  const controlRules = new Map<string, RuleDef[]>();
  for (const r of rules) for (const c of r.frameworks[fw] ?? []) controlRules.set(c, [...(controlRules.get(c) ?? []), r]);
  const controls: ComplianceControl[] = [...controlRules.keys()].sort(compareControls).map((id) => {
    const mapped = controlRules.get(id)!;
    let evaluated = false;
    let failed = false;
    const ruleRows = mapped.map((r) => {
      const c = perRule.get(r.id) ?? { pass: 0, fail: 0, muted: 0, counting: 0 };
      if (c.pass + c.fail + c.muted > 0) evaluated = true;
      if (c.counting > 0) failed = true;
      return { id: r.id, title: r.title, severity: r.severity, provider: r.provider, pass: c.pass, fail: c.fail, muted: c.muted };
    });
    return { id, title: controlTitle(fw, id), status: failed ? 'fail' : evaluated ? 'pass' : 'no-data', rules: ruleRows };
  });
  let pass = 0;
  let fail = 0;
  for (const id of ids) {
    const c = perRule.get(id);
    if (!c) continue;
    pass += c.pass;
    fail += c.fail;
  }
  return {
    summary: {
      id: info.id,
      name: info.name,
      short: info.short,
      version: info.version,
      description: info.description,
      score: score.score,
      resources: { pass: score.pass, fail: score.fail },
      controls: {
        passed: controls.filter((c) => c.status === 'pass').length,
        failed: controls.filter((c) => c.status === 'fail').length,
        noData: controls.filter((c) => c.status === 'no-data').length,
        total: controls.length,
      },
      evaluations: { pass, fail },
    },
    controls,
  };
}

export function frameworkSummaries(list: EvalRow[], catalog: Catalog): ComplianceFrameworkSummary[] {
  const perRule = ruleCounts(list);
  return FRAMEWORKS.map((f) => computeFramework(list, catalog, f.id, perRule).summary);
}

/** Open (unmuted) failures by severity, over enabled rules. */
export function openBySeverity(list: EvalRow[], catalog: Catalog): Record<PostureSeverity, number> {
  const ids = enabledIds(catalog);
  const out: Record<PostureSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const r of list) if (r.status === 'fail' && !r.muted && ids.has(r.ruleId)) out[r.severity]++;
  return out;
}

/** Stores today's score, open counts and framework scores (one row per UTC day). */
export async function recordTrend(ctx: Ctx, catalog: Catalog, now = Date.now(), list?: EvalRow[]): Promise<void> {
  const data = list ?? (await loadEvalRows(ctx));
  const overall = postureScore(data, catalog);
  const open = openBySeverity(data, catalog);
  const frameworks: Record<string, number | null> = {};
  for (const s of frameworkSummaries(data, catalog)) frameworks[s.id] = s.score;
  const values = { day: utcDay(now), score: overall.score, ...open, frameworks, updatedAt: new Date(now) };
  await ctx.db
    .insert(postureTrend)
    .values(values)
    .onConflictDoUpdate({
      target: postureTrend.day,
      set: { score: values.score, critical: open.critical, high: open.high, medium: open.medium, low: open.low, info: open.info, frameworks, updatedAt: values.updatedAt },
    });
}

const DAY = 86_400_000;

/** A framework's score, controls and score history (90 days). */
export async function complianceDetail(ctx: Ctx, catalog: Catalog, fw: FrameworkId, now = Date.now()): Promise<ComplianceFrameworkDetail> {
  const [list, trend] = await Promise.all([
    loadEvalRows(ctx),
    ctx.db
      .select({ day: postureTrend.day, frameworks: postureTrend.frameworks })
      .from(postureTrend)
      .where(gte(postureTrend.day, utcDay(now - 90 * DAY)))
      .orderBy(asc(postureTrend.day)),
  ]);
  const { summary, controls } = computeFramework(list, catalog, fw);
  return { framework: summary, controls, trend: trend.map((t) => ({ day: t.day, score: t.frameworks?.[fw] ?? null })) };
}

const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const REPORT_FAILING_PER_RULE = 10;

/**
 * A self-contained, printable HTML compliance report (print to PDF from the browser): the score,
 * every control with its rules, and up to ten failing resources per failing rule.
 */
export async function complianceReportHtml(ctx: Ctx, catalog: Catalog, fw: FrameworkId, now = Date.now()): Promise<string> {
  const { framework, controls, trend } = await complianceDetail(ctx, catalog, fw, now);
  const failingRuleIds = [...new Set(controls.flatMap((c) => c.rules.filter((r) => r.fail > 0).map((r) => r.id)))];
  const failing = failingRuleIds.length
    ? await ctx.db
        .select({
          ruleId: postureFindings.ruleId,
          name: postureResources.name,
          resourceId: postureResources.resourceId,
          region: postureResources.region,
          accountName: postureAccounts.name,
          severity: postureFindings.severity,
          failingSince: postureFindings.failingSince,
        })
        .from(postureFindings)
        .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
        .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
        .where(
          and(
            inArray(postureFindings.ruleId, failingRuleIds),
            eq(postureFindings.status, 'fail'),
            isNull(postureFindings.resolvedAt),
            isNull(postureFindings.mutedAt),
            isNull(postureResources.deletedAt),
            eq(postureAccounts.enabled, true),
          ),
        )
        .orderBy(desc(postureFindings.riskScore), asc(postureResources.name))
    : [];
  const byRule = new Map<string, typeof failing>();
  for (const f of failing) byRule.set(f.ruleId, [...(byRule.get(f.ruleId) ?? []), f]);

  const generated = new Date(now).toISOString().replace('T', ' ').slice(0, 16);
  const first = trend.find((t) => t.score !== null);
  const statusLabel = { pass: 'Pass', fail: 'Fail', 'no-data': 'No data' } as const;
  const controlRows = controls
    .map((c) => {
      const rules = c.rules
        .map((r) => {
          const resources = (byRule.get(r.id) ?? []).slice(0, REPORT_FAILING_PER_RULE);
          const more = (byRule.get(r.id)?.length ?? 0) - resources.length;
          const list = resources.length
            ? `<ul class="res">${resources
                .map(
                  (x) =>
                    `<li><b>${esc(x.name)}</b> <span class="muted">${esc(x.accountName)}${x.region ? ` · ${esc(x.region)}` : ''} · ${esc(x.severity)}${x.failingSince ? ` · since ${esc(x.failingSince.toISOString().slice(0, 10))}` : ''}</span><br><code>${esc(x.resourceId)}</code></li>`,
                )
                .join('')}${more > 0 ? `<li class="muted">and ${more} more</li>` : ''}</ul>`
            : '';
          return `<tr><td><code>${esc(r.id)}</code></td><td>${esc(r.title)}${list}</td><td>${esc(PROVIDER_LABELS[r.provider as PostureProvider] ?? r.provider)}</td><td class="sev ${esc(r.severity)}">${esc(r.severity)}</td><td class="n">${r.pass}</td><td class="n${r.fail ? ' bad' : ''}">${r.fail}</td><td class="n">${r.muted}</td></tr>`;
        })
        .join('');
      return `<section class="control ${c.status}"><h3><span class="badge ${c.status}">${statusLabel[c.status]}</span> ${esc(c.id)} <span class="title">${esc(c.title)}</span></h3>
<table><thead><tr><th>Rule</th><th>Check</th><th>Provider</th><th>Severity</th><th class="n">Pass</th><th class="n">Fail</th><th class="n">Accepted</th></tr></thead><tbody>${rules}</tbody></table></section>`;
    })
    .join('\n');
  const score = framework.score === null ? 'No data' : `${framework.score}%`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(framework.name)} compliance report</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2328;margin:32px auto;max-width:1100px;padding:0 24px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}h3{font-size:14px;margin:0 0 8px}
.muted{color:#59636e}.title{font-weight:400}.summary{display:flex;gap:16px;flex-wrap:wrap;margin:16px 0}
.card{border:1px solid #d1d9e0;border-radius:8px;padding:12px 16px;min-width:150px}.card b{display:block;font-size:22px}
.control{border:1px solid #d1d9e0;border-radius:8px;padding:12px 16px;margin:12px 0;break-inside:avoid}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 8px;border-top:1px solid #eef1f4;vertical-align:top}th{font-weight:600;color:#59636e;font-size:12px}
.n{text-align:right;white-space:nowrap}.bad{color:#cf222e;font-weight:600}code{font-size:11px;word-break:break-all}
.badge{display:inline-block;border-radius:10px;padding:1px 8px;font-size:11px;font-weight:600;margin-right:6px}
.badge.pass{background:#dafbe1;color:#116329}.badge.fail{background:#ffebe9;color:#a40e26}.badge.no-data{background:#eef1f4;color:#59636e}
.sev{text-transform:capitalize}.sev.critical{color:#a40e26;font-weight:600}.sev.high{color:#bc4c00;font-weight:600}
ul.res{margin:6px 0 0;padding-left:18px}ul.res li{margin:2px 0}
.print{float:right;border:1px solid #d1d9e0;background:#f6f8fa;border-radius:6px;padding:6px 12px;cursor:pointer}
@media print{body{margin:0;max-width:none}.print{display:none}.control{border-color:#999}}
</style></head><body>
<button class="print" onclick="window.print()">Print or save as PDF</button>
<h1>${esc(framework.name)} compliance report</h1>
<div class="muted">${esc(framework.short)} ${esc(framework.version)} · generated ${esc(generated)} UTC by Opsvorn cloud security posture management</div>
<p>${esc(framework.description)}</p>
<div class="summary">
<div class="card"><span class="muted">Compliance score</span><b>${esc(score)}</b>${first && first.score !== null && framework.score !== null ? `<span class="muted">${esc(first.day)}: ${esc(first.score)}%</span>` : ''}</div>
<div class="card"><span class="muted">Resources compliant</span><b>${framework.resources.pass} / ${framework.resources.pass + framework.resources.fail}</b></div>
<div class="card"><span class="muted">Controls</span><b>${framework.controls.passed} pass · ${framework.controls.failed} fail</b><span class="muted">${framework.controls.noData} without data, ${framework.controls.total} total</span></div>
<div class="card"><span class="muted">Evaluations</span><b>${framework.evaluations.pass} pass · ${framework.evaluations.fail} fail</b></div>
</div>
<p class="muted">A resource complies when no enabled rule mapped to this framework has an open, unaccepted failure of low severity or above on it. Accepted (muted) findings and informational findings do not count against compliance.</p>
<h2>Controls</h2>
${controlRows || '<p class="muted">No enabled rules map to this framework.</p>'}
</body></html>
`;
}
