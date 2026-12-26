import type { WidgetLayout } from '../../shared/dashboards';
import { clamp, type ImportBuilder, list, num, str } from './common';
import { Board } from './board';
import { type QueryResult, together } from './columns';
import { colorOf, plainText } from './grafana';
import { obj } from './grafana-query';
import { dynatraceUnit, selectorList, selectorSeconds, selectorText, translateSelector } from './metric-selector';
import { Untranslatable } from './promparse';
import { durationText } from './promql';
import { addDashboard, drawResult, type Look, note, untranslated, type WidgetDraft } from './widgets';

const COLUMNS = 12;
/** A row of a dashboard here is 56 pixels high, with its gap. */
const ROW_PX = 56;

export const texts = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

// ---------------------------------------------------------------- selectors from what older tiles keep

const AGGREGATIONS: Record<string, string> = {
  AVG: 'avg', MIN: 'min', MAX: 'max', SUM: 'sum', COUNT: 'count', MEDIAN: 'median', VALUE: 'value', AUTO: 'auto', OF_INTEREST_RATIO: 'value', DISTINCT: 'count',
};

/** The aggregation of a query as a transformation of a metric selector. */
export function aggregationText(raw: unknown, percentile?: unknown): string {
  const name = str(raw).toUpperCase();
  const share = /^PERCENTILE_?(\d+)/.exec(name)?.[1] ?? (name === 'PERCENTILE' ? String(num(percentile) ?? 95) : undefined);
  if (share) return `:percentile(${share})`;
  return AGGREGATIONS[name] ? `:${AGGREGATIONS[name]}` : '';
}

const entityType = (dimension: string) => dimension.replace(/^dt\.entity\./, '');

