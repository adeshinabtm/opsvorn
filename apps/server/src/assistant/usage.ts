// Token, cost and call accounting: one ai_usage row per model call or MCP tool call. Feeds the usage
// page, the per-user daily token limit and the cost column of every answer.
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { AuthUser } from '../auth';
import { rows } from '../api/helpers';
import { aiConversations, aiMessages, aiUsage, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { HttpError } from '../lib/util';
import type { AiProviderRef, AiSettings, AiUsageBucket, AiUsageReport } from '../shared/assistant';
import { getPriceBook } from '../telemetry/llm/pricing';
import type { ResolvedProvider } from './settings';
import { DAY } from './tool-kit';

export type UsageFeature = 'chat' | 'investigation' | 'nlquery' | 'summary' | 'eval' | 'test' | 'mcp';

export interface UsageRecord {
  userId: string | null;
  feature: UsageFeature;
  via: 'web' | 'api' | 'mcp';
  provider: AiProviderRef | null;
  tool?: string | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  durationMs: number;
  ok: boolean;
}

/** USD for a call: the provider's own prices, else the LLM price book, else 0. */
export async function costOf(ctx: Pick<Ctx, 'db'>, p: ResolvedProvider, tokensIn: number, tokensOut: number): Promise<number> {
  if (p.kind === 'demo' || (!tokensIn && !tokensOut)) return 0;
  const { inputPerMtok, outputPerMtok } = p.options;
  if (typeof inputPerMtok === 'number' || typeof outputPerMtok === 'number') return (tokensIn * (inputPerMtok ?? 0) + tokensOut * (outputPerMtok ?? 0)) / 1e6;
  try {
    const book = await getPriceBook(ctx);
    const priced = book.price({
      model: p.ref.model,
      provider: p.kind === 'anthropic' ? 'anthropic' : /azure/i.test(p.baseUrl) ? 'azure' : 'openai',
      inputTokens: tokensIn,
      outputTokens: tokensOut,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reportedCostUsd: null,
    });
    return priced.costUsd ?? 0;
  } catch {
    return 0;
  }
}

export async function recordUsage(ctx: Pick<Ctx, 'db'>, r: UsageRecord): Promise<void> {
  await ctx.db
    .insert(aiUsage)
    .values({
      userId: r.userId,
      feature: r.feature,
      via: r.via,
      providerName: r.provider?.name ?? '',
      providerKind: r.provider?.kind ?? '',
      model: r.provider?.model ?? '',
      tool: r.tool ?? null,
      tokensIn: Math.max(0, Math.round(r.tokensIn)),
      tokensOut: Math.max(0, Math.round(r.tokensOut)),
      costUsd: Number.isFinite(r.costUsd) ? r.costUsd : 0,
      durationMs: Math.max(0, Math.round(r.durationMs)),
      ok: r.ok,
    })
    .catch(() => undefined);
}

const startOfDay = (now: number) => new Date(Math.floor(now / DAY) * DAY);

export async function tokensToday(ctx: Pick<Ctx, 'db'>, userId: string, now = Date.now()): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<string | number>`coalesce(sum(${aiUsage.tokensIn} + ${aiUsage.tokensOut}), 0)` })
    .from(aiUsage)
    .where(and(eq(aiUsage.userId, userId), gte(aiUsage.createdAt, startOfDay(now))));
  return Number(row?.n ?? 0);
}

/** Throws 429 when the user used up today's tokens. */
export async function checkDailyLimit(ctx: Pick<Ctx, 'db'>, user: Pick<AuthUser, 'id'>, settings: AiSettings): Promise<void> {
  if (!settings.dailyTokenLimit) return;
  const used = await tokensToday(ctx, user.id);
  if (used >= settings.dailyTokenLimit) throw new HttpError(429, `Daily AI token limit reached (${used.toLocaleString('en-US')} of ${settings.dailyTokenLimit.toLocaleString('en-US')}). It resets at midnight UTC.`);
}

export async function pruneUsage(ctx: Pick<Ctx, 'db'>, keepDays = 90, now = Date.now()): Promise<number> {
  const res = await ctx.db.delete(aiUsage).where(lt(aiUsage.createdAt, new Date(now - keepDays * DAY))).returning({ id: aiUsage.id });
  return res.length;
}

interface BucketRow {
  key: string | null;
  label: string | null;
  requests: string | number;
  tokens_in: string | number;
  tokens_out: string | number;
  cost: string | number;
}

const bucket = (r: BucketRow): AiUsageBucket => ({
  key: r.key ?? '',
  label: r.label || r.key || 'Unknown',
  requests: Number(r.requests),
  tokensIn: Number(r.tokens_in),
  tokensOut: Number(r.tokens_out),
  costUsd: Number(r.cost),
});

