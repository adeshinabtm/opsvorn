// Release freezes: an error-budget policy (or a person) freezes releases of a service while its budget
// is spent. Deploy tooling asks GET /api/v1/slos/freeze?service=…; other features call isReleaseFrozen.
import { and, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { serviceDefinitions, services, sloFreezes, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { SloFreeze } from '../shared/slo';
import { writeChangeEvent } from '../telemetry/insights/events';
import type { SloDb } from './db';

export type FreezeRow = typeof sloFreezes.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const freezeActive = (f: Pick<FreezeRow, 'endedAt' | 'endsAt'>, now = Date.now()) => !f.endedAt && (!f.endsAt || f.endsAt.getTime() > now);

/** Lower-cased service names a freeze covers: the on-call service, telemetry services routed to it, and `service:` tags. */
export async function freezeServiceNames(db: SloDb, serviceId: string | null, tags: string[] = []): Promise<string[]> {
  const names = new Set<string>();
  if (serviceId) {
    const [svc] = await db.db.select({ name: services.name }).from(services).where(eq(services.id, serviceId));
    if (svc) names.add(svc.name.trim().toLowerCase());
    const defs = await db.db.select({ service: serviceDefinitions.service }).from(serviceDefinitions).where(eq(serviceDefinitions.oncallServiceId, serviceId));
    for (const d of defs) names.add(d.service.trim().toLowerCase());
  }
  for (const t of tags) {
    const m = /^service:(.+)$/i.exec(t.trim());
    if (m) names.add(m[1]!.trim().toLowerCase());
  }
  names.delete('');
  return [...names].sort();
}

export async function activeFreezes(db: SloDb, now = Date.now()): Promise<FreezeRow[]> {
  const list = await db.db.select().from(sloFreezes).where(isNull(sloFreezes.endedAt));
  return list.filter((f) => freezeActive(f, now));
}

/** Active freezes covering a service, given as an on-call service id or a (telemetry or on-call) service name. */
export async function releaseFreezes(db: SloDb, service: string, now = Date.now()): Promise<FreezeRow[]> {
  const key = service.trim();
  if (!key) return [];
  const active = await activeFreezes(db, now);
  if (!active.length) return [];
  const names = new Set([key.toLowerCase()]);
  const ids = new Set<string>();
  if (UUID_RE.test(key)) {
    ids.add(key);
    const [svc] = await db.db.select({ name: services.name }).from(services).where(eq(services.id, key));
    if (svc) names.add(svc.name.trim().toLowerCase());
  } else {
    const defs = await db.db
      .select({ id: serviceDefinitions.oncallServiceId })
      .from(serviceDefinitions)
      .where(inArray(serviceDefinitions.service, [...new Set([key, key.toLowerCase()])]));
    for (const d of defs) if (d.id) ids.add(d.id);
  }
  return active.filter((f) => (f.serviceId !== null && ids.has(f.serviceId)) || f.services.some((s) => names.has(s)));
}

/** Whether releases of a service are frozen right now (by an exhausted error budget or by hand). */
export async function isReleaseFrozen(db: SloDb, service: string): Promise<boolean> {
  return (await releaseFreezes(db, service)).length > 0;
}

export interface FreezeInput {
  sloId?: string | null;
  serviceId?: string | null;
  services: string[];
  reason: string;
  source: 'policy' | 'manual';
  policyId?: string | null;
  endsAt?: Date | null;
  createdBy?: string | null;
}

export async function createFreeze(ctx: Ctx, input: FreezeInput): Promise<FreezeRow> {
  const [row] = await ctx.db
    .insert(sloFreezes)
    .values({
      sloId: input.sloId ?? null,
      serviceId: input.serviceId ?? null,
      services: [...new Set(input.services.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort(),
      reason: input.reason.slice(0, 1000),
      source: input.source,
      policyId: input.policyId ?? null,
      endsAt: input.endsAt ?? null,
      createdBy: input.createdBy ?? null,
    })
    .returning();
  await announce(ctx, row!, true);
  return row!;
}

/** Ends the active freezes matching `filter`; returns them. */
export async function endFreezes(ctx: Ctx, filter: { id?: string; sloId?: string; policyId?: string }, endedBy: string, now = Date.now()): Promise<FreezeRow[]> {
  const where: SQL[] = [isNull(sloFreezes.endedAt)];
  if (filter.id) where.push(eq(sloFreezes.id, filter.id));
  if (filter.sloId) where.push(eq(sloFreezes.sloId, filter.sloId));
  if (filter.policyId) where.push(eq(sloFreezes.policyId, filter.policyId));
  const ended = await ctx.db
    .update(sloFreezes)
    .set({ endedAt: new Date(now), endedBy: endedBy.slice(0, 200) })
    .where(and(...where))
    .returning();
  for (const f of ended) await announce(ctx, f, false);
  return ended;
}

/** Closes freezes whose end time has passed. */
export async function endExpiredFreezes(ctx: Ctx, now = Date.now()): Promise<number> {
  const ended = await ctx.db
    .update(sloFreezes)
    .set({ endedAt: sql`${sloFreezes.endsAt}`, endedBy: 'expired' })
    .where(and(isNull(sloFreezes.endedAt), lte(sloFreezes.endsAt, new Date(now))))
    .returning({ id: sloFreezes.id });
  return ended.length;
}

/** Freezes show up on the event stream next to the deployments they hold back. */
async function announce(ctx: Ctx, f: FreezeRow, started: boolean): Promise<void> {
  try {
    const who = f.services.join(', ') || 'service';
    await writeChangeEvent(ctx, {
      ts: started ? f.startedAt.getTime() : (f.endedAt ?? new Date()).getTime(),
      kind: 'custom',
      title: started ? `Release freeze started: ${who}` : `Release freeze lifted: ${who}`,
      text: started ? f.reason : `Ended by ${f.endedBy ?? 'Opsvorn'}. ${f.reason}`.trim(),
      service: f.services[0] ?? null,
      tags: { freeze: f.id, ...(f.sloId ? { slo: f.sloId } : {}) },
      source: 'slo',
      url: f.sloId ? `/slos/${f.sloId}` : '/slos/freezes',
      alertType: started ? 'warning' : 'success',
      dedupKey: `slo-freeze:${f.id}:${started ? 'start' : 'end'}`,
    });
  } catch (err) {
    ctx.log.warn(`Could not record the release freeze event: ${errorMessage(err)}`);
  }
}

export async function freezeInfo(db: SloDb, list: FreezeRow[]): Promise<SloFreeze[]> {
  const ids = [...new Set(list.flatMap((f) => (f.sloId ? [f.sloId] : [])))];
  const names = new Map(
    ids.length ? (await db.db.select({ id: slos.id, name: slos.name }).from(slos).where(inArray(slos.id, ids))).map((s) => [s.id, s.name] as const) : [],
  );
  return list.map((f) => ({
    id: f.id,
    sloId: f.sloId,
    sloName: f.sloId ? (names.get(f.sloId) ?? null) : null,
    serviceId: f.serviceId,
    services: f.services,
    reason: f.reason,
    source: f.source === 'policy' ? 'policy' : 'manual',
    policyId: f.policyId,
    startedAt: f.startedAt.toISOString(),
    endsAt: f.endsAt?.toISOString() ?? null,
    endedAt: f.endedAt?.toISOString() ?? null,
    endedBy: f.endedBy,
  }));
}
