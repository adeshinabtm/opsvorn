// What changed shortly before a problem began: deployments, configuration, feature flags and
// infrastructure changes, those of the affected services first.

import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { changeEvents } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { changeEnvironment, changeEnvironmentNames, type ChangeEventKind, type ChangesAround, type NearbyChange } from '../../shared/insights';
import { toChangeEvent } from './events';
import { dependencyEdges } from './rootcause';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BEFORE = 3 * HOUR;
const AFTER = 10 * MINUTE;
const KINDS: ChangeEventKind[] = ['deployment', 'config', 'feature_flag', 'infrastructure'];
const LISTED = 8;

const ENV_TERM = /(?:^|[\s({,])env:("?)([\w.-]+)\1/g;
const ENV_TAG = /^env:(.+)$/i;

function tagEnvs(tags: unknown): string[] {
  if (Array.isArray(tags)) return tags.filter((t): t is string => typeof t === 'string').map((t) => ENV_TAG.exec(t)?.[1]).filter((e): e is string => Boolean(e));
  if (tags && typeof tags === 'object') {
    const env = (tags as Record<string, unknown>).env;
    return typeof env === 'string' && env ? [env] : [];
  }
  return [];
}

/** The environment an alert speaks about, when it names exactly one. */
export function envOf(meta: Record<string, unknown> | null | undefined, monitorConfig?: Record<string, unknown> | null): string | null {
  const group = meta?.group && typeof meta.group === 'object' ? (meta.group as Record<string, unknown>) : {};
  const queries = [monitorConfig?.query, ...(Array.isArray(monitorConfig?.queries) ? monitorConfig.queries.map((q) => (q as Record<string, unknown>)?.query) : [])];
  const named = [meta?.env, group.env, monitorConfig?.env, ...tagEnvs(meta?.tags), ...tagEnvs(monitorConfig?.tags), ...queries.flatMap((q) => (typeof q === 'string' ? [...q.matchAll(ENV_TERM)].map((m) => m[2]) : []))];
  const envs = new Set(named.filter((e): e is string => typeof e === 'string' && e !== '').map(changeEnvironment));
  return envs.size === 1 ? [...envs][0]! : null;
}

/** Everything the services call, directly or through others. */
async function dependenciesOf(ctx: Ctx, services: string[], from: number, to: number): Promise<string[]> {
  if (!services.length) return [];
  const edges = await dependencyEdges(ctx, from, to);
  const found = new Set(services);
  let next = services;
  for (let hop = 0; hop < 3 && next.length; hop++) {
    next = [...new Set(edges.filter(([caller, callee]) => next.includes(caller) && !found.has(callee)).map(([, callee]) => callee))];
    for (const s of next) found.add(s);
  }
  return [...found].filter((s) => !services.includes(s));
}

export async function changesAround(ctx: Ctx, about: { start: number; services: string[]; env?: string | null }): Promise<ChangesAround> {
  const { start, services } = about;
  const from = start - BEFORE;
  const to = start + AFTER;
  const dependencies = await dependenciesOf(ctx, services, start - HOUR, start + AFTER);
  const range: SQL[] = [gte(changeEvents.ts, new Date(from)), lt(changeEvents.ts, new Date(to)), inArray(changeEvents.kind, KINDS), ne(changeEvents.priority, 'low')];
  const env = about.env ? changeEnvironment(about.env) : null;
  if (env) range.push(or(isNull(changeEvents.env), eq(changeEvents.env, ''), inArray(sql`lower(${changeEvents.env})`, changeEnvironmentNames(env)))!);

  // Without a known service every change is a candidate.
  const ownFirst = services.length
    ? sql`case when ${inArray(changeEvents.service, services)} then 0 ${dependencies.length ? sql`when ${inArray(changeEvents.service, dependencies)} then 1` : sql``} else 2 end`
    : sql`(select 0)`;
  const near = services.length ? or(isNull(changeEvents.service), inArray(changeEvents.service, [...services, ...dependencies]))! : sql`true`;
  const list = await ctx.db
    .select()
    .from(changeEvents)
    .where(and(...range, near))
    .orderBy(ownFirst, desc(changeEvents.ts), desc(changeEvents.id))
    .limit(200);
  const [all] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(changeEvents)
    .where(and(...range));

  const changes = list
    .map((row): NearbyChange => {
      const { id, ts, kind, title, service, env: where, version, author, url, source } = toChangeEvent(row);
      const relation = service && services.includes(service) ? 'own' : service && dependencies.includes(service) ? 'dependency' : 'other';
      return { id, ts, kind, title, service, env: where, version, author, url, source, relation };
    })
    .slice(0, LISTED);
  return { start, from, to, services, env, changes, more: Math.max(0, (all?.n ?? 0) - changes.length) };
}
