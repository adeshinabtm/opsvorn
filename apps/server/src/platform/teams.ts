// Teams: membership, the resources each team owns and lookups used by authorization (team API
// keys), the catalog and the UI. Ownership is explicit (team_resources) with a fallback to
// `team:<handle>` tags on monitors and dashboards.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DB } from '../db/client';
import { dashboards, escalationPolicies, monitors, schedules, services, slos, statusPages, teamMembers, teamResources, teams } from '../db/schema';
import { teamHandleOfTag, TEAM_RESOURCE_TYPES, type TeamResourceType, type TeamRole } from '../shared/platform';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** First path segment under /api/v1 → owned entity type (team API keys are checked on these). */
export const TEAM_ENTITY_PATHS: Record<string, TeamResourceType> = {
  monitors: 'monitor',
  services: 'service',
  dashboards: 'dashboard',
  schedules: 'schedule',
  'escalation-policies': 'escalation_policy',
  slos: 'slo',
  'status-pages': 'status_page',
};

export const isTeamResourceType = (v: unknown): v is TeamResourceType => typeof v === 'string' && (TEAM_RESOURCE_TYPES as readonly string[]).includes(v);

export interface TeamRef {
  id: string;
  handle: string;
  name: string;
  color: string;
}

const teamRef = { id: teams.id, handle: teams.handle, name: teams.name, color: teams.color };

async function taggedEntities(db: DB, type: TeamResourceType, ids: string[]): Promise<Array<{ id: string; tags: string[] }>> {
  if (!ids.length) return [];
  if (type === 'monitor') return db.select({ id: monitors.id, tags: monitors.tags }).from(monitors).where(inArray(monitors.id, ids));
  if (type === 'dashboard') return db.select({ id: dashboards.id, tags: dashboards.tags }).from(dashboards).where(inArray(dashboards.id, ids));
  return [];
}

/** Owning team per entity id (explicit assignment first, then `team:<handle>` tags). */
export async function teamsByEntity(db: DB, type: TeamResourceType, ids?: string[]): Promise<Map<string, TeamRef>> {
  const wanted = ids?.filter((id) => UUID_RE.test(id));
  const out = new Map<string, TeamRef>();
  if (wanted && !wanted.length) return out;
  const explicit = await db
    .select({ entityId: teamResources.entityId, team: teamRef })
    .from(teamResources)
    .innerJoin(teams, eq(teams.id, teamResources.teamId))
    .where(wanted ? and(eq(teamResources.entityType, type), inArray(teamResources.entityId, wanted)) : eq(teamResources.entityType, type));
  for (const r of explicit) out.set(r.entityId, r.team);
  if (type !== 'monitor' && type !== 'dashboard') return out;
  const rest = wanted ? wanted.filter((id) => !out.has(id)) : null;
  if (rest && !rest.length) return out;
  const all = await db.select(teamRef).from(teams);
  if (!all.length) return out;
  const byHandle = new Map(all.map((t) => [t.handle, t]));
  const rows = rest
    ? await taggedEntities(db, type, rest)
    : type === 'monitor'
      ? await db.select({ id: monitors.id, tags: monitors.tags }).from(monitors).where(sql`${monitors.tags}::text like '%team:%'`)
      : await db.select({ id: dashboards.id, tags: dashboards.tags }).from(dashboards).where(sql`${dashboards.tags}::text like '%team:%'`);
  for (const r of rows) {
    if (out.has(r.id)) continue;
    for (const tag of r.tags) {
      const team = byHandle.get(teamHandleOfTag(tag) ?? '');
      if (team) {
        out.set(r.id, team);
        break;
      }
    }
  }
  return out;
}

export async function teamOf(db: DB, type: TeamResourceType, id: string): Promise<TeamRef | null> {
  return (await teamsByEntity(db, type, [id])).get(id) ?? null;
}

export async function teamOwnsEntity(db: DB, teamId: string, type: TeamResourceType, id: string): Promise<boolean> {
  return (await teamOf(db, type, id))?.id === teamId;
}

