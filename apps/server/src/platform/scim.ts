// SCIM 2.0 provisioning (RFC 7643 / 7644) at /scim/v2 for Okta, Microsoft Entra ID, OneLogin, JumpCloud...
// Users are people (service accounts are not exposed); Groups are teams. Authenticated with a SCIM
// bearer token created under Settings > Authentication.
import { and, asc, count, eq, inArray, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { apiKeys, scimTokens, teamMembers, teams, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { sha256 } from '../lib/crypto';
import { emailDomainAllowed, slugifyHandle, TEAM_COLORS } from '../shared/platform';
import { UUID_RE, type Deps } from '../api/helpers';
import { recordAudit, requestContext } from './audit';
import {
  applyPatch,
  findKey,
  getAttr,
  matchesFilter,
  parseFilter,
  project,
  SCHEMA_ENTERPRISE_USER,
  SCHEMA_GROUP,
  SCHEMA_USER,
  ScimError,
  simpleEquality,
  toBool,
  type FilterNode,
  type PatchOperation,
} from './scim-filter';
import { loadScimSettings, loadSecurityPolicy } from './settings';
import { uniqueTeamHandle } from './teams';
import { activeOwnerCount, createMember, deleteMember, setDeactivated, type UserRow } from './users';

const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8';
const MSG_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const MSG_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const MSG_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const MAX_RESULTS = 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SCIM_ROLES = ['viewer', 'responder', 'admin'] as const;
type ScimRole = (typeof SCIM_ROLES)[number];

type Json = Record<string, unknown>;
type TeamRow = typeof teams.$inferSelect;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

declare module 'fastify' {
  interface FastifyRequest {
    scimToken?: { id: string; name: string };
  }
}

const validTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

// ------------------------------------------------------------------ resource representations

function splitName(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { givenName: parts[0] ?? '', familyName: '' };
  return { givenName: parts.slice(0, -1).join(' '), familyName: parts[parts.length - 1]! };
}

function userResource(base: string, u: UserRow, groups: Array<{ id: string; name: string }>): Json {
  const modified = u.deactivatedAt && u.deactivatedAt > u.createdAt ? u.deactivatedAt : u.createdAt;
  return {
    schemas: [SCHEMA_USER],
    id: u.id,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    userName: u.email,
    name: { formatted: u.name, ...splitName(u.name) },
    displayName: u.name,
    emails: [{ value: u.email, type: 'work', primary: true }],
    active: !u.deactivatedAt,
    timezone: u.timezone,
    roles: [{ value: u.role, type: 'opsvorn', primary: true }],
    groups: groups.map((g) => ({ value: g.id, display: g.name, $ref: `${base}/Groups/${g.id}`, type: 'direct' })),
    meta: { resourceType: 'User', created: u.createdAt.toISOString(), lastModified: modified.toISOString(), location: `${base}/Users/${u.id}` },
  };
}

function groupResource(base: string, t: TeamRow, members: Array<{ id: string; name: string }> | null): Json {
  return {
    schemas: [SCHEMA_GROUP],
    id: t.id,
    ...(t.externalId ? { externalId: t.externalId } : {}),
    displayName: t.name,
    ...(members ? { members: members.map((m) => ({ value: m.id, display: m.name, $ref: `${base}/Users/${m.id}`, type: 'User' })) } : {}),
    meta: { resourceType: 'Group', created: t.createdAt.toISOString(), lastModified: t.updatedAt.toISOString(), location: `${base}/Groups/${t.id}` },
  };
}

// ------------------------------------------------------------------ reading SCIM input

interface UserInput {
  email: string;
  name: string;
  active?: boolean;
  externalId?: string | null;
  timezone?: string;
  role?: ScimRole;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function nameOf(doc: Json, before?: Json): string | undefined {
  const display = str(getAttr(doc, 'displayName'));
  const nameObj = getAttr(doc, 'name');
  const formatted = isObj(nameObj) ? str(getAttr(nameObj, 'formatted')) : undefined;
  const joined = isObj(nameObj) ? [str(getAttr(nameObj, 'givenName')), str(getAttr(nameObj, 'familyName'))].filter(Boolean).join(' ') || undefined : undefined;
  if (!before) return display ?? formatted ?? joined;
  // After a PATCH, the part that changed wins (e.g. only name.givenName was replaced).
  const beforeName = getAttr(before, 'name');
  if (display !== str(getAttr(before, 'displayName'))) return display ?? formatted ?? joined;
  if (formatted !== (isObj(beforeName) ? str(getAttr(beforeName, 'formatted')) : undefined)) return formatted ?? joined;
  const beforeJoined = isObj(beforeName) ? [str(getAttr(beforeName, 'givenName')), str(getAttr(beforeName, 'familyName'))].filter(Boolean).join(' ') || undefined : undefined;
  if (joined !== beforeJoined) return joined;
  return display;
}

function roleOf(v: unknown): ScimRole | undefined {
  const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  const values = list
    .map((r) => ({ value: typeof r === 'string' ? r : isObj(r) ? getAttr(r, 'value') : undefined, primary: isObj(r) && toBool(getAttr(r, 'primary')) === true }))
    .filter((r): r is { value: string; primary: boolean } => typeof r.value === 'string' && (SCIM_ROLES as readonly string[]).includes(r.value.toLowerCase()));
  const pick = values.find((r) => r.primary) ?? values[0];
  return pick ? (pick.value.toLowerCase() as ScimRole) : undefined;
}

function userInputOf(doc: Json, before?: Json): UserInput {
  const userName = str(getAttr(doc, 'userName'));
  if (!userName) throw new ScimError(400, 'userName is required', 'invalidValue');
  const email = userName.toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new ScimError(400, 'userName must be the email address the member signs in with', 'invalidValue');
  const externalId = getAttr(doc, 'externalId');
  const timezone = str(getAttr(doc, 'timezone'));
  const active = getAttr(doc, 'active');
  return {
    email,
    name: (nameOf(doc, before) ?? email.split('@')[0]!).slice(0, 120),
    active: active === undefined ? undefined : toBool(active),
    externalId: externalId === undefined ? undefined : typeof externalId === 'string' && externalId ? externalId.slice(0, 300) : null,
    timezone: timezone && validTimezone(timezone) ? timezone : undefined,
    role: roleOf(getAttr(doc, 'roles')),
  };
}

function patchOperations(body: unknown): PatchOperation[] {
  if (!isObj(body)) throw new ScimError(400, 'Expected a PatchOp request', 'invalidSyntax');
  const schemas = getAttr(body, 'schemas');
  if (Array.isArray(schemas) && schemas.length && !schemas.some((s) => typeof s === 'string' && s.toLowerCase() === MSG_PATCH.toLowerCase())) {
    throw new ScimError(400, `PATCH requests use the ${MSG_PATCH} schema`, 'invalidSyntax');
  }
  const ops = getAttr(body, 'Operations');
  if (!Array.isArray(ops)) throw new ScimError(400, 'Operations are required', 'invalidSyntax');
  return ops as PatchOperation[];
}

function memberIdsOf(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ScimError(400, 'members must be a list', 'invalidValue');
  return [...new Set(v.map((m) => (isObj(m) ? getAttr(m, 'value') : m)).filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)))];
}

// ------------------------------------------------------------------ list requests

interface ListParams {
  filter?: FilterNode;
  startIndex: number;
  count: number;
  attributes?: string;
  excludedAttributes?: string;
  sortBy?: string;
  sortOrder?: 'ascending' | 'descending';
}

function listParams(source: Json): ListParams {
  const num = (v: unknown, fallback: number) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  const filter = str(getAttr(source, 'filter'));
  const attrs = getAttr(source, 'attributes');
  const excluded = getAttr(source, 'excludedAttributes');
  const order = str(getAttr(source, 'sortOrder'));
  return {
    filter: filter ? parseFilter(filter) : undefined,
    startIndex: Math.max(1, num(getAttr(source, 'startIndex'), 1)),
    count: Math.min(MAX_RESULTS, Math.max(0, num(getAttr(source, 'count'), 100))),
    attributes: Array.isArray(attrs) ? attrs.join(',') : str(attrs),
    excludedAttributes: Array.isArray(excluded) ? excluded.join(',') : str(excluded),
    sortBy: str(getAttr(source, 'sortBy')),
    sortOrder: order?.toLowerCase() === 'descending' ? 'descending' : 'ascending',
  };
}

function listResponse(resources: Json[], p: ListParams) {
  let all = p.filter ? resources.filter((r) => matchesFilter(p.filter!, r)) : resources;
  if (p.sortBy) {
    const key = p.sortBy;
    const dir = p.sortOrder === 'descending' ? -1 : 1;
    const sortValue = (r: Json) => {
      const v = key.includes('.') ? getAttr((getAttr(r, key.split('.')[0]!) as Json) ?? {}, key.split('.')[1]!) : getAttr(r, key);
      return typeof v === 'string' ? v.toLowerCase() : String(v ?? '');
    };
    all = [...all].sort((a, b) => (sortValue(a) < sortValue(b) ? -dir : sortValue(a) > sortValue(b) ? dir : 0));
  }
  const page = all.slice(p.startIndex - 1, p.startIndex - 1 + p.count);
  return {
    schemas: [MSG_LIST],
    totalResults: all.length,
    startIndex: p.startIndex,
    itemsPerPage: page.length,
    Resources: page.map((r) => project(r, p.attributes, p.excludedAttributes)),
  };
}

// ------------------------------------------------------------------ discovery documents

function serviceProviderConfig(base: string) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    documentationUri: `${base.replace(/\/scim\/v2$/, '')}/docs/platform#scim`,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_RESULTS },
    changePassword: { supported: false },
    sort: { supported: true },
    etag: { supported: false },
    authenticationSchemes: [
      { type: 'oauthbearertoken', name: 'Bearer token', description: 'A SCIM token from Settings > Authentication in Opsvorn', primary: true },
    ],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
  };
}

