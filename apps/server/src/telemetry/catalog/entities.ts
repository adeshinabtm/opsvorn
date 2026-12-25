// Catalog entities: one merged view over service definitions, catalog_entities rows, APM, RUM,
// logs (through the facts table) and on-call services, plus writes that keep the ownership
// fields of services in service_definitions (shared with insights) and everything else in
// catalog_entities.
import { and, eq } from 'drizzle-orm';
import {
  apmServices,
  catalogEntities,
  catalogFacts,
  catalogGitSources,
  catalogScorecardResults,
  escalationPolicies,
  rumApps,
  services,
  serviceDefinitions,
} from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, notFound } from '../../lib/util';
import { platformService } from '../../shared/apm';
import {
  ENTITY_FIELDS,
  ENTITY_KINDS,
  entityRef,
  isEntityKind,
  type CatalogEntity,
  type EntityConflict,
  type EntityField,
  type EntityFields,
  type EntityInput,
  type EntityKind,
  type EntitySource,
  type ManagedBy,
} from '../../shared/catalog';
import { SERVICE_TIERS, type ServiceDefinitionInput, type ServiceTier } from '../../shared/insights';
import { deleteServiceDefinition, listServiceDefinitions, upsertServiceDefinition } from '../insights/ownership';
import { NAME_RE, sameField } from './definitions';

type EntityRow = typeof catalogEntities.$inferSelect;

/** Fields of services that live in service_definitions. */
const DEFINITION_FIELDS: Partial<Record<EntityField, keyof ServiceDefinitionInput>> = {
  title: 'displayName',
  description: 'description',
  owner: 'team',
  tier: 'tier',
  lifecycle: 'lifecycle',
  oncallServiceId: 'oncallServiceId',
  runbookUrl: 'runbookUrl',
  repoUrl: 'repoUrl',
  docsUrl: 'docsUrl',
  chatChannel: 'chatChannel',
  links: 'links',
  contacts: 'contacts',
  tags: 'tags',
};

export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const isTier = (v: unknown): v is ServiceTier => (SERVICE_TIERS as readonly unknown[]).includes(v);

export function blankEntity(kind: EntityKind, name: string): CatalogEntity {
  return {
    ref: entityRef(kind, name),
    kind,
    name,
    title: null,
    description: '',
    owner: null,
    tier: null,
    lifecycle: null,
    oncallServiceId: null,
    oncallServiceName: null,
    oncallInferred: false,
    system: null,
    type: null,
    languages: [],
    runbookUrl: null,
    repoUrl: null,
    docsUrl: null,
    chatChannel: null,
    links: [],
    contacts: [],
    tags: [],
    relations: [],
    spec: {},
    sources: [],
    managedBy: null,
    git: null,
    conflicts: [],
    createdAt: null,
    updatedAt: null,
  };
}

function conflictsOf(row: EntityRow): EntityConflict[] {
  return Object.entries(row.conflicts ?? {}).map(([field, c]) => ({ field, local: c.local, remote: c.remote, at: Date.parse(c.at) || 0 }));
}

function gitUrl(src: { repo: string; branch: string; apiUrl: string }, path: string | null): string {
  const web = /api\.github\.com/.test(src.apiUrl) ? 'https://github.com' : src.apiUrl.replace(/\/api\/v3\/?$/, '').replace(/\/+$/, '');
  const segments = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  return `${web}/${src.repo}/blob/${segments(src.branch)}/${segments(path ?? '')}`;
}

export interface CatalogSnapshot {
  entities: CatalogEntity[];
  byRef: Map<string, CatalogEntity>;
  /** On-call services nothing maps to. */
  orphanOncall: { id: string; name: string }[];
  oncall: Map<string, { id: string; name: string; policyName: string | null }>;
}

