import { type TemplateVariable, type WidgetColor, type WidgetLayout, type WidgetType } from '../../shared/dashboards';
import {
  clamp, ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, list, num, parseDocuments, str,
} from './common';
import { convertGrafanaAlerts, type GrafanaRule, legacyAlert, readGrafanaRules } from './grafana-alerts';
import { CALCS, datasourceName, datasourceType, interpolate, languageOf, macro, obj, replaceVariables } from './grafana-query';
import { fromV2 } from './grafana-v2';
import { FIELDS, logSearch, translateLogNode } from './logql';
import { convertRules, findRules, type PromRule, type Recorded, recordedBy, withRecorded } from './prometheus';
import { hasVariable, type LabelFilter, markVariable, type Matcher, type Node, parseLogQL, parsePromQL, Untranslatable, walk } from './promparse';
import { alternatives, metricName, translateNode } from './promql';
import { addDashboard, isGrouped, note, queryValue, type Shown, table, timeseries, toplist, untranslated, type WidgetDraft } from './widgets';

type Json = Record<string, unknown>;

// ---------------------------------------------------------------- units, colours, calculations

const UNITS: Record<string, string> = {
  percent: 'percent', percentunit: 'fraction',
  ns: 'nanosecond', 'µs': 'microsecond', us: 'microsecond', ms: 'millisecond', s: 'second', m: 'minute', h: 'hour', d: 'day',
  dtdurations: 'second', dtdurationms: 'millisecond', dthms: 'second', clocks: 'second', clockms: 'millisecond',
  bytes: 'byte', decbytes: 'byte', kbytes: 'kibibyte', deckbytes: 'kibibyte', mbytes: 'mebibyte', decmbytes: 'mebibyte',
  gbytes: 'gibibyte', decgbytes: 'gibibyte', tbytes: 'tebibyte', dectbytes: 'tebibyte', bits: 'bit', decbits: 'bit',
  Bps: 'byte/second', binBps: 'byte/second', KBs: 'kibibyte/second', KiBs: 'kibibyte/second', MBs: 'mebibyte/second', MiBs: 'mebibyte/second',
  GBs: 'gibibyte/second', GiBs: 'gibibyte/second', bps: 'bit/second', binbps: 'bit/second',
  pps: 'packet/second', reqps: 'request/second', rps: 'read/second', wps: 'write/second', ops: 'operation/second', iops: 'operation/second',
  mps: 'message/second', cps: 'count/second', eps: 'event/second', currencyUSD: 'USD', celsius: '°C', fahrenheit: '°F', watt: 'W', hertz: 'Hz', volt: 'V', amp: 'A', rotrpm: 'rpm',
};

export function unitOf(raw: unknown): string | undefined {
  const u = str(raw);
  return UNITS[u] ?? (u.startsWith('suffix:') ? u.slice(7).trim().slice(0, 50) || undefined : undefined);
}

const NAMED: Record<string, WidgetColor> = { red: 'red', orange: 'amber', yellow: 'amber', green: 'green', blue: 'blue', purple: 'blue' };

/** Grafana colours are names ("semi-dark-red"), hex or rgba. */
export function colorOf(raw: unknown): WidgetColor | null {
  const c = str(raw).toLowerCase();
  const name = /red|orange|yellow|green|blue|purple/.exec(c)?.[0];
  if (name) return NAMED[name]!;
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/.exec(c);
  const rgb = hex ? hex.slice(1).map((x) => parseInt(x, 16)) : (/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(c)?.slice(1).map(Number) ?? null);
  if (!rgb) return null;
  const [r, g, b] = rgb as [number, number, number];
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  if (span < 30) return 'gray';
  const sector = max === r ? ((g - b) / span + 6) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4;
  const hue = sector * 60;
  return hue < 16 || hue >= 330 ? 'red' : hue < 70 ? 'amber' : hue < 170 ? 'green' : 'blue';
}

interface Step {
  value: number | null;
  color: WidgetColor | null;
}

