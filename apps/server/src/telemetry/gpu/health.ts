// GPU health events: XID errors, uncorrectable ECC errors, retired pages, row-remapping failures and
// lost GPUs. There is one open event per GPU and rule (repeats raise its count). Page-worthy events
// page the configured service through createAlert (dedup key gpu:<uuid>:<rule>), and the alert is
// resolved when the event clears on its own.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { gpuDevices, gpuHealthEvents } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, utcTime } from '../../lib/util';
import type { GpuSeverity } from '../../shared/gpu';
import { chunk, dbState } from '../metrics/db';
import { ingestMetrics } from '../metrics/store';
import { registerIngestTap } from '../taps';
import { computeHealth, deviceLabel, deviceTags, type DeviceRow, type EventRow, isStale } from './device';
import { decodeXid, modelLabel } from './models';
import { normalizePciBusId, parseKernelXid, pciKey } from './nvidia-smi';
import { loadGpuSettings } from './settings';

export interface GpuSignal {
  uuid: string;
  host: string;
  /** xid-<code>, ecc-dbe, retired-pages, row-remap, lost, reset-required, unknown-error */
  rule: string;
  code?: number | null;
  severity: GpuSeverity;
  title: string;
  detail: string;
  /** Page the GPU alert service (when one is configured). */
  page: boolean;
  /** Epoch milliseconds. */
  at: number;
  count?: number;
  meta?: Record<string, unknown>;
}

/** What to do about the non-XID rules (XIDs carry their own action). */
export const RULE_ACTIONS: Record<string, string> = {
  'ecc-dbe': 'Drain the node, reset the GPU (nvidia-smi -r) and check retired pages and row remapping; replace the GPU if errors recur.',
  'retired-pages': 'Reset the GPU at the next maintenance window so pending pages retire; replace it if the count keeps growing.',
  'row-remap': 'Row remapping failed: the GPU cannot repair its memory. Drain the node and replace the GPU.',
  lost: 'Check that the GPU is still on the PCIe bus (lspci, nvidia-smi); drain the node, then reboot or reseat the GPU.',
  'reset-required': 'Drain the node and reset the GPU (nvidia-smi -r) or reboot it.',
  'unknown-error': 'Collect nvidia-bug-report.sh output and reset the GPU; replace it if the error persists.',
};

/** Quiet periods after which an event clears on its own. */
const XID_QUIET_MS = 30 * 60_000;
const ECC_QUIET_MS = 6 * 3_600_000;
const DEFAULT_QUIET_MS = 24 * 3_600_000;
const PAGE_RETRY_MS = 10 * 60_000;
/** Stale GPUs older than this are no longer reported as lost (decommissioned). */
const LOST_HORIZON_MS = 7 * 86_400_000;

const SEVERITY_RANK: Record<string, number> = { info: 0, warning: 1, critical: 2 };
const worse = (a: GpuSeverity, b: GpuSeverity): GpuSeverity => ((SEVERITY_RANK[b] ?? 1) > (SEVERITY_RANK[a] ?? 1) ? b : a);

export function actionFor(rule: string, code: number | null | undefined): string {
  if (rule.startsWith('xid-') && code) return decodeXid(code).action;
  return RULE_ACTIONS[rule] ?? '';
}

/** Signal for one XID occurrence (or `count` of them). */
export function xidSignal(d: { uuid: string; host: string }, code: number, at: number, opts: { count?: number; message?: string; via: string }): GpuSignal {
  const info = decodeXid(code);
  const n = opts.count ?? 1;
  const detail = opts.message ? `${opts.via}: ${opts.message}` : `${opts.via} reported XID ${code}${n > 1 ? ` ×${n}` : ''} (${info.title}).`;
  return { uuid: d.uuid, host: d.host, rule: `xid-${code}`, code, severity: info.severity, title: `XID ${code}: ${info.title}`, detail, page: info.page, at, count: n, meta: { category: info.category } };
}

