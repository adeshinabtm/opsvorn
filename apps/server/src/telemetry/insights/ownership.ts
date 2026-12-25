// Service ownership: service definitions (team, tier, links, contacts) keyed by the telemetry service
// name, linked to an on-call service so insights and "Page owner" reach the people on call.
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { parse as parseYaml } from 'yaml';
import { alerts, escalationPolicies, escalationSteps, serviceDefinitions, services, users } from '../../db/schema';
import { createAlert, type Actor } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { onCallUsers } from '../../engine/escalation';
import { currentKeys } from '../../lib/former-name';
import { badRequest, conflict, notFound } from '../../lib/util';
import {
  SERVICE_TIERS,
  type InsightSeverity,
  type OnCallNow,
  type OwnershipSummary,
  type ServiceContact,
  type ServiceDefinition,
  type ServiceDefinitionImportResult,
  type ServiceDefinitionInput,
  type ServiceLink,
  type ServiceOwnership,
  type ServiceTier,
} from '../../shared/insights';

type DefinitionRow = typeof serviceDefinitions.$inferSelect;

const isTier = (v: unknown): v is ServiceTier => typeof v === 'string' && (SERVICE_TIERS as readonly string[]).includes(v);

function toDefinition(r: DefinitionRow, oncallServiceName: string | null): ServiceDefinition {
  return {
    service: r.service,
    displayName: r.displayName,
    description: r.description,
    team: r.team,
    tier: isTier(r.tier) ? r.tier : null,
    lifecycle: r.lifecycle,
    oncallServiceId: r.oncallServiceId,
    oncallServiceName,
    runbookUrl: r.runbookUrl,
    repoUrl: r.repoUrl,
    docsUrl: r.docsUrl,
    chatChannel: r.chatChannel,
    links: r.links ?? [],
    contacts: r.contacts ?? [],
    tags: r.tags ?? [],
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
  };
}

async function selectDefinitions(ctx: Ctx, where?: ReturnType<typeof eq>): Promise<ServiceDefinition[]> {
  const q = ctx.db
    .select({ def: serviceDefinitions, oncallName: services.name })
    .from(serviceDefinitions)
    .leftJoin(services, eq(services.id, serviceDefinitions.oncallServiceId));
  const list = await (where ? q.where(where) : q).orderBy(asc(serviceDefinitions.service));
  return list.map((r) => toDefinition(r.def, r.oncallName ?? null));
}

export const listServiceDefinitions = (ctx: Ctx) => selectDefinitions(ctx);

export async function getServiceDefinition(ctx: Ctx, service: string): Promise<ServiceDefinition | null> {
  return (await selectDefinitions(ctx, eq(serviceDefinitions.service, service)))[0] ?? null;
}

/** Definitions of the given telemetry services (missing ones are absent from the map). */
export async function definitionsFor(ctx: Ctx, names: string[]): Promise<Map<string, ServiceDefinition>> {
  if (!names.length) return new Map();
  const list = await ctx.db
    .select({ def: serviceDefinitions, oncallName: services.name })
    .from(serviceDefinitions)
    .leftJoin(services, eq(services.id, serviceDefinitions.oncallServiceId))
    .where(inArray(serviceDefinitions.service, [...new Set(names)]));
  return new Map(list.map((r) => [r.def.service, toDefinition(r.def, r.oncallName ?? null)]));
}

async function assertOncallService(ctx: Ctx, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, id));
  if (!s) throw badRequest('Unknown on-call service');
}

const SERVICE_NAME_RE = /^[^\s/][^\n\r]{0,199}$/;

export function validServiceName(name: string): string {
  const s = name.trim();
  if (!SERVICE_NAME_RE.test(s)) throw badRequest('Invalid service name');
  return s;
}

