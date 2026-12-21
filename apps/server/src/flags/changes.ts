// The change pipeline. Every flag change goes through here: validation, optional approval (per
// environment; turning a flag off never waits), scheduling, the optimistic version check, the
// history row, the audit entry and a `feature_flag` change event for the events timeline.
import { and, desc, eq, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { auditLog, featureFlags, flagChanges, flagEnvConfigs, flagEnvironments, flagRollouts, flagSegments, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { hasRole, type AuthUser } from '../auth';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import { recordChangeEvents } from '../telemetry/intake/changes';
import {
  FLAG_KEY_RE,
  RESERVED_FLAG_KEYS,
  defaultEnvConfig,
  diffEnvConfig,
  normalizeEnvConfig,
  singleServedVariation,
  validateEnvConfig,
  validateVariations,
  type ChangeOutcome,
  type ChangeStatus,
  type FlagChange,
  type FlagChangeKind,
  type FlagEnvConfig,
  type FlagGuard,
  type FlagType,
  type FlagVariation,
} from '../shared/flags';
import {
  bumpRevisions,
  configOf,
  envConfigRow,
  findFlag,
  getEnvironment,
  guardOf,
  iso,
  listEnvironments,
  randomSalt,
  snapshotsChanged,
  userRefs,
  type Db,
  type FlagRow,
} from './store';

export interface FlagActor {
  userId: string | null;
  name: string;
  /** Set when Vigil itself acts: the rollout engine, a guard or the scheduler. */
  system: 'rollout' | 'guard' | 'schedule' | null;
  admin: boolean;
}

export const userActor = (u: AuthUser): FlagActor => ({ userId: u.id, name: u.name || u.email, system: null, admin: hasRole(u, 'admin') });
export const systemActor = (system: NonNullable<FlagActor['system']>, name: string, userId: string | null = null): FlagActor => ({ userId, name, system, admin: false });

export type ChangeRow = typeof flagChanges.$inferSelect;

export const flagUrl = (ctx: Ctx, key: string) => `${ctx.config.baseUrl.replace(/\/$/, '')}/feature-flags/${encodeURIComponent(key)}`;

// ---------------------------------------------------------------------------- side effects

export async function auditFlag(ctx: Ctx, actor: FlagActor, action: string, flag: Pick<FlagRow, 'id' | 'key'>, meta: Record<string, unknown> = {}): Promise<void> {
  await ctx.db.insert(auditLog).values({
    userId: actor.userId,
    action,
    entityType: 'feature_flag',
    entityId: flag.id,
    meta: { key: flag.key, ...(actor.system ? { by: actor.system } : {}), ...meta },
  });
}

/** Records a change event; failures are logged, never thrown (the change itself already happened). */
export async function flagChangeEvent(
  ctx: Ctx,
  flag: Pick<FlagRow, 'key' | 'serviceId'>,
  input: { env: string | null; kind: string; title: string; text?: string; actor: FlagActor; alertType?: 'info' | 'success' | 'warning' | 'error'; version?: number | null },
): Promise<void> {
  try {
    let service: string | null = null;
    if (flag.serviceId) {
      const [s] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, flag.serviceId));
      service = s?.name ?? null;
    }
    await recordChangeEvents(ctx, [
      {
        timestamp: Date.now(),
        kind: 'feature_flag',
        title: input.title,
        text: input.text ?? '',
        service,
        env: input.env,
        version: input.version === undefined || input.version === null ? null : String(input.version),
        tags: { flag: flag.key, change: input.kind, ...(input.env ? { env: input.env } : {}), ...(input.actor.system ? { by: input.actor.system } : {}) },
        source: 'vigil-flags',
        url: flagUrl(ctx, flag.key),
        author: input.actor.name,
        alertType: input.alertType ?? 'info',
      },
    ]);
  } catch (err) {
    ctx.log.warn(`recording the change event for flag ${flag.key} failed: ${errorMessage(err)}`);
  }
}

// ------------------------------------------------------------------------------- validation

