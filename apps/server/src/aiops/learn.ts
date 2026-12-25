// Learns from the alert history which alerts usually fire together, and offers them as rules.
import { and, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { correlationRules, correlationSuggestions, services } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { NEVER_CORRELATED, type CorrelationMember, type CorrelationSuggestion } from '../shared/correlation';
import { learnPatterns, type Pattern } from './match';
import { loadHistory } from './subjects';

export const LEARN_DAYS = 30;
const MAX_ALERTS = 50_000;
const STATE_KEY = 'correlation_learning';
const DAY = 86_400_000;

type SuggestionRow = typeof correlationSuggestions.$inferSelect;

export const learnedAt = async (ctx: Ctx): Promise<string | null> => (await getSetting<{ at: string } | null>(ctx.db, STATE_KEY, null))?.at ?? null;

/** Shared members of two patterns, compared to all of them. */
export function overlap(a: string[], b: string[]): number {
  const other = new Set(b);
  const both = a.filter((x) => other.has(x)).length;
  return both / (a.length + b.length - both || 1);
}

const signatures = (members: CorrelationMember[]) => members.map((m) => m.signature);

export async function learn(ctx: Ctx, now = new Date()): Promise<{ alerts: number; patterns: number }> {
  const history = (await loadHistory(ctx, LEARN_DAYS, MAX_ALERTS)).filter((s) => !NEVER_CORRELATED.includes(s.view.source));
  const patterns = learnPatterns(history, { days: LEARN_DAYS });
  const [known, rules] = await Promise.all([
    ctx.db.select().from(correlationSuggestions),
    ctx.db.select({ members: correlationRules.members }).from(correlationRules).where(and(eq(correlationRules.link, 'set'), eq(correlationRules.enabled, true))),
  ]);
  const dismissed = known.filter((s) => s.status === 'dismissed').map((s) => signatures(s.members));
  const covered = (p: Pattern) => {
    const mine = signatures(p.members);
    return rules.some((r) => {
      const theirs = new Set(signatures(r.members));
      return mine.every((x) => theirs.has(x));
    });
  };
  const fresh = patterns.filter((p) => !covered(p) && !dismissed.some((d) => overlap(d, signatures(p.members)) >= 0.6)).slice(0, 100);
  await ctx.db.transaction(async (tx) => {
    for (const p of fresh) {
      await tx
        .insert(correlationSuggestions)
        .values({ id: p.id, members: p.members, stats: p.stats })
        .onConflictDoUpdate({ target: correlationSuggestions.id, set: { members: p.members, stats: p.stats, status: 'new', ruleId: null, updatedAt: now } });
    }
    const ids = fresh.map((p) => p.id);
    await tx.delete(correlationSuggestions).where(and(eq(correlationSuggestions.status, 'new'), ids.length ? notInArray(correlationSuggestions.id, ids) : undefined));
    await tx.delete(correlationSuggestions).where(and(eq(correlationSuggestions.status, 'dismissed'), lt(correlationSuggestions.updatedAt, new Date(now.getTime() - 365 * DAY))));
  });
  await setSetting(ctx.db, STATE_KEY, { at: now.toISOString(), alerts: history.length });
  return { alerts: history.length, patterns: fresh.length };
}

/** The daily run; also catches up after downtime. */
export async function learnTick(ctx: Ctx, now = new Date()): Promise<boolean> {
  const last = await learnedAt(ctx);
  if (last && now.getTime() - Date.parse(last) < DAY) return false;
  await learn(ctx, now);
  return true;
}

export async function suggestionList(ctx: Ctx, status?: SuggestionRow['status']): Promise<CorrelationSuggestion[]> {
  const rows = await ctx.db
    .select()
    .from(correlationSuggestions)
    .where(status ? eq(correlationSuggestions.status, status) : undefined)
    .orderBy(desc(sql`(${correlationSuggestions.stats}->>'extraPages')::int`), desc(sql`(${correlationSuggestions.stats}->>'times')::int`))
    .limit(200);
  const ids = [...new Set(rows.flatMap((r) => r.members.map((m) => m.serviceId)).filter((id): id is string => id !== null))];
  const names = new Map(ids.length ? (await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, ids))).map((s) => [s.id, s.name]) : []);
  return rows.map((r) => ({
    ...r.stats,
    id: r.id,
    status: r.status as CorrelationSuggestion['status'],
    ruleId: r.ruleId,
    members: r.members.map((m) => ({ ...m, serviceName: m.serviceId ? (names.get(m.serviceId) ?? null) : null })),
  }));
}
