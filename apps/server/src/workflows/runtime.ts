// Background work of the workflow engine: the leader loop that wakes waiting runs, takes over runs
// of instances that died, fires schedules, drains the trigger inbox and prunes old history.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { workflowEvents, workflowRuns } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { kick } from './engine';
import { wfState } from './state';
import { drainEvents, fireSchedules, resetStuckEvents, startTriggerListener, stopTriggerListener } from './triggers';

const RUN_RETENTION_DAYS = 30;
const EVENT_RETENTION_DAYS = 7;
/** Incident events hold the last known state of an incident (needed to describe its next change). */
const INCIDENT_EVENT_RETENTION_DAYS = 90;
const RETENTION_EVERY_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** One pass of the engine loop. Returns the number of runs kicked. */
export async function workflowTick(ctx: Ctx): Promise<number> {
  const st = wfState(ctx);
  if (st.closed) return 0;
  await resetStuckEvents(ctx);
  await fireSchedules(ctx);
  await drainEvents(ctx);
  const due = rows<{ id: string }>(
    await ctx.db.execute(sql`
      (select distinct on (workflow_id) id from workflow_runs where status = 'queued' order by workflow_id, created_at, number limit 200)
      union
      (select id from workflow_runs where status = 'waiting' and wake_at is not null and wake_at <= now() order by wake_at limit 100)
      union
      (select id from workflow_runs where status in ('running', 'waiting') and lease_owner is not null and lease_until < now() limit 100)
      union
      (select id from workflow_runs where status = 'running' and lease_owner is null and updated_at < now() - interval '30 seconds' limit 100)`),
  );
  for (const r of due) if (!st.advancing.has(r.id)) void kick(ctx, r.id);
  if (Date.now() - st.lastRetention >= RETENTION_EVERY_MS) {
    st.lastRetention = Date.now();
    await pruneHistory(ctx);
  }
  return due.length;
}

/** Deletes finished runs and processed trigger events past their retention. */
export async function pruneHistory(ctx: Ctx, now = Date.now()): Promise<{ runs: number; events: number }> {
  const runCutoff = new Date(now - RUN_RETENTION_DAYS * DAY_MS).toISOString();
  let runs = 0;
  for (let i = 0; i < 50; i++) {
    const gone = await ctx.db
      .delete(workflowRuns)
      .where(inArray(workflowRuns.id, sql`(select id from workflow_runs where status in ('succeeded', 'failed', 'cancelled') and created_at < ${runCutoff}::timestamptz limit 1000)`))
      .returning({ id: workflowRuns.id });
    runs += gone.length;
    if (gone.length < 1000) break;
  }
  const eventCutoff = new Date(now - EVENT_RETENTION_DAYS * DAY_MS).toISOString();
  const incidentCutoff = new Date(now - INCIDENT_EVENT_RETENTION_DAYS * DAY_MS).toISOString();
  let events = 0;
  for (let i = 0; i < 50; i++) {
    const gone = await ctx.db
      .delete(workflowEvents)
      .where(
        and(
          eq(workflowEvents.status, 'done'),
          inArray(
            workflowEvents.id,
            sql`(select id from workflow_events where status = 'done' and ((kind <> 'incident' and created_at < ${eventCutoff}::timestamptz) or created_at < ${incidentCutoff}::timestamptz) limit 1000)`,
          ),
        ),
      )
      .returning({ id: workflowEvents.id });
    events += gone.length;
    if (gone.length < 1000) break;
  }
  return { runs, events };
}

/** Waits until no run is being advanced and no background work is pending (tests, shutdown). */
export async function workflowsIdle(ctx: Ctx, timeoutMs = 15_000): Promise<void> {
  const st = wfState(ctx);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const busy = [...st.advancing.values(), ...st.pending, ...(st.draining ? [st.draining] : [])];
    if (!busy.length) return;
    await Promise.race([Promise.allSettled(busy), new Promise((r) => setTimeout(r, 50))]);
  }
}

/** Starts listening for trigger events (once per Ctx). */
export function startWorkflows(ctx: Ctx): void {
  wfState(ctx).closed = false;
  startTriggerListener(ctx);
}

/** Stops listening, aborts in-flight steps (they resume after the next start) and waits for background work. */
export async function stopWorkflows(ctx: Ctx): Promise<void> {
  const st = wfState(ctx);
  st.closed = true;
  stopTriggerListener(ctx);
  for (const t of st.timers.values()) clearTimeout(t);
  st.timers.clear();
  for (const c of st.controllers.values()) c.abort();
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const busy = [...st.advancing.values(), ...st.pending];
    if (!busy.length) break;
    await Promise.race([Promise.allSettled(busy), new Promise((r) => setTimeout(r, 100))]);
  }
}

export const workflowsRuntime: TelemetryRuntime = {
  loops: (ctx) => [{ name: 'workflows', intervalMs: 2000, leaderOnly: true, fn: () => workflowTick(ctx), firstDelayMs: 1000 }],
  services: () => [],
};