/** Display names of entities (unknown ids are left out). */
export async function entityNames(db: DB, type: TeamResourceType, ids: string[]): Promise<Map<string, string>> {
  const valid = [...new Set(ids.filter((id) => UUID_RE.test(id)))];
  if (!valid.length) return new Map();
  let rows: Array<{ id: string; name: string }> = [];
  switch (type) {
    case 'monitor':
      rows = await db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(inArray(monitors.id, valid));
      break;
    case 'service':
      rows = await db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, valid));
      break;
    case 'dashboard':
      rows = await db.select({ id: dashboards.id, name: dashboards.title }).from(dashboards).where(inArray(dashboards.id, valid));
      break;
    case 'schedule':
      rows = await db.select({ id: schedules.id, name: schedules.name }).from(schedules).where(inArray(schedules.id, valid));
      break;
    case 'escalation_policy':
      rows = await db.select({ id: escalationPolicies.id, name: escalationPolicies.name }).from(escalationPolicies).where(inArray(escalationPolicies.id, valid));
      break;
    case 'slo':
      rows = await db.select({ id: slos.id, name: slos.name }).from(slos).where(inArray(slos.id, valid));
      break;
    case 'status_page':
      rows = await db.select({ id: statusPages.id, name: statusPages.title }).from(statusPages).where(inArray(statusPages.id, valid));
      break;
  }
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Everything of one type that can be assigned to a team (for pickers). */
export async function assignableEntities(db: DB, type: TeamResourceType, q: string, limit = 50): Promise<Array<{ id: string; name: string }>> {
  const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  switch (type) {
    case 'monitor':
      return db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(sql`lower(${monitors.name}) like ${like}`).orderBy(monitors.name).limit(limit);
    case 'service':
      return db.select({ id: services.id, name: services.name }).from(services).where(sql`lower(${services.name}) like ${like}`).orderBy(services.name).limit(limit);
    case 'dashboard':
      return db.select({ id: dashboards.id, name: dashboards.title }).from(dashboards).where(sql`lower(${dashboards.title}) like ${like}`).orderBy(dashboards.title).limit(limit);
    case 'schedule':
      return db.select({ id: schedules.id, name: schedules.name }).from(schedules).where(sql`lower(${schedules.name}) like ${like}`).orderBy(schedules.name).limit(limit);
    case 'escalation_policy':
      return db
        .select({ id: escalationPolicies.id, name: escalationPolicies.name })
        .from(escalationPolicies)
        .where(sql`lower(${escalationPolicies.name}) like ${like}`)
        .orderBy(escalationPolicies.name)
        .limit(limit);
    case 'slo':
      return db.select({ id: slos.id, name: slos.name }).from(slos).where(sql`lower(${slos.name}) like ${like}`).orderBy(slos.name).limit(limit);
    case 'status_page':
      return db.select({ id: statusPages.id, name: statusPages.title }).from(statusPages).where(sql`lower(${statusPages.title}) like ${like}`).orderBy(statusPages.title).limit(limit);
  }
}

export async function teamRoleOf(db: DB, teamId: string, userId: string): Promise<TeamRole | null> {
  const [row] = await db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return row ? (row.role === 'admin' ? 'admin' : 'member') : null;
}

/** Teams of one member. */
export async function teamsOfUser(db: DB, userId: string): Promise<Array<TeamRef & { role: TeamRole; source: string }>> {
  const rows = await db
    .select({ team: teamRef, role: teamMembers.role, source: teamMembers.source })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .orderBy(teams.name);
  return rows.map((r) => ({ ...r.team, role: r.role === 'admin' ? 'admin' : 'member', source: r.source }));
}

/**
 * Makes a member's memberships from one source exactly `teamIds` (SSO group mappings re-sync at
 * every sign-in). Memberships added by hand or by SCIM are never touched.
 */
export async function syncTeamMemberships(db: DB, userId: string, source: 'sso' | 'scim', teamIds: string[]): Promise<{ added: string[]; removed: string[] }> {
  const wanted = new Set(teamIds);
  const current = await db.select({ teamId: teamMembers.teamId, source: teamMembers.source }).from(teamMembers).where(eq(teamMembers.userId, userId));
  const have = new Set(current.map((c) => c.teamId));
  const removed = current.filter((c) => c.source === source && !wanted.has(c.teamId)).map((c) => c.teamId);
  const added = [...wanted].filter((id) => !have.has(id));
  if (removed.length) await db.delete(teamMembers).where(and(eq(teamMembers.userId, userId), eq(teamMembers.source, source), inArray(teamMembers.teamId, removed)));
  if (added.length) await db.insert(teamMembers).values(added.map((teamId) => ({ teamId, userId, source }))).onConflictDoNothing();
  return { added, removed };
}

/** `base`, or `base-2`, `base-3`... when the handle is taken. */
export async function uniqueTeamHandle(db: DB, base: string): Promise<string> {
  const taken = new Set((await db.select({ handle: teams.handle }).from(teams).where(sql`${teams.handle} like ${`${base}%`}`)).map((t) => t.handle));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 44)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 40)}-${Date.now().toString(36)}`;
}
