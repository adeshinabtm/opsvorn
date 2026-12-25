// Shared building blocks for incident management: row types, the incident timeline writer, lifecycle
// helpers, settings (roles and rules) and a tracker for background work started by incident actions.

import { eq, inArray } from 'drizzle-orm';
import type { DB } from '../db/client';
import { incidentTimeline, incidents, users } from '../db/schema';
import {
  BUILTIN_ROLES,
  incidentKey,
  stateFromStatus,
  type IncidentRoleDef,
  type IncidentRule,
  type IncidentSeverity,
  type IncidentState,
  type Lifecycle,
  type TimelineType,
  type UserRef,
} from '../shared/incidents';
import { errorMessage } from '../lib/util';
import type { IncidentStatus, Severity } from '../shared/types';
import { getSetting, setSetting, type Ctx } from './context';

export type IncidentRow = typeof incidents.$inferSelect;

/** Who did something: a user, or Opsvorn itself (userId null). */
export interface IncidentActor {
  userId: string | null;
  name: string;
  /** Channel for alert actions taken on the actor's behalf (web, api, rule ...). */
  via: string;
}

export const SYSTEM_ACTOR: IncidentActor = { userId: null, name: 'Opsvorn', via: 'incident' };

export const stateOf = (row: Pick<IncidentRow, 'state' | 'status'>): IncidentState =>
  (row.state as IncidentState | null) ?? stateFromStatus(row.status);

export const lifecycleOf = (row: IncidentRow): Lifecycle => ({
  state: stateOf(row),
  status: row.status as IncidentStatus,
  resolvedAt: row.resolvedAt,
  stabilizedAt: row.stabilizedAt,
  customerImpact: row.customerImpact,
  impactEndedAt: row.impactEndedAt,
});

export const keyOf = (row: Pick<IncidentRow, 'number'>) => incidentKey(row.number);

/** Web URL of an incident. */
export const incidentUrl = (ctx: Ctx, row: Pick<IncidentRow, 'number'>) => `${ctx.config.baseUrl}/incidents/${keyOf(row)}`;

/** Alert severity used when an incident pages people or notifies channels. */
export function alertSeverityFor(sev: string): Severity {
  const s = sev as IncidentSeverity;
  if (s === 'SEV-3') return 'high';
  if (s === 'SEV-4') return 'warning';
  if (s === 'SEV-5') return 'info';
  return 'critical';
}

export { severityFromAlert } from '../shared/incidents';

export interface TimelineInput {
  type: TimelineType;
  body: string;
  meta?: Record<string, unknown>;
  /** Defaults to true (immutable entry written by Opsvorn). */
  system?: boolean;
  authorId?: string | null;
  /** Idempotency key: a second insert with the same key for the incident is ignored. */
  key?: string;
  at?: Date;
}

/** Appends a timeline entry. Returns its id, or null when an entry with the same key already exists. */
export async function addTimeline(db: DB, incidentId: string, e: TimelineInput): Promise<string | null> {
  const at = e.at ?? new Date();
  const [row] = await db
    .insert(incidentTimeline)
    .values({
      incidentId,
      type: e.type,
      body: e.body.slice(0, 20_000),
      meta: e.meta ?? {},
      system: e.system ?? true,
      authorId: e.authorId ?? null,
      key: e.key ?? null,
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
    .returning({ id: incidentTimeline.id });
  return row?.id ?? null;
}

export function emitIncident(ctx: Ctx, row: Pick<IncidentRow, 'id' | 'status'>): void {
  ctx.bus.emit({ type: 'incident', incidentId: row.id, status: row.status as IncidentStatus, at: new Date().toISOString() });
}

export async function userRefs(db: DB, ids: Array<string | null | undefined>): Promise<Map<string, UserRef>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!unique.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((u) => [u.id, u]));
}

export async function userName(db: DB, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, id));
  return u?.name ?? null;
}

// ------------------------------------------------------------------ settings

const ROLES_KEY = 'incident_roles';
const RULES_KEY = 'incident_rules';

export async function loadRoles(db: DB): Promise<IncidentRoleDef[]> {
  const custom = await getSetting<IncidentRoleDef[]>(db, ROLES_KEY, []);
  return [...BUILTIN_ROLES, ...custom.map((r) => ({ ...r, builtin: false }))];
}

export async function saveCustomRoles(db: DB, roles: IncidentRoleDef[]): Promise<void> {
  await setSetting(
    db,
    ROLES_KEY,
    roles.filter((r) => !r.builtin),
  );
}

export async function loadRules(db: DB): Promise<IncidentRule[]> {
  return getSetting<IncidentRule[]>(db, RULES_KEY, []);
}

export async function saveRules(db: DB, rules: IncidentRule[]): Promise<void> {
  await setSetting(db, RULES_KEY, rules);
}

// ------------------------------------------------------------------ background work

const pending = new WeakMap<Ctx, Set<Promise<unknown>>>();

/** Runs fire-and-forget work (channel sends, bus reactions) and logs failures instead of throwing. */
export function track(ctx: Ctx, label: string, work: () => Promise<unknown>): void {
  let set = pending.get(ctx);
  if (!set) pending.set(ctx, (set = new Set()));
  const p = work().catch((err: unknown) => ctx.log.warn(`incident ${label} failed: ${errorMessage(err)}`));
  set.add(p);
  void p.finally(() => set!.delete(p));
}

/** Resolves once all background incident work started so far (and any it starts) has finished. */
export async function incidentWorkIdle(ctx: Ctx): Promise<void> {
  const set = pending.get(ctx);
  while (set?.size) await Promise.allSettled([...set]);
}

// ------------------------------------------------------------------ declare hooks

export type DeclareHook = (row: IncidentRow) => Promise<void>;

const declareHooks = new WeakMap<Ctx, Set<DeclareHook>>();

/**
 * Registers work that runs when an incident is declared, before anyone is paged (integrations use it
 * to open a bridge whose link the pages carry). Returns the unsubscribe function.
 */
export function onIncidentDeclared(ctx: Ctx, hook: DeclareHook): () => void {
  let set = declareHooks.get(ctx);
  if (!set) declareHooks.set(ctx, (set = new Set()));
  set.add(hook);
  return () => set!.delete(hook);
}

export async function runDeclareHooks(ctx: Ctx, row: IncidentRow): Promise<void> {
  for (const hook of declareHooks.get(ctx) ?? []) {
    try {
      await hook(row);
    } catch (err) {
      ctx.log.warn(`incident declare hook failed: ${errorMessage(err)}`);
    }
  }
}
