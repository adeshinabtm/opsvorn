import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { gitopsBindings, gitopsSources, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { createAlert, resolveServiceAlerts } from '../engine/alerts';
import { noticeMessage, notifyChannels } from '../notify/send';
import { ROLE_RANK, type Role } from '../shared/types';
import { driftDiff, kindClosure, kindContext, liveComparable, openSession, sealRefs, secretPathsFor, type Binding, type Session } from './engine';
import { apiErrorMessage, ioForUser, type KindIO } from './io';
import { getKind } from './registry';
import type { DiffEntry } from './types';
import { deepEqual, hashValue } from './util';

export type DriftStatus = 'in_sync' | 'drifted' | 'missing' | 'error';

export interface Actor {
  userId: string;
  role: Role;
}

/** The user background work runs as: the preferred user when it still exists, else the oldest owner or admin. */
export async function resolveActor(ctx: Ctx, preferred?: string | null): Promise<Actor | null> {
  if (preferred) {
    const [u] = await ctx.db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, preferred));
    if (u) return { userId: u.id, role: u.role as Role };
  }
  const admins = await ctx.db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(inArray(users.role, ['owner', 'admin']))
    .orderBy(asc(users.createdAt));
  admins.sort((a, b) => ROLE_RANK[b.role as Role] - ROLE_RANK[a.role as Role]);
  return admins[0] ? { userId: admins[0].id, role: admins[0].role as Role } : null;
}

export interface DriftCheckResult {
  checked: number;
  inSync: number;
  drifted: number;
  missing: number;
  errors: number;
  /** Bindings whose drift is new or changed in this check. */
  changed: Array<{ kind: string; name: string; sourceId: string | null; status: DriftStatus; drift: DiffEntry[] }>;
  error?: string;
}

interface CheckOptions {
  /** Only bindings of this source (null = manual applies). */
  sourceId?: string | null;
  kinds?: string[];
  /** Reads with this client instead of a background admin identity. */
  io?: KindIO;
  /** Sends drift notifications, pages and reverts (the background loop). */
  react?: boolean;
}

/** Compares every resource managed by code with the state recorded at its last apply. */
export async function checkDrift(ctx: Ctx, opts: CheckOptions = {}): Promise<DriftCheckResult> {
  const result: DriftCheckResult = { checked: 0, inSync: 0, drifted: 0, missing: 0, errors: 0, changed: [] };
  const all = await ctx.db.select().from(gitopsBindings);
  const bindings = all.filter(
    (b) => getKind(b.kind) && (opts.sourceId === undefined || (b.sourceId ?? null) === opts.sourceId) && (!opts.kinds?.length || opts.kinds.includes(b.kind)),
  );
  if (!bindings.length) return result;

  let io = opts.io;
  let ownIo = false;
  if (!io) {
    const actor = await resolveActor(ctx);
    if (!actor) return { ...result, error: 'No admin user to read resources as' };
    io = ioForUser(ctx, actor.userId);
    ownIo = true;
  }
  try {
    const s = await openSession(ctx, io, kindClosure(bindings.map((b) => b.kind)), all);
    sealRefs(s);
    const now = new Date();
    for (const b of bindings) {
      const { status, drift, error } = await evaluateBinding(ctx, s, b);
      result.checked++;
      if (status === 'in_sync') result.inSync++;
      else if (status === 'drifted') result.drifted++;
      else if (status === 'missing') result.missing++;
      else result.errors++;
      const isNew = status !== b.driftStatus || (status === 'drifted' && !deepEqual(drift, b.drift));
      if (isNew && (status === 'drifted' || status === 'missing')) result.changed.push({ kind: b.kind, name: b.name, sourceId: b.sourceId, status, drift });
      if (status === b.driftStatus && deepEqual(drift, b.drift) && (error ?? null) === (b.driftError ?? null)) {
        await ctx.db.update(gitopsBindings).set({ driftCheckedAt: now }).where(and(eq(gitopsBindings.kind, b.kind), eq(gitopsBindings.name, b.name)));
        continue;
      }
      await ctx.db
        .update(gitopsBindings)
        .set({
          driftStatus: status,
          drift: drift as unknown as Record<string, unknown>[],
          driftError: error ?? null,
          driftCheckedAt: now,
          ...(status === 'in_sync' ? { driftNotifiedAt: null } : {}),
        })
        .where(and(eq(gitopsBindings.kind, b.kind), eq(gitopsBindings.name, b.name), eq(gitopsBindings.resourceId, b.resourceId)));
    }
  } catch (err) {
    result.error = apiErrorMessage(err);
  } finally {
    if (ownIo) await io.close().catch(() => {});
  }
  if (opts.react && !result.error) {
    await reactToDrift(ctx, result).catch((err) => ctx.log.warn('gitops drift reaction failed', err));
    // A drift page resolves itself once everything its source manages is back in sync.
    const justChanged = new Set(result.changed.map((c) => c.sourceId));
    for (const id of new Set(bindings.map((b) => b.sourceId))) {
      if (id && !justChanged.has(id)) await resolveSourcePageIfHealthy(ctx, id).catch((err) => ctx.log.warn('gitops: resolving a drift page failed', err));
    }
  }
  return result;
}

