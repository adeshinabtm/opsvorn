import { and, count, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { appsecAttackEvents, appsecFindings, appsecSignals } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { noticeMessage, notifyChannels, type ChannelResult } from '../../notify/send';
import { activeDenylistCount } from './denylist';
import { apiInventory } from './inventory';
import { ruleName } from './rules';
import { appsecSettings, DIGEST_STATE_KEY } from './settings';
import { APPSEC_SEVERITIES, type AppsecSettings, type DigestPreview, type SeverityCounts } from './types';

// Weekly security digest for notification channels: posture (open findings), what changed this
// week, the worst vulnerabilities, attack activity and API exposure.

export interface DigestState {
  lastSentAt: string | null;
}

export const getDigestState = (ctx: Ctx) => getSetting<DigestState>(ctx.db, DIGEST_STATE_KEY, { lastSentAt: null });
const setDigestState = (ctx: Ctx, s: DigestState) => setSetting(ctx.db, DIGEST_STATE_KEY, s);

const OPEN = ['open', 'in_progress'];
const WEEK = 7 * 86_400_000;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export async function digestPreview(ctx: Ctx, now = new Date()): Promise<DigestPreview> {
  const since = new Date(now.getTime() - WEEK);
  const [bySeverity, opened, fixed, top, signals, events, blocked, inventory] = await Promise.all([
    ctx.db
      .select({ severity: appsecFindings.severity, n: count() })
      .from(appsecFindings)
      .where(inArray(appsecFindings.status, OPEN))
      .groupBy(appsecFindings.severity),
    ctx.db
      .select({ n: count() })
      .from(appsecFindings)
      .where(gte(appsecFindings.firstSeen, since)),
    ctx.db
      .select({ n: count() })
      .from(appsecFindings)
      .where(and(eq(appsecFindings.status, 'fixed'), gte(appsecFindings.fixedAt, since))),
    ctx.db
      .select({
        ruleId: appsecFindings.ruleId,
        rank: sql<number>`max(case ${appsecFindings.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 else 1 end)::int`,
        reachable: sql<boolean>`bool_or(${appsecFindings.reachable})`,
        pkg: sql<string>`max(${appsecFindings.packageName})`,
        fixedVersion: sql<string | null>`max(${appsecFindings.fixedVersion})`,
        services: sql<string[]>`array_agg(distinct ${appsecFindings.service})`,
      })
      .from(appsecFindings)
      .where(and(eq(appsecFindings.kind, 'vulnerability'), inArray(appsecFindings.status, OPEN), inArray(appsecFindings.severity, ['critical', 'high'])))
      .groupBy(appsecFindings.ruleId)
      .orderBy(
        sql`max(case ${appsecFindings.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 else 1 end) desc`,
        sql`bool_or(${appsecFindings.reachable}) desc`,
        sql`count(*) desc`,
        appsecFindings.ruleId,
      )
      .limit(5),
    ctx.db
      .select({ rule: appsecSignals.rule, n: count() })
      .from(appsecSignals)
      .where(gte(appsecSignals.firstSeen, since))
      .groupBy(appsecSignals.rule)
      .orderBy(desc(count())),
    ctx.db.select({ n: count() }).from(appsecAttackEvents).where(gte(appsecAttackEvents.ts, since)),
    activeDenylistCount(ctx, now),
    apiInventory(ctx, {}, now.getTime()),
  ]);

  const sev = Object.fromEntries(APPSEC_SEVERITIES.map((s) => [s, 0])) as SeverityCounts;
  for (const r of bySeverity) if (r.severity in sev) sev[r.severity as keyof SeverityCounts] += Number(r.n);
  const open = Object.values(sev).reduce((a, b) => a + b, 0);
  const signalTotal = signals.reduce((a, r) => a + Number(r.n), 0);
  const c = inventory.counts;

  const lines = [
    `${plural(open, 'open finding')} (${sev.critical} critical, ${sev.high} high, ${sev.medium} medium, ${sev.low} low). ${Number(opened[0]?.n ?? 0)} new and ${Number(fixed[0]?.n ?? 0)} fixed in the last 7 days.`,
  ];
  if (top.length) {
    lines.push('', 'Top vulnerabilities:');
    for (const t of top) {
      const svc = (t.services ?? []).filter(Boolean);
      lines.push(
        `• ${t.ruleId} (${Number(t.rank) === 4 ? 'critical' : 'high'}${t.reachable ? ', reachable' : ''}) in ${t.pkg ?? 'a dependency'}: ${svc.slice(0, 4).join(', ')}${svc.length > 4 ? ` +${svc.length - 4}` : ''}${t.fixedVersion ? `. Fix: upgrade to ${t.fixedVersion}` : '. No fix released yet'}`,
      );
    }
  }
  lines.push(
    '',
    signalTotal
      ? `Attacks: ${plural(signalTotal, 'signal')} (${signals
          .slice(0, 4)
          .map((s) => `${Number(s.n)} ${ruleName(s.rule).toLowerCase()}`)
          .join(', ')}), ${plural(Number(events[0]?.n ?? 0), 'event')}, ${plural(blocked, 'address')} blocked.`
      : `Attacks: no attack signals this week. ${plural(blocked, 'address')} blocked.`,
    `APIs: ${plural(c.total, 'endpoint')}, ${c.shadow} shadow, ${c.zombie} zombie, ${c.unauthenticated} unauthenticated, ${c.pii} handling personal data.`,
  );

  return {
    title: 'Weekly application security digest',
    text: lines.join('\n'),
    fields: [
      { name: 'Open findings', value: String(open) },
      { name: 'Critical / high', value: `${sev.critical} / ${sev.high}` },
      { name: 'New this week', value: String(Number(opened[0]?.n ?? 0)) },
      { name: 'Fixed this week', value: String(Number(fixed[0]?.n ?? 0)) },
      { name: 'Attack signals', value: String(signalTotal) },
      { name: 'Shadow / zombie APIs', value: `${c.shadow} / ${c.zombie}` },
    ],
  };
}

/** Sends the digest now. Throws when no channel is configured. */
export async function sendDigest(ctx: Ctx, settings?: AppsecSettings, now = new Date()): Promise<{ preview: DigestPreview; results: ChannelResult[] }> {
  const s = settings ?? (await appsecSettings(ctx));
  if (!s.digest.channelIds.length) throw badRequest('Choose at least one notification channel for the digest');
  const preview = await digestPreview(ctx, now);
  const worst = preview.fields[1]?.value.split(' / ').map(Number) ?? [0, 0];
  const msg = noticeMessage(ctx, {
    title: preview.title,
    text: preview.text,
    url: '/app-security',
    state: 'test',
    severity: worst[0] ? 'critical' : worst[1] ? 'high' : 'info',
    fields: preview.fields,
    dedupKey: `appsec-digest:${now.toISOString().slice(0, 10)}`,
  });
  const results = await notifyChannels(ctx, s.digest.channelIds, msg);
  await setDigestState(ctx, { lastSentAt: now.toISOString() });
  return { preview, results };
}

/** True when the scheduled weekly send is due (local day and hour match; not sent in the last 6 days). */
export function digestDue(settings: AppsecSettings, state: DigestState, now = new Date()): boolean {
  if (!settings.digest.enabled || !settings.digest.channelIds.length) return false;
  if (now.getDay() !== settings.digest.dayOfWeek || now.getHours() !== settings.digest.hour) return false;
  return !state.lastSentAt || now.getTime() - Date.parse(state.lastSentAt) > 6 * 86_400_000;
}
