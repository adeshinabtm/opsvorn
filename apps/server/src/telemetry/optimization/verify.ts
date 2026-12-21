// Post-apply verification: compares the hours after a change with the same span before it
// (OOM kills, throttling, restarts, latency and errors) and pages when the workload regressed.
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { createAlert } from '../../engine/alerts';
import { rightsizingChanges, serviceDefinitions, services } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  displayCpu,
  displayMemory,
  type OptChange,
  type OptSettings,
  type Verification,
  type VerificationCheck,
  type VerificationStatus,
} from '../../shared/optimization';
import { changeRow, getChange, getSettings, type ChangeRow } from './store';
import type { HealthSignals, InvWorkload } from './types';
import { currentUsageSource } from './usage';

const HOUR = 3_600_000;
/** Less than this much time after the apply is not worth comparing. */
const MIN_SPAN_MS = 10 * 60_000;
/** Below this share of the window with data, a finished verification is inconclusive. */
const MIN_COVERAGE = 0.3;

const round = (v: number | null, digits = 3) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const pct = (v: number | null) => (v === null ? null : round(v * 100, 2));

/**
 * Compares health before and after a change. Thresholds are deliberately tolerant: one restart
 * or a slightly slower p95 is noise, a new OOM kill or a clear jump in throttling is not.
 */
export function evaluateHealth(before: HealthSignals, after: HealthSignals, opts: { throttlingThresholdPct: number; memoryLimit?: number | null; cpuRequest?: number | null }): VerificationCheck[] {
  const checks: VerificationCheck[] = [];
  const b = before;
  const a = after;
  {
    const regressed = a.ooms !== null && a.ooms >= 1 && a.ooms > (b.ooms ?? 0);
    checks.push({
      key: 'oom',
      label: 'OOM kills',
      unit: 'count',
      before: b.ooms,
      after: a.ooms,
      regressed,
      note: a.ooms === null ? 'OOM kills are not reported for this workload.' : regressed ? 'Containers were OOM-killed after the change: memory is too tight.' : null,
    });
  }
  {
    const limit = Math.max(opts.throttlingThresholdPct / 100, (b.throttling ?? 0) * 1.5 + 0.02);
    const regressed = a.throttling !== null && a.throttling > limit;
    checks.push({
      key: 'throttling',
      label: 'CPU throttling',
      unit: 'percent',
      before: pct(b.throttling),
      after: pct(a.throttling),
      regressed,
      note: a.throttling === null ? 'CFS throttling metrics are not available.' : regressed ? `Throttled in ${pct(a.throttling)}% of CFS periods (limit ${pct(limit)}%).` : null,
    });
  }
  {
    const regressed = a.restarts !== null && a.restarts >= 2 && a.restarts > 2 * (b.restarts ?? 0);
    checks.push({
      key: 'restarts',
      label: 'Container restarts',
      unit: 'count',
      before: b.restarts,
      after: a.restarts,
      regressed,
      note: a.restarts === null ? 'Restart counts are not reported for this workload.' : regressed ? 'Containers restart more often than before the change.' : null,
    });
  }
  if (b.latencyP95Ms !== null || a.latencyP95Ms !== null) {
    const regressed = a.latencyP95Ms !== null && b.latencyP95Ms !== null && a.latencyP95Ms > b.latencyP95Ms * 1.2 && a.latencyP95Ms - b.latencyP95Ms > 20;
    checks.push({
      key: 'latency_p95',
      label: 'Latency p95',
      unit: 'ms',
      before: round(b.latencyP95Ms, 1),
      after: round(a.latencyP95Ms, 1),
      regressed,
      note: b.latencyP95Ms === null ? 'No traffic before the change to compare with.' : regressed ? 'Requests are more than 20% slower than before the change.' : null,
    });
  }
  if (b.errorRate !== null || a.errorRate !== null) {
    const regressed = a.errorRate !== null && b.errorRate !== null && a.errorRate > b.errorRate + 0.01 && a.errorRate > b.errorRate * 1.5;
    checks.push({
      key: 'error_rate',
      label: 'Error rate',
      unit: 'percent',
      before: pct(b.errorRate),
      after: pct(a.errorRate),
      regressed,
      note: b.errorRate === null ? 'No traffic before the change to compare with.' : regressed ? 'More requests fail than before the change.' : null,
    });
  }
  checks.push({
    key: 'cpu_p95',
    label: 'CPU p95 per pod',
    unit: 'cores',
    before: round(b.cpuP95),
    after: round(a.cpuP95),
    regressed: false,
    note: a.cpuP95 !== null && opts.cpuRequest && a.cpuP95 > opts.cpuRequest ? `Above the new request of ${displayCpu(opts.cpuRequest)}.` : null,
  });
  checks.push({
    key: 'memory_max',
    label: 'Peak memory per pod',
    unit: 'bytes',
    before: b.memoryMax === null ? null : Math.round(b.memoryMax),
    after: a.memoryMax === null ? null : Math.round(a.memoryMax),
    regressed: false,
    note: a.memoryMax !== null && opts.memoryLimit && a.memoryMax > opts.memoryLimit * 0.9 ? `Within 10% of the new limit of ${displayMemory(opts.memoryLimit)}.` : null,
  });
  return checks;
}

