// What the SLO API accepts: zod schemas for SLO definitions, corrections, reports and freezes, and
// the checks that need the database (monitors, services and channels exist, queries parse). Pre-v2
// bodies ({ name, monitorIds, target, windowDays, serviceId, burnAlert }) are valid v2 bodies.
import { CronExpressionParser } from 'cron-parser';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { channels, maintenanceWindows, monitors, services, slos } from '../db/schema';
import { badRequest } from '../lib/util';
import { INCIDENT_SEVERITIES } from '../shared/incidents';
import { MEASURE_AGGS } from '../shared/query';
import {
  CALENDAR_UNITS,
  CORRECTION_CATEGORIES,
  MONITOR_GROUP_KEYS,
  POLICY_ACTIONS,
  SLI_SOURCES,
  SLI_TYPES,
  SLICE_OPS,
  WINDOW_TYPES,
  type SliSpec,
  type SloAlertPolicy,
  type SloBudgetPolicy,
} from '../shared/slo';
import type { SloDb } from './db';
import { MAX_GROUP_LIMIT, sliQueryError, type SloRow } from './sources';
import { validTimezone } from './window';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const zId = z.string().regex(UUID_RE, 'Invalid id');
export const zTimezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((tz) => validTimezone(tz) === tz, 'Unknown timezone');

const zSliQuery = z.object({
  source: z.enum(SLI_SOURCES),
  query: z.string().max(4000),
  entryOnly: z.boolean().optional(),
  measure: z.object({ agg: z.enum(MEASURE_AGGS), field: z.string().trim().max(200).optional() }).optional(),
});
const zSlice = z.union([z.literal(1), z.literal(5)]);

const zSli = z.object({
  ratio: z.object({ mode: z.enum(['good', 'bad']).default('good'), numerator: zSliQuery, total: zSliQuery }).optional(),
  timeSlice: z
    .object({
      query: zSliQuery,
      op: z.enum(SLICE_OPS),
      threshold: z.number(),
      sliceMinutes: zSlice.default(5),
      noData: z.enum(['good', 'bad', 'skip']).default('skip'),
    })
    .optional(),
  monitorSlice: z.object({ sliceMinutes: zSlice.default(5), mode: z.enum(['any', 'all']).default('any') }).optional(),
});

/** Policy ids end up in alert dedup keys: no colons. */
const zPolicyId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,60}$/, 'Policy ids use letters, digits, ".", "_" and "-"');

const zAlertPolicy = z.object({
  id: zPolicyId,
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['burn', 'budget']),
  longWindowMinutes: z.number().int().min(1).max(43_200).optional(),
  shortWindowMinutes: z.number().int().min(1).max(43_200).optional(),
  burnRate: z.number().positive().max(10_000).optional(),
  budgetBelow: z.number().min(-1).max(1).optional(),
  recoverBelow: z.number().min(0).max(10_000).optional(),
  action: z.enum(POLICY_ACTIONS),
  channelIds: z.array(zId).max(20).optional(),
  perGroup: z.boolean().optional(),
  enabled: z.boolean().default(true),
});

const zBudgetPolicy = z.object({
  id: zPolicyId,
  name: z.string().trim().min(1).max(200),
  when: z.enum(['at_risk', 'exhausted']),
  threshold: z.number().min(0).max(1).optional(),
  notifyChannelIds: z.array(zId).max(20).optional(),
  declareIncident: z.boolean().optional(),
  incidentSeverity: z.enum(INCIDENT_SEVERITIES).optional(),
  freeze: z.boolean().optional(),
  webhookUrl: z.string().trim().max(2000).optional(),
  enabled: z.boolean().default(true),
});

const sloFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional(),
  sliType: z.enum(SLI_TYPES).optional(),
  sli: zSli.optional(),
  monitorIds: z.array(zId).max(200).optional(),
  target: z.number().min(50).max(99.999),
  warningTarget: z.number().min(50).max(99.9999).nullable().optional(),
  windowType: z.enum(WINDOW_TYPES).optional(),
  windowDays: z.number().int().min(1).max(90).optional(),
  calendarUnit: z.enum(CALENDAR_UNITS).nullable().optional(),
  timezone: zTimezone.optional(),
  groupBy: z.array(z.string().trim().min(1).max(100)).max(3).optional(),
  groupLimit: z.number().int().min(1).max(MAX_GROUP_LIMIT).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  team: z.string().trim().max(100).nullable().optional(),
  serviceId: zId.nullable().optional(),
  burnAlert: z.boolean().optional(),
  alertPolicies: z.array(zAlertPolicy).max(12).optional(),
  budgetPolicies: z.array(zBudgetPolicy).max(10).optional(),
  enabled: z.boolean().optional(),
};