/** Columns to write for an input (only the fields present). */
function columns(input: ServiceDefinitionInput) {
  const out: Partial<typeof serviceDefinitions.$inferInsert> = {};
  const str = (v: string | null | undefined) => (v === undefined ? undefined : v === null ? null : v.trim() || null);
  if (input.displayName !== undefined) out.displayName = str(input.displayName);
  if (input.description !== undefined) out.description = (input.description ?? '').trim();
  if (input.team !== undefined) out.team = str(input.team);
  if (input.tier !== undefined) out.tier = input.tier;
  if (input.lifecycle !== undefined) out.lifecycle = str(input.lifecycle);
  if (input.oncallServiceId !== undefined) out.oncallServiceId = input.oncallServiceId;
  if (input.runbookUrl !== undefined) out.runbookUrl = str(input.runbookUrl);
  if (input.repoUrl !== undefined) out.repoUrl = str(input.repoUrl);
  if (input.docsUrl !== undefined) out.docsUrl = str(input.docsUrl);
  if (input.chatChannel !== undefined) out.chatChannel = str(input.chatChannel);
  if (input.links !== undefined) out.links = input.links;
  if (input.contacts !== undefined) out.contacts = input.contacts;
  if (input.tags !== undefined) out.tags = input.tags;
  return out;
}

/** Creates or updates (merging the given fields) the definition of a telemetry service. */
export async function upsertServiceDefinition(
  ctx: Ctx,
  service: string,
  input: ServiceDefinitionInput,
  opts: { mustNotExist?: boolean } = {},
): Promise<{ definition: ServiceDefinition; created: boolean }> {
  const name = validServiceName(service);
  await assertOncallService(ctx, input.oncallServiceId);
  const set = columns(input);
  const [existing] = await ctx.db.select({ service: serviceDefinitions.service }).from(serviceDefinitions).where(eq(serviceDefinitions.service, name));
  if (existing && opts.mustNotExist) throw conflict(`A definition for "${name}" already exists`);
  if (existing) await ctx.db.update(serviceDefinitions).set({ ...set, updatedAt: new Date() }).where(eq(serviceDefinitions.service, name));
  else await ctx.db.insert(serviceDefinitions).values({ ...set, service: name }).onConflictDoUpdate({ target: serviceDefinitions.service, set: { ...set, updatedAt: new Date() } });
  const definition = await getServiceDefinition(ctx, name);
  return { definition: definition!, created: !existing };
}

export async function deleteServiceDefinition(ctx: Ctx, service: string): Promise<boolean> {
  const res = await ctx.db.delete(serviceDefinitions).where(eq(serviceDefinitions.service, service)).returning({ s: serviceDefinitions.service });
  return res.length > 0;
}

// ------------------------------------------------------------------------------------------ Datadog import

/** Datadog tier strings ("1", "tier 1", "high"…) → Opsvorn tier. */
export function mapTier(raw: unknown): ServiceTier | null {
  if (raw === null || raw === undefined) return null;
  const v = String(raw).trim().toLowerCase().replace(/^tier[\s_-]*/, '').replace(/^p(?=\d)/, '');
  if (isTier(v)) return v;
  if (v === '0' || v === 'tier0' || v === 'mission-critical' || v === 'mission critical') return 'critical';
  if (v === '1') return 'high';
  if (v === '2') return 'medium';
  if (/^[3-9]$/.test(v)) return 'low';
  return null;
}

const KNOWN_V2 = new Set([
  'schema-version',
  'dd-service',
  'dd-team',
  'team',
  'display-name',
  'description',
  'tier',
  'lifecycle',
  'contacts',
  'links',
  'repos',
  'docs',
  'tags',
  'extensions',
  'application',
  'integrations',
  'languages',
  'type',
  'ci-pipeline-fingerprints',
]);
const IGNORED_V2 = new Set(['application', 'integrations', 'languages', 'type', 'ci-pipeline-fingerprints']);

type ImportedDefinition = { service: string; input: ServiceDefinitionInput; oncall: string | null; unsupported: string[] };

const asString = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const asList = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : []);