/** Threshold steps in rising order; the first has no value and colours everything below the second. */
function thresholdSteps(p: Json): Step[] {
  const defaults = obj(obj(p.fieldConfig).defaults);
  const th = obj(defaults.thresholds);
  if (Array.isArray(th.steps)) {
    const lo = num(defaults.min) ?? 0;
    const hi = num(defaults.max) ?? 100;
    const scale = (v: number) => (str(th.mode) === 'percentage' ? lo + ((hi - lo) * v) / 100 : v);
    return list(th.steps).map((s, i) => ({ value: i === 0 || num(s.value) === undefined ? null : scale(num(s.value)!), color: colorOf(s.color) }));
  }
  if (typeof p.thresholds === 'string' && p.thresholds.trim()) {
    const colors = Array.isArray(p.colors) ? p.colors : [];
    return [{ value: null, color: colorOf(colors[0]) }, ...p.thresholds.split(',').map((t, i) => ({ value: num(t) ?? null, color: colorOf(colors[i + 1]) }))];
  }
  return [];
}

function conditionalFormats(p: Json) {
  const defaults = obj(obj(p.fieldConfig).defaults);
  const mode = str(obj(defaults.color).mode);
  if (str(obj(p.options).colorMode) === 'none' || (mode && mode !== 'thresholds')) return undefined;
  if (str(p.type) === 'singlestat' && p.colorValue !== true && p.colorBackground !== true) return undefined;
  const steps = thresholdSteps(p);
  const real = steps.filter((s) => s.value !== null);
  if (!real.length) return undefined;
  const out = [...real].reverse().flatMap((s) => (s.color ? [{ comparator: '>=', value: s.value!, color: s.color }] : []));
  const base = steps[0]?.value === null ? steps[0].color : null;
  if (base) out.push({ comparator: '<', value: real[0]!.value!, color: base });
  return out.slice(0, 10);
}

function markers(p: Json) {
  const custom = obj(obj(obj(p.fieldConfig).defaults).custom);
  if (Array.isArray(p.thresholds)) {
    return list(p.thresholds)
      .filter((t) => num(t.value) !== undefined)
      .map((t) => ({ value: num(t.value)!, color: ({ critical: 'red', warning: 'amber', ok: 'green' } as Record<string, WidgetColor>)[str(t.colorMode)] ?? 'red' }));
  }
  if (!/line|dashed/.test(str(obj(custom.thresholdsStyle).mode))) return [];
  return thresholdSteps(p).flatMap((s) => (s.value === null ? [] : [{ value: s.value, color: s.color ?? 'gray' }]));
}

// ---------------------------------------------------------------- one dashboard

interface Variable {
  name: string;
  kind: 'filter' | 'interval' | 'constant' | 'datasource';
  value: string;
  several: boolean;
  tag?: string;
  metric?: string;
  source: 'metrics' | 'logs';
}

const DURATION = /^\d+(\.\d+)?(ms|[smhdwy])$/;
const PANELS: Record<string, WidgetType> = {
  timeseries: 'timeseries', graph: 'timeseries', trend: 'timeseries', 'state-timeline': 'timeseries', 'status-history': 'timeseries', heatmap: 'timeseries', histogram: 'timeseries',
  stat: 'query_value', singlestat: 'query_value', gauge: 'query_value', 'grafana-singlestat-panel': 'query_value',
  bargauge: 'toplist', piechart: 'toplist', 'grafana-piechart-panel': 'toplist', barchart: 'toplist',
  table: 'table', 'table-old': 'table', logs: 'log_stream', alertlist: 'alert_list', text: 'note',
};

const grid = (p: Json) => {
  const g = obj(p.gridPos);
  return { x: clamp(num(g.x) ?? 0, 0, 23), y: num(g.y) ?? 0, w: clamp(num(g.w) ?? 12, 1, 24), h: Math.max(1, num(g.h) ?? 8) };
};

/** Grafana's rows are 38 px high, Opsvorn's 56 px; its 24 columns become 12. */
export function place(panels: Json[]): Array<{ panel: Json; layout: WidgetLayout }> {
  const items = panels.map((panel) => ({ panel, g: grid(panel) })).sort((a, b) => a.g.y - b.g.y || a.g.x - b.g.x);
  const top = items[0]?.g.y ?? 0;
  return items.map(({ panel, g }) => ({ panel, layout: { x: g.x / 2, y: ((g.y - top) * 38) / 56, w: g.w / 2, h: (g.h * 38) / 56 } }));
}

interface Section {
  title?: string;
  panels: Json[];
}