export const sloCreateSchema = z.object(sloFields);
export const sloUpdateSchema = z.object(sloFields).partial();
export const sloPreviewSchema = z.object({ ...sloFields, name: z.string().max(200).optional() });
export type SloBody = z.infer<typeof sloUpdateSchema>;

/** Columns an SLO definition sets. */
export interface SloValues {
  name: string;
  description: string;
  sliType: string;
  sli: SliSpec;
  monitorIds: string[];
  target: number;
  warningTarget: number | null;
  windowType: string;
  windowDays: number;
  calendarUnit: string | null;
  timezone: string;
  groupBy: string[];
  groupLimit: number;
  tags: string[];
  team: string | null;
  serviceId: string | null;
  burnAlert: boolean;
  alertPolicies: SloAlertPolicy[];
  budgetPolicies: SloBudgetPolicy[];
  enabled: boolean;
}

const GROUP_KEY_RE = /^@?[A-Za-z0-9_][A-Za-z0-9_.:\-/]*$/;
const uniq = <T>(list: T[]) => [...new Set(list)];

/** A webhook URL as stored: trimmed, http(s) only; empty means none. */
function webhookUrl(raw: string | undefined, label: string): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw badRequest(`${label}: the webhook URL is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest(`${label}: the webhook URL must use http or https`);
  return url.toString();
}

function checkAlertPolicies(list: SloAlertPolicy[]): SloAlertPolicy[] {
  const ids = new Set<string>();
  return list.map((p) => {
    if (ids.has(p.id)) throw badRequest(`Alert policy id "${p.id}" is used twice`);
    ids.add(p.id);
    const out: SloAlertPolicy = { ...p, channelIds: uniq(p.channelIds ?? []) };
    if (!out.channelIds!.length) delete out.channelIds;
    if (p.kind === 'burn') {
      if (p.burnRate === undefined) throw badRequest(`Alert policy "${p.name}": set a burn rate`);
      const long = p.longWindowMinutes ?? 60;
      const short = p.shortWindowMinutes ?? Math.max(1, Math.round(long / 12));
      if (short >= long) throw badRequest(`Alert policy "${p.name}": the short window must be shorter than the long window`);
      out.longWindowMinutes = long;
      out.shortWindowMinutes = short;
      delete out.budgetBelow;
    } else {
      if (p.budgetBelow === undefined) throw badRequest(`Alert policy "${p.name}": set the budget threshold`);
      delete out.longWindowMinutes;
      delete out.shortWindowMinutes;
      delete out.burnRate;
      delete out.recoverBelow;
    }
    return out;
  });
}

function checkBudgetPolicies(list: z.infer<typeof zBudgetPolicy>[]): SloBudgetPolicy[] {
  const ids = new Set<string>();
  return list.map((p) => {
    if (ids.has(p.id)) throw badRequest(`Budget policy id "${p.id}" is used twice`);
    ids.add(p.id);
    const out: SloBudgetPolicy = { ...p, webhookUrl: webhookUrl(p.webhookUrl, `Budget policy "${p.name}"`) };
    if (!out.webhookUrl) delete out.webhookUrl;
    if (p.when === 'at_risk') out.threshold = p.threshold ?? 0.25;
    else delete out.threshold;
    out.notifyChannelIds = uniq(p.notifyChannelIds ?? []);
    if (!out.notifyChannelIds.length) delete out.notifyChannelIds;
    if (!p.declareIncident) delete out.incidentSeverity;
    return out;
  });
}

function checkSli(sliType: string, raw: z.infer<typeof zSli> | SliSpec): SliSpec {
  if (sliType === 'ratio') {
    const r = raw.ratio;
    if (!r) throw badRequest('A ratio SLI needs a good (or bad) events query and a valid events query');
    const err = sliQueryError(r.numerator, r.mode === 'bad' ? 'Bad events' : 'Good events', false) ?? sliQueryError(r.total, 'Valid events', false);
    if (err) throw badRequest(err);
    return { ratio: { mode: r.mode ?? 'good', numerator: r.numerator, total: r.total } };
  }
  if (sliType === 'time_slice') {
    const t = raw.timeSlice;
    if (!t) throw badRequest('A time-slice SLI needs a query and a condition');
    const err = sliQueryError(t.query, 'Query', t.query.source !== 'metrics');
    if (err) throw badRequest(err);
    if (!Number.isFinite(t.threshold)) throw badRequest('Set the threshold of the time-slice condition');
    return { timeSlice: { query: t.query, op: t.op, threshold: t.threshold, sliceMinutes: t.sliceMinutes ?? 5, noData: t.noData ?? 'skip' } };
  }
  if (sliType === 'monitor_slice') {
    const m = raw.monitorSlice;
    return { monitorSlice: { sliceMinutes: m?.sliceMinutes ?? 5, mode: m?.mode ?? 'any' } };
  }
  return {};
}

/**
 * The full column values of an SLO from a create body, or from an update body merged onto `existing`
 * (fields left out keep their value). Throws 400 on anything invalid.
 */
export async function resolveSloInput(db: SloDb, body: SloBody, existing?: SloRow): Promise<SloValues> {
  const name = body.name ?? existing?.name;
  const target = body.target ?? existing?.target;
  if (!name) throw badRequest('name: required');
  if (target === undefined) throw badRequest('target: required');
  const sliType = body.sliType ?? existing?.sliType ?? 'monitor';
  if (!(SLI_TYPES as readonly string[]).includes(sliType)) throw badRequest(`Unknown SLI type ${sliType}`);
  const monitorBased = sliType === 'monitor' || sliType === 'monitor_slice';
  const sli = checkSli(sliType, body.sli ?? existing?.sli ?? {});
  const monitorIds = monitorBased ? uniq(body.monitorIds ?? existing?.monitorIds ?? []) : [];
  if (monitorBased && !monitorIds.length) throw badRequest('monitorIds: pick at least one monitor');
  const warningTarget = body.warningTarget !== undefined ? body.warningTarget : (existing?.warningTarget ?? null);
  if (warningTarget !== null && (warningTarget <= target || warningTarget >= 100))
    throw badRequest('The warning target must be above the target and below 100%');
  const windowType = body.windowType ?? existing?.windowType ?? 'rolling';
  const calendarUnit = windowType === 'calendar' ? (body.calendarUnit ?? existing?.calendarUnit ?? 'month') : null;
  const groupBy = uniq((body.groupBy ?? existing?.groupBy ?? []).map((g) => g.trim()).filter(Boolean));
  if (groupBy.length > 3) throw badRequest('Group by at most 3 keys');
  for (const g of groupBy) {
    if (monitorBased ? !(MONITOR_GROUP_KEYS as readonly string[]).includes(g) : !GROUP_KEY_RE.test(g))
      throw badRequest(monitorBased ? `Monitor SLOs group by ${MONITOR_GROUP_KEYS.join(' or ')}` : `Invalid group-by key "${g}"`);
  }
  const serviceId = body.serviceId !== undefined ? body.serviceId : (existing?.serviceId ?? null);
  const alertPolicies = checkAlertPolicies(body.alertPolicies ?? existing?.alertPolicies ?? []);
  const budgetPolicies = checkBudgetPolicies(body.budgetPolicies ?? existing?.budgetPolicies ?? []);
  // paging defaults on for new SLOs that route to a service and have a page or ticket policy
  const burnAlert =
    body.burnAlert ?? existing?.burnAlert ?? (!!serviceId && alertPolicies.some((p) => p.enabled && (p.action === 'page' || p.action === 'ticket')));
  if (burnAlert && !serviceId) throw badRequest('Burn-rate paging needs a service to route alerts to');
  const team = body.team !== undefined ? body.team?.trim() || null : (existing?.team ?? null);

  if (monitorIds.length) {
    const found = await db.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, monitorIds));
    if (found.length !== monitorIds.length) throw badRequest('One or more monitors do not exist');
  }
  if (serviceId) {
    const [s] = await db.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('Service not found');
  }
  const channelIds = uniq([...alertPolicies.flatMap((p) => p.channelIds ?? []), ...budgetPolicies.flatMap((p) => p.notifyChannelIds ?? [])]);
  if (channelIds.length) {
    const found = await db.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    if (found.length !== channelIds.length) throw badRequest('One or more notification channels do not exist');
  }

  return {
    name,
    description: body.description ?? existing?.description ?? '',
    sliType,
    sli,
    monitorIds,
    target,
    warningTarget,
    windowType,
    windowDays: body.windowDays ?? existing?.windowDays ?? 30,
    calendarUnit,
    timezone: body.timezone ?? existing?.timezone ?? 'UTC',
    groupBy,
    groupLimit: body.groupLimit ?? existing?.groupLimit ?? 20,
    tags: uniq((body.tags ?? existing?.tags ?? []).map((t) => t.trim()).filter(Boolean)),
    team,
    serviceId,
    burnAlert,
    alertPolicies,
    budgetPolicies,
    enabled: body.enabled ?? existing?.enabled ?? true,
  };
}

/** What the points depend on: changing it recomputes the SLO's history. */
export const definitionKey = (s: Pick<SloValues, 'sliType' | 'sli' | 'monitorIds' | 'groupBy' | 'groupLimit'>) =>
  JSON.stringify([s.sliType, s.sli, [...s.monitorIds].sort(), s.groupBy, s.groupLimit]);

/** What the history length depends on. */
export const windowKey = (s: Pick<SloValues, 'windowType' | 'windowDays' | 'calendarUnit' | 'timezone'>) =>
  JSON.stringify([s.windowType, s.windowType === 'calendar' ? s.calendarUnit : s.windowDays, s.windowType === 'calendar' ? s.timezone : '']);

/** Names of the SLO fields that differ (for the timeline). */
export function changedFields(before: SloRow, after: SloValues): string[] {
  const keys: (keyof SloValues)[] = [
    'name',
    'description',
    'sliType',
    'sli',
    'monitorIds',
    'target',
    'warningTarget',
    'windowType',
    'windowDays',
    'calendarUnit',
    'timezone',
    'groupBy',
    'groupLimit',
    'tags',
    'team',
    'serviceId',
    'burnAlert',
    'alertPolicies',
    'budgetPolicies',
    'enabled',
  ];
  return keys.filter((k) => JSON.stringify(before[k as keyof SloRow] ?? null) !== JSON.stringify(after[k] ?? null));
}

/** SLO names are unique-ish: imports match existing SLOs by name. */
export async function sloByName(db: SloDb, name: string): Promise<SloRow | undefined> {
  const [s] = await db.db.select().from(slos).where(eq(slos.name, name));
  return s;
}

// ---------------------------------------------------------------- corrections

export const correctionSchema = z.object({
  description: z.string().trim().max(1000).default(''),
  category: z.enum(CORRECTION_CATEGORIES).default('scheduled_maintenance'),
  kind: z.enum(['once', 'recurring', 'maintenance']).default('once'),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  cron: z.string().trim().max(200).nullable().optional(),
  durationMinutes: z.number().int().min(1).max(10_080).nullable().optional(),
  timezone: zTimezone.default('UTC'),
  maintenanceWindowId: zId.nullable().optional(),
});

/** Column values of a correction; throws 400 when the kind's fields are missing or invalid. */
export async function resolveCorrection(db: SloDb, body: z.infer<typeof correctionSchema>) {
  const startsAt = body.startsAt ? new Date(body.startsAt) : null;
  const endsAt = body.endsAt ? new Date(body.endsAt) : null;
  const base = { description: body.description, category: body.category, kind: body.kind, timezone: body.timezone };
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) throw badRequest('The correction must end after it starts');
  if (body.kind === 'once') {
    if (!startsAt || !endsAt) throw badRequest('A one-time correction needs a start and an end');
    if (endsAt.getTime() - startsAt.getTime() > 400 * 86_400_000) throw badRequest('A one-time correction can last at most 400 days');
    return { ...base, startsAt, endsAt, cron: null, durationMinutes: null, maintenanceWindowId: null };
  }
  if (body.kind === 'recurring') {
    if (!body.cron || !body.durationMinutes) throw badRequest('A recurring correction needs a cron schedule and a duration');
    try {
      CronExpressionParser.parse(body.cron, { tz: body.timezone });
    } catch (err) {
      throw badRequest(`Invalid cron schedule: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ...base, startsAt, endsAt, cron: body.cron, durationMinutes: body.durationMinutes, maintenanceWindowId: null };
  }
  if (!body.maintenanceWindowId) throw badRequest('Pick the maintenance window whose occurrences are excluded');
  const [w] = await db.db.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(eq(maintenanceWindows.id, body.maintenanceWindowId));
  if (!w) throw badRequest('Maintenance window not found');
  return { ...base, startsAt: null, endsAt: null, cron: null, durationMinutes: null, maintenanceWindowId: body.maintenanceWindowId };
}

// ---------------------------------------------------------------- reports and freezes

export const reportScopeSchema = z.object({
  serviceId: zId.nullable().optional(),
  team: z.string().trim().max(100).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  sloIds: z.array(zId).max(500).optional(),
});

export const reportSchema = z.object({
  name: z.string().trim().min(1).max(200),
  scope: reportScopeSchema.default({}),
  schedule: z.enum(['weekly', 'monthly', 'quarterly']).default('monthly'),
  channelIds: z.array(zId).max(20).default([]),
  timezone: zTimezone.default('UTC'),
  enabled: z.boolean().default(true),
});

export const freezeSchema = z.object({
  serviceId: zId.nullable().optional(),
  /** Telemetry or deploy service names frozen besides the on-call service. */
  services: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  reason: z.string().trim().min(1).max(1000),
  /** Minutes until the freeze lifts by itself (none: until lifted). */
  durationMinutes: z.number().int().min(1).max(60 * 24 * 90).nullable().optional(),
  sloId: zId.nullable().optional(),
});

export async function checkChannels(db: SloDb, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const found = await db.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, uniq(ids)));
  if (found.length !== uniq(ids).length) throw badRequest('One or more notification channels do not exist');
}
