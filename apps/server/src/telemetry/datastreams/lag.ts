/**
 * Consumer lag: offsets per consumer group and partition (produce − commit offsets, from Datadog
 * backlogs, span offsets or the Kafka poller; or lag metrics), lag in seconds (when the produce offset
 * timeline reached the group's committed offset; otherwise lag ÷ produce rate, or the age of the oldest
 * message for queues) and time to drain at the current consume rate.
 */
import { sql, type SQL } from 'drizzle-orm';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { OFFSET_SYSTEMS } from './model';
import { chunks, iso, jsonValue, MINUTE_MS, ms, num, rows, type Executor } from './sql';
import { writeBacklog, type BacklogKind, type BacklogPoint } from './write';


export interface Obs {
  at: number;
  value: number;
}

/** Rates are measured over this window before the evaluation time. */
export const RATE_WINDOW_MS = 10 * 60_000;
/** Depth, age and lag-metric observations older than this are not used. */
const STALE_MS = 15 * 60_000;
/** A commit seen at most this long before the newest produce offset belongs to the same snapshot. */
const SNAPSHOT_SKEW_MS = 30_000;
/** Lag changes smaller than this many seconds of traffic over the rate window are no trend. */
const TREND_NOISE_SECONDS = 10;

/** Index of the last observation at or before `t` (binary search over ascending `at`), or -1. */
function obsIndexAt(list: Obs[] | undefined, t: number): number {
  if (!list?.length || list[0]!.at > t) return -1;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid]!.at <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Last observation at or before `t`. */
export function obsAt(list: Obs[] | undefined, t: number): Obs | null {
  const i = obsIndexAt(list, t);
  return i < 0 ? null : list![i]!;
}

/**
 * The group's offsets as a snapshot at `t`. Pollers read both offsets at once and tracers report every
 * few seconds, so a commit seen with (or after) the newest produce offset is current, and lag in time is
 * measured when it was seen for two reporting intervals: measuring at `t` would add the time since the
 * last poll to every group. A commit older than the produce offsets means the group stopped reporting
 * while messages kept arriving (a stuck or dead consumer): its oldest message keeps aging until `t`, and
 * nothing counts as committed since.
 */
function snapshotOf(commits: Obs[], ci: number, produce: Obs, t: number): { current: boolean; asOf: number } {
  const c = commits[ci]!;
  if (c.at < produce.at - SNAPSHOT_SKEW_MS) return { current: false, asOf: t };
  const interval = ci > 0 ? c.at - commits[ci - 1]!.at : 0;
  return { current: true, asOf: Math.max(c.at, produce.at, t - Math.max(2 * MINUTE_MS, 2 * interval)) };
}

/** Commit rate over the window before `t` of a group whose offsets stopped arriving (nothing committed since). */
function heldRate(commits: Obs[], t: number): number {
  const end = obsAt(commits, t)!;
  const start = obsAt(commits, t - RATE_WINDOW_MS) ?? commits[0]!;
  return t > start.at ? Math.max(0, (end.value - start.value) / ((t - start.at) / 1000)) : 0;
}

/**
 * When the produce offset timeline (high watermarks, which never go back) reached `offset`, interpolated
 * between observations. null when the timeline starts after that (the consumer is further behind than the
 * data) or only reaches it after `until`.
 */
export function timeAtOffset(produce: Obs[], offset: number, until = Infinity): number | null {
  let lo = 0;
  let hi = produce.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (produce[mid]!.value >= offset) hi = mid;
    else lo = mid + 1;
  }
  const o = produce[lo];
  if (!o || o.at > until) return null;
  if (lo === 0) return o.value === offset ? o.at : null;
  const prev = produce[lo - 1]!;
  if (o.value === prev.value) return o.at;
  return prev.at + ((offset - prev.value) / (o.value - prev.value)) * (o.at - prev.at);
}

/** Per-second rate of an offset timeline over [t − window, t]. */
export function offsetRate(list: Obs[] | undefined, t: number, windowMs = RATE_WINDOW_MS): number | null {
  const end = obsAt(list, t);
  if (!end) return null;
  const start = obsAt(list, t - windowMs) ?? list!.find((o) => o.at <= t && o.at >= t - windowMs) ?? null;
  if (!start || end.at - start.at < 30_000) return null;
  return Math.max(0, (end.value - start.value) / ((end.at - start.at) / 1000));
}

