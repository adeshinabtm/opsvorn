// Trigger matching. Bus events (alerts, incidents, monitors) are recorded once in the workflow_events
// inbox under an idempotency key, then matched against enabled workflows; each match starts one run
// keyed by the event, so a replayed or duplicated event never starts a second run. Schedules fire
// from the leader tick and webhooks start runs directly.
import crypto from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { and, desc, eq, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { alerts, incidents, monitors, serviceDefinitions, services, users, workflowEvents, workflowRuns, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { rows } from '../api/helpers';
import { incidentUrl, keyOf } from '../engine/incident-core';
import { errorMessage } from '../lib/util';
import { evalExpression, renderTemplate, truthy } from '../shared/workflow-expr';
import type { StreamEvent } from '../shared/types';
import { coerceInputs, type WorkflowDefinition, type WorkflowTrigger, type WorkflowTriggerType } from '../shared/workflows';
import { createRun, kick, MAX_CHAIN_DEPTH, type RunRow, type WorkflowRow } from './engine';
import { track, wfState } from './state';

type EventRow = typeof workflowEvents.$inferSelect;
type Payload = Record<string, unknown>;

/** Automatic runs one workflow may start per minute (a runaway loop stops here). */
export const AUTO_RUNS_PER_MINUTE = 60;
const BATCH = 50;
const CREATED_WINDOW_MS = 10 * 60_000;
const DECLARED_WINDOW_MS = 2 * 60_000;

// ------------------------------------------------------------------ listener

/** Subscribes to the bus (once per Ctx). Events are handled after the emitting code finished. */
export function startTriggerListener(ctx: Ctx): void {
  const st = wfState(ctx);
  if (st.unsubscribe) return;
  st.unsubscribe = ctx.bus.subscribe((ev) => {
    if (st.closed || (ev.type !== 'alert' && ev.type !== 'incident' && ev.type !== 'monitor')) return;
    void track(ctx, new Promise<void>((resolve) => setImmediate(resolve)).then(() => onBusEvent(ctx, ev)));
  });
}

export function stopTriggerListener(ctx: Ctx): void {
  const st = wfState(ctx);
  st.unsubscribe?.();
  st.unsubscribe = null;
}

/** Whether an enabled workflow has this trigger type (cached for a few seconds). */
async function listening(ctx: Ctx, type: WorkflowTriggerType): Promise<boolean> {
  const st = wfState(ctx);
  if (!st.triggerCache || Date.now() - st.triggerCache.at > 5000) {
    const rows = await ctx.db.selectDistinct({ t: workflows.triggerType }).from(workflows).where(eq(workflows.enabled, true));
    st.triggerCache = { at: Date.now(), types: new Set(rows.map((r) => r.t as WorkflowTriggerType)) };
  }
  return st.triggerCache.types.has(type);
}

export async function onBusEvent(ctx: Ctx, ev: StreamEvent): Promise<void> {
  if (ev.type === 'alert') {
    if (await listening(ctx, 'alert')) await onAlertEvent(ctx, ev);
  } else if (ev.type === 'monitor') {
    if (await listening(ctx, 'monitor')) await onMonitorEvent(ctx, ev);
  } else if (ev.type === 'incident') {
    if (await listening(ctx, 'incident')) await onIncidentEvent(ctx, ev);
  }
}

// ------------------------------------------------------------------ payloads

async function serviceInfo(ctx: Ctx, serviceId: string | null | undefined): Promise<{ id: string; name: string; tier: string | null } | null> {
  if (!serviceId) return null;
  const [svc] = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, serviceId));
  if (!svc) return null;
  const [def] = await ctx.db
    .select({ tier: serviceDefinitions.tier })
    .from(serviceDefinitions)
    .where(or(eq(serviceDefinitions.oncallServiceId, svc.id), eq(serviceDefinitions.service, svc.name)))
    .orderBy(sql`case when ${serviceDefinitions.oncallServiceId} = ${svc.id} then 0 else 1 end`)
    .limit(1);
  return { id: svc.id, name: svc.name, tier: def?.tier ?? null };
}