/** Panels by row; those above the first row belong to none. */
export function sections(d: Json): Section[] {
  if (Array.isArray(d.rows) && !Array.isArray(d.panels)) {
    return list(d.rows).map((r) => {
      let x = 0;
      let y = 0;
      const h = Math.max(3, Math.round((num(str(r.height).replace('px', '')) ?? 250) / 38));
      const panels = list(r.panels).map((p) => {
        const w = clamp((num(p.span) ?? 12) * 2, 2, 24);
        if (x + w > 24) [x, y] = [0, y + h];
        const placed = { ...p, gridPos: { x, y, w, h } };
        x += w;
        return placed;
      });
      return { title: r.showTitle === true || r.collapse === true ? str(r.title) || 'Row' : undefined, panels };
    });
  }
  const out: Section[] = [{ panels: [] }];
  for (const p of list(d.panels).sort((a, b) => grid(a).y - grid(b).y || grid(a).x - grid(b).x)) {
    if (str(p.type) !== 'row') out[out.length - 1]!.panels.push(p);
    else out.push({ title: str(p.title) || 'Row', panels: list(p.panels) });
  }
  return out;
}

export const panelsOf = (d: Json): Json[] => sections(d).flatMap((s) => s.panels);

const matchersOf = (node: Node): Array<Pick<Matcher, 'label' | 'value'> & { op: string }> => {
  const out: Array<Pick<Matcher, 'label' | 'value'> & { op: string }> = [];
  const read = (f: LabelFilter): void => (f.f === 'cmp' ? void out.push(f) : f.items.forEach(read));
  walk(node, (n) => {
    if (n.t === 'sel' || n.t === 'logs') out.push(...n.matchers);
    if (n.t === 'logs') for (const s of n.stages) if (s.s === 'label') read(s.filter);
  });
  return out;
};

export class GrafanaDashboard {
  readonly todos = new Set<string>();
  readonly title: string;
  private vars = new Map<string, Variable>();
  private inputs = new Map<string, string>();

  constructor(
    readonly d: Json,
    private readonly opts: ImportOptions,
    private readonly recorded: Recorded,
  ) {
    this.title = str(d.title) || 'Grafana dashboard';
    for (const i of list(d.__inputs)) this.inputs.set(str(i.name), str(i.type) === 'constant' ? str(i.value) : str(i.pluginId));
    const taken = new Set<string>();
    for (const v of list(obj(d.templating).list)) this.readVariable(v, taken);
  }

  // -------------------------------------------------------------- variables

