// Game days: a named event with participants, a checklist, experiments and fire drills run in order,
// a shared timeline (notes plus events from the runs) and an after-action report built from what the
// runs found: what broke, which alerts fired or didn't, and action items.
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { chaosDrillRuns, chaosDrills, chaosExperiments, chaosGamedays, chaosRuns } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../lib/util';
import type { ActionItem, AfterActionReport, GamedayChecklistItem, GamedayItem, GamedayNote } from '../shared/chaos';
import { DEFAULT_GAMEDAY_CHECKLIST } from '../shared/chaos';
import { onDrillFinished, startDrill, stopDrill, type DrillRunRow } from './drills';
import { haltRun, onRunFinished, startRun, type Actor, type RunRow } from './orchestrator';

export type GamedayRow = typeof chaosGamedays.$inferSelect;

/** The after-action report, or null before there is one (the column defaults to `{}`). */
export function reportOf(g: Pick<GamedayRow, 'report'>): AfterActionReport | null {
  const r = g.report as Partial<AfterActionReport> | null;
  return r && typeof r.summary === 'string' && Array.isArray(r.actionItems) ? (r as AfterActionReport) : null;
}

const MAX_TIMELINE = 1000;
const MAX_ITEMS = 50;
const MAX_CHECKLIST = 100;

const ACTIVE_ITEM = new Set(['starting', 'running', 'queued']);

function fmtSec(sec: number | null): string {
  if (sec === null) return '-';
  if (sec < 120) return `${Math.round(sec)} s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m} m ${s} s` : `${m} m`;
}

function entry(kind: GamedayNote['kind'], text: string, actor?: Actor | null): GamedayNote {
  return { id: randomUUID(), at: new Date().toISOString(), kind, text: text.slice(0, 4000), userId: actor?.id ?? null, userName: actor?.name ?? null };
}

const withEntry = (timeline: GamedayNote[], note: GamedayNote) => [...timeline, note].slice(-MAX_TIMELINE);

/** Read-modify-write of one game day under its lock. `fn` returns the fields to change (or null). */
async function mutate(ctx: Ctx, id: string, fn: (g: GamedayRow) => Promise<Partial<GamedayRow> | null> | Partial<GamedayRow> | null): Promise<GamedayRow> {
  return ctx.mutex.run(`chaos:gameday:${id}`, async () => {
    const [g] = await ctx.db.select().from(chaosGamedays).where(eq(chaosGamedays.id, id));
    if (!g) throw notFound('Game day');
    const patch = await fn(g);
    if (!patch) return g;
    const [updated] = await ctx.db
      .update(chaosGamedays)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(chaosGamedays.id, id))
      .returning();
    return updated!;
  });
}

// ---------------------------------------------------------------- definitions

export interface GamedayItemInput {
  id?: string;
  kind: 'experiment' | 'drill';
  refId: string;
}

/** Checks item references and fills their names; keeps run state of items that already ran. */
export async function resolveGamedayItems(ctx: Ctx, input: GamedayItemInput[], previous: GamedayItem[] = []): Promise<GamedayItem[]> {
  if (input.length > MAX_ITEMS) throw badRequest(`A game day can have at most ${MAX_ITEMS} items`);
  const expIds = [...new Set(input.filter((i) => i.kind === 'experiment').map((i) => i.refId))];
  const drillIds = [...new Set(input.filter((i) => i.kind === 'drill').map((i) => i.refId))];
  const uuid = /^[0-9a-f-]{36}$/i;
  for (const id of [...expIds, ...drillIds]) if (!uuid.test(id)) throw badRequest(`Unknown game day item ${id}`);
  const [exps, drills] = await Promise.all([
    expIds.length ? ctx.db.select({ id: chaosExperiments.id, name: chaosExperiments.name }).from(chaosExperiments).where(inArray(chaosExperiments.id, expIds)) : [],
    drillIds.length ? ctx.db.select({ id: chaosDrills.id, name: chaosDrills.name }).from(chaosDrills).where(inArray(chaosDrills.id, drillIds)) : [],
  ]);
  return input.map((i) => {
    const ref = (i.kind === 'experiment' ? exps : drills).find((r) => r.id === i.refId);
    if (!ref) throw badRequest(`${i.kind === 'experiment' ? 'Experiment' : 'Drill'} ${i.refId} not found`);
    const prev = i.id ? previous.find((p) => p.id === i.id && p.kind === i.kind && p.refId === i.refId) : undefined;
    return { id: prev?.id ?? randomUUID(), kind: i.kind, refId: i.refId, name: ref.name, runId: prev?.runId ?? null, status: prev?.status ?? null };
  });
}

