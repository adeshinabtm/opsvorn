// Experiment validation: the zod shape of an experiment and its definition, then the checks zod can't
// express (fault and target compatibility, fault parameters, references that must exist, guards).
import { CronExpressionParser } from 'cron-parser';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { telemetryQuerySchema } from '../api/query';
import { zId } from '../api/helpers';
import { channels, chaosClusters, chaosProxyRoutes, cloudAccounts, locations, monitors, services, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { validateCron } from '../engine/maintenance';
import { badRequest } from '../lib/util';
import {
  CHAOS_ENVIRONMENTS,
  type ChaosDefinition,
  type ChaosPolicy,
  type ChaosTimeWindow,
  DEFAULT_DEFINITION,
  FAULT_TYPES,
  faultParams,
  faultSpec,
  injectSeconds,
} from '../shared/chaos';
import { REDUCERS } from '../shared/query';
import { terminateAllowed } from './cloud';
import { namespaceError } from './k8s';

export const LIMITS = {
  targets: 20,
  steps: 50,
  checks: 20,
  detections: 20,
  stepSec: 4 * 3600,
  observeSec: 3600,
  recoverySec: 3600,
  detectionSec: 24 * 3600,
};

const zKey = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Ids are 1-40 letters, digits, "-" or "_"');
const zName = z.string().trim().max(200);
// RFC 1123 label, what Kubernetes namespaces and object names use.
const zK8sName = z.string().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/, 'Not a valid Kubernetes name');
const zRegion = z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/, 'Not an AWS region (for example us-east-1)');
const zTags = z.record(z.string().min(1).max(128), z.string().max(256));

const zSelector = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('host'), locationIds: z.array(z.string().min(1).max(100)).min(1).max(50), hostTags: zTags.optional() }),
  z.object({ kind: z.literal('proxy'), routeIds: z.array(zId).min(1).max(50) }),
  z.object({
    kind: z.literal('kubernetes'),
    clusterId: zId,
    namespace: zK8sName,
    resource: z.enum(['pods', 'deployments']),
    selector: z.string().trim().max(1000),
    names: z.array(zK8sName).max(100).optional(),
  }),
  z.object({ kind: z.literal('aws'), accountId: zId, region: zRegion, tags: zTags }),
  z.object({ kind: z.literal('aws_fis'), accountId: zId, region: zRegion, templateId: z.string().regex(/^EXT[A-Za-z0-9]{4,60}$/, 'Not an FIS template id (EXT…)') }),
]);

const zStep = z.discriminatedUnion('kind', [
  z.object({
    id: zKey,
    kind: z.literal('fault'),
    name: zName.optional(),
    fault: z.enum(FAULT_TYPES),
    targetId: zKey,
    durationSec: z.number().int().min(1).max(LIMITS.stepSec),
    params: z.record(z.string(), z.unknown()).default({}),
    parallel: z.boolean().optional(),
  }),
  z.object({ id: zKey, kind: z.literal('wait'), name: zName.optional(), durationSec: z.number().int().min(1).max(LIMITS.stepSec), parallel: z.boolean().optional() }),
]);

const zFailAfter = z.number().int().min(1).max(20).optional();

const zCheck = z.discriminatedUnion('kind', [
  z.object({ id: zKey, kind: z.literal('monitor'), monitorId: zId, failOnDegraded: z.boolean().optional(), failAfter: zFailAfter }),
  z.object({ id: zKey, kind: z.literal('slo'), sloId: zId, maxBurnRate: z.number().positive().max(10_000), window: z.enum(['5m', '1h']).optional(), failAfter: zFailAfter }),
  z.object({
    id: zKey,
    kind: z.literal('metric'),
    name: zName.min(1),
    query: telemetryQuerySchema.pick({ source: true, query: true, measure: true }),
    reducer: z.enum(REDUCERS),
    windowSec: z.number().int().min(10).max(3600),
    op: z.enum(['below', 'above']),
    threshold: z.number().finite(),
    noData: z.enum(['ok', 'fail']).optional(),
    failAfter: zFailAfter,
  }),
]);

const zDetection = z.discriminatedUnion('kind', [
  z.object({ id: zKey, kind: z.literal('monitor'), monitorId: zId, withinSec: z.number().int().min(1).max(LIMITS.detectionSec), requirePage: z.boolean().optional() }),
  z.object({ id: zKey, kind: z.literal('service_alert'), serviceId: zId, withinSec: z.number().int().min(1).max(LIMITS.detectionSec), requirePage: z.boolean().optional() }),
]);

const zWindow = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(1).max(24),
  timezone: z.string().min(1).max(100),
});