/**
 * Records signals as health events: a new open event per GPU and rule, or a higher count on the open
 * one. Page-worthy signals page the configured service (repeats bump the open alert, or page again
 * when it was resolved). Returns the number of events written.
 */
export async function raiseGpuSignals(ctx: Ctx, signals: GpuSignal[]): Promise<number> {
  if (!signals.length) return 0;
  const merged = new Map<string, GpuSignal>();
  for (const s of signals) {
    const key = `${s.uuid}\n${s.rule}`;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { ...s, count: s.count ?? 1, meta: { ...s.meta } });
      continue;
    }
    prev.count = (prev.count ?? 1) + (s.count ?? 1);
    if (s.at >= prev.at) Object.assign(prev, { at: s.at, detail: s.detail, title: s.title, host: s.host, code: s.code ?? prev.code, meta: { ...prev.meta, ...s.meta } });
    prev.severity = worse(prev.severity, s.severity);
    prev.page = prev.page || s.page;
  }
  const settings = await loadGpuSettings(ctx);
  let written = 0;
  for (const s of merged.values()) {
    const at = new Date(s.at);
    const meta = { ...s.meta, ...(s.page ? { page: true } : {}) };
    const n = s.count ?? 1;
    const [inserted] = await ctx.db
      .insert(gpuHealthEvents)
      .values({ gpuUuid: s.uuid, host: s.host, rule: s.rule, code: s.code ?? null, severity: s.severity, title: s.title.slice(0, 300), detail: s.detail.slice(0, 2000), count: n, meta, firstSeenAt: at, lastSeenAt: at })
      .onConflictDoNothing()
      .returning();
    let event: EventRow | undefined = inserted;
    if (!event) {
      [event] = await ctx.db
        .update(gpuHealthEvents)
        .set({
          count: sql`${gpuHealthEvents.count} + ${n}`,
          lastSeenAt: sql`greatest(${gpuHealthEvents.lastSeenAt}, ${at.toISOString()}::timestamptz)`,
          title: s.title.slice(0, 300),
          detail: s.detail.slice(0, 2000),
          host: s.host,
          severity: sql`case when ${gpuHealthEvents.severity} = 'critical' or ${s.severity} = 'critical' then 'critical' when ${gpuHealthEvents.severity} = 'warning' or ${s.severity} = 'warning' then 'warning' else 'info' end`,
          meta: sql`${gpuHealthEvents.meta} || ${JSON.stringify(meta)}::jsonb`,
        })
        .where(and(eq(gpuHealthEvents.gpuUuid, s.uuid), eq(gpuHealthEvents.rule, s.rule), eq(gpuHealthEvents.status, 'open')))
        .returning();
    }
    if (!event) continue;
    written++;
    if (s.page && settings.alertServiceId) await pageEvent(ctx, event, settings.alertServiceId);
  }
  return written;
}