async function evaluateBinding(ctx: Ctx, s: Session, b: Binding): Promise<{ status: DriftStatus; drift: DiffEntry[]; error?: string }> {
  const kind = getKind(b.kind)!;
  const loadError = s.loadErrors.get(b.kind);
  if (loadError) return { status: 'error', drift: [], error: `Could not read ${b.kind} resources: ${loadError}` };
  const live = s.live.get(b.kind)?.get(b.resourceId);
  if (!live) return { status: 'missing', drift: [] };
  try {
    const sink: string[] = [];
    const liveSpec = (await kind.toSpec(live, kindContext(s, sink))) as Record<string, unknown>;
    const known = b.secretHashes ?? {};
    const paths = secretPathsFor(kind, [liveSpec, b.lastApplied], Object.keys(known));
    const liveCmpFull = liveComparable(ctx, liveSpec, paths, known);
    if (hashValue(liveCmpFull) === b.liveHash) return { status: 'in_sync', drift: [] };
    const drift = driftDiff(liveCmpFull, b);
    return { status: drift.length ? 'drifted' : 'in_sync', drift };
  } catch (err) {
    return { status: 'error', drift: [], error: apiErrorMessage(err) };
  }
}

const describe = (d: DiffEntry) =>
  d.secret ? `${d.path} (secret) changed` : d.op === 'add' ? `${d.path} added` : d.op === 'remove' ? `${d.path} removed` : `${d.path}: ${short(d.before)} → ${short(d.after)}`;
const short = (v: unknown) => {
  const s = JSON.stringify(v) ?? 'null';
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};

/** One line per drifted resource, for notifications and alerts. */
export function driftLines(changed: DriftCheckResult['changed'], max = 15): string[] {
  const lines = changed.slice(0, max).map((c) => (c.status === 'missing' ? `${c.kind}/${c.name}: deleted outside of config as code` : `${c.kind}/${c.name}: ${c.drift.slice(0, 3).map(describe).join('; ')}${c.drift.length > 3 ? ` (+${c.drift.length - 3} more)` : ''}`));
  if (changed.length > max) lines.push(`... and ${changed.length - max} more`);
  return lines;
}

async function reactToDrift(ctx: Ctx, result: DriftCheckResult) {
  const bySource = new Map<string, DriftCheckResult['changed']>();
  for (const c of result.changed) {
    if (!c.sourceId) continue;
    bySource.set(c.sourceId, [...(bySource.get(c.sourceId) ?? []), c]);
  }
  if (!bySource.size) return;
  const sources = await ctx.db.select().from(gitopsSources).where(inArray(gitopsSources.id, [...bySource.keys()]));
  for (const src of sources) {
    const changed = bySource.get(src.id)!;
    const lines = driftLines(changed);
    if (src.revertDrift && src.enabled) {
      // Imported lazily: sources.ts imports this module.
      const { revertSourceDrift } = await import('./sources');
      const outcome = await revertSourceDrift(ctx, src).catch((err) => ({ status: 'failed', error: apiErrorMessage(err) }));
      lines.push('', outcome.status === 'applied' || outcome.status === 'noop' ? 'Opsvorn reverted these changes to match Git.' : `Reverting to match Git failed: ${outcome.error ?? outcome.status}`);
    }
    if (src.notifyOnDrift && src.notifyChannelIds.length) {
      const msg = noticeMessage(ctx, {
        title: `Configuration drift in "${src.name}"`,
        text: lines.join('\n'),
        url: '/config-as-code?tab=drift',
        state: 'degraded',
        severity: 'warning',
        dedupKey: `gitops:drift:${src.id}`,
        fields: [{ name: 'Resources', value: String(changed.length) }],
      });
      await notifyChannels(ctx, src.notifyChannelIds, msg);
    }
    if (src.pageServiceId) {
      await createAlert(ctx, {
        serviceId: src.pageServiceId,
        summary: `Configuration drift in "${src.name}": ${changed.length} resource${changed.length === 1 ? '' : 's'} changed outside of Git`,
        details: lines.join('\n'),
        severity: 'warning',
        source: 'gitops',
        dedupKey: `gitops:source:${src.id}`,
        meta: { sourceId: src.id, resources: changed.map((c) => `${c.kind}/${c.name}`) },
      });
    }
    const keys = changed.map((c) => c.name);
    await ctx.db
      .update(gitopsBindings)
      .set({ driftNotifiedAt: new Date() })
      .where(and(eq(gitopsBindings.sourceId, src.id), inArray(gitopsBindings.name, keys)));
  }
}

/** Resolves the source's page once its last sync succeeded and nothing it manages has drifted. */
export async function resolveSourcePageIfHealthy(ctx: Ctx, sourceId: string) {
  const [src] = await ctx.db.select().from(gitopsSources).where(eq(gitopsSources.id, sourceId));
  if (!src?.pageServiceId) return;
  if (src.lastStatus === 'failed' || src.lastStatus === 'partial') return;
  const bad = await ctx.db
    .select({ name: gitopsBindings.name })
    .from(gitopsBindings)
    .where(and(eq(gitopsBindings.sourceId, sourceId), or(eq(gitopsBindings.driftStatus, 'drifted'), eq(gitopsBindings.driftStatus, 'missing'))))
    .limit(1);
  if (bad.length) return;
  await resolveServiceAlerts(ctx, src.pageServiceId, `gitops:source:${src.id}`, 'Config as code: source healthy again');
}

/** Drift summary per scope for the overview. */
export async function driftSummary(ctx: Ctx) {
  const rows = await ctx.db
    .select({ sourceId: gitopsBindings.sourceId, status: gitopsBindings.driftStatus, checkedAt: gitopsBindings.driftCheckedAt })
    .from(gitopsBindings);
  const out = { total: rows.length, in_sync: 0, drifted: 0, missing: 0, error: 0, lastCheckedAt: null as string | null };
  for (const r of rows) {
    if (r.status in out) (out as unknown as Record<string, number>)[r.status]++;
    const at = r.checkedAt?.toISOString() ?? null;
    if (at && (!out.lastCheckedAt || at > out.lastCheckedAt)) out.lastCheckedAt = at;
  }
  return out;
}