async function monitorInfo(ctx: Ctx, monitorId: string | null | undefined) {
  if (!monitorId) return null;
  const [m] = await ctx.db
    .select({ id: monitors.id, name: monitors.name, type: monitors.type, tags: monitors.tags, status: monitors.status, serviceId: monitors.serviceId, message: monitors.lastMessage })
    .from(monitors)
    .where(eq(monitors.id, monitorId));
  return m ? { ...m, url: `${ctx.config.baseUrl}/monitors/${m.id}` } : null;
}

/** What a run started from an alert sees as `trigger` (also used for manual runs on an alert). */
export async function alertPayload(ctx: Ctx, alertId: number, event: string): Promise<Payload | null> {
  const [a] = await ctx.db.select().from(alerts).where(eq(alerts.id, alertId));
  if (!a) return null;
  const meta = (a.meta ?? {}) as Record<string, unknown>;
  const [service, monitor] = await Promise.all([serviceInfo(ctx, a.serviceId), monitorInfo(ctx, a.monitorId)]);
  const depth = Number(meta.chainDepth ?? 0);
  return {
    event,
    alert: {
      id: a.id,
      summary: a.summary,
      details: a.details,
      severity: a.severity,
      status: a.status,
      source: a.source,
      dedupKey: a.dedupKey,
      url: `${ctx.config.baseUrl}/alerts/${a.id}`,
      createdAt: a.createdAt.toISOString(),
      acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
      resolvedAt: a.resolvedAt?.toISOString() ?? null,
    },
    service,
    monitor: monitor ? { id: monitor.id, name: monitor.name, type: monitor.type, tags: monitor.tags ?? [], url: monitor.url } : null,
    ...(typeof meta.workflowId === 'string' ? { sourceWorkflowId: meta.workflowId } : {}),
    ...(Number.isFinite(depth) && depth > 0 ? { chainDepth: Math.trunc(depth) } : {}),
  };
}

type IncidentRowT = typeof incidents.$inferSelect;

/** What a run started from an incident sees as `trigger`. */
export async function incidentPayload(ctx: Ctx, row: IncidentRowT, event: string, changes?: Record<string, { from: unknown; to: unknown }>): Promise<Payload> {
  const ids = row.serviceIds ?? [];
  const names = ids.length ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, ids)) : [];
  const [commander] = row.commanderId ? await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, row.commanderId)) : [];
  return {
    event,
    incident: {
      id: row.id,
      key: keyOf(row),
      number: row.number,
      title: row.title,
      severity: row.severity,
      state: row.state,
      status: row.status,
      summary: row.summary,
      url: incidentUrl(ctx, row),
      serviceIds: ids,
      serviceNames: ids.map((id) => names.find((n) => n.id === id)?.name).filter(Boolean),
      commanderId: row.commanderId,
      commander: commander?.name ?? null,
      tags: row.tags ?? [],
      declaredAt: row.createdAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      ...(changes ? { changes } : {}),
    },
  };
}

// ------------------------------------------------------------------ bus events

async function onAlertEvent(ctx: Ctx, ev: Extract<StreamEvent, { type: 'alert' }>): Promise<void> {
  const [a] = await ctx.db.select({ id: alerts.id, createdAt: alerts.createdAt, acknowledgedAt: alerts.acknowledgedAt }).from(alerts).where(eq(alerts.id, ev.alertId));
  if (!a) return;
  let event: string;
  let key: string;
  if (ev.status === 'triggered') {
    // Escalations re-emit "triggered"; only a new alert counts as created.
    if (Date.now() - a.createdAt.getTime() > CREATED_WINDOW_MS) return;
    event = 'created';
    key = `alert:${a.id}:created`;
  } else if (ev.status === 'acknowledged') {
    event = 'acknowledged';
    key = `alert:${a.id}:acknowledged:${a.acknowledgedAt?.getTime() ?? Date.parse(ev.at)}`;
  } else if (ev.status === 'resolved') {
    event = 'resolved';
    key = `alert:${a.id}:resolved`;
  } else return;
  const payload = await alertPayload(ctx, a.id, event);
  if (payload) await recordEvent(ctx, { key, kind: 'alert', event, payload });
}