/** Everything the catalog knows, merged. Cheap enough to call per request on catalogs of thousands. */
export async function loadCatalog(ctx: Ctx): Promise<CatalogSnapshot> {
  const [defs, rows, apm, rum, facts, oncallRows, gitRows] = await Promise.all([
    listServiceDefinitions(ctx),
    ctx.db.select().from(catalogEntities),
    ctx.db
      .selectDistinct({ service: apmServices.service, type: apmServices.type, language: apmServices.language })
      .from(apmServices),
    ctx.db.selectDistinct({ service: rumApps.service }).from(rumApps),
    ctx.db.select({ ref: catalogFacts.entityRef, kind: catalogFacts.kind, name: catalogFacts.name, sources: catalogFacts.sources }).from(catalogFacts),
    ctx.db
      .select({ id: services.id, name: services.name, policyName: escalationPolicies.name })
      .from(services)
      .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId)),
    ctx.db.select({ id: catalogGitSources.id, name: catalogGitSources.name, repo: catalogGitSources.repo, branch: catalogGitSources.branch, apiUrl: catalogGitSources.apiUrl }).from(catalogGitSources),
  ]);
  const oncall = new Map(oncallRows.map((s) => [s.id, s]));
  const git = new Map(gitRows.map((g) => [g.id, g]));
  const byRef = new Map<string, CatalogEntity>();
  const ensure = (kind: EntityKind, name: string) => {
    const ref = entityRef(kind, name);
    let e = byRef.get(ref);
    if (!e) byRef.set(ref, (e = blankEntity(kind, name)));
    return e;
  };
  const addSource = (e: CatalogEntity, s: EntitySource) => {
    if (!e.sources.includes(s)) e.sources.push(s);
  };

  for (const d of defs) {
    const e = ensure('service', d.service);
    Object.assign(e, {
      title: d.displayName,
      description: d.description,
      owner: d.team,
      tier: d.tier,
      lifecycle: d.lifecycle,
      oncallServiceId: d.oncallServiceId,
      oncallServiceName: d.oncallServiceName,
      runbookUrl: d.runbookUrl,
      repoUrl: d.repoUrl,
      docsUrl: d.docsUrl,
      chatChannel: d.chatChannel,
      links: d.links,
      contacts: d.contacts,
      tags: d.tags,
      managedBy: 'ui' as ManagedBy,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    });
    addSource(e, 'definition');
  }
  for (const r of rows) {
    if (!isEntityKind(r.kind)) continue;
    const e = ensure(r.kind, r.name);
    if (r.kind !== 'service' || !e.sources.includes('definition')) {
      Object.assign(e, {
        title: r.title,
        description: r.description,
        owner: r.owner,
        tier: isTier(r.tier) ? r.tier : null,
        lifecycle: r.lifecycle,
        oncallServiceId: r.oncallServiceId,
        oncallServiceName: r.oncallServiceId ? (oncall.get(r.oncallServiceId)?.name ?? null) : null,
        runbookUrl: r.runbookUrl,
        repoUrl: r.repoUrl,
        docsUrl: r.docsUrl,
        chatChannel: r.chatChannel,
        links: r.links,
        contacts: r.contacts,
        tags: r.tags,
        createdAt: r.createdAt.getTime(),
      });
    }
    Object.assign(e, { system: r.system, type: r.type, languages: r.languages, relations: r.relations, spec: r.spec ?? {} });
    e.managedBy = (['ui', 'api', 'git'].includes(r.source) ? r.source : 'ui') as ManagedBy;
    e.updatedAt = Math.max(e.updatedAt ?? 0, r.updatedAt.getTime());
    e.createdAt = Math.min(e.createdAt ?? Infinity, r.createdAt.getTime());
    e.conflicts = conflictsOf(r);
    const src = r.gitSourceId ? git.get(r.gitSourceId) : undefined;
    if (src && r.source === 'git') {
      e.git = { sourceId: src.id, sourceName: src.name, repo: src.repo, branch: src.branch, path: r.path ?? '', url: gitUrl(src, r.path) };
      addSource(e, 'git');
    }
    addSource(e, 'definition');
  }
  for (const a of apm) {
    // Checks, CI runs and robots are not services someone owns, unless a definition says so.
    if (platformService(a.service) && !byRef.has(entityRef('service', a.service))) continue;
    const e = ensure('service', a.service);
    addSource(e, 'apm');
    if (!e.languages.length && a.language) e.languages = [a.language];
    if (!e.type && a.type && a.type !== 'custom') e.type = a.type;
  }
  for (const r of rum) if (r.service) addSource(ensure('service', r.service), 'rum');
  for (const f of facts) {
    if (!isEntityKind(f.kind) || !f.sources.includes('logs')) continue;
    if (platformService(f.name) && !byRef.has(entityRef(f.kind, f.name))) continue;
    addSource(ensure(f.kind, f.name), 'logs');
  }

  // On-call: explicit links first, then services whose name matches an on-call service's slug.
  const linked = new Set<string>();
  for (const e of byRef.values()) {
    if (e.oncallServiceId) {
      linked.add(e.oncallServiceId);
      e.oncallServiceName ??= oncall.get(e.oncallServiceId)?.name ?? null;
      addSource(e, 'oncall');
    }
  }
  const bySlug = new Map<string, CatalogEntity[]>();
  for (const e of byRef.values()) {
    if (e.kind !== 'service' || e.oncallServiceId) continue;
    const k = slug(e.name);
    bySlug.set(k, [...(bySlug.get(k) ?? []), e]);
  }
  const orphanOncall: { id: string; name: string }[] = [];
  for (const s of oncallRows) {
    if (linked.has(s.id)) continue;
    const matches = bySlug.get(slug(s.name)) ?? [];
    if (matches.length === 1) {
      const e = matches[0];
      e.oncallServiceId = s.id;
      e.oncallServiceName = s.name;
      e.oncallInferred = true;
      addSource(e, 'oncall');
    } else orphanOncall.push({ id: s.id, name: s.name });
  }

  const order = new Map(ENTITY_KINDS.map((k, i) => [k, i]));
  const entities = [...byRef.values()].sort((a, b) => order.get(a.kind)! - order.get(b.kind)! || a.name.localeCompare(b.name));
  return { entities, byRef, orphanOncall, oncall };
}

