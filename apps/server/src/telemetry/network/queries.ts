// Read side of network monitoring: flow top lists, series, address detail, the traffic map, DNS,
// exporters, traps and the overview. Flow queries read minute rows for short ranges and hourly
// rollups (plus the minute rows after the rollup marker) for long ones.
import { and, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { networkDevices, networkExporters, networkInterfaces, networkPathRuns, networkPathTests, networkTraps } from '../../db/schema';
import { notFound } from '../../lib/util';
import {
  COLLECTOR_LABELS,
  isPrivateIp,
  portName,
  protocolName,
  type CollectorStatus,
  type DnsResponse,
  type DnsServerRow,
  type EndpointKind,
  type ExporterInterface,
  type FlowEndpointRef,
  type FlowFacets,
  type FlowFilters,
  type FlowFormat,
  type FlowGroupBy,
  type FlowIpDetail,
  type FlowMetric,
  type FlowSeries,
  type FlowSeriesResponse,
  type FlowTopResponse,
  type FlowTopRow,
  type FlowTotals,
  type NetworkExporter,
  type NetworkMapEdge,
  type NetworkMapNode,
  type NetworkMapResponse,
  type NetworkSummary,
  type TrapListResponse,
  type TrapSeverity,
} from '../../shared/network';
import { num, query } from '../metrics/db';
import { networkCollector } from './collector';
import { listDevices } from './devices';
import { countEndpoints } from './endpoints';
import { networkEnricher } from './enrich';
import { normalizeIp } from './ip';
import { HOUR, rollupMarker } from './rollup';
import { effectiveCollectors, loadNetworkSettings, networkEnv } from './settings';
import { trapView } from './traps';

const MINUTE = 60_000;
const DAY = 86_400_000;

export interface FlowRange {
  from: number;
  to: number;
}

export interface FlowQuery extends FlowRange {
  filters?: FlowFilters;
}

// ---------------------------------------------------------------- sources

interface FlowSource {
  sql: SQL;
  resolution: 'minute' | 'hour' | 'mixed';
  /** Hourly rows may answer: series steps are at least an hour. */
  hourly: boolean;
}

const FLOW_COLS = sql.raw('ts, exporter, src_ip, dst_ip, protocol, port, src_name, src_kind, src_service, dst_name, dst_kind, dst_service, bytes, packets, flows');

/** Minute rows for short recent ranges; hourly rollups for long or old ones. */
async function flowSource(ctx: Ctx, range: FlowRange): Promise<FlowSource> {
  const { retention } = await loadNetworkSettings(ctx);
  const minuteFloor = Date.now() - Math.max(1, retention.flowsMinuteHours - 1) * HOUR;
  const hourly = range.to - range.from > 6 * HOUR || range.from < minuteFloor;
  const minute = (a: number, b: number) => sql`select ${FLOW_COLS} from network_flows where ts >= ${new Date(a)} and ts < ${new Date(b)}`;
  if (!hourly) return { sql: sql`(${minute(range.from, range.to)})`, resolution: 'minute', hourly };
  const marker = await rollupMarker(ctx);
  const hStart = Math.ceil(range.from / HOUR) * HOUR;
  const hEnd = Math.min(Math.floor(range.to / HOUR) * HOUR, marker ?? -Infinity);
  if (hEnd <= hStart) return { sql: sql`(${minute(range.from, range.to)})`, resolution: 'minute', hourly };
  const parts: SQL[] = [];
  if (range.from < hStart) parts.push(minute(range.from, hStart));
  parts.push(sql`select ${FLOW_COLS} from network_flows_hourly where ts >= ${new Date(hStart)} and ts < ${new Date(hEnd)}`);
  if (hEnd < range.to) parts.push(minute(hEnd, range.to));
  return { sql: sql`(${sql.join(parts, sql` union all `)})`, resolution: parts.length === 1 ? 'hour' : 'mixed', hourly };
}

/** Series step for a range: about 50–75 points, never finer than the rows answering. */
export function flowStepMs(rangeMs: number, hourly: boolean): number {
  let step: number;
  if (rangeMs <= HOUR) step = MINUTE;
  else if (rangeMs <= 6 * HOUR) step = 5 * MINUTE;
  else if (rangeMs <= 2 * DAY) step = HOUR;
  else if (rangeMs <= 14 * DAY) step = 6 * HOUR;
  else step = DAY;
  return hourly ? Math.max(step, HOUR) : step;
}

const DIRECTION_EXPR = `(case when f.src_kind = 'external' then (case when f.dst_kind = 'external' then 'external' else 'inbound' end) else (case when f.dst_kind = 'external' then 'outbound' else 'internal' end) end)`;
const DIRECTION = sql.raw(DIRECTION_EXPR);

const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
const ipOf = (ip: string) => normalizeIp(ip) ?? ip.trim();

function filterSql(f: FlowFilters = {}): SQL {
  const parts: SQL[] = [sql`true`];
  if (f.ip) parts.push(sql`(f.src_ip = ${ipOf(f.ip)} or f.dst_ip = ${ipOf(f.ip)})`);
  if (f.srcIp) parts.push(sql`f.src_ip = ${ipOf(f.srcIp)}`);
  if (f.dstIp) parts.push(sql`f.dst_ip = ${ipOf(f.dstIp)}`);
  if (f.port !== undefined) parts.push(sql`f.port = ${f.port}`);
  if (f.protocol !== undefined) parts.push(sql`f.protocol = ${f.protocol}`);
  if (f.exporter) parts.push(sql`f.exporter = ${ipOf(f.exporter)}`);
  if (f.service) parts.push(sql`(f.src_service = ${f.service} or f.dst_service = ${f.service})`);
  if (f.direction) parts.push(sql`${DIRECTION} = ${f.direction}`);
  if (f.q?.trim()) {
    const like = likeOf(f.q.trim());
    parts.push(
      sql`(f.src_ip ilike ${like} or f.dst_ip ilike ${like} or f.src_name ilike ${like} or f.dst_name ilike ${like} or f.src_service ilike ${like} or f.dst_service ilike ${like})`,
    );
  }
  return sql.join(parts, sql` and `);
}

// ---------------------------------------------------------------- grouping

interface GroupDef {
  cols: string;
  group: string;
  key: string;
}

const SRC_COLS = 'f.src_ip as src_ip, max(f.src_name) as src_name, max(f.src_kind) as src_kind, max(f.src_service) as src_service';
const DST_COLS = 'f.dst_ip as dst_ip, max(f.dst_name) as dst_name, max(f.dst_kind) as dst_kind, max(f.dst_service) as dst_service';

const GROUPS: Record<FlowGroupBy, GroupDef> = {
  src: { cols: SRC_COLS, group: 'f.src_ip', key: 'f.src_ip' },
  dst: { cols: DST_COLS, group: 'f.dst_ip', key: 'f.dst_ip' },
  conversation: {
    cols: `${SRC_COLS}, ${DST_COLS}, f.protocol as protocol, f.port as port`,
    group: 'f.src_ip, f.dst_ip, f.protocol, f.port',
    key: `f.src_ip || '|' || f.dst_ip || '|' || f.protocol || '|' || f.port`,
  },
  port: { cols: 'f.protocol as protocol, f.port as port', group: 'f.protocol, f.port', key: `f.protocol || '/' || f.port` },
  protocol: { cols: 'f.protocol as protocol', group: 'f.protocol', key: 'f.protocol::text' },
  exporter: { cols: 'f.exporter as exporter', group: 'f.exporter', key: 'f.exporter' },
  src_service: { cols: 'f.src_service as src_service', group: 'f.src_service', key: `coalesce(f.src_service, '')` },
  dst_service: { cols: 'f.dst_service as dst_service', group: 'f.dst_service', key: `coalesce(f.dst_service, '')` },
  service_pair: {
    cols: 'f.src_service as src_service, f.dst_service as dst_service',
    group: 'f.src_service, f.dst_service',
    key: `coalesce(f.src_service, '') || '|' || coalesce(f.dst_service, '')`,
  },
  direction: { cols: `${DIRECTION_EXPR} as direction`, group: DIRECTION_EXPR, key: DIRECTION_EXPR },
};

interface RawGroupRow {
  key: string;
  src_ip?: string;
  src_name?: string | null;
  src_kind?: string | null;
  src_service?: string | null;
  dst_ip?: string;
  dst_name?: string | null;
  dst_kind?: string | null;
  dst_service?: string | null;
  protocol?: number | string;
  port?: number | string;
  exporter?: string;
  direction?: string;
  bytes: unknown;
  packets: unknown;
  flows: unknown;
  total_bytes?: unknown;
  total_packets?: unknown;
  total_flows?: unknown;
}

const NO_SERVICE = '(no service)';

export function portGroupLabel(port: number, protocol: number): string {
  if (port < 0 || protocol < 0) return 'Other';
  if (port === 0) return protocolName(protocol);
  const name = portName(port);
  return `${port}/${protocolName(protocol)}${name ? ` (${name})` : ''}`;
}

function ref(ip: string, name: string | null | undefined, kind: string | null | undefined, service: string | null | undefined): FlowEndpointRef {
  if (ip === 'other') return { ip, name: 'Other', kind: (kind as EndpointKind) ?? null, service: null };
  return { ip, name: name ?? null, kind: (kind as EndpointKind) ?? null, service: service ?? null };
}

const refLabel = (r: FlowEndpointRef) => r.name ?? r.ip;

function toTopRow(groupBy: FlowGroupBy, r: RawGroupRow, totalBytes: number, seconds: number, exporterNames: Map<string, string>): FlowTopRow {
  const bytes = num(r.bytes);
  const row: FlowTopRow = {
    key: r.key,
    label: r.key,
    bytes,
    packets: num(r.packets),
    flows: num(r.flows),
    bps: seconds > 0 ? (bytes * 8) / seconds : 0,
    share: totalBytes > 0 ? bytes / totalBytes : 0,
  };
  const src = r.src_ip !== undefined ? ref(r.src_ip, r.src_name, r.src_kind, r.src_service) : undefined;
  const dst = r.dst_ip !== undefined ? ref(r.dst_ip, r.dst_name, r.dst_kind, r.dst_service) : undefined;
  if (src) row.src = src;
  if (dst) row.dst = dst;
  if (r.protocol !== undefined) row.protocol = num(r.protocol);
  if (r.port !== undefined) row.port = num(r.port);
  switch (groupBy) {
    case 'src':
      row.label = refLabel(src!);
      break;
    case 'dst':
      row.label = refLabel(dst!);
      break;
    case 'conversation':
      row.label = src!.ip === 'other' ? 'Other conversations' : `${refLabel(src!)} → ${refLabel(dst!)} · ${portGroupLabel(row.port!, row.protocol!)}`;
      break;
    case 'port':
      row.label = portGroupLabel(row.port!, row.protocol!);
      break;
    case 'protocol':
      row.label = row.protocol! < 0 ? 'Other' : protocolName(row.protocol!);
      break;
    case 'exporter':
      row.label = exporterNames.get(r.exporter!) ?? r.exporter!;
      break;
    case 'src_service':
      row.label = r.src_service ?? NO_SERVICE;
      break;
    case 'dst_service':
      row.label = r.dst_service ?? NO_SERVICE;
      break;
    case 'service_pair':
      row.label = `${r.src_service ?? NO_SERVICE} → ${r.dst_service ?? NO_SERVICE}`;
      break;
    case 'direction':
      row.label = r.direction ?? r.key;
      break;
  }
  return row;
}

async function exporterNameMap(ctx: Ctx): Promise<Map<string, string>> {
  const [exporters, devices] = await Promise.all([
    ctx.db.select({ ip: networkExporters.ip, name: networkExporters.name }).from(networkExporters),
    ctx.db.select({ host: networkDevices.host, name: networkDevices.name }).from(networkDevices),
  ]);
  const out = new Map<string, string>();
  for (const d of devices) {
    const ip = normalizeIp(d.host);
    if (ip) out.set(ip, d.name);
  }
  for (const e of exporters) if (e.name) out.set(e.ip, e.name);
  return out;
}

async function groupRows(ctx: Ctx, src: FlowSource, groupBy: FlowGroupBy, filters: FlowFilters | undefined, limit: number, extra: SQL = sql`true`): Promise<RawGroupRow[]> {
  const g = GROUPS[groupBy];
  return query<RawGroupRow>(
    ctx,
    sql`select ${sql.raw(g.key)} as key, ${sql.raw(g.cols)},
      sum(f.bytes) as bytes, sum(f.packets) as packets, sum(f.flows) as flows,
      sum(sum(f.bytes)) over () as total_bytes, sum(sum(f.packets)) over () as total_packets, sum(sum(f.flows)) over () as total_flows
    from ${src.sql} f
    where ${filterSql(filters)} and ${extra}
    group by ${sql.raw(g.group)}
    order by sum(f.bytes) desc
    limit ${limit}`,
  );
}

async function flowTotals(ctx: Ctx, src: FlowSource, filters: FlowFilters | undefined, seconds: number): Promise<FlowTotals & { exporters: number }> {
  const [r] = await query<{ bytes: unknown; packets: unknown; flows: unknown; exporters: unknown }>(
    ctx,
    sql`select coalesce(sum(f.bytes), 0) as bytes, coalesce(sum(f.packets), 0) as packets, coalesce(sum(f.flows), 0) as flows, count(distinct f.exporter) as exporters
    from ${src.sql} f where ${filterSql(filters)}`,
  );
  const bytes = num(r?.bytes);
  return { bytes, packets: num(r?.packets), flows: num(r?.flows), bps: seconds > 0 ? (bytes * 8) / seconds : 0, exporters: num(r?.exporters) };
}

export async function topFlows(ctx: Ctx, q: FlowQuery & { groupBy: FlowGroupBy; limit?: number }): Promise<FlowTopResponse> {
  const src = await flowSource(ctx, q);
  const seconds = (q.to - q.from) / 1000;
  const [raw, names] = await Promise.all([groupRows(ctx, src, q.groupBy, q.filters, q.limit ?? 25), q.groupBy === 'exporter' ? exporterNameMap(ctx) : new Map<string, string>()]);
  let total: FlowTotals;
  if (raw.length) {
    const bytes = num(raw[0]!.total_bytes);
    total = { bytes, packets: num(raw[0]!.total_packets), flows: num(raw[0]!.total_flows), bps: seconds > 0 ? (bytes * 8) / seconds : 0 };
  } else total = { bytes: 0, packets: 0, flows: 0, bps: 0 };
  return {
    groupBy: q.groupBy,
    from: new Date(q.from).toISOString(),
    to: new Date(q.to).toISOString(),
    rows: raw.map((r) => toTopRow(q.groupBy, r, total.bytes, seconds, names)),
    total,
    resolution: src.resolution,
  };
}

const metricValue = (metric: FlowMetric, bytes: number, packets: number, flows: number, stepSeconds: number) => {
  switch (metric) {
    case 'bps':
      return (bytes * 8) / stepSeconds;
    case 'pps':
      return packets / stepSeconds;
    case 'bytes':
      return bytes;
    case 'packets':
      return packets;
    case 'flows':
      return flows;
  }
};

/**
 * A minute is written at the first flush after it closes (every 10 s) and exporters batch their
 * datagrams, so the newest step waits this long instead of being drawn as a dip.
 */
const SETTLE_MS = 20_000;

/** Complete, settled steps of a range (partial first and last steps are left out). */
function steps(range: FlowRange, step: number): number[] {
  const end = Math.min(range.to, Date.now() - SETTLE_MS);
  const out: number[] = [];
  for (let t = Math.ceil(range.from / step) * step; t + step <= end; t += step) out.push(t);
  if (!out.length) out.push(Math.floor(range.from / step) * step);
  return out;
}

const bucketSql = (step: number) => sql`(floor(extract(epoch from f.ts) * 1000 / ${step}) * ${step})::float8`;

/** Per-step totals of the filtered flows (one series, keyed `total`). */
async function totalSeries(ctx: Ctx, src: FlowSource, range: FlowRange, filters: FlowFilters | undefined, step: number, metric: FlowMetric): Promise<[number, number][]> {
  const rows = await query<{ t: unknown; bytes: unknown; packets: unknown; flows: unknown }>(
    ctx,
    sql`select ${bucketSql(step)} as t, sum(f.bytes) as bytes, sum(f.packets) as packets, sum(f.flows) as flows
    from ${src.sql} f where ${filterSql(filters)} group by 1`,
  );
  const byT = new Map(rows.map((r) => [num(r.t), r]));
  return steps(range, step).map((t) => {
    const r = byT.get(t);
    return [t, r ? metricValue(metric, num(r.bytes), num(r.packets), num(r.flows), step / 1000) : 0];
  });
}

export async function flowSeries(ctx: Ctx, q: FlowQuery & { groupBy: FlowGroupBy; metric?: FlowMetric; limit?: number }): Promise<FlowSeriesResponse> {
  const metric = q.metric ?? 'bps';
  const src = await flowSource(ctx, q);
  const step = flowStepMs(q.to - q.from, src.hourly);
  const top = await topFlows(ctx, { ...q, limit: Math.min(q.limit ?? 8, 20) });
  const keys = top.rows.map((r) => r.key);
  const series: FlowSeries[] = [];
  const total = await totalSeries(ctx, src, q, q.filters, step, metric);
  if (keys.length) {
    const g = GROUPS[q.groupBy];
    const rows = await query<{ t: unknown; key: string; bytes: unknown; packets: unknown; flows: unknown }>(
      ctx,
      sql`select ${bucketSql(step)} as t, ${sql.raw(g.key)} as key, sum(f.bytes) as bytes, sum(f.packets) as packets, sum(f.flows) as flows
      from ${src.sql} f
      where ${filterSql(q.filters)} and ${sql.raw(g.key)} in (${sql.join(
        keys.map((k) => sql`${k}`),
        sql`, `,
      )})
      group by 1, 2`,
    );
    const byKey = new Map<string, Map<number, number>>();
    for (const r of rows) {
      let m = byKey.get(r.key);
      if (!m) byKey.set(r.key, (m = new Map()));
      m.set(num(r.t), metricValue(metric, num(r.bytes), num(r.packets), num(r.flows), step / 1000));
    }
    for (const row of top.rows) {
      const m = byKey.get(row.key);
      series.push({ key: row.key, label: row.label, points: total.map(([t]) => [t, m?.get(t) ?? 0]) });
    }
    // Everything outside the top groups.
    const other = total.map(([t, v], i) => [t, Math.max(0, v - series.reduce((s, x) => s + x.points[i]![1], 0))] as [number, number]);
    if (other.some(([, v]) => v > 1e-9)) series.push({ key: '__other__', label: 'Everything else', points: other });
  }
  return { groupBy: q.groupBy, metric, stepMs: step, from: new Date(q.from).toISOString(), to: new Date(q.to).toISOString(), series };
}

// ---------------------------------------------------------------- facets, address detail

export async function flowFacets(ctx: Ctx, range: FlowRange): Promise<FlowFacets> {
  const src = await flowSource(ctx, range);
  const [names, exporters, services, protocols, ports] = await Promise.all([
    exporterNameMap(ctx),
    query<{ exporter: string }>(ctx, sql`select distinct f.exporter as exporter from ${src.sql} f order by 1 limit 200`),
    query<{ s: string }>(
      ctx,
      sql`select s from (select f.src_service as s from ${src.sql} f union select f.dst_service from ${src.sql} f) x where s is not null order by 1 limit 500`,
    ),
    query<{ protocol: unknown; bytes: unknown }>(
      ctx,
      sql`select f.protocol as protocol, sum(f.bytes) as bytes from ${src.sql} f where f.protocol >= 0 group by 1 order by 2 desc limit 20`,
    ),
    query<{ protocol: unknown; port: unknown; bytes: unknown }>(
      ctx,
      sql`select f.protocol as protocol, f.port as port, sum(f.bytes) as bytes from ${src.sql} f where f.port > 0 group by 1, 2 order by 3 desc limit 40`,
    ),
  ]);
  return {
    exporters: exporters.map((e) => ({ ip: e.exporter, name: names.get(e.exporter) ?? null })),
    services: services.map((s) => s.s),
    protocols: protocols.map((p) => ({ protocol: num(p.protocol), label: protocolName(num(p.protocol)), bytes: num(p.bytes) })),
    ports: ports.map((p) => ({ port: num(p.port), protocol: num(p.protocol), label: portGroupLabel(num(p.port), num(p.protocol)), bytes: num(p.bytes) })),
  };
}

export async function flowIpDetail(ctx: Ctx, rawIp: string, range: FlowRange): Promise<FlowIpDetail> {
  const ip = normalizeIp(rawIp);
  if (!ip) throw notFound('Address');
  const enricher = networkEnricher(ctx);
  await enricher.ensure();
  const src = await flowSource(ctx, range);
  const seconds = (range.to - range.from) / 1000;
  const step = flowStepMs(range.to - range.from, src.hourly);
  const [totals, peers, ports, series, device] = await Promise.all([
    query<{ dir: string; bytes: unknown; packets: unknown; flows: unknown }>(
      ctx,
      sql`select case when f.src_ip = ${ip} then 'sent' else 'received' end as dir, sum(f.bytes) as bytes, sum(f.packets) as packets, sum(f.flows) as flows
      from ${src.sql} f where f.src_ip = ${ip} or f.dst_ip = ${ip} group by 1`,
    ),
    query<{ peer: string; name: string | null; kind: string | null; service: string | null; sent: unknown; received: unknown; ports: unknown }>(
      ctx,
      sql`select case when f.src_ip = ${ip} then f.dst_ip else f.src_ip end as peer,
        max(case when f.src_ip = ${ip} then f.dst_name else f.src_name end) as name,
        max(case when f.src_ip = ${ip} then f.dst_kind else f.src_kind end) as kind,
        max(case when f.src_ip = ${ip} then f.dst_service else f.src_service end) as service,
        sum(case when f.src_ip = ${ip} then f.bytes else 0 end) as sent,
        sum(case when f.src_ip = ${ip} then 0 else f.bytes end) as received,
        (array_agg(distinct f.port))[1:12] as ports
      from ${src.sql} f where (f.src_ip = ${ip} or f.dst_ip = ${ip}) and f.src_ip <> 'other'
      group by 1 order by sum(f.bytes) desc limit 50`,
    ),
    query<{ protocol: unknown; port: unknown; bytes: unknown }>(
      ctx,
      sql`select f.protocol as protocol, f.port as port, sum(f.bytes) as bytes from ${src.sql} f
      where f.src_ip = ${ip} or f.dst_ip = ${ip} group by 1, 2 order by 3 desc limit 20`,
    ),
    query<{ t: unknown; sent: unknown; received: unknown }>(
      ctx,
      sql`select ${bucketSql(step)} as t, sum(case when f.src_ip = ${ip} then f.bytes else 0 end) as sent, sum(case when f.src_ip = ${ip} then 0 else f.bytes end) as received
      from ${src.sql} f where f.src_ip = ${ip} or f.dst_ip = ${ip} group by 1`,
    ),
    ctx.db.select({ id: networkDevices.id, name: networkDevices.name, host: networkDevices.host }).from(networkDevices),
  ]);
  const tot = (dir: string): FlowTotals => {
    const r = totals.find((x) => x.dir === dir);
    const bytes = num(r?.bytes);
    return { bytes, packets: num(r?.packets), flows: num(r?.flows), bps: seconds > 0 ? (bytes * 8) / seconds : 0 };
  };
  const info = enricher.lookup(ip);
  const dev = device.find((d) => normalizeIp(d.host) === ip) ?? null;
  const byT = new Map(series.map((r) => [num(r.t), r]));
  const stepSeconds = step / 1000;
  const points = steps(range, step);
  return {
    endpoint: {
      ip,
      name: info.name,
      kind: info.kind,
      service: info.service,
      private: isPrivateIp(ip),
      hostname: enricher.hostname(ip),
      device: dev ? { id: dev.id, name: dev.name } : null,
    },
    from: new Date(range.from).toISOString(),
    to: new Date(range.to).toISOString(),
    sent: tot('sent'),
    received: tot('received'),
    peers: peers.map((p) => {
      const current = enricher.lookup(p.peer);
      return {
        ip: p.peer,
        name: current.name ?? p.name,
        kind: (current.name ? current.kind : (p.kind as EndpointKind)) ?? null,
        service: current.service ?? p.service,
        sent: num(p.sent),
        received: num(p.received),
        ports: (Array.isArray(p.ports) ? (p.ports as unknown[]).map(num) : []).filter((n) => n >= 0).sort((a, b) => a - b),
      };
    }),
    ports: ports.map((p) => ({ port: num(p.port), protocol: num(p.protocol), label: portGroupLabel(num(p.port), num(p.protocol)), bytes: num(p.bytes) })),
    series: {
      stepMs: step,
      sent: points.map((t) => [t, (num(byT.get(t)?.sent) * 8) / stepSeconds] as [number, number]),
      received: points.map((t) => [t, (num(byT.get(t)?.received) * 8) / stepSeconds] as [number, number]),
    },
  };
}

// ---------------------------------------------------------------- map

const MAP_NODE_SQL: Record<NetworkMapResponse['level'], (side: 'src' | 'dst') => string> = {
  service: (s) => `coalesce(f.${s}_service, case when f.${s}_kind = 'external' then '(external)' else '(unlabeled)' end)`,
  host: (s) => `coalesce(f.${s}_name, f.${s}_ip)`,
  ip: (s) => `f.${s}_ip`,
};

/** Who talks to whom: services, named hosts or addresses, with the largest edges first. */
export async function networkMap(ctx: Ctx, q: FlowQuery & { level?: NetworkMapResponse['level']; limit?: number }): Promise<NetworkMapResponse> {
  const level = q.level ?? 'service';
  const limit = Math.min(q.limit ?? 120, 500);
  const src = await flowSource(ctx, q);
  const seconds = (q.to - q.from) / 1000;
  const a = MAP_NODE_SQL[level]('src');
  const b = MAP_NODE_SQL[level]('dst');
  const rows = await query<{
    source: string;
    target: string;
    src_kind: string | null;
    dst_kind: string | null;
    src_service: string | null;
    dst_service: string | null;
    bytes: unknown;
    packets: unknown;
    ports: unknown;
  }>(
    ctx,
    sql`select ${sql.raw(a)} as source, ${sql.raw(b)} as target,
      max(f.src_kind) as src_kind, max(f.dst_kind) as dst_kind, max(f.src_service) as src_service, max(f.dst_service) as dst_service,
      sum(f.bytes) as bytes, sum(f.packets) as packets, (array_agg(distinct f.port))[1:8] as ports
    from ${src.sql} f
    where ${filterSql(q.filters)} and f.src_ip <> 'other' and ${sql.raw(a)} <> ${sql.raw(b)}
    group by 1, 2 order by sum(f.bytes) desc limit ${limit}`,
  );
  const nodes = new Map<string, NetworkMapNode>();
  const node = (id: string, kind: string | null, service: string | null): NetworkMapNode => {
    let n = nodes.get(id);
    if (!n) {
      let nodeKind: NetworkMapNode['kind'];
      if (level === 'service') nodeKind = id === '(external)' ? 'external' : id === '(unlabeled)' ? 'other' : 'service';
      else nodeKind = (kind as EndpointKind) ?? 'other';
      n = { id, label: id, kind: nodeKind, service: level === 'service' ? (nodeKind === 'service' ? id : null) : service, bytesIn: 0, bytesOut: 0 };
      nodes.set(id, n);
    }
    return n;
  };
  const edges: NetworkMapEdge[] = rows.map((r) => {
    const bytes = num(r.bytes);
    node(r.source, r.src_kind, r.src_service).bytesOut += bytes;
    node(r.target, r.dst_kind, r.dst_service).bytesIn += bytes;
    return {
      source: r.source,
      target: r.target,
      bytes,
      packets: num(r.packets),
      bps: seconds > 0 ? (bytes * 8) / seconds : 0,
      ports: (Array.isArray(r.ports) ? (r.ports as unknown[]).map(num) : []).filter((p) => p >= 0).sort((x, y) => x - y),
    };
  });
  if (level === 'ip') {
    const enricher = networkEnricher(ctx);
    for (const n of nodes.values()) {
      const info = enricher.lookup(n.id);
      if (info.name) n.label = info.name;
    }
  }
  return { level, from: new Date(q.from).toISOString(), to: new Date(q.to).toISOString(), nodes: [...nodes.values()], edges };
}

// ---------------------------------------------------------------- DNS

/**
 * DNS traffic (port 53). A conversation row does not say which side is the server: the side that
 * answers more peers wins, then the side that sent more bytes (answers are larger than questions).
 */
export async function dnsOverview(ctx: Ctx, range: FlowRange, limit = 25): Promise<DnsResponse> {
  const src = await flowSource(ctx, range);
  const rows = await query<{
    src_ip: string;
    dst_ip: string;
    src_name: string | null;
    src_kind: string | null;
    src_service: string | null;
    dst_name: string | null;
    dst_kind: string | null;
    dst_service: string | null;
    bytes: unknown;
    packets: unknown;
    flows: unknown;
  }>(
    ctx,
    sql`select f.src_ip as src_ip, f.dst_ip as dst_ip, max(f.src_name) as src_name, max(f.src_kind) as src_kind, max(f.src_service) as src_service,
      max(f.dst_name) as dst_name, max(f.dst_kind) as dst_kind, max(f.dst_service) as dst_service,
      sum(f.bytes) as bytes, sum(f.packets) as packets, sum(f.flows) as flows
    from ${src.sql} f where f.port = 53 and f.protocol in (6, 17) and f.src_ip <> 'other'
    group by 1, 2 order by sum(f.bytes) desc limit 5000`,
  );
  const peers = new Map<string, Set<string>>();
  const refs = new Map<string, FlowEndpointRef>();
  for (const r of rows) {
    refs.set(r.src_ip, ref(r.src_ip, r.src_name, r.src_kind, r.src_service));
    refs.set(r.dst_ip, ref(r.dst_ip, r.dst_name, r.dst_kind, r.dst_service));
    if (!peers.has(r.src_ip)) peers.set(r.src_ip, new Set());
    if (!peers.has(r.dst_ip)) peers.set(r.dst_ip, new Set());
    peers.get(r.src_ip)!.add(r.dst_ip);
    peers.get(r.dst_ip)!.add(r.src_ip);
  }
  const pairBytes = new Map<string, number>();
  for (const r of rows) pairBytes.set(`${r.src_ip}>${r.dst_ip}`, num(r.bytes));
  const servers = new Map<string, DnsServerRow & { clientSet: Set<string> }>();
  const clients = new Map<string, FlowEndpointRef & { serverSet: Set<string>; packets: number }>();
  for (const r of rows) {
    const da = peers.get(r.src_ip)!.size;
    const db = peers.get(r.dst_ip)!.size;
    let server: string;
    if (da !== db) server = da > db ? r.src_ip : r.dst_ip;
    else {
      const forward = num(r.bytes);
      const back = pairBytes.get(`${r.dst_ip}>${r.src_ip}`) ?? 0;
      // With one direction only, assume it carries the questions (client to server).
      server = back > 0 && forward > back ? r.src_ip : r.dst_ip;
    }
    const client = server === r.src_ip ? r.dst_ip : r.src_ip;
    let s = servers.get(server);
    if (!s) servers.set(server, (s = { ...refs.get(server)!, clients: 0, bytes: 0, packets: 0, flows: 0, clientSet: new Set() }));
    s.clientSet.add(client);
    s.bytes += num(r.bytes);
    s.packets += num(r.packets);
    s.flows += num(r.flows);
    let c = clients.get(client);
    if (!c) clients.set(client, (c = { ...refs.get(client)!, serverSet: new Set(), packets: 0 }));
    c.serverSet.add(server);
    c.packets += num(r.packets);
  }
  return {
    from: new Date(range.from).toISOString(),
    to: new Date(range.to).toISOString(),
    servers: [...servers.values()]
      .sort((x, y) => y.bytes - x.bytes)
      .slice(0, limit)
      .map(({ clientSet, ...s }) => ({ ...s, clients: clientSet.size })),
    clients: [...clients.values()]
      .sort((x, y) => y.packets - x.packets)
      .slice(0, limit)
      .map(({ serverSet, ...c }) => ({ ...c, servers: serverSet.size })),
  };
}

// ---------------------------------------------------------------- exporters

export async function listExporters(ctx: Ctx, now = Date.now()): Promise<NetworkExporter[]> {
  const [rows, devices, ifFlows] = await Promise.all([
    ctx.db.select().from(networkExporters).orderBy(desc(networkExporters.lastSeenAt)),
    ctx.db.select({ id: networkDevices.id, name: networkDevices.name, host: networkDevices.host }).from(networkDevices),
    query<{ exporter: string; if_index: unknown; direction: string; bytes: unknown }>(
      ctx,
      sql`select exporter, if_index, direction, sum(bytes) as bytes from network_flow_interfaces where ts >= ${new Date(now - HOUR)} group by 1, 2, 3`,
    ),
  ]);
  const deviceByIp = new Map<string, { id: string; name: string }>();
  for (const d of devices) {
    const ip = normalizeIp(d.host);
    if (ip) deviceByIp.set(ip, d);
  }
  const deviceIds = [...new Set(rows.map((r) => deviceByIp.get(r.ip)?.id).filter((id): id is string => !!id))];
  const deviceIfaces = deviceIds.length
    ? await ctx.db
        .select({ deviceId: networkInterfaces.deviceId, ifIndex: networkInterfaces.ifIndex, name: networkInterfaces.name, speedBps: networkInterfaces.speedBps })
        .from(networkInterfaces)
        .where(inArray(networkInterfaces.deviceId, deviceIds))
    : [];
  return rows.map((r) => {
    const device = deviceByIp.get(r.ip) ?? null;
    const ifaces = new Map<number, ExporterInterface & { flowInBytes: number; flowOutBytes: number }>();
    const get = (ifIndex: number) => {
      let i = ifaces.get(ifIndex);
      if (!i) ifaces.set(ifIndex, (i = { ifIndex, flowInBytes: 0, flowOutBytes: 0 }));
      return i;
    };
    for (const [k, v] of Object.entries(r.interfaces ?? {})) Object.assign(get(Number(k)), v, { ifIndex: Number(k) });
    for (const f of ifFlows) {
      if (f.exporter !== r.ip) continue;
      const i = get(num(f.if_index));
      if (f.direction === 'in') i.flowInBytes += num(f.bytes);
      else i.flowOutBytes += num(f.bytes);
    }
    if (device) {
      for (const di of deviceIfaces) {
        if (di.deviceId !== device.id || !ifaces.has(di.ifIndex)) continue;
        const i = ifaces.get(di.ifIndex)!;
        i.name ??= di.name;
        i.speedBps ??= di.speedBps;
      }
    }
    const interfaces = [...ifaces.values()].map(({ counters: _counters, ...i }) => i).sort((x, y) => y.flowInBytes + y.flowOutBytes - (x.flowInBytes + x.flowOutBytes) || x.ifIndex - y.ifIndex);
    return {
      ip: r.ip,
      name: r.name ?? device?.name ?? null,
      formats: (r.formats ?? []) as FlowFormat[],
      samplingRate: r.samplingRate,
      datagrams: r.datagrams,
      flows: r.flows,
      deviceId: device?.id ?? null,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      interfaces,
    };
  });
}

export async function renameExporter(ctx: Ctx, rawIp: string, name: string | null): Promise<NetworkExporter> {
  const ip = normalizeIp(rawIp) ?? rawIp;
  const [row] = await ctx.db.update(networkExporters).set({ name }).where(eq(networkExporters.ip, ip)).returning({ ip: networkExporters.ip });
  if (!row) throw notFound('Exporter');
  return (await listExporters(ctx)).find((e) => e.ip === ip)!;
}

// ---------------------------------------------------------------- traps

export interface TrapQuery extends FlowRange {
  severity?: TrapSeverity[];
  deviceId?: string;
  sourceIp?: string;
  q?: string;
  limit?: number;
}

const HISTOGRAM_STEPS = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, DAY];

