import { eq, sql } from 'drizzle-orm';
import { appsecApiSpecs, appsecEndpoints } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { rows } from '../../api/helpers';
import { badRequest, notFound } from '../../lib/util';
import { indexOperations, matchOperation, parseOpenApi, type SpecOperation } from './openapi';
import type { ApiEndpoint, ApiInventory, ApiSpecSummary, EndpointStatus } from './types';
import { ENDPOINT_STATUSES } from './types';

// API inventory: endpoints discovered from HTTP server spans, compared with each service's OpenAPI
// document. documented = in the spec; zombie = deprecated in the spec but still called; shadow = called
// but missing from the spec; orphan = in the spec but not called for 30 days; no_spec = the service has
// no spec. Traffic numbers come from the APM stats rollups at query time.

const DAY = 86_400_000;
export const ORPHAN_DAYS = 30;
export const ENDPOINT_RETENTION_DAYS = 90;
const MAX_KEYS = 30;
const MAX_ENVS = 10;

export interface EndpointObservation {
  service: string;
  method: string;
  route: string;
  ts: Date;
  auth: number;
  unauth: number;
  piiKeys: string[];
  public: boolean;
  env: string | null;
  samplePath: string | null;
}

/** Merges observations (one per request) into per-endpoint rows and upserts them. */
export async function recordEndpoints(ctx: Ctx, list: EndpointObservation[]): Promise<number> {
  const merged = new Map<string, EndpointObservation & { first: Date }>();
  for (const o of list) {
    const k = `${o.service}\0${o.method}\0${o.route}`;
    const m = merged.get(k);
    if (!m) {
      merged.set(k, { ...o, first: o.ts, piiKeys: [...new Set(o.piiKeys)].slice(0, MAX_KEYS) });
      continue;
    }
    if (o.ts < m.first) m.first = o.ts;
    if (o.ts > m.ts) m.ts = o.ts;
    m.auth += o.auth;
    m.unauth += o.unauth;
    m.public ||= o.public;
    m.piiKeys = [...new Set([...m.piiKeys, ...o.piiKeys])].slice(0, MAX_KEYS);
    if (o.env && !m.env) m.env = o.env;
    m.samplePath ??= o.samplePath;
  }
  const values = [...merged.values()];
  for (let i = 0; i < values.length; i += 500) {
    await ctx.db
      .insert(appsecEndpoints)
      .values(
        values.slice(i, i + 500).map((m) => ({
          service: m.service,
          method: m.method,
          route: m.route,
          firstSeen: m.first,
          lastSeen: m.ts,
          authSeen: m.auth,
          unauthSeen: m.unauth,
          piiKeys: m.piiKeys,
          publicSeen: m.public,
          envs: m.env ? [m.env] : [],
          samplePath: m.samplePath?.slice(0, 500) ?? null,
        })),
      )
      .onConflictDoUpdate({
        target: [appsecEndpoints.service, appsecEndpoints.method, appsecEndpoints.route],
        set: {
          firstSeen: sql`least(${appsecEndpoints.firstSeen}, excluded.first_seen)`,
          lastSeen: sql`greatest(${appsecEndpoints.lastSeen}, excluded.last_seen)`,
          authSeen: sql`${appsecEndpoints.authSeen} + excluded.auth_seen`,
          unauthSeen: sql`${appsecEndpoints.unauthSeen} + excluded.unauth_seen`,
          publicSeen: sql`${appsecEndpoints.publicSeen} or excluded.public_seen`,
          piiKeys: sql`(select coalesce(jsonb_agg(k order by k), '[]'::jsonb) from (select distinct k from jsonb_array_elements_text(${appsecEndpoints.piiKeys} || excluded.pii_keys) as t(k) order by k limit ${MAX_KEYS}) s)`,
          envs: sql`(select coalesce(jsonb_agg(k order by k), '[]'::jsonb) from (select distinct k from jsonb_array_elements_text(${appsecEndpoints.envs} || excluded.envs) as t(k) order by k limit ${MAX_ENVS}) s)`,
          samplePath: sql`coalesce(${appsecEndpoints.samplePath}, excluded.sample_path)`,
        },
      });
  }
  return values.length;
}

export async function pruneEndpoints(ctx: Ctx, now = Date.now()): Promise<void> {
  await ctx.db.delete(appsecEndpoints).where(sql`${appsecEndpoints.lastSeen} < ${new Date(now - ENDPOINT_RETENTION_DAYS * DAY).toISOString()}::timestamptz`);
}

// ------------------------------------------------------------------------------------------- specs

