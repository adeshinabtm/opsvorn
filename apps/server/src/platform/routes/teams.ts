// Teams API: membership, team admins and the resources each team owns.
import { asc, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate, permissionError, requirePermission, userCan, type AuthUser } from '../../auth';
import { apiKeys, teamMembers, teamResources, teams, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, forbidden, notFound } from '../../lib/util';
import { slugifyHandle, TEAM_COLORS, TEAM_HANDLE_RE, TEAM_RESOURCE_TYPES, type TeamResourceType } from '../../shared/platform';
import { audit, parse, pid, UUID_RE, zId, type Routes } from '../../api/helpers';
import { diffChanges } from '../audit';
import { assignableEntities, entityNames, isTeamResourceType, teamRoleOf, teamsByEntity, uniqueTeamHandle } from '../teams';

const zHandle = z.string().trim().toLowerCase().regex(TEAM_HANDLE_RE, 'Use lowercase letters, digits and dashes (up to 48), starting with a letter or digit');
const zTeamRole = z.enum(['admin', 'member']);

const teamCreate = z.object({
  name: z.string().trim().min(1).max(80),
  handle: zHandle.optional(),
  description: z.string().trim().max(500).optional(),
  color: z.enum(TEAM_COLORS).optional(),
  members: z.array(z.object({ userId: zId, role: zTeamRole.default('member') })).max(500).optional(),
});
const teamPatch = teamCreate.omit({ members: true }).partial();
const zType = z.enum(TEAM_RESOURCE_TYPES);

type TeamRow = typeof teams.$inferSelect;

async function loadTeam(ctx: Ctx, id: string): Promise<TeamRow> {
  const [team] = await ctx.db.select().from(teams).where(eq(teams.id, id));
  if (!team) throw notFound('Team');
  return team;
}

/**
 * Team admins manage their own team (with their session or an unrestricted key); everything else
 * needs "Manage all teams".
 */
async function assertTeamAdmin(ctx: Ctx, user: AuthUser, teamId: string): Promise<void> {
  if (userCan(user, 'teams.write')) return;
  if (user.via === 'api_key' && user.restricted) throw permissionError('teams.write');
  if ((await teamRoleOf(ctx.db, teamId, user.id)) !== 'admin') throw forbidden('Only admins of this team and people who can manage all teams can change it');
}

/** Resources a team owns: explicit assignments plus `team:<handle>` tags on monitors and dashboards. */
async function teamResourcesOf(ctx: Ctx, team: TeamRow) {
  const explicit = await ctx.db.select().from(teamResources).where(eq(teamResources.teamId, team.id));
  const out: Array<{ type: TeamResourceType; id: string; name: string; via: 'assigned' | 'tag' }> = [];
  for (const type of TEAM_RESOURCE_TYPES) {
    const ids = explicit.filter((r) => r.entityType === type).map((r) => r.entityId);
    const tagged =
      type === 'monitor' || type === 'dashboard'
        ? [...(await teamsByEntity(ctx.db, type)).entries()].filter(([id, t]) => t.id === team.id && !ids.includes(id)).map(([id]) => id)
        : [];
    const names = await entityNames(ctx.db, type, [...ids, ...tagged]);
    for (const id of ids) out.push({ type, id, name: names.get(id) ?? '(deleted)', via: 'assigned' });
    for (const id of tagged) out.push({ type, id, name: names.get(id) ?? '(deleted)', via: 'tag' });
  }
  return out;
}

async function teamDetail(ctx: Ctx, team: TeamRow, viewer: AuthUser) {
  const members = await ctx.db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      kind: users.kind,
      userRole: users.role,
      deactivatedAt: users.deactivatedAt,
      role: teamMembers.role,
      source: teamMembers.source,
      joinedAt: teamMembers.createdAt,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, team.id))
    .orderBy(sql`${teamMembers.role} = 'admin' desc`, asc(users.name));
  const [keys] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(apiKeys).where(eq(apiKeys.teamId, team.id));
  const myRole = members.find((m) => m.id === viewer.id)?.role ?? null;
  const canManage = userCan(viewer, 'teams.write') || (myRole === 'admin' && !(viewer.via === 'api_key' && viewer.restricted));
  return { ...team, members, resources: await teamResourcesOf(ctx, team), apiKeyCount: Number(keys?.n ?? 0), myRole, canManage };
}