export function normalizeChecklist(input: Array<{ id?: string; text: string; done?: boolean }>, previous: GamedayChecklistItem[] = []): GamedayChecklistItem[] {
  if (input.length > MAX_CHECKLIST) throw badRequest(`A checklist can have at most ${MAX_CHECKLIST} items`);
  return input
    .map((c) => ({ ...c, text: c.text.trim().slice(0, 500) }))
    .filter((c) => c.text)
    .map((c) => {
      const prev = c.id ? previous.find((p) => p.id === c.id) : undefined;
      const done = c.done ?? prev?.done ?? false;
      return {
        id: prev?.id ?? randomUUID(),
        text: c.text,
        done,
        doneBy: done ? (prev?.doneBy ?? null) : null,
        doneAt: done ? (prev?.doneAt ?? null) : null,
      };
    });
}

/** A checklist most game days start from. */
export const DEFAULT_CHECKLIST = DEFAULT_GAMEDAY_CHECKLIST;

// ---------------------------------------------------------------- running a game day

export async function startGameday(ctx: Ctx, id: string, actor: Actor): Promise<GamedayRow> {
  return mutate(ctx, id, (g) => {
    if (g.status !== 'planned') throw conflict(`This game day is ${g.status}`);
    return {
      status: 'running',
      startedAt: new Date(),
      timeline: withEntry(g.timeline, entry('event', `Game day started by ${actor.name}`, actor)),
    };
  });
}

/**
 * Runs an item (by default the next one not yet run). Items run in order and one at a time: earlier
 * items must have run or been skipped, and nothing else may still be running.
 */
export async function runGamedayItem(ctx: Ctx, id: string, itemId: string | null, actor: Actor): Promise<GamedayRow> {
  let failure = null as HttpError | null;
  const updated = await mutate(ctx, id, async (g) => {
    if (g.status !== 'running') throw conflict(g.status === 'planned' ? 'Start the game day first' : `This game day is ${g.status}`);
    const busy = g.items.find((i) => i.status && ACTIVE_ITEM.has(i.status));
    if (busy) throw conflict(`"${busy.name}" is still running`);
    const pending = g.items.filter((i) => !i.runId && i.status !== 'skipped');
    const item = itemId ? g.items.find((i) => i.id === itemId) : pending[0];
    if (!item) throw itemId ? notFound('Game day item') : conflict('Every item has already run');
    if (item.runId || item.status === 'skipped') throw conflict(`"${item.name}" has already ${item.status === 'skipped' ? 'been skipped' : 'run'}`);
    if (pending[0] && pending[0].id !== item.id) throw conflict(`Run or skip "${pending[0].name}" first; items run in order`);
    let runId: string | null = null;
    let status: string;
    let text: string;
    try {
      if (item.kind === 'experiment') {
        const run = await startRun(ctx, item.refId, { trigger: 'gameday', user: actor, gamedayId: g.id });
        if (!run) throw conflict('The experiment did not start');
        runId = run.id;
        status = run.status;
        text = `Started experiment "${item.name}"`;
      } else {
        const run = await startDrill(ctx, item.refId, { trigger: 'gameday', user: actor, gamedayId: g.id });
        runId = run.id;
        status = run.status === 'failed' ? 'error' : run.status;
        text = run.status === 'failed' ? `Fire drill "${item.name}" could not page` : `Started fire drill "${item.name}"`;
      }
    } catch (err) {
      failure = err instanceof HttpError ? err : new HttpError(500, errorMessage(err));
      status = 'error';
      text = `Could not start ${item.kind === 'experiment' ? 'experiment' : 'fire drill'} "${item.name}": ${failure.message}`;
    }
    return {
      items: g.items.map((i) => (i.id === item.id ? { ...i, runId, status } : i)),
      timeline: withEntry(g.timeline, entry('event', text, actor)),
    };
  });
  if (failure) throw failure;
  return updated;
}

