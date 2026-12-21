// Validation of notebook bodies. Widget cells reuse the dashboards' widget validation, so a cell
// accepts exactly the options its dashboard widget does; the notebook-only cells are checked here.
import { z } from 'zod';
import { validateWidget } from '../api/dashboards';
import { UUID_RE } from '../api/helpers';
import { formatZodError } from '../checks';
import { badRequest, HttpError } from '../lib/util';
import { ALL_VALUES, GRID_COLUMNS, METRIC_NAME_RE, relativeRangeMs, VARIABLE_NAME_RE, WIDGET_META, type TemplateVariable } from '../shared/dashboards';
import { CHANGE_EVENT_KINDS } from '../shared/insights';
import {
  CELL_ID_RE,
  CELL_SIZES,
  CELL_TYPES,
  isWidgetCellType,
  newCellId,
  NOTEBOOK_LIMITS,
  safeUrl,
  TRACE_SORTS,
  type Cell,
  type CellSnapshot,
  type CellType,
  type NotebookInput,
  type NotebookTime,
  type WidgetCellType,
} from '../shared/notebooks';
import { QUERY_SOURCES } from '../shared/query';
import { tryParseSearch } from '../shared/search';

const MAX_RANGE_MS = 400 * 86_400_000;
const PLACEHOLDER_RE = /\$[a-z][a-z0-9_]*/g;

/** A time range: `{ preset: "4h" }` or `{ from, to }` in epoch ms. */
export function parseTime(raw: unknown, label = 'time'): NotebookTime {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest(`${label}: expected { preset } or { from, to }`);
  const t = raw as Record<string, unknown>;
  if ('preset' in t) {
    if (typeof t.preset !== 'string' || relativeRangeMs(t.preset) === null) throw badRequest(`${label}.preset: must be a relative range between 1m and 400d such as 15m, 4h or 7d`);
    return { preset: t.preset };
  }
  const from = Number(t.from);
  const to = Number(t.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0) throw badRequest(`${label}: from and to must be epoch milliseconds`);
  if (to <= from) throw badRequest(`${label}: "to" must be after "from"`);
  if (to - from > MAX_RANGE_MS) throw badRequest(`${label}: the range is longer than 400 days`);
  return { from: Math.round(from), to: Math.round(to) };
}

const searchText = (label: string) =>
  z
    .string()
    .max(2000)
    .default('')
    .superRefine((q, zctx) => {
      const res = tryParseSearch(q.replace(PLACEHOLDER_RE, 'x'));
      if (res.error) zctx.addIssue({ code: 'custom', message: `${label}: ${res.error.message}` });
    });

const OWN_SCHEMAS: Record<Exclude<CellType, WidgetCellType>, z.ZodType> = {
  markdown: z.object({ text: z.string().max(NOTEBOOK_LIMITS.markdown, `text cells hold at most ${NOTEBOOK_LIMITS.markdown} characters`).default('') }),
  trace_list: z.object({
    query: searchText('query'),
    sort: z.enum(TRACE_SORTS).default('time'),
    limit: z.number().int().min(1).max(NOTEBOOK_LIMITS.traceLimit).default(25),
    entryOnly: z.boolean().default(true),
  }),
  event_stream: z.object({
    query: z.string().max(2000).default(''),
    kinds: z
      .array(z.enum(CHANGE_EVENT_KINDS))
      .max(CHANGE_EVENT_KINDS.length)
      .default([])
      .transform((k) => [...new Set(k)]),
    limit: z.number().int().min(1).max(NOTEBOOK_LIMITS.eventLimit).default(25),
  }),
  alert: z.object({ alertId: z.number().int().min(0).default(0) }),
  incident: z.object({ incidentId: z.union([z.literal(''), z.string().regex(UUID_RE, 'must be an incident id')]).default('') }),
  image: z.object({
    src: z
      .string()
      .trim()
      .max(NOTEBOOK_LIMITS.imageBytes, 'the image is too large (about 1.5 MB at most)')
      .default('')
      .refine((s) => !s || (safeUrl(s, 'image') !== null && (s.startsWith('data:') || s.length <= NOTEBOOK_LIMITS.imageUrl)), 'must be an https URL or an uploaded PNG, JPEG, GIF or WebP image'),
    alt: z.string().trim().max(NOTEBOOK_LIMITS.imageText).default(''),
    caption: z.string().trim().max(NOTEBOOK_LIMITS.imageText).default(''),
  }),
};

const SNAPSHOT_KINDS = ['query', 'logs', 'spans', 'events', 'monitors', 'slo', 'alerts', 'alert', 'incident', 'pending', 'unavailable', 'missing', 'error', 'none'];

const snapshotSchema = z.object({
  takenAt: z.string().refine((s) => Number.isFinite(Date.parse(s)), 'must be a timestamp'),
  takenBy: z.string().max(200).nullable().default(null),
  from: z.number(),
  to: z.number(),
  data: z.object({ kind: z.enum(SNAPSHOT_KINDS as [string, ...string[]]) }).passthrough(),
});

const cellBase = z.object({
  id: z.string().regex(CELL_ID_RE, 'must be 1-32 letters, digits, _ or -').optional(),
  type: z.string(),
  title: z.string().trim().max(NOTEBOOK_LIMITS.cellTitle).default(''),
  options: z.unknown().optional(),
  time: z.unknown().optional(),
  size: z.enum(CELL_SIZES).optional(),
  snapshot: z.unknown().optional(),
  marks: z
    .array(z.object({ at: z.number().int().nonnegative(), label: z.string().trim().max(100).default('') }))
    .max(20)
    .optional(),
});