/** Pages (or re-pages) the GPU alert service for an event. Failures are kept on the event and retried. */
export async function pageEvent(ctx: Ctx, e: EventRow, serviceId: string): Promise<boolean> {
  const [d] = await ctx.db.select().from(gpuDevices).where(eq(gpuDevices.uuid, e.gpuUuid));
  const where = d ? deviceLabel(d) : `${e.host} ${e.gpuUuid}`;
  const model = d && d.model !== 'unknown' ? modelLabel(d.model, d.name) : null;
  const url = `${ctx.config.baseUrl.replace(/\/$/, '')}/gpu/devices/${encodeURIComponent(e.gpuUuid)}`;
  const action = actionFor(e.rule, e.code);
  const pod = d?.pod ? `${d.namespace ? `${d.namespace}/` : ''}${d.pod}` : null;
  const details = [
    e.detail,
    '',
    `Host: ${e.host}`,
    `GPU: ${where}${model ? ` (${model})` : ''}`,
    `UUID: ${e.gpuUuid}`,
    pod ? `Pod: ${pod}` : null,
    d?.job ? `Job: ${d.job}` : null,
    action ? `Action: ${action}` : null,
    `Open in Opsvorn: ${url}`,
  ]
    .filter((l) => l !== null)
    .join('\n');
  try {
    const { alert } = await createAlert(
      ctx,
      {
        serviceId,
        summary: `${e.title} on ${where}${model ? ` (${model})` : ''}`,
        details,
        severity: e.severity === 'critical' ? 'critical' : e.severity === 'warning' ? 'warning' : 'info',
        source: 'gpu',
        dedupKey: `gpu:${e.gpuUuid}:${e.rule}`,
        meta: { url, gpuUuid: e.gpuUuid, host: e.host, rule: e.rule, code: e.code, pod: d?.pod ?? null, namespace: d?.namespace ?? null, job: d?.job ?? null },
      },
      { via: 'gpu', name: 'Opsvorn GPU monitoring' },
    );
    await ctx.db
      .update(gpuHealthEvents)
      .set({ paged: true, alertId: alert.id, meta: sql`(${gpuHealthEvents.meta} - 'pageError' - 'pageErrorAt') || ${JSON.stringify({ serviceId })}::jsonb` })
      .where(eq(gpuHealthEvents.id, e.id));
    return true;
  } catch (err) {
    const message = errorMessage(err).slice(0, 300);
    await ctx.db
      .update(gpuHealthEvents)
      .set({ meta: sql`${gpuHealthEvents.meta} || ${JSON.stringify({ pageError: message, pageErrorAt: Date.now() })}::jsonb` })
      .where(eq(gpuHealthEvents.id, e.id));
    ctx.log.warn(`gpu: paging ${e.rule} on ${e.gpuUuid} failed: ${message}`);
    return false;
  }
}

async function resolveEvent(ctx: Ctx, e: EventRow, resolution: string, now: number, by?: string): Promise<boolean> {
  const [row] = await ctx.db
    .update(gpuHealthEvents)
    .set({ status: 'resolved', resolvedAt: new Date(now), meta: sql`${gpuHealthEvents.meta} || ${JSON.stringify({ resolution, ...(by ? { resolvedBy: by } : {}) })}::jsonb` })
    .where(and(eq(gpuHealthEvents.id, e.id), eq(gpuHealthEvents.status, 'open')))
    .returning({ id: gpuHealthEvents.id });
  if (!row) return false;
  const serviceId = typeof e.meta?.serviceId === 'string' ? e.meta.serviceId : null;
  if (e.paged && serviceId) {
    try {
      await resolveServiceAlerts(ctx, serviceId, `gpu:${e.gpuUuid}:${e.rule}`, 'gpu');
    } catch (err) {
      ctx.log.warn(`gpu: resolving the alert of ${e.rule} on ${e.gpuUuid} failed: ${errorMessage(err)}`);
    }
  }
  return true;
}

/** Resolves an event by hand (API). Its alert, if it paged, is resolved too. */
export async function resolveGpuEventById(ctx: Ctx, id: string, by: string): Promise<EventRow | null> {
  const [e] = await ctx.db.select().from(gpuHealthEvents).where(eq(gpuHealthEvents.id, id));
  if (!e) return null;
  if (e.status === 'open') {
    await resolveEvent(ctx, e, `Resolved by ${by}`, Date.now(), by);
    await refreshHealth(ctx, [e.gpuUuid]);
  }
  const [after] = await ctx.db.select().from(gpuHealthEvents).where(eq(gpuHealthEvents.id, id));
  return after ?? null;
}