/** Checks references (segments, prerequisite flags) and prerequisite cycles in one environment. */
export async function validateConfigRefs(db: Db, flag: FlagRow, envKey: string, cfg: FlagEnvConfig): Promise<void> {
  const [segs, flags] = await Promise.all([
    db.select({ key: flagSegments.key }).from(flagSegments),
    db
      .select({ key: featureFlags.key, cfg: flagEnvConfigs.config })
      .from(featureFlags)
      .leftJoin(flagEnvConfigs, and(eq(flagEnvConfigs.flagId, featureFlags.id), eq(flagEnvConfigs.envKey, envKey)))
      .where(isNull(featureFlags.archivedAt)),
  ]);
  const err = validateEnvConfig(cfg, flag.variations, {
    segmentKeys: new Set(segs.map((s) => s.key)),
    flagKeys: new Set(flags.map((f) => f.key)),
    selfKey: flag.key,
  });
  if (err) throw badRequest(err);
  const graph = new Map<string, string[]>();
  for (const f of flags) {
    const pre = (f.cfg as Partial<FlagEnvConfig> | null)?.prerequisites;
    graph.set(f.key, Array.isArray(pre) ? pre.map((p) => p.flagKey) : []);
  }
  graph.set(flag.key, cfg.prerequisites.map((p) => p.flagKey));
  const seen = new Set<string>();
  const stack = [...(graph.get(flag.key) ?? [])];
  while (stack.length) {
    const k = stack.pop()!;
    if (k === flag.key) throw badRequest('These prerequisites would create a cycle');
    if (seen.has(k)) continue;
    seen.add(k);
    stack.push(...(graph.get(k) ?? []));
  }
}

// ------------------------------------------------------------------------------------- rows

export async function toChanges(db: Db, list: ChangeRow[]): Promise<FlagChange[]> {
  const people = await userRefs(db, list.flatMap((c) => [c.requestedBy, c.reviewedBy]));
  const keys = [...new Set(list.map((c) => c.flagKey))];
  const names = keys.length ? new Map((await db.select({ key: featureFlags.key, name: featureFlags.name }).from(featureFlags).where(inArray(featureFlags.key, keys))).map((f) => [f.key, f.name])) : new Map<string, string>();
  return list.map((c) => ({
    id: c.id,
    flagKey: c.flagKey,
    flagName: names.get(c.flagKey) ?? null,
    envKey: c.envKey,
    kind: c.kind as FlagChangeKind,
    status: c.status as ChangeStatus,
    summary: c.summary,
    comment: c.comment,
    before: c.before ?? null,
    after: c.after ?? null,
    baseVersion: c.baseVersion,
    requestedBy: (c.requestedBy && people.get(c.requestedBy)) || null,
    actor: c.actor,
    reviewedBy: (c.reviewedBy && people.get(c.reviewedBy)) || null,
    reviewComment: c.reviewComment,
    reviewedAt: iso(c.reviewedAt),
    scheduledFor: iso(c.scheduledFor),
    appliedAt: iso(c.appliedAt),
    error: c.error,
    createdAt: c.createdAt.toISOString(),
  }));
}

export async function listChanges(ctx: Ctx, opts: { flagKey?: string; status?: ChangeStatus[]; env?: string; limit: number; before?: Date }): Promise<FlagChange[]> {
  const where: SQL[] = [];
  if (opts.flagKey) where.push(eq(flagChanges.flagKey, opts.flagKey));
  if (opts.status?.length) where.push(inArray(flagChanges.status, opts.status));
  if (opts.env) where.push(eq(flagChanges.envKey, opts.env));
  if (opts.before) where.push(sql`${flagChanges.createdAt} < ${opts.before}`);
  const list = await ctx.db
    .select()
    .from(flagChanges)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(flagChanges.createdAt))
    .limit(opts.limit);
  return toChanges(ctx.db, list);
}

async function changeById(ctx: Ctx, id: string): Promise<ChangeRow> {
  const [row] = await ctx.db.select().from(flagChanges).where(eq(flagChanges.id, id));
  if (!row) throw notFound('Change');
  return row;
}

// -------------------------------------------------------------------------- environment config

const sameConfig = (a: FlagEnvConfig, b: FlagEnvConfig) => JSON.stringify(a) === JSON.stringify(b);

function changeKind(before: FlagEnvConfig, after: FlagEnvConfig): FlagChangeKind {
  return before.enabled !== after.enabled && sameConfig({ ...before, enabled: after.enabled }, after) ? 'toggle' : 'config';
}