export async function skipGamedayItem(ctx: Ctx, id: string, itemId: string, actor: Actor): Promise<GamedayRow> {
  return mutate(ctx, id, (g) => {
    const item = g.items.find((i) => i.id === itemId);
    if (!item) throw notFound('Game day item');
    if (item.runId) throw conflict(`"${item.name}" has already run`);
    if (item.status === 'skipped') return null;
    return {
      items: g.items.map((i) => (i.id === itemId ? { ...i, status: 'skipped' } : i)),
      timeline: withEntry(g.timeline, entry('event', `Skipped "${item.name}"`, actor)),
    };
  });
}

export async function addGamedayNote(ctx: Ctx, id: string, text: string, actor: Actor): Promise<GamedayRow> {
  const clean = text.trim();
  if (!clean) throw badRequest('A note needs text');
  return mutate(ctx, id, (g) => ({ timeline: withEntry(g.timeline, entry('note', clean, actor)) }));
}

export async function setChecklistItem(ctx: Ctx, id: string, itemId: string, done: boolean, actor: Actor): Promise<GamedayRow> {
  return mutate(ctx, id, (g) => {
    const item = g.checklist.find((c) => c.id === itemId);
    if (!item) throw notFound('Checklist item');
    if (item.done === done) return null;
    return {
      checklist: g.checklist.map((c) => (c.id === itemId ? { ...c, done, doneBy: done ? actor.name : null, doneAt: done ? new Date().toISOString() : null } : c)),
      timeline: withEntry(g.timeline, entry('event', `${done ? 'Checked' : 'Unchecked'} "${item.text}"`, actor)),
    };
  });
}

/** Ends the game day (halting anything still running) and writes the after-action report. */
export async function finishGameday(ctx: Ctx, id: string, outcome: 'completed' | 'cancelled', actor: Actor): Promise<GamedayRow> {
  const [g] = await ctx.db.select().from(chaosGamedays).where(eq(chaosGamedays.id, id));
  if (!g) throw notFound('Game day');
  if (g.status === 'completed' || g.status === 'cancelled') throw conflict(`This game day is already ${g.status}`);
  // Stop whatever is still running first (outside the lock: finishing runs update the game day).
  const reason = `Game day ${outcome === 'completed' ? 'ended' : 'cancelled'} by ${actor.name}`;
  const [runs, drills] = await Promise.all([
    ctx.db.select({ id: chaosRuns.id }).from(chaosRuns).where(and(eq(chaosRuns.gamedayId, id), inArray(chaosRuns.status, ['queued', 'running']))),
    ctx.db.select({ id: chaosDrillRuns.id }).from(chaosDrillRuns).where(and(eq(chaosDrillRuns.gamedayId, id), eq(chaosDrillRuns.status, 'running'))),
  ]);
  for (const r of runs) await haltRun(ctx, r.id, actor, reason).catch((err) => ctx.log.warn(`chaos: halting run ${r.id}: ${errorMessage(err)}`));
  for (const d of drills) await stopDrill(ctx, d.id, actor).catch((err) => ctx.log.warn(`chaos: stopping drill ${d.id}: ${errorMessage(err)}`));
  return mutate(ctx, id, async (current) => {
    if (current.status === 'completed' || current.status === 'cancelled') throw conflict(`This game day is already ${current.status}`);
    const ended = { ...current, status: outcome, endedAt: new Date() };
    return {
      status: outcome,
      startedAt: current.startedAt ?? (outcome === 'completed' ? new Date() : null),
      endedAt: ended.endedAt,
      timeline: withEntry(current.timeline, entry('event', reason, actor)),
      report: await buildAfterActionReport(ctx, ended, reportOf(current)),
    };
  });
}