export async function listTraps(ctx: Ctx, q: TrapQuery): Promise<TrapListResponse> {
  const base: SQL[] = [gte(networkTraps.receivedAt, new Date(q.from)), sql`${networkTraps.receivedAt} < ${new Date(q.to)}`];
  if (q.deviceId) base.push(eq(networkTraps.deviceId, q.deviceId));
  if (q.sourceIp) base.push(eq(networkTraps.sourceIp, ipOf(q.sourceIp)));
  if (q.q?.trim()) {
    const like = likeOf(q.q.trim());
    base.push(
      sql`(${networkTraps.trapName} ilike ${like} or ${networkTraps.summary} ilike ${like} or ${networkTraps.sourceName} ilike ${like} or ${networkTraps.sourceIp} ilike ${like} or ${networkTraps.trapOid} ilike ${like})`,
    );
  }
  const all = [...base];
  if (q.severity?.length) all.push(inArray(networkTraps.severity, q.severity));
  const step = HISTOGRAM_STEPS.find((s) => (q.to - q.from) / s <= 90) ?? DAY;
  const [traps, bySev, hist, names] = await Promise.all([
    ctx.db
      .select()
      .from(networkTraps)
      .where(and(...all))
      .orderBy(desc(networkTraps.receivedAt), desc(networkTraps.id))
      .limit(Math.min(q.limit ?? 200, 1000)),
    ctx.db
      .select({ severity: networkTraps.severity, n: sql<number>`count(*)::int` })
      .from(networkTraps)
      .where(and(...base))
      .groupBy(networkTraps.severity),
    ctx.db
      .select({
        t: sql<number>`(floor(extract(epoch from ${networkTraps.receivedAt}) * 1000 / ${step}) * ${step})::float8`,
        severity: networkTraps.severity,
        n: sql<number>`count(*)::int`,
      })
      .from(networkTraps)
      .where(and(...all))
      .groupBy(sql`1`, networkTraps.severity),
    ctx.db
      .select({ name: networkTraps.trapName, n: sql<number>`count(*)::int` })
      .from(networkTraps)
      .where(and(...all))
      .groupBy(networkTraps.trapName)
      .orderBy(sql`count(*) desc`)
      .limit(8),
  ]);
  const bySeverity: Record<TrapSeverity, number> = { critical: 0, warning: 0, info: 0, ok: 0 };
  for (const r of bySev) if (r.severity in bySeverity) bySeverity[r.severity as TrapSeverity] = num(r.n);
  const buckets = new Map<number, TrapListResponse['histogram'][number]>();
  for (let t = Math.floor(q.from / step) * step; t < q.to; t += step) buckets.set(t, { t, critical: 0, warning: 0, info: 0, ok: 0 });
  for (const r of hist) {
    const b = buckets.get(num(r.t));
    if (b && r.severity in bySeverity) b[r.severity as TrapSeverity] += num(r.n);
  }
  const total = q.severity?.length ? q.severity.reduce((s, sev) => s + (bySeverity[sev] ?? 0), 0) : Object.values(bySeverity).reduce((a, b) => a + b, 0);
  return {
    traps: traps.map(trapView),
    total,
    bySeverity,
    histogram: [...buckets.values()],
    stepMs: step,
    topNames: names.map((n) => ({ name: n.name, count: num(n.n) })),
  };
}