  private readVariable(v: Json, taken: Set<string>) {
    const raw = str(v.name);
    const type = str(v.type) || 'query';
    if (!raw) return;
    if (type === 'adhoc') return void this.todos.add('Ad hoc filters were left out: edit the variables of the dashboard to filter by more tags');
    const current = obj(v.current).value;
    const values = (Array.isArray(current) ? current : [current]).map(str).filter(Boolean);
    const several = values.length !== 1 || values[0] === '$__all';
    const query = isObject(v.query) ? v.query : {};
    const text = typeof v.query === 'string' ? v.query : str(query.query) || str(query.expr) || str(v.definition);
    const options = text.split(',').map((x) => x.trim());
    const kind = type === 'datasource' ? 'datasource' : type === 'constant' ? 'constant' : type === 'interval' || (type === 'custom' && options.every((o) => DURATION.test(o) || o === 'auto')) ? 'interval' : 'filter';
    let name = raw.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '').slice(0, 28) || 'var';
    for (let i = 2; taken.has(name); i++) name = `${name.replace(/\d+$/, '')}${i}`;
    taken.add(name);
    const out: Variable = { name, kind, value: several ? '' : values[0]!, several, source: 'metrics' };
    if (kind === 'constant') out.value = this.inputs.get(/^\$\{(\w+)\}$/.exec(text)?.[1] ?? '') ?? (text || out.value);
    else if (kind === 'datasource') out.value = text;
    else if (kind === 'filter') {
      const call = /^\s*label_values\s*\(\s*(?:([\s\S]+),)?\s*"?([\w.]+)"?\s*\)\s*$/.exec(text);
      if (call) {
        out.tag = call[2];
        const metric = /^\s*([A-Za-z_:][\w:]*)/.exec(call[1] ?? '')?.[1];
        if (metric) out.metric = metric;
      } else if (str(query.label)) {
        out.tag = FIELDS[str(query.label)] ?? str(query.label);
        out.source = 'logs';
      }
      if (this.inputs.size && type === 'query') Object.assign(out, { value: '', several: true });
    }
    this.vars.set(raw, out);
  }

  /** Fills in intervals and constants, and marks variables in strings so that they survive parsing. */
  interpolate(text: string): string {
    return interpolate(text, (name, inString) => macro(name) ?? this.valueOf(name, inString));
  }

  private valueOf(name: string, inString: boolean): string | null {
    const v = this.vars.get(name);
    if (!v) return this.inputs.get(name) ?? null;
    if (v.kind === 'interval') return DURATION.test(v.value) ? v.value : '5m';
    if (v.kind === 'constant') return v.value;
    if (v.kind === 'datasource') return '';
    if (inString) return markVariable(v.name);
    if (v.several || !v.value) throw new Untranslatable(`it uses the variable $${name} for something other than a label filter`);
    this.todos.add(`$${name} was replaced by its current value, ${v.value}, where it isn't a label filter`);
    return v.value;
  }

  /** `$node`, `${node}` and `[[node]]` in titles and texts. */
  private words(text: string): string {
    return replaceVariables(text, (name) => {
      const v = this.vars.get(name);
      return !v ? null : v.kind === 'filter' ? `$${v.name}` : v.kind === 'datasource' ? '' : v.value;
    });
  }

  /** What a variable filters, read from the first query that uses it. */
  private learn(node: Node, source: 'metrics' | 'logs') {
    for (const m of matchersOf(node)) {
      if (!hasVariable(m.value)) continue;
      for (const v of this.vars.values()) {
        if (v.kind !== 'filter' || v.tag || !m.value.includes(markVariable(v.name))) continue;
        v.tag = source === 'logs' ? (FIELDS[m.label] ?? m.label) : m.label;
        v.source = source;
      }
    }
  }

  private variables(): TemplateVariable[] {
    return [...this.vars.values()].flatMap((v) => {
      if (v.kind !== 'filter' || !v.tag) return [];
      let metric: string | undefined;
      try {
        metric = v.metric && v.source === 'metrics' ? metricName(v.metric) : undefined;
      } catch {
        metric = undefined;
      }
      return [{ name: v.name, tag: v.tag, source: v.source, metric, default: v.several || !v.value ? '*' : v.value }];
    });
  }

  // -------------------------------------------------------------- queries

  /** The type of a data source, '' when the dashboard doesn't say. */
  private sourceType(ds: unknown): string {
    const ref = isObject(ds) ? str(ds.uid) : str(ds);
    const name = datasourceName(ref);
    const known = datasourceType(ds) || (name && (this.inputs.get(name) || this.vars.get(name)?.value));
    if (known) return known;
    return /^(__expr__|-- Dashboard --)$/.test(ref) ? ref : /loki/i.test(ref) ? 'loki' : '';
  }

  private legend(format: string): { labels: string[]; text?: string } {
    if (!format || format === '__auto') return { labels: [] };
    const labels = [...format.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]!);
    const text = this.words(format.replace(/\{\{[^}]*\}\}/g, ' '))
      .replace(/\$\w+/g, ' ')
      .replace(/^[\s\-–:,|/()[\]{}=@]+|[\s\-–:,|/([{=@]+$/g, '')
      .replace(/\(\s*\)|\[\s*\]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return { labels: labels.filter((l) => l !== '__name__'), text: /[a-z]/i.test(text) ? text.slice(0, 100) : undefined };
  }

  /** What a target shows. `single`: the panel shows one number, so plain series aren't split up. */
  target(t: Json, panel: Json, mode: { single?: boolean; hints?: string[] }): Shown[] {
    const expr = str(t.expr);
    const type = this.sourceType(t.datasource ?? panel.datasource);
    if (type === '__expr__') return this.expression(t, panel, mode);
    const text = this.interpolate(expr);
    const language = languageOf(type, text);
    if (!text.trim()) return [];
    const legend = this.legend(str(t.legendFormat));
    const hints = [...new Set([...legend.labels, ...(mode.hints ?? [])])];
    const alias = legend.text;
    if (language === 'logql') {
      const node = parseLogQL(text);
      this.learn(node, 'logs');
      if (node.t === 'logs') throw new Untranslatable('it lists log lines, which only a logs panel shows');
      const r = translateLogNode(node, { hints, todos: this.todos });
      if (r.perSecond) this.todos.add('Charts of logs count the lines per interval, not per second');
      const { limit, order } = r.queries[0]!;
      return [{ queries: r.queries.map(({ query, groupBy, measure }) => ({ source: 'logs', query, groupBy, measure })), formula: r.formula, alias, limit, order }];
    }
    const node = parsePromQL(text);
    this.learn(node, 'metrics');
    return alternatives(node).map((n) => {
      const r = withRecorded(n, this.recorded, this.todos, (x, todos) =>
        translateNode(x, { hints: hints.length ? hints : undefined, single: mode.single && !legend.labels.length, scraped: this.opts.metricsFrom === 'scrape', todos }),
      );
      return { queries: [{ source: 'metrics', query: r.text }], alias, reduce: r.reduce };
    });
  }

  private expression(t: Json, panel: Json, mode: { single?: boolean; hints?: string[] }): Shown[] {
    const byRef = (ref: string): Shown => {
      const other = list(panel.targets).find((x) => str(x.refId) === ref);
      const shown = other && other !== t ? this.target(other, panel, mode) : [];
      if (shown.length !== 1) throw new Untranslatable(`its expression uses the query ${ref}, which gives several results`);
      return shown[0]!;
    };
    const type = str(t.type);
    const text = str(t.expression);
    if (type === 'reduce' || type === 'resample') return [{ ...byRef(text.replace(/^\$/, '')), reduce: CALCS[str(t.reducer).toLowerCase()] }];
    if (type !== 'math') throw new Untranslatable(`"${type || 'this'}" expressions have no equivalent`);
    const queries: Shown['queries'] = [];
    const names = new Map<string, string>();
    const formula = text.replace(/\$\{?(\w+)\}?/g, (_all, ref: string) => {
      if (!names.has(ref)) {
        const s = byRef(ref);
        const base = queries.length;
        queries.push(...s.queries);
        const own = (s.formula ?? 'a').replace(/\b[a-z]\b/g, (c) => String.fromCharCode(c.charCodeAt(0) + base));
        names.set(ref, s.formula ? `(${own})` : own);
      }
      return names.get(ref)!;
    });
    return [{ queries, formula, alias: this.legend(str(t.alias)).text }];
  }

  /** The queries of a panel; those that can't be converted are left out unless none can. */
  private shown(p: Json, title: string, mode: { single?: boolean; hints?: string[] }): Array<Shown & { ref: string }> {
    const targets = list(p.targets).filter((t) => t.hide !== true);
    if (!targets.length) throw new Untranslatable('it has no queries');
    const out: Array<Shown & { ref: string }> = [];
    const problems: Array<{ reason: string; query: string }> = [];
    for (const t of targets) {
      try {
        out.push(...this.target(t, p, mode).map((s) => ({ ...s, ref: str(t.refId) })));
      } catch (err) {
        if (!(err instanceof Untranslatable)) throw err;
        problems.push({ reason: err.message, query: str(t.expr) });
      }
    }
    if (!out.length) throw new Untranslatable(problems[0]?.reason ?? 'its queries are empty');
    for (const { reason, query } of problems) this.todos.add(`"${title}" lacks a query because ${reason}: ${query.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    return out;
  }

  // -------------------------------------------------------------- panels

  /** Columns that a table renames, by the label or `Value #A` they rename. */
  private renames(p: Json): Map<string, string> {
    const out = new Map<string, string>();
    for (const t of list(p.transformations)) if (str(t.id) === 'organize') for (const [k, v] of Object.entries(obj(obj(t.options).renameByName))) if (str(v)) out.set(k, str(v));
    for (const s of list(p.styles)) if (str(s.alias)) out.set(str(s.pattern), str(s.alias));
    for (const o of list(obj(p.fieldConfig).overrides)) {
      const name = list(o.properties).find((x) => str(x.id) === 'displayName');
      if (name && str(obj(o.matcher).id) === 'byName') out.set(str(obj(o.matcher).options), str(name.value));
    }
    return out;
  }

  private notes(p: Json) {
    const known = new Set(['organize', 'merge', 'sortBy', 'joinByField', 'seriesToColumns', 'labelsToFields', 'filterFieldsByName', 'limit', 'reduce']);
    const odd = list(p.transformations).filter((t) => t.disabled !== true && !known.has(str(t.id))).map((t) => str(t.id));
    if (odd.length) this.todos.add(`Transformations were left out: ${[...new Set(odd)].join(', ')}`);
    if (str(p.repeat)) this.todos.add(`Panels repeated for each value of $${str(p.repeat)} show the values together`);
    if (list(obj(obj(p.fieldConfig).defaults).mappings).length) this.todos.add('Texts for values (such as 1 = Up) were left out');
    if (str(p.timeShift) || str(p.timeFrom)) this.todos.add('Time ranges of single panels were left out: every widget follows the dashboard');
  }

  private convert(p: Json, title: string, layout: WidgetLayout): WidgetDraft[] {
    const type = str(p.type);
    const kind = PANELS[type];
    const defaults = obj(obj(p.fieldConfig).defaults);
    const options = obj(p.options);
    if (type === 'text') return [note(title, layout, this.words(plainText(str(options.content ?? p.content), str(options.mode ?? p.mode))))];
    if (type === 'alertlist') return [{ type: 'alert_list', title, layout, options: { status: 'open', limit: clamp(num(options.maxItems ?? p.limit) ?? 25, 1, 100) } }];
    if (!kind) throw new Untranslatable(p.libraryPanel ? 'it is a library panel: open it in Grafana, choose "Unlink", and export the dashboard again' : `${type ? `"${type}" panels have` : 'this panel has'} no equivalent`);
    this.notes(p);
    const unit = unitOf(defaults.unit ?? list(p.yaxes)[0]?.format ?? p.format);
    const calc = str(list([obj(options.reduceOptions)])[0]?.calcs && (obj(options.reduceOptions).calcs as unknown[])[0]) || str(p.valueName);
    const reducer = CALCS[calc.toLowerCase()] ?? 'last';
    // Panels that show a label, such as a version, instead of its value.
    const named = kind === 'query_value' && (calc === 'name' || options.textMode === 'name') && list(p.targets).some((t) => this.legend(str(t.legendFormat)).labels.length > 0);
    if (calc && !named && !CALCS[calc.toLowerCase()]) this.todos.add(`Panels that showed "${calc}" show the last value`);

    if (type === 'logs') {
      const queries = list(p.targets).filter((t) => t.hide !== true && str(t.expr).trim());
      if (!queries.length) throw new Untranslatable('it has no log query');
      return queries.map((t, i) => {
        const text = this.interpolate(str(t.expr));
        if (languageOf(this.sourceType(t.datasource ?? p.datasource), text) !== 'logql') throw new Untranslatable('it shows metrics as text');
        const node = parseLogQL(text);
        this.learn(node, 'logs');
        if (node.t !== 'logs') throw new Untranslatable('its query returns numbers');
        const h = Math.max(4, Math.floor(layout.h / queries.length));
        return { type: 'log_stream', title, layout: { ...layout, y: layout.y + i * h, h }, options: { query: logSearch(node, this.todos), columns: [], limit: 100 } };
      });
    }

    if (kind === 'timeseries') {
      const custom = obj(defaults.custom);
      const stacked = ['normal', 'percent'].includes(str(obj(custom.stacking).mode)) || p.stack === true;
      const fill = num(custom.fillOpacity) ?? (num(p.fill) ?? 0) * 10;
      const bars = str(custom.drawStyle) === 'bars' || p.bars === true;
      let shown: Shown[] = this.shown(p, title, {});
      if (type === 'heatmap' || type === 'histogram') shown = this.percentiles(shown, p);
      else if (type === 'state-timeline' || type === 'status-history') this.todos.add('State timelines became line charts');
      const legend = obj(options.legend);
      const hidden = legend.showLegend === false || str(legend.displayMode) === 'hidden' || obj(p.legend).show === false;
      const axis = list(p.yaxes)[0] ?? {};
      const [yMin, yMax] = [num(defaults.min) ?? num(axis.min), num(defaults.max) ?? num(axis.max)];
      const usable = yMin === undefined || yMax === undefined || yMin < yMax;
      return [
        timeseries(title, layout, shown, {
          display: bars ? 'bars' : stacked || fill >= 20 ? 'area' : 'line',
          stacked,
          yMin: usable ? yMin : undefined,
          yMax: usable ? yMax : undefined,
          unit,
          legend: hidden ? 'hidden' : str(legend.placement) === 'bottom' ? 'bottom' : 'auto',
          markers: markers(p).slice(0, 10),
        }, this.todos),
      ];
    }

    if (kind === 'table') {
      const names = this.renames(p);
      const hints = [...names.keys()].filter((k) => /^[a-z_]\w*$/i.test(k) && !/^(Time|Value|Field|Metric)$/i.test(k));
      const shown = this.shown(p, title, { hints }).map((s) => ({ ...s, alias: names.get(`Value #${s.ref}`) ?? names.get('Value') ?? s.alias }));
      return [table(title, layout, shown, reducer, unit, this.todos)];
    }

    const shown = this.shown(p, title, { single: kind === 'query_value' && !named });
    if (kind === 'toplist') return [toplist(title, layout, shown, reducer, unit, this.todos)];
    const many = named || shown.some((s) => isGrouped(s) && !this.pinned(p));
    if (many || shown.length * 2 > Math.max(2, layout.w)) return [toplist(title, { ...layout, w: Math.max(3, layout.w), h: Math.max(4, layout.h) }, shown, reducer, unit, this.todos)];
    const decimals = num(defaults.decimals ?? p.decimals);
    const style = { unit, precision: decimals === undefined ? undefined : clamp(Math.round(decimals), 0, 6), conditionalFormats: conditionalFormats(p) };
    const sparkline = type === 'stat' ? str(options.graphMode) !== 'none' : obj(p.sparkline).show === true;
    const w = layout.w / shown.length;
    return shown.map((s, i) => {
      const name = shown.length > 1 && s.alias ? (title ? `${title}: ${s.alias}` : s.alias) : title || s.alias || '';
      const draft = queryValue(name, { ...layout, x: layout.x + i * w, w }, s, reducer, style, this.todos);
      return { ...draft, options: { ...draft.options, sparkline } };
    });
  }

  /** Whether a panel's grouping labels are all fixed by its filters, so that it shows one series. */
  private pinned(p: Json): boolean {
    return list(p.targets).every((t) => {
      try {
        const node = parsePromQL(this.interpolate(str(t.expr)));
        const fixed = new Set(matchersOf(node).filter((m) => m.op === '=').map((m) => m.label));
        let by: string[] = [];
        walk(node, (n) => {
          if (n.t === 'agg' && n.by) by = [...by, ...n.by];
        });
        return by.length > 0 && by.every((l) => fixed.has(l)) && !this.legend(str(t.legendFormat)).labels.some((l) => !fixed.has(l));
      } catch {
        return false;
      }
    });
  }

  /** A heatmap of histogram buckets as its median, 95th and 99th percentile. */
  private percentiles(shown: Shown[], p: Json): Shown[] {
    const first = list(p.targets).find((t) => t.hide !== true && str(t.expr));
    if (!first || !/\ble\b/.test(str(first.expr))) return shown;
    this.todos.add('Heatmaps became charts of the 50th, 95th and 99th percentile');
    return [0.5, 0.95, 0.99].flatMap((q) => this.target({ ...first, legendFormat: `p${q * 100}`, expr: `histogram_quantile(${q}, ${str(first.expr)})` }, p, {}));
  }

  private draft(p: Json, layout: WidgetLayout): WidgetDraft[] {
    const label = str(obj(obj(p.fieldConfig).defaults).displayName);
    const title = this.words(str(p.title)).trim() || (label.includes('${__') ? '' : this.words(label).trim());
    try {
      return this.convert(p, title, layout);
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      this.todos.add(`"${title || str(p.type) || 'A panel'}" wasn't imported because ${err.message}`);
      return [untranslated(title, layout, err.message, list(p.targets).map((t) => str(t.expr ?? t.rawSql ?? t.query ?? t.expression)))];
    }
  }

  run(b: ImportBuilder) {
    const { d } = this;
    const widgets: WidgetDraft[] = [];
    sections(d).forEach((s, i) => {
      if (!s.panels.length) return;
      const drafts = place(s.panels).flatMap(({ panel, layout }) => this.draft(panel, layout));
      if (s.title === undefined) widgets.push(...drafts.map((w) => ({ ...w, layout: { ...w.layout, y: w.layout.y + i * 1000 } })));
      else widgets.push({ type: 'group', title: this.words(s.title), layout: { x: 0, y: i * 1000, w: 12, h: 3 }, options: { color: 'none' }, children: drafts });
    });
    const extra = list(obj(d.annotations).list).filter((a) => Number(a.builtIn) !== 1 && a.enable !== false);
    if (extra.length) this.todos.add('Annotation queries were left out: Opsvorn shows deployments and events on its charts by itself');
    const from = /^now-(\d+[mhdw])$/.exec(str(obj(d.time).from))?.[1];
    if (!widgets.length) return b.skip('The dashboard has no panels', this.title, 'Dashboard');
    addDashboard(b, {
      title: this.title,
      description: str(d.description) || undefined,
      tags: Array.isArray(d.tags) ? d.tags.map(str) : undefined,
      defaultRange: from && /^now$/.test(str(obj(d.time).to) || 'now') ? from : undefined,
      variables: this.variables(),
      widgets,
      todos: this.todos,
      from: `grafana:${str(d.uid) || this.title}`,
    });
  }
}

/** Markdown from a text panel, which may hold HTML. */
export function plainText(text: string, mode: string): string {
  if (mode === 'code') return `\`\`\`\n${text}\n\`\`\``;
  return text
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_all, n: string, t: string) => `\n${'#'.repeat(Number(n))} ${t.trim()}\n`)
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, t: string) => `[${t.replace(/<[^>]+>/g, '').trim() || href}](${href})`)
    .replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/ul|\/ol)\b[^>]*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------- files