function resourceTypes(base: string) {
  return [
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
      id: 'User',
      name: 'User',
      endpoint: '/Users',
      description: 'Opsvorn members (people)',
      schema: SCHEMA_USER,
      schemaExtensions: [{ schema: SCHEMA_ENTERPRISE_USER, required: false }],
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` },
    },
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
      id: 'Group',
      name: 'Group',
      endpoint: '/Groups',
      description: 'Opsvorn teams',
      schema: SCHEMA_GROUP,
      meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` },
    },
  ];
}

const attr = (name: string, type: string, extra: Json = {}) => ({
  name,
  type,
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...extra,
});

function schemas(base: string) {
  return [
    {
      id: SCHEMA_USER,
      name: 'User',
      description: 'Opsvorn member',
      attributes: [
        attr('userName', 'string', { required: true, uniqueness: 'server', description: 'Email address the member signs in with' }),
        attr('name', 'complex', { subAttributes: [attr('formatted', 'string'), attr('givenName', 'string'), attr('familyName', 'string')] }),
        attr('displayName', 'string'),
        attr('emails', 'complex', { multiValued: true, subAttributes: [attr('value', 'string'), attr('type', 'string'), attr('primary', 'boolean')] }),
        attr('active', 'boolean'),
        attr('timezone', 'string'),
        attr('externalId', 'string', { caseExact: true }),
        attr('roles', 'complex', {
          multiValued: true,
          description: 'viewer, responder or admin',
          subAttributes: [attr('value', 'string', { canonicalValues: [...SCIM_ROLES] }), attr('primary', 'boolean')],
        }),
        attr('groups', 'complex', { multiValued: true, mutability: 'readOnly', subAttributes: [attr('value', 'string'), attr('display', 'string')] }),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${SCHEMA_USER}` },
    },
    {
      id: SCHEMA_GROUP,
      name: 'Group',
      description: 'Opsvorn team',
      attributes: [
        attr('displayName', 'string', { required: true }),
        attr('externalId', 'string', { caseExact: true }),
        attr('members', 'complex', { multiValued: true, subAttributes: [attr('value', 'string', { mutability: 'immutable' }), attr('display', 'string')] }),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${SCHEMA_GROUP}` },
    },
  ];
}