// ---------------------------------------------------------------- collectors & summary

/** Collector configuration from the settings, with live socket state from this instance. */
export async function collectorStatus(ctx: Ctx): Promise<CollectorStatus[]> {
  const settings = await loadNetworkSettings(ctx);
  const live = new Map(networkCollector(ctx).status().map((s) => [s.kind, s]));
  return effectiveCollectors(settings, networkEnv()).map((c) => {
    const s = live.get(c.kind);
    return {
      kind: c.kind,
      label: COLLECTOR_LABELS[c.kind],
      enabled: c.enabled,
      port: c.port,
      source: c.source,
      boundPort: c.enabled ? (s?.boundPort ?? null) : null,
      listening: c.enabled && !!s?.listening,
      error: c.enabled ? (s?.error ?? null) : null,
      datagrams: s?.datagrams ?? 0,
      dropped: s?.dropped ?? 0,
      lastDatagramAt: s?.lastDatagramAt ?? null,
    };
  });
}

/** Addresses by bytes sent plus received. */
async function topEndpoints(ctx: Ctx, src: FlowSource, range: FlowRange, totalBytes: number, limit: number): Promise<FlowTopRow[]> {
  const seconds = (range.to - range.from) / 1000;
  const rows = await query<{ ip: string; name: string | null; kind: string | null; service: string | null; bytes: unknown; packets: unknown; flows: unknown }>(
    ctx,
    sql`select ip, max(name) as name, max(kind) as kind, max(service) as service, sum(bytes) as bytes, sum(packets) as packets, sum(flows) as flows from (
      select f.src_ip as ip, f.src_name as name, f.src_kind as kind, f.src_service as service, f.bytes, f.packets, f.flows from ${src.sql} f
      union all
      select f.dst_ip, f.dst_name, f.dst_kind, f.dst_service, f.bytes, f.packets, f.flows from ${src.sql} f
    ) e where ip <> 'other' group by ip order by sum(bytes) desc limit ${limit}`,
  );
  return rows.map((r) => {
    const bytes = num(r.bytes);
    const endpoint = ref(r.ip, r.name, r.kind, r.service);
    return {
      key: r.ip,
      label: refLabel(endpoint),
      src: endpoint,
      bytes,
      packets: num(r.packets),
      flows: num(r.flows),
      bps: seconds > 0 ? (bytes * 8) / seconds : 0,
      share: totalBytes > 0 ? Math.min(1, bytes / totalBytes) : 0,
    };
  });
}