/** The workload as the change left it (enough for the usage source's health query). */
function workloadOf(row: ChangeRow): InvWorkload {
  return {
    cluster: row.cluster,
    namespace: row.namespace,
    kind: row.kind as InvWorkload['kind'],
    name: row.name,
    labels: {},
    containers: (row.containers ?? []).map((c) => ({ name: c.name, image: null, requests: c.after.requests, limits: c.after.limits })),
    replicas: row.replicas?.after ?? null,
    hpa: null,
    pool: null,
    service: row.service,
    multiArch: null,
    source: 'change',
  };
}

function sum(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? known.reduce((s, v) => s + v, 0) : null;
}

/** On-call service to page: the configured one, else the service catalog's, else a same-named service. */
async function oncallService(ctx: Ctx, settings: OptSettings, service: string | null): Promise<string | null> {
  if (settings.alertServiceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, settings.alertServiceId));
    if (s) return s.id;
  }
  if (!service) return null;
  const [def] = await ctx.db.select({ id: serviceDefinitions.oncallServiceId }).from(serviceDefinitions).where(eq(serviceDefinitions.service, service));
  if (def?.id) return def.id;
  const [s] = await ctx.db.select({ id: services.id }).from(services).where(sql`lower(${services.name}) = ${service.toLowerCase()}`).limit(1);
  return s?.id ?? null;
}

const fmt = (c: VerificationCheck, v: number | null) => {
  if (v === null) return 'n/a';
  if (c.unit === 'percent') return `${v}%`;
  if (c.unit === 'ms') return `${v} ms`;
  if (c.unit === 'cores') return displayCpu(v);
  if (c.unit === 'bytes') return displayMemory(v);
  return String(v);
};