export const definitionSchema = z.object({
  targets: z.array(z.object({ id: zKey, name: zName.min(1), selector: zSelector })).max(LIMITS.targets).default([]),
  steps: z.array(zStep).max(LIMITS.steps).default([]),
  checks: z.array(zCheck).max(LIMITS.checks).default([]),
  stop: z
    .object({ haltOnCheckFailure: z.boolean().default(true), incidentSeverity: z.enum(['SEV-1', 'SEV-2', 'SEV-3']).nullable().default('SEV-2') })
    .default(DEFAULT_DEFINITION.stop),
  blastRadius: z
    .object({ maxTargets: z.number().int().min(1).max(1000).default(1), maxPercent: z.number().int().min(1).max(100).default(50), window: zWindow.nullable().default(null) })
    .default(DEFAULT_DEFINITION.blastRadius),
  detections: z.array(zDetection).max(LIMITS.detections).default([]),
  guardrailIntervalSec: z.number().int().min(1).max(300).default(DEFAULT_DEFINITION.guardrailIntervalSec),
  observeSec: z.number().int().min(0).max(LIMITS.observeSec).default(DEFAULT_DEFINITION.observeSec),
  recoverySec: z.number().int().min(0).max(LIMITS.recoverySec).default(DEFAULT_DEFINITION.recoverySec),
});

const zCron = z.string().trim().max(200).nullable();

export const experimentCreateSchema = z.object({
  name: zName.min(1, 'A name is required'),
  hypothesis: z.string().trim().max(4000).default(''),
  serviceId: zId.nullable().default(null),
  team: z.string().trim().max(100).default(''),
  environment: z.enum(CHAOS_ENVIRONMENTS).default('staging'),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  definition: definitionSchema.default(DEFAULT_DEFINITION),
  channelIds: z.array(zId).max(20).default([]),
  scheduleCron: zCron.default(null),
  scheduleTimezone: z.string().trim().min(1).max(100).default('UTC'),
  scheduleEnabled: z.boolean().default(false),
});

export const experimentUpdateSchema = z.object({
  name: zName.min(1).optional(),
  hypothesis: z.string().trim().max(4000).optional(),
  serviceId: zId.nullable().optional(),
  team: z.string().trim().max(100).optional(),
  environment: z.enum(CHAOS_ENVIRONMENTS).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  definition: definitionSchema.optional(),
  channelIds: z.array(zId).max(20).optional(),
  scheduleCron: zCron.optional(),
  scheduleTimezone: z.string().trim().min(1).max(100).optional(),
  scheduleEnabled: z.boolean().optional(),
});

export type ExperimentInput = z.infer<typeof experimentCreateSchema>;

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validates fault parameters against the catalog; returns cleaned params (defaults filled in). */
export function checkFaultParams(fault: (typeof FAULT_TYPES)[number], raw: Record<string, unknown>, where: string, errors: string[]): Record<string, unknown> {
  const spec = faultSpec(fault)!;
  const out = faultParams(fault, raw);
  for (const p of spec.params) {
    const v = out[p.key];
    const label = `${where}: ${p.label}`;
    if (p.type === 'number') {
      const n = Number(v);
      if (v === undefined || v === null || v === '' || !Number.isFinite(n)) {
        errors.push(`${label} must be a number`);
        continue;
      }
      if (p.min !== undefined && n < p.min) errors.push(`${label} must be at least ${p.min}${p.unit ? ` ${p.unit}` : ''}`);
      if (p.max !== undefined && n > p.max) errors.push(`${label} must be at most ${p.max}${p.unit ? ` ${p.unit}` : ''}`);
      out[p.key] = n;
    } else if (p.type === 'enum') {
      if (!p.options?.includes(String(v))) errors.push(`${label} must be one of ${p.options?.join(', ')}`);
    } else if (p.type === 'boolean') {
      out[p.key] = Boolean(v);
    } else {
      const s = typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v);
      if (s.length > 500) errors.push(`${label} is too long`);
      if (p.required && !s) errors.push(`${label} is required`);
      out[p.key] = s;
    }
  }
  if (typeof out.header === 'string' && out.header && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*:/.test(out.header)) {
    errors.push(`${where}: Header match must look like "name: value"`);
  }
  if (typeof out.method === 'string' && out.method && !/^[A-Za-z]{3,10}$/.test(out.method)) errors.push(`${where}: Method must be an HTTP method such as GET`);
  if (typeof out.pathPrefix === 'string' && out.pathPrefix && !out.pathPrefix.startsWith('/')) errors.push(`${where}: Path prefix must start with "/"`);
  return out;
}

