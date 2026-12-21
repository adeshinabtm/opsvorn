// Polls an AWS account (leader only): CloudWatch metrics of the namespaces no metric stream
// delivers (ListMetrics + GetMetricData), running EC2 instances → host inventory, and resource
// tags (GetResources) → metric tags and tag filters.
//
// Each closed period is read once; the recent periods are re-read on the next polls and only the
// datapoints that grew (late data) are stored again, as deltas, because the metric store adds a
// second write of the same point to the first one.
import { eq, like } from 'drizzle-orm';
import { cloudAccounts, settings } from '../../db/schema';
import { type Ctx, getSetting, setSetting } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { AWS_ACCOUNT_ID_RE, AWS_POLL_STATISTICS, type AwsAccountConfig, type AwsPollRegionSummary, type AwsPollSummary, estimateAwsCost } from '../../shared/aws';
import type { HostReport } from '../../shared/infrastructure';
import { markCloudAccount } from '../cloud/accounts';
import type { CloudPollOutcome, OpenCloudAccount } from '../cloud/registry';
import { recordHosts } from '../hosts/store';
import type { MetricSampleInput } from '../metrics/store';
import { type AwsClient, describeAwsError, flattenQuery, getCallerIdentity } from './client';
import { AwsCredentialsError } from './credentials';
import { AWS_MAX_PAST_MS, type CloudWatchDatum, datumToSamples, storeAwsMetrics } from './metrics';
import { type AccountCredentials, accountCredentials, type AwsDeps, regionClient } from './session';
import { awsState } from './state';
import { hasResourceDimension, loadResourceTags, lookupResourceTags, matchesTagFilters, normalizeAwsTags, parseTagFilters, type ResourceTagIndex, type TagFilter } from './tags';
import { child, children, find, members, textOf, type XmlNode } from './xml';

const MINUTE = 60_000;
/** A period is read once it has been closed this long. */
const SETTLE_MS = MINUTE;
const TAGS_TTL_MS = 15 * MINUTE;
const LIST_TTL_MS = 15 * MINUTE;
const IDENTITY_TTL_MS = 60 * MINUTE;
/** A namespace a metric stream delivered within this window is not polled. */
export const STREAM_FRESH_MS = 15 * MINUTE;
const MAX_QUERIES_PER_CALL = 500;
const MAX_LIST_PAGES = 200;
const MAX_EC2_PAGES = 50;
const MAX_DATA_PAGES = 20;
const METRIC_CALLS_IN_PARALLEL = 3;
/** Statistics read per metric; together they make the same summary a metric stream delivers. */
const STATS = ['SampleCount', 'Sum', 'Minimum', 'Maximum'] as const;
const POLL_KEY_PREFIX = 'aws.poll.';

export interface ListedMetric {
  namespace: string;
  metricName: string;
  dimensions: Record<string, string>;
}

interface Ledger {
  /** Earliest period start whose stored values are known (re-reads never start before it). */
  since: number;
  stored: Map<string, { count: number; sum: number }>;
}

interface AccountMemory {
  identity: { at: number; account: string; arn: string } | null;
  ledgers: Map<string, Ledger>;
  lists: Map<string, { at: number; metrics: ListedMetric[]; truncated: boolean }>;
  tags: Map<string, ResourceTagIndex>;
}

interface StoredPoll {
  watermarks: Record<string, number>;
  summary: AwsPollSummary | null;
}

const memories = new WeakMap<Ctx, Map<string, AccountMemory>>();

function memoryFor(ctx: Ctx, accountId: string): AccountMemory {
  let byAccount = memories.get(ctx);
  if (!byAccount) {
    byAccount = new Map();
    memories.set(ctx, byAccount);
  }
  let m = byAccount.get(accountId);
  if (!m) {
    m = { identity: null, ledgers: new Map(), lists: new Map(), tags: new Map() };
    byAccount.set(accountId, m);
  }
  return m;
}

/** Forgets what the poller remembers about an account (after it is edited or deleted). */
export function forgetAwsAccount(ctx: Ctx, accountId: string): void {
  memories.get(ctx)?.delete(accountId);
}

export const pollSettingKey = (cloudAccountId: string) => `${POLL_KEY_PREFIX}${cloudAccountId}`;