/** Validates one cell; errors name it (`Cell 3 "Latency": …`). The id is kept when given. */
export function validateCell(raw: unknown, index: number): Omit<Cell, 'id'> & { id?: string } {
  const label = (title?: string) => `Cell ${index + 1}${title ? ` "${title}"` : ''}`;
  const base = cellBase.safeParse(raw);
  if (!base.success) {
    const title = (raw as { title?: unknown } | null)?.title;
    throw badRequest(`${label(typeof title === 'string' ? title : undefined)}: ${formatZodError(base.error)}`);
  }
  const c = base.data;
  const name = label(c.title);
  if (!(CELL_TYPES as readonly string[]).includes(c.type)) throw badRequest(`${name}: unknown cell type "${c.type}" (expected one of ${CELL_TYPES.join(', ')})`);
  const type = c.type as CellType;

  let options: unknown;
  if (isWidgetCellType(type)) {
    const meta = WIDGET_META[type];
    try {
      options = validateWidget({ type, title: c.title, layout: { x: 0, y: 0, w: GRID_COLUMNS, h: Math.max(meta.minH, meta.defH) }, options: c.options ?? {} }, index).options;
    } catch (err) {
      if (err instanceof HttpError) throw badRequest(err.message.replace(/^Widget (\d+)/, 'Cell $1'));
      throw err;
    }
  } else {
    const parsed = OWN_SCHEMAS[type].safeParse(c.options ?? {});
    if (!parsed.success) throw badRequest(`${name}: options.${formatZodError(parsed.error)}`);
    options = parsed.data;
  }

  const time = c.time === undefined || c.time === null ? undefined : parseTime(c.time, `${name}: time`);
  let snapshot: CellSnapshot | undefined;
  if (c.snapshot !== undefined && c.snapshot !== null) {
    const s = snapshotSchema.safeParse(c.snapshot);
    if (!s.success) throw badRequest(`${name}: snapshot.${formatZodError(s.error)}`);
    if (JSON.stringify(s.data).length > NOTEBOOK_LIMITS.snapshotBytes) throw badRequest(`${name}: the snapshot is too large`);
    snapshot = s.data as CellSnapshot;
  }
  return {
    ...(c.id ? { id: c.id } : {}),
    type,
    title: c.title,
    options,
    ...(time ? { time } : {}),
    ...(c.size ? { size: c.size } : {}),
    ...(snapshot ? { snapshot } : {}),
    ...(c.marks?.length ? { marks: c.marks } : {}),
  } as Omit<Cell, 'id'> & { id?: string };
}

const variableSchema = z.object({
  name: z.string().regex(VARIABLE_NAME_RE, 'must be a lowercase letter followed by up to 30 lowercase letters, digits or _'),
  tag: z.string().trim().min(1).max(200),
  source: z.enum(QUERY_SOURCES),
  metric: z.string().trim().regex(METRIC_NAME_RE, 'is not a valid metric name').optional(),
  default: z.string().trim().max(500).default(ALL_VALUES),
});

export const notebookSchema = z.object({
  title: z.string().trim().min(1, 'is required').max(NOTEBOOK_LIMITS.title),
  description: z.string().max(2000).default(''),
  tags: z.array(z.string().trim().min(1).max(NOTEBOOK_LIMITS.tag)).max(NOTEBOOK_LIMITS.tags).default([]),
  time: z.unknown().optional(),
  variables: z.array(variableSchema).max(NOTEBOOK_LIMITS.variables, `a notebook has at most ${NOTEBOOK_LIMITS.variables} variables`).default([]),
  cells: z.array(z.unknown()).max(NOTEBOOK_LIMITS.cells, `a notebook holds at most ${NOTEBOOK_LIMITS.cells} cells`).default([]),
});

const stripUndefined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export interface ParsedNotebook extends NotebookInput {
  description: string;
}

/** Parses a notebook body: valid cells with unique ids (missing ones are generated), unique variables and tags. */
export function parseNotebook(body: unknown, opts: { regenerateIds?: boolean } = {}): ParsedNotebook {
  const res = notebookSchema.safeParse(body ?? {});
  if (!res.success) throw badRequest(formatZodError(res.error));
  const d = res.data;
  const names = new Set<string>();
  for (const v of d.variables) {
    if (names.has(v.name)) throw badRequest(`Duplicate variable "$${v.name}"`);
    names.add(v.name);
  }
  const validated = d.cells.map((c, i) => validateCell(c, i));
  const taken = new Set<string>();
  if (!opts.regenerateIds) {
    validated.forEach((c, i) => {
      if (!c.id) return;
      if (taken.has(c.id)) throw badRequest(`Cell ${i + 1}${c.title ? ` "${c.title}"` : ''}: duplicate cell id "${c.id}"`);
      taken.add(c.id);
    });
  }
  const cells = validated.map((c) => {
    if (!opts.regenerateIds && c.id) return c as Cell;
    let id = newCellId();
    while (taken.has(id)) id = newCellId();
    taken.add(id);
    return { ...c, id } as Cell;
  });
  const variables = d.variables.map((v) =>
    stripUndefined({ ...v, default: v.default || ALL_VALUES, metric: v.source === 'metrics' ? v.metric : undefined }),
  ) as TemplateVariable[];
  const out: ParsedNotebook = {
    title: d.title,
    description: d.description,
    tags: [...new Set(d.tags)],
    time: d.time === undefined || d.time === null ? { preset: '1h' } : parseTime(d.time),
    variables,
    cells,
  };
  if (JSON.stringify(out).length > NOTEBOOK_LIMITS.notebookBytes) throw badRequest('The notebook is too large: remove some snapshots or images');
  return out;
}
