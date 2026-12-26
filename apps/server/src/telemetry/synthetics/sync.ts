// Tests as code: export API and browser tests as JSON or YAML, and upsert a set of tests by `key`
// (PUT /api/v1/synthetics/sync) with a dry-run diff, for GitOps.
import { asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../../auth';
import { channels, monitors, services, syntheticTestKeys } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { Monitor } from '../../engine/ingest';
import { errorMessage } from '../../lib/util';
import type { createMonitorService } from '../../api/monitors';
import { createMonitorSchema } from '../../api/monitors';
import { SYNTHETIC_TEST_TYPES, type SyntheticTestType } from '../../shared/types';
import { slugKey, testKeys } from './overview';
import { containsMask, MASK, restoreMasked } from './secrets';

export { slugKey };

type MonitorService = ReturnType<typeof createMonitorService>;

export const TEST_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export const testDocSchema = z.object({
  key: z.string().trim().toLowerCase().regex(TEST_KEY_RE, 'Keys use a-z, 0-9, ".", "_" and "-" (at most 100 characters)'),
  name: z.string().trim().min(1).max(200),
  type: z.enum(SYNTHETIC_TEST_TYPES),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  intervalSeconds: z.number().int().min(1).max(86_400).optional(),
  timeoutMs: z.number().int().min(500).max(300_000).optional(),
  locations: z.array(z.string().min(1).max(64)).max(50).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  service: z.string().max(200).nullable().optional(),
  channels: z.array(z.string().max(200)).max(50).optional(),
  severity: z.enum(['critical', 'high', 'warning', 'info']).optional(),
  failureThreshold: z.number().int().min(1).max(100).optional(),
  recoveryThreshold: z.number().int().min(1).max(100).optional(),
  minFailingLocations: z.number().int().min(1).max(50).optional(),
  retryIntervalSeconds: z.number().int().min(1).max(86_400).nullable().optional(),
  degradedThresholdMs: z.number().int().min(1).max(600_000).nullable().optional(),
  renotifyMinutes: z.number().int().min(1).max(10_080).nullable().optional(),
  runbookUrl: z.url().max(2000).nullable().optional(),
  autoResolve: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()),
});
export type TestDoc = z.infer<typeof testDocSchema>;

export interface SyncChange {
  key: string;
  name: string;
  id?: string;
  /** Fields that differ (updates only). */
  changes?: string[];
  /** An existing test without a key that this entry takes over (matched by name). */
  adopted?: boolean;
}

export interface SyncPlan {
  create: SyncChange[];
  update: SyncChange[];
  unchanged: SyncChange[];
  delete: SyncChange[];
  errors: Array<{ key: string; name: string; error: string }>;
  applied: boolean;
}

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

/** Values that an omitted optional field stands for, so "absent" and "default" compare equal. */
function defaultsOf(k: keyof TestDoc): unknown {
  if (k === 'locations' || k === 'tags' || k === 'channels') return [];
  if (k === 'description') return '';
  if (k === 'minFailingLocations') return 1;
  return null;
}

/** A test as a document (the export format and the sync input). */
export function toDoc(m: Monitor, key: string, names: { services: Map<string, string>; channels: Map<string, string> }, config = m.config): TestDoc {
  return {
    key,
    name: m.name,
    type: m.type as SyntheticTestType,
    ...(m.description ? { description: m.description } : {}),
    enabled: m.enabled,
    intervalSeconds: m.intervalSeconds,
    timeoutMs: m.timeoutMs,
    ...(m.locations.length ? { locations: m.locations } : {}),
    ...(m.tags.length ? { tags: m.tags } : {}),
    ...(m.serviceId && names.services.has(m.serviceId) ? { service: names.services.get(m.serviceId)! } : {}),
    ...(m.channelIds.length ? { channels: m.channelIds.map((id) => names.channels.get(id)).filter((n): n is string => Boolean(n)) } : {}),
    severity: m.severity as TestDoc['severity'],
    failureThreshold: m.failureThreshold,
    recoveryThreshold: m.recoveryThreshold,
    ...(m.minFailingLocations > 1 ? { minFailingLocations: m.minFailingLocations } : {}),
    ...(m.retryIntervalSeconds ? { retryIntervalSeconds: m.retryIntervalSeconds } : {}),
    ...(m.degradedThresholdMs ? { degradedThresholdMs: m.degradedThresholdMs } : {}),
    ...(m.renotifyMinutes ? { renotifyMinutes: m.renotifyMinutes } : {}),
    ...(m.runbookUrl ? { runbookUrl: m.runbookUrl } : {}),
    autoResolve: m.autoResolve,
    config,
  };
}

