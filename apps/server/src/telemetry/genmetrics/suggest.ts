// Field suggestions for the editor's query box and group-by picker: the reserved fields, tags and
// attributes of the most recent events of a source, with their top values.
import { type SQL, sql } from 'drizzle-orm';
import type { GenMetricFieldsResult, GenMetricFieldSuggestion, GenMetricRumEvent, GenMetricSource } from '../../shared/genmetrics';
import { type MetricsDb, query } from '../metrics/db';

const SAMPLE = 500;
const MAX_FIELDS = 80;
const MAX_VALUES = 8;
const MAX_DEPTH = 4;
const VALUE_LENGTH = 80;
/** Look back this far first, then a day when the last hour is empty. */
const WINDOWS = [3_600_000, 86_400_000];

interface Stat {
  field: string;
  kind: GenMetricFieldSuggestion['kind'];
  present: number;
  numeric: boolean;
  values: Map<string, number>;
}

class Collector {
  readonly stats = new Map<string, Stat>();

  add(field: string, kind: Stat['kind'], v: unknown) {
    if (v === null || v === undefined || v === '') return;
    let st = this.stats.get(field);
    if (!st) this.stats.set(field, (st = { field, kind, present: 0, numeric: true, values: new Map() }));
    st.present++;
    if (Array.isArray(v) || typeof v === 'object') {
      st.numeric = false;
      return;
    }
    const isNum = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
    if (!isNum) st.numeric = false;
    const text = String(v).slice(0, VALUE_LENGTH);
    // Bound the value map: high-cardinality fields (ids, durations) only need a hint.
    if (st.values.has(text) || st.values.size < 200) st.values.set(text, (st.values.get(text) ?? 0) + 1);
  }

  attributes(obj: unknown, prefix: string, depth = 0) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (!k) continue;
      const path = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v) && depth < MAX_DEPTH) this.attributes(v, path, depth + 1);
      else this.add(`@${path}`, 'attribute', v);
    }
  }

  result(sampled: number, reserved: string[]): GenMetricFieldsResult {
    const order = new Map(reserved.map((f, i) => [f, i]));
    const fields = [...this.stats.values()]
      .sort((a, b) => {
        const ra = order.get(a.field);
        const rb = order.get(b.field);
        if (ra !== undefined || rb !== undefined) return (ra ?? Infinity) - (rb ?? Infinity);
        return b.present - a.present || a.field.localeCompare(b.field);
      })
      .slice(0, MAX_FIELDS)
      .map((st) => ({
        field: st.field,
        kind: st.kind,
        present: st.present,
        numeric: st.numeric,
        values: [...st.values]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, MAX_VALUES)
          .map(([value, count]) => ({ value, count })),
      }));
    return { sampled, fields };
  }
}

const LOG_RESERVED = ['service', 'status', 'host', 'source', 'env'];
const SPAN_RESERVED = ['service', 'resource', 'name', 'status', 'kind', 'env', 'host', 'version', 'http.status_code', 'peer.service'];
const RUM_RESERVED = ['app', 'service', 'env', 'version', 'view.name', 'name', 'kind', 'status', 'browser', 'os', 'device', 'country', 'host', 'path'];
const RUM_SESSION_RESERVED = ['app', 'service', 'env', 'version', 'browser', 'os', 'device', 'country'];

async function recent<T>(ctx: MetricsDb, build: (from: Date) => SQL, now: number): Promise<T[]> {
  for (const w of WINDOWS) {
    const rows = await query<T>(ctx, build(new Date(now - w)));
    if (rows.length) return rows;
  }
  return [];
}

/** Suggestions from the latest events of a source (RUM: of the chosen event type). */
export async function fieldSuggestions(ctx: MetricsDb, source: GenMetricSource, opts: { rumEvent?: GenMetricRumEvent | null; now?: number } = {}): Promise<GenMetricFieldsResult> {
  const now = opts.now ?? Date.now();
  const c = new Collector();
  if (source === 'logs') {
    type Row = { service: string | null; status: string; host: string | null; source: string | null; env: string | null; tags: Record<string, string> | null; attributes: unknown };
    const rows = await recent<Row>(
      ctx,
      (from) => sql`select service, status, host, source, env, tags, attributes from logs where ts >= ${from} order by ts desc limit ${SAMPLE}`,
      now,
    );
    for (const r of rows) {
      for (const f of LOG_RESERVED) c.add(f, 'reserved', r[f as keyof Row]);
      for (const [k, v] of Object.entries(r.tags ?? {})) c.add(LOG_RESERVED.includes(k) ? `tags.${k}` : k, 'tag', v);
      c.attributes(r.attributes, '');
    }
    return c.result(rows.length, LOG_RESERVED);
  }
  if (source === 'spans') {
    type Row = Record<string, unknown> & { attributes: unknown; resource_attributes: unknown };
    const rows = await recent<Row>(
      ctx,
      (from) => sql`select service, resource, name, status, kind, env, host, version, http_status as "http.status_code", peer_service as "peer.service",
          attributes, resource_attributes
        from spans where start_time >= ${from} order by start_time desc limit ${SAMPLE}`,
      now,
    );
    for (const r of rows) {
      for (const f of SPAN_RESERVED) c.add(f, 'reserved', r[f]);
      c.attributes(r.attributes, '');
      c.attributes(r.resource_attributes, '');
    }
    return c.result(rows.length, SPAN_RESERVED);
  }
  const event = opts.rumEvent ?? 'view';
  if (event === 'session') {
    type Row = Record<string, unknown>;
    const rows = await recent<Row>(
      ctx,
      (from) => sql`select coalesce(a.name, s.app_id::text) as app, coalesce(s.service, a.service) as service, s.env, s.version, s.browser, s.os, s.device, s.country
        from rum_sessions s join rum_apps a on a.id = s.app_id
        where s.started_at >= ${from} order by s.started_at desc limit ${SAMPLE}`,
      now,
    );
    for (const r of rows) for (const f of RUM_SESSION_RESERVED) c.add(f, 'reserved', r[f]);
    return c.result(rows.length, RUM_SESSION_RESERVED);
  }
  type Row = Record<string, unknown> & { attributes: unknown };
  const rows = await recent<Row>(
    ctx,
    (from) => sql`select coalesce(a.name, e.app_id::text) as app, coalesce(s.service, a.service) as service, e.env, e.version, e.route as "view.name",
        e.name, e.kind, e.status, e.browser, e.os, e.device, e.country, e.host, e.path, e.attributes
      from rum_events e
      join rum_apps a on a.id = e.app_id
      left join rum_sessions s on s.app_id = e.app_id and s.id = e.session_id
      where e.type = ${event} and e.ts >= ${from} order by e.ts desc limit ${SAMPLE}`,
    now,
  );
  for (const r of rows) {
    for (const f of RUM_RESERVED) c.add(f, 'reserved', r[f]);
    c.attributes(r.attributes, '');
  }
  return c.result(rows.length, RUM_RESERVED);
}
