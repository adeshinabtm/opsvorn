import type { TemplateVariable } from '../../shared/dashboards';
import { Board } from './board';
import { type QueryResult, together } from './columns';
import { clamp, type ImportBuilder, list, num, str } from './common';
import { CHARTS } from './dynatrace-dashboards';
import { plainText } from './grafana';
import { obj } from './grafana-query';
import { translateNrql } from './nrql';
import type { NrqlOptions } from './nrql-conditions';
import { addDashboard, type Look, note, untranslated, variableField, variableName } from './widgets';

type Json = Record<string, unknown>;

/** A row of New Relic's grid is about as high as this many rows here. */
const ROW = 5 / 3;

const LOOKS: Record<string, Look['kind']> = {
  'viz.line': 'line', 'viz.heatmap': 'line', 'viz.area': 'area', 'viz.stacked-bar': 'column', 'viz.bar': 'bar', 'viz.pie': 'pie', 'viz.billboard': 'single', 'viz.bullet': 'single',
  'viz.table': 'table', 'viz.json': 'table', 'viz.histogram': 'table', 'viz.funnel': 'table', 'logger.log-table-widget': 'events',
  // Of the visualizations that people add, these are the ones many of them have.
  'range-chart': 'line', 'stacked-bar-chart': 'column',
};

const UNITS: Record<string, string> = {
  PERCENTAGE: 'percent', MS: 'millisecond', SECONDS: 'second', BYTES: 'byte', BYTES_PER_SECOND: 'byte/second', BITS: 'bit', BITS_PER_SECOND: 'bit/second',
  REQUESTS_PER_SECOND: 'request/second', HERTZ: 'hertz', CELSIUS: 'degree celsius',
};

export const isNewRelicDashboard = (doc: Json): boolean => Array.isArray(doc.pages) && doc.pages.some((p) => Array.isArray(obj(p).widgets));

/** Billboards turn yellow and red above their limits, or below them when the critical one is the smaller. */
function limitColors(thresholds: unknown): Look['formats'] {
  const limit = (severity: string) => num(list(thresholds).find((t) => str(t.alertSeverity).toUpperCase() === severity)?.value);
  const [critical, warning] = [limit('CRITICAL'), limit('WARNING')];
  const comparator = critical !== undefined && warning !== undefined && critical < warning ? '<' : '>';
  const colors = [...(critical === undefined ? [] : [{ comparator, value: critical, color: 'red' as const }]), ...(warning === undefined ? [] : [{ comparator, value: warning, color: 'amber' as const }])];
  return colors.length ? colors : undefined;
}

/** What a variable stands for at first, or nothing for everything. */
function startValue(v: Json): string | undefined {
  const given = list(v.defaultValues).map((d) => str(obj(d.value).string)).filter(Boolean);
  return given.length === 1 && !/^[*%]$/.test(given[0]!) ? given[0] : undefined;
}

/** Several numbers of a billboard next to each other, in as many rows as they need. */
function beside(layout: { x: number; y: number; w: number; h: number }, count: number) {
  const across = clamp(Math.floor(layout.w / 2), 1, count);
  const rows = Math.ceil(count / across);
  const [w, h] = [layout.w / across, Math.max(3, layout.h / rows)];
  return Array.from({ length: count }, (_, i) => ({ x: layout.x + (i % across) * w, y: layout.y + Math.floor(i / across) * h, w, h }));
}

/** Adds a dashboard for every page of a dashboard of New Relic. */
export function addNewRelicDashboard(b: ImportBuilder, d: Json, title: string, from: string, entities: ReadonlyMap<string, string>): void {
  const pages = list(d.pages).filter((p) => Array.isArray(p.widgets));
  const shown = pages.filter((p) => list(p.widgets).length);
  if (!shown.length) return b.skip('The dashboard has no widgets', title, 'Dashboard');
  const variables = new Map<string, string>();
  const values = new Map<string, string>();
  for (const v of list(d.variables)) {
    const name = str(v.name);
    if (!name) continue;
    variables.set(name, variableName(name));
    const start = startValue(v) ?? (str(v.type).toUpperCase() === 'ENUM' ? str(list(v.items)[0]?.value) : '');
    if (start) values.set(name, start);
  }
  const starts = new Map(list(d.variables).map((v) => [str(v.name), startValue(v)]));
  shown.forEach((p, i) => {
    const page = str(p.name).trim();
    const name = shown.length === 1 || !page || page === title ? title : `${title}: ${page}`;
    addPage(b, p, shown.length > 1 && name === title ? `${title} ${i + 1}` : name, { description: str(p.description).trim() || str(d.description).trim(), from: shown.length > 1 ? `${from}#${i + 1}` : from }, { variables, values, entities }, starts);
  });
}