async function onMonitorEvent(ctx: Ctx, ev: Extract<StreamEvent, { type: 'monitor' }>): Promise<void> {
  const status = ev.status as string;
  const previous = ev.previous as string;
  if (status === previous || !['down', 'degraded', 'up'].includes(status)) return;
  if (status === 'up' && previous !== 'down' && previous !== 'degraded') return;
  const m = await monitorInfo(ctx, ev.monitorId);
  if (!m) return;
  const payload: Payload = {
    event: status,
    monitor: { id: m.id, name: m.name, type: m.type, status, previous, message: ev.message ?? m.message ?? '', tags: m.tags ?? [], url: m.url },
    service: await serviceInfo(ctx, m.serviceId),
  };
  await recordEvent(ctx, { key: `monitor:${m.id}:${status}:${Date.parse(ev.at) || Date.now()}`, kind: 'monitor', event: status, payload });
}

const TRACKED: Array<keyof IncidentRowT> = ['title', 'severity', 'state', 'summary', 'commanderId', 'serviceIds'];

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

async function onIncidentEvent(ctx: Ctx, ev: Extract<StreamEvent, { type: 'incident' }>): Promise<void> {
  const st = wfState(ctx);
  await ctx.mutex.run(`wf-inc:${ev.incidentId}`, async () => {
    // A workflow declaring this incident registers itself first (loop protection).
    if (st.declaring.size) await Promise.allSettled([...st.declaring]);
    const [row] = await ctx.db.select().from(incidents).where(eq(incidents.id, ev.incidentId));
    if (!row || row.private || !row.state) return;
    const [prev] = await ctx.db
      .select({ payload: workflowEvents.payload })
      .from(workflowEvents)
      .where(like(workflowEvents.key, `incident:${row.id}:%`))
      .orderBy(desc(workflowEvents.id))
      .limit(1);
    const stamp = row.updatedAt.getTime();
    if (!prev) {
      if (Date.now() - row.createdAt.getTime() <= DECLARED_WINDOW_MS) {
        const payload = await incidentPayload(ctx, row, 'declared');
        const origin = await declaringWorkflow(ctx, row.id);
        if (origin) Object.assign(payload, { sourceWorkflowId: origin.workflowId, chainDepth: origin.chainDepth });
        await recordEvent(ctx, { key: `incident:${row.id}:declared`, kind: 'incident', event: 'declared', payload });
      } else if (row.state === 'resolved' && row.resolvedAt && Date.now() - row.resolvedAt.getTime() <= DECLARED_WINDOW_MS) {
        await recordEvent(ctx, { key: `incident:${row.id}:resolved:${row.resolvedAt.getTime()}`, kind: 'incident', event: 'resolved', payload: await incidentPayload(ctx, row, 'resolved') });
      } else {
        // First sight of an older incident: remember its state so the next change can be described.
        await recordEvent(ctx, { key: `incident:${row.id}:observed:${stamp}`, kind: 'incident', event: 'observed', payload: await incidentPayload(ctx, row, 'observed'), done: true });
      }
      return;
    }
    const before = ((prev.payload ?? {}) as { incident?: Record<string, unknown> }).incident ?? {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of TRACKED) if (!sameValue(before[k], row[k])) changes[k] = { from: before[k] ?? null, to: row[k] ?? null };
    if (!Object.keys(changes).length) return;
    const hash = crypto.createHash('sha1').update(JSON.stringify(TRACKED.map((k) => row[k] ?? null))).digest('hex').slice(0, 10);
    if (row.state === 'resolved' && before.state !== 'resolved') {
      await recordEvent(ctx, { key: `incident:${row.id}:resolved:${row.resolvedAt?.getTime() ?? stamp}`, kind: 'incident', event: 'resolved', payload: await incidentPayload(ctx, row, 'resolved', changes) });
    } else {
      await recordEvent(ctx, { key: `incident:${row.id}:updated:${stamp}:${hash}`, kind: 'incident', event: 'updated', payload: await incidentPayload(ctx, row, 'updated', changes) });
    }
  });
}

