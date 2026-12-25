// Read side of the Kubernetes inventory (k8s_objects, k8s_clusters): filtered object lists with
// counts and cursors, object detail (owner chain, children, events, problems, links), cluster and
// namespace summaries, problems and current usage. Response shapes live in shared/kubernetes.ts.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import {
  DEFAULT_CLUSTER,
  K8S_HEALTHS,
  K8S_LIMITS,
  K8S_SEVERITIES,
  K8S_SOURCES,
  K8S_WORKLOAD_KINDS,
  healthRank,
  k8sEventQuery,
  k8sLinks,
  parseK8sKind,
  type K8sClusterMeta,
  type K8sClusterSummary,
  type K8sDeletedFilter,
  type K8sEvent,
  type K8sHealth,
  type K8sKind,
  type K8sListCounts,
  type K8sListResponse,
  type K8sMetricScheme,
  type K8sNamespaceSummary,
  type K8sObjectDetail,
  type K8sObjectRef,
  type K8sProblem,
  type K8sProblemType,
  type K8sSeverity,
  type K8sSort,
  type K8sUsage,
  type K8sUsageResponse,
} from '../../shared/kubernetes';
import { LOG_LIMITS, type LogEntry } from '../../shared/logs';
import { formatTagValue } from '../../shared/metrics-query';
import { searchLogs } from '../logs/query';
import { num, numOrNull, query } from '../metrics/db';
import { queryMetricSeries } from '../metrics/query';
import { countProblems, detectProblems, MEMORY_LIMIT_PCT, RESTART_THRESHOLD, type ProblemInput } from './problems';
import { OBJECT_COLUMNS, rowToObject, rowUsage, toIso, toMs, type K8sDb, type K8sRow } from './store';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const USAGE_FRESH_MS = 15 * MINUTE;
const MAX_RELATED = 200;
const MAX_PROBLEM_ROWS = 20_000;
const MAX_OFFSET = 100_000;
const MAX_SEARCH_TERMS = 20;
/** Metric expressions are capped at 4000 characters; name lists are split below that. */
const MAX_IN_LIST_CHARS = 3000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_KEY_RE = /^[A-Za-z0-9_.\/-]+$/;
const HEALTH_RANK = sql.raw(`case health when 'critical' then 0 when 'warning' then 1 when 'ok' then 2 else 3 end`);

export const isObjectId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

