import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { formatZodError } from '../checks';
import { withPowerpacks } from '../dashboards/powerpacks';
import { hasWidgetDataRunner, runWidgetData, type RunnableWidget } from '../dashboards/widget-data';
import { onDashboardSaved } from '../dashshare/hooks';
import { dashboards, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import {
  ALERT_LIST_STATUSES,
  ALL_VALUES,
  COMPARATORS,
  compactLayout,
  DASHBOARD_LIMITS,
  defaultReducer,
  flattenWidgets,
  GRID_COLUMNS,
  GROUP_COLORS,
  groupHeight,
  isDataWidgetType,
  MAX_GROUP_H,
  MAX_POWERPACK_WIDGETS,
  MAX_WIDGET_Y,
  maxWidgetHeight,
  METRIC_NAME_RE,
  MONITOR_STATUSES,
  relativeRangeMs,
  SORT_ORDERS,
  storedWidgets,
  uniqueWidgetId,
  VALUE_REDUCERS,
  VARIABLE_NAME_RE,
  WIDGET_COLORS,
  WIDGET_ID_RE,
  WIDGET_META,
  WIDGET_TYPES,
  type Dashboard,
  type DashboardInput,
  type DashboardSummary,
  type GroupOptions,
  type PowerpackInput,
  type TemplateVariable,
  type VariableValue,
  type Widget,
  type WidgetQuery,
  type WidgetType,
  type ValueReducer,
} from '../shared/dashboards';
import { tryParseMetricExpression } from '../shared/metrics-query';
import { FormulaError, formulaRefs, parseFormula, QUERY_NAME_RE, QUERY_SOURCES } from '../shared/query';
import { tryParseSearch } from '../shared/search';
import { MONITOR_TYPES } from '../shared/types';
import { sqlWidgetOptions } from '../telemetry/explorer/widget';
import { metricTagValues } from '../telemetry/metrics/catalog';
import { runTelemetryQuery } from '../telemetry/query';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';
import { pluginWidgetSchemas, sandboxed } from './plugins';
import { telemetryQuerySchema } from './query';

// ---------------------------------------------------------------- validation

const queryItem = telemetryQuerySchema.extend({
  name: z.string().regex(QUERY_NAME_RE, 'must be a lowercase letter followed by letters, digits or _'),
  hidden: z.boolean().optional(),
});
const formulaItem = z.object({ formula: z.string().trim().min(1).max(1000), alias: z.string().trim().max(100).optional() });
const unit = z.string().trim().max(50).optional();
const reducer = z.enum(VALUE_REDUCERS).optional();
const withReducer = <T extends { queries: Array<Pick<WidgetQuery, 'source'>>; reducer?: ValueReducer }>(o: T) => ({ ...o, reducer: o.reducer ?? defaultReducer(o.queries) });
const color = z.enum(WIDGET_COLORS);
const queryOptions = {
  queries: z.array(queryItem).min(1, 'add at least one query').max(DASHBOARD_LIMITS.queries),
  formulas: z.array(formulaItem).max(DASHBOARD_LIMITS.formulas).default([]),
};

const OPTION_SCHEMAS: Record<WidgetType, z.ZodType> = {
  sql: sqlWidgetOptions,
  ...pluginWidgetSchemas,
  timeseries: z.object({
    ...queryOptions,
    display: z.enum(['line', 'area', 'bars']).default('line'),
    stacked: z.boolean().default(false),
    yMin: z.number().optional(),
    yMax: z.number().optional(),
    unit,
    legend: z.enum(['auto', 'bottom', 'hidden']).default('auto'),
    markers: z
      .array(z.object({ value: z.number(), label: z.string().trim().max(100).optional(), color: color.default('red') }))
      .max(DASHBOARD_LIMITS.markers)
      .default([]),
  }),
  query_value: z.object({
    ...queryOptions,
    reducer,
    unit,
    precision: z.number().int().min(0).max(6).default(2),
    conditionalFormats: z
      .array(z.object({ comparator: z.enum(COMPARATORS), value: z.number(), color }))
      .max(DASHBOARD_LIMITS.conditionalFormats)
      .default([]),
    sparkline: z.boolean().default(true),
  }).transform(withReducer),
  toplist: z.object({
    ...queryOptions,
    reducer,
    limit: z.number().int().min(1).max(100).default(10),
    order: z.enum(SORT_ORDERS).default('desc'),
    unit,
  }).transform(withReducer),
  table: z.object({
    ...queryOptions,
    reducer,
    reducers: z.record(z.string().max(20), z.enum(VALUE_REDUCERS)).default({}),
    limit: z.number().int().min(1).max(500).default(50),
    sort: z.object({ by: z.string().max(20), order: z.enum(SORT_ORDERS) }).default({ by: 'a', order: 'desc' }),
    aliases: z.record(z.string().max(20), z.string().trim().max(100)).default({}),
    unit,
  }).transform(withReducer),
  log_stream: z.object({
    query: z.string().max(4000).default(''),
    columns: z.array(z.string().trim().min(1).max(200)).max(DASHBOARD_LIMITS.logColumns).default([]),
    limit: z.number().int().min(1).max(1000).default(50),
  }),
  monitor_summary: z.object({
    query: z.string().trim().max(200).optional(),
    types: z.array(z.enum(MONITOR_TYPES)).max(MONITOR_TYPES.length).optional(),
    statuses: z.array(z.enum(MONITOR_STATUSES)).max(MONITOR_STATUSES.length).optional(),
    display: z.enum(['counts', 'list', 'both']).default('both'),
  }),
  slo: z.object({ sloId: zId }),
  alert_list: z.object({
    status: z.enum(ALERT_LIST_STATUSES).default('open'),
    serviceId: zId.optional(),
    limit: z.number().int().min(1).max(100).default(10),
  }),
  note: z.object({
    text: z.string().max(DASHBOARD_LIMITS.note, `notes hold at most ${DASHBOARD_LIMITS.note} characters`).default(''),
    align: z.enum(['left', 'center', 'right']).default('left'),
    color: z.enum(['none', 'yellow', 'blue', 'green', 'red', 'gray']).default('none'),
  }),
  group: z.object({
    color: z.enum(GROUP_COLORS).default('none'),
    packId: zId.optional(),
    values: z.record(z.string().regex(VARIABLE_NAME_RE), z.string().trim().max(500)).optional(),
    widgets: z.array(z.unknown()).default([]),
  }),
};

const widgetBase = z.object({
  id: z.string().regex(WIDGET_ID_RE, 'must be 1-32 letters, digits, _ or -').optional(),
  type: z.string(),
  title: z.string().trim().max(DASHBOARD_LIMITS.widgetTitle).default(''),
  layout: z.object({
    x: z.number().int().min(0).max(GRID_COLUMNS - 1),
    y: z.number().int().min(0).max(MAX_WIDGET_Y),
    w: z.number().int().min(1).max(GRID_COLUMNS),
    h: z.number().int().min(1).max(MAX_GROUP_H),
  }),
  options: z.unknown(),
});

const variableSchema = z.object({
  name: z.string().regex(VARIABLE_NAME_RE, 'must be a lowercase letter followed by up to 30 lowercase letters, digits or _'),
  tag: z.string().trim().min(1).max(200),
  source: z.enum(QUERY_SOURCES),
  metric: z.string().trim().regex(METRIC_NAME_RE, 'is not a valid metric name').optional(),
  default: z.string().trim().max(500).default(ALL_VALUES),
});

const dashboardSchema = z.object({
  title: z.string().trim().min(1, 'is required').max(DASHBOARD_LIMITS.title),
  description: z.string().max(DASHBOARD_LIMITS.description).default(''),
  tags: z.array(z.string().trim().min(1).max(100)).max(DASHBOARD_LIMITS.tags).default([]),
  defaultRange: z
    .string()
    .refine((k) => relativeRangeMs(k) !== null, 'must be a relative range between 1m and 400d such as 15m, 4h or 7d')
    .default('1h'),
  variables: z.array(variableSchema).max(DASHBOARD_LIMITS.variables, `a dashboard has at most ${DASHBOARD_LIMITS.variables} variables`).default([]),
  widgets: z.array(z.unknown()).max(DASHBOARD_LIMITS.widgets, `a dashboard holds at most ${DASHBOARD_LIMITS.widgets} widgets`).default([]),
});

const updateSchema = dashboardSchema.extend({ updatedAt: z.string().min(1, 'is required') });

const REF_PLACEHOLDER = /\$[a-z][a-z0-9_]*/g;
const FIELD_RE = /^@?[A-Za-z_][\w.\-/@]*$/;

function queryError(q: WidgetQuery): string | null {
  const text = q.query.replace(REF_PLACEHOLDER, 'x');
  if (q.source === 'metrics') {
    if (!text.trim()) return 'enter a metric query';
    const res = tryParseMetricExpression(text);
    return res.ok ? null : res.error;
  }
  const res = tryParseSearch(text);
  if (res.error) return res.error.message;
  if (q.source === 'events' && ((q.measure && (q.measure.agg !== 'count' || q.measure.field)) || q.entryOnly)) return 'Events support counts only.';
  if (q.measure && q.measure.agg !== 'count' && q.measure.agg !== 'error_rate' && !q.measure.field) return `${q.measure.agg} needs a field such as @duration`;
  for (const f of q.groupBy ?? []) if (!FIELD_RE.test(f)) return `"${f}" is not a valid group-by field`;
  return null;
}

const stripUndefined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export type ParsedWidget = RunnableWidget;

/** Validates one widget; errors name it (`Widget 3 "CPU": …`). */
export function validateWidget(raw: unknown, index: number, group?: string): ParsedWidget {
  const label = (title?: string) => `${group ? `${group}: widget` : 'Widget'} ${index + 1}${title ? ` "${title}"` : ''}`;
  const base = widgetBase.safeParse(raw);
  if (!base.success) {
    const title = (raw as { title?: unknown } | null)?.title;
    throw badRequest(`${label(typeof title === 'string' ? title : undefined)}: ${formatZodError(base.error)}`);
  }
  const w = base.data;
  const name = label(w.title);
  if (!(WIDGET_TYPES as readonly string[]).includes(w.type)) throw badRequest(`${name}: unknown widget type "${w.type}" (expected one of ${WIDGET_TYPES.join(', ')})`);
  const type = w.type as WidgetType;
  const meta = WIDGET_META[type];
  const { x, w: width, h } = w.layout;
  if (x + width > GRID_COLUMNS) throw badRequest(`${name}: layout x + w must be at most ${GRID_COLUMNS}`);
  if (h > maxWidgetHeight(type)) throw badRequest(`${name}: a widget is at most ${maxWidgetHeight(type)} rows tall`);
  if (width < meta.minW || h < meta.minH) throw badRequest(`${name}: a ${meta.label.toLowerCase()} widget is at least ${meta.minW} columns wide and ${meta.minH} rows tall`);
  const opts = OPTION_SCHEMAS[type].safeParse(w.options ?? {});
  if (!opts.success) throw badRequest(`${name}: options.${formatZodError(opts.error)}`);
  if (type === 'group') {
    if (group) throw badRequest(`${name}: a group cannot hold another group`);
    const o = opts.data as Omit<GroupOptions, 'widgets'> & { widgets: unknown[] };
    const widgets = o.packId ? [] : o.widgets.map((child, i) => validateWidget(child, i, name) as Widget);
    return { ...w, type, options: stripUndefined({ ...o, values: o.packId ? o.values : undefined, widgets }) } as ParsedWidget;
  }
  const options = opts.data as { queries?: WidgetQuery[]; formulas?: { formula: string }[] };
  if (isDataWidgetType(type)) {
    const names = new Set<string>();
    for (const q of options.queries ?? []) {
      if (names.has(q.name)) throw badRequest(`${name}: duplicate query name "${q.name}"`);
      names.add(q.name);
      const err = queryError(q);
      if (err) throw badRequest(`${name}: query ${q.name}: ${err}`);
    }
    for (const f of options.formulas ?? []) {
      let refs: string[];
      try {
        refs = formulaRefs(parseFormula(f.formula));
      } catch (err) {
        if (err instanceof FormulaError) throw badRequest(`${name}: formula "${f.formula}": ${err.message}`);
        throw err;
      }
      if (!refs.length) throw badRequest(`${name}: formula "${f.formula}" must use at least one query`);
      const missing = refs.find((r) => !names.has(r));
      if (missing) throw badRequest(`${name}: formula "${f.formula}" refers to unknown query "${missing}"`);
    }
  }
  return { ...w, type, options } as ParsedWidget;
}

type ParsedVariable = z.infer<typeof variableSchema>;

function finishVariables(list: ParsedVariable[]): TemplateVariable[] {
  const seen = new Set<string>();
  for (const v of list) {
    if (seen.has(v.name)) throw badRequest(`Duplicate variable "$${v.name}"`);
    seen.add(v.name);
  }
  return list.map((v) => stripUndefined({ ...v, default: v.default || ALL_VALUES, metric: v.source === 'metrics' ? v.metric : undefined }));
}

/** Gives every widget a unique id and settles the layout, inside groups as well. */
function finishWidgets(validated: ParsedWidget[], regenerateIds = false): Widget[] {
  const all = flattenWidgets(validated as Widget[]);
  if (all.length > DASHBOARD_LIMITS.widgets) throw badRequest(`a dashboard holds at most ${DASHBOARD_LIMITS.widgets} widgets, those in groups included`);
  const taken = new Set<string>();
  if (!regenerateIds) {
    for (const w of all) {
      if (!w.id) continue;
      if (taken.has(w.id)) throw badRequest(`Widget${w.title ? ` "${w.title}"` : ''}: duplicate widget id "${w.id}"`);
      taken.add(w.id);
    }
  }
  const finish = (list: Widget[]): Widget[] =>
    compactLayout(
      list.map((w): Widget => {
        const id = !regenerateIds && w.id ? w.id : uniqueWidgetId(taken);
        if (w.type !== 'group') return { ...w, id };
        const widgets = finish(w.options.widgets);
        return { ...w, id, layout: { ...w.layout, h: groupHeight(widgets) }, options: { ...w.options, widgets } };
      }),
    );
  return finish(validated as Widget[]);
}

/** Parses a dashboard body: validated widgets with unique ids, unique variables and a compacted layout. */
export function parseDashboard(body: unknown, opts: { regenerateIds?: boolean } = {}): DashboardInput {
  const d = parse(dashboardSchema, body);
  const variables = finishVariables(d.variables);
  const widgets = finishWidgets(d.widgets.map((w, i) => validateWidget(w, i)), opts.regenerateIds);
  return { title: d.title, description: d.description, tags: d.tags, defaultRange: d.defaultRange, variables, widgets };
}

const powerpackSchema = z.object({
  name: z.string().trim().min(1, 'is required').max(DASHBOARD_LIMITS.title),
  description: z.string().max(DASHBOARD_LIMITS.description).default(''),
  tags: dashboardSchema.shape.tags,
  variables: z.array(variableSchema).max(DASHBOARD_LIMITS.variables, `a powerpack has at most ${DASHBOARD_LIMITS.variables} variables`).default([]),
  widgets: z.array(z.unknown()).min(1, 'add at least one widget').max(MAX_POWERPACK_WIDGETS, `a powerpack holds at most ${MAX_POWERPACK_WIDGETS} widgets`),
});

export function parsePowerpack(body: unknown): PowerpackInput {
  const p = parse(powerpackSchema, body);
  const variables = finishVariables(p.variables);
  const validated = p.widgets.map((w, i) => {
    const widget = validateWidget(w, i);
    if (widget.type === 'group') throw badRequest(`Widget ${i + 1}: a powerpack is a group itself and cannot hold another one`);
    return widget;
  });
  return { name: p.name, description: p.description, tags: [...new Set(p.tags)], variables, widgets: finishWidgets(validated) };
}

// ---------------------------------------------------------------- rows

const dashboardColumns = {
  id: dashboards.id,
  title: dashboards.title,
  description: dashboards.description,
  tags: dashboards.tags,
  widgets: dashboards.widgets,
  variables: dashboards.variables,
  defaultRange: dashboards.defaultRange,
  createdBy: dashboards.createdBy,
  createdAt: dashboards.createdAt,
  updatedAt: dashboards.updatedAt,
  authorName: users.name,
};

type DashboardRow = typeof dashboards.$inferSelect & { authorName: string | null };

function toDashboard(r: DashboardRow): Dashboard {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    tags: r.tags,
    defaultRange: r.defaultRange,
    variables: r.variables as unknown as TemplateVariable[],
    widgets: r.widgets as unknown as Widget[],
    createdBy: r.createdBy ? { id: r.createdBy, name: r.authorName ?? 'Unknown user' } : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

async function loadDashboard(ctx: Ctx, id: string): Promise<Dashboard> {
  const [r] = await ctx.db.select(dashboardColumns).from(dashboards).leftJoin(users, eq(users.id, dashboards.createdBy)).where(eq(dashboards.id, id));
  if (!r) throw notFound('Dashboard');
  return withPowerpacks(ctx.db, toDashboard(r));
}

export const storable = (d: DashboardInput) => ({
  title: d.title,
  description: d.description,
  tags: [...new Set(d.tags)],
  defaultRange: d.defaultRange,
  variables: d.variables as unknown as Record<string, unknown>[],
  widgets: storedWidgets(d.widgets) as unknown as Record<string, unknown>[],
});

async function insertDashboard(ctx: Ctx, req: FastifyRequest, d: DashboardInput): Promise<Dashboard> {
  // Timestamps come from JS (millisecond precision) so `updatedAt` round-trips exactly for the PUT check.
  const now = new Date();
  const [row] = await ctx.db
    .insert(dashboards)
    .values({ ...storable(d), createdBy: req.user?.id ?? null, createdAt: now, updatedAt: now })
    .returning({ id: dashboards.id });
  return loadDashboard(ctx, row!.id);
}

function staleReply(reply: FastifyReply, dashboard: Dashboard) {
  return reply.code(409).send({
    error: 'This dashboard was changed by someone else since you opened it. Reload to get their version, or save again to overwrite it.',
    dashboard,
  });
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

const widgetDataBody = z.object({
  widget: z.unknown(),
  from: z.number().int().min(0),
  to: z.number().int().min(0),
  values: z
    .record(z.string(), z.string().max(500))
    .refine((v) => Object.keys(v).length <= DASHBOARD_LIMITS.variables, `at most ${DASHBOARD_LIMITS.variables} variables`)
    .default({}),
});

const variableValuesQuery = z.object({
  source: z.enum(QUERY_SOURCES),
  tag: z.string().trim().min(1).max(200),
  metric: z.string().trim().max(200).optional(),
  q: z.string().trim().max(200).optional(),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().positive().optional(),
});

// ---------------------------------------------------------------- routes

/** Dashboards API under /api/v1. Owned by the dashboards area. */
export const dashboardRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  app.get('/dashboards', viewer, async (req) => {
    const query = req.query as { q?: unknown; tag?: unknown; limit?: unknown };
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 200) : '';
    const tag = typeof query.tag === 'string' ? query.tag.trim().slice(0, 100) : '';
    const filters = [
      q ? or(ilike(dashboards.title, likePattern(q)), ilike(dashboards.description, likePattern(q))) : undefined,
      tag ? sql`${dashboards.tags} @> ${JSON.stringify([tag])}::jsonb` : undefined,
    ].filter((f) => f !== undefined);
    const list = await ctx.db
      .select({
        id: dashboards.id,
        title: dashboards.title,
        description: dashboards.description,
        tags: dashboards.tags,
        widgetCount: sql<number>`(jsonb_array_length(${dashboards.widgets}) + coalesce((
          select sum(jsonb_array_length(w->'options'->'widgets')) from jsonb_array_elements(${dashboards.widgets}) w
          where jsonb_typeof(w->'options'->'widgets') = 'array'), 0))::int`,
        createdBy: dashboards.createdBy,
        authorName: users.name,
        createdAt: dashboards.createdAt,
        updatedAt: dashboards.updatedAt,
      })
      .from(dashboards)
      .leftJoin(users, eq(users.id, dashboards.createdBy))
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(dashboards.updatedAt))
      .limit(clampInt(query.limit, 500, 1, 1000));
    const out: DashboardSummary[] = list.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      tags: r.tags,
      widgetCount: Number(r.widgetCount),
      createdBy: r.createdBy ? { id: r.createdBy, name: r.authorName ?? 'Unknown user' } : null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
    return { dashboards: out };
  });

  app.get('/dashboards/variable-values', viewer, async (req) => {
    const p = parse(variableValuesQuery, req.query);
    if (p.metric && !METRIC_NAME_RE.test(p.metric)) throw badRequest(`"${p.metric}" is not a valid metric name`);
    if (p.source === 'metrics') {
      const values = await metricTagValues(ctx, { metric: p.metric || undefined, key: p.tag, q: p.q || undefined, limit: 100 });
      return { values: values.map((v): VariableValue => ({ value: v.value, count: v.series })), warnings: [] as string[] };
    }
    if (!FIELD_RE.test(p.tag)) throw badRequest(`"${p.tag}" is not a valid field name`);
    const to = p.to ?? Date.now();
    const from = p.from ?? to - 3_600_000;
    const res = await runTelemetryQuery(ctx, { source: p.source, query: '', groupBy: [p.tag], measure: { agg: 'count' }, limit: 100 }, { from, to });
    const needle = p.q?.toLowerCase() ?? '';
    const counts = new Map<string, number>();
    for (const s of res.series) {
      const value = s.group[p.tag];
      if (!value || (needle && !value.toLowerCase().includes(needle))) continue;
      counts.set(value, (counts.get(value) ?? 0) + s.points.reduce((sum, [, v]) => sum + (v ?? 0), 0));
    }
    const values = [...counts]
      .map(([value, count]): VariableValue => ({ value, count: Math.round(count) }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
      .slice(0, 100);
    return { values, warnings: res.warnings };
  });

  app.get('/dashboards/:id', viewer, async (req) => loadDashboard(ctx, pid(req)));

  // Data of widget types that do not run telemetry queries (see dashboards/widget-data.ts).
  app.post('/dashboards/widget-data', viewer, async (req) => {
    const body = parse(widgetDataBody, req.body);
    if (body.from >= body.to) throw badRequest('from must be before to');
    const widget = validateWidget(body.widget, 0);
    if (!hasWidgetDataRunner(widget.type)) throw badRequest(`A ${WIDGET_META[widget.type].label.toLowerCase()} widget has no server-side data`);
    return { data: await sandboxed(() => runWidgetData(ctx, { widget, from: body.from, to: body.to, values: body.values, user: req.user! })) };
  });

  app.post('/dashboards', responder, async (req) => {
    const d = await insertDashboard(ctx, req, parseDashboard(req.body));
    await audit(ctx, req, 'create', 'dashboard', d.id, { title: d.title });
    return d;
  });

  app.post('/dashboards/import', responder, async (req) => {
    const d = await insertDashboard(ctx, req, parseDashboard(req.body, { regenerateIds: true }));
    await audit(ctx, req, 'import', 'dashboard', d.id, { title: d.title });
    return d;
  });

  app.put('/dashboards/:id', responder, async (req, reply) => {
    const id = pid(req);
    const body = parse(updateSchema, req.body);
    const prev = await loadDashboard(ctx, id);
    if (Date.parse(body.updatedAt) !== Date.parse(prev.updatedAt)) return staleReply(reply, prev);
    const input = parseDashboard(body);
    const prevAt = new Date(prev.updatedAt);
    const next = new Date(Math.max(Date.now(), prevAt.getTime() + 1));
    const [row] = await ctx.db
      .update(dashboards)
      .set({ ...storable(input), updatedAt: next })
      .where(and(eq(dashboards.id, id), sql`date_trunc('milliseconds', ${dashboards.updatedAt}) = ${prevAt}`))
      .returning({ id: dashboards.id });
    if (!row) return staleReply(reply, await loadDashboard(ctx, id));
    await audit(ctx, req, 'update', 'dashboard', id, { title: input.title });
    await onDashboardSaved(ctx, req, prev);
    return loadDashboard(ctx, id);
  });

  app.post('/dashboards/:id/clone', responder, async (req) => {
    const src = await loadDashboard(ctx, pid(req));
    const title = `Copy of ${src.title}`.slice(0, DASHBOARD_LIMITS.title);
    const d = await insertDashboard(ctx, req, { ...src, title });
    await audit(ctx, req, 'clone', 'dashboard', d.id, { title, from: src.id });
    return d;
  });

  app.delete('/dashboards/:id', responder, async (req) => {
    const d = await loadDashboard(ctx, pid(req));
    await ctx.db.delete(dashboards).where(eq(dashboards.id, d.id));
    await audit(ctx, req, 'delete', 'dashboard', d.id, { title: d.title });
    return { ok: true };
  });
};
