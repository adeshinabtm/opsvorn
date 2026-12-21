// The records decoded from one AWS delivery (a Firehose request or an EventBridge post), and how
// they are stored: change events, then metrics, then logs. A retried delivery skips the stages
// that already succeeded (Firehose retries with the same request id and the same records).
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { ChangeEventInput } from '../intake/changes';
import type { Delivery } from '../intake/deliver';
import type { MetricSampleInput } from '../metrics/store';
import type { LogInput } from '../types';
import { noteEc2Hosts, storeAwsLogs, storeAwsMetrics, storeChangeEvents } from './metrics';
import { awsState } from './state';

export type AwsSignal = 'metrics' | 'logs' | 'events' | 'alarms';
export type AwsStage = 'changes' | 'metrics' | 'logs';

interface Seen {
  account: string | null;
  signal: AwsSignal;
  count: number;
  regions: Set<string>;
  namespaces: Set<string>;
  at: number;
}

export interface AwsBatch {
  metrics: MetricSampleInput[];
  logs: LogInput[];
  changes: ChangeEventInput[];
  /** Records (or parts of records) that could not be decoded. */
  invalid: number;
  errors: string[];
  /** What each AWS account sent, for the activity panel. */
  seen: Map<string, Seen>;
  /** Metric stream coverage: "account|region|namespace". */
  streams: Set<string>;
}

const MAX_ERRORS = 10;

export function newBatch(): AwsBatch {
  return { metrics: [], logs: [], changes: [], invalid: 0, errors: [], seen: new Map(), streams: new Set() };
}

export function batchError(b: AwsBatch, msg: string, count = 1): void {
  b.invalid += count;
  if (b.errors.length < MAX_ERRORS && !b.errors.includes(msg)) b.errors.push(msg);
}

export function batchSeen(b: AwsBatch, account: string | null | undefined, signal: AwsSignal, count: number, opts: { region?: string | null; namespace?: string | null; at?: number } = {}): void {
  if (!(count > 0)) return;
  const acct = account && /^\d{12}$/.test(account) ? account : null;
  const key = `${acct ?? '-'}|${signal}`;
  let s = b.seen.get(key);
  if (!s) {
    s = { account: acct, signal, count: 0, regions: new Set(), namespaces: new Set(), at: 0 };
    b.seen.set(key, s);
  }
  s.count += count;
  if (opts.region) s.regions.add(opts.region);
  if (opts.namespace && s.namespaces.size < 100) s.namespaces.add(opts.namespace);
  s.at = Math.max(s.at, Math.min(opts.at ?? Date.now(), Date.now()));
}

export interface BatchResult {
  metrics: Delivery | null;
  logs: Delivery | null;
  changes: number;
}

/**
 * Stores a batch. Throws StoreUnavailableError (503) when a store fails; `done` records the stages
 * that succeeded so a retry of the same delivery does not write them twice.
 */
export async function storeBatch(ctx: Ctx, b: AwsBatch, bytes: number, done: Set<AwsStage> = new Set()): Promise<BatchResult> {
  const out: BatchResult = { metrics: null, logs: null, changes: 0 };
  const total = b.metrics.length + b.logs.length || 1;
  if (!done.has('changes')) {
    out.changes = await storeChangeEvents(ctx, b.changes);
    done.add('changes');
  }
  if (!done.has('metrics')) {
    if (b.metrics.length) {
      out.metrics = await storeAwsMetrics(ctx, b.metrics, Math.round((bytes * b.metrics.length) / total));
      await noteEc2Hosts(ctx, b.metrics);
    }
    done.add('metrics');
  }
  if (!done.has('logs')) {
    if (b.logs.length) out.logs = await storeAwsLogs(ctx, b.logs, Math.round((bytes * b.logs.length) / total));
    done.add('logs');
  }
  const state = awsState(ctx);
  for (const s of b.seen.values()) state.note(s.account, s.signal, s.count, { regions: s.regions, namespaces: s.namespaces, at: s.at || undefined });
  for (const key of b.streams) {
    const [acct, region, ns] = key.split('|');
    state.noteStream(acct === '*' ? null : acct!, region === '*' ? null : region!, ns!);
  }
  if (b.errors.length) {
    const msg = b.errors[0]!;
    for (const s of b.seen.values()) state.noteError(s.account, msg);
    ctx.log.warn(`aws: ${b.invalid} record(s) could not be decoded: ${b.errors.join('; ')}`);
  }
  return out;
}

/** Logs and swallows a failure of a best-effort side effect. */
export function warnAws(ctx: Ctx, what: string, err: unknown): void {
  ctx.log.warn(`aws: ${what}: ${errorMessage(err)}`);
}