/**
 * Seconds the oldest unconsumed message has waited at time `t`: the committed offset is the next message
 * to read, which was produced when the high watermark passed commit + 1.
 */
export function lagSecondsAt(produce: Obs[], commit: number, t: number, fallbackRate: number | null): number | null {
  const p = obsAt(produce, t);
  if (!p) return null;
  if (p.value <= commit) return 0;
  const reached = timeAtOffset(produce, commit + 1, t);
  if (reached !== null) return Math.max(0, (t - reached) / 1000);
  // Further behind than the timeline: extrapolate from the oldest observation at the produce rate.
  const first = produce[0]!;
  const rate = fallbackRate ?? offsetRate(produce, t, Math.max(RATE_WINDOW_MS, t - first.at));
  if (!rate) return null;
  return Math.max(0, (t - first.at) / 1000 + Math.max(0, first.value - commit) / rate);
}

export interface PartitionLag {
  partition: number;
  produce: number | null;
  commit: number | null;
  lag: number;
  lagSeconds: number | null;
}

export type LagTrend = 'caught_up' | 'draining' | 'growing' | 'steady';

export interface GroupLag {
  system: string;
  topic: string;
  /** '' for queues without consumer groups (RabbitMQ, SQS depth). */
  group: string;
  env: string;
  /** Messages behind (offsets) or waiting (queue depth). */
  lag: number;
  lagSeconds: number | null;
  produceRate: number | null;
  consumeRate: number | null;
  /** Seconds until caught up at the current rates (null when not draining). */
  drainSeconds: number | null;
  trend: LagTrend;
  /** offsets | lag_metric | depth */
  basis: 'offsets' | 'lag_metric' | 'depth';
  partitions: PartitionLag[];
  at: number;
}

interface Series {
  /** kind|system|topic|group|partition|env → ascending observations (one per minute, merged across sources). */
  map: Map<string, Obs[]>;
  /** kind|system|topic|group|env → partitions with data. */
  parts: Map<string, number[]>;
  /** system|topic|partition → a produce timeline from any env (offsets do not depend on env). */
  produceAny: Map<string, Obs[]>;
}

const sKey = (kind: string, system: string, topic: string, group: string, partition: number, env: string) => `${kind}|${system}|${topic}|${group}|${partition}|${env}`;

export interface BacklogData extends Series {
  groups: { system: string; topic: string; group: string; env: string }[];
  queues: { system: string; topic: string; env: string }[];
}

export interface BacklogRow {
  system: string;
  topic: string;
  group: string;
  partition: number;
  kind: string;
  env: string;
  value: number;
  at: number;
}

/**
 * Builds the per-series timelines from observations sorted by time (all sources merged: offsets keep
 * their maximum per minute and never go back, lag / depth / age keep the latest value of the minute).
 */
export function buildBacklog(sorted: BacklogRow[]): BacklogData {
  const map = new Map<string, Obs[]>();
  const parts = new Map<string, Set<number>>();
  const produceAny = new Map<string, Obs[]>();
  const groups = new Map<string, { system: string; topic: string; group: string; env: string }>();
  const queues = new Map<string, { system: string; topic: string; env: string }>();
  for (const r of sorted) {
    const k = sKey(r.kind, r.system, r.topic, r.group, r.partition, r.env);
    let list = map.get(k);
    if (!list) {
      list = [];
      map.set(k, list);
      const pk = `${r.kind}|${r.system}|${r.topic}|${r.group}|${r.env}`;
      const set = parts.get(pk) ?? new Set<number>();
      set.add(r.partition);
      parts.set(pk, set);
      if (r.kind === 'produce') {
        const ak = `${r.system}|${r.topic}|${r.partition}`;
        if (!produceAny.has(ak)) produceAny.set(ak, list);
      }
    }
    const last = list[list.length - 1];
    const offsets = r.kind === 'produce' || r.kind === 'commit';
    if (last && Math.floor(last.at / 60_000) === Math.floor(r.at / 60_000)) {
      if (offsets) {
        last.value = Math.max(last.value, r.value);
        last.at = Math.max(last.at, r.at);
      } else if (r.at >= last.at) {
        last.value = r.value;
        last.at = r.at;
      }
    } else if (offsets && last && r.value < last.value) list.push({ at: r.at, value: last.value });
    else list.push({ at: r.at, value: r.value });
    if (r.kind === 'commit' || r.kind === 'lag' || (r.kind === 'age' && r.group)) {
      groups.set(`${r.system}|${r.topic}|${r.group}|${r.env}`, { system: r.system, topic: r.topic, group: r.group, env: r.env });
    } else if (r.kind === 'depth' || r.kind === 'age') queues.set(`${r.system}|${r.topic}|${r.env}`, { system: r.system, topic: r.topic, env: r.env });
  }
  const partLists = new Map<string, number[]>();
  for (const [k, v] of parts) partLists.set(k, [...v].sort((a, b) => a - b));
  return { map, parts: partLists, produceAny, groups: [...groups.values()], queues: [...queues.values()] };
}