/** Why an open event has cleared, or null while it still applies. */
export function autoResolution(e: EventRow, d: DeviceRow | undefined, now: number): string | null {
  if (!d) return 'The GPU was removed from the inventory';
  const state = d.state ?? {};
  const cond = state.conditions ?? [];
  const fresh = !isStale(d, now);
  const quiet = now - e.lastSeenAt.getTime();
  const sampledSince = d.lastSeenAt.getTime() > e.lastSeenAt.getTime();
  if (e.rule === 'lost') {
    return fresh && d.lastSeenAt.getTime() > e.firstSeenAt.getTime() && !cond.includes('lost') && !cond.includes('missing') ? 'The GPU is reporting again' : null;
  }
  if (e.rule === 'reset-required' || e.rule === 'unknown-error') {
    return sampledSince && !cond.includes(e.rule) ? 'nvidia-smi no longer reports the condition' : null;
  }
  if (e.rule.startsWith('xid-')) {
    return quiet >= XID_QUIET_MS && fresh && !cond.includes('lost') && !cond.includes('reset-required') ? `No XID ${e.code ?? e.rule.slice(4)} for 30 minutes` : null;
  }
  if (e.rule === 'ecc-dbe') {
    if (sampledSince && state.eccDbeVolatile === 0) return 'The volatile ECC counter is back to 0 (the GPU was reset)';
    return quiet >= ECC_QUIET_MS && fresh ? 'No new uncorrectable ECC errors for 6 hours' : null;
  }
  if (e.rule === 'row-remap') return sampledSince && state.rowRemapFailure === false && quiet >= XID_QUIET_MS ? 'Row remapping no longer reports a failure' : null;
  if (e.rule === 'retired-pages') return quiet >= DEFAULT_QUIET_MS && !state.retiredPending ? 'No new retired pages for 24 hours' : null;
  return quiet >= DEFAULT_QUIET_MS ? 'Quiet for 24 hours' : null;
}

/** Recomputes the health column of some (or all) devices from their state and open events. */
export async function refreshHealth(ctx: Ctx, uuids?: string[]): Promise<number> {
  if (uuids && !uuids.length) return 0;
  const devices: Array<Pick<DeviceRow, 'uuid' | 'state' | 'health'>> = [];
  const events: Array<Pick<EventRow, 'gpuUuid' | 'rule' | 'severity'>> = [];
  const cols = { uuid: gpuDevices.uuid, state: gpuDevices.state, health: gpuDevices.health };
  const ecols = { gpuUuid: gpuHealthEvents.gpuUuid, rule: gpuHealthEvents.rule, severity: gpuHealthEvents.severity };
  if (uuids) {
    for (const part of chunk([...new Set(uuids)], 500)) {
      devices.push(...(await ctx.db.select(cols).from(gpuDevices).where(inArray(gpuDevices.uuid, part))));
      events.push(...(await ctx.db.select(ecols).from(gpuHealthEvents).where(and(eq(gpuHealthEvents.status, 'open'), inArray(gpuHealthEvents.gpuUuid, part)))));
    }
  } else {
    devices.push(...(await ctx.db.select(cols).from(gpuDevices)));
    events.push(...(await ctx.db.select(ecols).from(gpuHealthEvents).where(eq(gpuHealthEvents.status, 'open'))));
  }
  return writeHealth(ctx, devices, events);
}

async function writeHealth(ctx: Ctx, devices: Array<Pick<DeviceRow, 'uuid' | 'state' | 'health'>>, events: Array<Pick<EventRow, 'gpuUuid' | 'rule' | 'severity'>>): Promise<number> {
  const byUuid = new Map<string, Array<{ rule: string; severity: string }>>();
  for (const e of events) {
    const list = byUuid.get(e.gpuUuid) ?? [];
    list.push(e);
    byUuid.set(e.gpuUuid, list);
  }
  const changes = devices
    .map((d) => ({ uuid: d.uuid, health: computeHealth(d.state ?? {}, byUuid.get(d.uuid) ?? []), prev: d.health }))
    .filter((c) => c.health !== c.prev)
    .map(({ uuid, health }) => ({ uuid, health }));
  for (const part of chunk(changes, 500)) {
    await ctx.db.execute(sql`
      update gpu_devices g set health = v.health
      from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as v(uuid text, health text)
      where g.uuid = v.uuid`);
  }
  return changes.length;
}

