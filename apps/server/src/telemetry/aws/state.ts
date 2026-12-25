// Per-instance AWS state: Firehose request ids already processed, what each AWS account pushed
// recently, which namespaces metric streams cover, the push → cloud account attribution, the
// resource tags the poller loaded and the SNS subscriptions of the alarm endpoint.
// Everything here is in memory (per server process); coverage and subscriptions are also persisted
// in settings so the leader's poller and the UI see what other processes received.
import { and, eq } from 'drizzle-orm';
import { cloudAccounts } from '../../db/schema';
import { type Ctx, getSetting, setSetting } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { AwsAccountActivity, AwsActivityResponse, AwsSignalActivity, AwsSnsSubscription } from '../../shared/aws';
import { markCloudAccount } from '../cloud/accounts';
import type { AwsStage } from './batch';
import { lookupResourceTags, type ResourceTagIndex } from './tags';

/** What the logs of one Lambda invocation said before its REPORT line. */
export interface LambdaRequest {
  error?: boolean;
  timeout?: boolean;
  oom?: boolean;
  traceId?: string | null;
  version?: string | null;
}

/** A bounded map whose entries expire. */
export class TtlLru<V> {
  private map = new Map<string, { value: V; expires: number }>();

  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string, now = Date.now()): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires <= now) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V, now = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { value, expires: now + this.ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

type SignalKey = 'metrics' | 'logs' | 'events' | 'alarms';

interface AccountStats {
  signals: Record<SignalKey, { count: number; lastAt: number | null }>;
  regions: Set<string>;
  namespaces: Set<string>;
  lastError: string | null;
  seenAt: number;
}

const COVERAGE_KEY = 'aws.stream-coverage';
const SUBSCRIPTIONS_KEY = 'aws.sns-subscriptions';
const MAX_SUBSCRIPTIONS = 100;
/** Resource tags loaded longer ago than this are not applied to streamed metrics. */
const TAG_INDEX_MAX_AGE_MS = 2 * 3600_000;
const COVERAGE_PERSIST_MS = 60_000;
/** Coverage entries older than this are dropped. */
const COVERAGE_MAX_AGE_MS = 24 * 3600_000;
const ATTRIBUTION_REFRESH_MS = 60_000;
const MARK_DATA_EVERY_MS = 60_000;
const MAX_ACCOUNTS = 1000;

export class AwsState {
  /** Firehose request ids answered with 200 (Firehose retries a request with the same id). */
  readonly firehoseRequests = new TtlLru<Set<AwsStage>>(20_000, 3600_000);
  /** Lambda requests whose REPORT line has not arrived yet (errors and trace ids seen in their logs). */
  readonly lambdaRequests = new TtlLru<LambdaRequest>(10_000, 15 * 60_000);
  /** Runtime of each Lambda function (from INIT_START lines). */
  readonly lambdaRuntimes = new TtlLru<string>(5_000, 24 * 3600_000);
  /** Log stream (execution environment) → the request it is running. */
  readonly lambdaStreams = new TtlLru<string>(20_000, 15 * 60_000);
  /** Integration key + alarm → when its last applied state change happened (out-of-order SNS deliveries). */
  readonly alarmTransitions = new TtlLru<number>(20_000, 7 * 24 * 3600_000);
  readonly firehose = { requests: 0, lastRequestAt: null as number | null, lastError: null as string | null };
  private tagIndexes = new Map<string, ResourceTagIndex>();
  private accounts = new Map<string, AccountStats>();
  private coverage = new Map<string, number>();
  private coverageLoadedAt = 0;
  private coveragePersistedAt = 0;
  private coverageDirty = false;
  private attribution: { loadedAt: number; byExternalId: Map<string, string[]> } = { loadedAt: 0, byExternalId: new Map() };
  private markedAt = new Map<string, number>();

  constructor(private readonly ctx: Ctx) {}

  get lambda(): { requests: TtlLru<LambdaRequest>; runtimes: TtlLru<string>; streams: TtlLru<string> } {
    return { requests: this.lambdaRequests, runtimes: this.lambdaRuntimes, streams: this.lambdaStreams };
  }

  /** Records data pushed by an AWS account (Firehose, EventBridge or SNS). */
  note(awsAccount: string | null | undefined, signal: SignalKey, count: number, opts: { regions?: Iterable<string>; namespaces?: Iterable<string>; at?: number } = {}): void {
    if (!(count > 0)) return;
    const key = awsAccount && /^\d{12}$/.test(awsAccount) ? awsAccount : 'unknown';
    const at = opts.at ?? Date.now();
    let s = this.accounts.get(key);
    if (!s) {
      if (this.accounts.size >= MAX_ACCOUNTS) this.evictOldest();
      s = {
        signals: { metrics: { count: 0, lastAt: null }, logs: { count: 0, lastAt: null }, events: { count: 0, lastAt: null }, alarms: { count: 0, lastAt: null } },
        regions: new Set(),
        namespaces: new Set(),
        lastError: null,
        seenAt: at,
      };
      this.accounts.set(key, s);
    }
    const sig = s.signals[signal];
    sig.count += count;
    sig.lastAt = Math.max(sig.lastAt ?? 0, at);
    s.seenAt = Math.max(s.seenAt, at);
    for (const r of opts.regions ?? []) if (r && s.regions.size < 50) s.regions.add(r);
    for (const ns of opts.namespaces ?? []) if (ns && s.namespaces.size < 200) s.namespaces.add(ns);
    if (key !== 'unknown') void this.markData(key, at);
  }

  noteError(awsAccount: string | null | undefined, message: string): void {
    const s = awsAccount ? this.accounts.get(awsAccount) : undefined;
    if (s) s.lastError = message;
  }

  private evictOldest(): void {
    let oldest: [string, number] | null = null;
    for (const [k, v] of this.accounts) if (!oldest || v.seenAt < oldest[1]) oldest = [k, v.seenAt];
    if (oldest) this.accounts.delete(oldest[0]);
  }

  activity(since = 0): Omit<AwsActivityResponse, 'snsSubscriptions' | 'polls'> {
    const iso = (n: number | null) => (n ? new Date(n).toISOString() : null);
    const sig = (v: { count: number; lastAt: number | null }): AwsSignalActivity => ({ count: v.count, lastAt: iso(v.lastAt) });
    const accounts: AwsAccountActivity[] = [];
    for (const [id, s] of this.accounts) {
      if (s.seenAt < since) continue;
      accounts.push({
        awsAccountId: id,
        metrics: sig(s.signals.metrics),
        logs: sig(s.signals.logs),
        events: sig(s.signals.events),
        alarms: sig(s.signals.alarms),
        regions: [...s.regions].sort(),
        namespaces: [...s.namespaces].sort(),
        lastError: s.lastError,
      });
    }
    accounts.sort((a, b) => a.awsAccountId.localeCompare(b.awsAccountId));
    return { accounts, firehose: { requests: this.firehose.requests, lastRequestAt: iso(this.firehose.lastRequestAt), lastError: this.firehose.lastError } };
  }

  // ---------------------------------------------------------------- push → cloud account

  /** Opsvorn cloud accounts whose externalId is this AWS account id. */
  async cloudAccountsFor(awsAccount: string, now = Date.now()): Promise<string[]> {
    if (now - this.attribution.loadedAt > ATTRIBUTION_REFRESH_MS) {
      const rows = await this.ctx.db
        .select({ id: cloudAccounts.id, externalId: cloudAccounts.externalId })
        .from(cloudAccounts)
        .where(and(eq(cloudAccounts.provider, 'aws'), eq(cloudAccounts.enabled, true)));
      const byExternalId = new Map<string, string[]>();
      for (const r of rows) if (r.externalId) byExternalId.set(r.externalId, [...(byExternalId.get(r.externalId) ?? []), r.id]);
      this.attribution = { loadedAt: now, byExternalId };
    }
    return this.attribution.byExternalId.get(awsAccount) ?? [];
  }

  /** Forgets the cached attribution (after accounts are created or edited). */
  invalidateAttribution(): void {
    this.attribution.loadedAt = 0;
  }

  private async markData(awsAccount: string, at: number): Promise<void> {
    const last = this.markedAt.get(awsAccount) ?? 0;
    if (at - last < MARK_DATA_EVERY_MS) return;
    this.markedAt.set(awsAccount, at);
    try {
      const at2 = new Date(Math.min(at, Date.now()));
      for (const id of await this.cloudAccountsFor(awsAccount)) await markCloudAccount(this.ctx, id, { dataAt: at2 });
    } catch (err) {
      this.ctx.log.warn(`aws: could not record data for account ${awsAccount}: ${errorMessage(err)}`);
    }
  }

  // ---------------------------------------------------------------- metric stream coverage

  /** Notes that a metric stream delivered `namespace` for an account and region. */
  noteStream(awsAccount: string | null, region: string | null, namespace: string, at = Date.now()): void {
    const key = `${awsAccount ?? '*'}|${region ?? '*'}|${namespace}`;
    const prev = this.coverage.get(key) ?? 0;
    if (at - prev < 30_000) return;
    this.coverage.set(key, at);
    this.coverageDirty = true;
    if (Date.now() - this.coveragePersistedAt > COVERAGE_PERSIST_MS) void this.persistCoverage();
  }

  async persistCoverage(): Promise<void> {
    if (!this.coverageDirty) return;
    this.coverageDirty = false;
    this.coveragePersistedAt = Date.now();
    try {
      const stored = await getSetting<Record<string, number>>(this.ctx.db, COVERAGE_KEY, {});
      const merged: Record<string, number> = {};
      const cutoff = Date.now() - COVERAGE_MAX_AGE_MS;
      for (const [k, v] of Object.entries(stored ?? {})) if (typeof v === 'number' && v > cutoff) merged[k] = v;
      for (const [k, v] of this.coverage) if (v > cutoff && v > (merged[k] ?? 0)) merged[k] = v;
      await setSetting(this.ctx.db, COVERAGE_KEY, merged);
    } catch (err) {
      this.coverageDirty = true;
      this.ctx.log.warn(`aws: could not save metric stream coverage: ${errorMessage(err)}`);
    }
  }

  /** When a metric stream last delivered the namespace for this account and region (epoch ms, 0 if never). */
  async streamSeenAt(awsAccount: string | null, region: string, namespace: string): Promise<number> {
    if (Date.now() - this.coverageLoadedAt > COVERAGE_PERSIST_MS) {
      this.coverageLoadedAt = Date.now();
      const stored = await getSetting<Record<string, number>>(this.ctx.db, COVERAGE_KEY, {}).catch(() => ({}) as Record<string, number>);
      for (const [k, v] of Object.entries(stored ?? {})) if (typeof v === 'number' && v > (this.coverage.get(k) ?? 0)) this.coverage.set(k, v);
    }
    let best = 0;
    for (const key of [`${awsAccount ?? '*'}|${region}|${namespace}`, `${awsAccount ?? '*'}|*|${namespace}`, `*|${region}|${namespace}`, `*|*|${namespace}`]) {
      best = Math.max(best, this.coverage.get(key) ?? 0);
    }
    return best;
  }

  // ---------------------------------------------------------------- resource tags

  /** Makes the resource tags the poller loaded available to metrics streamed for the same account and region. */
  setTagIndex(awsAccount: string, region: string, index: ResourceTagIndex): void {
    this.tagIndexes.set(`${awsAccount}|${region}`, index);
  }

  /** Tags of the resource a metric is about (e.g. the EC2 instance of an InstanceId dimension). */
  resourceTags(awsAccount: string | null | undefined, region: string | null | undefined, dimensions: Record<string, string>, now = Date.now()): Record<string, string> | null {
    if (!awsAccount || !region || !this.tagIndexes.size) return null;
    const index = this.tagIndexes.get(`${awsAccount}|${region}`);
    if (!index || now - index.loadedAt > TAG_INDEX_MAX_AGE_MS) return null;
    return lookupResourceTags(index, dimensions);
  }

  // ---------------------------------------------------------------- SNS subscriptions

  /** Records the outcome of an SNS subscription confirmation (or unsubscribe) for the UI. */
  async recordSnsSubscription(sub: AwsSnsSubscription): Promise<void> {
    try {
      const list = await this.snsSubscriptions();
      const next = [sub, ...list.filter((s) => !(s.topicArn === sub.topicArn && s.integrationKeyId === sub.integrationKeyId))].slice(0, MAX_SUBSCRIPTIONS);
      await setSetting(this.ctx.db, SUBSCRIPTIONS_KEY, next);
    } catch (err) {
      this.ctx.log.warn(`aws: could not record the SNS subscription of ${sub.topicArn}: ${errorMessage(err)}`);
    }
  }

  async snsSubscriptions(): Promise<AwsSnsSubscription[]> {
    const list = await getSetting<AwsSnsSubscription[]>(this.ctx.db, SUBSCRIPTIONS_KEY, []);
    return Array.isArray(list) ? list : [];
  }
}

const states = new WeakMap<Ctx, AwsState>();

export function awsState(ctx: Ctx): AwsState {
  let s = states.get(ctx);
  if (!s) {
    s = new AwsState(ctx);
    states.set(ctx, s);
  }
  return s;
}