/** Loads dsm_backlog rows in [from, to]; with `env`, env-less observations count for that env. */
export async function loadBacklog(db: Executor, opts: { from: number; to: number; system?: string; topic?: string; group?: string; env?: string }): Promise<BacklogData> {
  const where: SQL[] = [sql`ts >= ${iso(opts.from - 60_000)}::timestamptz`, sql`ts <= ${iso(opts.to)}::timestamptz`];
  if (opts.system) where.push(sql`system = ${opts.system}`);
  if (opts.topic) where.push(sql`topic = ${opts.topic}`);
  // Produce offsets have no group: keep them when filtering by group.
  if (opts.group !== undefined) where.push(sql`(group_name = ${opts.group} or kind = 'produce')`);
  if (opts.env) where.push(sql`(env = ${opts.env} or env = '')`);
  const found = await rows<{ system: string; topic: string; group_name: string; partition: unknown; kind: string; env: string; value: unknown; at: unknown }>(
    db,
    sql`select system, topic, group_name, partition, kind, env, value, at from dsm_backlog where ${sql.join(where, sql` and `)} order by at`,
  );
  return buildBacklog(
    found.map((r) => ({
      system: r.system,
      topic: r.topic,
      group: r.group_name,
      partition: num(r.partition),
      kind: r.kind,
      env: opts.env ?? r.env,
      value: num(r.value),
      at: num(r.at),
    })),
  );
}

function partitionsOf(data: Series, kind: string, system: string, topic: string, group: string, env: string): number[] {
  return data.parts.get(`${kind}|${system}|${topic}|${group}|${env}`) ?? [];
}

/** Produce timeline of a partition: the same env first, then any env. */
function produceOf(data: Series, system: string, topic: string, partition: number, env: string): Obs[] | undefined {
  const own = data.map.get(sKey('produce', system, topic, '', partition, env));
  if (own?.length) return own;
  return data.produceAny.get(`${system}|${topic}|${partition}`);
}

export interface Rates {
  /** system|topic → messages per second published (dsm_stats out nodes). */
  produce: Map<string, number>;
  /** system|topic|group → messages per second consumed (dsm_stats in nodes). */
  consume: Map<string, number>;
}