export interface HealthPass {
  lost: number;
  resolved: number;
  paged: number;
  healthChanged: number;
}

/**
 * Leader loop: flags GPUs that stopped reporting while the rest of their host still reports (lost),
 * clears events whose condition is gone, retries failed pages and refreshes the health column.
 */
export async function evaluateGpuHealth(ctx: Ctx, now = Date.now()): Promise<HealthPass> {
  const settings = await loadGpuSettings(ctx);
  const devices = await ctx.db.select().from(gpuDevices);
  const byUuid = new Map(devices.map((d) => [d.uuid, d]));
  let open = await ctx.db.select().from(gpuHealthEvents).where(eq(gpuHealthEvents.status, 'open'));
  const pass: HealthPass = { lost: 0, resolved: 0, paged: 0, healthChanged: 0 };

  // Lost: a physical GPU silent for 10 minutes on a host whose other GPUs (or its MIG instances) report.
  const freshHosts = new Set<string>();
  const freshParents = new Set<string>();
  for (const d of devices) {
    if (isStale(d, now)) continue;
    freshHosts.add(d.host);
    if (d.migParent) freshParents.add(d.migParent);
  }
  const openKeys = new Set(open.map((e) => `${e.gpuUuid}\n${e.rule}`));
  const candidates = devices.filter(
    (d) =>
      !d.migParent &&
      isStale(d, now) &&
      now - d.lastSeenAt.getTime() < LOST_HORIZON_MS &&
      freshHosts.has(d.host) &&
      !freshParents.has(d.uuid) &&
      (d.sources ?? []).some((s) => s === 'dcgm' || s === 'nvidia-smi') &&
      !openKeys.has(`${d.uuid}\nlost`),
  );
  if (candidates.length) {
    const latest = new Map<string, number>();
    for (const part of chunk(candidates.map((d) => d.uuid), 500)) {
      const rowsLost = await ctx.db
        .select({ uuid: gpuHealthEvents.gpuUuid, at: sql<string>`max(${gpuHealthEvents.firstSeenAt})` })
        .from(gpuHealthEvents)
        .where(and(eq(gpuHealthEvents.rule, 'lost'), inArray(gpuHealthEvents.gpuUuid, part)))
        .groupBy(gpuHealthEvents.gpuUuid);
      for (const r of rowsLost) latest.set(r.uuid, new Date(r.at).getTime());
    }
    const signals: GpuSignal[] = candidates
      .filter((d) => (latest.get(d.uuid) ?? 0) < d.lastSeenAt.getTime())
      .map((d) => ({
        uuid: d.uuid,
        host: d.host,
        rule: 'lost',
        severity: 'critical' as const,
        title: 'GPU stopped reporting',
        detail: `${deviceLabel(d)} has sent no samples since ${utcTime(d.lastSeenAt)} while other GPUs on ${d.host} still report. It may have fallen off the bus.`,
        page: true,
        at: now,
        meta: { lastSeenAt: d.lastSeenAt.toISOString(), stale: true },
      }));
    pass.lost = await raiseGpuSignals(ctx, signals);
    if (pass.lost) open = await ctx.db.select().from(gpuHealthEvents).where(eq(gpuHealthEvents.status, 'open'));
  }

  // Auto-resolve.
  const stillOpen: EventRow[] = [];
  for (const e of open) {
    const reason = autoResolution(e, byUuid.get(e.gpuUuid), now);
    if (reason && (await resolveEvent(ctx, e, reason, now))) pass.resolved++;
    else stillOpen.push(e);
  }

  // Pages that failed or were waiting for an alert service.
  if (settings.alertServiceId) {
    for (const e of stillOpen) {
      if (e.paged || e.meta?.page !== true) continue;
      const failedAt = typeof e.meta.pageErrorAt === 'number' ? e.meta.pageErrorAt : 0;
      if (now - failedAt < PAGE_RETRY_MS) continue;
      if (await pageEvent(ctx, e, settings.alertServiceId)) pass.paged++;
    }
  }

  pass.healthChanged = await writeHealth(ctx, devices, stillOpen);
  return pass;
}