export async function networkSummary(ctx: Ctx, range: FlowRange): Promise<NetworkSummary> {
  const src = await flowSource(ctx, range);
  const seconds = (range.to - range.from) / 1000;
  const step = flowStepMs(range.to - range.from, src.hourly);
  const since24h = new Date(Date.now() - DAY);
  const [collectors, totals, series, ports, pairs, devices, trapStats, recentTraps, paths, changed, endpoints, dns] = await Promise.all([
    collectorStatus(ctx),
    flowTotals(ctx, src, undefined, seconds),
    totalSeries(ctx, src, range, undefined, step, 'bps'),
    groupRows(ctx, src, 'port', undefined, 8),
    groupRows(ctx, src, 'service_pair', undefined, 8, sql`(f.src_service is not null or f.dst_service is not null)`),
    listDevices(ctx),
    ctx.db
      .select({ severity: networkTraps.severity, n: sql<number>`count(*)::int` })
      .from(networkTraps)
      .where(and(gte(networkTraps.receivedAt, new Date(range.from)), sql`${networkTraps.receivedAt} < ${new Date(range.to)}`))
      .groupBy(networkTraps.severity),
    ctx.db
      .select()
      .from(networkTraps)
      .where(and(gte(networkTraps.receivedAt, new Date(range.from)), sql`${networkTraps.receivedAt} < ${new Date(range.to)}`))
      .orderBy(desc(networkTraps.receivedAt), desc(networkTraps.id))
      .limit(6),
    ctx.db.select({ status: networkPathTests.status, n: sql<number>`count(*)::int` }).from(networkPathTests).groupBy(networkPathTests.status),
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(networkPathRuns)
      .where(and(eq(networkPathRuns.changed, true), gte(networkPathRuns.ts, since24h))),
    countEndpoints(ctx),
    dnsOverview(ctx, range, 5),
  ]);
  const talkers = await topEndpoints(ctx, src, range, totals.bytes, 8);
  const noNames = new Map<string, string>();
  const deviceCounts = { total: devices.length, up: 0, warning: 0, down: 0, pending: 0, paused: 0, interfacesDown: 0 };
  for (const d of devices) {
    deviceCounts[d.status]++;
    if (d.enabled) deviceCounts.interfacesDown += d.interfaceCounts.down;
  }
  const severityCount = (s: string) => num(trapStats.find((r) => r.severity === s)?.n);
  const pathCount = (s: string) => num(paths.find((r) => r.status === s)?.n);
  const rank = { down: 0, warning: 1 } as Record<string, number>;
  return {
    from: new Date(range.from).toISOString(),
    to: new Date(range.to).toISOString(),
    collectors,
    traffic: { bytes: totals.bytes, packets: totals.packets, flows: totals.flows, bps: totals.bps, exporters: totals.exporters, series, stepMs: step },
    topTalkers: talkers,
    topPorts: ports.map((r) => toTopRow('port', r, totals.bytes, seconds, noNames)),
    topServicePairs: pairs.map((r) => toTopRow('service_pair', r, totals.bytes, seconds, noNames)),
    devices: deviceCounts,
    problemDevices: devices
      .filter((d) => d.enabled && (d.status === 'down' || d.status === 'warning'))
      .sort((a, b) => rank[a.status]! - rank[b.status]! || a.name.localeCompare(b.name))
      .slice(0, 8)
      .map((d) => ({ id: d.id, name: d.name, status: d.status, host: d.host, lastError: d.lastError, vendor: d.vendor })),
    traps: {
      total: trapStats.reduce((s, r) => s + num(r.n), 0),
      critical: severityCount('critical'),
      warning: severityCount('warning'),
      recent: recentTraps.map(trapView),
    },
    paths: {
      total: paths.reduce((s, r) => s + num(r.n), 0),
      reachable: pathCount('reachable'),
      unreachable: pathCount('unreachable'),
      changed24h: num(changed[0]?.n),
    },
    endpoints,
    dns: dns.servers,
  };
}