/** The workflow that declared an incident, if any (its own runs must not react to it). */
async function declaringWorkflow(ctx: Ctx, incidentId: string): Promise<{ workflowId: string; chainDepth: number } | null> {
  const hit = wfState(ctx).declaredBy.get(incidentId);
  if (hit) return hit;
  const res = await ctx.db.execute(sql`
    select r.workflow_id as "workflowId", coalesce((r.trigger->>'chainDepth')::int, 0) + 1 as "chainDepth"
    from workflow_steps s join workflow_runs r on r.id = s.run_id
    where s.action = 'opsvorn.incident.declare' and s.status = 'succeeded' and s.output->>'incidentId' = ${incidentId}
    limit 1`);
  const [row] = rows<{ workflowId: string; chainDepth: number }>(res);
  return row ? { workflowId: row.workflowId, chainDepth: Number(row.chainDepth) || 1 } : null;
}

// ------------------------------------------------------------------ inbox

export interface RecordInput {
  key: string;
  kind: 'alert' | 'incident' | 'monitor';
  event: string;
  payload: Payload;
  workflowId?: string | null;
  /** Recorded for reference only (not matched). */
  done?: boolean;
}

/** Records an event once; returns false when the key was already recorded. */
export async function recordEvent(ctx: Ctx, e: RecordInput): Promise<boolean> {
  const [row] = await ctx.db
    .insert(workflowEvents)
    .values({ key: e.key, kind: e.kind, event: e.event, payload: e.payload, workflowId: e.workflowId ?? null, status: e.done ? 'done' : 'pending', processedAt: e.done ? new Date() : null })
    .onConflictDoNothing({ target: workflowEvents.key })
    .returning({ id: workflowEvents.id });
  if (row && !e.done) void drainEvents(ctx);
  return !!row;
}

/** Matches pending events against workflows until the inbox is empty (single flight per process). */
export function drainEvents(ctx: Ctx): Promise<number> {
  const st = wfState(ctx);
  if (st.draining) {
    st.drainAgain = true;
    return st.draining;
  }
  const p = (async () => {
    let total = 0;
    try {
      do {
        st.drainAgain = false;
        for (let i = 0; i < 20 && !st.closed; i++) {
          const n = await drainBatch(ctx);
          total += n;
          if (n < BATCH) break;
        }
      } while (st.drainAgain && !st.closed);
    } finally {
      st.draining = null;
    }
    return total;
  })();
  st.draining = p;
  void track(ctx, p);
  return p;
}

async function drainBatch(ctx: Ctx): Promise<number> {
  const claimed = await ctx.db
    .update(workflowEvents)
    .set({ status: 'processing', claimedAt: new Date(), attempts: sql`${workflowEvents.attempts} + 1` })
    .where(inArray(workflowEvents.id, sql`(select id from workflow_events where status = 'pending' order by id limit ${BATCH} for update skip locked)`))
    .returning();
  claimed.sort((a, b) => a.id - b.id);
  for (const ev of claimed) {
    try {
      const { runs, notes } = await processEvent(ctx, ev);
      await ctx.db
        .update(workflowEvents)
        .set({ status: 'done', runs, processedAt: new Date(), error: notes.length ? notes.join('\n').slice(0, 2000) : null })
        .where(eq(workflowEvents.id, ev.id));
    } catch (err) {
      const giveUp = ev.attempts >= 5;
      await ctx.db
        .update(workflowEvents)
        .set({ status: giveUp ? 'done' : 'pending', error: errorMessage(err).slice(0, 2000), processedAt: giveUp ? new Date() : null })
        .where(eq(workflowEvents.id, ev.id))
        .catch(() => undefined);
    }
  }
  return claimed.length;
}

