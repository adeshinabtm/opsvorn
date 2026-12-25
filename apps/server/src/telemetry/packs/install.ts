// Installing, upgrading and uninstalling packs. An installation records every resource it created
// with a hash of the definition it wrote, so later runs can tell resources the team edited
// (kept unless overwrite / force is set) from ones still as installed (updated or removed freely).
import { createHash } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { parseDashboard, storable } from '../../api/dashboards';
import { parse } from '../../api/helpers';
import { createMonitorSchema, createMonitorService } from '../../api/monitors';
import type { AuthUser } from '../../auth';
import { validateConfig } from '../../checks';
import { alerts, channels, dashboards, logPipelines, monitors, packInstallations, packState, services, users } from '../../db/schema';
import { resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import type { Monitor } from '../../engine/ingest';
import { badRequest, errorMessage, HttpError, notFound } from '../../lib/util';
import { tryParseTagFilter } from '../../shared/metrics-query';
import {
  compareVersions,
  NAMING_SCHEME_LABELS,
  packResourceUrl,
  type NamingScheme,
  type PackChange,
  type PackInstallation,
  type PackInstallOptions,
  type PackInstallResult,
  type PackInstallSkip,
  type PackResource,
  type PackResourceKind,
  type PackResourceState,
  type PackUninstallInput,
  type PackUninstallResult,
  type PackUpgradePlan,
  type ResolvedPackOptions,
} from '../../shared/packs';
import { invalidatePipelines } from '../logs/pipelines';
import { zPipelineCreate } from '../logs/validation';
import { healthOf, noDataUnset, resolveNoData } from './health';
import { packSchemes, type PackDef } from './model';
import { PackRenderError, renderPack, type RenderedPack } from './render';

export interface StoredItem {
  kind: PackResourceKind;
  key: string;
  id: string;
  name: string;
  version: string;
  hash: string;
}

type InstallationRow = typeof packInstallations.$inferSelect;
type StateRow = typeof packState.$inferSelect;
type Shape = Record<string, unknown>;
type MonitorCreate = ReturnType<typeof createMonitorSchema.parse>;

/** Auto-install and the no-data loop act as Opsvorn itself; the monitor service only checks the role. */
const SYSTEM_USER: AuthUser = { id: '00000000-0000-0000-0000-000000000000', email: 'opsvorn@localhost', name: 'Opsvorn', role: 'admin', timezone: 'UTC', via: 'session' };

// ---------------------------------------------------------------- hashing

/** JSON with sorted keys (jsonb reorders keys) and without undefined members. */
export function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : stableJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(',')}}`;
}

export const hashShape = (s: Shape) => createHash('sha256').update(stableJson(s)).digest('hex').slice(0, 32);

const sortStrings = (list: unknown) => (Array.isArray(list) ? [...(list as string[])].sort() : []);

/** The parts of a dashboard a pack owns (widget ids are regenerated on every write). */
function dashboardShape(d: { title: string; description: string; tags: string[]; defaultRange: string; variables: unknown; widgets: unknown }): Shape {
  return {
    title: d.title,
    description: d.description,
    tags: sortStrings(d.tags),
    defaultRange: d.defaultRange,
    variables: d.variables,
    widgets: (Array.isArray(d.widgets) ? (d.widgets as Array<Record<string, unknown>>) : []).map(({ id: _id, ...w }) => w),
  };
}

/** Enabled and interval are operational settings: pausing a monitor is not an edit. */
function monitorShape(m: {
  name: string;
  description: string | null;
  type: string;
  config: unknown;
  severity: string;
  tags: string[];
  serviceId: string | null;
  channelIds: string[];
}): Shape {
  return {
    name: m.name,
    description: m.description ?? '',
    type: m.type,
    config: m.config,
    severity: m.severity,
    tags: sortStrings(m.tags),
    serviceId: m.serviceId ?? null,
    channelIds: sortStrings(m.channelIds),
  };
}

const pipelineShape = (p: { name: string; filter: string; processors: unknown }): Shape => ({ name: p.name, filter: p.filter.trim(), processors: p.processors });

/** Field paths that differ between two shapes ("widgets[2].options.queries[0].query"), at most `max`. */
export function diffPaths(a: unknown, b: unknown, max = 10, path = ''): string[] {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, p: string) => {
    if (out.length >= max) return;
    if (stableJson(x) === stableJson(y)) return;
    if (Array.isArray(x) && Array.isArray(y) && x.length === y.length) {
      x.forEach((v, i) => walk(v, y[i], `${p}[${i}]`));
      return;
    }
    if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].sort();
      for (const k of keys) walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], p ? `${p}.${k}` : k);
      return;
    }
    out.push(p || '(all)');
  };
  walk(a, b, path);
  return out;
}

// ---------------------------------------------------------------- desired resources

interface Desired {
  kind: PackResourceKind;
  key: string;
  name: string;
  shape: Shape;
  hash: string;
  dashboard?: ReturnType<typeof storable>;
  monitor?: MonitorCreate;
  pipeline?: { name: string; filter: string; enabled: boolean; processors: Array<Record<string, unknown>> };
}

function desiredResources(rendered: RenderedPack): Desired[] {
  const out: Desired[] = [];
  for (const d of rendered.dashboards) {
    const dashboard = storable(parseDashboard(d.body));
    const shape = dashboardShape(dashboard);
    out.push({ kind: 'dashboard', key: d.key, name: dashboard.title, shape, hash: hashShape(shape), dashboard });
  }
  for (const m of rendered.monitors) {
    const monitor = parse(createMonitorSchema, m.body);
    const v = validateConfig(monitor.type, monitor.config ?? {});
    if (!v.ok) throw badRequest(`Monitor "${m.body.name}": ${v.error}`);
    const shape = monitorShape({
      name: monitor.name,
      description: monitor.description ?? '',
      type: monitor.type,
      config: v.config,
      severity: monitor.severity ?? 'critical',
      tags: monitor.tags ?? [],
      serviceId: monitor.serviceId ?? null,
      channelIds: [...new Set(monitor.channelIds ?? [])],
    });
    out.push({ kind: 'monitor', key: m.key, name: monitor.name, shape, hash: hashShape(shape), monitor });
  }
  for (const p of rendered.pipelines) {
    const body = parse(zPipelineCreate, p.body);
    const pipeline = { name: body.name, filter: body.filter.trim(), enabled: body.enabled, processors: body.processors as unknown as Array<Record<string, unknown>> };
    const shape = pipelineShape(pipeline);
    out.push({ kind: 'pipeline', key: p.key, name: pipeline.name, shape, hash: hashShape(shape), pipeline });
  }
  return out;
}

// ---------------------------------------------------------------- current resources

interface Current {
  name: string;
  shape: Shape;
  monitor?: Monitor;
}

const rowKey = (kind: string, id: string) => `${kind}:${id}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The resources behind installation items, keyed kind:id (deleted ones are absent). */
async function loadCurrent(ctx: Ctx, items: StoredItem[]): Promise<Map<string, Current>> {
  const ids = (kind: PackResourceKind) => [...new Set(items.filter((i) => i.kind === kind && UUID.test(i.id)).map((i) => i.id))];
  const out = new Map<string, Current>();
  const [dIds, mIds, pIds] = [ids('dashboard'), ids('monitor'), ids('pipeline')];
  const [ds, ms, ps] = await Promise.all([
    dIds.length ? ctx.db.select().from(dashboards).where(inArray(dashboards.id, dIds)) : [],
    mIds.length ? ctx.db.select().from(monitors).where(inArray(monitors.id, mIds)) : [],
    pIds.length ? ctx.db.select().from(logPipelines).where(inArray(logPipelines.id, pIds)) : [],
  ]);
  for (const d of ds) out.set(rowKey('dashboard', d.id), { name: d.title, shape: dashboardShape(d) });
  for (const m of ms) out.set(rowKey('monitor', m.id), { name: m.name, shape: monitorShape(m), monitor: m });
  for (const p of ps) out.set(rowKey('pipeline', p.id), { name: p.name, shape: pipelineShape(p) });
  return out;
}

