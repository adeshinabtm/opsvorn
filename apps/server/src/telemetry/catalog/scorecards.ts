// Scorecards: built-in and custom rules evaluated against entity facts, with Bronze/Silver/Gold
// levels, per-team rollups and daily history.
import { asc, eq, gte, lt, sql } from 'drizzle-orm';
import { catalogFacts, catalogScorecardHistory, catalogScorecardResults, catalogScorecardRules } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { evaluateRule, parseRule, validateRule, type RuleNode } from '../../shared/catalog-rules';
import {
  FACT_PATHS,
  improveLink,
  isEntityKind,
  type CatalogEntity,
  type EntityFacts,
  type EntityKind,
  type EntityScore,
  type EntityScorecard,
  type Level,
  type RulePreview,
  type RuleResult,
  type ScorecardRule,
  type ScorecardRuleInput,
  type ScorecardsOverview,
  type TeamRollup,
} from '../../shared/catalog';
import { computeFacts, emptyFacts, toMs } from './facts';
import { loadCatalog, slug, type CatalogSnapshot } from './entities';

type RuleRow = typeof catalogScorecardRules.$inferSelect;
const DAY = 86_400_000;
const HISTORY_DAYS = 90;
const CHUNK = 500;

const SERVICE: EntityKind[] = ['service'];
/** What runs in production and can break at night: what the gaps page expects someone to be paged for. */
const OPERATED: EntityKind[] = ['service', 'datastore', 'queue'];
const OWNED: EntityKind[] = ['service', 'system', 'api', 'datastore', 'queue'];
const PRODUCTION = 'Production readiness';
const OBSERVABILITY = 'Observability best practices';
const OWNERSHIP = 'Ownership & documentation';
export const SCORECARD_ORDER = [PRODUCTION, OBSERVABILITY, OWNERSHIP];

export const BUILTIN_RULES: { key: string; name: string; description: string; scorecard: string; level: 1 | 2 | 3; expression: string; kinds: EntityKind[] }[] = [
  { key: 'has-owner', name: 'Has an owner', description: 'A team owns the entity, so someone answers for it.', scorecard: OWNERSHIP, level: 1, expression: 'has(owner)', kinds: OWNED },
  { key: 'has-oncall', name: 'Pages someone', description: 'Incidents are routed to an on-call service with an escalation policy.', scorecard: PRODUCTION, level: 1, expression: 'has(oncall.service)', kinds: OPERATED },
  { key: 'has-tier', name: 'Has a tier', description: 'A criticality tier sets expectations for paging and reviews.', scorecard: OWNERSHIP, level: 1, expression: 'has(tier)', kinds: OPERATED },
  { key: 'has-runbook', name: 'Has a runbook', description: 'Responders have a runbook to start from.', scorecard: PRODUCTION, level: 1, expression: 'has(runbook)', kinds: OPERATED },
  { key: 'latency-error-monitors', name: 'Latency and error monitors', description: 'Monitors watch both latency and errors.', scorecard: PRODUCTION, level: 2, expression: 'monitors.latency > 0 and monitors.errors > 0', kinds: SERVICE },
  { key: 'paging-monitors', name: 'Monitors page on-call', description: 'At least one monitor pages the on-call rotation.', scorecard: PRODUCTION, level: 2, expression: 'monitors.paging > 0', kinds: SERVICE },
  { key: 'has-slo', name: 'Has an SLO', description: 'A service level objective defines what good looks like.', scorecard: PRODUCTION, level: 2, expression: 'slos.count > 0', kinds: SERVICE },
  { key: 'has-docs', name: 'Has docs', description: 'Documentation is linked from the catalog.', scorecard: OWNERSHIP, level: 2, expression: 'has(docs)', kinds: ['service', 'system', 'api'] },
  { key: 'has-repo', name: 'Has a repository', description: 'The source repository is linked.', scorecard: OWNERSHIP, level: 2, expression: 'has(repo)', kinds: SERVICE },
  { key: 'tracing-enabled', name: 'Sends traces', description: 'APM traces arrived in the last 7 days.', scorecard: OBSERVABILITY, level: 2, expression: 'apm.lastSeenHours <= 168', kinds: SERVICE },
  { key: 'has-dashboards', name: 'Has a dashboard', description: 'A dashboard shows the service.', scorecard: OBSERVABILITY, level: 3, expression: 'dashboards.count > 0', kinds: SERVICE },
  { key: 'logs-correlated', name: 'Logs carry trace ids', description: 'Logs in the last day include trace ids, linking them to traces.', scorecard: OBSERVABILITY, level: 3, expression: 'logs.withTrace > 0', kinds: SERVICE },
  { key: 'deploys-tracked', name: 'Deployments tracked', description: 'Deployment events arrived in the last 30 days.', scorecard: OBSERVABILITY, level: 3, expression: 'deploys.last30d > 0', kinds: SERVICE },
  { key: 'no-stale-critical-alerts', name: 'No stale critical alerts', description: 'No critical alert has been open for more than 7 days.', scorecard: PRODUCTION, level: 3, expression: 'alerts.staleCritical == 0', kinds: SERVICE },
];

