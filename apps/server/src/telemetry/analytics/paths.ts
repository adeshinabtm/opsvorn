// User paths: the sequences of pages and events people follow after a start event (or before an end
// event, or from their first event in the range). Consecutive repeats collapse into one step and
// each journey covers up to 24 hours. The result is a Sankey graph: the most common nodes of each
// step (the rest grouped as "Other"), the links between steps, where people stopped, and the most
// common complete paths.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { commonWhere, matcherSql, rangeOf } from './filters';
import { andAll, byText, DAY_MS, query } from './sqlutil';
import type { PathNode, PathsQuery, PathsResult } from './types';

export const OTHER_NODE = 'Other';
const JOURNEY_MS = DAY_MS;

/** Builds the Sankey graph from per-person paths (pure; exported for tests). */
export function pathGraph(paths: string[][], opts: { nodesPerStep: number; alignEnd?: boolean; depth: number }): Omit<PathsResult, 'tookMs'> {
  const depth = opts.depth;
  const offset = (p: string[]) => (opts.alignEnd ? depth - p.length : 0);
  // Top names per step.
  const perStep: Array<Map<string, number>> = Array.from({ length: depth }, () => new Map());
  for (const p of paths) p.forEach((name, i) => perStep[offset(p) + i]!.set(name, (perStep[offset(p) + i]!.get(name) ?? 0) + 1));
  const keep = perStep.map((m) => new Set([...m].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).slice(0, opts.nodesPerStep).map(([name]) => name)));
  const nodeName = (step: number, name: string) => (keep[step]!.has(name) ? name : OTHER_NODE);

  const nodes = new Map<string, PathNode>();
  const links = new Map<string, { source: string; target: string; count: number }>();
  const full = new Map<string, { path: string[]; count: number }>();
  for (const p of paths) {
    let prev: string | null = null;
    p.forEach((raw, i) => {
      const step = offset(p) + i;
      const name = nodeName(step, raw);
      const id = `${step}:${name}`;
      let node = nodes.get(id);
      if (!node) nodes.set(id, (node = { id, step, name, count: 0, dropOff: 0 }));
      node.count++;
      if (i === p.length - 1 && !opts.alignEnd) node.dropOff++;
      if (prev) {
        const key = `${prev}\u0001${id}`;
        const l = links.get(key);
        if (l) l.count++;
        else links.set(key, { source: prev, target: id, count: 1 });
      }
      prev = id;
    });
    const key = p.join('\u0001');
    const f = full.get(key);
    if (f) f.count++;
    else full.set(key, { path: p, count: 1 });
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => a.step - b.step || b.count - a.count || byText(a.name, b.name)),
    links: [...links.values()].sort((a, b) => b.count - a.count || byText(a.source, b.source) || byText(a.target, b.target)),
    topPaths: [...full]
      .sort(([ka, a], [kb, b]) => b.count - a.count || byText(ka, kb))
      .slice(0, 10)
      .map(([, f]) => f),
    people: paths.length,
  };
}

/** The node of an event: the page path for pageviews and screens, otherwise the event name. */
const nodeExpr = (a: string): SQL =>
  sql.raw(`(case when ${a}.name = '$pageview' then coalesce(${a}.page, '(unknown page)') when ${a}.name = '$screen' then 'screen ' || coalesce(${a}.page, '?') else ${a}.name end)`);

export async function runPaths(ctx: Pick<Ctx, 'db'>, q: PathsQuery, now = Date.now()): Promise<PathsResult> {
  const started = Date.now();
  const { from, to } = rangeOf(q, now);
  const depth = Math.min(Math.max(Math.trunc(q.depth ?? 5), 2), 10);
  const nodesPerStep = Math.min(Math.max(Math.trunc(q.nodesPerStep ?? 6), 2), 20);
  const include = q.include ?? 'all';
  const anchor = q.start?.event ? q.start : null;
  const end = !anchor && q.end?.event ? q.end : null;

  const kinds =
    include === 'pageviews' ? sql`e.name in ('$pageview', '$screen')` : include === 'events' ? sql`e.name not in ('$pageview', '$screen')` : sql`true`;
  const base = await commonWhere(ctx, 'e', q, from - (end ? JOURNEY_MS : 0), Math.min(to + (anchor ? JOURNEY_MS : 0), now + DAY_MS));
  const anchorMatch = anchor ? matcherSql('e', anchor) : end ? matcherSql('e', end) : kinds;
  const evWhere = andAll([...base, anchor || end ? sql`(${kinds} or ${anchorMatch})` : kinds]);
  const anchorWhere = andAll([...(await commonWhere(ctx, 'e', q, from, to)), anchorMatch]);
  const window = end
    ? sql`ev.ts <= a.t0 and ev.ts > a.t0 - interval '1 day'`
    : sql`ev.ts >= a.t0 and ev.ts < a.t0 + interval '1 day'`;
  const order = end ? sql`desc` : sql`asc`;

  const res = await query<{ path: string }>(
    ctx,
    sql`with a as (
          select e.person_id, ${end ? sql`max(e.ts)` : sql`min(e.ts)`} as t0 from analytics_events e where ${anchorWhere} group by e.person_id
        ), ev as (
          select e.person_id, e.ts, e.id, ${nodeExpr('e')} as node from analytics_events e where ${evWhere}
        ), seq as (
          select ev.person_id, ev.node, ev.ts, ev.id,
            lag(ev.node) over (partition by ev.person_id order by ev.ts ${order}, ev.id ${order}) as prev
          from ev join a on a.person_id = ev.person_id and ${window}
        ), steps as (
          select person_id, node, row_number() over (partition by person_id order by ts ${order}, id ${order}) as step
          from seq where prev is distinct from node
        )
        select string_agg(node, chr(1) order by step) as path from steps where step <= ${depth} group by person_id`,
  );
  const paths = res.map((r) => {
    const p = r.path.split('\u0001');
    return end ? p.reverse() : p;
  });
  return { ...pathGraph(paths, { nodesPerStep, depth, alignEnd: Boolean(end) }), tookMs: Date.now() - started };
}