/** Writes a config if its version still matches; bumps the environment revision. */
async function writeEnvConfig(ctx: Ctx, flag: FlagRow, envKey: string, next: FlagEnvConfig, actor: FlagActor, expectVersion: number | null) {
  const res = await ctx.db.transaction(async (tx) => {
    let cur = await envConfigRow(tx, flag.id, envKey);
    if (!cur) {
      await tx
        .insert(flagEnvConfigs)
        .values({ flagId: flag.id, envKey, config: defaultEnvConfig(flag.defaultOnVariation, flag.defaultOffVariation), version: 0 })
        .onConflictDoNothing();
      cur = await envConfigRow(tx, flag.id, envKey);
      if (!cur) throw notFound('Environment config');
    }
    if (expectVersion !== null && cur.version !== expectVersion) {
      throw conflict(`The flag changed in ${envKey} since this change was prepared (now version ${cur.version}); reload and try again`);
    }
    const before = configOf(flag, cur);
    const prevSingle = singleServedVariation(before);
    const nextSingle = singleServedVariation(next);
    const singleSince = nextSingle === null ? null : prevSingle === nextSingle && cur.singleSince ? cur.singleSince : new Date();
    const [row] = await tx
      .update(flagEnvConfigs)
      .set({ config: next, version: cur.version + 1, updatedBy: actor.userId, updatedAt: new Date(), singleSince })
      .where(and(eq(flagEnvConfigs.flagId, flag.id), eq(flagEnvConfigs.envKey, envKey), eq(flagEnvConfigs.version, cur.version)))
      .returning();
    if (!row) throw conflict('The flag was changed at the same time; reload and try again');
    await bumpRevisions(tx, [envKey]);
    return { before, version: row.version };
  });
  snapshotsChanged(ctx, [envKey]);
  return res;
}

export interface ApplyOptions {
  kind?: FlagChangeKind;
  comment?: string;
  /** Pending or scheduled change being carried out. */
  changeId?: string;
  expectVersion?: number | null;
  /** Overrides the computed summary (rollout steps describe themselves). */
  summary?: string;
  alertType?: 'info' | 'success' | 'warning' | 'error';
}

/** Applies a config right away and records it everywhere. */
export async function applyEnvChange(ctx: Ctx, flag: FlagRow, envKey: string, next: FlagEnvConfig, actor: FlagActor, opts: ApplyOptions = {}): Promise<ChangeRow> {
  return ctx.mutex.run(`flags:${flag.id}:${envKey}`, async () => {
    const { before, version } = await writeEnvConfig(ctx, flag, envKey, next, actor, opts.expectVersion ?? null);
    const diff = diffEnvConfig(before, next).join(' · ');
    const summary = opts.summary ?? diff;
    const kind = opts.kind ?? changeKind(before, next);
    const now = new Date();
    let row: ChangeRow | undefined;
    if (opts.changeId) {
      [row] = await ctx.db
        .update(flagChanges)
        .set({ status: 'applied', appliedAt: now, before, after: next, summary, error: null, ...(actor.system ? { actor: actor.system } : {}) })
        .where(eq(flagChanges.id, opts.changeId))
        .returning();
    } else {
      [row] = await ctx.db
        .insert(flagChanges)
        .values({
          flagId: flag.id,
          flagKey: flag.key,
          envKey,
          kind,
          status: 'applied',
          summary,
          comment: opts.comment ?? '',
          before,
          after: next,
          baseVersion: version - 1,
          requestedBy: actor.userId,
          actor: actor.system,
          appliedAt: now,
        })
        .returning();
    }
    await auditFlag(ctx, actor, `flag.${kind}`, flag, { env: envKey, summary, version, ...(row ? { changeId: row.id } : {}) });
    await flagChangeEvent(ctx, flag, {
      env: envKey,
      kind,
      title: `Flag ${flag.key} (${envKey}): ${summary}`,
      text: [opts.comment, summary !== diff ? diff : ''].filter(Boolean).join('\n\n'),
      actor,
      version,
      alertType: opts.alertType,
    });
    return row!;
  });
}

export interface ProposeOptions {
  baseVersion?: number;
  comment?: string;
  scheduleAt?: Date | null;
}

/**
 * Applies a new environment config, or records it as pending approval or scheduled. Turning a
 * flag off (and nothing else) is the kill switch: it never waits for approval.
 */