const seeded = new WeakSet<object>();

export async function ensureBuiltinRules(ctx: Ctx): Promise<void> {
  if (seeded.has(ctx)) return;
  await ctx.db
    .insert(catalogScorecardRules)
    .values(BUILTIN_RULES.map((r) => ({ ...r, builtin: true, enabled: true })))
    .onConflictDoNothing({ target: catalogScorecardRules.key });
  seeded.add(ctx);
}

const ruleLevel = (n: number): 1 | 2 | 3 => (n >= 3 ? 3 : n <= 1 ? 1 : 2);
const ruleKinds = (k: string[]): EntityKind[] => k.filter(isEntityKind);

function toRule(r: RuleRow, stats?: ScorecardRule['stats']): ScorecardRule {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    scorecard: r.scorecard,
    level: ruleLevel(r.level),
    builtin: r.builtin,
    expression: r.expression,
    enabled: r.enabled,
    kinds: ruleKinds(r.kinds),
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
    stats: stats ?? { pass: 0, fail: 0, error: 0 },
  };
}

const builtinOrder = new Map(BUILTIN_RULES.map((r, i) => [r.key, i]));
const sortRules = (a: ScorecardRule, b: ScorecardRule) =>
  a.level - b.level || (builtinOrder.get(a.key) ?? 999) - (builtinOrder.get(b.key) ?? 999) || a.name.localeCompare(b.name);

export async function listRules(ctx: Ctx): Promise<ScorecardRule[]> {
  await ensureBuiltinRules(ctx);
  const [list, stats] = await Promise.all([
    ctx.db.select().from(catalogScorecardRules),
    ctx.db
      .select({ ruleId: catalogScorecardResults.ruleId, outcome: catalogScorecardResults.outcome, n: sql<number>`count(*)::int` })
      .from(catalogScorecardResults)
      .groupBy(catalogScorecardResults.ruleId, catalogScorecardResults.outcome),
  ]);
  const byRule = new Map<string, ScorecardRule['stats']>();
  for (const s of stats) {
    const cur = byRule.get(s.ruleId) ?? { pass: 0, fail: 0, error: 0 };
    if (s.outcome === 'pass' || s.outcome === 'fail' || s.outcome === 'error') cur[s.outcome] += Number(s.n);
    byRule.set(s.ruleId, cur);
  }
  return list.map((r) => toRule(r, byRule.get(r.id))).sort(sortRules);
}

function checkExpression(expression: string): void {
  const v = validateRule(expression, FACT_PATHS);
  if (!v.ok) throw badRequest(`Invalid expression: ${v.error}${v.position !== null ? ` (at position ${v.position + 1})` : ''}`);
  if (v.unknownPaths.length) throw badRequest(`Unknown fact${v.unknownPaths.length > 1 ? 's' : ''}: ${v.unknownPaths.join(', ')}`);
}

export async function createRule(ctx: Ctx, input: ScorecardRuleInput): Promise<ScorecardRule> {
  await ensureBuiltinRules(ctx);
  checkExpression(input.expression);
  const base = slug(input.name).slice(0, 60) || 'rule';
  const taken = new Set((await ctx.db.select({ key: catalogScorecardRules.key }).from(catalogScorecardRules)).map((r) => r.key));
  let key = base;
  for (let i = 2; taken.has(key); i++) key = `${base}-${i}`;
  const [row] = await ctx.db
    .insert(catalogScorecardRules)
    .values({
      key,
      name: input.name,
      description: input.description ?? '',
      scorecard: input.scorecard,
      level: input.level,
      expression: input.expression,
      enabled: input.enabled ?? true,
      kinds: input.kinds?.length ? input.kinds : ['service'],
    })
    .returning();
  await rescore(ctx);
  return toRule(row);
}

