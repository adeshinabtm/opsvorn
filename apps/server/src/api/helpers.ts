import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { formatZodError } from '../checks';
import { auditLog } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { Engine } from '../engine/engine';
import { badRequest } from '../lib/util';

export interface Deps {
  ctx: Ctx;
  engine: Engine;
}

export type Routes = (app: FastifyInstance, deps: Deps) => void | Promise<void>;

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const res = schema.safeParse(data ?? {});
  if (!res.success) throw badRequest(formatZodError(res.error));
  return res.data;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const zId = z.string().regex(UUID_RE, 'Invalid id');
export const idParams = z.object({ id: zId });
export const numIdParams = z.object({ id: z.coerce.number().int().positive() });
export const zSeverity = z.enum(['critical', 'high', 'warning', 'info']);
export const zRole = z.enum(['owner', 'admin', 'responder', 'viewer']);

/** Parses `:id` route params as a UUID (400 instead of a database error on garbage input). */
export const pid = (req: FastifyRequest) => parse(idParams, req.params).id;
export const pnum = (req: FastifyRequest) => parse(numIdParams, req.params).id;

export async function audit(ctx: Ctx, req: FastifyRequest, action: string, entityType: string, entityId?: string | number | null, meta?: Record<string, unknown>) {
  const ua = req.headers['user-agent'];
  await ctx.db.insert(auditLog).values({
    userId: req.user?.id ?? null,
    action,
    entityType,
    entityId: entityId === undefined || entityId === null ? null : String(entityId),
    meta: meta ?? null,
    ip: req.ip ?? null,
    userAgent: typeof ua === 'string' && ua ? ua.slice(0, 300) : null,
    via: req.user?.via ?? null,
  });
}

/** Rows from `db.execute(sql…)` (both node-postgres and PGlite expose `.rows`). */
export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}

export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