export async function proposeEnvChange(ctx: Ctx, flag: FlagRow, envKey: string, raw: FlagEnvConfig, actor: FlagActor, opts: ProposeOptions = {}): Promise<ChangeOutcome | { status: 'unchanged'; change: null }> {
  if (flag.archivedAt) throw conflict('This flag is archived; restore it before changing it');
  const env = await getEnvironment(ctx, envKey);
  const next = normalizeEnvConfig(raw, flag.defaultOffVariation, flag.defaultOnVariation);
  await validateConfigRefs(ctx.db, flag, envKey, next);
  const cur = await envConfigRow(ctx.db, flag.id, envKey);
  const before = configOf(flag, cur);
  const version = cur?.version ?? 0;
  if (opts.baseVersion !== undefined && opts.baseVersion !== version) {
    throw conflict(`The flag changed in ${envKey} since you loaded it (now version ${version}); reload and try again`);
  }
  const scheduleAt = opts.scheduleAt && opts.scheduleAt.getTime() > Date.now() + 5000 ? opts.scheduleAt : null;
  if (sameConfig(before, next) && !scheduleAt) return { status: 'unchanged', change: null };
  const kind = changeKind(before, next);
  const killSwitch = kind === 'toggle' && !next.enabled;
  const needsApproval = env.requireApproval && !killSwitch && !actor.system;
  if (needsApproval || scheduleAt) {
    const status: ChangeStatus = needsApproval ? 'pending' : 'scheduled';
    const [row] = await ctx.db
      .insert(flagChanges)
      .values({
        flagId: flag.id,
        flagKey: flag.key,
        envKey,
        kind,
        status,
        summary: diffEnvConfig(before, next).join(' · '),
        comment: opts.comment ?? '',
        before,
        after: next,
        baseVersion: version,
        requestedBy: actor.userId,
        actor: actor.system,
        scheduledFor: scheduleAt,
      })
      .returning();
    await auditFlag(ctx, actor, needsApproval ? 'flag.change_requested' : 'flag.change_scheduled', flag, {
      env: envKey,
      changeId: row!.id,
      ...(scheduleAt ? { scheduledFor: scheduleAt.toISOString() } : {}),
    });
    const [change] = await toChanges(ctx.db, [row!]);
    return { status, change: change! };
  }
  const row = await applyEnvChange(ctx, flag, envKey, next, actor, { kind, comment: opts.comment, expectVersion: version });
  const [change] = await toChanges(ctx.db, [row]);
  return { status: 'applied', change: change! };
}

async function markChange(ctx: Ctx, id: string, set: Partial<typeof flagChanges.$inferInsert>): Promise<ChangeRow> {
  const [row] = await ctx.db.update(flagChanges).set(set).where(eq(flagChanges.id, id)).returning();
  return row!;
}

/** Carries out an approved or due change; returns the updated row (applied or failed). */
async function executeChange(ctx: Ctx, ch: ChangeRow, actor: FlagActor): Promise<ChangeRow> {
  const fail = (error: string) => markChange(ctx, ch.id, { status: 'failed', error });
  if (!ch.envKey || !ch.flagId) return fail('Only environment changes can wait for approval or a schedule');
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, ch.flagId));
  if (!flag) return fail('The flag no longer exists');
  if (flag.archivedAt) return fail('The flag was archived');
  const cur = await envConfigRow(ctx.db, flag.id, ch.envKey);
  const version = cur?.version ?? 0;
  let next = normalizeEnvConfig(ch.after, flag.defaultOffVariation, flag.defaultOnVariation);
  if (ch.baseVersion !== null && ch.baseVersion !== version) {
    if (ch.kind !== 'toggle') return fail(`The flag changed after this change was requested (version ${ch.baseVersion} → ${version}); submit it again`);
    next = { ...configOf(flag, cur), enabled: next.enabled };
  }
  try {
    await validateConfigRefs(ctx.db, flag, ch.envKey, next);
    return await applyEnvChange(ctx, flag, ch.envKey, next, actor, { kind: ch.kind as FlagChangeKind, comment: ch.comment, changeId: ch.id, expectVersion: version });
  } catch (err) {
    return fail(errorMessage(err));
  }
}