export async function updateRule(ctx: Ctx, id: string, patch: Partial<ScorecardRuleInput>): Promise<ScorecardRule> {
  const [cur] = await ctx.db.select().from(catalogScorecardRules).where(eq(catalogScorecardRules.id, id));
  if (!cur) throw notFound('Rule');
  if (patch.expression !== undefined) checkExpression(patch.expression);
  const set: Partial<typeof catalogScorecardRules.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.scorecard !== undefined) set.scorecard = patch.scorecard;
  if (patch.level !== undefined) set.level = patch.level;
  if (patch.expression !== undefined) set.expression = patch.expression;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (patch.kinds !== undefined) set.kinds = patch.kinds.length ? patch.kinds : ['service'];
  const [row] = await ctx.db.update(catalogScorecardRules).set(set).where(eq(catalogScorecardRules.id, id)).returning();
  await rescore(ctx);
  return toRule(row);
}

export async function deleteRule(ctx: Ctx, id: string): Promise<ScorecardRule> {
  const [cur] = await ctx.db.select().from(catalogScorecardRules).where(eq(catalogScorecardRules.id, id));
  if (!cur) throw notFound('Rule');
  if (cur.builtin) throw badRequest('Built-in rules can be disabled but not deleted');
  await ctx.db.delete(catalogScorecardRules).where(eq(catalogScorecardRules.id, id));
  await rescore(ctx);
  return toRule(cur);
}

// ---------------------------------------------------------------- scoring

/** Level: highest level whose rules (and all lower levels' rules) all pass. Null without rules. */
export function scoreOf(results: { level: number; outcome: string }[]): EntityScore | null {
  if (!results.length) return null;
  const passed = results.filter((r) => r.outcome === 'pass').length;
  let level: Level = 0;
  for (const l of [1, 2, 3] as const) {
    if (results.every((r) => r.level !== l || r.outcome === 'pass')) level = l;
    else break;
  }
  return { level, score: passed / results.length, passed, total: results.length };
}

interface CompiledRule {
  rule: ScorecardRule;
  node: RuleNode | null;
  error: string | null;
}

function compile(rules: ScorecardRule[]): CompiledRule[] {
  return rules.map((rule) => {
    try {
      return { rule, node: parseRule(rule.expression), error: null };
    } catch (err) {
      return { rule, node: null, error: (err as Error).message };
    }
  });
}

function evaluateEntity(compiled: CompiledRule[], f: EntityFacts, e: { kind: string; name: string; oncallServiceId?: string | null }): RuleResult[] {
  const out: RuleResult[] = [];
  for (const c of compiled) {
    if (!c.rule.kinds.includes(f.kind)) continue;
    const r = c.node ? evaluateRule(c.node, f as unknown as Record<string, unknown>) : { outcome: 'error' as const, message: c.error };
    out.push({
      ruleId: c.rule.id,
      key: c.rule.key,
      name: c.rule.name,
      description: c.rule.description,
      scorecard: c.rule.scorecard,
      level: c.rule.level,
      outcome: r.outcome,
      message: r.message,
      improve: r.outcome === 'pass' ? null : c.rule.builtin ? improveLink(c.rule.key, e) : null,
    });
  }
  return out;
}

/** Updates the definition-derived facts (owner, tier, links…) from the current entities. */
export function refreshDefinitionFacts(f: EntityFacts, e: CatalogEntity): EntityFacts {
  return {
    ...f,
    title: e.title,
    description: e.description,
    owner: e.owner,
    tier: e.tier,
    lifecycle: e.lifecycle,
    system: e.system,
    type: e.type,
    language: e.languages[0] ?? null,
    languages: e.languages,
    tags: e.tags,
    runbook: e.runbookUrl,
    repo: e.repoUrl,
    docs: e.docsUrl,
    chat: e.chatChannel,
    sources: [...new Set([...e.sources, ...f.sources.filter((s) => s === 'logs')])],
    oncall: { ...f.oncall, service: e.oncallServiceName, inferred: e.oncallInferred, ...(e.oncallServiceName ? {} : { policy: null, people: 0 }) },
    dependencies: { ...f.dependencies, declared: e.relations.length },
  };
}

