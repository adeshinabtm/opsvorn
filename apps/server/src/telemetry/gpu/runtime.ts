// Background work of the GPU area: DCGM normalization, model-server polling, health evaluation and
// job metrics on the leader, kernel XID flushing on every instance (the log tap buffers per process),
// and retention.
import { and, eq, lt, sql } from 'drizzle-orm';
import { gpuDevices, gpuHealthEvents, gpuProcesses, gpuServingModels, gpuUsage } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { evaluateGpuHealth, flushKernelXids, registerKernelXidTap } from './health';
import { emitJobMetrics } from './jobs';
import { normalizeDcgm } from './normalize';
import { refreshServing } from './serving';

const DAY = 86_400_000;

export const GPU_RETENTION = {
  usageDays: 35,
  resolvedEventDays: 90,
  processMs: 3_600_000,
  servingDays: 7,
  deviceDays: 30,
};

const before = (ms: number) => new Date(Date.now() - ms);

/** Deletes old usage buckets, resolved events, processes, and devices and model servers gone silent. */
export async function pruneGpuData(ctx: Ctx): Promise<Record<string, number>> {
  const count = async (q: Promise<unknown[]>) => (await q).length;
  return {
    usage: await count(ctx.db.delete(gpuUsage).where(lt(gpuUsage.bucket, before(GPU_RETENTION.usageDays * DAY))).returning({ uuid: gpuUsage.uuid })),
    events: await count(
      ctx.db
        .delete(gpuHealthEvents)
        .where(and(eq(gpuHealthEvents.status, 'resolved'), lt(gpuHealthEvents.lastSeenAt, before(GPU_RETENTION.resolvedEventDays * DAY))))
        .returning({ id: gpuHealthEvents.id }),
    ),
    processes: await count(ctx.db.delete(gpuProcesses).where(lt(gpuProcesses.seenAt, before(GPU_RETENTION.processMs))).returning({ pid: gpuProcesses.pid })),
    serving: await count(ctx.db.delete(gpuServingModels).where(lt(gpuServingModels.lastSeenAt, before(GPU_RETENTION.servingDays * DAY))).returning({ key: gpuServingModels.key })),
    devices: await count(
      ctx.db
        .delete(gpuDevices)
        .where(
          and(
            lt(gpuDevices.lastSeenAt, before(GPU_RETENTION.deviceDays * DAY)),
            sql`not exists (select 1 from gpu_health_events e where e.gpu_uuid = ${gpuDevices.uuid} and e.status = 'open')`,
          ),
        )
        .returning({ uuid: gpuDevices.uuid }),
    ),
  };
}

export const gpuRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    const guard =
      (what: string, fn: () => Promise<unknown>) =>
      async (): Promise<unknown> => {
        try {
          return await fn();
        } catch (err) {
          ctx.log.warn(`gpu: ${what} failed: ${errorMessage(err)}`);
          return null;
        }
      };
    return [
      { name: 'gpu-normalize', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 10_000, fn: guard('DCGM normalization', () => normalizeDcgm(ctx)) },
      { name: 'gpu-serving', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 8_000, fn: guard('model server polling', () => refreshServing(ctx)) },
      {
        name: 'gpu-health',
        intervalMs: 30_000,
        leaderOnly: true,
        firstDelayMs: 20_000,
        fn: guard('health evaluation', async () => ({ health: await evaluateGpuHealth(ctx), jobs: await emitJobMetrics(ctx) })),
      },
      { name: 'gpu-kernel-xid', intervalMs: 10_000, leaderOnly: false, firstDelayMs: 10_000, fn: guard('kernel XID flush', () => flushKernelXids(ctx)) },
      { name: 'gpu-retention', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 600_000, fn: guard('retention', () => pruneGpuData(ctx)) },
    ];
  },
  services: (ctx) => {
    let off: (() => void) | null = null;
    return [
      {
        name: 'gpu-kernel-xid-tap',
        start: async () => {
          off ??= registerKernelXidTap(ctx);
        },
        stop: async () => {
          off?.();
          off = null;
        },
      },
    ];
  },
};