export async function approveChange(ctx: Ctx, id: string, reviewer: FlagActor, comment: string): Promise<FlagChange> {
  return ctx.mutex.run(`flags:change:${id}`, async () => {
    const ch = await changeById(ctx, id);
    if (ch.status !== 'pending') throw conflict(`This change is already ${ch.status}`);
    if (ch.requestedBy && ch.requestedBy === reviewer.userId) throw forbidden('Someone else has to approve your change');
    const reviewed = await markChange(ctx, id, { reviewedBy: reviewer.userId, reviewComment: comment || null, reviewedAt: new Date() });
    await auditFlag(ctx, reviewer, 'flag.change_approved', { id: ch.flagId ?? ch.id, key: ch.flagKey }, { env: ch.envKey, changeId: id });
    let row: ChangeRow;
    if (ch.scheduledFor && ch.scheduledFor.getTime() > Date.now()) row = await markChange(ctx, id, { status: 'scheduled' });
    else {
      const requester = ch.requestedBy ? (await userRefs(ctx.db, [ch.requestedBy])).get(ch.requestedBy) : undefined;
      const actor: FlagActor = { userId: ch.requestedBy, name: `${requester?.name ?? 'Someone'}, approved by ${reviewer.name}`, system: null, admin: false };
      row = await executeChange(ctx, reviewed, actor);
    }
    return (await toChanges(ctx.db, [row]))[0]!;
  });
}

export async function rejectChange(ctx: Ctx, id: string, reviewer: FlagActor, comment: string): Promise<FlagChange> {
  return ctx.mutex.run(`flags:change:${id}`, async () => {
    const ch = await changeById(ctx, id);
    if (ch.status !== 'pending') throw conflict(`This change is already ${ch.status}`);
    const row = await markChange(ctx, id, { status: 'rejected', reviewedBy: reviewer.userId, reviewComment: comment || null, reviewedAt: new Date() });
    await auditFlag(ctx, reviewer, 'flag.change_rejected', { id: ch.flagId ?? ch.id, key: ch.flagKey }, { env: ch.envKey, changeId: id });
    return (await toChanges(ctx.db, [row]))[0]!;
  });
}

export async function cancelChange(ctx: Ctx, id: string, actor: FlagActor): Promise<FlagChange> {
  return ctx.mutex.run(`flags:change:${id}`, async () => {
    const ch = await changeById(ctx, id);
    if (ch.status !== 'pending' && ch.status !== 'scheduled') throw conflict(`This change is already ${ch.status}`);
    if (ch.requestedBy !== actor.userId && !actor.admin) throw forbidden('Only the requester or an admin can cancel this change');
    const row = await markChange(ctx, id, { status: 'cancelled', reviewedBy: actor.userId, reviewedAt: new Date() });
    await auditFlag(ctx, actor, 'flag.change_cancelled', { id: ch.flagId ?? ch.id, key: ch.flagKey }, { env: ch.envKey, changeId: id });
    return (await toChanges(ctx.db, [row]))[0]!;
  });
}

/** Applies scheduled changes that are due. */
export async function runDueChanges(ctx: Ctx): Promise<number> {
  const due = await ctx.db
    .select()
    .from(flagChanges)
    .where(and(eq(flagChanges.status, 'scheduled'), lte(flagChanges.scheduledFor, new Date())))
    .orderBy(flagChanges.scheduledFor)
    .limit(50);
  let n = 0;
  for (const ch of due) {
    await ctx.mutex.run(`flags:change:${ch.id}`, async () => {
      const [fresh] = await ctx.db.select().from(flagChanges).where(eq(flagChanges.id, ch.id));
      if (fresh?.status !== 'scheduled') return;
      const requester = fresh.requestedBy ? (await userRefs(ctx.db, [fresh.requestedBy])).get(fresh.requestedBy) : undefined;
      const res = await executeChange(ctx, fresh, systemActor('schedule', `${requester?.name ?? 'Opsvorn'} (scheduled)`, fresh.requestedBy));
      if (res.status === 'failed') ctx.log.warn(`scheduled change ${fresh.id} of flag ${fresh.flagKey} failed: ${res.error ?? ''}`);
      n++;
    });
  }
  return n;
}

// ------------------------------------------------------------------------------- flag level

export interface CreateFlagInput {
  key: string;
  name: string;
  description: string;
  type: FlagType;
  variations: FlagVariation[];
  defaultOnVariation?: string;
  defaultOffVariation?: string;
  tags: string[];
  ownerId: string | null;
  temporary: boolean;
  clientSide: boolean;
  serviceId: string | null;
  guard?: Partial<FlagGuard>;
}

export function assertFlagKey(key: string): void {
  if (!FLAG_KEY_RE.test(key)) throw badRequest('Flag keys start with a letter or digit and use letters, digits, ".", "_" and "-" (at most 100)');
  if (RESERVED_FLAG_KEYS.includes(key.toLowerCase())) throw badRequest(`"${key}" is reserved; choose another key`);
}