/** Maps one Datadog service definition (schema v2, v2.1 or v2.2) to an Opsvorn definition. */
export function fromDatadogDefinition(doc: unknown): ImportedDefinition {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw badRequest('A service definition must be an object');
  const d = doc as Record<string, unknown>;
  const service = asString(d['dd-service']);
  if (!service) throw badRequest('"dd-service" is required');
  const unsupported: string[] = [];
  for (const key of Object.keys(d)) {
    if (!KNOWN_V2.has(key)) unsupported.push(key);
    else if (IGNORED_V2.has(key)) unsupported.push(key);
  }
  const links: ServiceLink[] = [];
  for (const l of asList(d.links)) {
    const url = asString(l.url);
    if (!url) continue;
    links.push({ name: asString(l.name) ?? url, url, type: (asString(l.type) ?? 'other').toLowerCase() });
  }
  for (const r of asList(d.repos)) {
    const url = asString(r.url);
    if (url) links.push({ name: asString(r.name) ?? 'Repository', url, type: 'repo' });
  }
  for (const r of asList(d.docs)) {
    const url = asString(r.url);
    if (url) links.push({ name: asString(r.name) ?? 'Docs', url, type: 'doc' });
  }
  const contacts: ServiceContact[] = [];
  for (const c of asList(d.contacts)) {
    const contact = asString(c.contact);
    if (!contact) continue;
    const name = asString(c.name);
    contacts.push({ type: (asString(c.type) ?? 'other').toLowerCase(), contact, ...(name ? { name } : {}) });
  }
  const firstLink = (type: string) => links.find((l) => l.type === type)?.url ?? null;
  const chat = contacts.find((c) => c.type === 'slack' || c.type === 'microsoft-teams')?.contact ?? null;
  let tier: ServiceTier | null = null;
  if (d.tier !== undefined) {
    tier = mapTier(d.tier);
    if (!tier) unsupported.push(`tier (${String(d.tier)})`);
  }
  let oncall: string | null = null;
  if (d.extensions && typeof d.extensions === 'object') {
    const ext = currentKeys(d.extensions as Record<string, unknown>);
    oncall = asString(ext['opsvorn/oncall-service']);
    for (const key of Object.keys(ext)) if (key !== 'opsvorn/oncall-service') unsupported.push(`extensions.${key}`);
  }
  const tags = Array.isArray(d.tags) ? d.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 100) : [];
  return {
    service,
    oncall,
    unsupported,
    input: {
      displayName: asString(d['display-name']),
      description: asString(d.description) ?? '',
      team: asString(d.team) ?? asString(d['dd-team']),
      tier,
      lifecycle: asString(d.lifecycle),
      runbookUrl: firstLink('runbook'),
      repoUrl: firstLink('repo'),
      docsUrl: firstLink('doc'),
      chatChannel: chat,
      links,
      contacts,
      tags,
    },
  };
}

/** Definitions from an import body: one object, an array, `{definitions: [...]}` or `{yaml: "..."}` (multi-document). */
export function importDocuments(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    if (typeof b.yaml === 'string') {
      const docs: unknown[] = [];
      for (const part of b.yaml.split(/^---\s*$/m)) {
        if (!part.trim()) continue;
        let parsed: unknown;
        try {
          parsed = parseYaml(part);
        } catch (err) {
          throw badRequest(`Invalid YAML: ${(err as Error).message.split('\n')[0]}`);
        }
        if (Array.isArray(parsed)) docs.push(...parsed);
        else if (parsed !== null && parsed !== undefined) docs.push(parsed);
      }
      return docs;
    }
    if (Array.isArray(b.definitions)) return b.definitions;
    return [body];
  }
  throw badRequest('Expected a service definition, an array of definitions or {"yaml": "..."}');
}

/** Imports Datadog service definitions (existing definitions are updated, keeping their on-call link unless the import sets one). */
export async function importServiceDefinitions(ctx: Ctx, body: unknown): Promise<ServiceDefinitionImportResult> {
  const docs = importDocuments(body);
  if (docs.length > 500) throw badRequest('At most 500 definitions per import');
  const result: ServiceDefinitionImportResult = { imported: [], unsupported: [], errors: [] };
  const oncallServices = await ctx.db.select({ id: services.id, name: services.name }).from(services);
  for (const [index, doc] of docs.entries()) {
    try {
      const def = fromDatadogDefinition(doc);
      const input: ServiceDefinitionInput = { ...def.input };
      if (def.oncall) {
        const match = oncallServices.find((s) => s.id === def.oncall || s.name.toLowerCase() === def.oncall!.toLowerCase());
        if (match) input.oncallServiceId = match.id;
        else result.unsupported.push({ service: def.service, field: `extensions.opsvorn/oncall-service (no on-call service "${def.oncall}")` });
      }
      const { created } = await upsertServiceDefinition(ctx, def.service, input);
      result.imported.push({ service: def.service, created });
      for (const field of def.unsupported) result.unsupported.push({ service: def.service, field });
    } catch (err) {
      result.errors.push({ index, message: (err as Error).message });
    }
  }
  return result;
}

// ------------------------------------------------------------------------------------------ on call now

