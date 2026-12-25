// Alert rule for code findings: severe findings on a repository's default branch (by default only
// those seen in production) page the owning on-call service or notify channels. Alerts resolve when
// the finding is fixed, ignored or its repository removed. Messages carry the redacted snippet and
// a masked secret preview only.
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { codesecFindingEvents, codesecFindings, codesecRepos, services } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import { ACTIVE_STATES, CODE_SEVERITIES, SEVERITY_RANK, type CodeSeverity, type ProductionContext, type SecretInfo } from '../../shared/codesec';
import type { Severity } from '../../shared/types';
import { compactCount } from './scoring';
import { getCodeSecSettings } from './settings';

type FindingRow = typeof codesecFindings.$inferSelect;

const F = codesecFindings;
const R = codesecRepos;
const BATCH = 50;
/** Notify mode sends one message per finding up to this many, then a digest. */
const SINGLE_MAX = 3;

const ALERT_SEVERITY: Record<CodeSeverity, Severity> = { critical: 'critical', high: 'high', medium: 'warning', low: 'info', info: 'info' };

/** Alert dedup key of a finding: one open alert per repository and fingerprint. */
export function alertDedupKey(row: Pick<FindingRow, 'repoId' | 'fingerprint'>): string {
  return `codesec:${row.repoId}:${row.fingerprint}`;
}

export function findingPath(id: string): string {
  return `/code-security/findings/${id}`;
}

function absolute(ctx: Ctx, path: string): string {
  return `${ctx.config.baseUrl.replace(/\/$/, '')}${path}`;
}

function productionLine(p: ProductionContext | null): string | null {
  if (!p?.reachable) return null;
  const where = p.resource ?? (p.route ? `${p.route.method} ${p.route.path}` : null);
  const traffic = p.requestsPerDay ? `${compactCount(p.requestsPerDay)} requests per day` : 'production traffic';
  return `Seen in production: ${traffic}${where ? ` to ${where}` : ''}${p.service ? ` on ${p.service}` : ''}`;
}

function findingLines(row: FindingRow, repo: string): string[] {
  const secret = row.secret as SecretInfo | null;
  return [
    `${row.title} (${row.ruleId})`,
    `${repo}@${row.branch} ${row.path}:${row.line}`,
    row.cwe.length ? `CWE: ${row.cwe.join(', ')}` : null,
    productionLine(row.production as ProductionContext | null),
    secret ? `Secret: ${secret.detectorName} ${secret.preview} (masked, ${secret.length} characters)` : null,
    row.snippet ? `Code: ${row.snippet}` : null,
    row.fix ? `Fix: ${row.fix}` : null,
  ].filter((x): x is string => !!x);
}

export interface AlertRunResult {
  paged: number;
  notified: number;
  skipped: number;
}

/** Pages or notifies for eligible findings not alerted yet (at most 50 per run). */
export async function runFindingAlerts(ctx: Ctx): Promise<AlertRunResult> {
  return ctx.mutex.run('codesec:alerts', async () => {
    const out: AlertRunResult = { paged: 0, notified: 0, skipped: 0 };
    const settings = await getCodeSecSettings(ctx);
    const rule = settings.alert;
    if (!rule.enabled) return out;
    if (rule.mode === 'notify' && !rule.channelIds.length) return out;
    const severities = CODE_SEVERITIES.filter((s) => SEVERITY_RANK[s] >= SEVERITY_RANK[rule.minSeverity]);
    const list = await ctx.db
      .select({ f: F, repo: R.name })
      .from(F)
      .innerJoin(R, and(eq(R.id, F.repoId), eq(F.branch, R.defaultBranch)))
      .where(
        and(
          inArray(F.state, [...ACTIVE_STATES]),
          eq(F.present, true),
          inArray(F.severity, severities),
          isNull(F.alertedAt),
          rule.productionOnly ? eq(F.reachable, true) : undefined,
        ),
      )
      .orderBy(desc(F.priority), asc(F.firstSeenAt), asc(F.id))
      .limit(BATCH);
    if (!list.length) return out;
    if (rule.mode === 'page') {
      for (const { f, repo } of list) {
        const owner = (f.production as ProductionContext | null)?.owner?.oncallServiceId ?? null;
        const targets = [...new Set([owner, rule.serviceId].filter((x): x is string => !!x))];
        if (!targets.length) {
          out.skipped++;
          continue;
        }
        if (await pageFinding(ctx, f, repo, targets)) out.paged++;
        else out.skipped++;
      }
      return out;
    }
    const now = new Date();
    try {
      if (list.length <= SINGLE_MAX) {
        for (const { f, repo } of list) {
          const msg = noticeMessage(ctx, {
            title: `[Code security] ${f.severity.toUpperCase()}: ${f.title} in ${repo}`,
            text: findingLines(f, repo).join('\n'),
            url: findingPath(f.id),
            state: 'triggered',
            severity: ALERT_SEVERITY[f.severity as CodeSeverity] ?? 'info',
            fields: [
              { name: 'Repository', value: repo },
              { name: 'Location', value: `${f.path}:${f.line}` },
              { name: 'Rule', value: f.ruleId },
            ],
            data: { findingId: f.id, repo, ruleId: f.ruleId },
            dedupKey: alertDedupKey(f),
          });
          await notifyChannels(ctx, rule.channelIds, msg);
        }
      } else {
        const worst = list.reduce((a, b) => (SEVERITY_RANK[b.f.severity as CodeSeverity] > SEVERITY_RANK[a] ? (b.f.severity as CodeSeverity) : a), 'info' as CodeSeverity);
        const shown = list.slice(0, 10);
        const msg = noticeMessage(ctx, {
          title: `[Code security] ${list.length} findings need attention`,
          text: [...shown.map(({ f, repo }) => `${f.severity.toUpperCase()} ${f.title}: ${repo} ${f.path}:${f.line}`), list.length > shown.length ? `and ${list.length - shown.length} more` : null]
            .filter(Boolean)
            .join('\n'),
          url: '/code-security/findings?reachable=true',
          state: 'triggered',
          severity: ALERT_SEVERITY[worst],
          fields: [{ name: 'Findings', value: String(list.length) }],
          data: { findingIds: list.map((x) => x.f.id) },
        });
        await notifyChannels(ctx, rule.channelIds, msg);
      }
    } catch (err) {
      ctx.log.warn(`codesec: notifying about findings failed: ${errorMessage(err)}`);
      return out;
    }
    const ids = list.map((x) => x.f.id);
    await ctx.db.update(F).set({ alertedAt: now, alertServiceId: null }).where(inArray(F.id, ids));
    await ctx.db.insert(codesecFindingEvents).values(ids.map((findingId) => ({ findingId, kind: 'alerted', actor: 'Opsvorn', note: `Notified ${rule.channelIds.length} channel${rule.channelIds.length === 1 ? '' : 's'}` })));
    out.notified = ids.length;
    return out;
  });
}

