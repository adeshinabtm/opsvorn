import { and, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { siemSignals } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { rowsOf } from '../../search/db';
import { SIEM_SEVERITIES, type SiemSeverity } from '../../shared/siem';
import { WORKLOAD_EVENTS, WORKLOAD_GROUPS, type WorkloadCounts, type WorkloadGroup, type WorkloadHost, type WorkloadOverview, type WorkloadSignal } from '../../shared/workload';

const STEPS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
const MAX_BUCKETS = 60;
const MAX_HOSTS = 500;
const GROUP_OF = new Map<string, WorkloadGroup>(WORKLOAD_EVENTS.map((e) => [e.name, e.group]));

const none = (): WorkloadCounts => ({ programs: 0, files: 0, network: 0, kernel: 0 });
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const rank = (severity: SiemSeverity) => SIEM_SEVERITIES.indexOf(severity);

interface Counted extends Record<string, unknown> {
  host: string;
  name: string;
  bucket: string | number;
  n: number;
}

interface Report extends Record<string, unknown> {
  host: string;
  at: string | number;
  report: Record<string, unknown> | null;
}

/** Hosts whose agent watches programs and files, what it saw, and the open signals about them. */
export async function workloadOverview(ctx: Ctx, opts: { from: number; to: number }): Promise<WorkloadOverview> {
  const { from, to } = opts;
  const step = STEPS.find((s) => (to - from) / s <= MAX_BUCKETS) ?? STEPS[STEPS.length - 1];
  // "source = 'workload'" is written out so that the partial index of these logs is used.
  const seen = sql`source = 'workload' and ts >= ${new Date(from).toISOString()}::timestamptz and ts <= ${new Date(to).toISOString()}::timestamptz and host is not null`;
  const [counted, reports] = await Promise.all([
    ctx.db.execute(sql`
      select host, attributes->'evt'->>'name' as name,
        (floor(extract(epoch from ts) * 1000 / ${step}::bigint) * ${step}::bigint)::bigint as bucket, count(*)::int as n
      from logs where ${seen} group by 1, 2, 3`),
    ctx.db.execute(sql`
      select distinct on (host) host, (extract(epoch from ts) * 1000)::bigint as at, attributes->'workload' as report
      from logs where ${seen} and attributes->'evt'->>'name' = 'workload_report' order by host, ts desc`),
  ]);

  const hosts = new Map<string, WorkloadHost>();
  const hostOf = (name: string) => {
    let host = hosts.get(name);
    if (!host) {
      host = { host: name, reportedAt: null, method: null, rights: null, kernel: null, running: 0, files: 0, missed: 0, events: none(), signals: 0, severity: null };
      hosts.set(name, host);
    }
    return host;
  };

  for (const row of rowsOf<Report>(reports)) {
    const host = hostOf(row.host);
    const report = row.report ?? {};
    host.reportedAt = Number(row.at);
    host.method = report.method === 'audit' ? 'audit' : 'proc';
    host.rights = report.rights === 'own' ? 'own' : 'all';
    host.kernel = typeof report.kernel === 'string' ? report.kernel : null;
    host.running = count(report.running);
    host.files = count(report.files);
    host.missed = count(report.ended_unseen) + count(report.skipped);
  }

  const events = none();
  const buckets = new Map<number, WorkloadCounts>();
  for (const row of rowsOf<Counted>(counted)) {
    const group = GROUP_OF.get(row.name);
    if (!group) continue;
    hostOf(row.host).events[group] += row.n;
    events[group] += row.n;
    const at = Number(row.bucket);
    const bucket = buckets.get(at) ?? none();
    bucket[group] += row.n;
    buckets.set(at, bucket);
  }
  const points = Object.fromEntries(WORKLOAD_GROUPS.map((g) => [g.id, [] as [number, number][]])) as WorkloadOverview['series']['points'];
  for (let at = Math.floor(from / step) * step; at <= to; at += step) {
    for (const g of WORKLOAD_GROUPS) points[g.id].push([at, buckets.get(at)?.[g.id] ?? 0]);
  }

  const names = [...hosts.keys()];
  const about = sql<string>`${siemSignals.groupValues}->>'host'`;
  const rows = names.length
    ? await ctx.db
        .select({
          id: siemSignals.id,
          title: siemSignals.title,
          severity: siemSignals.severity,
          status: siemSignals.status,
          host: about,
          technique: siemSignals.technique,
          count: siemSignals.count,
          lastSeen: siemSignals.lastSeen,
        })
        .from(siemSignals)
        .where(and(ne(siemSignals.status, 'archived'), gte(siemSignals.lastSeen, new Date(from)), lte(siemSignals.firstSeen, new Date(to)), inArray(about, names)))
    : [];
  const signals: WorkloadSignal[] = rows
    .map((r) => ({ ...r, severity: r.severity as SiemSeverity, lastSeen: r.lastSeen.getTime() }))
    .sort((a, b) => rank(b.severity) - rank(a.severity) || b.lastSeen - a.lastSeen);
  for (const signal of signals) {
    const host = hostOf(signal.host);
    host.signals += 1;
    if (!host.severity || rank(signal.severity) > rank(host.severity)) host.severity = signal.severity;
  }

  const worst = (h: WorkloadHost) => (h.severity ? rank(h.severity) + 1 : 0);
  return {
    from,
    to,
    hosts: [...hosts.values()].sort((a, b) => worst(b) - worst(a) || a.host.localeCompare(b.host)).slice(0, MAX_HOSTS),
    events,
    series: { step, points },
    signals: signals.slice(0, 50),
    openSignals: signals.length,
  };
}
