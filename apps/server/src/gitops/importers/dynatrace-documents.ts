import type { TemplateVariable } from '../../shared/dashboards';
import { Board } from './board';
import { clamp, type ImportBuilder, isObject, list, num, str } from './common';
import type { QueryResult } from './columns';
import { type DqlVariable, translateDql } from './dql';
import { CHARTS, rangeSeconds } from './dynatrace-dashboards';
import { colorOf, plainText } from './grafana';
import { obj } from './grafana-query';
import { dynatraceUnit } from './metric-selector';
import { addDashboard, type Look, note, untranslated, variableField, variableName } from './widgets';

/** The dashboards that Dynatrace keeps as documents: tiles on a grid of 24 columns, with queries in DQL. */
const COLUMNS = 24;

const LOOKS: Record<string, Look['kind']> = {
  lineChart: 'line', bandChart: 'line', davis: 'line', heatmap: 'line', areaChart: 'area', barChart: 'column', categoricalBarChart: 'bar', honeycomb: 'bar', treeMap: 'bar',
  choroplethMap: 'bar', bubbleMap: 'bar', dotMap: 'bar', connectionMap: 'bar', pieChart: 'pie', donutChart: 'pie', singleValue: 'single', gauge: 'single', meterBar: 'single',
  table: 'table', raw: 'events', recordView: 'events', recordList: 'events', histogram: 'table', scatterplot: 'table',
};

export interface DocumentDashboard {
  name: string;
  description: string;
  content: Record<string, unknown>;
}

const isGrid = (v: unknown): boolean => isObject(v) && isObject(v.tiles) && (isObject(v.layouts) || v.version !== undefined);