// ---------------------------------------------------------------- kernel log XIDs

export interface KernelXidEntry {
  host: string;
  /** PCI address from the log line ("PCI:0000:3b:00"). */
  pci: string;
  code: number;
  message: string;
  at: number;
}

/** DCGM watches XIDs of a GPU whose samples carried an XID field this recently. */
const DCGM_XID_FRESH_MS = 10 * 60_000;

/**
 * Records XIDs found in kernel logs ("NVRM: Xid (PCI:0000:3b:00): 79, …"), shipped by the Opsvorn Agent
 * or any log shipper, or posted to /gpu/intake/kernel-log. GPUs are matched by host and PCI address;
 * unknown ones are added to the inventory. GPUs whose XIDs DCGM already reports are skipped so an
 * XID is not counted twice.
 */
export async function recordKernelXids(ctx: Ctx, entries: KernelXidEntry[], now = Date.now()): Promise<{ recorded: number; skipped: number }> {
  if (!entries.length) return { recorded: 0, skipped: 0 };
  const hosts = [...new Set(entries.map((e) => e.host))];
  const devices: DeviceRow[] = [];
  for (const part of chunk(hosts, 200)) devices.push(...(await ctx.db.select().from(gpuDevices).where(inArray(gpuDevices.host, part))));
  const byPci = new Map<string, DeviceRow>();
  for (const d of devices) {
    const key = pciKey(d.pciBusId);
    if (key && !d.migParent) byPci.set(`${d.host}\n${key}`, d);
  }
  const signals: GpuSignal[] = [];
  const samples: Parameters<typeof ingestMetrics>[1] = [];
  const stubs = new Map<string, { uuid: string; host: string; pciBusId: string; at: number }>();
  const last = new Map<string, { code: number; at: number }>();
  let skipped = 0;
  for (const x of entries) {
    const key = pciKey(x.pci);
    const d = key ? byPci.get(`${x.host}\n${key}`) : undefined;
    if (d && d.state?.xidReportedAt && now - d.state.xidReportedAt < DCGM_XID_FRESH_MS) {
      skipped++;
      continue;
    }
    const pciBusId = normalizePciBusId(x.pci.replace(/^pci:/i, ''));
    const uuid = d?.uuid ?? `${x.host}/pci:${pciBusId}`;
    if (!d && !stubs.has(uuid)) stubs.set(uuid, { uuid, host: x.host, pciBusId, at: x.at });
    signals.push(xidSignal({ uuid, host: x.host }, x.code, x.at, { message: x.message || undefined, via: 'Kernel log' }));
    const tags = d ? deviceTags(d) : { gpu_uuid: uuid, gpu_model: 'unknown' };
    samples.push({ name: 'gpu.xid_errors', kind: 'count', timestamp: x.at, value: 1, tags: { ...tags, xid: String(x.code) }, host: x.host, unit: 'error' });
    const prev = last.get(uuid);
    if (!prev || x.at >= prev.at) last.set(uuid, { code: x.code, at: x.at });
  }
  for (const s of stubs.values()) {
    await ctx.db
      .insert(gpuDevices)
      .values({ uuid: s.uuid, host: s.host, pciBusId: s.pciBusId, sources: ['kernel-log'], firstSeenAt: new Date(s.at), lastSeenAt: new Date(s.at) })
      .onConflictDoNothing();
  }
  for (const [uuid, l] of last) {
    await ctx.db
      .update(gpuDevices)
      .set({ lastXid: l.code, lastXidAt: new Date(l.at) })
      .where(and(eq(gpuDevices.uuid, uuid), sql`(${gpuDevices.lastXidAt} is null or ${gpuDevices.lastXidAt} <= ${new Date(l.at).toISOString()}::timestamptz)`));
  }
  if (samples.length) await ingestMetrics(ctx, samples, { maxPastMs: 2 * 3_600_000, now });
  await raiseGpuSignals(ctx, signals);
  await refreshHealth(ctx, [...last.keys()]);
  return { recorded: signals.length, skipped };
}