// ------------------------------------------------------------------ routes

export function scimRoutes(app: FastifyInstance, { ctx }: Deps): void {
  const base = `${ctx.config.baseUrl.replace(/\/$/, '')}/scim/v2`;

  app.addContentTypeParser(['application/scim+json'], { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch {
      done(new ScimError(400, 'The request body is not valid JSON', 'invalidSyntax'), undefined);
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    let status = 500;
    let detail = 'Internal server error';
    let scimType: string | undefined;
    if (err instanceof ScimError) {
      status = err.status;
      detail = err.message;
      scimType = err.scimType;
    } else if ((err as { code?: string }).code === '23505') {
      status = 409;
      detail = 'A resource with this value already exists';
      scimType = 'uniqueness';
    } else if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      status = err.statusCode;
      detail = err.message;
      if (status === 400) scimType = 'invalidSyntax';
    } else {
      ctx.log.error(`SCIM ${req.method} ${req.url} failed`, err);
    }
    if (status === 401) reply.header('www-authenticate', 'Bearer realm="Opsvorn SCIM"');
    return reply
      .code(status)
      .type(SCIM_CONTENT_TYPE)
      .send({ schemas: [MSG_ERROR], status: String(status), ...(scimType ? { scimType } : {}), detail });
  });

  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization ?? '';
    const token = /^bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!token) throw new ScimError(401, 'Send a SCIM token as "Authorization: Bearer <token>"');
    const [row] = await ctx.db
      .update(scimTokens)
      .set({ lastUsedAt: new Date(), requestCount: sql`${scimTokens.requestCount} + 1` })
      .where(eq(scimTokens.tokenHash, sha256(token)))
      .returning({ id: scimTokens.id, name: scimTokens.name });
    if (!row) throw new ScimError(401, 'Invalid SCIM token');
    req.scimToken = row;
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('application/json')) reply.header('content-type', SCIM_CONTENT_TYPE);
    return payload;
  });

  const record = (req: FastifyRequest, action: string, entityType: 'user' | 'team', entityId: string, meta: Json) =>
    recordAudit(ctx.db, { userId: null, action, entityType, entityId, meta: { ...meta, scimToken: req.scimToken?.name }, ...requestContext(req), via: 'scim' });

  // ---------------------------------------------------------------- data access

  const groupsOfUsers = async (ids: string[]) => {
    const out = new Map<string, Array<{ id: string; name: string }>>();
    if (!ids.length) return out;
    const rows = await ctx.db
      .select({ userId: teamMembers.userId, id: teams.id, name: teams.name })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(ids.length > 500 ? undefined : inArray(teamMembers.userId, ids))
      .orderBy(asc(teams.name));
    for (const r of rows) {
      const list = out.get(r.userId) ?? [];
      list.push({ id: r.id, name: r.name });
      out.set(r.userId, list);
    }
    return out;
  };

  const membersOfTeams = async (ids: string[]) => {
    const out = new Map<string, Array<{ id: string; name: string }>>();
    if (!ids.length) return out;
    const rows = await ctx.db
      .select({ teamId: teamMembers.teamId, id: users.id, name: users.name })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(and(ids.length > 500 ? undefined : inArray(teamMembers.teamId, ids), eq(users.kind, 'human')))
      .orderBy(asc(users.name));
    for (const r of rows) {
      const list = out.get(r.teamId) ?? [];
      list.push({ id: r.id, name: r.name });
      out.set(r.teamId, list);
    }
    return out;
  };

  const loadUser = async (id: string): Promise<UserRow> => {
    const [u] = UUID_RE.test(id) ? await ctx.db.select().from(users).where(and(eq(users.id, id), eq(users.kind, 'human'))) : [];
    if (!u) throw new ScimError(404, `User ${id} not found`);
    return u;
  };

  const loadTeam = async (id: string): Promise<TeamRow> => {
    const [t] = UUID_RE.test(id) ? await ctx.db.select().from(teams).where(eq(teams.id, id)) : [];
    if (!t) throw new ScimError(404, `Group ${id} not found`);
    return t;
  };

  const userOut = async (u: UserRow) => userResource(base, u, (await groupsOfUsers([u.id])).get(u.id) ?? []);
  const teamOut = async (t: TeamRow) => groupResource(base, t, (await membersOfTeams([t.id])).get(t.id) ?? []);

  const created = (reply: FastifyReply, location: string, body: Json) => reply.code(201).header('location', location).send(body);

  // ---------------------------------------------------------------- discovery

  app.get('/ServiceProviderConfig', async () => serviceProviderConfig(base));
  app.get('/ResourceTypes', async () => {
    const list = resourceTypes(base);
    return { schemas: [MSG_LIST], totalResults: list.length, startIndex: 1, itemsPerPage: list.length, Resources: list };
  });
  app.get('/ResourceTypes/:id', async (req) => {
    const found = resourceTypes(base).find((r) => r.id.toLowerCase() === (req.params as { id: string }).id.toLowerCase());
    if (!found) throw new ScimError(404, 'Resource type not found');
    return found;
  });
  app.get('/Schemas', async () => {
    const list = schemas(base);
    return { schemas: [MSG_LIST], totalResults: list.length, startIndex: 1, itemsPerPage: list.length, Resources: list };
  });
  app.get('/Schemas/:id', async (req) => {
    const found = schemas(base).find((s) => s.id.toLowerCase() === (req.params as { id: string }).id.toLowerCase());
    if (!found) throw new ScimError(404, 'Schema not found');
    return found;
  });

  // ---------------------------------------------------------------- users

  const listUsers = async (p: ListParams) => {
    const conds = [eq(users.kind, 'human')];
    const eqv = p.filter ? simpleEquality(p.filter) : null;
    if (eqv && (eqv.path === 'username' || eqv.path === 'emails.value' || eqv.path === 'emails')) conds.push(sql`lower(${users.email}) = ${eqv.value.toLowerCase()}`);
    else if (eqv?.path === 'externalid') conds.push(eq(users.externalId, eqv.value));
    else if (eqv?.path === 'id') conds.push(UUID_RE.test(eqv.value) ? eq(users.id, eqv.value) : sql`false`);
    const rows = await ctx.db.select().from(users).where(and(...conds)).orderBy(asc(users.createdAt), asc(users.id));
    const skipGroups = p.excludedAttributes?.toLowerCase().split(',').some((a) => a.trim() === 'groups');
    const groups = skipGroups ? new Map() : await groupsOfUsers(rows.map((r) => r.id));
    return listResponse(
      rows.map((u) => userResource(base, u, groups.get(u.id) ?? [])),
      p,
    );
  };

  app.get('/Users', async (req) => listUsers(listParams((req.query ?? {}) as Json)));
  app.post('/Users/.search', async (req) => listUsers(listParams(isObj(req.body) ? req.body : {})));

  app.get('/Users/:id', async (req) => {
    const q = (req.query ?? {}) as Json;
    return project(await userOut(await loadUser((req.params as { id: string }).id)), str(q.attributes), str(q.excludedAttributes));
  });

  const assertEmailFree = async (email: string, exceptId?: string) => {
    const [taken] = await ctx.db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`);
    if (taken && taken.id !== exceptId) throw new ScimError(409, `A member with the email ${email} already exists`, 'uniqueness');
  };

  const assertDomain = async (email: string) => {
    const policy = await loadSecurityPolicy(ctx.db);
    if (!emailDomainAllowed(email, policy.allowedEmailDomains)) {
      throw new ScimError(400, `${email.split('@')[1]} is not one of the email domains allowed in Opsvorn`, 'invalidValue');
    }
  };

  const guardLastOwner = async (u: UserRow) => {
    if (u.role === 'owner' && !u.deactivatedAt && (await activeOwnerCount(ctx.db)) <= 1) {
      throw new ScimError(400, `${u.name} is the last active owner of this Opsvorn organization and cannot be removed by provisioning`, 'mutability');
    }
  };

  app.post('/Users', async (req, reply) => {
    if (!isObj(req.body)) throw new ScimError(400, 'Expected a User resource', 'invalidSyntax');
    const input = userInputOf(req.body);
    await assertDomain(input.email);
    await assertEmailFree(input.email);
    const settings = await loadScimSettings(ctx.db);
    let user = await createMember(ctx.db, {
      email: input.email,
      name: input.name,
      role: input.role ?? settings.defaultRole,
      timezone: input.timezone,
      source: 'scim',
      externalId: input.externalId ?? null,
    });
    if (input.active === false) user = (await setDeactivated(ctx.db, user.id, true)) ?? user;
    await record(req, 'create', 'user', user.id, { name: user.name, email: user.email, role: user.role, active: !user.deactivatedAt });
    return created(reply, `${base}/Users/${user.id}`, userResource(base, user, []));
  });

  /** Writes a SCIM representation (PUT or the result of a PATCH) back to the member. */
  const writeUser = async (req: FastifyRequest, u: UserRow, input: UserInput) => {
    const patch: Partial<typeof users.$inferInsert> = {};
    const changes: Record<string, [unknown, unknown]> = {};
    const set = <K extends keyof UserRow>(key: K, value: UserRow[K]) => {
      if (value === undefined || JSON.stringify(u[key]) === JSON.stringify(value)) return;
      (patch as Record<string, unknown>)[key] = value;
      changes[key] = [u[key], value];
    };
    if (input.email !== u.email.toLowerCase()) {
      await assertDomain(input.email);
      await assertEmailFree(input.email, u.id);
      set('email', input.email);
    }
    set('name', input.name);
    if (input.externalId !== undefined) set('externalId', input.externalId);
    if (input.timezone) set('timezone', input.timezone);
    if (input.role && u.role !== 'owner' && !u.customRoleId) set('role', input.role);
    if (u.source !== 'scim') patch.source = 'scim';
    let updated = u;
    if (Object.keys(patch).length) [updated] = (await ctx.db.update(users).set(patch).where(eq(users.id, u.id)).returning()) as [UserRow];
    if (Object.keys(changes).length) await record(req, 'update', 'user', u.id, { name: updated.name, changes });
    if (input.active !== undefined && input.active === Boolean(u.deactivatedAt)) {
      if (!input.active) await guardLastOwner(u);
      updated = (await setDeactivated(ctx.db, u.id, !input.active)) ?? updated;
      await record(req, input.active ? 'reactivate' : 'deactivate', 'user', u.id, { name: updated.name, email: updated.email });
    }
    return userOut(updated);
  };

  app.put('/Users/:id', async (req) => {
    const u = await loadUser((req.params as { id: string }).id);
    if (!isObj(req.body)) throw new ScimError(400, 'Expected a User resource', 'invalidSyntax');
    return writeUser(req, u, userInputOf(req.body));
  });

  app.patch('/Users/:id', async (req) => {
    const u = await loadUser((req.params as { id: string }).id);
    const before = await userOut(u);
    const after = applyPatch(before, patchOperations(req.body));
    if (getAttr(after, 'id') !== u.id) throw new ScimError(400, 'id cannot be changed', 'mutability');
    return writeUser(req, u, userInputOf(after, before));
  });

  app.delete('/Users/:id', async (req, reply) => {
    const u = await loadUser((req.params as { id: string }).id);
    const { deprovision } = await loadScimSettings(ctx.db);
    await guardLastOwner(u);
    if (deprovision === 'delete') {
      const [keys] = await ctx.db.select({ n: count() }).from(apiKeys).where(eq(apiKeys.userId, u.id));
      await deleteMember(ctx.db, u.id);
      await record(req, 'delete', 'user', u.id, { name: u.name, email: u.email, keysRevoked: Number(keys?.n ?? 0) });
    } else if (!u.deactivatedAt) {
      await setDeactivated(ctx.db, u.id, true);
      await record(req, 'deactivate', 'user', u.id, { name: u.name, email: u.email });
    }
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- groups

  const listGroups = async (p: ListParams) => {
    const eqv = p.filter ? simpleEquality(p.filter) : null;
    const where =
      eqv?.path === 'displayname'
        ? sql`lower(${teams.name}) = ${eqv.value.toLowerCase()}`
        : eqv?.path === 'externalid'
          ? eq(teams.externalId, eqv.value)
          : eqv?.path === 'id'
            ? UUID_RE.test(eqv.value)
              ? eq(teams.id, eqv.value)
              : sql`false`
            : undefined;
    const rows = await ctx.db.select().from(teams).where(where).orderBy(asc(teams.createdAt), asc(teams.id));
    const excluded = (p.excludedAttributes ?? '').toLowerCase().split(',').map((a) => a.trim());
    const included = p.attributes?.toLowerCase().split(',').map((a) => a.trim());
    const filterUsesMembers = p.filter && JSON.stringify(p.filter).toLowerCase().includes('"members');
    const skipMembers = !filterUsesMembers && (excluded.includes('members') || (included !== undefined && !included.some((a) => a.startsWith('members'))));
    const members = skipMembers ? null : await membersOfTeams(rows.map((t) => t.id));
    return listResponse(
      rows.map((t) => groupResource(base, t, members ? (members.get(t.id) ?? []) : null)),
      p,
    );
  };

  app.get('/Groups', async (req) => listGroups(listParams((req.query ?? {}) as Json)));
  app.post('/Groups/.search', async (req) => listGroups(listParams(isObj(req.body) ? req.body : {})));

  app.get('/Groups/:id', async (req) => {
    const q = (req.query ?? {}) as Json;
    const t = await loadTeam((req.params as { id: string }).id);
    const skipMembers = str(q.excludedAttributes)?.toLowerCase().includes('members');
    return project(skipMembers ? groupResource(base, t, null) : await teamOut(t), str(q.attributes), str(q.excludedAttributes));
  });

  /** Makes the team's members exactly `ids` (SCIM is authoritative for groups it manages). */
  const setMembers = async (req: FastifyRequest, team: TeamRow, ids: string[]) => {
    const found = ids.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(and(inArray(users.id, ids), eq(users.kind, 'human'))) : [];
    const valid = found.map((u) => u.id);
    const wanted = new Set(valid);
    const current = await ctx.db
      .select({ userId: teamMembers.userId, name: users.name })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(eq(teamMembers.teamId, team.id));
    const have = new Set(current.map((c) => c.userId));
    const names = new Map([...current.map((c) => [c.userId, c.name] as const), ...found.map((u) => [u.id, u.name] as const)]);
    const removed = [...have].filter((id) => !wanted.has(id));
    const added = [...wanted].filter((id) => !have.has(id));
    if (removed.length) await ctx.db.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), inArray(teamMembers.userId, removed)));
    if (added.length) await ctx.db.insert(teamMembers).values(added.map((userId) => ({ teamId: team.id, userId, source: 'scim' }))).onConflictDoNothing();
    if (valid.length) {
      await ctx.db
        .update(teamMembers)
        .set({ source: 'scim' })
        .where(and(eq(teamMembers.teamId, team.id), inArray(teamMembers.userId, valid), ne(teamMembers.source, 'scim')));
    }
    for (const userId of added) await record(req, 'add_member', 'team', team.id, { name: team.name, userId, member: names.get(userId) ?? null });
    for (const userId of removed) await record(req, 'remove_member', 'team', team.id, { name: team.name, userId, member: names.get(userId) ?? null });
  };

  const assertTeamNameFree = async (name: string, exceptId?: string) => {
    const [taken] = await ctx.db.select({ id: teams.id }).from(teams).where(sql`lower(${teams.name}) = ${name.toLowerCase()}`);
    if (taken && taken.id !== exceptId) throw new ScimError(409, `A team named "${name}" already exists`, 'uniqueness');
  };

  const groupInputOf = (doc: Json) => {
    const displayName = str(getAttr(doc, 'displayName'));
    if (!displayName) throw new ScimError(400, 'displayName is required', 'invalidValue');
    const externalId = getAttr(doc, 'externalId');
    const membersKey = findKey(doc, 'members');
    return {
      name: displayName.slice(0, 80),
      externalId: externalId === undefined ? undefined : typeof externalId === 'string' && externalId ? externalId.slice(0, 300) : null,
      members: membersKey === undefined ? undefined : memberIdsOf(doc[membersKey]),
    };
  };

  app.post('/Groups', async (req, reply) => {
    if (!isObj(req.body)) throw new ScimError(400, 'Expected a Group resource', 'invalidSyntax');
    const input = groupInputOf(req.body);
    await assertTeamNameFree(input.name);
    const handle = await uniqueTeamHandle(ctx.db, slugifyHandle(input.name));
    const colorIndex = [...input.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % TEAM_COLORS.length;
    const [team] = await ctx.db
      .insert(teams)
      .values({ name: input.name, handle, externalId: input.externalId ?? null, source: 'scim', color: TEAM_COLORS[colorIndex]! })
      .returning();
    await record(req, 'create', 'team', team!.id, { name: team!.name, handle });
    if (input.members?.length) await setMembers(req, team!, input.members);
    return created(reply, `${base}/Groups/${team!.id}`, await teamOut(team!));
  });

  const writeGroup = async (req: FastifyRequest, t: TeamRow, input: ReturnType<typeof groupInputOf>) => {
    const patch: Partial<typeof teams.$inferInsert> = {};
    const changes: Record<string, [unknown, unknown]> = {};
    if (input.name !== t.name) {
      await assertTeamNameFree(input.name, t.id);
      patch.name = input.name;
      changes.name = [t.name, input.name];
    }
    if (input.externalId !== undefined && input.externalId !== t.externalId) {
      patch.externalId = input.externalId;
      changes.externalId = [t.externalId, input.externalId];
    }
    if (t.source !== 'scim') patch.source = 'scim';
    let updated = t;
    if (Object.keys(patch).length) [updated] = (await ctx.db.update(teams).set({ ...patch, updatedAt: new Date() }).where(eq(teams.id, t.id)).returning()) as [TeamRow];
    if (Object.keys(changes).length) await record(req, 'update', 'team', t.id, { name: updated.name, changes });
    if (input.members) {
      await setMembers(req, updated, input.members);
      if (!Object.keys(patch).length) await ctx.db.update(teams).set({ updatedAt: new Date() }).where(eq(teams.id, t.id));
    }
    return updated;
  };

  app.put('/Groups/:id', async (req) => {
    const t = await loadTeam((req.params as { id: string }).id);
    if (!isObj(req.body)) throw new ScimError(400, 'Expected a Group resource', 'invalidSyntax');
    const input = groupInputOf(req.body);
    return teamOut(await writeGroup(req, t, { ...input, members: input.members ?? [] }));
  });

  app.patch('/Groups/:id', async (req, reply) => {
    const t = await loadTeam((req.params as { id: string }).id);
    const ops = patchOperations(req.body);
    const before = await teamOut(t);
    const after = applyPatch(before, ops);
    const input = groupInputOf(after);
    const touchesMembers = ops.some((o) => (o.path ? /^members/i.test(o.path.trim()) : isObj(o.value) && findKey(o.value, 'members') !== undefined));
    const updated = await writeGroup(req, t, { ...input, members: touchesMembers ? (input.members ?? []) : undefined });
    // Entra ID and Okta do not need the representation back; 204 avoids loading big member lists.
    const q = (req.query ?? {}) as Json;
    if (touchesMembers && !str(q.attributes)) return reply.code(204).send();
    return teamOut(updated);
  });

  app.delete('/Groups/:id', async (req, reply) => {
    const t = await loadTeam((req.params as { id: string }).id);
    const [keys] = await ctx.db.select({ n: count() }).from(apiKeys).where(eq(apiKeys.teamId, t.id));
    await ctx.db.delete(teams).where(eq(teams.id, t.id));
    await record(req, 'delete', 'team', t.id, { name: t.name, handle: t.handle, keysRevoked: Number(keys?.n ?? 0) });
    return reply.code(204).send();
  });

  app.all('/*', async (req) => {
    throw new ScimError(404, `${req.method} ${req.url.split('?')[0]} is not a SCIM endpoint`);
  });
}