/** Events stuck in "processing" (the process died while matching them) are retried. */
export async function resetStuckEvents(ctx: Ctx): Promise<void> {
  const cutoff = new Date(Date.now() - 2 * 60_000);
  await ctx.db
    .update(workflowEvents)
    .set({ status: sql`case when ${workflowEvents.attempts} >= 5 then 'done' else 'pending' end`, error: sql`case when ${workflowEvents.attempts} >= 5 then 'Gave up after 5 attempts' else ${workflowEvents.error} end` })
    .where(and(eq(workflowEvents.status, 'processing'), lte(workflowEvents.claimedAt, cutoff)));
}

const has = (list: string[] | undefined) => Array.isArray(list) && list.length > 0;
const getIn = (o: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);

/** Evaluates a trigger condition; a template (`{{ }}`) or a bare expression. */
export function conditionHolds(condition: string, payload: Payload): boolean {
  const scope = { trigger: payload, now: new Date().toISOString() };
  return truthy(condition.includes('{{') ? renderTemplate(condition, scope) : evalExpression(condition, scope));
}

/** Whether a trigger's filters accept an event; `null` means yes, otherwise the reason it did not. */
export function triggerRejects(t: WorkflowTrigger, kind: string, event: string, payload: Payload): string | null {
  if (t.type !== kind) return 'different trigger';
  if (kind === 'alert') {
    if (!(has(t.events) ? t.events! : ['created']).includes(event)) return 'event';
    if (has(t.serviceIds) && !t.serviceIds!.includes(String(getIn(payload, 'service', 'id') ?? ''))) return 'service';
    if (has(t.severities) && !t.severities!.includes(String(getIn(payload, 'alert', 'severity') ?? ''))) return 'severity';
    if (has(t.sources) && !t.sources!.includes(String(getIn(payload, 'alert', 'source') ?? ''))) return 'source';
    if (has(t.monitorTags) && !strList(getIn(payload, 'monitor', 'tags')).some((x) => t.monitorTags!.includes(x))) return 'monitor tags';
  } else if (kind === 'incident') {
    if (!(has(t.events) ? t.events! : ['declared']).includes(event)) return 'event';
    if (has(t.severities) && !t.severities!.includes(String(getIn(payload, 'incident', 'severity') ?? ''))) return 'severity';
    if (has(t.serviceIds) && !strList(getIn(payload, 'incident', 'serviceIds')).some((x) => t.serviceIds!.includes(x))) return 'service';
  } else if (kind === 'monitor') {
    if (has(t.states) && !t.states!.includes(event)) return 'state';
    if (has(t.monitorIds) && !t.monitorIds!.includes(String(getIn(payload, 'monitor', 'id') ?? ''))) return 'monitor';
    if (has(t.monitorTags) && !strList(getIn(payload, 'monitor', 'tags')).some((x) => t.monitorTags!.includes(x))) return 'monitor tags';
    if (has(t.serviceIds) && !t.serviceIds!.includes(String(getIn(payload, 'service', 'id') ?? ''))) return 'service';
  }
  return null;
}

