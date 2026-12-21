// Snapshots: a cell's results frozen into the notebook, so postmortems keep the graphs that were
// on screen during the incident even after the raw telemetry ages out.
import type { Ctx } from '../engine/context';
import type { TemplateVariable } from '../shared/dashboards';
import { isStaticCellType, NOTEBOOK_LIMITS, type Cell, type CellData, type CellSnapshot, type NotebookInput, type NotebookTime } from '../shared/notebooks';
import type { QueryResultSeries } from '../shared/query';
import { resolveCells, type ResolveOptions } from './resolve';

const size = (v: unknown) => JSON.stringify(v).length;

function truncate(s: string, max: number) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function downsample(series: QueryResultSeries, keep: number): QueryResultSeries {
  if (series.points.length <= keep) return series;
  const stride = Math.ceil(series.points.length / keep);
  return { ...series, points: series.points.filter((_, i) => i % stride === 0) };
}

/**
 * Shrinks cell data to fit a snapshot: graphs lose series (then points), lists lose rows from the
 * end and long log lines are cut. Says what was dropped in the query warnings where it can.
 */
export function fitSnapshot(data: CellData, limit: number = NOTEBOOK_LIMITS.snapshotBytes): CellData {
  if (size(data) <= limit) return data;
  switch (data.kind) {
    case 'query': {
      const all = data.response.series;
      let series = all;
      let n = all.length;
      while (n > 1 && size({ ...data.response, series }) > limit) {
        n = Math.max(1, Math.floor(n / 2));
        series = all.slice(0, n);
      }
      let points = Math.max(...series.map((s) => s.points.length), 0);
      while (points > 10 && size({ ...data.response, series }) > limit) {
        points = Math.floor(points / 2);
        series = series.map((s) => downsample(s, points));
      }
      const warnings = [...data.response.warnings];
      if (series.length < all.length) warnings.push(`The snapshot keeps ${series.length} of ${all.length} series`);
      if (series.some((s, i) => s.points.length < all[i]!.points.length)) warnings.push('The snapshot keeps fewer points than the live graph');
      const out: CellData = { kind: 'query', response: { ...data.response, series, warnings } };
      return size(out) <= limit ? out : { kind: 'error', message: 'This cell returns too much data to snapshot' };
    }
    case 'logs': {
      let logs = data.logs.map((l) => {
        const attrs = JSON.stringify(l.attributes ?? {});
        return { ...l, message: truncate(l.message, 2000), attributes: attrs.length > 4000 ? { truncated: true } : l.attributes };
      });
      while (logs.length > 1 && size({ kind: 'logs', logs }) > limit) logs = logs.slice(0, Math.floor(logs.length / 2));
      return size({ kind: 'logs', logs }) <= limit ? { kind: 'logs', logs } : { kind: 'error', message: 'This cell returns too much data to snapshot' };
    }
    case 'spans': {
      let spans = data.spans;
      while (spans.length > 1 && size({ kind: 'spans', spans }) > limit) spans = spans.slice(0, Math.floor(spans.length / 2));
      return size({ kind: 'spans', spans }) <= limit ? { kind: 'spans', spans } : { kind: 'error', message: 'This cell returns too much data to snapshot' };
    }
    case 'events': {
      let events = data.events;
      while (events.length > 1 && size({ kind: 'events', events }) > limit) events = events.slice(0, Math.floor(events.length / 2));
      return size({ kind: 'events', events }) <= limit ? { kind: 'events', events } : { kind: 'error', message: 'This cell returns too much data to snapshot' };
    }
    case 'incident': {
      const incident = { ...data.incident, timeline: data.incident.timeline.slice(-30).map((t) => ({ ...t, body: truncate(t.body, 2000) })) };
      return size({ kind: 'incident', incident }) <= limit ? { kind: 'incident', incident } : { kind: 'error', message: 'This cell returns too much data to snapshot' };
    }
    default:
      return { kind: 'error', message: 'This cell returns too much data to snapshot' };
  }
}

/** Why a cell can't be frozen (static cells have nothing to freeze; errors aren't worth keeping). */
export function unsnapshotable(data: CellData): string | null {
  switch (data.kind) {
    case 'none':
      return 'Text and images have no data to freeze';
    case 'pending':
    case 'error':
    case 'missing':
    case 'unavailable':
      return data.message;
    default:
      return null;
  }
}

export interface SnapshotResult {
  cells: Cell[];
  taken: string[];
  skipped: Array<{ cellId: string; reason: string }>;
}

/** Freezes the given cells (all data cells when `cellIds` is null) with their current results. */
export async function snapshotCells(
  ctx: Ctx,
  nb: { cells: Cell[]; time: NotebookTime; variables: TemplateVariable[] },
  cellIds: string[] | null,
  takenBy: string | null,
  opts: ResolveOptions & { values?: Record<string, string>; width?: number },
): Promise<SnapshotResult> {
  const wanted = new Set(cellIds ?? nb.cells.filter((c) => !isStaticCellType(c.type)).map((c) => c.id));
  const targets = nb.cells.filter((c) => wanted.has(c.id));
  const skipped: SnapshotResult['skipped'] = [];
  for (const id of wanted) if (!nb.cells.some((c) => c.id === id)) skipped.push({ cellId: id, reason: 'No such cell' });
  const live = targets.filter((c) => {
    if (isStaticCellType(c.type)) {
      skipped.push({ cellId: c.id, reason: 'Text and images have no data to freeze' });
      return false;
    }
    return true;
  });
  const resolved = await resolveCells(ctx, live, { time: nb.time, variables: nb.variables, values: opts.values }, opts);
  const takenAt = new Date(opts.now ?? Date.now()).toISOString();
  const taken: string[] = [];
  const cells = nb.cells.map((c) => {
    const r = resolved.get(c.id);
    if (!r) return c;
    const data = fitSnapshot(r.data);
    const why = unsnapshotable(data);
    if (why) {
      skipped.push({ cellId: c.id, reason: why });
      return c;
    }
    taken.push(c.id);
    const snapshot: CellSnapshot = { takenAt, takenBy, from: r.from, to: r.to, data };
    return { ...c, snapshot } as Cell;
  });
  return { cells, taken, skipped };
}

/**
 * The notebook with every data cell frozen, for links and reports that must not change after they
 * are sent: snapshots the author took stay; the other cells take their current result, errors included.
 */
export async function freezeContent(
  ctx: Ctx,
  nb: NotebookInput,
  takenBy: string | null,
  opts: ResolveOptions & { values?: Record<string, string>; width?: number },
): Promise<{ content: NotebookInput; takenAt: string }> {
  const live = nb.cells.filter((c) => !c.snapshot && !isStaticCellType(c.type));
  const resolved = await resolveCells(ctx, live, { time: nb.time, variables: nb.variables, values: opts.values }, opts);
  const takenAt = new Date(opts.now ?? Date.now()).toISOString();
  const cells = nb.cells.map((c) => {
    const r = resolved.get(c.id);
    if (!r) return c;
    const snapshot: CellSnapshot = { takenAt, takenBy, from: r.from, to: r.to, data: fitSnapshot(r.data) };
    return { ...c, snapshot } as Cell;
  });
  return { content: { ...nb, cells }, takenAt };
}