/** Lag of one consumer group (or queue) at time `t`. */
export function groupLagAt(data: Series, target: { system: string; topic: string; group: string; env: string }, t: number, rates?: Rates): GroupLag | null {
  const { system, topic, group, env } = target;
  const statProduce = rates?.produce.get(`${system}|${topic}`) ?? null;
  const statConsume = rates?.consume.get(`${system}|${topic}|${group}`) ?? null;
  const base = { system, topic, group, env, at: t };

  const commitParts = partitionsOf(data, 'commit', system, topic, group, env);
  const offsetParts: PartitionLag[] = [];
  let produceRate = 0;
  let consumeRate = 0;
  let haveProduceRate = false;
  let haveConsumeRate = false;
  for (const partition of commitParts) {
    const commits = data.map.get(sKey('commit', system, topic, group, partition, env));
    const ci = obsIndexAt(commits, t);
    const c = ci < 0 ? null : commits![ci]!;
    const produce = produceOf(data, system, topic, partition, env);
    const p = obsAt(produce, t);
    if (!c || !p) continue;
    const lag = Math.max(0, p.value - c.value);
    const snap = snapshotOf(commits!, ci, p, t);
    const pr = offsetRate(produce, t);
    const cr = snap.current ? offsetRate(commits, t) : heldRate(commits!, t);
    if (pr !== null) {
      produceRate += pr;
      haveProduceRate = true;
    }
    if (cr !== null) {
      consumeRate += cr;
      haveConsumeRate = true;
    }
    offsetParts.push({ partition, produce: p.value, commit: c.value, lag, lagSeconds: lagSecondsAt(produce!, c.value, snap.asOf, pr) });
  }
  if (offsetParts.length) {
    const lag = offsetParts.reduce((s, p) => s + p.lag, 0);
    const secs = offsetParts.map((p) => p.lagSeconds).filter((v): v is number => v !== null);
    return withDrain({
      ...base,
      lag,
      lagSeconds: secs.length ? Math.max(...secs) : null,
      produceRate: haveProduceRate ? produceRate : statProduce,
      consumeRate: haveConsumeRate ? consumeRate : statConsume,
      drainSeconds: null,
      trend: 'steady',
      basis: 'offsets',
      partitions: offsetParts,
    });
  }

  // Lag metrics: per partition, or a total (partition -1) when that is all there is.
  const lagParts = partitionsOf(data, 'lag', system, topic, group, env);
  const fresh = (o: Obs | null) => (o && t - o.at <= STALE_MS ? o : null);
  const ageAt = (g: string, partition: number) => fresh(obsAt(data.map.get(sKey('age', system, topic, g, partition, env)), t));
  if (lagParts.length) {
    const perPartition = lagParts.filter((p) => p >= 0);
    const use = perPartition.length ? perPartition : lagParts;
    const parts: PartitionLag[] = [];
    for (const partition of use) {
      const o = fresh(obsAt(data.map.get(sKey('lag', system, topic, group, partition, env)), t));
      if (!o) continue;
      const age = ageAt(group, partition);
      const produce = produceOf(data, system, topic, partition, env);
      const p = obsAt(produce, t);
      const secs = age ? age.value : p && produce ? lagSecondsAt(produce, p.value - o.value, t, offsetRate(produce, t)) : null;
      parts.push({ partition, produce: p?.value ?? null, commit: p ? p.value - o.value : null, lag: Math.max(0, o.value), lagSeconds: secs });
    }
    if (parts.length) {
      const lag = parts.reduce((s, p) => s + p.lag, 0);
      const secs = parts.map((p) => p.lagSeconds).filter((v): v is number => v !== null);
      const groupAge = ageAt(group, -1);
      return withDrain({
        ...base,
        lag,
        lagSeconds: groupAge ? groupAge.value : secs.length ? Math.max(...secs) : statProduce ? lag / statProduce : lag === 0 ? 0 : null,
        produceRate: statProduce,
        consumeRate: statConsume,
        drainSeconds: null,
        trend: 'steady',
        basis: 'lag_metric',
        partitions: parts,
      });
    }
  }

  // Queues: depth (messages waiting) and the age of the oldest message.
  const depth = fresh(obsAt(data.map.get(sKey('depth', system, topic, '', -1, env)), t));
  const age = ageAt('', -1);
  if (depth || age) {
    const lag = Math.max(0, depth?.value ?? 0);
    return withDrain({
      ...base,
      lag,
      // Little's law when only the depth is known: waiting time ≈ depth ÷ arrival rate.
      lagSeconds: age ? age.value : statProduce ? lag / statProduce : lag === 0 ? 0 : null,
      produceRate: statProduce,
      consumeRate: statConsume,
      drainSeconds: null,
      trend: 'steady',
      basis: 'depth',
      partitions: [],
    });
  }
  return null;
}

