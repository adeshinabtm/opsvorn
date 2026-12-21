// Server-side data for widget types whose data does not come from telemetry queries (heatmap
// buckets, the service map, lists of SLOs or incidents…). Each such type registers a runner; the
// dashboards API (POST /api/v1/dashboards/widget-data), public shared dashboards and report renders
// all call runWidgetData, so a widget shows the same data wherever it is displayed.
import type { AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import type { VariableValues, WidgetOf, WidgetType } from '../shared/dashboards';
import { widgetDataRunners } from './widget-types';

/** A validated widget. The id is optional because the editor previews widgets before they are saved. */
export type RunnableWidget = { [T in WidgetType]: Omit<WidgetOf<T>, 'id'> & { id?: string } }[WidgetType];

export interface WidgetDataRequest {
  widget: RunnableWidget;
  /** Only supplied by the signed-in dashboard route, never by a public link or report. */
  user?: AuthUser;
  /** Epoch milliseconds, from < to. */
  from: number;
  to: number;
  /** Template variable values by name ("env" → "prod"); a missing or empty value means all values. */
  values: VariableValues;
  /** A public shared dashboard or a report: return nothing that links into the app or needs a login. */
  shared?: boolean;
}

/** Computes one widget's data. Throw an HttpError (badRequest…) for problems the user can fix. */
export type WidgetDataRunner = (ctx: Ctx, req: WidgetDataRequest) => Promise<unknown>;

const runners = new Map<string, WidgetDataRunner>(Object.entries(widgetDataRunners));

/** Registers the runner of a widget type (replacing any previous one); returns an unregister function. */
export function registerWidgetDataRunner(type: string, runner: WidgetDataRunner): () => void {
  runners.set(type, runner);
  return () => {
    if (runners.get(type) === runner) runners.delete(type);
  };
}

export const hasWidgetDataRunner = (type: string): boolean => runners.has(type);

export async function runWidgetData(ctx: Ctx, req: WidgetDataRequest): Promise<unknown> {
  const runner = runners.get(req.widget.type);
  if (!runner) throw badRequest(`Widget type "${req.widget.type}" has no server-side data`);
  if (!(Number.isFinite(req.from) && Number.isFinite(req.to) && req.from < req.to)) throw badRequest('from must be before to');
  return runner(ctx, req);
}