/** Runaway protection: false when the workflow already started too many automatic runs this minute. */
function allowAutoRun(ctx: Ctx, workflowId: string): boolean {
  const st = wfState(ctx);
  const now = Date.now();
  const recent = (st.recentAuto.get(workflowId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= AUTO_RUNS_PER_MINUTE) {
    st.recentAuto.set(workflowId, recent);
    return false;
  }
  recent.push(now);
  st.recentAuto.set(workflowId, recent);
  return true;
}

/** Starts the runs of the workflows that match an event. */
async function processEvent(ctx: Ctx, ev: EventRow): Promise<{ runs: number; notes: string[] }> {
  const payload = (ev.payload ?? {}) as Payload;
  const list = await ctx.db
    .select()
    .from(workflows)
    .where(and(eq(workflows.enabled, true), eq(workflows.triggerType, ev.kind), ev.workflowId ? eq(workflows.id, ev.workflowId) : undefined));
  const notes: string[] = [];
  let runs = 0;
  const depth = Number(payload.chainDepth ?? 0) || 0;
  for (const wf of list) {
    const def = wf.definition as WorkflowDefinition;
    const t = def?.trigger;
    if (!t || triggerRejects(t, ev.kind, ev.event, payload)) continue;
    if (payload.sourceWorkflowId === wf.id) {
      notes.push(`${wf.name}: skipped (started by this workflow)`);
      continue;
    }
    if (depth > MAX_CHAIN_DEPTH) {
      notes.push(`${wf.name}: skipped (more than ${MAX_CHAIN_DEPTH} workflows in a chain)`);
      continue;
    }
    if (t.condition?.trim()) {
      try {
        if (!conditionHolds(t.condition, payload)) continue;
      } catch (err) {
        notes.push(`${wf.name}: condition failed: ${errorMessage(err)}`);
        continue;
      }
    }
    if (!allowAutoRun(ctx, wf.id)) {
      notes.push(`${wf.name}: skipped (more than ${AUTO_RUNS_PER_MINUTE} automatic runs in a minute)`);
      continue;
    }
    const run = await startAutomaticRun(ctx, wf, ev.kind as WorkflowTriggerType, ev.key, payload);
    if (run) runs++;
  }
  return { runs, notes };
}

async function startAutomaticRun(ctx: Ctx, wf: WorkflowRow, kind: WorkflowTriggerType, key: string, payload: Payload): Promise<RunRow | null> {
  const def = wf.definition as WorkflowDefinition;
  const { values } = coerceInputs(def.trigger?.inputs, {});
  const alertId = Number(getIn(payload, 'alert', 'id'));
  const incidentId = getIn(payload, 'incident', 'id');
  const run = await createRun(ctx, {
    workflow: wf,
    triggerKind: kind,
    triggerKey: key,
    trigger: { ...payload, inputs: values },
    alertId: Number.isInteger(alertId) && alertId > 0 ? alertId : null,
    incidentId: typeof incidentId === 'string' ? incidentId : null,
  });
  if (run) void kick(ctx, run.id);
  return run;
}

// ------------------------------------------------------------------ schedules

/** Next fire time of a cron expression after `from` (null when the expression is invalid). */
export function nextCronTime(cron: string, timezone: string | undefined, from = new Date()): Date | null {
  try {
    return CronExpressionParser.parse(cron, { currentDate: from, tz: timezone || 'UTC' })
      .next()
      .toDate();
  } catch {
    return null;
  }
}

/** Keeps `next_run_at` in line with the workflow (call after every save). */
export async function refreshSchedule(ctx: Ctx, wf: Pick<WorkflowRow, 'id' | 'enabled' | 'triggerType' | 'definition'>): Promise<Date | null> {
  const t = (wf.definition as WorkflowDefinition).trigger;
  const next = wf.enabled && wf.triggerType === 'schedule' && t.cron ? nextCronTime(t.cron, t.timezone) : null;
  await ctx.db.update(workflows).set({ nextRunAt: next }).where(eq(workflows.id, wf.id));
  return next;
}

/** Starts the runs of due schedules (leader only). A missed slot fires once, not once per slot. */
export async function fireSchedules(ctx: Ctx): Promise<number> {
  const now = new Date();
  const due = await ctx.db
    .select()
    .from(workflows)
    .where(and(eq(workflows.enabled, true), eq(workflows.triggerType, 'schedule'), or(lte(workflows.nextRunAt, now), isNull(workflows.nextRunAt))))
    .limit(100);
  let started = 0;
  for (const wf of due) {
    const t = (wf.definition as WorkflowDefinition).trigger;
    const next = t.cron ? nextCronTime(t.cron, t.timezone, now) : null;
    const slot = wf.nextRunAt;
    const [claimed] = await ctx.db
      .update(workflows)
      .set({ nextRunAt: next })
      .where(and(eq(workflows.id, wf.id), slot ? eq(workflows.nextRunAt, slot) : isNull(workflows.nextRunAt)))
      .returning({ id: workflows.id });
    if (!claimed || !slot) continue;
    if (!allowAutoRun(ctx, wf.id)) continue;
    const payload: Payload = { event: 'schedule', scheduledAt: slot.toISOString(), firedAt: now.toISOString(), cron: t.cron, timezone: t.timezone || 'UTC' };
    if (await startAutomaticRun(ctx, wf, 'schedule', `schedule:${slot.toISOString()}`, payload)) started++;
  }
  return started;
}

// ------------------------------------------------------------------ webhooks

export const WEBHOOK_SIGNATURE_HEADERS = ['x-opsvorn-signature', 'x-hub-signature-256'];

export function signBody(secret: string, body: Buffer | string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** Checks an HMAC SHA-256 signature header (`sha256=<hex>`). */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header?.trim() ?? '');
  if (!m) return false;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(m[1]!, 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

const HIDDEN_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-opsvorn-signature', 'x-hub-signature', 'x-hub-signature-256', 'x-api-key']);

/** The `trigger` of a webhook run: the parsed body plus headers (credentials removed) and query. */
export function webhookPayload(body: Buffer, contentType: string | undefined, headers: Record<string, string | string[] | undefined>, query: Record<string, unknown>): Payload {
  const text = body.toString('utf8');
  let parsed: unknown = text;
  const ct = (contentType ?? '').toLowerCase();
  if (!text.trim()) parsed = {};
  else if (ct.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('The body is not valid JSON');
    }
  } else if (ct.includes('application/x-www-form-urlencoded')) parsed = Object.fromEntries(new URLSearchParams(text));
  const cleanHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    if (HIDDEN_HEADERS.has(name) || v === undefined) continue;
    cleanHeaders[name] = (Array.isArray(v) ? v.join(', ') : v).slice(0, 1000);
  }
  const cleanQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(query ?? {})) cleanQuery[k] = (Array.isArray(v) ? v.join(',') : String(v ?? '')).slice(0, 1000);
  return { event: 'webhook', body: parsed, headers: cleanHeaders, query: cleanQuery, receivedAt: new Date().toISOString() };
}