export async function getEntity(ctx: Ctx, kind: string, name: string): Promise<CatalogEntity | null> {
  if (!isEntityKind(kind)) return null;
  return (await loadCatalog(ctx)).byRef.get(entityRef(kind, name)) ?? null;
}

export async function requireEntity(ctx: Ctx, kind: string, name: string): Promise<CatalogEntity> {
  const e = await getEntity(ctx, kind, name);
  if (!e) throw notFound('Entity');
  return e;
}

export function validEntityName(name: string): string {
  const s = String(name ?? '').trim();
  if (!NAME_RE.test(s)) throw badRequest('Invalid entity name');
  return s;
}

/** Fields of an entity as stored (what a definition can set). */
export function entityFields(e: CatalogEntity): EntityFields {
  const out = {} as Record<EntityField, unknown>;
  for (const f of ENTITY_FIELDS) out[f] = e[f];
  if (e.oncallInferred) out.oncallServiceId = null;
  if (!e.managedBy) {
    // Languages and type of undefined services come from APM, not a definition.
    out.languages = [];
    out.type = null;
  }
  return out as unknown as EntityFields;
}

/** Fields an input would change. */
export function changedFields(current: CatalogEntity | null, input: EntityInput): EntityField[] {
  const base = current ? entityFields(current) : null;
  return ENTITY_FIELDS.filter((f) => input[f] !== undefined && !sameField(base ? base[f] : null, input[f]));
}

async function assertOncall(ctx: Ctx, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, id));
  if (!s) throw badRequest('On-call service not found');
}

/** Resolves an on-call service given by id or (case-insensitive) name. */
export async function resolveOncall(ctx: Ctx, ref: string | null): Promise<string | null> {
  if (!ref) return null;
  const all = await ctx.db.select({ id: services.id, name: services.name }).from(services);
  return all.find((s) => s.id === ref)?.id ?? all.find((s) => s.name.toLowerCase() === ref.toLowerCase())?.id ?? all.find((s) => slug(s.name) === slug(ref))?.id ?? null;
}

export interface SaveOptions {
  managedBy: ManagedBy;
  mustNotExist?: boolean;
  /** Set by git sync. */
  git?: { sourceId: string; path: string; hash: string; synced: Record<string, unknown>; conflicts: EntityRow['conflicts'] };
}