/** Rebuilds the generated parts of the report (keeps action items and their state). */
export async function regenerateReport(ctx: Ctx, id: string): Promise<GamedayRow> {
  return mutate(ctx, id, async (g) => ({ report: await buildAfterActionReport(ctx, g, reportOf(g)) }));
}

// ---------------------------------------------------------------- after-action report

const ACTION_KINDS = new Set(['detection_gap', 'slow_detection', 'paging_gap', 'no_recovery', 'guardrail_breach', 'fault_error']);
const BROKE_KINDS = new Set(['guardrail_breach', 'no_recovery', 'fault_error', 'incident']);

export async function buildAfterActionReport(ctx: Ctx, g: Pick<GamedayRow, 'id' | 'name' | 'participants' | 'startedAt' | 'endedAt'>, previous: AfterActionReport | null = null): Promise<AfterActionReport> {
  const [runs, drillRuns] = await Promise.all([
    ctx.db.select().from(chaosRuns).where(eq(chaosRuns.gamedayId, g.id)).orderBy(chaosRuns.createdAt),
    ctx.db
      .select({ run: chaosDrillRuns, name: chaosDrills.name })
      .from(chaosDrillRuns)
      .innerJoin(chaosDrills, eq(chaosDrills.id, chaosDrillRuns.drillId))
      .where(eq(chaosDrillRuns.gamedayId, g.id))
      .orderBy(chaosDrillRuns.startedAt),
  ]);
  const count = (v: string) => runs.filter((r) => r.verdict === v).length;
  const acked = drillRuns.filter((d) => d.run.report?.ackedAt).length;
  const minutes = g.startedAt && g.endedAt ? Math.max(1, Math.round((g.endedAt.getTime() - g.startedAt.getTime()) / 60_000)) : null;
  const summary = [
    `${g.name}: ${runs.length} experiment${runs.length === 1 ? '' : 's'}`,
    runs.length ? ` (${count('held')} held, ${count('failed')} failed, ${count('inconclusive')} inconclusive)` : '',
    ` and ${drillRuns.length} fire drill${drillRuns.length === 1 ? '' : 's'}`,
    drillRuns.length ? ` (${acked} acknowledged)` : '',
    minutes ? ` over ${minutes} min` : '',
    g.participants.length ? ` with ${g.participants.length} participant${g.participants.length === 1 ? '' : 's'}` : '',
    '.',
  ].join('');

  const broke: string[] = [];
  const fired: string[] = [];
  const missed: string[] = [];
  const actions: string[] = [];
  for (const r of runs) {
    if (r.verdict === 'failed') broke.push(`"${r.name}" failed${r.haltReason ? `: ${r.haltReason}` : ''}`);
    for (const f of r.findings) {
      if (BROKE_KINDS.has(f.kind) && f.severity !== 'info' && !(r.haltReason && f.kind === 'guardrail_breach')) broke.push(`"${r.name}": ${f.title}`);
      if (ACTION_KINDS.has(f.kind) && f.severity !== 'info') actions.push(`${f.title} ("${r.name}")`);
    }
    for (const d of r.detections) {
      if (d.status === 'fired' || d.status === 'late') {
        fired.push(`${d.label}: fired after ${fmtSec(d.ttdSec)}${d.ttpSec !== null ? `, paged after ${fmtSec(d.ttpSec)}` : ''}${d.status === 'late' ? ' (late)' : ''} - "${r.name}"`);
      } else if (d.status === 'missed') {
        missed.push(`${d.label}: nothing fired - "${r.name}"`);
      }
    }
  }
  for (const { run, name } of drillRuns) {
    const rep = run.report;
    if (!rep) continue;
    if (rep.ackedAt) {
      fired.push(`Drill "${name}" paged in ${fmtSec(rep.ttpSec)} and ${rep.ackedBy ?? 'someone'} acknowledged after ${fmtSec(rep.ttaSec)}`);
    } else if (rep.firstPageAt) {
      missed.push(`Drill "${name}" paged in ${fmtSec(rep.ttpSec)} but nobody acknowledged it`);
    } else {
      missed.push(`Drill "${name}" never paged anyone`);
    }
    for (const issue of rep.readiness) {
      if (issue.severity === 'info') continue;
      if (issue.kind === 'unreachable') broke.push(`Drill "${name}": ${issue.message}`);
      actions.push(`Paging readiness: ${issue.message}`);
    }
  }
  const prevItems = previous?.actionItems ?? [];
  const known = new Set(prevItems.map((a) => a.text));
  const added: ActionItem[] = [...new Set(actions)].filter((t) => !known.has(t)).map((text) => ({ id: randomUUID(), text, done: false }));
  return {
    summary,
    whatBroke: broke.length ? [...new Set(broke)].map((b) => `- ${b}`).join('\n') : 'Nothing broke: the steady state held and every page reached someone.',
    fired,
    missed,
    actionItems: [...prevItems, ...added].slice(0, 200),
    generatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- run listeners

async function recordItemResult(ctx: Ctx, gamedayId: string, runId: string, status: string, text: string): Promise<void> {
  await mutate(ctx, gamedayId, async (g) => {
    const item = g.items.find((i) => i.runId === runId);
    if (!item && g.status !== 'running') return null;
    const ended = g.status === 'completed' || g.status === 'cancelled';
    return {
      ...(item ? { items: g.items.map((i) => (i.runId === runId ? { ...i, status } : i)) } : {}),
      timeline: withEntry(g.timeline, entry('event', text)),
      // A run halted by ending the game day finishes after the report was written.
      ...(ended ? { report: await buildAfterActionReport(ctx, g, reportOf(g)) } : {}),
    };
  }).catch((err) => {
    if (!(err instanceof HttpError && err.statusCode === 404)) throw err;
  });
}

function experimentResult(run: RunRow): { status: string; text: string } {
  const status = run.verdict ?? run.status;
  const fired = run.detections.filter((d) => d.status === 'fired' || d.status === 'late').length;
  const detections = run.detections.length ? `; ${fired} of ${run.detections.length} expected detection${run.detections.length === 1 ? '' : 's'} fired` : '';
  const how = run.status === 'completed' ? (run.verdict === 'held' ? 'held' : run.verdict === 'failed' ? 'failed' : 'was inconclusive') : run.status;
  return { status, text: `Experiment "${run.name}" ${how}${run.haltReason ? ` (${run.haltReason})` : ''}${detections}` };
}

function drillResult(run: DrillRunRow, name: string): { status: string; text: string } {
  const rep = run.report;
  const status = rep?.resolution ?? run.status;
  if (rep?.ackedAt) return { status, text: `Fire drill "${name}": ${rep.ackedBy ?? 'someone'} acknowledged after ${fmtSec(rep.ttaSec)} (first page after ${fmtSec(rep.ttpSec)})` };
  if (run.status === 'cancelled') return { status, text: `Fire drill "${name}" was stopped` };
  if (run.status === 'failed') return { status: 'error', text: `Fire drill "${name}" failed` };
  return { status, text: `Fire drill "${name}" timed out without an acknowledgement${rep?.firstPageAt ? '' : '; nobody was paged'}` };
}

onRunFinished(async (ctx, run) => {
  if (!run.gamedayId) return;
  const { status, text } = experimentResult(run);
  await recordItemResult(ctx, run.gamedayId, run.id, status, text);
});

onDrillFinished(async (ctx, run) => {
  if (!run.gamedayId) return;
  const [drill] = await ctx.db.select({ name: chaosDrills.name }).from(chaosDrills).where(eq(chaosDrills.id, run.drillId));
  const { status, text } = drillResult(run, drill?.name ?? 'drill');
  await recordItemResult(ctx, run.gamedayId, run.id, status, text);
});
