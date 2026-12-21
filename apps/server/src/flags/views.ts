// Read models for the flags UI: the list with per-environment summaries and the flag detail.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { featureFlags, flagEnvConfigs, flagExperiments, flagRollouts } from '../db/schema';
import type { Ctx } from '../engine/context';
import {
  describeServe,
  type ExperimentStatus,
  type FlagDetail,
  type FlagEnvDetail,
  type FlagEnvSummary,
  type FlagEnvironment,
  type FlagListResponse,
  type FlagSummary,
  type RolloutStatus,
  type UserRef,
} from '../shared/flags';
import { staleInfo } from './hygiene';
import { configOf, flagType, guardOf, listEnvironments, userRefs, type EnvConfigRow, type FlagRow } from './store';
import { evaluations24h, flushUsage, usageByFlag } from './usage';

type ActiveRollout = { id: string; flagId: string; envKey: string; percent: number; status: string };

interface Context {
  envs: FlagEnvironment[];
  configs: Map<string, Map<string, EnvConfigRow>>;
  rollouts: Map<string, ActiveRollout>;
  changeCounts: Map<string, { pending: number; scheduled: number }>;
  usage: Map<string, Map<string, Date>>;
  evals: Map<string, number>;
  people: Map<string, UserRef>;
}

async function loadContext(ctx: Ctx, flags: FlagRow[]): Promise<Context> {
  await flushUsage(ctx);
  const ids = flags.map((f) => f.id);
  const [envs, configList, rolloutList, counts, usage, evals, people] = await Promise.all([
    listEnvironments(ctx),
    ids.length ? ctx.db.select().from(flagEnvConfigs).where(inArray(flagEnvConfigs.flagId, ids)) : Promise.resolve([] as EnvConfigRow[]),
    ids.length
      ? ctx.db
          .select({ id: flagRollouts.id, flagId: flagRollouts.flagId, envKey: flagRollouts.envKey, percent: flagRollouts.percent, status: flagRollouts.status })
          .from(flagRollouts)
          .where(and(inArray(flagRollouts.flagId, ids), inArray(flagRollouts.status, ['running', 'paused'])))
      : Promise.resolve([] as ActiveRollout[]),
    ctx.db.execute(sql`select flag_id, env_key, status, count(*)::int as n from flag_changes where status in ('pending', 'scheduled') and flag_id is not null group by 1, 2, 3`),
    usageByFlag(ctx, flags.length > 200 ? undefined : flags.map((f) => f.key)),
    evaluations24h(ctx),
    userRefs(ctx.db, flags.flatMap((f) => [f.ownerId])),
  ]);
  const configs = new Map<string, Map<string, EnvConfigRow>>();
  for (const c of configList) {
    let m = configs.get(c.flagId);
    if (!m) configs.set(c.flagId, (m = new Map()));
    m.set(c.envKey, c);
  }
  const changeCounts = new Map<string, { pending: number; scheduled: number }>();
  for (const r of rows<{ flag_id: string; env_key: string | null; status: string; n: number }>(counts)) {
    const k = `${r.flag_id}\0${r.env_key ?? ''}`;
    const c = changeCounts.get(k) ?? { pending: 0, scheduled: 0 };
    if (r.status === 'pending') c.pending += r.n;
    else c.scheduled += r.n;
    changeCounts.set(k, c);
  }
  return {
    envs,
    configs,
    rollouts: new Map(rolloutList.map((r) => [`${r.flagId}\0${r.envKey}`, r])),
    changeCounts,
    usage,
    evals,
    people,
  };
}

function envSummary(c: Context, flag: FlagRow, envKey: string): FlagEnvSummary {
  const row = c.configs.get(flag.id)?.get(envKey);
  const cfg = configOf(flag, row);
  const rollout = c.rollouts.get(`${flag.id}\0${envKey}`);
  const counts = c.changeCounts.get(`${flag.id}\0${envKey}`);
  return {
    enabled: cfg.enabled,
    serving: cfg.enabled ? describeServe(cfg.fallthrough) : cfg.offVariation,
    rules: cfg.rules.length,
    targets: cfg.targets.reduce((n, t) => n + t.values.length, 0),
    version: row?.version ?? 0,
    updatedAt: (row?.updatedAt ?? flag.createdAt).toISOString(),
    rollout: rollout ? { id: rollout.id, percent: rollout.percent, status: rollout.status as RolloutStatus } : null,
    pending: counts?.pending ?? 0,
    scheduled: counts?.scheduled ?? 0,
    lastEvaluatedAt: c.usage.get(flag.key)?.get(envKey)?.toISOString() ?? null,
  };
}