interface Found {
  dashboards: Json[];
  alerts: GrafanaRule[];
  rules: PromRule[];
}

function collect(b: ImportBuilder, doc: unknown, file: string, out: Found): void {
  if (Array.isArray(doc)) {
    if (doc.length && doc.every((d) => isObject(d) && d.type === 'dash-db')) return b.skip('This is a list of dashboards without their content: export each one, or fetch it from /api/dashboards/uid/<uid>', file);
    return doc.forEach((d) => collect(b, d, file, out));
  }
  if (!isObject(doc)) return;
  if (isObject(doc.dashboard)) return collect(b, doc.dashboard, file, out);
  if (isObject(doc.elements) && isObject(doc.layout)) return void out.dashboards.push(fromV2(doc));
  if (isObject(doc.spec) && /dashboard/i.test(str(doc.kind))) {
    const name = str(obj(doc.metadata).name);
    const spec: Json = typeof doc.spec.json === 'string' ? obj(JSON.parse(doc.spec.json)) : doc.spec;
    return collect(b, { uid: name || undefined, ...spec }, file, out);
  }
  if (Array.isArray(doc.panels) || Array.isArray(doc.rows)) return void out.dashboards.push(doc);
  if (Array.isArray(doc.contactPoints) || Array.isArray(doc.policies) || Array.isArray(doc.muteTimes)) {
    return b.skip('Contact points, notification policies and mute timings are not converted: create notification channels and escalation policies, and map contact points to channels when you import the alert rules', file);
  }
  const alerts = readGrafanaRules(doc);
  if (alerts.length) {
    out.alerts.push(...alerts);
    return;
  }
  findRules(b, doc, file, out.rules);
}

/** Grafana dashboards and alert rules, from exports, provisioning files or the HTTP API. */
export function importGrafana(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('grafana', 'grafana-import');
  const found: Found = { dashboards: [], alerts: [], rules: [] };
  const size = () => found.dashboards.length + found.alerts.length + found.rules.length + b.skipped.length;
  for (const file of files) {
    const before = size();
    try {
      for (const doc of parseDocuments(file.text)) collect(b, doc, file.name ?? 'the file', found);
    } catch (err) {
      b.skip(`The file can't be read as JSON or YAML: ${(err as Error).message}`, file.name);
    }
    if (size() === before) b.skip('No dashboards or alert rules were found in this file', file.name);
  }
  const recorded = recordedBy(found.rules);
  for (const d of found.dashboards) {
    const dashboard = new GrafanaDashboard(d, opts, recorded);
    dashboard.run(b);
    for (const p of panelsOf(d)) if (isObject(p.alert)) found.alerts.push(legacyAlert(p, dashboard));
  }
  convertGrafanaAlerts(b, found.alerts, recorded, opts);
  convertRules(b, found.rules, opts);
  return b.result();
}
