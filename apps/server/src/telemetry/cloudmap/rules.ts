// Infrastructure alert rules: resources created or deleted outside change management (no
// deployment or CI event nearby), resources missing required tags, and public exposure turned on.
// Rules page an on-call service with createAlert (dedup key `cloudmap:<rule id>:<resource id>`) and/or notify
// channels.
import { and, asc, eq, gt, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { alerts, changeEvents, cloudmapRules, cloudResourceChanges, cloudResources, cloudResourceVersions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { createAlert, resolveAlert } from '../../engine/alerts';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  RULE_KIND_LABELS,
  resourceTypeInfo,
  type ChangeAction,
  type CloudMapRule,
  type RuleConfig,
  type RuleHit,
  type RuleKind,
  type RuleScope,
} from '../../shared/cloudmap';
import type { Severity } from '../../shared/types';
import { exposureOf } from './graph';

type RuleRow = typeof cloudmapRules.$inferSelect;

const MINUTE = 60_000;
const DAY = 86_400_000;
export const DEFAULT_WINDOW_MINUTES = 30;
export const DEFAULT_REQUIRED_TAGS = ['team', 'env'];
/** A new rule also evaluates the changes of the day before it was created. */
const FIRST_LOOKBACK_MS = DAY;
/** Alerts or notices one rule sends per run (the rest follow in the next runs). */
export const MAX_FIRES_PER_RUN = 25;
/** Untagged rules re-check the whole catalog at most this often. */
const UNTAGGED_EVERY_MS = 5 * MINUTE;
const TEST_LOOKBACK_MS = 7 * DAY;
const MAX_HITS = 200;

/** Sources of change events that stand for change management (CI/CD, infrastructure as code, change requests). */
const CHANGE_MANAGEMENT_SOURCES = new Set([
  'ci',
  'cd',
  'github',
  'github-actions',
  'gitlab',
  'jenkins',
  'circleci',
  'buildkite',
  'azure-devops',
  'bitbucket',
  'terraform',
  'terraform-cloud',
  'pulumi',
  'cloudformation',
  'cdk',
  'crossplane',
  'argocd',
  'flux',
  'spinnaker',
  'octopus',
  'harness',
  'servicenow',
  'jira',
]);
const CHANGE_MANAGEMENT_TAGS = ['change_request', 'change_id', 'ci_pipeline', 'pipeline', 'pipeline_id', 'terraform_run', 'iac'];

export const RULE_SEVERITY: Record<CloudMapRule['severity'], Severity> = { critical: 'critical', high: 'high', low: 'warning' };

export function ruleToApi(r: RuleRow): CloudMapRule {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    kind: r.kind as RuleKind,
    config: (r.config ?? {}) as RuleConfig,
    serviceId: r.serviceId,
    channelIds: r.channelIds ?? [],
    severity: (['critical', 'high', 'low'].includes(r.severity) ? r.severity : 'high') as CloudMapRule['severity'],
    lastRunAt: r.lastRunAt?.toISOString() ?? null,
    lastFiredAt: r.lastFiredAt?.toISOString() ?? null,
    violations: r.violations,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export function inScope(r: { provider: string; type: string; account: string | null; region: string | null }, scope: RuleScope | undefined): boolean {
  if (!scope) return true;
  const has = (list: string[] | undefined, v: string | null) => !list?.length || (v !== null && list.includes(v));
  return has(scope.providers, r.provider) && has(scope.types, r.type) && has(scope.accounts, r.account) && has(scope.regions, r.region);
}

const label = (r: { type: string; name: string }) => `${resourceTypeInfo(r.type).label} ${r.name}`;
const utcMinute = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// ---------------------------------------------------------------- evaluation

interface Evaluation {
  /** Resources to alert on (new this run). */
  hits: RuleHit[];
  /** Untagged: every resource currently violating. */
  violating?: string[];
  /** Change rules: changes up to this time were evaluated. */
  cursor?: Date;
}

type ChangeRow = typeof cloudResourceChanges.$inferSelect;

const MAX_CHANGES_PER_RUN = 5000;

async function changesBetween(ctx: Ctx, from: Date, to: Date, actions: ChangeAction[]): Promise<ChangeRow[]> {
  if (to <= from) return [];
  return ctx.db
    .select()
    .from(cloudResourceChanges)
    .where(and(gt(cloudResourceChanges.at, from), lte(cloudResourceChanges.at, to), inArray(cloudResourceChanges.action, actions)))
    .orderBy(asc(cloudResourceChanges.at))
    .limit(MAX_CHANGES_PER_RUN);
}

/** Where the next run starts: `to`, or the last change read when the run hit its limit. */
const nextCursor = (rows: ChangeRow[], from: Date, to: Date): Date => (rows.length >= MAX_CHANGES_PER_RUN ? rows.at(-1)!.at : to > from ? to : from);

/**
 * True when a deployment, CI or infrastructure-as-code event happened within `windowMs` of `at`,
 * for the resource's service or for no service in particular (a checkout deploy does not explain
 * a new untagged instance).
 */
async function managedAround(ctx: Ctx, at: Date, windowMs: number, service: string | null): Promise<boolean> {
  const tagged = sql.join(
    CHANGE_MANAGEMENT_TAGS.map((t) => sql`(${changeEvents.tags} ->> ${t}) is not null`),
    sql` or `,
  );
  const rows = await ctx.db
    .select({ id: changeEvents.id, kind: changeEvents.kind, source: changeEvents.source })
    .from(changeEvents)
    .where(
      and(
        gte(changeEvents.ts, new Date(at.getTime() - windowMs)),
        lte(changeEvents.ts, new Date(at.getTime() + windowMs)),
        ne(changeEvents.source, 'cloudmap'),
        service ? or(isNull(changeEvents.service), eq(changeEvents.service, service)) : isNull(changeEvents.service),
        or(eq(changeEvents.kind, 'deployment'), inArray(changeEvents.source, [...CHANGE_MANAGEMENT_SOURCES]), sql`(${tagged})`),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function evalUnmanaged(ctx: Ctx, rule: RuleRow, now: number, from: Date): Promise<Evaluation> {
  const config = (rule.config ?? {}) as RuleConfig;
  const windowMs = Math.max(0, config.windowMinutes ?? DEFAULT_WINDOW_MINUTES) * MINUTE;
  // Wait out the window: a pipeline may report its run after the resource appeared.
  const to = new Date(now - windowMs);
  const actions = config.actions?.length ? config.actions : (['created', 'deleted'] as ChangeAction[]);
  const rows = await changesBetween(ctx, from, to, actions);
  const hits: RuleHit[] = [];
  const managed = new Map<string, boolean>();
  for (const c of rows) {
    if (!inScope(c, config.scope)) continue;
    const key = `${c.at.getTime()}|${c.service ?? ''}`;
    if (!managed.has(key)) managed.set(key, await managedAround(ctx, c.at, windowMs, c.service));
    if (managed.get(key)) continue;
    hits.push({ resourceId: c.resourceId, name: c.name, type: c.type, reason: `${label(c)} ${c.action} at ${utcMinute(c.at)} with no deployment or CI event within ${Math.round(windowMs / MINUTE)} minutes` });
  }
  return { hits, cursor: nextCursor(rows, from, to) };
}

async function evalExposure(ctx: Ctx, rule: RuleRow, now: number, from: Date): Promise<Evaluation> {
  const config = (rule.config ?? {}) as RuleConfig;
  const to = new Date(now);
  const all = await changesBetween(ctx, from, to, ['created', 'changed']);
  const rows = all.filter((c) => inScope(c, config.scope));
  const hits: RuleHit[] = [];
  const ids = [...new Set(rows.map((r) => r.resourceId))];
  if (ids.length) {
    // The version each change started (valid_from = at) and the one it ended (valid_to = at).
    const versions = await ctx.db
      .select()
      .from(cloudResourceVersions)
      .where(and(inArray(cloudResourceVersions.resourceId, ids), or(gt(cloudResourceVersions.validFrom, from), gt(cloudResourceVersions.validTo, from))));
    const byResource = new Map<string, typeof versions>();
    for (const v of versions) {
      const list = byResource.get(v.resourceId) ?? [];
      list.push(v);
      byResource.set(v.resourceId, list);
    }
    for (const c of rows) {
      const list = byResource.get(c.resourceId) ?? [];
      const after = list.find((v) => v.validFrom.getTime() === c.at.getTime());
      const before = list.find((v) => v.validTo?.getTime() === c.at.getTime());
      if (!after) continue;
      const attrsOf = (v: (typeof list)[number] | undefined) => ((v?.data as { attrs?: Record<string, unknown> } | undefined)?.attrs ?? {}) as Record<string, unknown>;
      const exposed = exposureOf({ type: c.type, attrs: attrsOf(after) });
      const was = before ? exposureOf({ type: c.type, attrs: attrsOf(before) }) : null;
      if (exposed && !was) hits.push({ resourceId: c.resourceId, name: c.name, type: c.type, reason: `${label(c)} became reachable from the internet: ${exposed}` });
    }
  }
  return { hits, cursor: nextCursor(all, from, to) };
}

async function evalUntagged(ctx: Ctx, rule: RuleRow): Promise<Evaluation> {
  const config = (rule.config ?? {}) as RuleConfig;
  const required = (config.requiredTags?.length ? config.requiredTags : DEFAULT_REQUIRED_TAGS).filter(Boolean);
  const rows = await ctx.db
    .select({ id: cloudResources.id, name: cloudResources.name, type: cloudResources.type, provider: cloudResources.provider, account: cloudResources.account, region: cloudResources.region, tags: cloudResources.tags })
    .from(cloudResources)
    .where(isNull(cloudResources.deletedAt));
  const violating: string[] = [];
  const hits: RuleHit[] = [];
  for (const r of rows) {
    const info = resourceTypeInfo(r.type);
    // Telemetry-derived resources and pods carry no cloud tags of their own.
    if (!config.scope?.providers?.length && r.provider === 'apm') continue;
    if (info.ephemeral) continue;
    if (!inScope(r, config.scope)) continue;
    const missing = required.filter((k) => !(r.tags ?? {})[k]);
    if (!missing.length) continue;
    violating.push(r.id);
    hits.push({ resourceId: r.id, name: r.name, type: r.type, reason: `${label(r)} has no ${missing.join(', ')} tag${missing.length > 1 ? 's' : ''}` });
  }
  return { hits, violating };
}

/** The hits of a rule without side effects: the last 7 days of changes, or the resources violating now. */
export async function testRule(ctx: Ctx, rule: RuleRow, now = Date.now()): Promise<RuleHit[]> {
  const from = new Date(now - TEST_LOOKBACK_MS);
  const ev = rule.kind === 'unmanaged_change' ? await evalUnmanaged(ctx, rule, now, from) : rule.kind === 'public_exposure' ? await evalExposure(ctx, rule, now, from) : await evalUntagged(ctx, rule);
  return ev.hits.slice(0, MAX_HITS);
}

// ---------------------------------------------------------------- firing

/** One alert (and notice thread) per rule and resource: an untagged rule resolves only its own. */
const alertKey = (ruleId: string, resourceId: string) => `cloudmap:${ruleId}:${resourceId}`.slice(0, 255);

async function fire(ctx: Ctx, rule: RuleRow, hit: RuleHit): Promise<void> {
  const title = `${RULE_KIND_LABELS[rule.kind as RuleKind] ?? rule.kind}: ${label(hit)}`;
  const url = `/cloud-map/catalog?resource=${encodeURIComponent(hit.resourceId)}`;
  if (rule.serviceId) {
    await createAlert(ctx, {
      serviceId: rule.serviceId,
      summary: title,
      details: `${hit.reason}\n\nRule: ${rule.name}\n${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
      severity: RULE_SEVERITY[rule.severity as CloudMapRule['severity']] ?? 'high',
      source: 'cloudmap',
      dedupKey: alertKey(rule.id, hit.resourceId),
      meta: { resource: hit.resourceId, rule: rule.id, kind: rule.kind },
    });
  }
  if (rule.channelIds?.length) {
    await notifyChannels(
      ctx,
      rule.channelIds,
      noticeMessage(ctx, {
        title,
        text: hit.reason,
        url,
        state: 'triggered',
        severity: RULE_SEVERITY[rule.severity as CloudMapRule['severity']] ?? 'high',
        fields: [
          { name: 'Rule', value: rule.name },
          { name: 'Resource', value: hit.resourceId },
        ],
        dedupKey: alertKey(rule.id, hit.resourceId),
      }),
    );
  }
}

/** Resolves what an untagged rule raised for a resource that is tagged (or gone) now. */
async function settle(ctx: Ctx, rule: RuleRow, resourceId: string): Promise<void> {
  if (rule.serviceId) {
    const open = await ctx.db
      .select({ id: alerts.id, meta: alerts.meta })
      .from(alerts)
      .where(and(eq(alerts.serviceId, rule.serviceId), eq(alerts.dedupKey, alertKey(rule.id, resourceId)), ne(alerts.status, 'resolved')));
    for (const a of open) {
      if ((a.meta as Record<string, unknown> | null)?.rule !== rule.id) continue;
      await resolveAlert(ctx, a.id, { via: 'cloudmap', name: 'Opsvorn cloud map' });
    }
  }
  if (rule.channelIds?.length) {
    await notifyChannels(
      ctx,
      rule.channelIds,
      noticeMessage(ctx, { title: `Resolved: ${RULE_KIND_LABELS.untagged}`, text: `${resourceId} has the required tags now (or is gone).`, url: `/cloud-map/catalog?resource=${encodeURIComponent(resourceId)}`, state: 'resolved', severity: 'info', dedupKey: alertKey(rule.id, resourceId) }),
    );
  }
}

/** Runs one rule now: evaluates, fires for new hits and stores its cursor and state. Returns the alerts or notices sent. */
export async function runRule(ctx: Ctx, rule: RuleRow, now = Date.now()): Promise<number> {
  const firstFrom = new Date(rule.createdAt.getTime() - FIRST_LOOKBACK_MS);
  const from = rule.cursorAt ?? firstFrom;
  let ev: Evaluation;
  if (rule.kind === 'unmanaged_change') ev = await evalUnmanaged(ctx, rule, now, from);
  else if (rule.kind === 'public_exposure') ev = await evalExposure(ctx, rule, now, from);
  else if (rule.kind === 'untagged') ev = await evalUntagged(ctx, rule);
  else return 0;

  let fired = 0;
  const firing = new Set(rule.firing ?? []);
  if (rule.kind === 'untagged') {
    const violating = new Set(ev.violating ?? []);
    for (const id of [...firing]) {
      if (violating.has(id)) continue;
      try {
        await settle(ctx, rule, id);
      } catch (err) {
        ctx.log.warn(`cloud map rule ${rule.name}: resolving ${id} failed: ${errorMessage(err)}`);
      }
      firing.delete(id);
    }
    for (const hit of ev.hits) {
      if (firing.has(hit.resourceId) || fired >= MAX_FIRES_PER_RUN) continue;
      await fire(ctx, rule, hit);
      firing.add(hit.resourceId);
      fired++;
    }
  } else {
    const seen = new Set<string>();
    for (const hit of ev.hits) {
      if (seen.has(hit.resourceId)) continue;
      seen.add(hit.resourceId);
      if (fired >= MAX_FIRES_PER_RUN) break;
      await fire(ctx, rule, hit);
      fired++;
    }
  }
  await ctx.db
    .update(cloudmapRules)
    .set({
      lastRunAt: new Date(now),
      ...(fired ? { lastFiredAt: new Date(now) } : {}),
      ...(ev.cursor ? { cursorAt: ev.cursor } : {}),
      violations: rule.kind === 'untagged' ? (ev.violating?.length ?? 0) : fired,
      firing: [...firing].slice(0, 5000),
    })
    .where(eq(cloudmapRules.id, rule.id));
  return fired;
}

const lastUntagged = new WeakMap<Ctx, Map<string, number>>();

/** Runs every enabled rule (untagged rules at most every 5 minutes). One failing rule does not stop the others. */
export async function runRules(ctx: Ctx, now = Date.now(), opts: { force?: boolean } = {}): Promise<number> {
  const rules = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.enabled, true));
  let ran = lastUntagged.get(ctx);
  if (!ran) lastUntagged.set(ctx, (ran = new Map()));
  let fired = 0;
  for (const rule of rules) {
    if (rule.kind === 'untagged' && !opts.force && now - (ran.get(rule.id) ?? 0) < UNTAGGED_EVERY_MS && now >= (ran.get(rule.id) ?? 0)) continue;
    try {
      fired += await runRule(ctx, rule, now);
      if (rule.kind === 'untagged') ran.set(rule.id, now);
    } catch (err) {
      ctx.log.warn(`cloud map rule ${rule.name} failed: ${errorMessage(err)}`);
    }
  }
  return fired;
}
