// Polls cloud accounts whose provider module collects data by calling the provider's APIs
// (e.g. CloudWatch GetMetricData). Runs on the leader only, with bounded concurrency.
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { cloudAccounts } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { CloudAccountProvider, CloudPollResult } from '../../shared/cloud';
import { CloudSecretsError, type CloudAccountRow, markCloudAccount, openCloudAccount } from './accounts';
import { cloudProviderModule } from './registry';

const MIN_INTERVAL_MS = 10_000;
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 50_000;

function concurrency(): number {
  const n = Number(process.env.OPSVORN_CLOUD_POLL_CONCURRENCY);
  return Number.isInteger(n) && n > 0 ? n : 4;
}

export class CloudPoller {
  private inflight = new Map<string, Promise<CloudPollResult>>();
  private controller = new AbortController();

  constructor(private readonly ctx: Ctx) {}

  start(): void {
    if (this.controller.signal.aborted) this.controller = new AbortController();
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await Promise.allSettled([...this.inflight.values()]);
  }

  /** Starts the polls that are due (without waiting for them); returns how many started. */
  async tick(): Promise<number> {
    if (this.controller.signal.aborted) return 0;
    const limit = concurrency();
    if (this.inflight.size >= limit) return 0;
    const now = Date.now();
    const due = await this.ctx.db
      .select()
      .from(cloudAccounts)
      .where(and(eq(cloudAccounts.enabled, true), or(isNull(cloudAccounts.nextPollAt), lte(cloudAccounts.nextPollAt, new Date(now)))))
      .orderBy(sql`${cloudAccounts.nextPollAt} asc nulls first`)
      .limit(limit + this.inflight.size);
    let started = 0;
    for (const row of due) {
      if (this.inflight.has(row.id)) continue;
      if (this.inflight.size >= limit || this.controller.signal.aborted) break;
      const module = cloudProviderModule(row.provider as CloudAccountProvider);
      if (!module?.poll) {
        // Push-only provider (or one missing from this build): park it until it is edited.
        await markCloudAccount(this.ctx, row.id, { nextPollAt: new Date(now + 24 * 3600_000) });
        continue;
      }
      void this.launch(row);
      started++;
    }
    return started;
  }

  /** Polls an account now, or waits for the poll of it already in progress. */
  run(row: CloudAccountRow): Promise<CloudPollResult> {
    return this.inflight.get(row.id) ?? this.launch(row);
  }

  private launch(row: CloudAccountRow): Promise<CloudPollResult> {
    const p = this.poll(row).finally(() => this.inflight.delete(row.id));
    this.inflight.set(row.id, p);
    return p;
  }

  private async poll(row: CloudAccountRow): Promise<CloudPollResult> {
    const ctx = this.ctx;
    const started = Date.now();
    const module = cloudProviderModule(row.provider as CloudAccountProvider);
    let interval = DEFAULT_INTERVAL_MS;
    const finish = async (ok: boolean, message: string, records: number): Promise<CloudPollResult> => {
      const now = new Date();
      await markCloudAccount(ctx, row.id, {
        status: ok ? 'ok' : 'error',
        lastError: ok ? null : message,
        polledAt: now,
        dataAt: records > 0 ? now : undefined,
        nextPollAt: new Date(started + interval),
      }).catch((err: unknown) => ctx.log.warn(`could not record the poll of cloud account "${row.name}": ${errorMessage(err)}`));
      return { ok, message, records, durationMs: Date.now() - started };
    };
    if (!module?.poll) return finish(false, `${row.provider} polling is not available in this build`, 0);
    try {
      const account = openCloudAccount(ctx, row);
      interval = Math.max(MIN_INTERVAL_MS, module.intervalMs?.(account) ?? DEFAULT_INTERVAL_MS);
      const timeout = AbortSignal.timeout(module.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const signal = AbortSignal.any([timeout, this.controller.signal]);
      const out = await module.poll(ctx, account, signal);
      return await finish(true, out.message ?? `Collected ${out.records.toLocaleString('en-US')} records`, out.records);
    } catch (err) {
      const message = err instanceof CloudSecretsError ? err.message : errorMessage(err);
      if (!this.controller.signal.aborted) ctx.log.warn(`cloud account "${row.name}" (${row.provider}) poll failed: ${message}`);
      return finish(false, message, 0);
    }
  }
}

const pollers = new WeakMap<Ctx, CloudPoller>();

export function cloudPoller(ctx: Ctx): CloudPoller {
  let p = pollers.get(ctx);
  if (!p) {
    p = new CloudPoller(ctx);
    pollers.set(ctx, p);
  }
  return p;
}