/** One term of a filter for each value that a dimension has or an entity is chosen by. */
export function criteria(kind: string, dimension: string, values: Array<{ value: string; not: boolean; how?: 'contains' | 'startsWith' }>, attribute = ''): string[] {
  const text = (v: string) => selectorText(v);
  const inner = (v: string) => selectorText(v).replace(/[~"]/g, '~$&');
  const type = `type(${entityType(dimension)})`;
  return values.map(({ value, not, how }) => {
    const entity = (rest: string) => `in(${text(dimension)},entitySelector("${type},${rest}"))`;
    const term =
      kind === 'NAME' ? entity(`entityName.${how ?? 'equals'}(${inner(value)})`)
      : kind === 'ID' ? entity(`entityId(${inner(value)})`)
      : kind === 'TAG' ? entity(`tag(${inner(value)})`)
      : kind === 'ENTITY_ATTRIBUTE' ? entity(`${attribute || 'attribute'}(${inner(value)})`)
      : `${{ contains: 'contains', startsWith: 'prefix' }[how as string] ?? 'eq'}(${text(dimension)},${text(value)})`;
    return not ? `not(${term})` : term;
  });
}

export const joined = (op: 'and' | 'or', terms: string[]) => (terms.length > 1 ? `${op}(${terms.join(',')})` : (terms[0] ?? ''));

function filterText(raw: unknown, depth = 0): string {
  const f = obj(raw);
  if (depth > 10) throw new Untranslatable('its filter is nested too deeply');
  const parts = list(f.nestedFilters).map((n) => filterText(n, depth + 1)).filter(Boolean);
  const dimension = str(f.filter);
  if (dimension) {
    const values = list(f.criteria).map((c) => ({ value: str(obj(c).value), not: str(obj(c).evaluator).toUpperCase() === 'NE' })).filter((v) => v.value);
    const terms = criteria(str(f.filterType).toUpperCase(), dimension, values, str(f.entityAttribute));
    if (terms.length) parts.push(joined(values.some((v) => v.not) ? 'and' : 'or', terms));
  }
  return joined(str(f.filterOperator).toUpperCase() === 'OR' ? 'or' : 'and', parts);
}

/** The selector for a query that was put together in the data explorer. */
function explorerSelector(raw: unknown): string | null {
  const q = obj(raw);
  if (q.enabled === false) return null;
  if (str(q.metricSelector).trim()) return str(q.metricSelector);
  const metric = str(q.metric).trim();
  if (!metric) return null;
  const filter = filterText(q.filterBy);
  const agg = aggregationText(q.spaceAggregation);
  const rate = { SECOND: '1s', MINUTE: '1m', HOUR: '1h' }[str(q.rate).toUpperCase()];
  const order = { DESC: 'descending', ASC: 'ascending' }[str(q.sortBy).toUpperCase()];
  const limit = num(q.limit);
  return [
    metric,
    filter && `:filter(${filter})`,
    Array.isArray(q.splitBy) && `:splitBy(${texts(q.splitBy).map(selectorText).join(',')})`,
    agg,
    rate && `:rate(${rate})`,
    order && `:sort(value(${agg.slice(1) || 'auto'},${order}))`,
    limit && `:limit(${limit})`,
  ]
    .filter(Boolean)
    .join('');
}

/** The selectors of a custom chart, which Dynatrace had before the data explorer. */
function chartSelectors(tile: Record<string, unknown>): string[] {
  const config = obj(tile.filterConfig);
  const chart = obj(config.chartConfig);
  const filters = obj(config.filtersPerEntityType);
  return list(chart.series).map((raw) => {
    const s = obj(raw);
    const entity = `dt.entity.${str(s.entityType).toLowerCase()}`;
    const chosen = obj(filters[str(s.entityType)]);
    const terms = [
      joined('and', criteria('TAG', entity, texts(chosen.AUTO_TAGS).map((value) => ({ value, not: false })))),
      joined('or', criteria('ID', entity, texts(chosen.SPECIFIC_ENTITIES).map((value) => ({ value, not: false })))),
      ...list(s.dimensions).map((d) => joined('or', criteria('DIMENSION', str(obj(d).name), texts(obj(d).values).map((value) => ({ value, not: false }))))),
    ].filter(Boolean);
    const splits = list(s.dimensions).map((d) => str(obj(d).name)).filter(Boolean);
    const rate = { SECOND: '1s', MINUTE: '1m', HOUR: '1h' }[str(s.aggregationRate).toUpperCase()];
    const agg = aggregationText(s.aggregation, s.percentile);
    return `${str(s.metric)}${terms.length ? `:filter(${joined('and', terms)})` : ''}:splitBy(${splits.map(selectorText).join(',')})${agg}${rate ? `:rate(${rate})` : ''}`;
  });
}

// ---------------------------------------------------------------- what tiles look like

const GRAPHS: Record<string, Look['kind']> = {
  GRAPH_CHART: 'line', STACKED_AREA: 'area', STACKED_COLUMN: 'column', TIMESERIES: 'line', SINGLE_VALUE: 'single', TOP_LIST: 'bar', HONEYCOMB: 'bar', PIE_CHART: 'pie', PIE: 'pie',
  TABLE: 'table', HEATMAP: 'line',
};
const SERIES: Record<string, Look['kind']> = { LINE: 'line', AREA: 'area', COLUMN: 'column', BAR: 'column' };

/** What Dynatrace calls a tile that nobody has given a name. */
const NO_TITLE = /^(?:(?:data )?explorer results|custom chart|single value|top list|table|graph(?: chart)?|pie(?: chart)?|honeycomb|heatmap|stacked (?:area|column)|line|area|column|bar)$/i;

/** `0`, `0.0` and `0.00` are how many digits a value has. */
const digits = (format: unknown) => (/^0(\.0+)?$/.test(str(format)) ? Math.min(6, Math.max(0, str(format).length - 2)) : undefined);

/** Colors from a value upwards, the highest first. */
function formats(thresholds: unknown): Look['formats'] {
  const rules = list(thresholds)
    .filter((t) => obj(t).visible !== false)
    .flatMap((t) => list(obj(t).rules))
    .flatMap((r) => {
      const value = num(obj(r).value);
      const color = colorOf(obj(r).color);
      return value !== undefined && color ? [{ comparator: '>=', value, color }] : [];
    })
    .sort((a, b) => b.value - a.value)
    .filter((r, i, all) => all.findIndex((o) => o.value === r.value && o.color === r.color) === i);
  return rules.length ? rules.slice(0, 10) : undefined;
}

function explorerLook(tile: Record<string, unknown>): Look {
  const v = obj(tile.visualConfig);
  const rules = list(v.rules).map(obj);
  const properties = rules.map((r) => obj(r.properties));
  const type = str(v.type).toUpperCase();
  const kind = (type === 'GRAPH_CHART' ? SERIES[properties.map((p) => str(p.seriesType).toUpperCase()).find(Boolean) ?? ''] : undefined) ?? GRAPHS[type] ?? 'line';
  const unit = rules.map((r) => dynatraceUnit(str(r.unitTransform))).find(Boolean);
  return { kind, stacked: type.startsWith('STACKED_') || undefined, unit, precision: rules.map((r) => digits(r.valueFormat)).find((d) => d !== undefined), formats: formats(v.thresholds) };
}

// ---------------------------------------------------------------- a dashboard

/** Tiles about things that have their own page here. */
const PAGES: Record<string, string> = {
  HOSTS: 'it shows the health of the hosts, which is under Infrastructure',
  SERVICES: 'it shows the health of the services, which is under Applications',
  SERVICE_VERSATILE: 'it shows one service, which has its own page under Applications',
  DATABASE: 'it shows one database, which has its own page under Databases',
  DATABASES_OVERVIEW: 'it shows the databases, which have their own pages under Databases',
  HOST: 'it shows one host, which has its own page under Infrastructure',
  APPLICATIONS: 'it shows web applications, which are under Real user monitoring',
  APPLICATIONS_MOST_ACTIVE: 'it shows web applications, which are under Real user monitoring',
  APPLICATION_WORLDMAP: 'it shows where users are, which is under Real user monitoring',
  UEM_ACTIVE_SESSIONS: 'it shows user sessions, which are under Real user monitoring',
  BOUNCE_RATE: 'it shows user sessions, which are under Real user monitoring',
  UEM_KEY_USER_ACTIONS: 'it shows user actions, which are under Real user monitoring',
  UEM_CONVERSIONS_OVERALL: 'it shows user sessions, which are under Real user monitoring',
  MOBILE_APPLICATION: 'it shows a mobile app, which is under Real user monitoring',
  DTAQL: 'it asks for user sessions in a language of its own; build it from RUM events',
  SLO: 'it shows an SLO: create the SLO, then add its widget here',
  LOG_ANALYTICS: 'it shows a log search that the file only names',
  IMAGE: 'it is an image',
  NETWORK: 'it shows the network between hosts, which is under Infrastructure',
  NETWORK_MEDIUM: 'it shows the network between hosts, which is under Infrastructure',
  DOCKER: 'it shows containers, which are under Infrastructure',
  VIRTUALIZATION: 'it shows virtual machines, which are under Infrastructure',
  AWS: 'it shows an AWS account, which is under Cloud',
  AZURE: 'it shows an Azure subscription, which is under Cloud',
  OPENSTACK: 'it shows an OpenStack account',
  PROCESS_GROUPS_ONE: 'it shows a group of processes, which are under Infrastructure',
  THIRD_PARTY_MOST_ACTIVE: 'it shows other sites that a page loads from, which are under Real user monitoring',
};

/** Only these show how a value went on: the other tiles have one for the whole time range. */
export const CHARTS: Array<Look['kind']> = ['line', 'area', 'column'];

/** `-2h`, `now-7d` and `-7d to now` in seconds. */
export function rangeSeconds(text: string): number | null {
  const m = /^\s*(?:now\(?\)?)?\s*-\s*(\d+)\s*([a-zA-Z]+)\s*(?:to\s+now(?:\(\))?)?\s*$/.exec(text);
  const seconds = m ? selectorSeconds(`-${m[1]}${m[2]}`) : null;
  return seconds ? clamp(Math.abs(seconds), 60, 400 * 86_400) : null;
}

const SYNTHETIC = /^SYNTHETIC_/;

const selected = (selectors: string[], look: Look): QueryResult => ({ ...together(selectors.map((s) => translateSelector(s))), overTime: CHARTS.includes(look.kind) });

/** A dashboard of the classic kind: tiles at pixel positions. */
export function addClassicDashboard(b: ImportBuilder, d: Record<string, unknown>, from: string): void {
  const meta = obj(d.dashboardMetadata);
  const filter = obj(meta.dashboardFilter);
  const tiles = list(d.tiles).map(obj);
  const board = new Board();
  const right = Math.max(912, ...tiles.map((t) => (num(obj(t.bounds).left) ?? 0) + (num(obj(t.bounds).width) ?? 0)));
  for (const t of tiles) {
    const box = obj(t.bounds);
    const layout = {
      x: ((num(box.left) ?? 0) / right) * COLUMNS,
      y: (num(box.top) ?? 0) / ROW_PX,
      w: ((num(box.width) ?? 304) / right) * COLUMNS,
      h: (num(box.height) ?? 304) / ROW_PX,
    };
    const type = str(t.tileType).toUpperCase();
    const own = str(obj(t.tileFilter).timeframe);
    const name = [str(t.name).trim(), str(t.customName).trim()].find((n) => n && !NO_TITLE.test(n)) ?? '';
    if (type === 'MARKDOWN') board.widgets.push(note('', layout, plainText(str(t.markdown), 'markdown')));
    else if (type === 'HEADER') board.widgets.push(note('', layout, `### ${str(t.name).trim() || ' '}`));
    else if (type === 'OPEN_PROBLEMS') board.widgets.push({ type: 'alert_list', title: name || 'Open alerts', layout, options: { status: 'open', limit: 25 } });
    else if (SYNTHETIC.test(type)) {
      board.widgets.push({ type: 'monitor_summary', title: name || 'Synthetic tests', layout, options: { types: type.includes('HTTP') ? ['http', 'api'] : ['http', 'api', 'browser'], display: 'both' } });
    } else if (type === 'DATA_EXPLORER') {
      board.range(rangeSeconds(own));
      const queries = list(t.queries);
      const [first] = texts(t.metricExpressions);
      let sources = first ? selectorList(first) : [];
      const dql = queries.map((q) => str(obj(q).dql)).filter((q) => q.trim());
      const look = explorerLook(t);
      board.data(name, layout, look, sources.length ? sources : dql, () => {
        if (!sources.length) sources = queries.flatMap((q) => explorerSelector(q) ?? []);
        return selected(sources, look);
      }, !list(t.metricExpressions).length && !t.metricExpressions);
    } else if (type === 'CUSTOM_CHARTING') {
      board.range(rangeSeconds(own));
      const config = obj(t.filterConfig);
      const chart = obj(config.chartConfig);
      const kind = GRAPHS[str(chart.type).toUpperCase()] ?? 'line';
      const series = kind === 'line' ? SERIES[str(obj(list(chart.series)[0]).type).toUpperCase()] : undefined;
      const sources = chartSelectors(t);
      const title = str(config.customName).trim();
      const look: Look = { kind: series ?? kind };
      board.data(title && !NO_TITLE.test(title) ? title : name, layout, look, sources, () => selected(sources, look));
    } else board.widgets.push(untranslated(name || 'Untitled', layout, PAGES[type] ?? `Opsvorn has nothing like its tile "${type || 'unknown'}"`, []));
  }
  const zone = str(obj(filter.managementZone).name).trim();
  if (zone) board.todos.add(`Dynatrace showed only the management zone "${zone}" on this dashboard; narrow it down with a tag, for example with a variable`);
  addDashboard(b, {
    title: str(meta.name).trim() || 'Dynatrace dashboard',
    description: str(meta.description).trim() || undefined,
    tags: texts(meta.tags),
    defaultRange: board.chosenRange(rangeSeconds(str(filter.timeframe))),
    widgets: board.widgets,
    todos: board.todos,
    from,
  });
}