async function page(ctx: Ctx, row: ChangeRow, checks: VerificationCheck[], settings: OptSettings): Promise<number | null> {
  const bad = checks.filter((c) => c.regressed);
  const target = `${row.kind} ${row.namespace}/${row.name}`;
  const summary = `Rightsizing regression: ${target} (${bad.map((c) => c.label.toLowerCase()).join(', ')})`;
  const url = `/optimization/changes?change=${row.id}`;
  const details = [
    `${target} in ${row.cluster} regressed after its requests and limits changed ${row.appliedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
    '',
    ...bad.map((c) => `- ${c.label}: ${fmt(c, c.before)} before, ${fmt(c, c.after)} after. ${c.note ?? ''}`.trim()),
    '',
    'Changed:',
    ...(row.containers ?? []).map(
      (c) => `- ${c.name}: CPU ${displayCpu(c.before.requests.cpu)} → ${displayCpu(c.after.requests.cpu)}, memory ${displayMemory(c.before.requests.memory)} → ${displayMemory(c.after.requests.memory)} (limit ${displayMemory(c.before.limits.memory)} → ${displayMemory(c.after.limits.memory)})`,
    ),
    '',
    `Review or revert: ${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
  ].join('\n');
  const dedupKey = `rightsizing:${row.cluster}/${row.namespace}/${row.name}`;
  let alertId: number | null = null;
  const serviceId = await oncallService(ctx, settings, row.service);
  if (serviceId) {
    try {
      const { alert } = await createAlert(
        ctx,
        {
          serviceId,
          summary,
          details,
          severity: 'high',
          source: 'rightsizing',
          dedupKey,
          meta: { changeId: row.id, cluster: row.cluster, namespace: row.namespace, kind: row.kind, workload: row.name, url },
        },
        { via: 'rightsizing', name: 'Opsvorn rightsizing' },
      );
      alertId = alert.id;
    } catch (err) {
      ctx.log.warn(`rightsizing: could not page for ${target}: ${errorMessage(err)}`);
    }
  } else {
    ctx.log.warn(`rightsizing: ${target} regressed but no on-call service is configured (Optimization settings)`);
  }
  if (settings.channelIds.length) {
    try {
      await notifyChannels(
        ctx,
        settings.channelIds,
        noticeMessage(ctx, {
          title: summary,
          text: bad.map((c) => `${c.label}: ${fmt(c, c.before)} → ${fmt(c, c.after)}`).join('; '),
          url,
          state: 'degraded',
          severity: 'high',
          fields: [
            { name: 'Cluster', value: row.cluster },
            { name: 'Workload', value: `${row.namespace}/${row.name}` },
          ],
          dedupKey,
        }),
      );
    } catch (err) {
      ctx.log.warn(`rightsizing: channel notice for ${target} failed: ${errorMessage(err)}`);
    }
  }
  return alertId;
}

/** Re-checks one watched change. Changes that are not being watched come back unchanged. */
export async function verifyChange(ctx: Ctx, changeId: string, now = Date.now()): Promise<OptChange> {
  const row = await changeRow(ctx, changeId);
  if (row.status !== 'applied' || row.verifyStatus !== 'watching') return getChange(ctx, row.id);
  const settings = await getSettings(ctx);
  const appliedAt = row.appliedAt.getTime();
  const until = row.verifyUntil?.getTime() ?? appliedAt + settings.verificationHours * HOUR;
  const end = Math.min(now, until);
  const span = end - appliedAt;
  const prev = (row.verification ?? {}) as Partial<Verification>;
  const windowHours = prev.windowHours ?? settings.verificationHours;
  if (span < MIN_SPAN_MS) {
    await ctx.db
      .update(rightsizingChanges)
      .set({ verification: { ...prev, windowHours, checkedAt: new Date(now).toISOString(), verdict: 'Watching: too soon after the change to compare.' } })
      .where(eq(rightsizingChanges.id, row.id));
    return getChange(ctx, row.id);
  }
  const w = workloadOf(row);
  const source = currentUsageSource();
  const [before, after] = await Promise.all([
    source.health(ctx, w, { from: appliedAt - span, to: appliedAt }),
    source.health(ctx, w, { from: appliedAt, to: end }),
  ]);
  const containers = row.containers ?? [];
  const checks = evaluateHealth(before, after, {
    throttlingThresholdPct: settings.throttlingThresholdPct,
    memoryLimit: containers.length === 1 ? containers[0]!.after.limits.memory : sum(containers.map((c) => c.after.limits.memory)),
    cpuRequest: sum(containers.map((c) => c.after.requests.cpu)),
  });
  const regressed = checks.filter((c) => c.regressed);
  const hours = Math.round((span / HOUR) * 10) / 10;
  let status: VerificationStatus = 'watching';
  let verdict: string;
  let alertId: number | null = row.alertId;
  if (regressed.length) {
    status = 'regressed';
    verdict = `Regressed ${hours} h after the change: ${regressed.map((c) => c.label.toLowerCase()).join(', ')}. Revert it or raise the requests.`;
    alertId = (await page(ctx, row, checks, settings)) ?? row.alertId;
  } else if (now >= until) {
    if (after.coverage < MIN_COVERAGE) {
      status = 'insufficient_data';
      verdict = `Inconclusive: usage data covers ${Math.round(after.coverage * 100)}% of the ${windowHours} h after the change.`;
    } else {
      status = 'ok';
      verdict = `Verified: no OOM kills, throttling, restart, latency or error regressions in the ${windowHours} h after the change.`;
    }
  } else {
    verdict = `Watching: ${hours} of ${windowHours} h checked, no regressions so far.`;
  }
  await ctx.db
    .update(rightsizingChanges)
    .set({
      verifyStatus: status,
      alertId,
      verification: { windowHours, checks, verdict, checkedAt: new Date(now).toISOString(), coverage: round(after.coverage, 2) },
    })
    .where(and(eq(rightsizingChanges.id, row.id), eq(rightsizingChanges.verifyStatus, 'watching')));
  return getChange(ctx, row.id);
}

/** Loop body: re-checks every watched change. */
export async function verifyChanges(ctx: Ctx, now = Date.now()): Promise<{ checked: number; regressed: number }> {
  const watching = await ctx.db
    .select({ id: rightsizingChanges.id })
    .from(rightsizingChanges)
    .where(and(eq(rightsizingChanges.status, 'applied'), eq(rightsizingChanges.verifyStatus, 'watching')))
    .limit(200);
  let regressed = 0;
  for (const { id } of watching) {
    try {
      const change = await verifyChange(ctx, id, now);
      if (change.verification.status === 'regressed') regressed++;
    } catch (err) {
      ctx.log.warn(`rightsizing: verifying change ${id} failed: ${errorMessage(err)}`);
    }
  }
  return { checked: watching.length, regressed };
}