const today = (now: number) => new Date(now).toISOString().slice(0, 10);

async function chunked<T>(items: T[], fn: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += CHUNK) await fn(items.slice(i, i + CHUNK));
}

/** Scores every entity's facts against the enabled rules and stores results and today's history. */
async function storeScores(ctx: Ctx, facts: Map<string, EntityFacts>, snap: CatalogSnapshot, now: number): Promise<number> {
  const rules = (await listRules(ctx)).filter((r) => r.enabled);
  const compiled = compile(rules);
  const runAt = new Date(now);
  const results: (typeof catalogScorecardResults.$inferInsert)[] = [];
  const history: (typeof catalogScorecardHistory.$inferInsert)[] = [];
  const day = today(now);
  for (const [ref, f] of facts) {
    const e = snap.byRef.get(ref);
    const res = evaluateEntity(compiled, f, { kind: f.kind, name: f.name, oncallServiceId: e?.oncallServiceId ?? null });
    for (const r of res) results.push({ entityRef: ref, ruleId: r.ruleId, outcome: r.outcome, message: r.message, evaluatedAt: runAt });
    const score = scoreOf(res);
    if (score) history.push({ day, entityRef: ref, owner: f.owner, level: score.level, score: score.score, passed: score.passed, total: score.total });
  }
  await chunked(results, (c) =>
    ctx.db
      .insert(catalogScorecardResults)
      .values(c)
      .onConflictDoUpdate({
        target: [catalogScorecardResults.entityRef, catalogScorecardResults.ruleId],
        set: { outcome: sql`excluded.outcome`, message: sql`excluded.message`, evaluatedAt: sql`excluded.evaluated_at` },
      }),
  );
  await ctx.db.delete(catalogScorecardResults).where(lt(catalogScorecardResults.evaluatedAt, runAt));
  await ctx.db.delete(catalogScorecardHistory).where(eq(catalogScorecardHistory.day, day));
  await chunked(history, (c) => ctx.db.insert(catalogScorecardHistory).values(c).onConflictDoNothing());
  await ctx.db.delete(catalogScorecardHistory).where(lt(catalogScorecardHistory.day, today(now - HISTORY_DAYS * DAY)));
  return results.length;
}

async function storedFacts(ctx: Ctx): Promise<{ facts: Map<string, EntityFacts>; evaluatedAt: number | null }> {
  const list = await ctx.db.select().from(catalogFacts);
  let evaluatedAt: number | null = null;
  const facts = new Map<string, EntityFacts>();
  for (const r of list) {
    facts.set(r.entityRef, r.facts as unknown as EntityFacts);
    evaluatedAt = Math.max(evaluatedAt ?? 0, r.evaluatedAt.getTime());
  }
  return { facts, evaluatedAt };
}

/** Facts for the current entities: stored telemetry facts with definition fields refreshed. */
export async function currentFacts(ctx: Ctx, snap: CatalogSnapshot): Promise<{ facts: Map<string, EntityFacts>; evaluatedAt: number | null; evaluated: Set<string> }> {
  const stored = await storedFacts(ctx);
  const facts = new Map<string, EntityFacts>();
  const evaluated = new Set<string>();
  for (const e of snap.entities) {
    const known = stored.facts.get(e.ref);
    if (known) evaluated.add(e.ref);
    facts.set(e.ref, refreshDefinitionFacts(known ?? emptyFacts(e), e));
  }
  return { facts, evaluatedAt: stored.evaluatedAt, evaluated };
}

/** Re-scores from stored facts (after rule or definition changes), without querying telemetry. */
export async function rescore(ctx: Ctx, now = Date.now()): Promise<void> {
  await ctx.mutex.run('catalog:evaluate', async () => {
    const snap = await loadCatalog(ctx);
    const { facts } = await currentFacts(ctx, snap);
    await storeScores(ctx, facts, snap, now);
  });
}