function withDrain(g: GroupLag): GroupLag {
  if (g.lag <= 0) return { ...g, drainSeconds: 0, trend: 'caught_up' };
  if (g.consumeRate === null || g.produceRate === null) return { ...g, drainSeconds: null, trend: 'steady' };
  const net = g.consumeRate - g.produceRate;
  // Offsets are sampled at slightly different moments, consumers jitter and batch consumers commit in steps:
  // only call it a trend when it would move the lag by a tenth of itself, and by ten seconds of traffic,
  // over the rate window.
  const noise = Math.max(g.lag * 0.1, TREND_NOISE_SECONDS * Math.max(g.produceRate, g.consumeRate), 1) / (RATE_WINDOW_MS / 1000);
  if (net > noise) return { ...g, drainSeconds: g.lag / net, trend: 'draining' };
  if (net < -noise) return { ...g, drainSeconds: null, trend: 'growing' };
  return { ...g, drainSeconds: null, trend: 'steady' };
}

/** Every consumer group and queue with lag data at time `t`. */
export function allGroupLags(data: BacklogData, t: number, rates?: Rates): GroupLag[] {
  const out: GroupLag[] = [];
  const seen = new Set<string>();
  for (const g of data.groups) {
    const l = groupLagAt(data, g, t, rates);
    if (l) {
      out.push(l);
      seen.add(`${g.system}|${g.topic}|${g.env}`);
    }
  }
  for (const q of data.queues) {
    // A queue whose consumers report group lag already is covered by those rows.
    if (seen.has(`${q.system}|${q.topic}|${q.env}`) && OFFSET_SYSTEMS.has(q.system)) continue;
    const l = groupLagAt(data, { ...q, group: '' }, t, rates);
    if (l) out.push(l);
  }
  return out.sort((a, b) => (b.lagSeconds ?? -1) - (a.lagSeconds ?? -1) || b.lag - a.lag);
}

/**
 * Lag of one group over time (for charts): the peak of each window, at its end. Sampled at the end of
 * every minute in the window (offsets are kept per minute; at most 30 samples) and at its end, so a batch
 * consumer reads the lag it reaches before each commit rather than wherever a sample falls in its cycle.
 */
export function groupLagTimeline(data: Series, target: { system: string; topic: string; group: string; env: string }, windows: Array<[number, number]>, rates?: Rates): { t: number; lag: number | null; lagSeconds: number | null }[] {
  return windows.map(([start, end]) => {
    const every = Math.max(1, Math.ceil((end - start) / 30 / MINUTE_MS)) * MINUTE_MS;
    const samples: number[] = [];
    for (let t = Math.floor(start / every) * every + every - 1; t < end; t += every) if (t > start) samples.push(t);
    samples.push(end);
    let lag: number | null = null;
    let lagSeconds: number | null = null;
    for (const t of samples) {
      const l = groupLagAt(data, target, t, rates);
      if (!l) continue;
      lag = Math.max(lag ?? 0, l.lag);
      if (l.lagSeconds !== null) lagSeconds = Math.max(lagSeconds ?? 0, l.lagSeconds);
    }
    return { t: end, lag, lagSeconds };
  });
}

/**
 * Messages written to a topic (`produce`) or committed by a group (`commit`) between consecutive
 * `edges`, from the offsets: each partition's counter increase, from the env that saw the most (one
 * cluster can be reported under several env tags). Null without offsets. This is the throughput of
 * topics and groups that are polled but not traced.
 */
export function offsetCounts(data: Series, kind: 'produce' | 'commit', target: { system: string; topic: string; group: string }, edges: number[]): number[] | null {
  const group = kind === 'produce' ? '' : target.group;
  const prefix = `${kind}|${target.system}|${target.topic}|${group}|`;
  const perPartition = new Map<number, number[]>();
  for (const [pk, partitions] of data.parts) {
    if (!pk.startsWith(prefix)) continue;
    const env = pk.slice(prefix.length);
    for (const partition of partitions) {
      const list = data.map.get(sKey(kind, target.system, target.topic, group, partition, env));
      if (!list?.length) continue;
      const first = list[0]!;
      const counts = edges.slice(1).map((end, i) => {
        const b = obsAt(list, end);
        const a = obsAt(list, edges[i]!) ?? (first.at < end ? first : null);
        return a && b ? Math.max(0, b.value - a.value) : 0;
      });
      const cur = perPartition.get(partition);
      perPartition.set(partition, cur ? cur.map((v, i) => Math.max(v, counts[i]!)) : counts);
    }
  }
  if (!perPartition.size) return null;
  const out = new Array<number>(Math.max(0, edges.length - 1)).fill(0);
  for (const counts of perPartition.values()) counts.forEach((v, i) => (out[i]! += v));
  return out;
}