export async function createFlag(ctx: Ctx, input: CreateFlagInput, actor: FlagActor): Promise<FlagRow> {
  assertFlagKey(input.key);
  const err = validateVariations(input.type, input.variations);
  if (err) throw badRequest(err);
  const keys = input.variations.map((v) => v.key);
  // Boolean flags serve their true variation when on and false when off unless told otherwise.
  const pick = (want: unknown, fallback: string) => input.variations.find((v) => v.value === want)?.key ?? fallback;
  const on = input.defaultOnVariation ?? (input.type === 'boolean' ? pick(true, keys[0]!) : keys[0]!);
  const off = input.defaultOffVariation ?? (input.type === 'boolean' ? pick(false, keys[keys.length - 1]!) : keys[keys.length - 1]!);
  if (!keys.includes(on) || !keys.includes(off)) throw badRequest('The default on and off variations must be variations of the flag');
  if (await findFlag(ctx.db, input.key)) throw conflict(`A flag with the key "${input.key}" already exists`);
  const envs = await listEnvironments(ctx);
  const flag = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(featureFlags)
      .values({
        key: input.key,
        name: input.name.trim() || input.key,
        description: input.description,
        type: input.type,
        variations: input.variations,
        defaultOnVariation: on,
        defaultOffVariation: off,
        tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
        ownerId: input.ownerId,
        temporary: input.temporary,
        clientSide: input.clientSide,
        serviceId: input.serviceId,
        salt: randomSalt(),
        guard: guardOf(input.guard ?? {}),
        createdBy: actor.userId,
      })
      .returning();
    const cfg = defaultEnvConfig(on, off);
    if (envs.length) {
      await tx.insert(flagEnvConfigs).values(envs.map((e) => ({ flagId: row!.id, envKey: e.key, config: cfg, version: 1, updatedBy: actor.userId, singleSince: new Date() })));
    }
    await tx.insert(flagChanges).values({
      flagId: row!.id,
      flagKey: row!.key,
      envKey: null,
      kind: 'create',
      status: 'applied',
      summary: `Created ${input.type} flag with ${input.variations.length} variations`,
      after: { name: row!.name, type: row!.type, variations: row!.variations },
      requestedBy: actor.userId,
      actor: actor.system,
      appliedAt: new Date(),
    });
    await bumpRevisions(tx, null);
    return row!;
  });
  snapshotsChanged(ctx, null);
  await auditFlag(ctx, actor, 'flag.create', flag, { type: flag.type });
  await flagChangeEvent(ctx, flag, { env: null, kind: 'create', title: `Flag ${flag.key} created`, text: flag.description, actor });
  return flag;
}

export interface FlagSettingsPatch {
  name?: string;
  description?: string;
  tags?: string[];
  ownerId?: string | null;
  temporary?: boolean;
  clientSide?: boolean;
  serviceId?: string | null;
  guard?: Partial<FlagGuard>;
  variations?: FlagVariation[];
  defaultOnVariation?: string;
  defaultOffVariation?: string;
}

/** Variation keys an environment config refers to. */
function usedVariations(cfg: FlagEnvConfig): Set<string> {
  const out = new Set<string>([cfg.offVariation]);
  const addServe = (s: FlagEnvConfig['fallthrough']) => {
    if (s.variation !== undefined) out.add(s.variation);
    for (const w of s.rollout?.weights ?? []) out.add(w.variation);
  };
  addServe(cfg.fallthrough);
  for (const r of cfg.rules) addServe(r.serve);
  for (const t of cfg.targets) out.add(t.variation);
  return out;
}

