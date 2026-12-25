import { and, eq } from 'drizzle-orm';
import { gitopsBindings, gitopsSources } from '../db/schema';
import type { Ctx } from '../engine/context';
import { conflict, forbidden, notFound } from '../lib/util';
import { ROLE_RANK, type Role } from '../shared/types';
import { kindContext, openSession, sealRefs } from './engine';
import { ApiCallError, type KindIO } from './io';
import { ensureKinds } from './kinds/index';
import { findKind } from './registry';

ensureKinds();

export interface DeleteOutcome {
  kind: string;
  name: string;
  id: string;
  /** False when the resource was already gone (its binding is cleaned up). */
  deleted: boolean;
  warnings: string[];
}

/**
 * Deletes one resource by document name, display name or id (`opsvornctl delete monitor api-health`). Resources a Git
 * source manages are refused unless `force` is set: the next sync would recreate them.
 */
export async function deleteResource(
  ctx: Ctx,
  io: KindIO,
  role: Role,
  kindName: string,
  ref: string,
  opts: { force?: boolean } = {},
): Promise<DeleteOutcome> {
  const kind = findKind(kindName);
  if (!kind) throw notFound(`Resource kind "${kindName}"`);
  if (ROLE_RANK[role] < ROLE_RANK[kind.writeRole]) throw forbidden(`Deleting ${kind.kind} resources requires the ${kind.writeRole} role`);
  const bindings = await ctx.db.select().from(gitopsBindings).where(eq(gitopsBindings.kind, kind.kind));
  const s = await openSession(ctx, io, new Set([kind.kind]), bindings);
  const loadError = s.loadErrors.get(kind.kind);
  if (loadError) throw new ApiCallError(502, `Could not read ${kind.kind} resources: ${loadError}`, null);
  sealRefs(s);

  let binding = bindings.find((b) => b.name === ref) ?? null;
  let id = binding?.resourceId ?? null;
  if (!id) {
    try {
      id = s.refs.idOf(kind.kind, ref);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/more than one/.test(message)) throw conflict(message);
      throw notFound(`${kind.kind} "${ref}"`);
    }
    binding = bindings.find((b) => b.resourceId === id) ?? null;
  }
  const name = binding?.name ?? s.refs.nameOf(kind.kind, id);
  if (binding?.sourceId && !opts.force) {
    const [src] = await ctx.db.select({ name: gitopsSources.name }).from(gitopsSources).where(eq(gitopsSources.id, binding.sourceId));
    throw conflict(`${kind.kind}/${name} is managed by the Git source "${src?.name ?? binding.sourceId}"; remove it from Git instead, or pass force`);
  }
  const live = s.live.get(kind.kind)?.get(id);
  const warnings: string[] = [];
  let deleted = false;
  if (live) {
    await kind.remove(kindContext(s, warnings), id, live);
    deleted = true;
  } else if (!binding) {
    throw notFound(`${kind.kind} "${ref}"`);
  }
  if (binding) await ctx.db.delete(gitopsBindings).where(and(eq(gitopsBindings.kind, kind.kind), eq(gitopsBindings.name, binding.name)));
  return { kind: kind.kind, name, id, deleted, warnings };
}