/**
 * Messages per second written to a topic (`produce`) or committed by a group (`commit`) in each time
 * window: per partition, the counter increase between the polls that bound the window over the time
 * between them, from the env that saw the most. Every poll interval counts in one window, and windows
 * between sparse polls read the rate across them. A window that ends after the latest poll ends at it
 * instead while the next poll is due (from the poll nearest its start), without the newest minute while
 * it is still filling (its row holds the minute's latest poll so far, out of step with the rows before
 * it): the newest bucket then spans whole polled minutes, so a batch consumer's commits count once per
 * step. Null without offsets.
 */
export function offsetRates(data: Series, kind: 'produce' | 'commit', target: { system: string; topic: string; group: string }, windows: Array<[number, number]>): number[] | null {
  const group = kind === 'produce' ? '' : target.group;
  const prefix = `${kind}|${target.system}|${target.topic}|${group}|`;
  const perPartition = new Map<number, number[]>();
  for (const [pk, partitions] of data.parts) {
    if (!pk.startsWith(prefix)) continue;
    const env = pk.slice(prefix.length);
    for (const partition of partitions) {
      const list = data.map.get(sKey(kind, target.system, target.topic, group, partition, env));
      if (!list?.length) continue;
      const rates = windows.map(([start, end]) => {
        if (end <= start) return 0;
        let last = list.length - 1;
        const newest = list[last]!;
        if (last > 0 && newest.at <= end && newest.at - list[last - 1]!.at < MINUTE_MS && Math.floor(newest.at / MINUTE_MS) === Math.floor(end / MINUTE_MS)) last--;
        let s = start;
        let e = end;
        let moved = false;
        const lastAt = list[last]!.at;
        if (e > lastAt) {
          const due = Math.max(3 * MINUTE_MS, last > 0 ? 2 * (lastAt - list[last - 1]!.at) : 0);
          if (e - lastAt <= due) {
            s -= e - lastAt;
            moved = true;
          }
          // Reporting stopped: nothing is known after the last poll.
          else if (s >= lastAt) return 0;
          e = lastAt;
        }
        let b = Math.min(obsIndexAt(list, e), last);
        if (b < 0) return 0;
        let a = Math.min(Math.max(0, obsIndexAt(list, s)), b);
        // A window moved back to the last poll starts at the poll nearest its start: polls drift and change
        // phase (a restarted poller), and one just after the start would otherwise add a whole interval.
        if (moved && a + 1 < b && list[a + 1]!.at - s < s - list[a]!.at) a++;
        if (a === b) {
          // No poll inside the window: the rate between the polls around it.
          if (b < last) b++;
          else if (b > 0) a = b - 1;
          else return 0;
        }
        const secs = (list[b]!.at - list[a]!.at) / 1000;
        return secs > 0 ? Math.max(0, (list[b]!.value - list[a]!.value) / secs) : 0;
      });
      const cur = perPartition.get(partition);
      perPartition.set(partition, cur ? cur.map((v, i) => Math.max(v, rates[i]!)) : rates);
    }
  }
  if (!perPartition.size) return null;
  const out = new Array<number>(windows.length).fill(0);
  for (const rates of perPartition.values()) rates.forEach((v, i) => (out[i]! += v));
  return out;
}

export interface OffsetTotals {
  /** system|topic → messages written in the range. */
  produced: Map<string, number>;
  /** system|topic|group → messages committed in the range. */
  committed: Map<string, number>;
}