function specSummary(s: typeof appsecApiSpecs.$inferSelect): ApiSpecSummary {
  return {
    service: s.service,
    title: s.title,
    version: s.version,
    format: s.format === 'swagger-2' ? 'swagger-2' : 'openapi-3',
    basePath: s.basePath,
    operations: s.operations.length,
    deprecated: s.operations.filter((o) => o.deprecated).length,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

export const MAX_SPEC_BYTES = 10 * 1024 * 1024;

export async function putSpec(ctx: Ctx, service: string, raw: string, userId: string | null): Promise<ApiSpecSummary> {
  const svc = service.trim().slice(0, 200);
  if (!svc) throw badRequest('service is required');
  if (Buffer.byteLength(raw) > MAX_SPEC_BYTES) throw badRequest('the document is larger than 10 MB');
  let parsed;
  try {
    parsed = parseOpenApi(raw);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
  const now = new Date();
  const [row] = await ctx.db
    .insert(appsecApiSpecs)
    .values({ service: svc, title: parsed.title, version: parsed.version, format: parsed.format, basePath: parsed.basePath, operations: parsed.operations, raw, createdBy: userId, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: appsecApiSpecs.service,
      set: { title: parsed.title, version: parsed.version, format: parsed.format, basePath: parsed.basePath, operations: parsed.operations, raw, createdBy: userId, updatedAt: now },
    })
    .returning();
  return specSummary(row!);
}

export async function listSpecs(ctx: Ctx): Promise<ApiSpecSummary[]> {
  const list = await ctx.db.select().from(appsecApiSpecs).orderBy(appsecApiSpecs.service);
  return list.map(specSummary);
}

export async function getSpec(ctx: Ctx, service: string): Promise<{ spec: ApiSpecSummary; raw: string; operations: SpecOperation[] }> {
  const [row] = await ctx.db.select().from(appsecApiSpecs).where(eq(appsecApiSpecs.service, service));
  if (!row) throw notFound('API spec');
  return { spec: specSummary(row), raw: row.raw, operations: row.operations };
}

export async function deleteSpec(ctx: Ctx, service: string): Promise<void> {
  const res = await ctx.db.delete(appsecApiSpecs).where(eq(appsecApiSpecs.service, service)).returning({ service: appsecApiSpecs.service });
  if (!res.length) throw notFound('API spec');
}

// --------------------------------------------------------------------------------------- inventory

export interface InventoryFilters {
  service?: string[];
  status?: EndpointStatus[];
  tag?: ApiEndpoint['tags'][number][];
  q?: string;
}

export async function apiInventory(ctx: Ctx, f: InventoryFilters, now = Date.now()): Promise<ApiInventory> {
  const svcFilter = f.service?.length ? new Set(f.service) : null;
  const endpoints = (await ctx.db.select().from(appsecEndpoints)).filter((e) => !svcFilter || svcFilter.has(e.service));
  const specs = (await ctx.db.select().from(appsecApiSpecs)).filter((s) => !svcFilter || svcFilter.has(s.service));
  const since = new Date(now - DAY).toISOString();
  const stats = rows<{ service: string; resource: string; hits: number | string; errors: number | string }>(
    await ctx.db.execute(sql`
      select service, resource, sum(hits)::bigint as hits, sum(errors)::bigint as errors
      from apm_stats where res = 3600 and ts >= date_trunc('hour', ${since}::timestamptz) and resource <> ''
      group by service, resource`),
  );
  const traffic = new Map(stats.map((s) => [`${s.service}\0${s.resource}`, { hits: Number(s.hits), errors: Number(s.errors) }]));
  const attackRows = rows<{ service: string; method: string | null; route: string | null; n: number | string }>(
    await ctx.db.execute(sql`
      select service, method, route, count(*)::int as n from appsec_attack_events
      where ts >= ${since}::timestamptz and route is not null group by service, method, route`),
  );
  const attacks = new Map(attackRows.map((a) => [`${a.service}\0${a.method ?? ''}\0${a.route}`, Number(a.n)]));
  const specBy = new Map(specs.map((s) => [s.service, { row: s, index: indexOperations({ basePath: s.basePath, operations: s.operations }) }]));
  const orphanCutoff = now - ORPHAN_DAYS * DAY;

  const out: ApiEndpoint[] = [];
  const matchedOps = new Map<string, Set<SpecOperation>>();
  for (const e of endpoints) {
    const spec = specBy.get(e.service);
    const op = spec ? matchOperation(spec.index, e.method, e.route) : null;
    const recent = e.lastSeen.getTime() >= orphanCutoff;
    if (op && recent) {
      if (!matchedOps.has(e.service)) matchedOps.set(e.service, new Set());
      matchedOps.get(e.service)!.add(op);
    }
    const status: EndpointStatus = !spec ? 'no_spec' : !op ? 'shadow' : !recent ? 'orphan' : op.deprecated ? 'zombie' : 'documented';
    const t = traffic.get(`${e.service}\0${e.method} ${e.route}`);
    const attacks24h = attacks.get(`${e.service}\0${e.method}\0${e.route}`) ?? 0;
    out.push(
      withTags({
        service: e.service,
        method: e.method,
        route: e.route,
        status,
        tags: [],
        operationId: op?.operationId ?? null,
        summary: op?.summary ?? null,
        firstSeen: e.firstSeen.toISOString(),
        lastSeen: e.lastSeen.toISOString(),
        requests24h: t?.hits ?? 0,
        errorRate24h: t && t.hits > 0 ? t.errors / t.hits : null,
        authSeen: e.authSeen,
        unauthSeen: e.unauthSeen,
        piiKeys: e.piiKeys,
        envs: e.envs,
        samplePath: e.samplePath,
        attacks24h,
      }, e.publicSeen, op?.deprecated ?? false, op?.secured ?? null),
    );
  }
  for (const [service, spec] of specBy) {
    const seen = matchedOps.get(service) ?? new Set();
    const listed = new Set(out.filter((e) => e.service === service).map((e) => `${e.method} ${e.route}`));
    for (const op of spec.row.operations) {
      if (seen.has(op)) continue;
      const key = `${op.method} ${op.path}`;
      if (listed.has(key)) continue;
      // An endpoint row seen long ago already represents this operation as an orphan.
      const stale = out.some((e) => e.service === service && e.status === 'orphan' && matchOperation(spec.index, e.method, e.route) === op);
      if (stale) continue;
      out.push(
        withTags({
          service,
          method: op.method,
          route: op.path,
          status: 'orphan',
          tags: [],
          operationId: op.operationId ?? null,
          summary: op.summary ?? null,
          firstSeen: null,
          lastSeen: null,
          requests24h: 0,
          errorRate24h: null,
          authSeen: 0,
          unauthSeen: 0,
          piiKeys: [],
          envs: [],
          samplePath: null,
          attacks24h: 0,
        }, false, op.deprecated, op.secured),
      );
    }
  }

  const q = f.q?.trim().toLowerCase();
  const searched = q ? out.filter((e) => `${e.service} ${e.method} ${e.route} ${e.operationId ?? ''} ${e.summary ?? ''}`.toLowerCase().includes(q)) : out;
  const counts = Object.fromEntries(ENDPOINT_STATUSES.map((s) => [s, 0])) as ApiInventory['counts'];
  counts.total = searched.length;
  counts.unauthenticated = counts.pii = counts.public = counts.underAttack = 0;
  for (const e of searched) {
    counts[e.status]++;
    if (e.tags.includes('unauthenticated')) counts.unauthenticated++;
    if (e.tags.includes('pii')) counts.pii++;
    if (e.tags.includes('public')) counts.public++;
    if (e.tags.includes('under_attack')) counts.underAttack++;
  }
  const statusSet = f.status?.length ? new Set(f.status) : null;
  const tagList = f.tag ?? [];
  const filtered = searched.filter((e) => (!statusSet || statusSet.has(e.status)) && tagList.every((t) => e.tags.includes(t)));
  const order: Record<EndpointStatus, number> = { shadow: 0, zombie: 1, orphan: 3, documented: 2, no_spec: 4 };
  filtered.sort((a, b) => b.attacks24h - a.attacks24h || order[a.status] - order[b.status] || a.service.localeCompare(b.service) || a.route.localeCompare(b.route) || a.method.localeCompare(b.method));

  const svcCounts = new Map<string, number>();
  for (const e of out) if (e.status !== 'orphan' || e.lastSeen) svcCounts.set(e.service, (svcCounts.get(e.service) ?? 0) + 1);
  const services = [...new Set([...svcCounts.keys(), ...specBy.keys()])]
    .sort()
    .map((service) => ({ service, endpoints: svcCounts.get(service) ?? 0, spec: specBy.has(service) }));
  return { endpoints: filtered, counts, services };
}

function withTags(e: ApiEndpoint, publicSeen: boolean, deprecated: boolean, secured: boolean | null): ApiEndpoint {
  const tags: ApiEndpoint['tags'] = [];
  const observedUnauth = e.unauthSeen > 0 && e.authSeen === 0;
  if (observedUnauth || (e.authSeen === 0 && e.unauthSeen === 0 && secured === false)) tags.push('unauthenticated');
  if (e.piiKeys.length) tags.push('pii');
  if (publicSeen) tags.push('public');
  if (e.attacks24h > 0) tags.push('under_attack');
  if (deprecated) tags.push('deprecated');
  if (e.errorRate24h !== null && e.errorRate24h > 0.05 && e.requests24h >= 20) tags.push('errors');
  return { ...e, tags };
}