function summary(c: Context, flag: FlagRow): FlagSummary {
  const production = c.envs.filter((e) => e.production).flatMap((e) => c.configs.get(flag.id)?.get(e.key) ?? []);
  return {
    id: flag.id,
    key: flag.key,
    name: flag.name,
    description: flag.description,
    type: flagType(flag),
    tags: flag.tags,
    owner: (flag.ownerId && c.people.get(flag.ownerId)) || null,
    temporary: flag.temporary,
    clientSide: flag.clientSide,
    archived: !!flag.archivedAt,
    createdAt: flag.createdAt.toISOString(),
    updatedAt: flag.updatedAt.toISOString(),
    envs: Object.fromEntries(c.envs.map((e) => [e.key, envSummary(c, flag, e.key)])),
    stale: staleInfo(flag, production, c.usage.get(flag.key)).reasons,
    evaluations24h: c.evals.get(flag.key) ?? 0,
  };
}

export async function flagList(ctx: Ctx, opts: { includeArchived?: boolean } = {}): Promise<FlagListResponse> {
  const all = await ctx.db.select().from(featureFlags).orderBy(desc(featureFlags.updatedAt));
  const live = all.filter((f) => !f.archivedAt);
  const shown = opts.includeArchived ? all : live;
  const c = await loadContext(ctx, shown);
  const flags = shown.map((f) => summary(c, f));
  const liveSummaries = flags.filter((f) => !f.archived);
  const prodKeys = c.envs.filter((e) => e.production).map((e) => e.key);
  const [pending] = rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from flag_changes where status = 'pending'`));
  return {
    flags,
    environments: c.envs,
    stats: {
      total: live.length,
      archived: all.length - live.length,
      onInProduction: liveSummaries.filter((f) => prodKeys.some((k) => f.envs[k]?.enabled)).length,
      activeRollouts: c.rollouts.size,
      pendingApprovals: pending?.n ?? 0,
      stale: liveSummaries.filter((f) => f.stale.length).length,
      temporary: live.filter((f) => f.temporary).length,
    },
    tags: [...new Set(live.flatMap((f) => f.tags))].sort(),
  };
}

export async function flagDetail(ctx: Ctx, flag: FlagRow): Promise<FlagDetail> {
  const c = await loadContext(ctx, [flag]);
  const base = summary(c, flag);
  const rowsByEnv = c.configs.get(flag.id) ?? new Map<string, EnvConfigRow>();
  const [editors, deps, experiments] = await Promise.all([
    userRefs(ctx.db, [...rowsByEnv.values()].map((r) => r.updatedBy)),
    ctx.db
      .select({ key: featureFlags.key, cfg: flagEnvConfigs.config })
      .from(flagEnvConfigs)
      .innerJoin(featureFlags, eq(featureFlags.id, flagEnvConfigs.flagId))
      .where(and(isNull(featureFlags.archivedAt), sql`${flagEnvConfigs.config}::jsonb -> 'prerequisites' @> ${JSON.stringify([{ flagKey: flag.key }])}::jsonb`)),
    ctx.db
      .select({ id: flagExperiments.id, name: flagExperiments.name, status: flagExperiments.status, envKey: flagExperiments.envKey })
      .from(flagExperiments)
      .where(eq(flagExperiments.flagId, flag.id))
      .orderBy(desc(flagExperiments.createdAt)),
  ]);
  const envs: Record<string, FlagEnvDetail> = {};
  for (const e of c.envs) {
    const row = rowsByEnv.get(e.key);
    envs[e.key] = { ...base.envs[e.key]!, config: configOf(flag, row), updatedBy: (row?.updatedBy && editors.get(row.updatedBy)) || null };
  }
  return {
    ...base,
    variations: flag.variations,
    defaultOnVariation: flag.defaultOnVariation,
    defaultOffVariation: flag.defaultOffVariation,
    serviceId: flag.serviceId,
    guard: guardOf(flag.guard),
    version: flag.version,
    envs,
    dependents: [...new Set(deps.map((d) => d.key))].filter((k) => k !== flag.key).sort(),
    experiments: experiments.map((x) => ({ ...x, status: x.status as ExperimentStatus })),
  };
}
