// Flag hygiene: temporary flags that finished rolling out, flags nobody evaluates any more, and
// where flags are referenced in code (uploaded by a scanner in CI).
import { and, eq, isNull, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { featureFlags, flagCodeRefs, flagEnvConfigs, flagEnvironments } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import { FLAG_KEY_RE, singleServedVariation, type FlagCodeRef, type HygieneItem, type StaleReason } from '../shared/flags';
import { configOf, userRefs, type EnvConfigRow, type FlagRow } from './store';
import { flushUsage, usageByFlag } from './usage';

const DAY = 86_400_000;
export const ROLLED_OUT_DAYS = 30;
export const UNUSED_DAYS = 7;

export interface StaleInfo {
  reasons: StaleReason[];
  servedVariation: string | null;
  since: Date | null;
  lastEvaluatedAt: Date | null;
}

/** Why a flag looks ready for removal, from its production configs and last evaluations. */
export function staleInfo(flag: FlagRow, production: EnvConfigRow[], usage: Map<string, Date> | undefined, now = Date.now()): StaleInfo {
  const last = usage && usage.size ? new Date(Math.max(...[...usage.values()].map((d) => d.getTime()))) : null;
  const out: StaleInfo = { reasons: [], servedVariation: null, since: null, lastEvaluatedAt: last };
  if (flag.archivedAt) return out;
  if (production.length) {
    const served = production.map((r) => singleServedVariation(configOf(flag, r)));
    const same = served[0] && served.every((v) => v === served[0]);
    const since = production.every((r) => r.singleSince) ? new Date(Math.max(...production.map((r) => r.singleSince!.getTime()))) : null;
    if (same && since) {
      out.servedVariation = served[0]!;
      out.since = since;
      if (flag.temporary && now - since.getTime() >= ROLLED_OUT_DAYS * DAY) out.reasons.push('fully_rolled_out');
    }
  }
  if (last) {
    if (now - last.getTime() >= UNUSED_DAYS * DAY) out.reasons.push('unused');
  } else if (now - flag.createdAt.getTime() >= UNUSED_DAYS * DAY) out.reasons.push('never_evaluated');
  return out;
}

/** Production config rows per flag id. */
export async function productionConfigs(ctx: Ctx, flagIds?: string[]): Promise<Map<string, EnvConfigRow[]>> {
  const list = await ctx.db
    .select({ row: flagEnvConfigs })
    .from(flagEnvConfigs)
    .innerJoin(flagEnvironments, eq(flagEnvironments.key, flagEnvConfigs.envKey))
    .where(and(eq(flagEnvironments.production, true), flagIds ? (flagIds.length ? sql`${flagEnvConfigs.flagId} in ${flagIds}` : sql`false`) : undefined));
  const out = new Map<string, EnvConfigRow[]>();
  for (const { row } of list) {
    let l = out.get(row.flagId);
    if (!l) out.set(row.flagId, (l = []));
    l.push(row);
  }
  return out;
}

export async function codeRefCounts(ctx: Ctx): Promise<Map<string, number>> {
  const list = rows<{ flag_key: string; n: number }>(await ctx.db.execute(sql`select flag_key, count(*)::int as n from flag_code_refs group by 1`));
  return new Map(list.map((r) => [r.flag_key, r.n]));
}

export async function hygieneReport(ctx: Ctx): Promise<HygieneItem[]> {
  await flushUsage(ctx);
  const flags = await ctx.db.select().from(featureFlags).where(isNull(featureFlags.archivedAt));
  const [prod, usage, refs, people] = await Promise.all([productionConfigs(ctx), usageByFlag(ctx), codeRefCounts(ctx), userRefs(ctx.db, flags.map((f) => f.ownerId))]);
  const out: HygieneItem[] = [];
  for (const f of flags) {
    const info = staleInfo(f, prod.get(f.id) ?? [], usage.get(f.key));
    if (!info.reasons.length) continue;
    out.push({
      key: f.key,
      name: f.name,
      owner: (f.ownerId && people.get(f.ownerId)) || null,
      temporary: f.temporary,
      reasons: info.reasons,
      servedVariation: info.servedVariation,
      since: info.since?.toISOString() ?? null,
      lastEvaluatedAt: info.lastEvaluatedAt?.toISOString() ?? null,
      codeRefs: refs.get(f.key) ?? 0,
      createdAt: f.createdAt.toISOString(),
    });
  }
  const rank = (i: HygieneItem) => (i.reasons.includes('fully_rolled_out') ? 0 : i.reasons.includes('unused') ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

export interface CodeRefUpload {
  repository: string;
  branch: string;
  commit: string | null;
  refs: Array<{ flagKey: string; path: string; line: number; snippet?: string }>;
}

export const MAX_CODE_REFS = 20_000;

/** Replaces every reference stored for the repository and branch. */
export async function replaceCodeRefs(ctx: Ctx, input: CodeRefUpload): Promise<{ stored: number; unknownKeys: string[] }> {
  const repository = input.repository.trim();
  const branch = input.branch.trim() || 'main';
  if (!repository) throw badRequest('repository is required');
  if (input.refs.length > MAX_CODE_REFS) throw badRequest(`At most ${MAX_CODE_REFS} references per upload`);
  const refs = input.refs
    .filter((r) => FLAG_KEY_RE.test(r.flagKey) && r.path.trim() && Number.isFinite(r.line))
    .map((r) => ({ flagKey: r.flagKey, path: r.path.trim().slice(0, 1000), line: Math.max(1, Math.floor(r.line)), snippet: (r.snippet ?? '').slice(0, 500) }));
  const keys = [...new Set(refs.map((r) => r.flagKey))];
  const known = keys.length ? new Set((await ctx.db.select({ key: featureFlags.key }).from(featureFlags).where(sql`${featureFlags.key} in ${keys}`)).map((r) => r.key)) : new Set<string>();
  const now = new Date();
  await ctx.db.transaction(async (tx) => {
    await tx.delete(flagCodeRefs).where(and(eq(flagCodeRefs.repository, repository), eq(flagCodeRefs.branch, branch)));
    for (let i = 0; i < refs.length; i += 1000) {
      await tx.insert(flagCodeRefs).values(refs.slice(i, i + 1000).map((r) => ({ repository, branch, commitSha: input.commit, ...r, updatedAt: now })));
    }
  });
  return { stored: refs.length, unknownKeys: keys.filter((k) => !known.has(k)).sort() };
}

export async function listCodeRefs(ctx: Ctx, flagKey: string): Promise<FlagCodeRef[]> {
  const list = await ctx.db.select().from(flagCodeRefs).where(eq(flagCodeRefs.flagKey, flagKey)).orderBy(flagCodeRefs.repository, flagCodeRefs.path, flagCodeRefs.line).limit(500);
  return list.map((r) => ({
    repository: r.repository,
    branch: r.branch,
    commit: r.commitSha,
    flagKey: r.flagKey,
    path: r.path,
    line: r.line,
    snippet: r.snippet,
    updatedAt: r.updatedAt.toISOString(),
  }));
}