/** Summaries of the last polls of every AWS account. */
export async function pollSummaries(ctx: Ctx): Promise<AwsPollSummary[]> {
  const rows = await ctx.db.select().from(settings).where(like(settings.key, `${POLL_KEY_PREFIX}%`));
  return rows.map((r) => (r.value as StoredPoll | null)?.summary ?? null).filter((s): s is AwsPollSummary => Boolean(s));
}

export async function deletePollState(ctx: Ctx, cloudAccountId: string): Promise<void> {
  await ctx.db.delete(settings).where(eq(settings.key, pollSettingKey(cloudAccountId)));
}

// ---------------------------------------------------------------- selection

const globRe = (glob: string) => new RegExp(`^${glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

function metricFilter(config: AwsAccountConfig): (m: ListedMetric) => boolean {
  const compiled = new Map<string, { include: RegExp[]; exclude: RegExp[] }>();
  for (const [ns, f] of Object.entries(config.metricFilters ?? {})) {
    compiled.set(ns, { include: (f.include ?? []).map(globRe), exclude: (f.exclude ?? []).map(globRe) });
  }
  return (m) => {
    const f = compiled.get(m.namespace);
    if (!f) return true;
    if (f.include.length && !f.include.some((re) => re.test(m.metricName))) return false;
    return !f.exclude.some((re) => re.test(m.metricName));
  };
}

/** Metric identity: namespace, name and sorted dimensions. */
export function metricKey(m: ListedMetric): string {
  const dims = Object.keys(m.dimensions)
    .sort()
    .map((k) => `${k}=${m.dimensions[k]}`)
    .join(',');
  return `${m.namespace}|${m.metricName}|${dims}`;
}

/** CloudWatch does not return units with GetMetricData: the units of common metrics. */
export function guessUnit(namespace: string, metricName: string): string | null {
  if (/Utilization$|Percent(age)?$|^CPUCreditBalance$/.test(metricName)) return /CPUCredit/.test(metricName) ? null : 'Percent';
  if (/Bytes|^Network(In|Out)$|^BucketSizeBytes$/.test(metricName)) return 'Bytes';
  if (namespace === 'AWS/Lambda' && /Duration$|IteratorAge$/.test(metricName)) return 'Milliseconds';
  if (/^(Latency|TargetResponseTime|ReadLatency|WriteLatency)$/.test(metricName)) return namespace === 'AWS/ApiGateway' ? 'Milliseconds' : 'Seconds';
  if (/^(IntegrationLatency|SuccessfulRequestLatency)$/.test(metricName)) return 'Milliseconds';
  if (/^ApproximateAgeOfOldestMessage$/.test(metricName)) return 'Seconds';
  return null;
}

// ---------------------------------------------------------------- AWS calls

function parseDimensions(node: XmlNode | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of members(node)) {
    const name = textOf(d, 'Name');
    if (name) out[name] = textOf(d, 'Value') ?? '';
  }
  return out;
}

/** ListMetrics (metrics active in the last 3 hours) for a namespace, or every namespace. */
export async function listMetrics(client: AwsClient, namespace: string | null, maxPages = MAX_LIST_PAGES): Promise<{ metrics: ListedMetric[]; truncated: boolean }> {
  const metrics: ListedMetric[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const params: Array<[string, string]> = [['RecentlyActive', 'PT3H']];
    if (namespace) params.push(['Namespace', namespace]);
    if (token) params.push(['NextToken', token]);
    const doc = await client.query('monitoring', 'ListMetrics', params);
    const result = find(doc, 'ListMetricsResponse/ListMetricsResult');
    for (const m of members(child(result, 'Metrics'))) {
      const ns = textOf(m, 'Namespace');
      const name = textOf(m, 'MetricName');
      if (ns && name) metrics.push({ namespace: ns, metricName: name, dimensions: parseDimensions(child(m, 'Dimensions')) });
    }
    token = textOf(result, 'NextToken') || undefined;
    pages++;
  } while (token && pages < maxPages);
  return { metrics, truncated: Boolean(token) };
}

interface Aggregate {
  count?: number;
  sum?: number;
  min?: number;
  max?: number;
}

export interface MetricDataRead {
  /** Per metric (index into the request), period start → statistics. */
  values: Map<number, Map<number, Aggregate>>;
  /** Queries AWS answered with Forbidden or InternalError. */
  failed: Array<{ metric: ListedMetric; status: string; message: string }>;
}

/** GetMetricData for up to 125 metrics (4 statistics each), following NextToken. */
export async function getMetricData(client: AwsClient, metrics: ListedMetric[], start: number, end: number, periodSeconds: number): Promise<MetricDataRead> {
  if (metrics.length * STATS.length > MAX_QUERIES_PER_CALL) throw new Error(`at most ${MAX_QUERIES_PER_CALL / STATS.length} metrics per GetMetricData call`);
  const queries = metrics.flatMap((m, i) =>
    STATS.map((stat, j) => ({
      Id: `m${i}_${j}`,
      MetricStat: {
        Metric: { Namespace: m.namespace, MetricName: m.metricName, Dimensions: Object.entries(m.dimensions).map(([Name, Value]) => ({ Name, Value })) },
        Period: periodSeconds,
        Stat: stat,
      },
      ReturnData: true,
    })),
  );
  const out: MetricDataRead = { values: new Map(), failed: [] };
  const failedIds = new Set<number>();
  let token: string | undefined;
  let pages = 0;
  do {
    const params = flattenQuery({ MetricDataQueries: queries, StartTime: new Date(start), EndTime: new Date(end), ScanBy: 'TimestampAscending', NextToken: token });
    const doc = await client.query('monitoring', 'GetMetricData', params);
    const result = find(doc, 'GetMetricDataResponse/GetMetricDataResult');
    for (const r of members(child(result, 'MetricDataResults'))) {
      const id = /^m(\d+)_(\d)$/.exec(textOf(r, 'Id') ?? '');
      if (!id) continue;
      const mi = Number(id[1]);
      const stat = STATS[Number(id[2])];
      if (!metrics[mi] || !stat) continue;
      const status = textOf(r, 'StatusCode') ?? 'Complete';
      if (status === 'Forbidden' || status === 'InternalError') {
        if (!failedIds.has(mi)) {
          failedIds.add(mi);
          const message = members(child(r, 'Messages'))
            .map((m) => textOf(m, 'Value'))
            .filter(Boolean)
            .join('; ');
          out.failed.push({ metric: metrics[mi]!, status, message });
        }
        continue;
      }
      const ts = members(child(r, 'Timestamps')).map((n) => Date.parse(n.text.trim()));
      const vals = members(child(r, 'Values')).map((n) => Number(n.text.trim()));
      let byTs = out.values.get(mi);
      if (!byTs) {
        byTs = new Map();
        out.values.set(mi, byTs);
      }
      for (let k = 0; k < ts.length && k < vals.length; k++) {
        const t = ts[k]!;
        const v = vals[k]!;
        if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
        let agg = byTs.get(t);
        if (!agg) {
          agg = {};
          byTs.set(t, agg);
        }
        if (stat === 'SampleCount') agg.count = v;
        else if (stat === 'Sum') agg.sum = v;
        else if (stat === 'Minimum') agg.min = v;
        else agg.max = v;
      }
    }
    token = textOf(result, 'NextToken') || undefined;
    pages++;
  } while (token && pages < MAX_DATA_PAGES);
  return out;
}

function ec2Arch(raw: string | undefined): string | undefined {
  if (raw === 'x86_64') return 'x64';
  if (raw === 'arm64') return 'arm64';
  if (raw === 'i386') return 'ia32';
  return raw || undefined;
}

/** DescribeInstances (running instances) → host reports. */
export async function describeInstances(
  client: AwsClient,
  opts: { awsAccount: string | null; filters: TagFilter[]; now: number; maxPages?: number },
): Promise<{ hosts: HostReport[]; truncated: boolean }> {
  const hosts: HostReport[] = [];
  let token: string | undefined;
  let pages = 0;
  const region = client.region;
  do {
    const params = flattenQuery({ Filter: [{ Name: 'instance-state-name', Value: ['running'] }], MaxResults: 1000, NextToken: token }, 'ec2');
    const doc = await client.query('ec2', 'DescribeInstances', params);
    const root = child(doc, 'DescribeInstancesResponse');
    for (const reservation of members(child(root, 'reservationSet'))) {
      for (const inst of members(child(reservation, 'instancesSet'))) {
        const id = textOf(inst, 'instanceId');
        if (!id) continue;
        const awsTags = normalizeAwsTags(members(child(inst, 'tagSet')).map((t) => ({ Key: textOf(t, 'key'), Value: textOf(t, 'value') ?? '' })));
        if (!matchesTagFilters(awsTags, opts.filters)) continue;
        const type = textOf(inst, 'instanceType');
        const az = textOf(inst, 'placement/availabilityZone');
        const tags: Record<string, string> = { ...awsTags, region };
        if (az) tags['availability-zone'] = az;
        if (type) tags['instance-type'] = type;
        if (opts.awsAccount) tags.aws_account = opts.awsAccount;
        const image = textOf(inst, 'imageId');
        if (image) tags.image = image;
        const ips = [textOf(inst, 'privateIpAddress'), textOf(inst, 'ipAddress')].filter((v): v is string => Boolean(v));
        const cores = Number(textOf(inst, 'cpuOptions/coreCount'));
        const threads = Number(textOf(inst, 'cpuOptions/threadsPerCore'));
        const launch = Date.parse(textOf(inst, 'launchTime') ?? '');
        const windows = textOf(inst, 'platform') === 'windows';
        hosts.push({
          name: id,
          source: 'aws',
          agent: false,
          seenAt: opts.now,
          tags,
          meta: {
            cloud: { provider: 'aws', region, ...(type ? { instanceType: type } : {}) },
            os: textOf(inst, 'platformDetails') || (windows ? 'Windows' : undefined),
            platform: windows ? 'win32' : 'linux',
            arch: ec2Arch(textOf(inst, 'architecture')),
            ...(ips.length ? { ips } : {}),
            ...(Number.isFinite(launch) ? { bootTime: new Date(launch).toISOString() } : {}),
            ...(cores > 0 ? { cpuCores: cores * (threads > 0 ? threads : 1) } : {}),
          },
        });
      }
    }
    token = textOf(root, 'nextToken') || undefined;
    pages++;
  } while (token && pages < (opts.maxPages ?? MAX_EC2_PAGES));
  return { hosts, truncated: Boolean(token) };
}

// ---------------------------------------------------------------- the poll

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: 'fulfilled', value: await fn(items[i]!) };
      } catch (reason) {
        out[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

class PollRun {
  records = 0;
  /** Problems of this poll: message → the regions it happened in. */
  errors = new Map<string, string[]>();
  regionSummaries: AwsPollRegionSummary[] = [];
  readonly state: ReturnType<typeof awsState>;
  readonly filters: TagFilter[];
  readonly keepMetric: (m: ListedMetric) => boolean;
  readonly periodMs: number;

  constructor(
    readonly ctx: Ctx,
    readonly account: OpenCloudAccount,
    readonly config: AwsAccountConfig,
    readonly creds: AccountCredentials,
    readonly deps: AwsDeps,
    readonly signal: AbortSignal,
    readonly memory: AccountMemory,
    readonly stored: StoredPoll,
    readonly now: number,
    readonly awsAccount: string | null,
  ) {
    this.state = awsState(ctx);
    this.filters = parseTagFilters(config.tagFilters);
    this.keepMetric = metricFilter(config);
    this.periodMs = config.periodSeconds * 1000;
  }

  fail(region: string, summary: AwsPollRegionSummary, err: unknown): void {
    if (this.signal.aborted) throw this.signal.reason ?? err;
    const message = err instanceof AwsCredentialsError ? err.message : describeAwsError(err, { principal: this.creds.principal });
    summary.errors.push(message);
    const regions = this.errors.get(message);
    if (!regions) this.errors.set(message, [region]);
    else if (!regions.includes(region)) regions.push(region);
  }

  async region(region: string): Promise<void> {
    const summary: AwsPollRegionSummary = { region, metrics: 0, namespaces: [], streamed: [], truncated: 0, instances: null, resources: null, readUntil: null, errors: [] };
    const previous = this.stored.summary?.regions.find((r) => r.region === region);
    this.regionSummaries.push(summary);
    const client = regionClient(region, this.creds, this.config, this.deps, this.signal);
    const needTags = this.config.collectResources || this.filters.length > 0;

    if (needTags) {
      try {
        const cached = this.memory.tags.get(region);
        let index = cached;
        if (!cached || this.now - cached.loadedAt > TAGS_TTL_MS) {
          index = await loadResourceTags(client, { now: this.now });
          this.memory.tags.set(region, index);
          if (this.awsAccount) this.state.setTagIndex(this.awsAccount, region, index);
        }
        summary.resources = index!.resources;
      } catch (err) {
        this.fail(region, summary, err);
      }
    }

    if (this.config.collectResources) {
      try {
        const { hosts } = await describeInstances(client, { awsAccount: this.awsAccount, filters: this.filters, now: this.now });
        summary.instances = hosts.length;
        if (hosts.length) this.records += await recordHosts(this.ctx, hosts, this.now);
      } catch (err) {
        this.fail(region, summary, err);
      }
    }

    if (this.config.pollMetrics) await this.metrics(client, region, summary, previous);
    else summary.readUntil = previous?.readUntil ?? null;
  }

  /** Namespaces → metrics to poll (cached for LIST_TTL_MS). */
  private async listed(client: AwsClient, region: string): Promise<{ metrics: ListedMetric[]; truncated: boolean }> {
    const all = this.config.namespaces.length === 0;
    const targets = all ? [null] : this.config.namespaces.filter((ns) => !this.config.excludeNamespaces.includes(ns));
    const metrics: ListedMetric[] = [];
    let truncated = false;
    for (const ns of targets) {
      const key = `${region}|${ns ?? '*'}`;
      let entry = this.memory.lists.get(key);
      if (!entry || this.now - entry.at > LIST_TTL_MS) {
        const listedNow = await listMetrics(client, ns);
        entry = { at: this.now, ...listedNow };
        this.memory.lists.set(key, entry);
      }
      truncated ||= entry.truncated;
      for (const m of entry.metrics) metrics.push(m);
    }
    return { metrics, truncated };
  }

  private async metrics(client: AwsClient, region: string, summary: AwsPollRegionSummary, previous: AwsPollRegionSummary | undefined): Promise<void> {
    const period = this.periodMs;
    const end = Math.floor((this.now - SETTLE_MS) / period) * period;
    const watermark = this.stored.watermarks[region];
    summary.readUntil = watermark ? new Date(watermark).toISOString() : null;
    // Nothing new has closed since the last read: keep the last summary (no GetMetricData charge).
    if (watermark && watermark >= end) {
      if (previous) Object.assign(summary, { metrics: previous.metrics, namespaces: previous.namespaces, streamed: previous.streamed, truncated: previous.truncated });
      return;
    }
    let listed: { metrics: ListedMetric[]; truncated: boolean };
    try {
      listed = await this.listed(client, region);
    } catch (err) {
      this.fail(region, summary, err);
      return;
    }

    // Prefer metric streams: skip namespaces a stream delivered recently.
    const byNamespace = new Map<string, ListedMetric[]>();
    for (const m of listed.metrics) {
      if (this.config.excludeNamespaces.includes(m.namespace)) continue;
      let list = byNamespace.get(m.namespace);
      if (!list) {
        list = [];
        byNamespace.set(m.namespace, list);
      }
      list.push(m);
    }
    const index = this.memory.tags.get(region);
    const selected: ListedMetric[] = [];
    const counts = new Map<string, number>();
    for (const [ns, list] of [...byNamespace.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if ((await this.state.streamSeenAt(this.awsAccount, region, ns)) > this.now - STREAM_FRESH_MS) {
        summary.streamed.push(ns);
        continue;
      }
      for (const m of list) {
        if (!this.keepMetric(m)) continue;
        if (this.filters.length && hasResourceDimension(m.dimensions) && !matchesTagFilters(lookupResourceTags(index, m.dimensions), this.filters)) continue;
        if (selected.length >= this.config.maxMetrics) {
          summary.truncated++;
          continue;
        }
        selected.push(m);
        counts.set(ns, (counts.get(ns) ?? 0) + 1);
      }
    }
    summary.metrics = selected.length;
    summary.namespaces = [...counts.entries()].map(([namespace, metrics]) => ({ namespace, metrics }));
    if (listed.truncated) summary.errors.push('ListMetrics returned more than 100,000 metrics; only the first were considered');

    // Window: new closed periods, plus the recent ones this process already stored (late data).
    let ledger = this.memory.ledgers.get(region);
    const reread = Math.max(2 * period, 10 * MINUTE);
    let start: number;
    if (watermark && ledger) start = Math.max(watermark - reread, ledger.since);
    else if (watermark) start = watermark;
    else start = end - Math.max(3 * period, 10 * MINUTE);
    start = Math.max(start, Math.ceil((this.now - AWS_MAX_PAST_MS + 10 * MINUTE) / period) * period);
    if (!ledger) {
      ledger = { since: watermark ?? start, stored: new Map() };
      this.memory.ledgers.set(region, ledger);
    }
    if (start >= end || !selected.length) {
      this.stored.watermarks[region] = Math.max(watermark ?? 0, end);
      summary.readUntil = new Date(this.stored.watermarks[region]!).toISOString();
      return;
    }

    const batches: ListedMetric[][] = [];
    const perCall = MAX_QUERIES_PER_CALL / STATS.length;
    for (let i = 0; i < selected.length; i += perCall) batches.push(selected.slice(i, i + perCall));
    const results = await mapLimit(batches, METRIC_CALLS_IN_PARALLEL, (batch) => getMetricData(client, batch, start, end, this.config.periodSeconds));

    const samples: MetricSampleInput[] = [];
    // Ledger entries this poll changed, with their previous values (restored if storing fails).
    const touched = new Map<string, { count: number; sum: number } | undefined>();
    let ok = 0;
    const forbidden = new Set<string>();
    results.forEach((res, bi) => {
      if (res.status === 'rejected') {
        this.fail(region, summary, res.reason);
        return;
      }
      ok++;
      for (const f of res.value.failed) forbidden.add(`${f.status} for ${f.metric.namespace} ${f.metric.metricName}${f.message ? `: ${f.message}` : ''}`);
      const batch = batches[bi]!;
      for (const [mi, byTs] of res.value.values) {
        const m = batch[mi]!;
        const mk = metricKey(m);
        const resourceTags = lookupResourceTags(index, m.dimensions) ?? undefined;
        for (const [ts, agg] of byTs) {
          if (ts < ledger.since || ts >= end) continue;
          const count = agg.count ?? 0;
          if (!(count > 0)) continue;
          const lk = `${mk}|${ts}`;
          const prev = ledger.stored.get(lk);
          const sum = agg.sum ?? 0;
          if (prev && count <= prev.count) continue;
          const datum: CloudWatchDatum = {
            namespace: m.namespace,
            metricName: m.metricName,
            dimensions: m.dimensions,
            timestamp: ts,
            account: this.awsAccount,
            region,
            unit: guessUnit(m.namespace, m.metricName),
            count: count - (prev?.count ?? 0),
            sum: sum - (prev?.sum ?? 0),
            ...(agg.min !== undefined ? { min: agg.min } : {}),
            ...(agg.max !== undefined ? { max: agg.max } : {}),
          };
          if (!touched.has(lk)) touched.set(lk, prev);
          ledger.stored.set(lk, { count, sum });
          for (const s of datumToSamples(datum, resourceTags)) samples.push(s);
        }
      }
    });
    if (forbidden.size) summary.errors.push(...[...forbidden].slice(0, 3));
    if (samples.length) {
      try {
        const delivery = await storeAwsMetrics(this.ctx, samples, 0);
        this.records += delivery.accepted;
        if (delivery.rejected && delivery.errors.length) summary.errors.push(`${delivery.rejected} datapoints rejected: ${delivery.errors[0]}`);
      } catch (err) {
        // Not stored: roll the ledger back so the next poll stores them again.
        for (const [k, prev] of touched) {
          if (prev) ledger.stored.set(k, prev);
          else ledger.stored.delete(k);
        }
        this.fail(region, summary, err);
        return;
      }
    }
    if (ok > 0) {
      this.stored.watermarks[region] = end;
      summary.readUntil = new Date(end).toISOString();
    }
    // Keep the ledger to the re-read window.
    const keepFrom = end - reread;
    ledger.since = Math.max(ledger.since, Math.min(keepFrom, end));
    for (const k of [...ledger.stored.keys()]) if (Number(k.slice(k.lastIndexOf('|') + 1)) < ledger.since) ledger.stored.delete(k);
  }
}

/** Resolves (and caches for an hour) the AWS account id the credentials reach; updates the cloud account. */
async function identify(ctx: Ctx, account: OpenCloudAccount, memory: AccountMemory, client: AwsClient, now: number): Promise<{ account: string; arn: string }> {
  if (memory.identity && now - memory.identity.at < IDENTITY_TTL_MS) return memory.identity;
  const id = await getCallerIdentity(client);
  memory.identity = { at: now, account: id.account, arn: id.arn };
  if (account.id && AWS_ACCOUNT_ID_RE.test(id.account) && account.externalId !== id.account) {
    await ctx.db.update(cloudAccounts).set({ externalId: id.account }).where(eq(cloudAccounts.id, account.id));
    awsState(ctx).invalidateAttribution();
  }
  return memory.identity;
}

/** One poll of an AWS account. Throws (with an actionable message) when anything failed. */
export async function pollAwsAccount(ctx: Ctx, account: OpenCloudAccount, config: AwsAccountConfig, signal: AbortSignal, deps: AwsDeps = {}): Promise<CloudPollOutcome> {
  if (!config.polling) return { records: 0, message: 'This account only pushes data (polling is off)' };
  const now = deps.now?.() ?? Date.now();
  const memory = memoryFor(ctx, account.id);
  const creds = accountCredentials(ctx, account, config, deps);
  const stored = await getSetting<StoredPoll>(ctx.db, pollSettingKey(account.id), { watermarks: {}, summary: null });
  stored.watermarks ??= {};

  let identity: { account: string; arn: string };
  try {
    identity = await identify(ctx, account, memory, regionClient(config.regions[0]!, creds, config, deps, signal), now);
  } catch (err) {
    if (signal.aborted) throw signal.reason ?? err;
    throw new Error(err instanceof AwsCredentialsError ? err.message : describeAwsError(err, { principal: creds.basePrincipal }));
  }
  const awsAccount = AWS_ACCOUNT_ID_RE.test(identity.account) ? identity.account : account.externalId;
  const run = new PollRun(ctx, account, config, creds, deps, signal, memory, stored, now, awsAccount);
  for (const region of config.regions) await run.region(region);

  const metrics = run.regionSummaries.reduce((n, r) => n + r.metrics, 0);
  const summary: AwsPollSummary = {
    cloudAccountId: account.id,
    awsAccountId: awsAccount,
    arn: identity.arn || null,
    at: new Date(now).toISOString(),
    periodSeconds: config.periodSeconds,
    regions: run.regionSummaries,
    monthlyCostUsd: config.pollMetrics ? estimateAwsCost({ metrics, collection: 'poll', periodSeconds: config.periodSeconds }).totalUsd : 0,
  };
  if (account.id) {
    await setSetting(ctx.db, pollSettingKey(account.id), { watermarks: stored.watermarks, summary } satisfies StoredPoll).catch((err: unknown) =>
      ctx.log.warn(`aws: could not save the poll state of "${account.name}": ${errorMessage(err)}`),
    );
  }

  const parts: string[] = [];
  if (config.pollMetrics) parts.push(`${metrics.toLocaleString('en-US')} metric${metrics === 1 ? '' : 's'} polled (${AWS_POLL_STATISTICS} statistics each)`);
  const streamed = [...new Set(run.regionSummaries.flatMap((r) => r.streamed))];
  if (streamed.length) parts.push(`${streamed.length} namespace${streamed.length === 1 ? '' : 's'} from metric streams`);
  const instances = run.regionSummaries.reduce((n, r) => n + (r.instances ?? 0), 0);
  if (config.collectResources) parts.push(`${instances.toLocaleString('en-US')} running EC2 instance${instances === 1 ? '' : 's'}`);
  const truncated = run.regionSummaries.reduce((n, r) => n + r.truncated, 0);
  if (truncated) {
    const [noun, verb] = truncated === 1 ? ['metric', 'was'] : ['metrics', 'were'];
    parts.push(`${truncated.toLocaleString('en-US')} ${noun} over the limit of ${config.maxMetrics.toLocaleString('en-US')} per region ${verb} skipped`);
  }
  const message = parts.length
    ? `${parts.join('; ')} in ${config.regions.length} region${config.regions.length === 1 ? '' : 's'}`
    : `Connected to AWS account ${awsAccount ?? identity.arn}; metric polling and the EC2 inventory are both off`;

  if (run.errors.size) {
    // The poller marks the account failing with this message; keep the data timestamp.
    if (run.records > 0 && account.id) await markCloudAccount(ctx, account.id, { dataAt: new Date(now) }).catch(() => undefined);
    const [first, regions] = run.errors.entries().next().value!;
    const where = config.regions.length > 1 ? ` (${regions.join(', ')})` : '';
    const more = run.errors.size > 1 ? ` (and ${run.errors.size - 1} more problem${run.errors.size === 2 ? '' : 's'})` : '';
    throw new Error(`${run.records > 0 ? `Collected ${run.records.toLocaleString('en-US')} records, but: ` : ''}${first}${where}${more}`);
  }
  return { records: run.records, message };
}

export { STATS as AWS_POLL_STATS };