function addPage(b: ImportBuilder, p: Json, title: string, about: { description: string; from: string }, opts: NrqlOptions, starts: ReadonlyMap<string, string | undefined>): void {
  const board = new Board();
  const learned = new Map<string, TemplateVariable>();
  const learn = (r: QueryResult) => {
    const queries = r.events ? [{ source: 'logs' as const, query: r.events.query }] : r.columns.flatMap((c) => c.queries);
    for (const [name, ours] of opts.variables!) {
      const field = learned.has(name) ? null : variableField(ours, queries);
      if (field) learned.set(name, { name: ours, ...field, default: starts.get(name) ?? '*' });
    }
  };

  list(p.widgets).forEach((w, i) => {
    const place = obj(w.layout);
    const layout = { x: (num(place.column) ?? 1) - 1, y: ((num(place.row) ?? 100 + i * 3) - 1) * ROW, w: num(place.width) ?? 4, h: (num(place.height) ?? 3) * ROW };
    const raw = obj(w.rawConfiguration);
    const id = str(obj(w.visualization).id);
    const name = str(w.title).trim();
    if (id === 'viz.markdown' || (!id && raw.text !== undefined)) return void board.widgets.push(note(name, layout, plainText(str(raw.text), 'markdown')));
    const sources = [...list(raw.nrqlQueries), ...list(raw.queries)].map((q) => str(q.query) || str(q.nrql)).filter((q) => q.trim());
    if (!sources.length) return void board.widgets.push(untranslated(name || 'Untitled', layout, id && !LOOKS[id] ? `Opsvorn has nothing like its visualization "${id.slice(0, 80)}"` : 'it has no query', []));
    const kind = LOOKS[id] ?? LOOKS[id.replace(/^[0-9a-f-]{36}\./, '')] ?? 'table';
    const precision = num(list(raw.dataFormatters)[0]?.precision);
    const look: Look = {
      kind,
      stacked: kind === 'area' || kind === 'column',
      unit: UNITS[str(obj(raw.units).unit).toUpperCase()],
      precision: precision === undefined ? undefined : clamp(Math.round(precision), 0, 6),
      formats: kind === 'single' ? limitColors(raw.thresholds) : undefined,
    };
    let result: QueryResult | undefined;
    const read = () => {
      const parts = sources.map((q) => translateNrql(q, { ...opts, overTime: CHARTS.includes(kind) }));
      result = parts.length > 1 ? together(parts) : parts[0]!;
      board.range(result.window);
      learn(result);
      return result;
    };
    const before = board.widgets.length;
    board.data(name, layout, look, sources, read);
    const r = result;
    if (kind !== 'single' || !r || r.events || r.alerts || r.by.length || r.overTime || r.columns.length < 2 || r.columns.length > 6) return;
    // A billboard shows its numbers side by side.
    board.widgets.length = before;
    beside(layout, r.columns.length).forEach((at, n) => {
      const c = r.columns[n]!;
      board.data(name && !name.toLowerCase().includes(c.name.toLowerCase()) ? `${name}: ${c.name}` : c.name, at, { ...look, formats: n ? undefined : look.formats }, sources, () => ({ ...r, columns: [c] }));
    });
  });

  // Titles and notes name variables as New Relic did.
  const words = (text: string) => text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, key: string) => (learned.has(key) ? `$${learned.get(key)!.name}` : (opts.values?.get(key) ?? all)));
  for (const w of board.widgets) {
    w.title = words(w.title);
    if (w.type === 'note' && w.options.color !== 'yellow') w.options = { ...w.options, text: words(str(w.options.text)) };
  }
  addDashboard(b, { title, description: about.description || undefined, defaultRange: board.chosenRange(), variables: [...learned.values()], widgets: board.widgets, todos: board.todos, from: about.from });
}