/** Structural checks on a definition (no database). Returns errors; cleans fault params in place. */
export function checkDefinition(def: ChaosDefinition): string[] {
  const errors: string[] = [];
  const unique = (what: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) errors.push(`Duplicate ${what} id "${id}"`);
      seen.add(id);
    }
  };
  unique('target', def.targets.map((t) => t.id));
  unique('step', def.steps.map((s) => s.id));
  unique('check', def.checks.map((c) => c.id));
  unique('detection', def.detections.map((d) => d.id));
  const targets = new Map(def.targets.map((t) => [t.id, t]));
  for (const [i, step] of def.steps.entries()) {
    const where = `Step ${i + 1}${step.name ? ` ("${step.name}")` : ''}`;
    if (i === 0 && step.parallel) step.parallel = false;
    if (step.kind !== 'fault') continue;
    const spec = faultSpec(step.fault)!;
    const target = targets.get(step.targetId);
    if (!target) {
      errors.push(`${where}: unknown target "${step.targetId}"`);
      continue;
    }
    const kind = target.selector.kind;
    if (spec.target !== kind) {
      errors.push(`${where}: ${spec.name} needs a ${spec.target.replace('_', ' ')} target, but "${target.name}" is a ${kind.replace('_', ' ')} target`);
    } else if (target.selector.kind === 'kubernetes') {
      const want = step.fault === 'k8s_pod_delete' ? 'pods' : 'deployments';
      if (target.selector.resource !== want) errors.push(`${where}: ${spec.name} needs a target that selects ${want}`);
    }
    if (step.fault === 'aws_ec2_terminate' && !terminateAllowed()) {
      errors.push(`${where}: EC2 terminate is disabled on this server (VIGIL_CHAOS_ALLOW_TERMINATE=1 enables it)`);
    }
    step.params = checkFaultParams(step.fault, step.params ?? {}, where, errors);
  }
  for (const t of def.targets) {
    if (t.selector.kind === 'aws' && !Object.keys(t.selector.tags).length) errors.push(`Target "${t.name}": add at least one tag (Vigil never targets every instance in a region)`);
    if (t.selector.kind === 'kubernetes' && !t.selector.selector && !t.selector.names?.length) {
      errors.push(`Target "${t.name}": add a label selector or pod names (Vigil never targets a whole namespace)`);
    }
  }
  const w = def.blastRadius.window;
  if (w) {
    if (w.endHour <= w.startHour) errors.push('The time window must end after it starts');
    if (!validTimezone(w.timezone)) errors.push(`Unknown time zone "${w.timezone}"`);
    w.days = [...new Set(w.days)].sort();
  }
  return errors;
}

/** Planned run length in seconds: inject, observe (or the longest detection window) and recovery. */
export function plannedSeconds(def: ChaosDefinition): number {
  const inject = injectSeconds(def.steps);
  const detect = Math.max(0, ...def.detections.map((d) => d.withinSec));
  return inject + Math.max(def.observeSec, detect - inject) + def.recoverySec;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Whether `at` falls inside a blast-radius time window, in the window's time zone. */
export function windowOpen(w: ChaosTimeWindow | null, at = new Date()): boolean {
  if (!w) return true;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: w.timezone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(at);
    const day = WEEKDAYS.indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
    const hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    return w.days.includes(day) && hour >= w.startHour && hour < w.endHour;
  } catch {
    return false;
  }
}

export function describeWindow(w: ChaosTimeWindow): string {
  const pad = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return `${w.days.map((d) => WEEKDAYS[d]).join(', ')} ${pad(w.startHour)}-${pad(w.endHour)} ${w.timezone}`;
}

/** The next time a cron schedule fires after `from`; null when the expression is invalid. */
export function nextCronRun(expr: string, timezone: string, from = new Date()): Date | null {
  try {
    return CronExpressionParser.parse(expr, { currentDate: from, tz: timezone || 'UTC' }).next().toDate();
  } catch {
    return null;
  }
}

async function existing(ctx: Ctx, table: typeof monitors | typeof slos | typeof services | typeof channels | typeof chaosProxyRoutes | typeof chaosClusters, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await ctx.db.select({ id: table.id }).from(table).where(inArray(table.id, [...new Set(ids)]));
  return new Set(rows.map((r) => r.id));
}