const rowValue = (f: EntityField, v: unknown): unknown => {
  if (v !== null) return v;
  if (f === 'description') return '';
  if (f === 'languages' || f === 'links' || f === 'contacts' || f === 'tags' || f === 'relations') return [];
  if (f === 'spec') return {};
  return null;
};

/** Creates or updates an entity; undefined fields are kept, null clears them. */
export async function saveEntity(ctx: Ctx, kind: string, rawName: string, input: EntityInput, opts: SaveOptions): Promise<{ created: boolean }> {
  if (!isEntityKind(kind)) throw badRequest('Unknown entity kind');
  const name = validEntityName(rawName);
  const [existingRow] = await ctx.db
    .select()
    .from(catalogEntities)
    .where(and(eq(catalogEntities.kind, kind), eq(catalogEntities.name, name)));
  let exists = !!existingRow;
  if (kind === 'service' && !exists) {
    const [d] = await ctx.db.select({ s: serviceDefinitions.service }).from(serviceDefinitions).where(eq(serviceDefinitions.service, name));
    exists = !!d;
  }
  if (exists && opts.mustNotExist) throw conflict(`${kind}:${name} already exists`);
  if (input.tier !== undefined && input.tier !== null && !isTier(input.tier)) throw badRequest('Invalid tier');

  const set: Record<string, unknown> = {};
  const def: ServiceDefinitionInput = {};
  for (const f of ENTITY_FIELDS) {
    const v = input[f];
    if (v === undefined) continue;
    const defKey = kind === 'service' ? DEFINITION_FIELDS[f] : undefined;
    if (defKey) (def as Record<string, unknown>)[defKey] = f === 'description' ? (v ?? '') : v;
    else set[f] = rowValue(f, v);
  }
  if (kind === 'service') await upsertServiceDefinition(ctx, name, def);
  else await assertOncall(ctx, input.oncallServiceId);

  if (opts.git) {
    Object.assign(set, { source: 'git', gitSourceId: opts.git.sourceId, path: opts.git.path, sourceHash: opts.git.hash, synced: opts.git.synced, conflicts: opts.git.conflicts });
  }
  const now = new Date();
  await ctx.db
    .insert(catalogEntities)
    .values({ kind, name, source: opts.git ? 'git' : opts.managedBy, ...set } as typeof catalogEntities.$inferInsert)
    .onConflictDoUpdate({ target: [catalogEntities.kind, catalogEntities.name], set: { ...set, updatedAt: now } });
  return { created: !exists };
}

export async function deleteEntity(ctx: Ctx, kind: string, name: string): Promise<boolean> {
  if (!isEntityKind(kind)) return false;
  const res = await ctx.db
    .delete(catalogEntities)
    .where(and(eq(catalogEntities.kind, kind), eq(catalogEntities.name, name)))
    .returning({ id: catalogEntities.id });
  const def = kind === 'service' ? await deleteServiceDefinition(ctx, name) : false;
  const ref = entityRef(kind, name);
  await ctx.db.delete(catalogScorecardResults).where(eq(catalogScorecardResults.entityRef, ref));
  return res.length > 0 || def;
}

/** Settles a git conflict on one field: take the git value or keep the local one. */
export async function resolveConflict(ctx: Ctx, kind: string, name: string, field: string, use: 'git' | 'local'): Promise<void> {
  if (!isEntityKind(kind)) throw notFound('Entity');
  const [row] = await ctx.db
    .select()
    .from(catalogEntities)
    .where(and(eq(catalogEntities.kind, kind), eq(catalogEntities.name, name)));
  const c = row?.conflicts?.[field];
  if (!row || !c) throw notFound('Conflict');
  if (!(ENTITY_FIELDS as readonly string[]).includes(field)) throw badRequest('Unknown field');
  const conflicts = { ...row.conflicts };
  delete conflicts[field];
  const synced = { ...row.synced, [field]: c.remote };
  if (use === 'git') await saveEntity(ctx, kind, name, { [field]: c.remote ?? null } as EntityInput, { managedBy: 'git' });
  await ctx.db.update(catalogEntities).set({ conflicts, synced, updatedAt: new Date() }).where(eq(catalogEntities.id, row.id));
}
