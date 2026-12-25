// Catalog actions: importing definitions, finding gaps (unowned, unpaged, silent, drift…) and
// creating a fully wired service (definition, on-call service, escalation policy, monitors).
import { eq } from 'drizzle-orm';
import { createMonitorSchema, createMonitorService } from '../../api/monitors';
import { parse } from '../../api/helpers';
import { targetNames } from '../../api/policies';
import type { AuthUser } from '../../auth';
import { escalationPolicies, escalationSteps, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import {
  entityRef,
  type CatalogGap,
  type CatalogGaps,
  type CreateServiceResult,
  type DefinitionImportItem,
  type DefinitionImportResult,
  type EntityInput,
  type EntityKind,
} from '../../shared/catalog';
import type { EscalationTarget } from '../../shared/types';
import { serviceMap } from '../traces/stats';
import { normField, parseDefinitions, toBackstage } from './definitions';
import { changedFields, getEntity, loadCatalog, resolveOncall, saveEntity, validEntityName, type CatalogSnapshot } from './entities';
import { catalogEdges } from './health';
import { currentFacts, rescore } from './scorecards';

const DAY = 86_400_000;

export function resourceKindsOf(snap: CatalogSnapshot): (name: string) => EntityKind | null {
  const kinds = new Map<string, EntityKind>();
  for (const e of snap.entities) if (e.kind === 'queue' || e.kind === 'datastore') kinds.set(e.name, e.kind);
  return (name) => kinds.get(name) ?? null;
}

// ---------------------------------------------------------------- import

/** Imports Backstage / Datadog / Opsvorn definitions (fields a document sets; others are kept). */
export async function importDefinitions(ctx: Ctx, content: string, opts: { dryRun: boolean; label?: string }): Promise<DefinitionImportResult> {
  const snap = await loadCatalog(ctx);
  const parsed = parseDefinitions(content, { label: opts.label, resourceKind: resourceKindsOf(snap) });
  const items: DefinitionImportItem[] = [];
  for (const p of parsed.entities) {
    const ref = entityRef(p.kind, p.name);
    const current = snap.byRef.get(ref) ?? null;
    const fields: EntityInput = {};
    for (const [k, v] of Object.entries(p.fields)) if (normField(v) !== 'null') (fields as Record<string, unknown>)[k] = v;
    const warnings = [...p.warnings];
    if (p.oncall) {
      const id = await resolveOncall(ctx, p.oncall);
      if (id) fields.oncallServiceId = id;
      else warnings.push(`${ref}: on-call service "${p.oncall}" not found`);
    }
    const base = { ref, kind: p.kind, name: p.name, format: p.format };
    if (current?.git) {
      items.push({ ...base, action: 'skipped', changes: [], warnings: [...warnings, `${ref} is managed in git (${current.git.repo}/${current.git.path}); change the file instead`] });
      continue;
    }
    const changes = changedFields(current, fields);
    const action: DefinitionImportItem['action'] = !current?.managedBy ? 'create' : changes.length ? 'update' : 'unchanged';
    const item: DefinitionImportItem = { ...base, action, changes, warnings };
    if (!opts.dryRun && action !== 'unchanged') {
      try {
        await saveEntity(ctx, p.kind, p.name, fields, { managedBy: 'api' });
      } catch (err) {
        item.action = 'skipped';
        item.warnings.push(`${ref}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    items.push(item);
  }
  if (!opts.dryRun && items.some((i) => i.action === 'create' || i.action === 'update')) await rescore(ctx);
  return { dryRun: opts.dryRun, items, warnings: parsed.warnings, errors: parsed.errors };
}

// ---------------------------------------------------------------- gaps

const sourceLabel: Record<string, string> = { apm: 'traces', logs: 'logs', rum: 'RUM', oncall: 'on-call' };

export async function catalogGaps(ctx: Ctx, now = Date.now()): Promise<CatalogGaps> {
  const snap = await loadCatalog(ctx);
  const [{ facts, evaluated }, map] = await Promise.all([currentFacts(ctx, snap), serviceMap(ctx, { from: now - DAY, to: now }).catch(() => null)]);
  const gap = (e: { ref: string; kind: EntityKind; name: string }, detail: string): CatalogGap => ({ ref: e.ref, kind: e.kind, name: e.name, detail });
  const tierRank = (t: string | null) => ({ critical: 0, high: 1, medium: 2, low: 3 })[t ?? ''] ?? 4;
  const telemetry = (sources: string[]) => sources.filter((s) => s === 'apm' || s === 'logs' || s === 'rum');

  const unowned = snap.entities
    .filter((e) => e.kind !== 'team' && !e.owner && telemetry(e.sources).length)
    .sort((a, b) => (facts.get(b.ref)?.apm?.requests ?? 0) - (facts.get(a.ref)?.apm?.requests ?? 0) || a.name.localeCompare(b.name))
    .map((e) => gap(e, `Seen in ${telemetry(e.sources).map((s) => sourceLabel[s]).join(', ')} without an owner`));

  const noOncall = snap.entities
    .filter((e) => (e.kind === 'service' || e.kind === 'datastore' || e.kind === 'queue') && e.owner && !e.oncallServiceId && e.lifecycle !== 'deprecated')
    .sort((a, b) => tierRank(a.tier) - tierRank(b.tier) || a.name.localeCompare(b.name))
    .map((e) => gap(e, `Owned by ${e.owner}${e.tier ? `, tier ${e.tier}` : ''}, but no on-call service is paged`));

  const orphanOncall = snap.orphanOncall.map((s) => ({ ref: `oncall:${s.id}`, kind: 'service' as const, name: s.name, detail: 'No catalog service maps to this on-call service' }));

  const silent = snap.entities
    .filter((e) => {
      if (e.kind !== 'service' || !e.managedBy || e.lifecycle === 'deprecated' || e.lifecycle === 'experimental') return false;
      // Telemetry facts come with the next evaluation; until then only what was never seen counts.
      if (!evaluated.has(e.ref)) return telemetry(e.sources).length === 0;
      const f = facts.get(e.ref);
      return !f?.apm && !(f?.logs.count ?? 0) && !(f?.rum.apps ?? 0);
    })
    .map((e) => gap(e, 'Defined, but no traces in 7 days, no logs in 24 hours and no RUM application'));

  const drift: CatalogGaps['drift'] = [];
  const { edges } = catalogEdges(snap, map);
  for (const edge of edges.values()) {
    if (edge.type !== 'dependsOn' && edge.type !== 'calls') continue;
    const src = snap.byRef.get(edge.source);
    if (edge.observed && !edge.declared && src?.managedBy && src.kind === 'service') {
      drift.push({ source: edge.source, target: edge.target, kind: 'undeclared', rps: edge.rps });
    } else if (edge.declared && !edge.observed && src?.sources.includes('apm') && snap.byRef.get(edge.target)?.sources.includes('apm')) {
      drift.push({ source: edge.source, target: edge.target, kind: 'unobserved', rps: null });
    }
  }
  drift.sort((a, b) => a.kind.localeCompare(b.kind) || (b.rps ?? 0) - (a.rps ?? 0) || a.source.localeCompare(b.source));

  const conflicts = snap.entities
    .filter((e) => e.conflicts.length)
    .map((e) => gap(e, `${e.conflicts.map((c) => c.field).join(', ')} changed both here and in ${e.git?.repo ?? 'git'}`));

  return { unowned, noOncall, orphanOncall, silent, drift: drift.slice(0, 500), conflicts };
}

// ---------------------------------------------------------------- create a service

export interface CreateServiceInput {
  name: string;
  title?: string | null;
  description?: string;
  owner?: string | null;
  tier?: string | null;
  lifecycle?: string | null;
  system?: string | null;
  language?: string | null;
  runbookUrl?: string | null;
  repoUrl?: string | null;
  docsUrl?: string | null;
  chatChannel?: string | null;
  tags?: string[];
  oncall:
    | { mode: 'none' }
    | { mode: 'existing'; serviceId: string }
    /** A new on-call service, escalating to an existing policy or to a new one notifying `targets`. */
    | { mode: 'new'; policyId?: string | null; targets?: EscalationTarget[] };
  monitors?: { latencyP95Ms?: number | null; errorRatePct?: number | null };
}

/** Creates the definition, on-call wiring and starter monitors of a new service in one go. */
export async function createService(ctx: Ctx, user: AuthUser, input: CreateServiceInput): Promise<CreateServiceResult> {
  const name = validEntityName(input.name);
  if (await getEntity(ctx, 'service', name).then((e) => e?.managedBy)) throw badRequest(`service:${name} is already in the catalog`);

  let oncallServiceId: string | null = null;
  let escalationPolicyId: string | null = null;
  if (input.oncall.mode === 'existing') {
    const [s] = await ctx.db.select({ id: services.id, policy: services.escalationPolicyId }).from(services).where(eq(services.id, input.oncall.serviceId));
    if (!s) throw badRequest('On-call service not found');
    oncallServiceId = s.id;
    escalationPolicyId = s.policy;
  } else if (input.oncall.mode === 'new') {
    const { policyId, targets } = input.oncall;
    if (policyId) {
      const [p] = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.id, policyId));
      if (!p) throw badRequest('Escalation policy not found');
      escalationPolicyId = p.id;
    } else if (targets?.length) {
      const names = await targetNames(ctx.db, targets);
      const missing = targets.filter((t) => !names.has(`${t.type}:${t.id}`));
      if (missing.length) throw badRequest(`Unknown escalation target(s): ${missing.map((t) => `${t.type} ${t.id}`).join(', ')}`);
      const [p] = await ctx.db
        .insert(escalationPolicies)
        .values({ name: `${input.title || name} escalation`, description: `Created with the ${name} service in the catalog.` })
        .returning({ id: escalationPolicies.id });
      await ctx.db.insert(escalationSteps).values({ policyId: p!.id, position: 0, delayMinutes: 15, targets });
      escalationPolicyId = p!.id;
    }
    const [s] = await ctx.db
      .insert(services)
      .values({ name: input.title || name, description: input.description ?? '', escalationPolicyId })
      .returning({ id: services.id });
    oncallServiceId = s!.id;
  }

  await saveEntity(
    ctx,
    'service',
    name,
    {
      title: input.title ?? null,
      description: input.description ?? '',
      owner: input.owner ?? null,
      tier: (input.tier ?? null) as EntityInput['tier'],
      lifecycle: input.lifecycle ?? null,
      system: input.system ?? null,
      languages: input.language ? [input.language.toLowerCase()] : [],
      runbookUrl: input.runbookUrl ?? null,
      repoUrl: input.repoUrl ?? null,
      docsUrl: input.docsUrl ?? null,
      chatChannel: input.chatChannel ?? null,
      tags: input.tags ?? [],
      oncallServiceId,
    },
    { managedBy: 'ui' },
  );

  const monitors: { id: string; name: string }[] = [];
  const svc = createMonitorService(ctx);
  const common = {
    type: 'apm' as const,
    intervalSeconds: 60,
    autoResolve: true,
    serviceId: oncallServiceId,
    tags: [`service:${name}`, ...(input.owner ? [`team:${input.owner}`] : [])],
    runbookUrl: input.runbookUrl ?? null,
  };
  const latency = input.monitors?.latencyP95Ms;
  if (latency) {
    const m = await svc.create(
      user,
      parse(createMonitorSchema, {
        ...common,
        name: `${name} p95 latency`,
        description: `95th percentile latency of ${name} requests (APM entry spans). Created from the catalog.`,
        severity: 'high',
        config: {
          queries: [{ name: 'a', source: 'spans', query: `service:${name}`, measure: { agg: 'p95', field: '@duration' }, entryOnly: true }],
          window: 300,
          aggregation: 'overall',
          thresholds: { critical: latency, warning: Math.round(latency * 0.7) },
          notifyOnWarn: true,
          message: `{{#is_alert}}${name} p95 latency is {{value}} ms (critical above {{threshold}} ms).{{/is_alert}}{{#is_recovery}}${name} latency is back to {{value}} ms.{{/is_recovery}}`,
        },
      }),
    );
    monitors.push({ id: m.id, name: m.name });
  }
  const errors = input.monitors?.errorRatePct;
  if (errors) {
    const m = await svc.create(
      user,
      parse(createMonitorSchema, {
        ...common,
        name: `${name} error rate`,
        description: `Share of failing ${name} requests (APM entry spans). Created from the catalog.`,
        severity: 'critical',
        config: {
          queries: [{ name: 'a', source: 'spans', query: `service:${name}`, measure: { agg: 'error_rate' }, entryOnly: true }],
          window: 300,
          aggregation: 'overall',
          thresholds: { critical: errors, warning: Math.max(errors / 2, 0.1) },
          notifyOnWarn: true,
          message: `{{#is_alert}}{{value}}% of ${name} requests failed (critical above {{threshold}}%).{{/is_alert}}{{#is_recovery}}${name} errors are back to {{value}}%.{{/is_recovery}}`,
        },
      }),
    );
    monitors.push({ id: m.id, name: m.name });
  }

  await rescore(ctx);
  const entity = (await getEntity(ctx, 'service', name))!;
  const [oncall] = oncallServiceId ? await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, oncallServiceId)) : [];
  const [policy] = escalationPolicyId ? await ctx.db.select({ name: escalationPolicies.name }).from(escalationPolicies).where(eq(escalationPolicies.id, escalationPolicyId)) : [];
  return {
    ref: entity.ref,
    oncallServiceId,
    oncallServiceName: oncall?.name ?? null,
    escalationPolicyId,
    escalationPolicyName: policy?.name ?? null,
    monitorIds: monitors.map((m) => m.id),
    monitors,
    definition: toBackstage(entity),
  };
}
