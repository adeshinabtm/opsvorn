// Synthetic self-metrics: every check result becomes metrics, so uptime and latency can be graphed,
// compared across locations and alerted on like any other metric.
//   synthetics.check.duration  distribution, milliseconds (not for heartbeat monitors)
//   synthetics.check.up        gauge, 1 when the check passed (up or degraded), 0 when it failed
//   synthetics.check.count     count, 1 per result, tagged status:up|degraded|down
// Tags: monitor, monitor_id, type, location, service (when set) and the monitor's key:value tags.
import { locations, monitors, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { StreamEvent } from '../../shared/types';
import { ingestMetrics } from '../metrics/store';
import type { MetricSample } from '../types';

interface MonitorInfo {
  name: string;
  type: string;
  degradedThresholdMs: number | null;
  service: string | null;
  tags: Record<string, string>;
}

interface PendingResult {
  monitorId: string;
  locationId: string;
  up: boolean;
  latencyMs: number;
  at: number;
}

const RESERVED_TAGS = new Set(['monitor', 'monitor_id', 'type', 'location', 'service', 'status', 'host']);
const MAX_MONITOR_TAGS = 40;
const MAX_PENDING = 10_000;
const REFRESH_MS = 60_000;
const MISS_REFRESH_MS = 5_000;
/** Results can arrive late (runners buffer them while offline). */
const MAX_PAST_MS = 24 * 3_600_000;

/** "env:prod" → ["env", "prod"]; "critical" → ["critical", ""]. */
function splitTag(tag: string): [string, string] | null {
  if (typeof tag !== 'string') return null;
  const i = tag.indexOf(':');
  const key = (i < 0 ? tag : tag.slice(0, i)).trim();
  if (!key) return null;
  return [key, i < 0 ? '' : tag.slice(i + 1).trim()];
}

export class SyntheticsRecorder {
  private pending: PendingResult[] = [];
  private monitors = new Map<string, MonitorInfo>();
  private locationNames = new Map<string, string>();
  private loadedAt = -Infinity;
  private dropped = 0;

  constructor(private readonly ctx: Pick<Ctx, 'db' | 'config' | 'log'>) {}

  /** Queues a check result (other events are ignored). */
  handle(event: StreamEvent): void {
    if (event.type !== 'result') return;
    if (this.pending.length >= MAX_PENDING) {
      this.dropped++;
      return;
    }
    const at = Date.parse(event.at);
    this.pending.push({
      monitorId: event.monitorId,
      locationId: event.locationId,
      up: event.status === 'up',
      latencyMs: event.latencyMs,
      at: Number.isFinite(at) ? at : Date.now(),
    });
  }

  get queued(): number {
    return this.pending.length;
  }

  /** Writes the queued results as metrics. Returns the number of samples stored. */
  async flush(now = Date.now()): Promise<number> {
    if (this.dropped) {
      this.ctx.log.warn(`synthetic metrics: dropped ${this.dropped} check results (queue full)`);
      this.dropped = 0;
    }
    if (!this.pending.length) return 0;
    const batch = this.pending;
    this.pending = [];
    const stale = now - this.loadedAt >= REFRESH_MS;
    const missing = batch.some((r) => !this.monitors.has(r.monitorId));
    if (stale || (missing && now - this.loadedAt >= MISS_REFRESH_MS)) await this.load(now);
    const samples: MetricSample[] = [];
    for (const r of batch) {
      const m = this.monitors.get(r.monitorId);
      if (!m) continue;
      const tags: Record<string, string> = {};
      for (const [k, v] of Object.entries(m.tags)) tags[k] = v;
      Object.assign(tags, {
        monitor: m.name,
        monitor_id: r.monitorId,
        type: m.type,
        location: this.locationNames.get(r.locationId) ?? (r.locationId === this.ctx.config.locationId ? this.ctx.config.locationName : r.locationId),
      });
      if (m.service) tags.service = m.service;
      const latency = Number.isFinite(r.latencyMs) && r.latencyMs >= 0 ? r.latencyMs : null;
      // Same rule as the evaluator: a threshold of 0 (or none) never marks a check degraded.
      const status = !r.up ? 'down' : m.degradedThresholdMs && latency !== null && latency > m.degradedThresholdMs ? 'degraded' : 'up';
      if (latency !== null && m.type !== 'heartbeat') {
        samples.push({ name: 'synthetics.check.duration', kind: 'distribution', timestamp: r.at, value: latency, tags, unit: 'millisecond' });
      }
      samples.push({ name: 'synthetics.check.up', kind: 'gauge', timestamp: r.at, value: r.up ? 1 : 0, tags });
      samples.push({ name: 'synthetics.check.count', kind: 'count', timestamp: r.at, value: 1, tags: { ...tags, status } });
    }
    if (!samples.length) return 0;
    const res = await ingestMetrics(this.ctx, samples, { maxPastMs: MAX_PAST_MS, now });
    if (res.rejected) this.ctx.log.debug(`synthetic metrics: ${res.rejected} samples rejected`, res.errors);
    return res.accepted;
  }

  private async load(now: number): Promise<void> {
    this.loadedAt = now;
    const [monitorRows, serviceRows, locationRows] = await Promise.all([
      this.ctx.db
        .select({ id: monitors.id, name: monitors.name, type: monitors.type, degradedThresholdMs: monitors.degradedThresholdMs, serviceId: monitors.serviceId, tags: monitors.tags })
        .from(monitors),
      this.ctx.db.select({ id: services.id, name: services.name }).from(services),
      this.ctx.db.select({ id: locations.id, name: locations.name }).from(locations),
    ]);
    const serviceNames = new Map(serviceRows.map((s) => [s.id, s.name]));
    this.monitors = new Map(
      monitorRows.map((m) => {
        const tags: Record<string, string> = {};
        let n = 0;
        for (const raw of m.tags ?? []) {
          const kv = splitTag(raw);
          if (!kv || RESERVED_TAGS.has(kv[0].toLowerCase())) continue;
          tags[kv[0]] = kv[1];
          if (++n >= MAX_MONITOR_TAGS) break;
        }
        return [
          m.id,
          { name: m.name, type: m.type, degradedThresholdMs: m.degradedThresholdMs, service: m.serviceId ? (serviceNames.get(m.serviceId) ?? null) : null, tags },
        ];
      }),
    );
    this.locationNames = new Map(locationRows.map((l) => [l.id, l.name]));
  }
}

const FLUSH_MS = 10_000;

/** Subscribes a recorder to the bus and flushes it every 10 seconds (scaled by tickScale). */
export function syntheticsService(ctx: Ctx) {
  const recorder = new SyntheticsRecorder(ctx);
  let unsubscribe: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  let flushing: Promise<unknown> = Promise.resolve();
  const flush = () => {
    flushing = flushing.then(() => recorder.flush()).catch((err) => ctx.log.warn(`synthetic metrics flush failed: ${errorMessage(err)}`));
    return flushing;
  };
  return {
    name: 'synthetics.metrics',
    recorder,
    async start() {
      unsubscribe = ctx.bus.subscribe((event) => recorder.handle(event));
      timer = setInterval(() => void flush(), Math.max(10, Math.round(FLUSH_MS * ctx.config.tickScale)));
      timer.unref?.();
    },
    async stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearInterval(timer);
      timer = null;
      await flush();
    },
  };
}