/** Messages written per topic and committed per group in [from, to], from the offsets (see offsetCounts). */
export async function loadOffsetTotals(db: Executor, opts: { from: number; to: number; system?: string; env?: string }): Promise<OffsetTotals> {
  const where: SQL[] = [
    sql`kind in ('produce', 'commit')`,
    sql`ts >= ${iso(Math.floor(opts.from / MINUTE_MS) * MINUTE_MS)}::timestamptz`,
    sql`ts <= ${iso(opts.to)}::timestamptz`,
    sql`at >= ${opts.from}`,
    sql`at <= ${opts.to}`,
  ];
  if (opts.system) where.push(sql`system = ${opts.system}`);
  if (opts.env) where.push(sql`(env = ${opts.env} or env = '')`);
  const found = await rows<{ kind: string; system: string; topic: string; group_name: string; n: unknown }>(
    db,
    sql`select kind, system, topic, group_name, sum(n) as n from (
          select kind, system, topic, group_name, partition, max(n) as n from (
            select kind, system, topic, group_name, partition, env, max(value) - min(value) as n
            from dsm_backlog where ${sql.join(where, sql` and `)}
            group by kind, system, topic, group_name, partition, env
          ) per_env group by kind, system, topic, group_name, partition
        ) per_partition group by kind, system, topic, group_name`,
  );
  const out: OffsetTotals = { produced: new Map(), committed: new Map() };
  for (const r of found) {
    const n = Math.max(0, num(r.n));
    if (r.kind === 'produce') out.produced.set(`${r.system}|${r.topic}`, (out.produced.get(`${r.system}|${r.topic}`) ?? 0) + n);
    else out.committed.set(`${r.system}|${r.topic}|${r.group_name}`, n);
  }
  return out;
}

/** Throughput per topic (published) and per topic and group (consumed) from dsm_stats, per second. */
export async function loadRates(db: Executor, at: number, windowMs = RATE_WINDOW_MS, filter: { system?: string; topic?: string; env?: string } = {}): Promise<Rates> {
  const where: SQL[] = [sql`s.res = 60`, sql`s.ts >= ${iso(at - windowMs)}::timestamptz`, sql`s.ts < ${iso(at)}::timestamptz`];
  if (filter.system) where.push(sql`p.system = ${filter.system}`);
  if (filter.topic) where.push(sql`p.destination = ${filter.topic}`);
  if (filter.env) where.push(sql`s.env = ${filter.env}`);
  const found = await rows<{ system: string; destination: string; group_name: string; direction: string; messages: unknown }>(
    db,
    sql`select p.system, p.destination, p.group_name, p.direction, sum(s.messages) as messages
        from dsm_stats s join dsm_pathways p on p.hash = s.pathway
        where ${sql.join(where, sql` and `)}
          and (s.source = 'dd' or not exists (select 1 from dsm_stats d where d.res = s.res and d.node = s.node and d.ts = s.ts and d.env = s.env and d.source = 'dd'))
        group by p.system, p.destination, p.group_name, p.direction`,
  );
  const rates: Rates = { produce: new Map(), consume: new Map() };
  const secs = windowMs / 1000;
  for (const r of found) {
    const v = num(r.messages) / secs;
    if (r.direction === 'out') rates.produce.set(`${r.system}|${r.destination}`, (rates.produce.get(`${r.system}|${r.destination}`) ?? 0) + v);
    else rates.consume.set(`${r.system}|${r.destination}|${r.group_name}`, (rates.consume.get(`${r.system}|${r.destination}|${r.group_name}`) ?? 0) + v);
  }
  return rates;
}

// ---------------------------------------------------------------- lag metrics reader

interface LagMetric {
  name: string;
  kind: BacklogKind;
  system: string;
  topic: string[];
  group: string[];
  partition: string[];
  /** Series to add up per topic (RabbitMQ ready + unacknowledged ...). */
  sum?: boolean;
}