export async function usageReport(ctx: Pick<Ctx, 'db'>, user: AuthUser, opts: { days: number; all: boolean; settings: AiSettings; now?: number }): Promise<AiUsageReport> {
  const now = opts.now ?? Date.now();
  const days = Math.min(90, Math.max(1, Math.round(opts.days)));
  const since = new Date(startOfDay(now).getTime() - (days - 1) * DAY);
  const sinceSql = sql`${since.toISOString()}::timestamptz`;
  const scope = opts.all ? sql`true` : sql`u.user_id = ${user.id}`;
  const base = sql`from ai_usage u where u.created_at >= ${sinceSql} and ${scope}`;
  const sums = sql`count(*) filter (where u.feature <> 'mcp') as requests, coalesce(sum(u.tokens_in), 0) as tokens_in, coalesce(sum(u.tokens_out), 0) as tokens_out, coalesce(sum(u.cost_usd), 0) as cost`;

  const [totalsRes, dayRes, userRes, providerRes, featureRes, mcpToolRes, chatToolRes, recentRes, today] = await Promise.all([
    ctx.db.execute(sql`select ${sums}, count(*) filter (where u.feature = 'mcp') as mcp, count(*) filter (where not u.ok) as errors ${base}`),
    ctx.db.execute(sql`select to_char(u.created_at at time zone 'UTC', 'YYYY-MM-DD') as key, ${sums}, count(*) filter (where u.feature = 'mcp') as mcp ${base} group by 1 order by 1`),
    ctx.db.execute(sql`select coalesce(u.user_id::text, 'system') as key, coalesce(max(x.name), 'Automatic') as label, ${sums} from ai_usage u left join users x on x.id = u.user_id where u.created_at >= ${sinceSql} and ${scope} group by 1 order by sum(u.tokens_in + u.tokens_out) desc limit 20`),
    ctx.db.execute(sql`select u.provider_name || ' · ' || u.model as key, u.provider_name || ' (' || u.model || ')' as label, ${sums} ${base} and u.feature <> 'mcp' group by 1, 2 order by sum(u.tokens_in + u.tokens_out) desc limit 20`),
    ctx.db.execute(sql`select u.feature as key, u.feature as label, ${sums}, count(*) as calls ${base} group by 1, 2 order by calls desc`),
    ctx.db.execute(sql`select u.tool as tool, count(*) as calls ${base} and u.tool is not null group by 1`),
    ctx.db.execute(
      sql`select e->>'name' as tool, count(*) as calls from ${aiMessages} m join ${aiConversations} c on c.id = m.conversation_id cross join lateral jsonb_array_elements(m.tool_calls) e where m.created_at >= ${sinceSql} and ${opts.all ? sql`true` : sql`c.user_id = ${user.id}`} group by 1`,
    ),
    ctx.db
      .select({ at: aiUsage.createdAt, user: users.name, tool: aiUsage.tool, ok: aiUsage.ok, durationMs: aiUsage.durationMs })
      .from(aiUsage)
      .leftJoin(users, eq(users.id, aiUsage.userId))
      .where(and(eq(aiUsage.feature, 'mcp'), gte(aiUsage.createdAt, since), opts.all ? sql`true` : eq(aiUsage.userId, user.id)))
      .orderBy(desc(aiUsage.createdAt))
      .limit(15),
    tokensToday(ctx, user.id, now),
  ]);

  const t = rows<BucketRow & { mcp: string | number; errors: string | number }>(totalsRes)[0];
  const byDayRows = new Map(rows<BucketRow & { mcp: string | number }>(dayRes).map((r) => [r.key ?? '', r]));
  const byDay: AiUsageReport['byDay'] = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(since.getTime() + i * DAY).toISOString().slice(0, 10);
    const r = byDayRows.get(day);
    byDay.push({ day, requests: Number(r?.requests ?? 0), tokensIn: Number(r?.tokens_in ?? 0), tokensOut: Number(r?.tokens_out ?? 0), costUsd: Number(r?.cost ?? 0), mcpCalls: Number(r?.mcp ?? 0) });
  }
  const tools = new Map<string, number>();
  for (const r of [...rows<{ tool: string; calls: string | number }>(mcpToolRes), ...rows<{ tool: string; calls: string | number }>(chatToolRes)])
    if (r.tool) tools.set(r.tool, (tools.get(r.tool) ?? 0) + Number(r.calls));

  return {
    days,
    scope: opts.all ? 'all' : 'self',
    totals: {
      requests: Number(t?.requests ?? 0),
      tokensIn: Number(t?.tokens_in ?? 0),
      tokensOut: Number(t?.tokens_out ?? 0),
      costUsd: Number(t?.cost ?? 0),
      mcpCalls: Number(t?.mcp ?? 0),
      errors: Number(t?.errors ?? 0),
    },
    byDay,
    byUser: rows<BucketRow>(userRes).map(bucket),
    byProvider: rows<BucketRow>(providerRes).map(bucket),
    byFeature: rows<BucketRow & { calls: string | number }>(featureRes).map((r) => ({ ...bucket(r), requests: Number(r.calls) })),
    topTools: [...tools.entries()]
      .map(([tool, calls]) => ({ tool, calls }))
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 12),
    recentMcp: recentRes.map((r) => ({ at: r.at.getTime(), user: r.user, tool: r.tool, ok: r.ok, durationMs: r.durationMs })),
    today: { tokens: today, limit: opts.settings.dailyTokenLimit },
  };
}