export async function updateFlagSettings(ctx: Ctx, flag: FlagRow, patch: FlagSettingsPatch, actor: FlagActor): Promise<FlagRow> {
  return ctx.mutex.run(`flags:${flag.id}:settings`, async () => {
    const set: Partial<typeof featureFlags.$inferInsert> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const note = (k: keyof FlagRow, v: unknown) => {
      if (JSON.stringify(flag[k]) === JSON.stringify(v)) return;
      before[k] = flag[k];
      after[k] = v;
      (set as Record<string, unknown>)[k] = v;
    };
    if (patch.name !== undefined) note('name', patch.name.trim() || flag.key);
    if (patch.description !== undefined) note('description', patch.description);
    if (patch.tags !== undefined) note('tags', [...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))]);
    if (patch.ownerId !== undefined) note('ownerId', patch.ownerId);
    if (patch.temporary !== undefined) note('temporary', patch.temporary);
    if (patch.clientSide !== undefined) note('clientSide', patch.clientSide);
    if (patch.serviceId !== undefined) note('serviceId', patch.serviceId);
    if (patch.guard !== undefined) note('guard', guardOf({ ...guardOf(flag.guard), ...patch.guard }));
    const variations = patch.variations ?? flag.variations;
    if (patch.variations !== undefined) {
      const err = validateVariations(flag.type as FlagType, patch.variations);
      if (err) throw badRequest(err);
      const keys = new Set(patch.variations.map((v) => v.key));
      const removed = flag.variations.map((v) => v.key).filter((k) => !keys.has(k));
      if (removed.length) {
        const cfgs = await ctx.db.select().from(flagEnvConfigs).where(eq(flagEnvConfigs.flagId, flag.id));
        for (const c of cfgs) {
          const used = usedVariations(configOf(flag, c));
          const hit = removed.find((k) => used.has(k));
          if (hit) throw conflict(`Variation "${hit}" is still served in ${c.envKey}; change the targeting there first`);
        }
        const deps = await ctx.db.select({ key: featureFlags.key, cfg: flagEnvConfigs.config }).from(flagEnvConfigs).innerJoin(featureFlags, eq(featureFlags.id, flagEnvConfigs.flagId));
        for (const d of deps) {
          const pre = (d.cfg as Partial<FlagEnvConfig>).prerequisites ?? [];
          const hit = pre.find((p) => p.flagKey === flag.key && p.variations.some((v) => removed.includes(v)));
          if (hit) throw conflict(`Flag ${d.key} requires a removed variation of this flag as a prerequisite`);
        }
        const [active] = await ctx.db
          .select({ id: flagRollouts.id })
          .from(flagRollouts)
          .where(and(eq(flagRollouts.flagId, flag.id), inArray(flagRollouts.status, ['running', 'paused']), sql`(${flagRollouts.variation} in ${removed} or ${flagRollouts.baseline} in ${removed})`));
        if (active) throw conflict('A rollout of this flag uses a removed variation; finish or roll it back first');
      }
      note('variations', patch.variations);
    }
    const varKeys = new Set(variations.map((v) => v.key));
    if (patch.defaultOnVariation !== undefined) {
      if (!varKeys.has(patch.defaultOnVariation)) throw badRequest(`Unknown variation "${patch.defaultOnVariation}"`);
      note('defaultOnVariation', patch.defaultOnVariation);
    }
    if (patch.defaultOffVariation !== undefined) {
      if (!varKeys.has(patch.defaultOffVariation)) throw badRequest(`Unknown variation "${patch.defaultOffVariation}"`);
      note('defaultOffVariation', patch.defaultOffVariation);
    }
    if (!varKeys.has((set.defaultOnVariation as string | undefined) ?? flag.defaultOnVariation)) set.defaultOnVariation = variations[0]!.key;
    if (!varKeys.has((set.defaultOffVariation as string | undefined) ?? flag.defaultOffVariation)) set.defaultOffVariation = variations[variations.length - 1]!.key;
    if (!Object.keys(set).length) return flag;
    const affectsSdk = ['variations', 'clientSide'].some((k) => k in set);
    const [row] = await ctx.db
      .update(featureFlags)
      .set({ ...set, version: flag.version + 1, updatedAt: new Date() })
      .where(eq(featureFlags.id, flag.id))
      .returning();
    if (affectsSdk) {
      await bumpRevisions(ctx.db, null);
      snapshotsChanged(ctx, null);
    }
    const fields = Object.keys(after);
    const summary = `Updated ${fields.map((f) => f.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)).join(', ')}`;
    await ctx.db.insert(flagChanges).values({
      flagId: flag.id,
      flagKey: flag.key,
      envKey: null,
      kind: 'guard' in after && fields.length === 1 ? 'guard' : 'settings',
      status: 'applied',
      summary,
      before,
      after,
      requestedBy: actor.userId,
      actor: actor.system,
      appliedAt: new Date(),
    });
    await auditFlag(ctx, actor, 'flag.update', flag, { fields });
    await flagChangeEvent(ctx, row!, { env: null, kind: 'settings', title: `Flag ${flag.key}: ${summary.toLowerCase()}`, actor, version: row!.version });
    return row!;
  });
}