export async function nameMaps(ctx: Pick<Ctx, 'db'>) {
  const [svc, ch] = await Promise.all([ctx.db.select({ id: services.id, name: services.name }).from(services), ctx.db.select({ id: channels.id, name: channels.name }).from(channels)]);
  return { services: new Map(svc.map((s) => [s.id, s.name])), channels: new Map(ch.map((c) => [c.id, c.name])) };
}

/** Exported documents of the given tests (all API and browser tests by default). */
export async function exportTests(ctx: Pick<Ctx, 'db'>, ids: string[] | null, redact: (config: Record<string, unknown>) => Record<string, unknown>): Promise<TestDoc[]> {
  const all = await ctx.db.select().from(monitors).where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES])).orderBy(asc(monitors.name));
  const list = ids?.length ? all.filter((m) => ids.includes(m.id)) : all;
  const [keys, names] = await Promise.all([testKeys(ctx), nameMaps(ctx)]);
  return list.map((m) => {
    const key = keys.get(m.id) ?? slugKey(m.name);
    return toDoc(m, key, names, redact(m.config));
  });
}

/** Plans (and with apply, performs) an upsert of tests by key. `prune` deletes keyed tests that are absent. */
export async function syncTests(
  ctx: Ctx,
  svc: MonitorService,
  user: AuthUser,
  docs: unknown[],
  opts: { dryRun: boolean; prune: boolean },
): Promise<SyncPlan & { ids: Record<string, string> }> {
  const plan: SyncPlan = { create: [], update: [], unchanged: [], delete: [], errors: [], applied: false };
  const all = await ctx.db.select().from(monitors).where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES]));
  const byId = new Map(all.map((m) => [m.id, m]));
  const keyRows = await ctx.db.select().from(syntheticTestKeys);
  // Keys shown by exports and the UI (synced keys, else name slugs) identify tests; syncing pins them.
  const idByKey = new Map([...(await testKeys(ctx))].map(([id, key]) => [key, id]));
  const keyed = new Set(keyRows.map((k) => k.monitorId));
  const names = await nameMaps(ctx);
  const svcByName = new Map([...names.services].map(([id, n]) => [n.toLowerCase(), id]));
  const chByName = new Map([...names.channels].map(([id, n]) => [n.toLowerCase(), id]));
  const seen = new Set<string>();
  const work: Array<{ doc: TestDoc; existing: Monitor | null; input: z.infer<typeof createMonitorSchema>; adopted: boolean; prepared: Record<string, unknown> }> = [];

  for (const raw of docs) {
    const rawKey = String((raw as { key?: unknown })?.key ?? '');
    const rawName = String((raw as { name?: unknown })?.name ?? '(unnamed)');
    try {
      const parsed = testDocSchema.safeParse(raw);
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || 'test'}: ${i.message}`).join('; '));
      const doc = parsed.data;
      if (seen.has(doc.key)) throw new Error('Duplicate key in the set');
      seen.add(doc.key);
      let existing = idByKey.has(doc.key) ? (byId.get(idByKey.get(doc.key)!) ?? null) : null;
      let adopted = false;
      if (existing && !keyed.has(existing.id)) {
        adopted = true;
        keyed.add(existing.id);
      }
      if (!existing) {
        const sameName = all.find((m) => m.name === doc.name && m.type === doc.type && !keyed.has(m.id));
        if (sameName) {
          existing = sameName;
          adopted = true;
          keyed.add(sameName.id);
        }
      }
      if (existing && existing.type !== doc.type) throw new Error(`The type cannot change (${existing.type} → ${doc.type})`);
      const serviceId = doc.service == null ? null : svcByName.get(doc.service.toLowerCase());
      if (doc.service && !serviceId) throw new Error(`Unknown service "${doc.service}"`);
      const channelIds = (doc.channels ?? []).map((n) => {
        const id = chByName.get(n.toLowerCase());
        if (!id) throw new Error(`Unknown notification channel "${n}"`);
        return id;
      });
      // Exports mask credentials: masked values keep what the test stores today.
      const config = existing ? restoreMasked(doc.config, existing.config) : doc.config;
      if (containsMask(config)) throw new Error(`The config contains masked values (${MASK}); put in the real value or a {{ VARIABLE }}`);
      const { key: _key, service: _service, channels: _channels, ...fields } = { ...doc, config };
      const input = createMonitorSchema.parse({ ...fields, serviceId: doc.service === undefined ? undefined : serviceId, channelIds });
      const prepared = (await svc.prepare(user, doc.type, input, existing)) as Record<string, unknown>;
      work.push({ doc, existing, input, adopted, prepared });
    } catch (err) {
      plan.errors.push({ key: rawKey, name: rawName, error: errorMessage(err) });
    }
  }

  for (const w of work) {
    if (!w.existing) {
      plan.create.push({ key: w.doc.key, name: w.doc.name });
      continue;
    }
    const current = toDoc(w.existing, w.doc.key, names);
    // Compare what would be stored: configs get their defaults, intervals the instance minimum.
    const next = { ...w.doc, ...(w.prepared.config ? { config: w.prepared.config } : {}), ...(w.prepared.intervalSeconds ? { intervalSeconds: w.prepared.intervalSeconds } : {}) } as TestDoc;
    const changes = (Object.keys(next) as Array<keyof TestDoc>).filter((k) => k !== 'key' && stable(next[k] ?? defaultsOf(k)) !== stable(current[k] ?? defaultsOf(k)));
    const entry: SyncChange = { key: w.doc.key, name: w.doc.name, id: w.existing.id, ...(w.adopted ? { adopted: true } : {}) };
    if (changes.length || w.adopted) plan.update.push({ ...entry, changes });
    else plan.unchanged.push(entry);
  }
  if (opts.prune) {
    for (const k of keyRows) {
      if (seen.has(k.key)) continue;
      const m = byId.get(k.monitorId);
      if (m) plan.delete.push({ key: k.key, name: m.name, id: m.id });
    }
  }
  const ids: Record<string, string> = {};
  if (plan.errors.length || opts.dryRun) return { ...plan, ids };

  if (plan.delete.length) await svc.assertRemovable(plan.delete.map((d) => byId.get(d.id!)!));
  const now = new Date();
  for (const w of work) {
    const { enabled, type: _type, ...input } = w.input;
    let id: string;
    if (w.existing) {
      if (plan.update.some((u) => u.id === w.existing!.id)) await svc.update(user, w.existing, input);
      if (enabled === false && w.existing.enabled) await svc.pause(w.existing, user.name);
      else if (enabled === true && !w.existing.enabled) await svc.resume(w.existing, user.name);
      id = w.existing.id;
    } else {
      id = (await svc.create(user, w.input)).id;
    }
    ids[w.doc.key] = id;
    await ctx.db.delete(syntheticTestKeys).where(eq(syntheticTestKeys.monitorId, id));
    await ctx.db.insert(syntheticTestKeys).values({ monitorId: id, key: w.doc.key, syncedAt: now });
  }
  for (const d of plan.delete) await svc.remove(byId.get(d.id!)!);
  return { ...plan, applied: true, ids };
}