export const teamRoutes: Routes = (app, { ctx }) => {
  const canRead = { preHandler: requirePermission(ctx, 'users.read') };
  const canCreate = { preHandler: requirePermission(ctx, 'teams.write') };
  const signedIn = { preHandler: async (req: FastifyRequest) => void (await authenticate(ctx, req)) };

  app.get('/teams', canRead, async (req) => {
    const user = req.user!;
    const [list, members, resources, keys] = await Promise.all([
      ctx.db.select().from(teams).orderBy(asc(teams.name)),
      ctx.db
        .select({ teamId: teamMembers.teamId, userId: teamMembers.userId, role: teamMembers.role, name: users.name })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .orderBy(sql`${teamMembers.role} = 'admin' desc`, asc(users.name)),
      ctx.db.select({ teamId: teamResources.teamId, n: sql<number>`count(*)::int` }).from(teamResources).groupBy(teamResources.teamId),
      ctx.db.select({ teamId: apiKeys.teamId, n: sql<number>`count(*)::int` }).from(apiKeys).where(sql`${apiKeys.teamId} is not null`).groupBy(apiKeys.teamId),
    ]);
    const resourceCount = new Map(resources.map((r) => [r.teamId, Number(r.n)]));
    const keyCount = new Map(keys.map((k) => [k.teamId, Number(k.n)]));
    return list.map((t) => {
      const mine = members.filter((m) => m.teamId === t.id);
      return {
        ...t,
        memberCount: mine.length,
        members: mine.slice(0, 6).map((m) => ({ id: m.userId, name: m.name, role: m.role })),
        resourceCount: resourceCount.get(t.id) ?? 0,
        apiKeyCount: keyCount.get(t.id) ?? 0,
        myRole: mine.find((m) => m.userId === user.id)?.role ?? null,
      };
    });
  });

  /** Owning team of entities, for other pages: `?type=monitor&ids=a,b` (all of the type without ids). */
  app.get('/teams/by-entity', signedIn, async (req) => {
    const q = req.query as { type?: string; ids?: string };
    if (!isTeamResourceType(q.type)) throw badRequest(`type must be one of ${TEAM_RESOURCE_TYPES.join(', ')}`);
    const ids = q.ids ? q.ids.split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s)).slice(0, 1000) : undefined;
    return Object.fromEntries(await teamsByEntity(ctx.db, q.type, ids));
  });

  app.post('/teams', canCreate, async (req, reply) => {
    const body = parse(teamCreate, req.body);
    const handle = body.handle ?? (await uniqueTeamHandle(ctx.db, slugifyHandle(body.name)));
    const [taken] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.handle, handle));
    if (taken) throw conflict(`The handle @${handle} is already used by another team`);
    const [team] = await ctx.db
      .insert(teams)
      .values({ name: body.name, handle, description: body.description ?? '', color: body.color ?? TEAM_COLORS[Math.floor(Math.random() * 8)]! })
      .returning();
    const members = new Map((body.members ?? []).map((m) => [m.userId, m.role]));
    const creator = req.user!;
    const [creatorRow] = await ctx.db.select({ kind: users.kind }).from(users).where(eq(users.id, creator.id));
    if (creatorRow?.kind === 'human' && !members.has(creator.id) && creator.via === 'session') members.set(creator.id, 'admin');
    if (members.size) {
      const known = new Set((await ctx.db.select({ id: users.id }).from(users)).map((u) => u.id));
      const values = [...members].filter(([userId]) => known.has(userId)).map(([userId, role]) => ({ teamId: team!.id, userId, role }));
      if (values.length) await ctx.db.insert(teamMembers).values(values).onConflictDoNothing();
    }
    await audit(ctx, req, 'create', 'team', team!.id, { name: team!.name, handle: team!.handle, members: members.size });
    return reply.code(201).send(await teamDetail(ctx, team!, creator));
  });

  app.get('/teams/:id', canRead, async (req) => teamDetail(ctx, await loadTeam(ctx, pid(req)), req.user!));

  app.patch('/teams/:id', canRead, async (req) => {
    const team = await loadTeam(ctx, pid(req));
    await assertTeamAdmin(ctx, req.user!, team.id);
    const body = parse(teamPatch, req.body);
    if (body.handle && body.handle !== team.handle) {
      const [taken] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.handle, body.handle));
      if (taken) throw conflict(`The handle @${body.handle} is already used by another team`);
    }
    const [updated] = await ctx.db
      .update(teams)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(teams.id, team.id))
      .returning();
    const changes = diffChanges(team, updated!, ['name', 'handle', 'description', 'color']);
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'team', team.id, { name: updated!.name, changes });
    return teamDetail(ctx, updated!, req.user!);
  });

  app.delete('/teams/:id', canCreate, async (req, reply) => {
    const team = await loadTeam(ctx, pid(req));
    const [keys] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(apiKeys).where(eq(apiKeys.teamId, team.id));
    await ctx.db.delete(teams).where(eq(teams.id, team.id));
    await audit(ctx, req, 'delete', 'team', team.id, { name: team.name, handle: team.handle, keysRevoked: Number(keys?.n ?? 0) });
    return reply.code(204).send();
  });

  app.put('/teams/:id/members/:userId', canRead, async (req) => {
    const { id, userId } = parse(z.object({ id: zId, userId: zId }), req.params);
    const team = await loadTeam(ctx, id);
    await assertTeamAdmin(ctx, req.user!, team.id);
    const { role } = parse(z.object({ role: zTeamRole.default('member') }), req.body);
    const [member] = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, userId));
    if (!member) throw notFound('Member');
    const before = await teamRoleOf(ctx.db, team.id, userId);
    await ctx.db
      .insert(teamMembers)
      .values({ teamId: team.id, userId, role })
      .onConflictDoUpdate({ target: [teamMembers.teamId, teamMembers.userId], set: { role } });
    if (before !== role) {
      await audit(ctx, req, before ? 'update_member' : 'add_member', 'team', team.id, { name: team.name, userId, member: member.name, role, ...(before ? { previousRole: before } : {}) });
    }
    return teamDetail(ctx, team, req.user!);
  });

  app.delete('/teams/:id/members/:userId', canRead, async (req) => {
    const { id, userId } = parse(z.object({ id: zId, userId: zId }), req.params);
    const team = await loadTeam(ctx, id);
    // Anyone can leave a team.
    if (userId !== req.user!.id) await assertTeamAdmin(ctx, req.user!, team.id);
    const removed = await ctx.db
      .delete(teamMembers)
      .where(sql`${teamMembers.teamId} = ${team.id} and ${teamMembers.userId} = ${userId}`)
      .returning({ userId: teamMembers.userId });
    if (removed.length) {
      const [member] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, userId));
      await audit(ctx, req, 'remove_member', 'team', team.id, { name: team.name, userId, member: member?.name ?? null });
    }
    return teamDetail(ctx, team, req.user!);
  });

  app.post('/teams/:id/resources', canRead, async (req) => {
    const team = await loadTeam(ctx, pid(req));
    const user = req.user!;
    await assertTeamAdmin(ctx, user, team.id);
    const body = parse(z.object({ type: zType, id: zId }), req.body);
    const names = await entityNames(ctx.db, body.type, [body.id]);
    if (!names.has(body.id)) throw notFound('Resource');
    const [current] = await ctx.db
      .select({ teamId: teamResources.teamId, name: teams.name })
      .from(teamResources)
      .innerJoin(teams, eq(teams.id, teamResources.teamId))
      .where(sql`${teamResources.entityType} = ${body.type} and ${teamResources.entityId} = ${body.id}`);
    if (current && current.teamId !== team.id && !userCan(user, 'teams.write') && (await teamRoleOf(ctx.db, current.teamId, user.id)) !== 'admin') {
      throw forbidden(`${names.get(body.id)} belongs to ${current.name}; only its admins can hand it over`);
    }
    await ctx.db
      .insert(teamResources)
      .values({ teamId: team.id, entityType: body.type, entityId: body.id })
      .onConflictDoUpdate({ target: [teamResources.entityType, teamResources.entityId], set: { teamId: team.id } });
    await audit(ctx, req, 'assign_resource', 'team', team.id, { name: team.name, type: body.type, entityId: body.id, resource: names.get(body.id), ...(current && current.teamId !== team.id ? { from: current.name } : {}) });
    return teamDetail(ctx, team, user);
  });

  app.delete('/teams/:id/resources/:type/:entityId', canRead, async (req) => {
    const { id, type, entityId } = parse(z.object({ id: zId, type: zType, entityId: zId }), req.params);
    const team = await loadTeam(ctx, id);
    await assertTeamAdmin(ctx, req.user!, team.id);
    const removed = await ctx.db
      .delete(teamResources)
      .where(sql`${teamResources.teamId} = ${team.id} and ${teamResources.entityType} = ${type} and ${teamResources.entityId} = ${entityId}`)
      .returning({ id: teamResources.entityId });
    if (removed.length) {
      const names = await entityNames(ctx.db, type, [entityId]);
      await audit(ctx, req, 'unassign_resource', 'team', team.id, { name: team.name, type, entityId, resource: names.get(entityId) ?? null });
    }
    return teamDetail(ctx, team, req.user!);
  });

  /** Resources that can be assigned to the team, with their current owner. */
  app.get('/teams/:id/assignable', canRead, async (req) => {
    const team = await loadTeam(ctx, pid(req));
    const q = req.query as { type?: string; q?: string };
    if (!isTeamResourceType(q.type)) throw badRequest(`type must be one of ${TEAM_RESOURCE_TYPES.join(', ')}`);
    const list = await assignableEntities(ctx.db, q.type, (q.q ?? '').slice(0, 100), 50);
    const owners = await teamsByEntity(ctx.db, q.type, list.map((e) => e.id));
    return list.map((e) => {
      const owner = owners.get(e.id);
      return { ...e, team: owner ? { id: owner.id, name: owner.name, color: owner.color } : null, mine: owner?.id === team.id };
    });
  });
};