/** Checks that everything an experiment refers to exists (and may be used); returns errors. */
export async function checkReferences(
  ctx: Ctx,
  input: { serviceId: string | null; channelIds: string[]; definition: ChaosDefinition },
): Promise<string[]> {
  const errors: string[] = [];
  const def = input.definition;
  const want = {
    monitors: [...def.checks.flatMap((c) => (c.kind === 'monitor' ? [c.monitorId] : [])), ...def.detections.flatMap((d) => (d.kind === 'monitor' ? [d.monitorId] : []))],
    slos: def.checks.flatMap((c) => (c.kind === 'slo' ? [c.sloId] : [])),
    services: [...(input.serviceId ? [input.serviceId] : []), ...def.detections.flatMap((d) => (d.kind === 'service_alert' ? [d.serviceId] : []))],
    routes: def.targets.flatMap((t) => (t.selector.kind === 'proxy' ? t.selector.routeIds : [])),
    clusters: def.targets.flatMap((t) => (t.selector.kind === 'kubernetes' ? [t.selector.clusterId] : [])),
    accounts: def.targets.flatMap((t) => (t.selector.kind === 'aws' || t.selector.kind === 'aws_fis' ? [t.selector.accountId] : [])),
    locations: def.targets.flatMap((t) => (t.selector.kind === 'host' ? t.selector.locationIds : [])),
  };
  const [mons, sl, svcs, chans, routes] = await Promise.all([
    existing(ctx, monitors, want.monitors),
    existing(ctx, slos, want.slos),
    existing(ctx, services, want.services),
    existing(ctx, channels, input.channelIds),
    existing(ctx, chaosProxyRoutes, want.routes),
  ]);
  for (const id of new Set(want.monitors)) if (!mons.has(id)) errors.push(`Monitor ${id} does not exist`);
  for (const id of new Set(want.slos)) if (!sl.has(id)) errors.push(`SLO ${id} does not exist`);
  for (const id of new Set(want.services)) if (!svcs.has(id)) errors.push(`Service ${id} does not exist`);
  for (const id of new Set(input.channelIds)) if (!chans.has(id)) errors.push(`Notification channel ${id} does not exist`);
  for (const id of new Set(want.routes)) if (!routes.has(id)) errors.push(`Proxy route ${id} does not exist`);
  if (want.clusters.length) {
    const rows = await ctx.db
      .select({ id: chaosClusters.id, name: chaosClusters.name, namespaces: chaosClusters.namespaces })
      .from(chaosClusters)
      .where(inArray(chaosClusters.id, [...new Set(want.clusters)]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const t of def.targets) {
      if (t.selector.kind !== 'kubernetes') continue;
      const cluster = byId.get(t.selector.clusterId);
      if (!cluster) errors.push(`Target "${t.name}": cluster ${t.selector.clusterId} does not exist`);
      else {
        const problem = namespaceError(t.selector.namespace, cluster.namespaces);
        if (problem) errors.push(`Target "${t.name}": ${problem}`);
      }
    }
  }
  if (want.accounts.length) {
    const rows = await ctx.db
      .select({ id: cloudAccounts.id, provider: cloudAccounts.provider })
      .from(cloudAccounts)
      .where(inArray(cloudAccounts.id, [...new Set(want.accounts)]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of new Set(want.accounts)) {
      const acc = byId.get(id);
      if (!acc) errors.push(`Cloud account ${id} does not exist`);
      else if (acc.provider !== 'aws') errors.push(`Cloud account ${id} is not an AWS account`);
    }
  }
  if (want.locations.length) {
    const ids = [...new Set(want.locations)].filter((id) => id !== ctx.config.locationId);
    const rows = ids.length ? await ctx.db.select({ id: locations.id }).from(locations).where(inArray(locations.id, ids)) : [];
    const found = new Set(rows.map((r) => r.id));
    for (const id of ids) if (!found.has(id)) errors.push(`Location "${id}" does not exist`);
  }
  return errors;
}

/** Full validation for create and update; throws a 400 listing every problem. */
export async function validateExperiment(
  ctx: Ctx,
  input: { serviceId: string | null; channelIds: string[]; definition: ChaosDefinition; scheduleCron: string | null; scheduleTimezone: string; scheduleEnabled: boolean },
  policy: ChaosPolicy,
): Promise<void> {
  const errors = checkDefinition(input.definition);
  if (input.scheduleCron) {
    const err = validateCron(input.scheduleCron);
    if (err) errors.push(`Schedule: ${err}`);
  }
  if (input.scheduleEnabled && !input.scheduleCron) errors.push('Schedule: add a cron expression to enable the schedule');
  if (!validTimezone(input.scheduleTimezone)) errors.push(`Unknown time zone "${input.scheduleTimezone}"`);
  if (input.scheduleEnabled && !input.definition.steps.some((s) => s.kind === 'fault')) errors.push('Schedule: add a fault step before scheduling the experiment');
  const minutes = plannedSeconds(input.definition) / 60;
  if (minutes > policy.maxDurationMinutes) {
    errors.push(`The experiment would run for about ${Math.ceil(minutes)} minutes; the chaos policy allows at most ${policy.maxDurationMinutes}`);
  }
  if (!errors.length) errors.push(...(await checkReferences(ctx, input)));
  if (errors.length) throw badRequest(errors.length === 1 ? errors[0]! : `${errors.length} problems: ${errors.join('; ')}`);
}