const and = (conds: SQL[]): SQL => (conds.length ? sql.join(conds, sql` and `) : sql`true`);
const inList = (values: readonly string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `);
const isoAgo = (now: number, ms: number) => new Date(now - ms).toISOString();
const schemeOf = (r: K8sRow): K8sMetricScheme | null => (r.metric_scheme === 'otel' || r.metric_scheme === 'datadog' ? r.metric_scheme : null);

function healthCounts(): Record<K8sHealth, number> {
  return Object.fromEntries(K8S_HEALTHS.map((h) => [h, 0])) as Record<K8sHealth, number>;
}

function refOf(r: K8sRow): K8sObjectRef {
  return { id: r.id, kind: r.kind, namespace: r.namespace, name: r.name, status: r.status, health: r.health as K8sHealth };
}

async function rowsWhere(ctx: K8sDb, where: SQL, opts: { order?: SQL; limit?: number } = {}): Promise<K8sRow[]> {
  return query<K8sRow>(ctx, sql`select ${OBJECT_COLUMNS} from k8s_objects where ${where} order by ${opts.order ?? sql`${HEALTH_RANK}, name`} limit ${opts.limit ?? MAX_RELATED}`);
}

// ---------------------------------------------------------------- object search

export interface SearchTerm {
  /** Lowercased special key (ns, node, status…) or a label key as written; null for a bare word. */
  key: string | null;
  value: string;
  negate: boolean;
}

/**
 * Parses the explorer's search box: bare words match names, namespaces, nodes, images and
 * services (substring, `*` wildcards); `key:value` matches a label exactly (case-insensitive,
 * `*` wildcards; `key:*` means the label is set); special keys: `ns`/`namespace`, `name`, `node`,
 * `status`, `health`, `kind`, `image`, `service`. A leading `-` negates a term; values may be quoted.
 */
export function parseObjectSearch(q: string): SearchTerm[] {
  const out: SearchTerm[] = [];
  const n = q.length;
  const space = (c: string | undefined) => c === undefined || /\s/.test(c);
  let i = 0;
  while (i < n && out.length < MAX_SEARCH_TERMS) {
    while (i < n && space(q[i])) i++;
    if (i >= n) break;
    let negate = false;
    if (q[i] === '-' && !space(q[i + 1])) {
      negate = true;
      i++;
    }
    let key: string | null = null;
    let j = i;
    while (j < n && !space(q[j]) && q[j] !== ':' && q[j] !== '"') j++;
    if (q[j] === ':' && j > i && SEARCH_KEY_RE.test(q.slice(i, j))) {
      key = q.slice(i, j);
      i = j + 1;
    }
    let value = '';
    if (q[i] === '"') {
      i++;
      while (i < n && q[i] !== '"') {
        if (q[i] === '\\' && i + 1 < n) i++;
        value += q[i++];
      }
      i++;
    } else {
      while (i < n && !space(q[i])) value += q[i++];
    }
    if (key === null && !value) continue;
    out.push({ key, value, negate });
  }
  return out;
}

/** ILIKE pattern: `*` is a wildcard, `%`, `_` and `\` are literal. */
function likePattern(value: string, contains: boolean): string {
  const escaped = value.replace(/[\\%_]/g, '\\$&');
  if (value.includes('*')) return escaped.replace(/\*/g, '%');
  return contains ? `%${escaped}%` : escaped;
}

const SPECIAL_KEYS = new Set(['ns', 'namespace', 'name', 'node', 'status', 'health', 'kind', 'image', 'service']);

function termSql(t: SearchTerm): SQL {
  const special = t.key && SPECIAL_KEYS.has(t.key.toLowerCase()) ? t.key.toLowerCase() : null;
  const v = t.value;
  let cond: SQL;
  if (t.key === null) {
    const p = likePattern(v, true);
    cond = sql`(name ilike ${p} or namespace ilike ${p} or coalesce(node, '') ilike ${p} or coalesce(summary->>'images', '') ilike ${p} or coalesce(summary->>'apmService', '') ilike ${p})`;
  } else if (special === 'ns' || special === 'namespace') cond = sql`namespace ilike ${likePattern(v, false)}`;
  else if (special === 'name') cond = sql`name ilike ${likePattern(v, true)}`;
  else if (special === 'node') cond = sql`coalesce(node, '') ilike ${likePattern(v, false)}`;
  else if (special === 'status') cond = sql`status ilike ${likePattern(v, false)}`;
  else if (special === 'health') cond = sql`health = ${v.toLowerCase()}`;
  else if (special === 'kind') {
    const kind = parseK8sKind(v);
    cond = kind ? sql`kind = ${kind}` : sql`false`;
  } else if (special === 'image') cond = sql`coalesce(summary->>'images', '') ilike ${likePattern(v, true)}`;
  else if (special === 'service') cond = sql`coalesce(summary->>'apmService', '') ilike ${likePattern(v, false)}`;
  else if (!v || v === '*') cond = sql`(labels ->> ${t.key}::text) is not null`;
  else cond = sql`(labels ->> ${t.key}::text) ilike ${likePattern(v, false)}`;
  return t.negate ? sql`not coalesce(${cond}, false)` : cond;
}

// ---------------------------------------------------------------- object lists

export interface ObjectFilters {
  cluster?: string | null;
  /** One or more kinds (the Jobs tab lists Jobs and CronJobs); all kinds when empty. */
  kinds?: K8sKind[];
  namespace?: string | null;
  node?: string | null;
  /** "Kind/name": the workload and the objects it owns (directly or through a ReplicaSet or Job). */
  workload?: string | null;
  q?: string | null;
  status?: string[];
  health?: K8sHealth[];
  deleted?: K8sDeletedFilter;
}

export interface ListOptions extends ObjectFilters {
  sort?: K8sSort;
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string | null;
}

/** "Deployment/checkout" → its kind and name (kind aliases such as deploy/ are accepted). */
export function parseWorkloadRef(raw: string): { kind: string; name: string } | null {
  const i = raw.indexOf('/');
  if (i <= 0 || i === raw.length - 1) return null;
  const kindText = raw.slice(0, i);
  return { kind: parseK8sKind(kindText) ?? kindText, name: raw.slice(i + 1) };
}

function baseConditions(f: ObjectFilters): SQL[] {
  const conds: SQL[] = [];
  const deleted = f.deleted ?? 'exclude';
  if (deleted === 'exclude') conds.push(sql`deleted_at is null`);
  else if (deleted === 'only') conds.push(sql`deleted_at is not null`);
  if (f.cluster) conds.push(sql`cluster = ${f.cluster}`);
  if (f.kinds?.length) conds.push(f.kinds.length === 1 ? sql`kind = ${f.kinds[0]!}` : sql`kind in (${inList(f.kinds)})`);
  if (f.namespace) conds.push(sql`namespace = ${f.namespace}`);
  if (f.node) conds.push(sql`node = ${f.node}`);
  if (f.workload) {
    const w = parseWorkloadRef(f.workload);
    if (!w) throw badRequest('workload must look like "Deployment/checkout"');
    conds.push(sql`((workload_kind = ${w.kind} and workload_name = ${w.name}) or (owner_kind = ${w.kind} and owner_name = ${w.name}))`);
  }
  if (f.q?.trim()) for (const t of parseObjectSearch(f.q)) conds.push(termSql(t));
  return conds;
}

const DESC_BY_DEFAULT: ReadonlySet<K8sSort> = new Set<K8sSort>(['restarts', 'cpu', 'memory', 'deleted']);

function orderBy(sort: K8sSort, order: 'asc' | 'desc', freshSince: string): SQL {
  const dir = sql.raw(order === 'desc' ? 'desc' : 'asc');
  // Age ascending lists the youngest objects first.
  const flip = sql.raw(order === 'desc' ? 'asc' : 'desc');
  const fresh = (col: string) => sql`(case when usage_at >= ${freshSince}::timestamptz then ${sql.raw(col)} end)`;
  const ready = sql`coalesce((summary->>'readyContainers')::double precision / nullif((summary->>'totalContainers')::double precision, 0), (summary->'replicas'->>'ready')::double precision / nullif((summary->'replicas'->>'desired')::double precision, 0))`;
  let keys: SQL[];
  switch (sort) {
    case 'status':
      keys = [sql`${HEALTH_RANK} ${dir}`, sql`status ${dir}`];
      break;
    case 'namespace':
      keys = [sql`namespace ${dir}`];
      break;
    case 'ready':
      keys = [sql`${ready} ${dir} nulls last`];
      break;
    case 'restarts':
      keys = [sql`restarts ${dir}`];
      break;
    case 'age':
      keys = [sql`k8s_created_at ${flip} nulls last`];
      break;
    case 'cpu':
      keys = [sql`${fresh('cpu_usage')} ${dir} nulls last`];
      break;
    case 'memory':
      keys = [sql`${fresh('mem_usage')} ${dir} nulls last`];
      break;
    case 'node':
      keys = [sql`node ${dir} nulls last`];
      break;
    case 'image':
      keys = [sql`(summary->'images'->>0) ${dir} nulls last`];
      break;
    case 'deleted':
      keys = [sql`deleted_at ${dir} nulls last`];
      break;
    default:
      keys = [sql`name ${dir}`];
  }
  return sql.join([...keys, sql`name asc`, sql`namespace asc`, sql`id asc`], sql`, `);
}

export function encodeListCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

export function decodeListCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    if (typeof v.o === 'number' && Number.isSafeInteger(v.o) && v.o >= 0 && v.o <= MAX_OFFSET) return v.o;
  } catch {
    // fall through
  }
  throw badRequest('Invalid cursor');
}

/** GET /objects: one page of objects plus per-status and per-health counts for the filter chips. */
export async function listObjects(ctx: K8sDb, opts: ListOptions, now = Date.now()): Promise<K8sListResponse> {
  const base = baseConditions(opts);
  const statuses = opts.status?.filter(Boolean) ?? [];
  const healths = opts.health?.filter(Boolean) ?? [];
  const offset = decodeListCursor(opts.cursor);
  const limit = Math.max(1, Math.min(K8S_LIMITS.maxListLimit, Math.trunc(opts.limit ?? K8S_LIMITS.defaultListLimit)));
  const sort = opts.sort ?? 'status';
  const order = opts.order ?? (DESC_BY_DEFAULT.has(sort) ? 'desc' : 'asc');

  const groups = await query<{ health: string; status: string; n: unknown }>(
    ctx,
    sql`select health, status, count(*) as n from k8s_objects where ${and(base)} group by health, status`,
  );
  const statusSet = statuses.length ? new Set(statuses) : null;
  const healthSet = healths.length ? new Set<string>(healths) : null;
  const counts: K8sListCounts = { total: 0, health: healthCounts(), status: {}, statusHealth: {} };
  for (const g of groups) {
    const n = num(g.n);
    const statusOk = !statusSet || statusSet.has(g.status);
    const healthOk = !healthSet || healthSet.has(g.health);
    if (healthOk) {
      counts.status[g.status] = (counts.status[g.status] ?? 0) + n;
      const seen = counts.statusHealth[g.status];
      if (g.health in counts.health && (!seen || healthRank(g.health) < healthRank(seen))) counts.statusHealth[g.status] = g.health as K8sHealth;
    }
    if (statusOk && g.health in counts.health) counts.health[g.health as K8sHealth] += n;
    if (statusOk && healthOk) counts.total += n;
  }

  const where = [...base];
  if (statuses.length) where.push(sql`status in (${inList(statuses)})`);
  if (healths.length) where.push(sql`health in (${inList(healths)})`);
  const rows = await query<K8sRow>(
    ctx,
    sql`select ${OBJECT_COLUMNS} from k8s_objects where ${and(where)}
        order by ${orderBy(sort, order, isoAgo(now, USAGE_FRESH_MS))} limit ${limit + 1} offset ${offset}`,
  );
  const next = offset + limit;
  return {
    items: rows.slice(0, limit).map((r) => rowToObject(r, now)),
    counts,
    nextCursor: rows.length > limit && next <= MAX_OFFSET ? encodeListCursor(next) : null,
  };
}

// ---------------------------------------------------------------- object detail

export interface ObjectLocator {
  cluster: string;
  kind: K8sKind;
  namespace: string;
  name: string;
}

type DetailRow = K8sRow & { annotations: Record<string, string> | null };

async function findRow(ctx: K8sDb, cluster: string, kind: string, namespace: string, name: string): Promise<K8sRow | null> {
  const [row] = await query<K8sRow>(ctx, sql`select ${OBJECT_COLUMNS} from k8s_objects where cluster = ${cluster} and kind = ${kind} and namespace = ${namespace} and name = ${name}`);
  return row ?? null;
}

/** Owners from the top-level workload down to the direct owner (pod → ReplicaSet → Deployment). */
async function ownerChainOf(ctx: K8sDb, row: K8sRow): Promise<K8sObjectRef[]> {
  const chain: K8sObjectRef[] = [];
  const seen = new Set<string>([`${row.kind}/${row.name}`]);
  let next = row.owner_kind && row.owner_name ? { kind: row.owner_kind, name: row.owner_name } : null;
  for (let depth = 0; next && depth < 3; depth++) {
    const key = `${next.kind}/${next.name}`;
    if (seen.has(key)) break;
    seen.add(key);
    const owner = await findRow(ctx, row.cluster, next.kind, row.namespace, next.name);
    chain.push(owner ? refOf(owner) : { id: null, kind: next.kind, namespace: row.namespace, name: next.name });
    next = owner?.owner_kind && owner.owner_name ? { kind: owner.owner_kind, name: owner.owner_name } : null;
  }
  // The workload can be known even when an intermediate owner is not (metrics-only clusters).
  if (row.workload_kind && row.workload_name && !seen.has(`${row.workload_kind}/${row.workload_name}`)) {
    const w = await findRow(ctx, row.cluster, row.workload_kind, row.namespace, row.workload_name);
    chain.push(w ? refOf(w) : { id: null, kind: row.workload_kind, namespace: row.namespace, name: row.workload_name });
  }
  return chain.reverse();
}

const POD_OWNER_KINDS = new Set(['ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job']);

/** Direct children and the pods of an object. */
async function relatedOf(ctx: K8sDb, row: K8sRow): Promise<{ children: K8sRow[]; pods: K8sRow[] }> {
  const live = sql`cluster = ${row.cluster} and deleted_at is null`;
  const ns = row.namespace;
  const podsOfWorkload = (kind: string, name: string) =>
    rowsWhere(ctx, sql`${live} and kind = 'Pod' and namespace = ${ns} and ((workload_kind = ${kind} and workload_name = ${name}) or (owner_kind = ${kind} and owner_name = ${name}))`);
  switch (row.kind) {
    case 'Deployment': {
      const children = await rowsWhere(ctx, sql`${live} and kind = 'ReplicaSet' and namespace = ${ns} and owner_kind = 'Deployment' and owner_name = ${row.name}`, {
        order: sql`k8s_created_at desc nulls last, name`,
      });
      return { children, pods: await podsOfWorkload('Deployment', row.name) };
    }
    case 'CronJob': {
      const children = await rowsWhere(ctx, sql`${live} and kind = 'Job' and namespace = ${ns} and owner_kind = 'CronJob' and owner_name = ${row.name}`, {
        order: sql`k8s_created_at desc nulls last, name`,
      });
      return { children, pods: await podsOfWorkload('CronJob', row.name) };
    }
    case 'StatefulSet':
    case 'DaemonSet':
    case 'ReplicaSet':
    case 'Job': {
      const pods = POD_OWNER_KINDS.has(row.kind)
        ? await rowsWhere(ctx, sql`${live} and kind = 'Pod' and namespace = ${ns} and owner_kind = ${row.kind} and owner_name = ${row.name}`)
        : [];
      return { children: pods, pods };
    }
    case 'Node': {
      const pods = await rowsWhere(ctx, sql`${live} and kind = 'Pod' and node = ${row.name}`);
      return { children: pods, pods };
    }
    case 'Namespace': {
      const children = await rowsWhere(
        ctx,
        sql`${live} and namespace = ${row.name} and (kind in ('Deployment', 'StatefulSet', 'DaemonSet', 'CronJob') or (kind = 'Job' and coalesce(owner_kind, '') <> 'CronJob'))`,
      );
      const pods = await rowsWhere(ctx, sql`${live} and kind = 'Pod' and namespace = ${row.name}`);
      return { children, pods };
    }
    case 'Service': {
      const selector = row.summary?.selector;
      if (!selector || !Object.keys(selector).length) return { children: [], pods: [] };
      const pods = await rowsWhere(ctx, sql`${live} and kind = 'Pod' and namespace = ${ns} and labels @> ${JSON.stringify(selector)}::jsonb`);
      return { children: pods, pods };
    }
    case 'Ingress': {
      const names = [...new Set((row.summary?.ingress?.backends ?? []).map((b) => b.split(':')[0]!).filter(Boolean))];
      if (!names.length) return { children: [], pods: [] };
      return { children: await rowsWhere(ctx, sql`${live} and kind = 'Service' and namespace = ${ns} and name in (${inList(names)})`), pods: [] };
    }
    case 'PersistentVolumeClaim': {
      const pods = await rowsWhere(ctx, sql`${live} and kind = 'Pod' and namespace = ${ns} and summary->'claims' @> ${JSON.stringify([row.name])}::jsonb`);
      return { children: pods, pods };
    }
    case 'HorizontalPodAutoscaler': {
      const target = row.summary?.hpa?.target;
      if (!target?.kind || !target.name) return { children: [], pods: [] };
      const t = await findRow(ctx, row.cluster, target.kind, ns, target.name);
      return { children: t ? [t] : [], pods: K8S_WORKLOAD_KINDS.has(target.kind as K8sKind) ? await podsOfWorkload(target.kind, target.name) : [] };
    }
    default:
      return { children: [], pods: [] };
  }
}

/** Services in the namespace whose selector matches the labels of the object's pods. */
async function servicesFor(ctx: K8sDb, row: K8sRow, pods: K8sRow[]): Promise<K8sObjectRef[]> {
  if (!row.namespace || row.kind === 'Service' || row.kind === 'Namespace' || row.kind === 'Ingress') return [];
  const labelSets = row.kind === 'Pod' ? [row.labels ?? {}] : pods.slice(0, 20).map((p) => p.labels ?? {});
  if (!labelSets.length && row.summary?.selector) labelSets.push(row.summary.selector);
  if (!labelSets.length) return [];
  const services = await rowsWhere(ctx, sql`cluster = ${row.cluster} and kind = 'Service' and namespace = ${row.namespace} and deleted_at is null`, { order: sql`name`, limit: 500 });
  return services
    .filter((s) => {
      const sel = Object.entries(s.summary?.selector ?? {});
      return sel.length > 0 && labelSets.some((labels) => sel.every(([k, v]) => labels[k] === v));
    })
    .map(refOf);
}

function attr(attrs: Record<string, unknown>, key: string): string | null {
  let v: unknown = attrs[key];
  if (v === undefined) {
    v = attrs;
    for (const part of key.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
  }
  return v === undefined || v === null || v === '' ? null : String(v);
}

/** A Kubernetes event stored in the log store (see ingest.ts) → K8sEvent. */
export function logToK8sEvent(l: LogEntry): K8sEvent {
  const a = l.attributes ?? {};
  const reason = attr(a, 'k8s.event.reason') ?? '';
  const prefix = reason ? `${reason}: ` : '';
  const type = attr(a, 'k8s.event.type');
  const kind = attr(a, 'k8s.object.kind');
  const name = attr(a, 'k8s.object.name');
  const count = Number(attr(a, 'k8s.event.count'));
  return {
    id: l.id,
    timestamp: l.timestamp,
    firstSeen: attr(a, 'k8s.event.first_timestamp') ?? l.timestamp,
    type: type === 'Warning' || (type === null && l.status === 'warn') ? 'Warning' : 'Normal',
    reason,
    message: prefix && l.message.startsWith(prefix) ? l.message.slice(prefix.length) : l.message,
    count: Number.isFinite(count) && count > 0 ? count : 1,
    source: attr(a, 'k8s.event.component'),
    object: kind && name ? { kind, name, namespace: attr(a, 'k8s.namespace.name') ?? '' } : null,
  };
}

/**
 * Kubernetes events about an object (and its pods, for workloads) from the last day. Every count bump
 * of an event is its own log record, so the records of one event (same uid) collapse into the newest,
 * as kubectl describe shows them.
 */
export async function eventsFor(ctx: Ctx, ref: { cluster: string; kind: string; namespace: string; name: string }, now = Date.now(), limit = 50): Promise<K8sEvent[]> {
  try {
    const res = await searchLogs(ctx, { query: k8sEventQuery(ref), from: now - DAY, to: now + MINUTE, limit: Math.min(limit * 10, LOG_LIMITS.maxSearchLimit) });
    const byEvent = new Map<string, K8sEvent>();
    for (const l of res.logs) {
      const e = logToK8sEvent(l);
      const key = attr(l.attributes ?? {}, 'k8s.event.uid') ?? l.id;
      const seen = byEvent.get(key);
      if (!seen) byEvent.set(key, e);
      else if (e.timestamp > seen.timestamp) byEvent.set(key, { ...e, firstSeen: e.firstSeen < seen.firstSeen ? e.firstSeen : seen.firstSeen });
      else if (e.firstSeen < seen.firstSeen) seen.firstSeen = e.firstSeen;
    }
    return [...byEvent.values()].sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0)).slice(0, limit);
  } catch {
    // Events are a convenience: a log store problem must not break the page.
    return [];
  }
}

const uniq = (values: Array<string | null | undefined>, max: number): string[] => [...new Set(values.filter((v): v is string => !!v))].slice(0, max);

/** GET /objects/:id and GET /object: everything the detail page shows. */
export async function objectDetail(ctx: Ctx, target: string | ObjectLocator, now = Date.now()): Promise<K8sObjectDetail | null> {
  let row: DetailRow | undefined;
  if (typeof target === 'string') {
    if (!isObjectId(target)) return null;
    [row] = await query<DetailRow>(ctx, sql`select ${OBJECT_COLUMNS}, annotations from k8s_objects where id = ${target}`);
  } else {
    [row] = await query<DetailRow>(
      ctx,
      sql`select ${OBJECT_COLUMNS}, annotations from k8s_objects where cluster = ${target.cluster} and kind = ${target.kind} and namespace = ${target.namespace} and name = ${target.name}`,
    );
  }
  if (!row) return null;
  const object = rowToObject(row, now);
  const ownerChain = await ownerChainOf(ctx, row);
  const { children, pods } = await relatedOf(ctx, row);
  const services = await servicesFor(ctx, row, pods);
  const events = await eventsFor(ctx, row, now);
  const scheme = schemeOf(row) ?? pods.map(schemeOf).find((s) => s !== null) ?? (await clusterScheme(ctx, row.cluster));
  const input = (r: K8sRow): ProblemInput => ({ ...rowToObject(r, now), scheme: schemeOf(r) ?? scheme });
  let problems: K8sProblem[];
  if (row.kind === 'Namespace') problems = await problemsFor(ctx, { cluster: row.cluster, namespace: row.name }, now);
  else {
    const related = new Map<string, K8sRow>();
    for (const r of [...pods, ...(row.kind === 'CronJob' ? children : [])]) related.set(r.id, r);
    related.delete(row.id);
    problems = detectProblems([{ ...object, scheme }, ...[...related.values()].map(input)], now);
  }
  const apmServices = uniq([object.summary.apmService, ...pods.map((p) => p.summary?.apmService)], 10);
  const hosts = row.kind === 'Node' ? [row.name] : row.kind === 'Pod' ? uniq([row.node], 1) : uniq(pods.map((p) => p.node), 50);
  return {
    object,
    annotations: row.annotations ?? {},
    ownerChain,
    children: children.map((r) => rowToObject(r, now)),
    pods: pods.map((r) => rowToObject(r, now)),
    services,
    apmServices,
    hosts,
    events,
    problems,
    links: k8sLinks({ cluster: row.cluster, kind: row.kind, namespace: row.namespace, name: row.name, node: row.node, apmService: apmServices[0] ?? null, env: object.summary.env ?? null }, scheme),
    scheme,
  };
}

async function clusterScheme(ctx: K8sDb, cluster: string): Promise<K8sMetricScheme | null> {
  const [row] = await query<{ meta: K8sClusterMeta | null }>(ctx, sql`select meta from k8s_clusters where name = ${cluster}`);
  return row?.meta?.schemes?.[0] ?? null;
}

// ---------------------------------------------------------------- problems

export interface ProblemFilters {
  cluster?: string | null;
  namespace?: string | null;
  /** Problems of a node and of the pods on it. */
  node?: string | null;
  severity?: K8sSeverity[];
  type?: K8sProblemType[];
}

/**
 * Current problems, most severe first. A cheap SQL prefilter keeps only rows that can have a
 * problem (unhealthy, restarting, near their memory limit, OOMKilled, without limits, nodes,
 * autoscalers and claims); the rules themselves are the pure functions of problems.ts.
 */
export async function problemsFor(ctx: K8sDb, f: ProblemFilters = {}, now = Date.now()): Promise<K8sProblem[]> {
  const conds: SQL[] = [sql`deleted_at is null`];
  if (f.cluster) conds.push(sql`cluster = ${f.cluster}`);
  if (f.namespace) conds.push(sql`namespace = ${f.namespace}`);
  if (f.node) conds.push(sql`(node = ${f.node} or (kind = 'Node' and name = ${f.node}))`);
  conds.push(sql`(health in ('critical', 'warning')
    or kind in ('Node', 'HorizontalPodAutoscaler', 'PersistentVolumeClaim')
    or restarts - restarts_base > ${RESTART_THRESHOLD}
    or (mem_limit_pct >= ${MEMORY_LIMIT_PCT} and usage_at >= ${isoAgo(now, USAGE_FRESH_MS)}::timestamptz)
    or coalesce((summary->>'missingLimits')::int, 0) > 0
    or summary @> '{"containers":[{"lastTermination":{"reason":"OOMKilled"}}]}'::jsonb
    or summary @> '{"containers":[{"lastTermination":{"exitCode":137}}]}'::jsonb)`);
  const rows = await query<K8sRow>(ctx, sql`select ${OBJECT_COLUMNS} from k8s_objects where ${and(conds)} limit ${MAX_PROBLEM_ROWS}`);
  let problems = detectProblems(
    rows.map((r) => ({ ...rowToObject(r, now), scheme: schemeOf(r) })),
    now,
  );
  if (f.severity?.length) {
    const want = new Set<string>(f.severity);
    problems = problems.filter((p) => want.has(p.severity));
  }
  if (f.type?.length) {
    const want = new Set<string>(f.type);
    problems = problems.filter((p) => want.has(p.type));
  }
  return problems;
}

// ---------------------------------------------------------------- clusters

interface ClusterAggRow {
  cluster: string;
  nodes: unknown;
  nodes_ready: unknown;
  nodes_cordoned: unknown;
  pods: unknown;
  pods_running: unknown;
  pods_unready: unknown;
  pods_pending: unknown;
  pods_succeeded: unknown;
  pods_failed: unknown;
  deployments: unknown;
  statefulsets: unknown;
  daemonsets: unknown;
  jobs: unknown;
  cronjobs: unknown;
  namespace_rows: unknown;
  namespaces_seen: unknown;
  node_cpu: unknown;
  node_mem: unknown;
  pod_cpu: unknown;
  pod_mem: unknown;
  cpu_requests: unknown;
  cpu_limits: unknown;
  mem_requests: unknown;
  mem_limits: unknown;
  cpu_alloc: unknown;
  mem_alloc: unknown;
  sources: string[] | null;
  schemes: string[] | null;
  first_seen: unknown;
  last_seen: unknown;
}

interface ClusterRow {
  name: string;
  provider: string | null;
  distribution: string | null;
  version: string | null;
  collector_version: string | null;
  agent_version: string | null;
  first_seen_at: unknown;
  last_seen_at: unknown;
  meta: K8sClusterMeta | null;
}

const pgArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : typeof v === 'string' ? v.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : []);

/** GET /clusters: one summary per cluster, by name. */
export async function clusterSummaries(ctx: K8sDb, now = Date.now()): Promise<K8sClusterSummary[]> {
  const fresh = isoAgo(now, USAGE_FRESH_MS);
  const active = sql`kind = 'Pod' and coalesce(summary->>'phase', '') in ('Running', 'Pending')`;
  const aggs = await query<ClusterAggRow>(
    ctx,
    sql`select cluster,
      count(*) filter (where kind = 'Node') as nodes,
      count(*) filter (where kind = 'Node' and status like 'Ready%') as nodes_ready,
      count(*) filter (where kind = 'Node' and status like '%SchedulingDisabled%') as nodes_cordoned,
      count(*) filter (where kind = 'Pod') as pods,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Running') as pods_running,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Running' and status <> 'Running') as pods_unready,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Pending') as pods_pending,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Succeeded') as pods_succeeded,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Failed') as pods_failed,
      count(*) filter (where kind = 'Deployment') as deployments,
      count(*) filter (where kind = 'StatefulSet') as statefulsets,
      count(*) filter (where kind = 'DaemonSet') as daemonsets,
      count(*) filter (where kind = 'Job') as jobs,
      count(*) filter (where kind = 'CronJob') as cronjobs,
      count(*) filter (where kind = 'Namespace') as namespace_rows,
      count(distinct namespace) filter (where namespace <> '') as namespaces_seen,
      sum(cpu_usage) filter (where kind = 'Node' and usage_at >= ${fresh}::timestamptz) as node_cpu,
      sum(mem_usage) filter (where kind = 'Node' and usage_at >= ${fresh}::timestamptz) as node_mem,
      sum(cpu_usage) filter (where kind = 'Pod' and usage_at >= ${fresh}::timestamptz) as pod_cpu,
      sum(mem_usage) filter (where kind = 'Pod' and usage_at >= ${fresh}::timestamptz) as pod_mem,
      sum((summary->'requests'->>'cpu')::double precision) filter (where ${active}) as cpu_requests,
      sum((summary->'limits'->>'cpu')::double precision) filter (where ${active}) as cpu_limits,
      sum((summary->'requests'->>'memory')::double precision) filter (where ${active}) as mem_requests,
      sum((summary->'limits'->>'memory')::double precision) filter (where ${active}) as mem_limits,
      sum(coalesce((summary->'allocatable'->>'cpu')::double precision, (summary->'capacity'->>'cpu')::double precision)) filter (where kind = 'Node') as cpu_alloc,
      sum(coalesce((summary->'allocatable'->>'memory')::double precision, (summary->'capacity'->>'memory')::double precision)) filter (where kind = 'Node') as mem_alloc,
      array_agg(distinct source) as sources,
      array_agg(distinct metric_scheme) filter (where metric_scheme is not null) as schemes,
      min(first_seen_at) as first_seen,
      max(last_seen_at) as last_seen
    from k8s_objects where deleted_at is null group by cluster`,
  );
  const clusters = await query<ClusterRow>(ctx, sql`select name, provider, distribution, version, collector_version, agent_version, first_seen_at, last_seen_at, meta from k8s_clusters`);
  const counts = countProblems(await problemsFor(ctx, {}, now));
  const byName = new Map(clusters.map((c) => [c.name, c]));
  const aggByName = new Map(aggs.map((a) => [a.cluster, a]));
  const names = [...new Set([...byName.keys(), ...aggByName.keys()])].sort();
  return names.map((name) => {
    const c = byName.get(name);
    const a = aggByName.get(name);
    const meta = c?.meta ?? {};
    const sources = new Set<string>(pgArray(a?.sources));
    const recent = (t: number | undefined) => t !== undefined && now - t < HOUR;
    if (recent(meta.lastSnapshotAt)) sources.add('snapshot');
    if (recent(meta.lastWatchAt)) sources.add('watch');
    if (recent(meta.lastMetricsAt)) sources.add('metrics');
    const schemes = new Set<string>([...(meta.schemes ?? []), ...pgArray(a?.schemes)]);
    const lastSeen = Math.max(toMs(c?.last_seen_at) ?? 0, toMs(a?.last_seen) ?? 0) || now;
    const firstSeen = Math.min(toMs(c?.first_seen_at) ?? Infinity, toMs(a?.first_seen) ?? Infinity);
    const problems = counts[name] ?? Object.fromEntries(K8S_SEVERITIES.map((s) => [s, 0]));
    const pods = num(a?.pods);
    const running = num(a?.pods_running);
    const pending = num(a?.pods_pending);
    const succeeded = num(a?.pods_succeeded);
    const failed = num(a?.pods_failed);
    const nodeCpu = numOrNull(a?.node_cpu);
    const nodeMem = numOrNull(a?.node_mem);
    return {
      name,
      provider: c?.provider ?? null,
      distribution: c?.distribution ?? null,
      version: c?.version ?? null,
      collectorVersion: c?.collector_version ?? null,
      agentVersion: c?.agent_version ?? null,
      sources: K8S_SOURCES.filter((s) => sources.has(s)),
      schemes: (['otel', 'datadog'] as const).filter((s) => schemes.has(s)),
      firstSeenAt: new Date(Number.isFinite(firstSeen) ? firstSeen : now).toISOString(),
      lastSeenAt: new Date(lastSeen).toISOString(),
      stale: now - lastSeen > K8S_LIMITS.clusterStaleMs,
      nodes: { ready: num(a?.nodes_ready), total: num(a?.nodes), cordoned: num(a?.nodes_cordoned) },
      pods: { running, unready: num(a?.pods_unready), pending, succeeded, failed, unknown: Math.max(0, pods - running - pending - succeeded - failed), total: pods },
      workloads: {
        deployments: num(a?.deployments),
        statefulsets: num(a?.statefulsets),
        daemonsets: num(a?.daemonsets),
        jobs: num(a?.jobs),
        cronjobs: num(a?.cronjobs),
      },
      namespaces: Math.max(num(a?.namespace_rows), num(a?.namespaces_seen)),
      problems: { ...(problems as Record<K8sSeverity, number>), total: Object.values(problems).reduce((s: number, n) => s + (n as number), 0) },
      cpu: { usage: nodeCpu ?? numOrNull(a?.pod_cpu), requests: num(a?.cpu_requests), limits: num(a?.cpu_limits), allocatable: num(a?.cpu_alloc) },
      memory: { usage: nodeMem ?? numOrNull(a?.pod_mem), requests: num(a?.mem_requests), limits: num(a?.mem_limits), allocatable: num(a?.mem_alloc) },
      dropped: meta.dropped ?? 0,
    } satisfies K8sClusterSummary;
  });
}

// ---------------------------------------------------------------- namespaces

/** GET /namespaces: pods, workloads, problems and usage per namespace. */
export async function namespaceSummaries(ctx: K8sDb, cluster: string | null, now = Date.now()): Promise<K8sNamespaceSummary[]> {
  const fresh = isoAgo(now, USAGE_FRESH_MS);
  const clusterCond = cluster ? sql`and cluster = ${cluster}` : sql``;
  const aggs = await query<{
    cluster: string;
    namespace: string;
    pods: unknown;
    running: unknown;
    pending: unknown;
    failed: unknown;
    workloads: unknown;
    critical: unknown;
    warning: unknown;
    cpu: unknown;
    memory: unknown;
  }>(
    ctx,
    sql`select cluster, namespace,
      count(*) filter (where kind = 'Pod') as pods,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Running') as running,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Pending') as pending,
      count(*) filter (where kind = 'Pod' and summary->>'phase' = 'Failed') as failed,
      count(*) filter (where kind in ('Deployment', 'StatefulSet', 'DaemonSet', 'CronJob') or (kind = 'Job' and coalesce(owner_kind, '') <> 'CronJob')) as workloads,
      count(*) filter (where health = 'critical' and kind in ('Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job')) as critical,
      count(*) filter (where health = 'warning' and kind in ('Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job')) as warning,
      sum(cpu_usage) filter (where kind = 'Pod' and usage_at >= ${fresh}::timestamptz) as cpu,
      sum(mem_usage) filter (where kind = 'Pod' and usage_at >= ${fresh}::timestamptz) as memory
    from k8s_objects where deleted_at is null and namespace <> '' ${clusterCond} group by cluster, namespace`,
  );
  const nsRows = await query<K8sRow>(ctx, sql`select ${OBJECT_COLUMNS} from k8s_objects where kind = 'Namespace' and deleted_at is null ${clusterCond}`);
  const problems = await problemsFor(ctx, { cluster }, now);
  const problemCount = new Map<string, number>();
  // A namespace whose objects look healthy right now can still have problems (an OOM kill, restarts).
  const problemHealth = new Map<string, K8sHealth>();
  for (const p of problems) {
    if (p.severity === 'info' || !p.object.namespace) continue;
    const key = `${p.cluster}\u0000${p.object.namespace}`;
    problemCount.set(key, (problemCount.get(key) ?? 0) + 1);
    if (p.severity === 'critical') problemHealth.set(key, 'critical');
    else if (!problemHealth.has(key)) problemHealth.set(key, 'warning');
  }
  const out = new Map<string, K8sNamespaceSummary>();
  for (const a of aggs) {
    const critical = num(a.critical);
    const warning = num(a.warning);
    out.set(`${a.cluster}\u0000${a.namespace}`, {
      cluster: a.cluster,
      name: a.namespace,
      status: 'Active',
      health: critical ? 'critical' : warning ? 'warning' : num(a.pods) || num(a.workloads) ? 'ok' : 'neutral',
      pods: { total: num(a.pods), running: num(a.running), pending: num(a.pending), failed: num(a.failed) },
      workloads: num(a.workloads),
      problems: problemCount.get(`${a.cluster}\u0000${a.namespace}`) ?? 0,
      cpu: numOrNull(a.cpu),
      memory: numOrNull(a.memory),
      createdAt: null,
    });
  }
  for (const r of nsRows) {
    const key = `${r.cluster}\u0000${r.name}`;
    const usage = rowUsage(r, now);
    const prev = out.get(key);
    const healthOrder = (h: K8sHealth) => K8S_HEALTHS.indexOf(h);
    const own = r.health as K8sHealth;
    out.set(key, {
      cluster: r.cluster,
      name: r.name,
      status: r.status || 'Active',
      health: prev && healthOrder(prev.health) < healthOrder(own) ? prev.health : own,
      pods: prev?.pods ?? { total: 0, running: 0, pending: 0, failed: 0 },
      workloads: prev?.workloads ?? 0,
      problems: prev?.problems ?? problemCount.get(key) ?? 0,
      cpu: usage?.cpu ?? prev?.cpu ?? null,
      memory: usage?.memory ?? prev?.memory ?? null,
      createdAt: toIso(r.k8s_created_at),
    });
  }
  for (const [key, ns] of out) {
    const fromProblems = problemHealth.get(key);
    if (fromProblems && healthRank(fromProblems) < healthRank(ns.health)) ns.health = fromProblems;
  }
  return [...out.values()].sort((a, b) => (a.cluster === b.cluster ? a.name.localeCompare(b.name) : a.cluster.localeCompare(b.cluster)));
}

// ---------------------------------------------------------------- usage

type LiveValues = Map<string, number>;

/** Last value per group of a metric expression over the last 5 minutes (summed per `keys`). */
async function lastValues(ctx: K8sDb, expression: string, keys: string[], now: number): Promise<LiveValues> {
  const out: LiveValues = new Map();
  const res = await queryMetricSeries(ctx, { query: expression, from: now - 5 * MINUTE, to: now, step: MINUTE, maxSeries: 500 });
  for (const s of res.series) {
    let v: number | null = null;
    for (let i = s.points.length - 1; i >= 0 && v === null; i--) {
      const p = s.points[i]![1];
      if (p !== null && Number.isFinite(p)) v = p;
    }
    if (v === null) continue;
    const key = keys.map((k) => s.group[k] ?? '').join('\u0000');
    out.set(key, (out.get(key) ?? 0) + v);
  }
  return out;
}

/** Splits names into IN lists that keep metric expressions under the length limit. */
function nameLists(names: string[]): string[] {
  const lists: string[] = [];
  let cur: string[] = [];
  let len = 0;
  for (const n of names) {
    const f = formatTagValue(n);
    if (cur.length && len + f.length + 2 > MAX_IN_LIST_CHARS) {
      lists.push(cur.join(', '));
      cur = [];
      len = 0;
    }
    cur.push(f);
    len += f.length + 2;
  }
  if (cur.length) lists.push(cur.join(', '));
  return lists;
}

interface LiveUsage {
  cpu: number | null;
  memory: number | null;
  containers: Record<string, { cpu: number | null; memory: number | null }>;
}

async function safeLastValues(ctx: K8sDb, expression: string, keys: string[], now: number): Promise<LiveValues> {
  try {
    return await lastValues(ctx, expression, keys, now);
  } catch {
    return new Map();
  }
}

/** Live pod usage in one cluster and scheme, keyed by namespace NUL pod name. */
async function livePodUsage(ctx: K8sDb, cluster: string, scheme: K8sMetricScheme, pods: K8sRow[], now: number): Promise<Map<string, LiveUsage>> {
  const out = new Map<string, LiveUsage>();
  const otel = scheme === 'otel';
  const nsKey = otel ? 'k8s.namespace.name' : 'kube_namespace';
  const podKey = otel ? 'k8s.pod.name' : 'pod_name';
  const containerKey = otel ? 'k8s.container.name' : 'kube_container_name';
  const clusterTerm = cluster !== DEFAULT_CLUSTER ? `${otel ? 'k8s.cluster.name' : 'kube_cluster_name'}:${formatTagValue(cluster)},` : '';
  const scale = otel ? 1 : 1e-9;
  const get = (key: string) => {
    let u = out.get(key);
    if (!u) out.set(key, (u = { cpu: null, memory: null, containers: {} }));
    return u;
  };
  for (const list of nameLists([...new Set(pods.map((p) => p.name))])) {
    const scope = `{${clusterTerm}${podKey} IN (${list})}`;
    const byContainer = ` by {${nsKey},${podKey},${containerKey}}`;
    const cpuC = await safeLastValues(ctx, `sum:${otel ? 'container.cpu.usage' : 'kubernetes.cpu.usage.total'}${scope}${byContainer}`, [nsKey, podKey, containerKey], now);
    const memC = await safeLastValues(ctx, `sum:${otel ? 'container.memory.working_set' : 'kubernetes.memory.working_set'}${scope}${byContainer}`, [nsKey, podKey, containerKey], now);
    for (const [key, v] of cpuC) {
      const [ns, pod, container] = key.split('\u0000') as [string, string, string];
      const u = get(`${ns}\u0000${pod}`);
      u.cpu = (u.cpu ?? 0) + v * scale;
      if (container) (u.containers[container] ??= { cpu: null, memory: null }).cpu = v * scale;
    }
    for (const [key, v] of memC) {
      const [ns, pod, container] = key.split('\u0000') as [string, string, string];
      const u = get(`${ns}\u0000${pod}`);
      u.memory = (u.memory ?? 0) + v;
      if (container) (u.containers[container] ??= { cpu: null, memory: null }).memory = v;
    }
    if (otel) {
      // Pod-level series include the pause container and are what kubectl top reports.
      const byPod = ` by {${nsKey},${podKey}}`;
      const cpuP = await safeLastValues(ctx, `sum:k8s.pod.cpu.usage${scope}${byPod}`, [nsKey, podKey], now);
      const memP = await safeLastValues(ctx, `sum:k8s.pod.memory.working_set${scope}${byPod}`, [nsKey, podKey], now);
      for (const [key, v] of cpuP) get(key).cpu = v;
      for (const [key, v] of memP) get(key).memory = v;
    }
  }
  return out;
}

/** Live node usage in one scheme, keyed by node name. */
async function liveNodeUsage(ctx: K8sDb, scheme: K8sMetricScheme, nodes: string[], now: number): Promise<Map<string, LiveUsage>> {
  const out = new Map<string, LiveUsage>();
  for (const list of nameLists(nodes)) {
    const scope = `{host IN (${list})} by {host}`;
    const [cpu, memory] =
      scheme === 'otel'
        ? [await safeLastValues(ctx, `avg:k8s.node.cpu.usage${scope}`, ['host'], now), await safeLastValues(ctx, `avg:k8s.node.memory.working_set${scope}`, ['host'], now)]
        : [await safeLastValues(ctx, `sum:kubernetes.cpu.usage.total${scope}`, ['host'], now), await safeLastValues(ctx, `sum:kubernetes.memory.working_set${scope}`, ['host'], now)];
    const scale = scheme === 'otel' ? 1 : 1e-9;
    for (const [host, v] of cpu) out.set(host, { cpu: v * scale, memory: null, containers: {} });
    for (const [host, v] of memory) {
      const u = out.get(host) ?? { cpu: null, memory: null, containers: {} };
      u.memory = v;
      out.set(host, u);
    }
  }
  return out;
}

function podMemoryLimit(r: K8sRow): number | null {
  const s = r.summary ?? {};
  const limit = s.limits?.memory ?? null;
  return limit && limit > 0 && (s.missingLimits ?? 0) === 0 ? limit : null;
}

/**
 * GET /usage: current CPU and memory of pods and nodes straight from the metrics store (either
 * naming scheme), falling back to the usage stored by the inventory loop. Other kinds report the
 * stored roll-ups.
 */
export async function usageFor(ctx: K8sDb, opts: { cluster?: string | null; kind?: K8sKind | null; ids: string[] }, now = Date.now()): Promise<K8sUsageResponse> {
  const ids = [...new Set(opts.ids.filter(isObjectId).map((id) => id.toLowerCase()))].slice(0, K8S_LIMITS.maxUsageIds);
  if (!ids.length) return { items: [] };
  const conds: SQL[] = [sql`id in (${inList(ids)})`];
  if (opts.cluster) conds.push(sql`cluster = ${opts.cluster}`);
  if (opts.kind) conds.push(sql`kind = ${opts.kind}`);
  const rows = await query<K8sRow>(ctx, sql`select ${OBJECT_COLUMNS} from k8s_objects where ${and(conds)}`);

  const live = new Map<string, LiveUsage>();
  const groups = new Map<string, { cluster: string; scheme: K8sMetricScheme; pods: K8sRow[]; nodes: K8sRow[] }>();
  for (const r of rows) {
    const scheme = schemeOf(r);
    if (!scheme || (r.kind !== 'Pod' && r.kind !== 'Node')) continue;
    const key = `${r.cluster}\u0000${scheme}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { cluster: r.cluster, scheme, pods: [], nodes: [] }));
    (r.kind === 'Pod' ? g.pods : g.nodes).push(r);
  }
  for (const g of groups.values()) {
    if (g.pods.length) {
      const usage = await livePodUsage(ctx, g.cluster, g.scheme, g.pods, now);
      for (const p of g.pods) {
        const u = usage.get(`${p.namespace}\u0000${p.name}`);
        if (u) live.set(p.id, u);
      }
    }
    if (g.nodes.length) {
      const usage = await liveNodeUsage(ctx, g.scheme, g.nodes.map((n) => n.name), now);
      for (const n of g.nodes) {
        const u = usage.get(n.name);
        if (u) live.set(n.id, u);
      }
    }
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const items: K8sUsageResponse['items'] = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) continue;
    const stored = rowUsage(r, now);
    const l = live.get(r.id);
    let usage: K8sUsage | null = stored;
    if (l && (l.cpu !== null || l.memory !== null)) {
      const limit = r.kind === 'Pod' ? podMemoryLimit(r) : null;
      const pct = limit && l.memory !== null ? Math.round((l.memory / limit) * 1000) / 10 : (stored?.memoryPctOfLimit ?? null);
      usage = {
        cpu: l.cpu ?? stored?.cpu ?? null,
        memory: l.memory ?? stored?.memory ?? null,
        memoryPctOfLimit: pct,
        at: new Date(now).toISOString(),
        ...(Object.keys(l.containers).length ? { containers: l.containers } : stored?.containers ? { containers: stored.containers } : {}),
      };
    }
    items.push({ id: r.id, kind: r.kind as K8sKind, namespace: r.namespace, name: r.name, usage, scheme: schemeOf(r) });
  }
  return { items };
}