const stateOf = (item: StoredItem, cur: Current | undefined): PackResourceState => (!cur ? 'missing' : hashShape(cur.shape) === item.hash ? 'ok' : 'modified');

// ---------------------------------------------------------------- options

const SCOPE_VALUE = /^[A-Za-z0-9_.:/@-]{1,100}$/;
const optStr = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Keys of everything a version offered; an upgrade adds what is new since (and keeps declined choices). */
const offeredKeys = (def: PackDef) => [...def.dashboards.map((d) => `dashboard:${d.key}`), ...def.monitors.map((m) => `monitor:${m.key}`)];

async function resolveOptions(ctx: Ctx, def: PackDef, input: PackInstallOptions, inst: InstallationRow | null, state: StateRow | null): Promise<ResolvedPackOptions> {
  const prev = (inst?.options ?? null) as (Partial<ResolvedPackOptions> & { offered?: string[] }) | null;
  const schemes = packSchemes(def);
  let scheme: NamingScheme;
  if (input.scheme !== undefined) {
    if (!schemes.includes(input.scheme)) throw badRequest(`${def.name} has no ${NAMING_SCHEME_LABELS[input.scheme] ?? input.scheme} metric names (it supports ${schemes.join(', ')})`);
    scheme = input.scheme;
  } else {
    const detected = (state?.detection as { scheme?: NamingScheme | null } | null)?.scheme ?? null;
    const previous = inst?.scheme as NamingScheme | undefined;
    scheme = previous && schemes.includes(previous) ? previous : detected && schemes.includes(detected) ? detected : def.canonical;
  }

  const pick = (k: 'env' | 'service' | 'tagFilter' | 'serviceId') => (input[k] !== undefined ? optStr(input[k]) : optStr(prev?.[k]));
  const env = pick('env');
  const service = pick('service');
  for (const [label, v] of [
    ['Environment', env],
    ['Service', service],
  ] as const) {
    if (v && !SCOPE_VALUE.test(v)) throw badRequest(`${label} "${v}" may only contain letters, digits and _ . : / @ -`);
  }
  const tagFilter = pick('tagFilter');
  if (tagFilter) {
    const r = tryParseTagFilter(tagFilter);
    if (!r.ok) throw badRequest(`Tag filter: ${r.error}`);
  }

  const offered = new Set(prev?.offered ?? []);
  const known = (kind: 'dashboard' | 'monitor', keys: string[]) => {
    const all = new Set((kind === 'dashboard' ? def.dashboards : def.monitors).map((x) => x.key));
    const unknown = keys.filter((k) => !all.has(k));
    if (unknown.length) throw badRequest(`Unknown ${kind} key${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
    return [...new Set(keys)];
  };
  const dashboardsSel =
    input.dashboards !== undefined
      ? known('dashboard', input.dashboards)
      : prev?.dashboards
        ? [
            ...prev.dashboards.filter((k) => def.dashboards.some((d) => d.key === k)),
            ...def.dashboards.filter((d) => !offered.has(`dashboard:${d.key}`) && !prev.dashboards!.includes(d.key)).map((d) => d.key),
          ]
        : def.dashboards.map((d) => d.key);
  const monitorsSel =
    input.monitors !== undefined
      ? known('monitor', input.monitors)
      : prev?.monitors
        ? [
            ...prev.monitors.filter((k) => def.monitors.some((m) => m.key === k)),
            ...def.monitors.filter((m) => m.recommended && !offered.has(`monitor:${m.key}`) && !prev.monitors!.includes(m.key)).map((m) => m.key),
          ]
        : def.monitors.filter((m) => m.recommended).map((m) => m.key);

  const serviceId = pick('serviceId');
  if (serviceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('Service not found');
  }
  const channelIds = [...new Set(input.channelIds ?? prev?.channelIds ?? [])];
  if (channelIds.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    if (found.length !== channelIds.length) {
      // Channels deleted since the last install drop out of a reinstall; explicitly requested ones must exist.
      if (input.channelIds !== undefined) throw badRequest('One or more notification channels do not exist');
      channelIds.splice(0, channelIds.length, ...found.map((f) => f.id));
    }
  }
  return {
    scheme,
    env,
    service,
    tagFilter,
    dashboards: dashboardsSel,
    monitors: monitorsSel,
    pipelines: input.pipelines ?? prev?.pipelines ?? true,
    serviceId,
    channelIds,
    monitorsEnabled: input.monitorsEnabled ?? prev?.monitorsEnabled ?? true,
  };
}

function render(def: PackDef, opts: ResolvedPackOptions): RenderedPack {
  try {
    return renderPack(def, opts);
  } catch (e) {
    if (e instanceof PackRenderError) throw badRequest(e.message);
    throw e;
  }
}

const schemeSkips = (def: PackDef, rendered: RenderedPack): PackInstallSkip[] =>
  rendered.skippedMonitors.map((key) => ({
    kind: 'monitor',
    key,
    name: def.monitors.find((m) => m.key === key)?.name ?? key,
    reason: `Needs metrics that ${NAMING_SCHEME_LABELS[rendered.scheme]} does not report`,
  }));

// ---------------------------------------------------------------- writes

type MonitorService = ReturnType<typeof createMonitorService>;

async function createResource(ctx: Ctx, svc: MonitorService, user: AuthUser, d: Desired): Promise<{ id: string; shape: Shape }> {
  const now = new Date();
  if (d.dashboard) {
    const [row] = await ctx.db
      .insert(dashboards)
      .values({ ...d.dashboard, createdBy: null, createdAt: now, updatedAt: now })
      .returning();
    return { id: row!.id, shape: dashboardShape(row!) };
  }
  if (d.monitor) {
    const m = await svc.create(user, d.monitor);
    return { id: m.id, shape: monitorShape(m) };
  }
  const p = d.pipeline!;
  const [last] = await ctx.db.select({ max: sql<number | null>`max(${logPipelines.position})` }).from(logPipelines);
  const [row] = await ctx.db
    .insert(logPipelines)
    .values({ name: p.name, filter: p.filter, enabled: p.enabled, processors: p.processors, position: Number(last?.max ?? -1) + 1 })
    .returning();
  return { id: row!.id, shape: pipelineShape(row!) };
}

async function updateResource(ctx: Ctx, svc: MonitorService, user: AuthUser, d: Desired, id: string, cur: Current): Promise<Shape> {
  const now = new Date();
  if (d.dashboard) {
    const [row] = await ctx.db
      .update(dashboards)
      .set({ ...d.dashboard, updatedAt: now })
      .where(eq(dashboards.id, id))
      .returning();
    return dashboardShape(row!);
  }
  if (d.monitor) {
    const m = d.monitor;
    const row = await svc.update(user, cur.monitor!, {
      name: m.name,
      description: m.description ?? '',
      config: m.config,
      severity: m.severity,
      tags: m.tags ?? [],
      serviceId: m.serviceId ?? null,
      channelIds: m.channelIds ?? [],
    });
    return monitorShape(row);
  }
  const p = d.pipeline!;
  const [row] = await ctx.db
    .update(logPipelines)
    .set({ name: p.name, filter: p.filter, processors: p.processors, updatedAt: now })
    .where(eq(logPipelines.id, id))
    .returning();
  return pipelineShape(row!);
}

/** Deletes a resource; false when something else still depends on it (composite monitors). */
async function deleteResource(ctx: Ctx, svc: MonitorService, item: StoredItem, cur: Current): Promise<boolean> {
  if (item.kind === 'dashboard') await ctx.db.delete(dashboards).where(eq(dashboards.id, item.id));
  else if (item.kind === 'pipeline') await ctx.db.delete(logPipelines).where(eq(logPipelines.id, item.id));
  else {
    try {
      await svc.assertRemovable([cur.monitor!]);
    } catch (e) {
      if (e instanceof HttpError && e.statusCode === 409) return false;
      throw e;
    }
    await svc.remove(cur.monitor!);
  }
  return true;
}

// ---------------------------------------------------------------- install

export interface InstallHow {
  /** Installed by the auto-install loop rather than a person. */
  auto?: boolean;
}

/** Installs a pack, or reinstalls it with new options; idempotent (a repeat run reports everything unchanged). */
export async function installPack(ctx: Ctx, def: PackDef, input: PackInstallOptions, actor: AuthUser | null, how: InstallHow = {}): Promise<PackInstallResult> {
  if (def.kind === 'tile') throw badRequest(`${def.name} is part of Opsvorn (${def.link ?? 'built in'}); there is nothing to install`);
  return ctx.mutex.run(`packs:${def.id}`, async () => {
    const [inst] = await ctx.db.select().from(packInstallations).where(eq(packInstallations.packId, def.id));
    const [state] = await ctx.db.select().from(packState).where(eq(packState.packId, def.id));
    const opts = await resolveOptions(ctx, def, input, inst ?? null, state ?? null);
    const rendered = render(def, opts);
    const desired = desiredResources(rendered);
    const items = (inst?.items ?? []) as StoredItem[];
    const current = await loadCurrent(ctx, items);
    const svc = createMonitorService(ctx);
    const user = actor ?? SYSTEM_USER;

    const next: StoredItem[] = [];
    const skipped = schemeSkips(def, rendered);
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let pipelinesChanged = false;
    const deleted = new Set<string>();
    let failure: unknown = null;
    try {
      for (const d of desired) {
        const item = items.find((i) => i.kind === d.kind && i.key === d.key);
        const cur = item ? current.get(rowKey(item.kind, item.id)) : undefined;
        if (item && cur) {
          const curHash = hashShape(cur.shape);
          if (curHash !== item.hash && !input.overwrite) {
            skipped.push({ kind: d.kind, key: d.key, name: cur.name, reason: 'Edited since it was installed: kept as is (reinstall with overwrite to replace it)' });
            next.push(item);
          } else if (curHash === d.hash) {
            unchanged++;
            next.push({ ...item, name: d.name, version: def.version, hash: d.hash });
          } else {
            const shape = await updateResource(ctx, svc, user, d, item.id, cur);
            updated++;
            if (d.kind === 'pipeline') pipelinesChanged = true;
            next.push({ ...item, name: d.name, version: def.version, hash: hashShape(shape) });
          }
          continue;
        }
        const res = await createResource(ctx, svc, user, d);
        created++;
        if (d.kind === 'pipeline') pipelinesChanged = true;
        next.push({ kind: d.kind, key: d.key, id: res.id, name: d.name, version: def.version, hash: hashShape(res.shape) });
      }

      // Resources the selection (or the new version) no longer has.
      for (const item of items) {
        if (desired.some((d) => d.kind === item.kind && d.key === item.key)) continue;
        const cur = current.get(rowKey(item.kind, item.id));
        if (!cur) continue;
        if (hashShape(cur.shape) !== item.hash && !input.overwrite) {
          skipped.push({ kind: item.kind, key: item.key, name: cur.name, reason: 'No longer selected, but edited since it was installed: kept and detached from the pack' });
          continue;
        }
        if (await deleteResource(ctx, svc, item, cur)) {
          deleted.add(rowKey(item.kind, item.id));
          if (item.kind === 'pipeline') pipelinesChanged = true;
        } else {
          skipped.push({ kind: item.kind, key: item.key, name: cur.name, reason: 'No longer selected, but a composite monitor uses it: kept and detached from the pack' });
        }
      }
    } catch (e) {
      failure = e;
      // A write failed half way: keep tracking every resource that still exists so nothing is orphaned.
      const tracked = new Set(next.map((i) => rowKey(i.kind, i.id)));
      for (const item of items) {
        const k = rowKey(item.kind, item.id);
        if (!tracked.has(k) && !deleted.has(k) && current.has(k)) next.push(item);
      }
    }
    if (pipelinesChanged) invalidatePipelines(ctx);
    if (failure && !inst && !next.length) throw failure;

    const now = new Date();
    const values = {
      version: def.version,
      scheme: opts.scheme,
      options: { ...opts, offered: offeredKeys(def) } as unknown as Record<string, unknown>,
      items: next,
      updatedAt: now,
    };
    if (inst) await ctx.db.update(packInstallations).set(values).where(eq(packInstallations.id, inst.id));
    else await ctx.db.insert(packInstallations).values({ ...values, packId: def.id, autoInstalled: Boolean(how.auto), createdBy: actor?.id ?? null, createdAt: now });

    if (!state) {
      await ctx.db
        .insert(packState)
        .values({ packId: def.id, noData: resolveNoData(def, null, opts.serviceId) as unknown as Record<string, unknown>, updatedAt: now })
        .onConflictDoNothing();
    } else if (noDataUnset(state.noData)) {
      await ctx.db
        .update(packState)
        .set({ noData: resolveNoData(def, null, opts.serviceId) as unknown as Record<string, unknown>, updatedAt: now })
        .where(eq(packState.packId, def.id));
    }

    if (failure) throw failure;
    const installation = (await presentInstallations(ctx, [def]))[0]!;
    return { installation, created, updated, unchanged, skipped };
  });
}

// ---------------------------------------------------------------- upgrade

export async function planUpgrade(ctx: Ctx, def: PackDef): Promise<PackUpgradePlan> {
  const [inst] = await ctx.db.select().from(packInstallations).where(eq(packInstallations.packId, def.id));
  if (!inst) throw notFound(`Installation of ${def.name}`);
  const [state] = await ctx.db.select().from(packState).where(eq(packState.packId, def.id));
  const opts = await resolveOptions(ctx, def, {}, inst, state ?? null);
  const rendered = render(def, opts);
  const desired = desiredResources(rendered);
  const items = inst.items as StoredItem[];
  const current = await loadCurrent(ctx, items);
  const changes: PackChange[] = [];
  for (const d of desired) {
    const item = items.find((i) => i.kind === d.kind && i.key === d.key);
    const cur = item ? current.get(rowKey(item.kind, item.id)) : undefined;
    if (!item) changes.push({ kind: d.kind, key: d.key, name: d.name, action: 'add', modified: false, fields: [] });
    else if (!cur) changes.push({ kind: d.kind, key: d.key, name: d.name, action: 'recreate', modified: false, fields: [] });
    else {
      const modified = hashShape(cur.shape) !== item.hash;
      const same = hashShape(cur.shape) === d.hash;
      changes.push({ kind: d.kind, key: d.key, name: d.name, action: same ? 'keep' : 'update', modified, fields: same ? [] : diffPaths(cur.shape, d.shape) });
    }
  }
  for (const item of items) {
    if (desired.some((d) => d.kind === item.kind && d.key === item.key)) continue;
    const cur = current.get(rowKey(item.kind, item.id));
    if (!cur) continue;
    changes.push({ kind: item.kind, key: item.key, name: cur.name, action: 'remove', modified: hashShape(cur.shape) !== item.hash, fields: [] });
  }
  return {
    packId: def.id,
    fromVersion: inst.version,
    toVersion: def.version,
    available: compareVersions(def.version, inst.version) > 0,
    changes,
  };
}

// ---------------------------------------------------------------- uninstall

export type UninstallOutcome = { ok: true; result: PackUninstallResult } | { ok: false; modified: PackResource[] };

/** Deletes a pack's resources (edited ones only with force or when listed in keep, which detaches them instead). */
export async function uninstallPack(ctx: Ctx, def: PackDef, input: PackUninstallInput): Promise<UninstallOutcome> {
  return ctx.mutex.run(`packs:${def.id}`, async () => {
    const [inst] = await ctx.db.select().from(packInstallations).where(eq(packInstallations.packId, def.id));
    if (!inst) throw notFound(`Installation of ${def.name}`);
    const items = inst.items as StoredItem[];
    const current = await loadCurrent(ctx, items);
    const keep = new Set(input.keep ?? []);
    const resource = (i: StoredItem): PackResource => ({
      kind: i.kind,
      key: i.key,
      id: i.id,
      name: current.get(rowKey(i.kind, i.id))?.name ?? i.name,
      version: i.version,
      state: stateOf(i, current.get(rowKey(i.kind, i.id))),
      url: packResourceUrl(i.kind, i.id),
    });
    const modified = items.filter((i) => !keep.has(i.id) && stateOf(i, current.get(rowKey(i.kind, i.id))) === 'modified');
    if (modified.length && !input.force) return { ok: false, modified: modified.map(resource) };

    const svc = createMonitorService(ctx);
    const deleting = items.filter((i) => !keep.has(i.id) && current.has(rowKey(i.kind, i.id)));
    await svc.assertRemovable(deleting.filter((i) => i.kind === 'monitor').map((i) => current.get(rowKey(i.kind, i.id))!.monitor!));
    let deleted = 0;
    const kept: PackResource[] = items.filter((i) => keep.has(i.id) && current.has(rowKey(i.kind, i.id))).map(resource);
    for (const item of deleting) {
      if (await deleteResource(ctx, svc, item, current.get(rowKey(item.kind, item.id))!)) deleted++;
      else kept.push(resource(item));
    }
    if (deleting.some((i) => i.kind === 'pipeline')) invalidatePipelines(ctx);
    await ctx.db.delete(packInstallations).where(eq(packInstallations.id, inst.id));
    const [state] = await ctx.db.select().from(packState).where(eq(packState.packId, def.id));
    if (state) {
      await resolveNoDataAlert(ctx, def, state, 'pack uninstalled');
      await ctx.db.update(packState).set({ noData: {}, alertId: null, alertSeenAt: null, autoInstall: false, updatedAt: new Date() }).where(eq(packState.packId, def.id));
    }
    return { ok: true, result: { deleted, kept } };
  });
}

/** Resolves the pack's open no-data alert, if any. */
export async function resolveNoDataAlert(ctx: Ctx, def: PackDef, state: StateRow, reason: string): Promise<void> {
  if (state.alertId === null) return;
  const [a] = await ctx.db.select({ serviceId: alerts.serviceId, dedupKey: alerts.dedupKey, status: alerts.status }).from(alerts).where(eq(alerts.id, state.alertId));
  if (a && a.status !== 'resolved') {
    try {
      await resolveServiceAlerts(ctx, a.serviceId, a.dedupKey, reason);
    } catch (e) {
      ctx.log.warn(`Pack ${def.id}: could not resolve the no-data alert: ${errorMessage(e)}`);
    }
  }
  await ctx.db.update(packState).set({ alertId: null, updatedAt: new Date() }).where(eq(packState.packId, def.id));
}

// ---------------------------------------------------------------- presenting

/** Installations of the given packs (only installed ones are returned), with resource states and health. */
export async function presentInstallations(ctx: Ctx, defs: PackDef[], now = Date.now()): Promise<PackInstallation[]> {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const ids = [...byId.keys()];
  if (!ids.length) return [];
  const [insts, states] = await Promise.all([
    ctx.db.select().from(packInstallations).where(inArray(packInstallations.packId, ids)),
    ctx.db.select().from(packState).where(inArray(packState.packId, ids)),
  ]);
  if (!insts.length) return [];
  const stateBy = new Map(states.map((s) => [s.packId, s]));
  const current = await loadCurrent(
    ctx,
    insts.flatMap((i) => i.items as StoredItem[]),
  );
  const alertIds = states.map((s) => s.alertId).filter((x): x is number => x !== null);
  const userIds = [...new Set(insts.map((i) => i.createdBy).filter((x): x is string => Boolean(x)))];
  const [openAlerts, people] = await Promise.all([
    alertIds.length ? ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(inArray(alerts.id, alertIds)) : [],
    userIds.length ? ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [],
  ]);
  const open = new Set(openAlerts.filter((a) => a.status !== 'resolved').map((a) => a.id));
  const names = new Map(people.map((p) => [p.id, p.name]));

  return insts.map((inst) => {
    const def = byId.get(inst.packId)!;
    const state = stateBy.get(inst.packId);
    const { offered: _offered, ...options } = inst.options as unknown as ResolvedPackOptions & { offered?: string[] };
    const items: PackResource[] = (inst.items as StoredItem[]).map((i) => {
      const cur = current.get(rowKey(i.kind, i.id));
      return { kind: i.kind, key: i.key, id: i.id, name: cur?.name ?? i.name, version: i.version, state: stateOf(i, cur), url: packResourceUrl(i.kind, i.id) };
    });
    const lastSeen = state?.lastSeenAt ?? null;
    return {
      id: inst.id,
      packId: inst.packId,
      version: inst.version,
      latestVersion: def.version,
      scheme: inst.scheme as NamingScheme,
      autoInstalled: inst.autoInstalled,
      installedAt: inst.createdAt.toISOString(),
      updatedAt: inst.updatedAt.toISOString(),
      upgradeAvailable: compareVersions(def.version, inst.version) > 0,
      resources: items.length,
      modified: items.filter((i) => i.state === 'modified').length,
      missing: items.filter((i) => i.state === 'missing').length,
      health: healthOf(def, lastSeen, now),
      lastDataAt: lastSeen?.toISOString() ?? null,
      noDataAlert: state?.alertId != null && open.has(state.alertId),
      options,
      items,
      noData: resolveNoData(def, state?.noData, options.serviceId ?? null),
      createdBy: inst.createdBy ? { id: inst.createdBy, name: names.get(inst.createdBy) ?? 'Unknown user' } : null,
    };
  });
}