/** Starts a run from a webhook delivery; repeated Idempotency-Keys return the first run. */
export async function startWebhookRun(ctx: Ctx, wf: WorkflowRow, payload: Payload, idempotencyKey: string | null): Promise<{ run: RunRow | null; duplicate: boolean; skipped?: string }> {
  const t = (wf.definition as WorkflowDefinition).trigger;
  if (t.condition?.trim()) {
    let ok: boolean;
    try {
      ok = conditionHolds(t.condition, payload);
    } catch (err) {
      return { run: null, duplicate: false, skipped: `The condition failed: ${errorMessage(err)}` };
    }
    if (!ok) return { run: null, duplicate: false, skipped: 'The condition did not match' };
  }
  const key = idempotencyKey ? `webhook:${idempotencyKey.slice(0, 200)}` : null;
  if (key) {
    const [existing] = await ctx.db
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.workflowId, wf.id), eq(workflowRuns.triggerKey, key)));
    if (existing) return { run: existing, duplicate: true };
  }
  if (!allowAutoRun(ctx, wf.id)) return { run: null, duplicate: false, skipped: `More than ${AUTO_RUNS_PER_MINUTE} runs in a minute` };
  const run = await startAutomaticRun(ctx, wf, 'webhook', key ?? `webhook:${crypto.randomUUID()}`, payload);
  if (!run && key) {
    const [existing] = await ctx.db
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.workflowId, wf.id), eq(workflowRuns.triggerKey, key)));
    return { run: existing ?? null, duplicate: true };
  }
  return { run, duplicate: false };
}