/** Archived flags disappear from SDK configs (evaluations answer FLAG_NOT_FOUND). */
export async function setArchived(ctx: Ctx, flag: FlagRow, archived: boolean, actor: FlagActor): Promise<FlagRow> {
  if (archived === !!flag.archivedAt) return flag;
  if (archived) {
    const deps = await ctx.db
      .select({ key: featureFlags.key, env: flagEnvConfigs.envKey, cfg: flagEnvConfigs.config })
      .from(flagEnvConfigs)
      .innerJoin(featureFlags, eq(featureFlags.id, flagEnvConfigs.flagId))
      .where(isNull(featureFlags.archivedAt));
    const hit = deps.find((d) => d.key !== flag.key && ((d.cfg as Partial<FlagEnvConfig>).prerequisites ?? []).some((p) => p.flagKey === flag.key));
    if (hit) throw conflict(`Flag ${hit.key} uses this flag as a prerequisite in ${hit.env}; remove it there first`);
  }
  const now = new Date();
  const [row] = await ctx.db
    .update(featureFlags)
    .set({ archivedAt: archived ? now : null, updatedAt: now, version: flag.version + 1 })
    .where(eq(featureFlags.id, flag.id))
    .returning();
  if (archived) {
    await ctx.db
      .update(flagChanges)
      .set({ status: 'cancelled', error: 'The flag was archived' })
      .where(and(eq(flagChanges.flagId, flag.id), inArray(flagChanges.status, ['pending', 'scheduled'])));
    await ctx.db
      .update(flagRollouts)
      .set({ status: 'cancelled', reason: 'The flag was archived', nextStepAt: null, finishedAt: now, updatedAt: now })
      .where(and(eq(flagRollouts.flagId, flag.id), inArray(flagRollouts.status, ['running', 'paused'])));
  }
  await bumpRevisions(ctx.db, null);
  snapshotsChanged(ctx, null);
  const kind = archived ? 'archive' : 'restore';
  await ctx.db.insert(flagChanges).values({
    flagId: flag.id,
    flagKey: flag.key,
    envKey: null,
    kind,
    status: 'applied',
    summary: archived ? 'Archived' : 'Restored',
    requestedBy: actor.userId,
    actor: actor.system,
    appliedAt: now,
  });
  await auditFlag(ctx, actor, `flag.${kind}`, flag);
  await flagChangeEvent(ctx, flag, { env: null, kind, title: `Flag ${flag.key} ${archived ? 'archived' : 'restored'}`, actor });
  return row!;
}

export async function deleteFlag(ctx: Ctx, flag: FlagRow, actor: FlagActor): Promise<void> {
  if (!flag.archivedAt) throw conflict('Archive the flag before deleting it');
  await ctx.db.delete(featureFlags).where(eq(featureFlags.id, flag.id));
  await bumpRevisions(ctx.db, null);
  snapshotsChanged(ctx, null);
  await auditFlag(ctx, actor, 'flag.delete', flag);
  await flagChangeEvent(ctx, flag, { env: null, kind: 'delete', title: `Flag ${flag.key} deleted`, actor });
}

/** Creates configs for a new environment (every flag starts off there). */
export async function seedEnvironmentConfigs(ctx: Ctx, envKey: string, copyFrom: string | null, actor: FlagActor): Promise<void> {
  const flags = await ctx.db.select().from(featureFlags);
  if (!flags.length) return;
  const source = copyFrom ? new Map((await ctx.db.select().from(flagEnvConfigs).where(eq(flagEnvConfigs.envKey, copyFrom))).map((c) => [c.flagId, c])) : new Map();
  await ctx.db
    .insert(flagEnvConfigs)
    .values(
      flags.map((f) => {
        const src = source.get(f.id);
        const cfg = src ? configOf(f, src) : defaultEnvConfig(f.defaultOnVariation, f.defaultOffVariation);
        return { flagId: f.id, envKey, config: cfg, version: 1, updatedBy: actor.userId, singleSince: singleServedVariation(cfg) === null ? null : new Date() };
      }),
    )
    .onConflictDoNothing();
  await bumpRevisions(ctx.db, [envKey]);
  snapshotsChanged(ctx, [envKey]);
}

/** Bumps every environment's revision after a segment change (any flag may use the segment). */
export async function segmentsChanged(ctx: Ctx): Promise<void> {
  await bumpRevisions(ctx.db, null);
  snapshotsChanged(ctx, null);
}

export async function environmentKeys(ctx: Ctx): Promise<string[]> {
  return (await ctx.db.select({ key: flagEnvironments.key }).from(flagEnvironments)).map((e) => e.key);
}