/** Full evaluation: gathers facts from telemetry, monitors, SLOs, paging… then scores everything. */
export async function evaluateCatalog(ctx: Ctx, now = Date.now()): Promise<{ entities: number; results: number; evaluatedAt: number }> {
  return ctx.mutex.run('catalog:evaluate', async () => {
    await ensureBuiltinRules(ctx);
    const snap = await loadCatalog(ctx);
    const { facts } = await computeFacts(ctx, snap, now);
    const runAt = new Date(now);
    const factRows = [...facts.entries()].map(([ref, f]) => ({ entityRef: ref, kind: f.kind, name: f.name, sources: f.sources, facts: f as unknown as Record<string, unknown>, evaluatedAt: runAt }));
    await chunked(factRows, (c) =>
      ctx.db
        .insert(catalogFacts)
        .values(c)
        .onConflictDoUpdate({
          target: catalogFacts.entityRef,
          set: { kind: sql`excluded.kind`, name: sql`excluded.name`, sources: sql`excluded.sources`, facts: sql`excluded.facts`, evaluatedAt: sql`excluded.evaluated_at` },
        }),
    );
    await ctx.db.delete(catalogFacts).where(lt(catalogFacts.evaluatedAt, runAt));
    // Entities discovered in logs only now show up in the snapshot.
    const scored = facts.size === snap.entities.length ? snap : await loadCatalog(ctx);
    const results = await storeScores(ctx, facts, scored, now);
    return { entities: facts.size, results, evaluatedAt: now };
  });
}

/** Current score of every entity, from stored results of enabled rules. */
export async function scoresByRef(ctx: Ctx): Promise<Map<string, EntityScore>> {
  const list = await ctx.db
    .select({ ref: catalogScorecardResults.entityRef, outcome: catalogScorecardResults.outcome, level: catalogScorecardRules.level })
    .from(catalogScorecardResults)
    .innerJoin(catalogScorecardRules, eq(catalogScorecardRules.id, catalogScorecardResults.ruleId))
    .where(eq(catalogScorecardRules.enabled, true));
  const byRef = new Map<string, { level: number; outcome: string }[]>();
  for (const r of list) byRef.set(r.ref, [...(byRef.get(r.ref) ?? []), r]);
  const out = new Map<string, EntityScore>();
  for (const [ref, res] of byRef) {
    const s = scoreOf(res);
    if (s) out.set(ref, s);
  }
  return out;
}

// ---------------------------------------------------------------- views

export async function entityScorecard(ctx: Ctx, e: CatalogEntity, snap?: CatalogSnapshot): Promise<EntityScorecard> {
  const s = snap ?? (await loadCatalog(ctx));
  const [{ facts, evaluatedAt }, rules, history] = await Promise.all([
    currentFacts(ctx, s),
    listRules(ctx),
    ctx.db
      .select({ day: catalogScorecardHistory.day, level: catalogScorecardHistory.level, score: catalogScorecardHistory.score })
      .from(catalogScorecardHistory)
      .where(sql`${catalogScorecardHistory.entityRef} = ${e.ref} and ${catalogScorecardHistory.day} >= ${today(Date.now() - 30 * DAY)}`)
      .orderBy(asc(catalogScorecardHistory.day)),
  ]);
  const f = facts.get(e.ref) ?? null;
  const results = f ? evaluateEntity(compile(rules.filter((r) => r.enabled)), f, e) : [];
  return {
    ref: e.ref,
    score: scoreOf(results),
    rules: results,
    evaluatedAt,
    history: history.map((h) => ({ day: h.day, level: h.level, score: h.score })),
    facts: f,
  };
}

export async function previewRule(ctx: Ctx, expression: string, kinds: EntityKind[]): Promise<RulePreview> {
  const v = validateRule(expression, FACT_PATHS);
  const preview: RulePreview = { validation: { ok: v.ok, error: v.error, position: v.position, unknownPaths: v.unknownPaths }, pass: 0, fail: 0, error: 0, sample: [] };
  if (!v.ok) return preview;
  const node = parseRule(expression);
  const snap = await loadCatalog(ctx);
  const { facts } = await currentFacts(ctx, snap);
  const kindSet = new Set(kinds.length ? kinds : ['service']);
  const sample: RulePreview['sample'] = [];
  for (const [ref, f] of facts) {
    if (!kindSet.has(f.kind)) continue;
    const r = evaluateRule(node, f as unknown as Record<string, unknown>);
    preview[r.outcome] += 1;
    sample.push({ ref, outcome: r.outcome, message: r.message });
  }
  const rank = { error: 0, fail: 1, pass: 2 };
  preview.sample = sample.sort((a, b) => rank[a.outcome] - rank[b.outcome] || a.ref.localeCompare(b.ref)).slice(0, 25);
  return preview;
}

