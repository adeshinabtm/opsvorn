import { and, asc, eq, isNotNull, ne, or } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { gitopsBindings, gitopsSources, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { conflict } from '../lib/util';
import { ROLE_RANK, type Role } from '../shared/types';
import { openSession, sealRefs, type Binding } from './engine';
import { assignDocumentNames } from './export';
import { isGitopsCall, type KindIO } from './io';
import { ensureKinds } from './kinds/index';
import { allKinds, getKind, kindOrder } from './registry';
import type { DiffEntry } from './types';

ensureKinds();

type SourceLite = { id: string; name: string; type: string; enabled: boolean; config: Record<string, unknown> };

async function sourceMap(ctx: Ctx): Promise<Map<string, SourceLite>> {
  const rows = await ctx.db
    .select({ id: gitopsSources.id, name: gitopsSources.name, type: gitopsSources.type, enabled: gitopsSources.enabled, config: gitopsSources.config })
    .from(gitopsSources);
  return new Map(rows.map((r) => [r.id, r]));
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

/** Browser links to the commit and file a resource was applied from (GitHub sources only). */
export function sourceLinks(src: Pick<SourceLite, 'type' | 'config'> | null | undefined, commit: string | null, path: string | null) {
  if (!src || src.type !== 'github' || !commit || !SHA_RE.test(commit)) return { commitUrl: null, fileUrl: null };
  const api = String(src.config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const web = api === 'https://api.github.com' ? 'https://github.com' : api.replace(/\/api\/v3$/, '');
  const repo = String(src.config.repo ?? '');
  if (!repo) return { commitUrl: null, fileUrl: null };
  const encodedPath = path ? path.split('/').map(encodeURIComponent).join('/') : null;
  return { commitUrl: `${web}/${repo}/commit/${commit}`, fileUrl: encodedPath ? `${web}/${repo}/blob/${commit}/${encodedPath}` : null };
}

export interface ManagedInfo {
  managed: boolean;
  kind: string;
  resourceId: string;
  name?: string;
  origin?: string;
  source?: { id: string; name: string; type: string; enabled: boolean } | null;
  path?: string | null;
  commit?: string | null;
  commitUrl?: string | null;
  fileUrl?: string | null;
  appliedAt?: string;
  appliedBy?: { id: string; name: string } | null;
  labels?: Record<string, string>;
  drift?: { status: string; checkedAt: string | null; error: string | null; entries: DiffEntry[] };
}

/** What the "managed by code" banner shows for one resource. */
export async function managedInfo(ctx: Ctx, kindName: string, resourceId: string): Promise<ManagedInfo> {
  const kind = getKind(kindName);
  const k = kind?.kind ?? kindName;
  const [b] = await ctx.db
    .select()
    .from(gitopsBindings)
    .where(and(eq(gitopsBindings.kind, k), eq(gitopsBindings.resourceId, resourceId)));
  if (!b) return { managed: false, kind: k, resourceId };
  const sources = await sourceMap(ctx);
  const src = b.sourceId ? (sources.get(b.sourceId) ?? null) : null;
  let appliedBy: ManagedInfo['appliedBy'] = null;
  if (b.appliedBy) {
    const [u] = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, b.appliedBy));
    appliedBy = u ?? null;
  }
  return {
    managed: true,
    kind: k,
    resourceId,
    name: b.name,
    origin: b.origin,
    source: src ? { id: src.id, name: src.name, type: src.type, enabled: src.enabled } : null,
    path: b.path,
    commit: b.commit,
    ...sourceLinks(src, b.commit, b.path),
    appliedAt: b.appliedAt.toISOString(),
    appliedBy,
    labels: b.labels,
    drift: { status: b.driftStatus, checkedAt: b.driftCheckedAt?.toISOString() ?? null, error: b.driftError, entries: b.drift as unknown as DiffEntry[] },
  };
}

/** Managed resources of one kind, for badges on list pages. */
export async function managedList(ctx: Ctx, kindName: string) {
  const k = getKind(kindName)?.kind ?? kindName;
  const sources = await sourceMap(ctx);
  const rows = await ctx.db.select().from(gitopsBindings).where(eq(gitopsBindings.kind, k)).orderBy(asc(gitopsBindings.name));
  return rows.map((b) => ({
    resourceId: b.resourceId,
    name: b.name,
    origin: b.origin,
    sourceId: b.sourceId,
    sourceName: b.sourceId ? (sources.get(b.sourceId)?.name ?? null) : null,
    driftStatus: b.driftStatus,
    appliedAt: b.appliedAt.toISOString(),
  }));
}

const readableKinds = (role: Role) => allKinds().filter((k) => ROLE_RANK[role] >= ROLE_RANK[k.readRole]);

export interface ResourceRow {
  kind: string;
  id: string;
  name: string;
  display: string;
  managed: boolean;
  origin: string | null;
  sourceId: string | null;
  sourceName: string | null;
  path: string | null;
  driftStatus: string | null;
  appliedAt: string | null;
  missing?: boolean;
}

/** Every live resource of the readable kinds with its config-as-code state (`opsvornctl get`, the Resources view). */
export async function resourceList(ctx: Ctx, io: KindIO, role: Role, kindNames?: string[]) {
  const readable = new Set(readableKinds(role).map((k) => k.kind));
  const wanted = new Set((kindNames?.length ? kindNames : [...readable]).filter((k) => readable.has(k)));
  const bindings = await ctx.db.select().from(gitopsBindings);
  const s = await openSession(ctx, io, wanted, bindings);
  const names = assignDocumentNames(s, bindings);
  sealRefs(s);
  const sources = await sourceMap(ctx);
  const bindingOf = new Map<string, Binding>(bindings.map((b) => [`${b.kind}/${b.resourceId}`, b]));
  const items: ResourceRow[] = [];
  for (const kindName of kindOrder()) {
    if (!wanted.has(kindName)) continue;
    const kind = getKind(kindName)!;
    const live = s.live.get(kindName) ?? new Map();
    for (const [id, item] of live) {
      const b = bindingOf.get(`${kindName}/${id}`);
      items.push({
        kind: kindName,
        id,
        name: names.get(`${kindName}/${id}`) ?? id,
        display: String(kind.displayOf?.(item) ?? kind.nameOf(item) ?? id),
        managed: !!b,
        origin: b?.origin ?? null,
        sourceId: b?.sourceId ?? null,
        sourceName: b?.sourceId ? (sources.get(b.sourceId)?.name ?? null) : null,
        path: b?.path ?? null,
        driftStatus: b?.driftStatus ?? null,
        appliedAt: b?.appliedAt.toISOString() ?? null,
      });
    }
    if (s.loadErrors.has(kindName)) continue;
    for (const b of bindings) {
      if (b.kind !== kindName || live.has(b.resourceId)) continue;
      items.push({
        kind: kindName,
        id: b.resourceId,
        name: b.name,
        display: b.name,
        managed: true,
        origin: b.origin,
        sourceId: b.sourceId,
        sourceName: b.sourceId ? (sources.get(b.sourceId)?.name ?? null) : null,
        path: b.path,
        driftStatus: 'missing',
        appliedAt: b.appliedAt.toISOString(),
        missing: true,
      });
    }
  }
  return { items, errors: [...s.loadErrors].map(([kind, error]) => ({ kind, error })) };
}

/** Resources whose live state no longer matches their last apply. */
export async function driftReport(ctx: Ctx, opts: { sourceId?: string | null; all?: boolean } = {}) {
  const sources = await sourceMap(ctx);
  const where = [];
  if (!opts.all) where.push(ne(gitopsBindings.driftStatus, 'in_sync'));
  const rows = await ctx.db
    .select()
    .from(gitopsBindings)
    .where(where.length ? and(...where) : undefined)
    .orderBy(asc(gitopsBindings.kind), asc(gitopsBindings.name));
  return rows
    .filter((b) => opts.sourceId === undefined || (b.sourceId ?? null) === opts.sourceId)
    .map((b) => ({
      kind: b.kind,
      name: b.name,
      resourceId: b.resourceId,
      sourceId: b.sourceId,
      sourceName: b.sourceId ? (sources.get(b.sourceId)?.name ?? null) : null,
      origin: b.origin,
      path: b.path,
      commit: b.commit,
      status: b.driftStatus,
      drift: b.drift as unknown as DiffEntry[],
      error: b.driftError,
      checkedAt: b.driftCheckedAt?.toISOString() ?? null,
      notifiedAt: b.driftNotifiedAt?.toISOString() ?? null,
      appliedAt: b.appliedAt.toISOString(),
    }));
}

/** Managed resource counts per kind and per scope (a source id or "manual"). */
export async function managedCounts(ctx: Ctx) {
  const rows = await ctx.db.select({ kind: gitopsBindings.kind, sourceId: gitopsBindings.sourceId, status: gitopsBindings.driftStatus }).from(gitopsBindings);
  const byKind = new Map<string, { managed: number; drifted: number; bySource: Record<string, number> }>();
  for (const r of rows) {
    const e = byKind.get(r.kind) ?? { managed: 0, drifted: 0, bySource: {} };
    e.managed++;
    if (r.status === 'drifted' || r.status === 'missing') e.drifted++;
    const scope = r.sourceId ?? 'manual';
    e.bySource[scope] = (e.bySource[scope] ?? 0) + 1;
    byKind.set(r.kind, e);
  }
  return byKind;
}

/** Releases a resource from config as code (the resource itself is kept). Returns the removed binding. */
export async function releaseBinding(ctx: Ctx, kindName: string, ref: { name?: string; resourceId?: string }): Promise<Binding | null> {
  const k = getKind(kindName)?.kind ?? kindName;
  const match = ref.name ? eq(gitopsBindings.name, ref.name) : eq(gitopsBindings.resourceId, ref.resourceId ?? '');
  const [row] = await ctx.db
    .delete(gitopsBindings)
    .where(and(eq(gitopsBindings.kind, k), match))
    .returning();
  return row ?? null;
}

/** Finds the binding of a resource by its document name or live id. */
export async function findBinding(ctx: Ctx, kindName: string, ref: string): Promise<Binding | null> {
  const [row] = await ctx.db
    .select()
    .from(gitopsBindings)
    .where(and(eq(gitopsBindings.kind, kindName), or(eq(gitopsBindings.name, ref), eq(gitopsBindings.resourceId, ref))));
  return row ?? null;
}

/**
 * Guard other modules can call before a UI or API edit: refuses changes to a resource that a Git source manages
 * (they would be reverted or reported as drift), unless the request is config as code's own call or the caller sends
 * `x-opsvorn-override-gitops: true`.
 */
export async function assertNotManaged(ctx: Ctx, req: Pick<FastifyRequest, 'headers'>, kindName: string, resourceId: string): Promise<void> {
  if (isGitopsCall(req) || req.headers['x-opsvorn-override-gitops'] === 'true') return;
  const [b] = await ctx.db
    .select({ name: gitopsBindings.name, sourceId: gitopsBindings.sourceId, path: gitopsBindings.path })
    .from(gitopsBindings)
    .where(and(eq(gitopsBindings.kind, kindName), eq(gitopsBindings.resourceId, resourceId), isNotNull(gitopsBindings.sourceId)));
  if (!b) return;
  const [src] = await ctx.db.select({ name: gitopsSources.name }).from(gitopsSources).where(eq(gitopsSources.id, b.sourceId!));
  throw conflict(
    `This ${kindName.toLowerCase()} is managed by the Git source "${src?.name ?? b.sourceId}"${b.path ? ` (${b.path})` : ''}. Change it in Git, or detach it from config as code first.`,
  );
}