/** Who is paged first for an on-call service right now (its escalation policy's first step). */
export async function onCallNow(ctx: Ctx, serviceId: string, at = new Date()): Promise<OnCallNow | null> {
  const [svc] = await ctx.db
    .select({ id: services.id, name: services.name, policyId: services.escalationPolicyId, policyName: escalationPolicies.name })
    .from(services)
    .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
    .where(eq(services.id, serviceId));
  if (!svc) return null;
  const userIds = new Set<string>();
  const scheduleList: Array<{ id: string; name: string; ids: string[] }> = [];
  if (svc.policyId) {
    const [step] = await ctx.db.select().from(escalationSteps).where(eq(escalationSteps.policyId, svc.policyId)).orderBy(asc(escalationSteps.position)).limit(1);
    for (const t of step?.targets ?? []) {
      if (t.type === 'user') userIds.add(t.id);
      else if (t.type === 'schedule') {
        const oc = await onCallUsers(ctx.db, t.id, at);
        if (!oc) continue;
        scheduleList.push({ id: t.id, name: oc.name, ids: oc.users });
        for (const u of oc.users) userIds.add(u);
      }
    }
  }
  const names = userIds.size
    ? new Map((await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...userIds]))).map((u) => [u.id, u.name]))
    : new Map<string, string>();
  const [open] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(alerts)
    .where(and(eq(alerts.serviceId, svc.id), ne(alerts.status, 'resolved')));
  return {
    serviceId: svc.id,
    serviceName: svc.name,
    policyName: svc.policyName ?? null,
    users: [...userIds].filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)! })),
    schedules: scheduleList.map((s) => ({ id: s.id, name: s.name, users: s.ids.map((id) => names.get(id) ?? 'Unknown user') })),
    openAlerts: Number(open?.n ?? 0),
  };
}

export async function serviceOwnership(ctx: Ctx, service: string): Promise<ServiceOwnership> {
  const definition = await getServiceDefinition(ctx, service);
  const onCall = definition?.oncallServiceId ? await onCallNow(ctx, definition.oncallServiceId) : null;
  return { service, definition, onCall };
}

/** Ownership summary of every defined service (optionally only those paged through one on-call service). */
export async function ownershipSummaries(ctx: Ctx, opts: { oncallServiceId?: string | null } = {}): Promise<OwnershipSummary[]> {
  const defs = opts.oncallServiceId
    ? await selectDefinitions(ctx, eq(serviceDefinitions.oncallServiceId, opts.oncallServiceId))
    : await listServiceDefinitions(ctx);
  const now = new Date();
  const cache = new Map<string, OnCallNow | null>();
  const out: OwnershipSummary[] = [];
  for (const d of defs) {
    let oc: OnCallNow | null = null;
    if (d.oncallServiceId) {
      if (!cache.has(d.oncallServiceId)) cache.set(d.oncallServiceId, await onCallNow(ctx, d.oncallServiceId, now));
      oc = cache.get(d.oncallServiceId) ?? null;
    }
    out.push({
      service: d.service,
      team: d.team,
      tier: d.tier,
      oncallServiceId: d.oncallServiceId,
      oncallServiceName: d.oncallServiceName,
      onCall: oc?.users.map((u) => u.name) ?? [],
    });
  }
  return out;
}

/** Pages the on-call service that owns a telemetry service. */
export async function pageOwner(
  ctx: Ctx,
  service: string,
  input: { summary: string; details?: string; severity?: InsightSeverity; dedupKey?: string | null; meta?: Record<string, unknown> },
  actor?: Actor,
): Promise<{ alertId: number; created: boolean; serviceId: string; serviceName: string }> {
  const def = await getServiceDefinition(ctx, service);
  if (!def) throw notFound('Service definition');
  if (!def.oncallServiceId) throw badRequest(`No on-call service is linked to ${service}`);
  const { alert, created } = await createAlert(
    ctx,
    {
      serviceId: def.oncallServiceId,
      summary: input.summary,
      details: input.details ?? '',
      severity: input.severity ?? 'high',
      source: 'insights',
      dedupKey: input.dedupKey ?? null,
      meta: { telemetryService: service, ...(input.meta ?? {}) },
    },
    actor,
  );
  return { alertId: alert.id, created, serviceId: def.oncallServiceId, serviceName: def.oncallServiceName ?? '' };
}