interface KernelBuffer {
  entries: KernelXidEntry[];
  /** host + line → first seen (log shippers resend lines; one line is one XID). */
  seen: Map<string, number>;
}

const KERNEL_BUFFER_MAX = 1000;
const SEEN_MAX = 10_000;
const SEEN_TTL_MS = 10 * 60_000;

function kernelBuffer(ctx: Pick<Ctx, 'db'>): KernelBuffer {
  return dbState(ctx, 'gpu:kernel-xids', () => ({ entries: [], seen: new Map() }));
}

/**
 * Parses kernel log lines into XIDs, dropping lines already seen (log shippers and dmesg re-sends
 * repeat them). `key` identifies a line; the default is its time and text.
 */
export function dedupeKernelLines(ctx: Pick<Ctx, 'db'>, host: string, lines: Array<{ message: string; at: number; key?: string }>, now = Date.now()): KernelXidEntry[] {
  const buf = kernelBuffer(ctx);
  const out: KernelXidEntry[] = [];
  for (const l of lines) {
    const x = parseKernelXid(l.message);
    if (!x) continue;
    const key = `${host}\n${l.key ?? `${l.at}\n${l.message.trim()}`}`;
    if (buf.seen.has(key)) {
      // Refresh: a line that keeps being re-sent must not age out and count again.
      buf.seen.delete(key);
      buf.seen.set(key, now);
      continue;
    }
    if (buf.seen.size >= SEEN_MAX) {
      // Oldest first (insertion order): drop expired keys, and at least half of them.
      for (const [k, at] of buf.seen) {
        if (now - at < SEEN_TTL_MS && buf.seen.size < SEEN_MAX / 2) break;
        buf.seen.delete(k);
      }
    }
    buf.seen.set(key, now);
    out.push({ host, pci: x.pci, code: x.code, message: x.message, at: l.at });
  }
  return out;
}

/** Queues kernel log lines that report XIDs. Returns how many were new XIDs. */
export function bufferKernelLines(ctx: Pick<Ctx, 'db'>, host: string, lines: Array<{ message: string; at: number }>, now = Date.now()): number {
  const buf = kernelBuffer(ctx);
  const room = Math.max(0, KERNEL_BUFFER_MAX - buf.entries.length);
  const entries = dedupeKernelLines(ctx, host, lines, now).slice(0, room);
  buf.entries.push(...entries);
  return entries.length;
}

/** Writes the queued kernel XIDs (a short non-leader loop on every instance). */
export async function flushKernelXids(ctx: Ctx, now = Date.now()): Promise<{ recorded: number; skipped: number }> {
  const buf = kernelBuffer(ctx);
  if (!buf.entries.length) return { recorded: 0, skipped: 0 };
  const entries = buf.entries.splice(0, buf.entries.length);
  return recordKernelXids(ctx, entries, now);
}

let tapSeq = 0;

/** Watches ingested logs for kernel XID lines (Opsvorn Agent journald/dmesg, Fluent Bit, OTLP…). */
export function registerKernelXidTap(ctx: Ctx): () => void {
  return registerIngestTap({
    name: `gpu-kernel-xid-${++tapSeq}`,
    db: ctx.db,
    logs: ({ logs }) => {
      for (const l of logs) {
        if (!l.host || typeof l.message !== 'string' || !l.message.includes('NVRM: Xid')) continue;
        bufferKernelLines(ctx, l.host, [{ message: l.message, at: l.timestamp }]);
      }
    },
  });
}
