// In-memory statistics of the Google Cloud and Azure integrations (per Opsvorn instance, since
// start): pushed requests per endpoint, log records per resource type, change events and alerts,
// and per-account poll statistics. Shown on the Cloud pages; nothing is persisted.
import type { Ctx } from '../../engine/context';
import type { CloudCounter, CloudPollStats, CloudPushEndpointStats, CloudPushStats, CloudRecentAlert, CloudRecentChange } from '../../shared/gcp';

export type CloudProviderId = 'gcp' | 'azure';

const MAX_COUNTERS = 200;
const MAX_RECENT = 20;
const MAX_SEEN_CHANGES = 5_000;

class Counters {
  private map = new Map<string, CloudCounter>();

  add(key: string, label: string, n: number): void {
    const c = this.map.get(key);
    if (c) c.count += n;
    else if (this.map.size < MAX_COUNTERS) this.map.set(key, { key, label, count: n });
  }

  list(): CloudCounter[] {
    return [...this.map.values()].sort((a, b) => b.count - a.count).map((c) => ({ ...c }));
  }
}

export class PushStats {
  private endpoints = new Map<string, CloudPushEndpointStats>();
  private logs = new Counters();
  logRecords = 0;
  spans = 0;
  metrics = 0;
  private changesTotal = 0;
  private recentChanges: CloudRecentChange[] = [];
  private seenChanges = new Set<string>();
  private alertsTotal = 0;
  private recentAlerts: CloudRecentAlert[] = [];
  private tokensVerified = 0;
  private tokensFailed = 0;

  request(path: string, records: number, rejected: number, error?: string | null): void {
    let e = this.endpoints.get(path);
    if (!e) {
      e = { path, requests: 0, records: 0, rejected: 0, lastAt: null, lastError: null };
      this.endpoints.set(path, e);
    }
    e.requests++;
    e.records += records;
    e.rejected += rejected;
    e.lastAt = new Date().toISOString();
    if (error !== undefined) e.lastError = error;
  }

  log(key: string, label: string, count = 1): void {
    this.logs.add(key, label, count);
  }

  token(ok: boolean): void {
    if (ok) this.tokensVerified++;
    else this.tokensFailed++;
  }

  changes(events: Array<{ timestamp: number; kind: string; title: string; author?: string | null; url?: string | null; dedupKey?: string | null }>): void {
    for (const e of events) {
      // Redeliveries, the first and last entries of an operation, and an Event Grid event with its
      // Activity Log record are one change, as in the events store.
      if (e.dedupKey) {
        if (this.seenChanges.has(e.dedupKey)) continue;
        this.seenChanges.add(e.dedupKey);
        if (this.seenChanges.size > MAX_SEEN_CHANGES) this.seenChanges.delete(this.seenChanges.values().next().value!);
      }
      this.changesTotal++;
      this.recentChanges.unshift({ timestamp: e.timestamp, kind: e.kind, title: e.title, author: e.author ?? null, url: e.url ?? null });
    }
    this.recentChanges.sort((a, b) => b.timestamp - a.timestamp);
    this.recentChanges.length = Math.min(this.recentChanges.length, MAX_RECENT);
  }

  alert(a: Omit<CloudRecentAlert, 'at'>): void {
    if (a.action !== 'test') this.alertsTotal++;
    this.recentAlerts.unshift({ at: new Date().toISOString(), ...a });
    this.recentAlerts.length = Math.min(this.recentAlerts.length, MAX_RECENT);
  }

  snapshot(): CloudPushStats {
    return {
      endpoints: [...this.endpoints.values()].map((e) => ({ ...e })),
      logs: this.logs.list(),
      logRecords: this.logRecords,
      spans: this.spans,
      metrics: this.metrics,
      changes: this.changesTotal,
      recentChanges: this.recentChanges.map((c) => ({ ...c })),
      alerts: this.alertsTotal,
      recentAlerts: this.recentAlerts.map((a) => ({ ...a })),
      tokens: { verified: this.tokensVerified, failed: this.tokensFailed },
    };
  }
}

interface ProviderStats {
  push: PushStats;
  polls: Map<string, CloudPollStats>;
}

const all = new WeakMap<Ctx, Record<CloudProviderId, ProviderStats>>();

function statsOf(ctx: Ctx, provider: CloudProviderId): ProviderStats {
  let s = all.get(ctx);
  if (!s) {
    s = { gcp: { push: new PushStats(), polls: new Map() }, azure: { push: new PushStats(), polls: new Map() } };
    all.set(ctx, s);
  }
  return s[provider];
}

export const pushStats = (ctx: Ctx, provider: CloudProviderId): PushStats => statsOf(ctx, provider).push;

const emptyPoll = (accountId: string): CloudPollStats => ({
  accountId,
  polls: 0,
  lastCalls: 0,
  calls: 0,
  throttled: 0,
  lastBillable: 0,
  records: 0,
  lastRecords: 0,
  hosts: 0,
  reporting: [],
  remainingReads: null,
  lastPollAt: null,
  lastError: null,
});

/** The mutable poll statistics of an account. */
export function pollStats(ctx: Ctx, provider: CloudProviderId, accountId: string): CloudPollStats {
  const polls = statsOf(ctx, provider).polls;
  let p = polls.get(accountId);
  if (!p) {
    p = emptyPoll(accountId);
    polls.set(accountId, p);
  }
  return p;
}

/** Poll statistics of the given accounts (zeros for accounts not polled since start). */
export function pollStatsList(ctx: Ctx, provider: CloudProviderId, accountIds: string[]): CloudPollStats[] {
  const polls = statsOf(ctx, provider).polls;
  return accountIds.map((id) => {
    const p = polls.get(id);
    return p ? { ...p, reporting: p.reporting.map((r) => ({ ...r })) } : emptyPoll(id);
  });
}

/** How long a poll took, for its summary: "40 ms", "2.5 s". */
export const pollDuration = (ms: number): string => (ms < 1_000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1_000).toFixed(1)} s`);
