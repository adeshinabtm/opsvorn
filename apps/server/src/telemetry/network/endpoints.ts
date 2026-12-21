// Endpoint labels: names, kinds and services for addresses and blocks (pods, VPCs, partners) used
// to enrich flows and path hops. Integrations maintain their own entries with a bulk replace by source.
import { and, asc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { networkEndpoints } from '../../db/schema';
import { badRequest, notFound } from '../../lib/util';
import type { EndpointKind, NetworkEndpoint } from '../../shared/network';
import { networkEnricher } from './enrich';
import { parseCidr } from './ip';

export const MAX_ENDPOINTS_PER_SOURCE = 20_000;

export interface EndpointInput {
  cidr: string;
  name: string;
  kind?: EndpointKind;
  service?: string | null;
  tags?: Record<string, string>;
}

export function endpointView(row: typeof networkEndpoints.$inferSelect): NetworkEndpoint {
  return {
    id: row.id,
    cidr: row.cidr,
    name: row.name,
    kind: row.kind as EndpointKind,
    service: row.service,
    tags: row.tags ?? {},
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Canonical form of an address or block ("10.0.1.0/24", "10.0.1.5"); 400 when invalid. */
export function canonicalCidr(input: string): string {
  const c = parseCidr(input);
  if (!c) throw badRequest(`"${input}" is not an IP address or CIDR block`);
  return c.text;
}

export async function listEndpoints(ctx: Ctx, opts: { q?: string; source?: string; kind?: string; limit?: number } = {}): Promise<NetworkEndpoint[]> {
  const where: SQL[] = [];
  if (opts.q) {
    const like = `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`;
    where.push(or(ilike(networkEndpoints.cidr, like), ilike(networkEndpoints.name, like), ilike(networkEndpoints.service, like))!);
  }
  if (opts.source) where.push(eq(networkEndpoints.source, opts.source));
  if (opts.kind) where.push(eq(networkEndpoints.kind, opts.kind));
  const rows = await ctx.db
    .select()
    .from(networkEndpoints)
    .where(where.length ? and(...where) : undefined)
    .orderBy(asc(networkEndpoints.name), asc(networkEndpoints.cidr))
    .limit(opts.limit ?? 5000);
  return rows.map(endpointView);
}

export async function createEndpoint(ctx: Ctx, input: EndpointInput, source = 'ui'): Promise<NetworkEndpoint> {
  const [row] = await ctx.db
    .insert(networkEndpoints)
    .values({ cidr: canonicalCidr(input.cidr), name: input.name, kind: input.kind ?? 'custom', service: input.service ?? null, tags: input.tags ?? {}, source })
    .returning();
  networkEnricher(ctx).invalidate();
  return endpointView(row!);
}

export async function updateEndpoint(ctx: Ctx, id: string, patch: Partial<EndpointInput>): Promise<NetworkEndpoint> {
  const set: Partial<typeof networkEndpoints.$inferInsert> = { updatedAt: new Date() };
  if (patch.cidr !== undefined) set.cidr = canonicalCidr(patch.cidr);
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.kind !== undefined) set.kind = patch.kind;
  if (patch.service !== undefined) set.service = patch.service;
  if (patch.tags !== undefined) set.tags = patch.tags;
  const [row] = await ctx.db.update(networkEndpoints).set(set).where(eq(networkEndpoints.id, id)).returning();
  if (!row) throw notFound('Endpoint');
  networkEnricher(ctx).invalidate();
  return endpointView(row);
}

export async function deleteEndpoint(ctx: Ctx, id: string): Promise<void> {
  const [row] = await ctx.db.delete(networkEndpoints).where(eq(networkEndpoints.id, id)).returning({ id: networkEndpoints.id });
  if (!row) throw notFound('Endpoint');
  networkEnricher(ctx).invalidate();
}

/**
 * Makes `entries` the complete set of endpoints owned by `source`: upserts them (taking over
 * addresses that other sources labeled) and deletes the source's entries that are not listed.
 */
export async function replaceEndpoints(ctx: Ctx, source: string, entries: EndpointInput[]): Promise<{ upserted: number; deleted: number }> {
  if (entries.length > MAX_ENDPOINTS_PER_SOURCE) throw badRequest(`At most ${MAX_ENDPOINTS_PER_SOURCE} endpoints per source`);
  const byCidr = new Map<string, typeof networkEndpoints.$inferInsert>();
  const now = new Date();
  for (const e of entries) {
    const cidr = canonicalCidr(e.cidr);
    byCidr.set(cidr, { cidr, name: e.name, kind: e.kind ?? 'custom', service: e.service ?? null, tags: e.tags ?? {}, source, updatedAt: now });
  }
  const values = [...byCidr.values()];
  const result = await ctx.mutex.run(`network:endpoints:${source}`, () =>
    ctx.db.transaction(async (tx) => {
      for (let i = 0; i < values.length; i += 500) {
        await tx
          .insert(networkEndpoints)
          .values(values.slice(i, i + 500))
          .onConflictDoUpdate({
            target: networkEndpoints.cidr,
            set: {
              name: sql`excluded.name`,
              kind: sql`excluded.kind`,
              service: sql`excluded.service`,
              tags: sql`excluded.tags`,
              source: sql`excluded.source`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
      // Canonical addresses never need quoting in an array literal (one parameter for any count).
      const keep = `{${[...byCidr.keys()].join(',')}}`;
      const deleted = await tx
        .delete(networkEndpoints)
        .where(and(eq(networkEndpoints.source, source), sql`${networkEndpoints.cidr} <> all(${keep}::text[])`))
        .returning({ id: networkEndpoints.id });
      return { upserted: values.length, deleted: deleted.length };
    }),
  );
  networkEnricher(ctx).invalidate();
  return result;
}

export async function countEndpoints(ctx: Ctx): Promise<number> {
  const [r] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(networkEndpoints);
  return r?.n ?? 0;
}