/** Metrics already sent by collectors that describe consumer lag or queue depth. */
export const LAG_METRICS: LagMetric[] = [
  { name: 'kafka.consumer_group.lag', kind: 'lag', system: 'kafka', topic: ['topic'], group: ['group', 'consumer_group'], partition: ['partition'] },
  { name: 'kafka.consumer_group.lag_sum', kind: 'lag', system: 'kafka', topic: ['topic'], group: ['group', 'consumer_group'], partition: [] },
  { name: 'kafka_consumergroup_lag', kind: 'lag', system: 'kafka', topic: ['topic'], group: ['consumergroup', 'group'], partition: ['partition'] },
  { name: 'kafka_consumergroup_lag_sum', kind: 'lag', system: 'kafka', topic: ['topic'], group: ['consumergroup', 'group'], partition: [] },
  { name: 'kafka.consumer_lag', kind: 'lag', system: 'kafka', topic: ['topic'], group: ['consumer_group', 'group'], partition: ['partition'] },
  { name: 'kafka.estimated_consumer_lag', kind: 'age', system: 'kafka', topic: ['topic'], group: ['consumer_group', 'group'], partition: ['partition'] },
  { name: 'rabbitmq.queue.messages', kind: 'depth', system: 'rabbitmq', topic: ['rabbitmq_queue', 'queue', 'rabbitmq.queue.name'], group: [], partition: [] },
  { name: 'rabbitmq.message.current', kind: 'depth', system: 'rabbitmq', topic: ['rabbitmq.queue.name', 'queue'], group: [], partition: [], sum: true },
  { name: 'rabbitmq_queue_messages', kind: 'depth', system: 'rabbitmq', topic: ['queue'], group: [], partition: [] },
  { name: 'aws.sqs.approximate_number_of_messages_visible', kind: 'depth', system: 'sqs', topic: ['queuename', 'queue_name', 'QueueName', 'queue'], group: [], partition: [] },
  { name: 'aws.sqs.approximate_age_of_oldest_message', kind: 'age', system: 'sqs', topic: ['queuename', 'queue_name', 'QueueName', 'queue'], group: [], partition: [] },
];

const pick = (tags: Record<string, string>, keys: string[]) => {
  for (const k of keys) if (tags[k]) return tags[k]!;
  return '';
};

/**
 * dsm.lag-metrics: copies lag and depth metrics written since the watermark into dsm_backlog (source
 * metrics), so lag shows up for groups whose services are not traced. Returns the points written.
 */
export async function readLagMetrics(ctx: Pick<Ctx, 'db'>, opts: { since: number; until: number }): Promise<number> {
  const names = LAG_METRICS.map((m) => m.name);
  const found = await rows<{ name: string; tags: unknown; ts: unknown; last: unknown }>(
    ctx.db,
    sql`select s.name, s.tags, p.ts, p.last from metric_series s join metric_points p on p.series_id = s.id
        where s.name in (${sql.join(
          names.map((n) => sql`${n}`),
          sql`, `,
        )}) and p.ts >= ${iso(opts.since)}::timestamptz and p.ts < ${iso(opts.until)}::timestamptz
        order by p.ts`,
  );
  if (!found.length) return 0;
  const defs = new Map(LAG_METRICS.map((m) => [m.name, m]));
  const summed = new Map<string, BacklogPoint>();
  const points: BacklogPoint[] = [];
  for (const r of found) {
    const def = defs.get(r.name);
    if (!def) continue;
    const tags = jsonValue<Record<string, string>>(r.tags, {});
    const topic = pick(tags, def.topic);
    if (!topic) continue;
    const partition = def.partition.length ? Number(pick(tags, def.partition)) : -1;
    const point: BacklogPoint = {
      system: def.system,
      topic,
      group: pick(tags, def.group),
      partition: Number.isInteger(partition) ? partition : -1,
      kind: def.kind,
      env: tags.env ?? '',
      value: num(r.last),
      atMs: ms(r.ts),
    };
    if (def.sum) {
      const k = `${point.system}|${point.topic}|${point.env}|${point.atMs}`;
      const cur = summed.get(k);
      if (cur) cur.value += point.value;
      else summed.set(k, point);
    } else points.push(point);
  }
  points.push(...summed.values());
  let written = 0;
  for (const part of chunks(points, 5000)) written += await writeBacklog(ctx.db, part, 'metrics');
  return written;
}

const LAG_WATERMARK = 'dsm.lag_metrics.watermark';

/** dsm.lag-metrics: reads lag and depth metrics written since the last run (re-reading a short overlap). */
export async function syncLagMetrics(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<number> {
  const saved = await getSetting<number | null>(ctx.db, LAG_WATERMARK, null);
  const since = typeof saved === 'number' && saved > now - 60 * MINUTE_MS ? saved - 3 * MINUTE_MS : now - 60 * MINUTE_MS;
  const written = await readLagMetrics(ctx, { since, until: now + MINUTE_MS });
  await setSetting(ctx.db, LAG_WATERMARK, now);
  return written;
}