const UNOWNED = 'Unowned';

export async function scorecardsOverview(ctx: Ctx, opts: { days?: number } = {}): Promise<ScorecardsOverview> {
  const days = Math.min(Math.max(opts.days ?? 30, 1), HISTORY_DAYS);
  const [rules, snap, scores, hist, evaluated] = await Promise.all([
    listRules(ctx),
    loadCatalog(ctx),
    scoresByRef(ctx),
    ctx.db
      .select()
      .from(catalogScorecardHistory)
      .where(gte(catalogScorecardHistory.day, today(Date.now() - (days - 1) * DAY))),
    ctx.db.select({ at: sql<string>`max(${catalogFacts.evaluatedAt})` }).from(catalogFacts),
  ]);
  const enabled = rules.filter((r) => r.enabled);
  const scorecards = [...new Set([...SCORECARD_ORDER.filter((s) => rules.some((r) => r.scorecard === s)), ...rules.map((r) => r.scorecard)])];
  const entities: ScorecardsOverview['entities'] = [];
  for (const e of snap.entities) {
    const score = scores.get(e.ref);
    if (score) entities.push({ ref: e.ref, kind: e.kind, name: e.name, owner: e.owner, score });
  }
  const levels: [number, number, number, number] = [0, 0, 0, 0];
  for (const e of entities) levels[e.score.level] += 1;
  const avgScore = entities.length ? entities.reduce((s, e) => s + e.score.score, 0) / entities.length : 0;

  // Failing rules per owner.
  const failing = await ctx.db
    .select({ ref: catalogScorecardResults.entityRef, ruleId: catalogScorecardResults.ruleId })
    .from(catalogScorecardResults)
    .where(sql`${catalogScorecardResults.outcome} <> 'pass'`);
  const ownerOf = new Map(entities.map((e) => [e.ref, e.owner ?? UNOWNED]));
  const ruleById = new Map(enabled.map((r) => [r.id, r]));
  const teams = new Map<string, TeamRollup & { scoreSum: number; fails: Map<string, number> }>();
  for (const e of entities) {
    const owner = e.owner ?? UNOWNED;
    let t = teams.get(owner);
    if (!t) teams.set(owner, (t = { owner, entities: 0, avgScore: 0, levels: [0, 0, 0, 0], failing: [], scoreSum: 0, fails: new Map() }));
    t.entities += 1;
    t.scoreSum += e.score.score;
    t.levels[e.score.level] += 1;
  }
  for (const f of failing) {
    const owner = ownerOf.get(f.ref);
    const t = owner ? teams.get(owner) : undefined;
    if (t && ruleById.has(f.ruleId)) t.fails.set(f.ruleId, (t.fails.get(f.ruleId) ?? 0) + 1);
  }
  const teamList: TeamRollup[] = [...teams.values()]
    .map(({ scoreSum, fails, ...t }) => ({
      ...t,
      avgScore: t.entities ? scoreSum / t.entities : 0,
      failing: [...fails.entries()]
        .map(([id, count]) => ({ key: ruleById.get(id)!.key, name: ruleById.get(id)!.name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 3),
    }))
    .sort((a, b) => (a.owner === UNOWNED ? 1 : 0) - (b.owner === UNOWNED ? 1 : 0) || a.avgScore - b.avgScore || a.owner.localeCompare(b.owner));

  const byDay = new Map<string, { sum: number; n: number; levels: [number, number, number, number] }>();
  for (const h of hist) {
    let d = byDay.get(h.day);
    if (!d) byDay.set(h.day, (d = { sum: 0, n: 0, levels: [0, 0, 0, 0] }));
    d.sum += h.score;
    d.n += 1;
    d.levels[Math.min(Math.max(h.level, 0), 3)] += 1;
  }
  const trend = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, d]) => ({ day, avgScore: d.n ? d.sum / d.n : 0, levels: d.levels }));
  const at = evaluated[0]?.at;
  return {
    rules,
    scorecards,
    levels,
    avgScore,
    entities: entities.sort((a, b) => a.score.score - b.score.score || a.ref.localeCompare(b.ref)),
    teams: teamList,
    trend,
    evaluatedAt: toMs(at),
  };
}