async function pageFinding(ctx: Ctx, f: FindingRow, repo: string, targets: string[]): Promise<boolean> {
  const url = absolute(ctx, findingPath(f.id));
  for (const serviceId of targets) {
    try {
      const { alert, created } = await createAlert(
        ctx,
        {
          serviceId,
          summary: `[Code security] ${f.severity.toUpperCase()}: ${f.title} in ${repo} (${f.path}:${f.line})`,
          details: `${findingLines(f, repo).join('\n')}\n\n${url}`,
          severity: ALERT_SEVERITY[f.severity as CodeSeverity] ?? 'info',
          source: 'codesec',
          dedupKey: alertDedupKey(f),
          meta: { findingId: f.id, repo, ruleId: f.ruleId, path: f.path, line: f.line, url },
        },
        { via: 'integration', name: 'Code security' },
      );
      const [svc] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, serviceId));
      await ctx.db.update(F).set({ alertServiceId: serviceId, alertedAt: new Date() }).where(eq(F.id, f.id));
      await ctx.db
        .insert(codesecFindingEvents)
        .values({ findingId: f.id, kind: 'alerted', actor: 'Opsvorn', note: `${created ? 'Paged' : 'Alert updated on'} ${svc?.name ?? 'on-call'} (alert #${alert.id})` });
      return true;
    } catch (err) {
      // A deleted owner service falls through to the configured fallback service.
      if (err instanceof HttpError && err.statusCode === 404) continue;
      ctx.log.warn(`codesec: paging for finding ${f.id} failed: ${errorMessage(err)}`);
      return false;
    }
  }
  return false;
}

/** Resolves the alerts of findings that were fixed, ignored or removed. Call outside transactions. */
export async function resolveFindingAlerts(ctx: Ctx, rows: FindingRow[], reason: string): Promise<number> {
  const alerted = rows.filter((r) => r.alertedAt);
  if (!alerted.length) return 0;
  let resolved = 0;
  for (const r of alerted) {
    if (!r.alertServiceId) continue;
    try {
      resolved += await resolveServiceAlerts(ctx, r.alertServiceId, alertDedupKey(r), reason);
    } catch (err) {
      ctx.log.warn(`codesec: resolving the alert of finding ${r.id} failed: ${errorMessage(err)}`);
    }
  }
  const notified = alerted.filter((r) => !r.alertServiceId);
  if (notified.length) {
    try {
      const rule = (await getCodeSecSettings(ctx)).alert;
      if (rule.enabled && rule.mode === 'notify' && rule.channelIds.length) {
        const shown = notified.slice(0, 10);
        const msg = noticeMessage(ctx, {
          title: `[Code security] Resolved: ${notified.length === 1 ? notified[0]!.title : `${notified.length} findings`}`,
          text: [reason, ...shown.map((f) => `${f.title}: ${f.path}:${f.line}`), notified.length > shown.length ? `and ${notified.length - shown.length} more` : null].filter(Boolean).join('\n'),
          url: notified.length === 1 ? findingPath(notified[0]!.id) : '/code-security/findings?state=fixed',
          state: 'resolved',
          severity: 'info',
          data: { findingIds: notified.map((f) => f.id) },
          ...(notified.length === 1 ? { dedupKey: alertDedupKey(notified[0]!) } : {}),
        });
        await notifyChannels(ctx, rule.channelIds, msg);
      }
    } catch (err) {
      ctx.log.warn(`codesec: sending the resolved notice failed: ${errorMessage(err)}`);
    }
  }
  await ctx.db
    .update(F)
    .set({ alertedAt: null, alertServiceId: null })
    .where(
      inArray(
        F.id,
        alerted.map((r) => r.id),
      ),
    );
  return resolved;
}
