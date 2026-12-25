// Telemetry actions: query metrics, logs and spans, search logs and read or record change events.
import { and, desc, gte, inArray, sql } from 'drizzle-orm';
import { changeEvents } from '../../db/schema';
import { HttpError } from '../../lib/util';
import { QUERY_SOURCES, REDUCERS, reducePoints, type QuerySource, type Reducer } from '../../shared/query';
import { recordChangeEvents, type ChangeKind } from '../../telemetry/intake/changes';
import { searchLogs } from '../../telemetry/logs/query';
import { runTelemetryQuery } from '../../telemetry/query';
import { actorName } from './opsvorn';
import { ActionError, invalid, kvStrings, list, num, str, type ActionHandler } from './types';

const CHANGE_KINDS: ChangeKind[] = ['deployment', 'config', 'feature_flag', 'infrastructure', 'alert', 'custom'];

function windowMs(v: unknown, def: number): number {
  const minutes = num(v, 'Time window', def);
  if (minutes <= 0 || minutes > 7 * 24 * 60) throw invalid('The time window must be between 1 minute and 7 days');
  return minutes * 60_000;
}

const asQueryError = (err: unknown) => (err instanceof HttpError && err.statusCode < 500 ? invalid(err.message) : err);

const query: ActionHandler = async (inputs, ac) => {
  const source = (str(inputs.source) || 'metrics') as QuerySource;
  if (!QUERY_SOURCES.includes(source)) throw invalid(`Unknown source "${source}"`);
  const reducer = (str(inputs.reducer) || 'avg') as Reducer;
  if (!REDUCERS.includes(reducer)) throw invalid(`Unknown reducer "${reducer}"`);
  const q = str(inputs.query);
  if (!q && source === 'metrics') throw invalid('Query is required');
  const to = Date.now();
  const from = to - windowMs(inputs.windowMinutes, 15);
  let res;
  try {
    res = await runTelemetryQuery(ac.ctx, { source, query: q }, { from, to, maxPoints: 120 });
  } catch (err) {
    throw asQueryError(err);
  }
  const series = res.series.slice(0, 50).map((s) => ({ label: s.label, group: s.group, value: reducePoints(s.points, reducer) }));
  const all = res.series.flatMap((s) => s.points);
  const value = res.series.length === 1 ? series[0]!.value : reducePoints(all, reducer);
  for (const w of res.warnings) ac.log(w, 'warn');
  ac.log(`${reducer} over ${Math.round((to - from) / 60_000)} min: ${value ?? 'no data'}`);
  return { value, series, warnings: res.warnings };
};

const logsSearch: ActionHandler = async (inputs, ac) => {
  const to = Date.now();
  const from = to - windowMs(inputs.windowMinutes, 15);
  const limit = Math.min(Math.max(Math.round(num(inputs.limit, 'Lines', 50)), 1), 200);
  let res;
  try {
    res = await searchLogs(ac.ctx, { query: str(inputs.query) || null, from, to, limit, sort: 'desc' });
  } catch (err) {
    throw asQueryError(err);
  }
  const counts = new Map<string, number>();
  for (const l of res.logs) {
    const key = l.message.slice(0, 160);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([message, count]) => ({ message, count }));
  return {
    count: res.logs.length,
    logs: res.logs.map((l) => ({ timestamp: l.timestamp, status: l.status, service: l.service, host: l.host, message: l.message.slice(0, 1000), traceId: l.traceId })),
    top,
  };
};

const recent: ActionHandler = async (inputs, ac) => {
  const kinds = list(inputs.kinds).filter((k) => CHANGE_KINDS.includes(k as ChangeKind));
  const since = new Date(Date.now() - windowMs(inputs.windowMinutes, 180));
  const limit = Math.min(Math.max(Math.round(num(inputs.limit, 'Limit', 10)), 1), 100);
  const service = str(inputs.service);
  const rowsFound = await ac.ctx.db
    .select()
    .from(changeEvents)
    .where(and(gte(changeEvents.ts, since), kinds.length ? inArray(changeEvents.kind, kinds) : undefined, service ? sql`lower(${changeEvents.service}) = ${service.toLowerCase()}` : undefined))
    .orderBy(desc(changeEvents.ts))
    .limit(limit);
  return {
    count: rowsFound.length,
    changes: rowsFound.map((c) => ({ at: c.ts.toISOString(), kind: c.kind, title: c.title, service: c.service, env: c.env, version: c.version, author: c.author, url: c.url, source: c.source, tags: c.tags ?? {} })),
  };
};

const record: ActionHandler = async (inputs, ac) => {
  const kind = (str(inputs.kind) || 'custom') as ChangeKind;
  if (!CHANGE_KINDS.includes(kind)) throw invalid(`Unknown change kind "${kind}"`);
  const title = str(inputs.title);
  if (!title) throw invalid('Title is required');
  const n = await recordChangeEvents(ac.ctx, [
    {
      timestamp: Date.now(),
      kind,
      title: title.slice(0, 300),
      text: str(inputs.text),
      service: str(inputs.service) || null,
      tags: { ...kvStrings(inputs.tags), workflow: ac.run.workflowName },
      source: 'workflow',
      url: ac.run.url,
      author: actorName(ac),
      alertType: 'info',
      dedupKey: `wf:${ac.run.id}:${ac.path}`,
    },
  ]);
  if (!n) throw new ActionError('Change events are not being stored on this instance', false);
  return { recorded: true };
};

export const TELEMETRY_ACTIONS: Record<string, ActionHandler> = {
  'opsvorn.query': query,
  'opsvorn.logs.search': logsSearch,
  'opsvorn.changes.recent': recent,
  'opsvorn.changes.record': record,
};