/** A dashboard as it is downloaded, or wrapped in the document that holds it. */
export function documentDashboard(doc: Record<string, unknown>): DocumentDashboard | null {
  let content: unknown = isGrid(doc) ? doc : doc.content;
  if (typeof content === 'string' && content.trimStart().startsWith('{')) {
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  return isGrid(content) ? { name: str(doc.name) || str(doc.title), description: str(doc.description), content: obj(content) } : null;
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(names) : str(v) ? [str(v)] : []);

/** The columns that a tile shows; none when nobody has chosen any. */
function chosenColumns(kind: Look['kind'], s: Record<string, unknown>): string[] {
  const chart = obj(s.chartSettings);
  const mapped = obj(s.dataMapping);
  if (kind === 'single') return names([obj(s.singleValue).recordField, mapped.value]);
  if (kind === 'bar' || kind === 'pie') {
    return names([obj(chart.categoricalBarChartSettings).valueAxis, obj(chart.circleChartSettings).valueAxis, obj(obj(s.honeycomb).dataMappings).value, mapped.value, mapped.displayedFields]);
  }
  return CHARTS.includes(kind) ? names([obj(chart.fieldMapping).leftAxisValues, obj(chart.fieldMapping).rightAxisValues]) : [];
}

const STATUS: Array<[RegExp, NonNullable<Look['formats']>[number]['color']]> = [[/status-(ideal|good)/, 'green'], [/status-warning/, 'amber'], [/status-critical/, 'red'], [/status-neutral/, 'gray']];
const COMPARATORS: Record<string, string> = { '≥': '>=', '≤': '<=', '>': '>', '<': '<', '>=': '>=', '<=': '<=' };

/** Of several rules that a value meets, Dynatrace takes the strictest one. */
function thresholdColors(thresholds: unknown, columns: string[]): Look['formats'] {
  const rules = list(thresholds)
    .filter((t) => t.isEnabled !== false && (!str(t.field) || !columns.length || columns.includes(str(t.field))))
    .flatMap((t) => list(t.rules))
    .flatMap((r) => {
      const text = str(isObject(r.color) ? r.color.Default : r.color);
      const color = STATUS.find(([name]) => name.test(text))?.[1] ?? colorOf(/#[0-9a-f]{6}/i.exec(text)?.[0] ?? text);
      const [value, comparator] = [num(r.value), COMPARATORS[str(r.comparator) || '≥']];
      return value !== undefined && color && comparator ? [{ comparator, value, color }] : [];
    });
  const up = rules.filter((r) => r.comparator.startsWith('>')).sort((a, b) => b.value - a.value);
  const down = rules.filter((r) => r.comparator.startsWith('<')).sort((a, b) => a.value - b.value);
  return rules.length ? [...up, ...down].slice(0, 10) : undefined;
}

function withUnits(r: QueryResult, s: Record<string, unknown>): void {
  for (const o of list(s.unitsOverrides)) {
    const c = r.columns.find((x) => x.name === str(o.identifier));
    if (!c) continue;
    const unit = dynatraceUnit(str(o.baseUnit)) ?? (str(o.suffix).trim().slice(0, 50) || undefined);
    if (unit && !c.scale) c.unit = unit;
    const digits = num(o.decimals);
    if (digits !== undefined) c.precision = clamp(Math.round(digits), 0, 6);
  }
}

/** What a variable stands for at first, or nothing for everything. */
function startValue(v: Record<string, unknown>): string | undefined {
  const given = names(v.defaultValue);
  if (given.length === 1 && !/^[0-9a-f]{8}-[0-9a-f-]{27}\*$/.test(given[0]!)) return given[0];
  if (given.length || v.multiple === true) return undefined;
  const type = str(v.type);
  if (type === 'csv') return str(v.input).split(',')[0]!.trim() || undefined;
  return type === 'text' ? str(v.input) || undefined : undefined;
}

export function addDocumentDashboard(b: ImportBuilder, d: DocumentDashboard, title: string, from: string): void {
  const { content } = d;
  const settings = obj(content.settings);
  const places = obj(content.layouts);
  const board = new Board();
  const variables = new Map<string, DqlVariable>();
  for (const v of list(content.variables)) if (str(v.key)) variables.set(str(v.key), { name: variableName(str(v.key)), value: startValue(v) });
  const learned = new Map<string, TemplateVariable>();
  const used = new Set<string>();
  const learn = (r: QueryResult) => {
    const queries = r.events ? [{ source: 'logs' as const, query: r.events.query }] : r.columns.flatMap((c) => c.queries);
    for (const [key, v] of variables) {
      if (learned.has(key)) continue;
      const field = variableField(v.name, queries);
      if (field) learned.set(key, { name: v.name, ...field, default: v.value ?? '*' });
    }
  };

  const right = Math.max(num(obj(settings.gridLayout).columnsCount) ?? COLUMNS, ...Object.values(places).map((p) => (num(obj(p).x) ?? 0) + (num(obj(p).w) ?? 0)));
  Object.entries(obj(content.tiles)).forEach(([id, raw], i) => {
    const t = obj(raw);
    const place = obj(places[id]);
    const layout = { x: ((num(place.x) ?? 0) / right) * 12, y: num(place.y) ?? 1000 + i * 6, w: ((num(place.w) ?? right / 2) / right) * 12, h: num(place.h) ?? 6 };
    const type = str(t.type);
    const name = str(t.title).trim();
    const query = str(t.query);
    if (type === 'markdown') return void board.widgets.push(note(name, layout, plainText(str(t.content), 'markdown')));
    if (type === 'code') return void board.widgets.push(untranslated(name || 'Untitled', layout, 'it runs code of its own', [str(t.input)]));
    if (type === 'slo') return void board.widgets.push(untranslated(name || 'Untitled', layout, 'it shows a service-level objective: create the SLO here and add a widget for it', []));
    if (!query.trim()) return void board.widgets.push(untranslated(name || 'Untitled', layout, type && type !== 'data' ? `Opsvorn has nothing like its tile "${type.slice(0, 60)}"` : 'it has no query', []));
    const s = obj(t.visualizationSettings);
    const kind = LOOKS[str(t.visualization)] ?? 'table';
    const only = chosenColumns(kind, s);
    const analysis = t.davis && obj(t.davis).enabled === true;
    for (const [, key] of query.matchAll(/\$(\w+)/g)) if (variables.has(key!)) used.add(key!);
    board.data(name, layout, { kind, formats: thresholdColors(s.thresholds, only) }, [query], () => {
      const r = translateDql(query, { variables, overTime: CHARTS.includes(kind), only });
      const own = obj(t.timeframe);
      board.range(own.tileTimeframeEnabled === true ? rangeSeconds(str(obj(own.tileTimeframe).from)) : r.window);
      const hidden = new Set(kind === 'table' ? names(obj(s.table).hiddenColumns) : []);
      const left = r.columns.filter((c) => !hidden.has(c.name));
      if (left.length) r.columns = left;
      if (kind === 'single' && !r.by.length) r.columns = r.columns.slice(0, 1);
      withUnits(r, s);
      learn(r);
      if (analysis) board.todos.add(`Dynatrace analyzed "${name || 'a tile'}" for unusual values or a forecast; the widget shows the values, and a monitor can look for what is unusual`);
      return r;
    });
  });

  // Titles and notes name variables as Dynatrace did.
  const words = (text: string) => text.replace(/\$(\w+)/g, (all, key: string) => (learned.has(key) ? `$${learned.get(key)!.name}` : (variables.get(key)?.value ?? all)));
  for (const w of board.widgets) {
    w.title = words(w.title);
    if (w.type === 'note' && w.options.color !== 'yellow') w.options = { ...w.options, text: words(str(w.options.text)) };
  }
  const fixed = [...used].filter((key) => !learned.has(key));
  if (fixed.length) board.todos.add(`The variables ${fixed.join(', ')} change more than the value of a field, so the widgets use the values they start with`);
  addDashboard(b, {
    title,
    description: d.description.trim() || undefined,
    defaultRange: board.chosenRange(rangeSeconds(str(obj(obj(settings.defaultTimeframe).value).from))),
    variables: [...learned.values()],
    widgets: board.widgets,
    todos: board.todos,
    from,
  });
}
