// Splunk dashboards, written as Simple XML or in Dashboard Studio (JSON). Both become one list of panels,
// each with a search that spl.ts translates. Inputs become variables where they fill in the value of a field.
import type { TemplateVariable, WidgetColor, WidgetLayout } from '../../shared/dashboards';
import { parseXml, type XmlNode } from '../../telemetry/devtools/junit';
import type { ImportBuilder } from './common';
import { isObject, list, num, str } from './common';
import { colorOf, plainText, unitOf } from './grafana';
import { obj } from './grafana-query';
import { markVariable, Untranslatable } from './promparse';
import { durationText } from './promql';
import { conditionText } from './columns';
import { continueSpl, fieldNeeds, type SplResult, translateSpl } from './spl';
import type { Settings, SplunkContext } from './splunk';
import { splRange } from './splparse';
import { addDashboard, drawResult, type Look, note, untranslated, variableField, variableName, type WidgetDraft } from './widgets';

type Json = Record<string, unknown>;

export interface SplunkView {
  name: string;
  title?: string;
  data: string | Json;
  from: string;
}

type Kind = Look['kind'];

/** What a panel shows and how, whichever format it comes from. */
interface Search {
  text: string;
  /** Searches that this one continues, from the first to the last. */
  base: string[];
  earliest?: string;
  latest?: string;
}

/** An input of the dashboard, or a value that the dashboard sets itself. */
interface Token {
  value: string;
  /** Free text; other inputs offer values. */
  text?: boolean;
  /** Written around the value and around each one of several. */
  wrap: [string, string];
  /** Can stand for any value of a field, unlike a piece of a search or a value set by the dashboard. */
  variable: boolean;
}

const ROW_PX = 56;
const FIELD_VALUE = /(?:^|[\s(,|])[\w.:{}@-]+\s*!?=\s*"?$|\bIN\s*\((?:[^()]*,)?\s*"?$/i;
const VALUE_ENDS = /^"?(?=[\s),|\]]|$)/;
const PLAIN_VALUE = /^[^\s"=|()$]+$/;

const kid = (n: XmlNode, name: string) => n.children.find((c) => c.name === name);
const kids = (n: XmlNode, name: string) => n.children.filter((c) => c.name === name);
const said = (n: XmlNode, name: string) => kid(n, name)?.text.trim() ?? '';
const truthy = (v: unknown) => v === true || /^(1|true|yes)$/i.test(str(v));
const deep = (n: XmlNode, name: string): XmlNode[] => n.children.flatMap((c) => (c.name === name ? [c] : deep(c, name)));

class Board {
  readonly widgets: WidgetDraft[] = [];
  readonly todos = new Set<string>();
  range?: string;
  private readonly tokens = new Map<string, Token>();
  private readonly times = new Set<string>();
  private readonly variables = new Map<string, TemplateVariable>();
  private readonly fixed = new Set<string>();
  private readonly ranges = new Map<string, number>();
  private searches = 0;
  private readonly uses: SplResult['uses'] = { splunk: new Set(), attributes: new Set() };

  constructor(private readonly ctx: SplunkContext) {}

  // -------------------------------------------------------------- inputs

  setTime(token: string, earliest: string, latest: string): void {
    if (token) this.times.add(token);
    const seconds = splRange(earliest, latest || 'now');
    if (seconds && !this.range) this.range = durationText(Math.min(400 * 86_400, Math.max(60, seconds)));
  }

  setToken(name: string, token: Partial<Token>): void {
    this.tokens.set(name, { value: '', wrap: ['', ''], variable: false, ...token });
  }

  setInput(name: string, values: string[], choices: string[], text: boolean, wrap: { all: [string, string]; each: [string, string]; delimiter: string }): void {
    const chosen = values.length ? values : text ? ['*'] : choices.slice(0, 1);
    const [first = '*'] = chosen;
    this.tokens.set(name, {
      text,
      value: chosen.length > 1 ? chosen.map((v) => wrap.each[0] + v + wrap.each[1]).join(wrap.delimiter) : first,
      wrap: chosen.length > 1 ? wrap.all : [wrap.all[0] + wrap.each[0], wrap.each[1] + wrap.all[1]],
      variable: [...choices, first].every((v) => PLAIN_VALUE.test(v)),
    });
    if (chosen.length > 1) this.several.set(name, [wrap.all[0] + wrap.each[0], wrap.each[1] + wrap.all[1]]);
  }

  /** How one value is written, for inputs that start with several. */
  private readonly several = new Map<string, [string, string]>();

  isSet(name: string): boolean {
    return this.tokens.has(name.replace(/^form\./, '')) || this.times.has(name.split('.')[0]!);
  }

  /** A text with its tokens filled in: with a variable where one can stand, otherwise with the value that the input starts with. */
  private fill(text: string, variables: boolean, used: Set<string>): string {
    const source = text.replace(/\b(?:earliest|latest)\s*=\s*"?\$([\w.-]+)\$"?/gi, (all, name: string) => (this.times.has(name.split('.')[0]!) ? '' : all));
    let out = '';
    let at = 0;
    for (const m of source.matchAll(/\$\$|\$([\w.:-]+)(?:\|(\w+))?\$/g)) {
      out += source.slice(at, m.index);
      at = m.index + m[0].length;
      if (!m[1]) {
        out += '$';
        continue;
      }
      const name = m[1].replace(/^form\./, '');
      const token = this.tokens.get(name);
      if (!token) {
        throw new Untranslatable(this.times.has(name.split('.')[0]!) ? 'it calculates with the chosen time range' : `the dashboard sets $${m[1]}$ only while someone uses it`);
      }
      const quote = m[2] === 's' ? '"' : '';
      const rest = source.slice(at);
      const [before, after] = this.several.get(name) ?? token.wrap;
      if (variables && token.variable) {
        if (FIELD_VALUE.test(out + quote + before) && VALUE_ENDS.test(after + quote + rest)) {
          out += quote + before + markVariable(variableName(name)) + after + quote;
          used.add(name);
          continue;
        }
        const start = out.replace(/"?\*?$/, '');
        if (token.text && !before && !out.replace(/"[^"]*"/g, '').includes('|') && /(^|\s|\()$/.test(start) && /^\*?"?(?=[\s)|]|$)/.test(rest)) {
          out = `${start}"${markVariable(variableName(name))}"`;
          at += /^\*?"?/.exec(rest)![0].length;
          used.add(name);
          continue;
        }
      }
      if (token.variable || token.text !== undefined) this.fixed.add(name);
      out += quote + token.wrap[0] + token.value + token.wrap[1] + quote;
    }
    return out + source.slice(at);
  }

  /** Titles and notes, where a token shows its value. */
  words(text: string): string {
    return text.replace(/\$([\w.:-]+)(?:\|\w+)?\$/g, (all, raw: string) => {
      const name = raw.replace(/^form\./, '');
      if (this.variables.has(name)) return `$${variableName(name)}`;
      return this.tokens.get(name)?.value ?? all;
    });
  }

  // -------------------------------------------------------------- searches

  private translate(search: Search): SplResult {
    const run = (variables: boolean) => {
      const used = new Set<string>();
      const [first, ...more] = [...search.base, search.text].filter((t) => t.trim()).map((t) => this.fill(t, variables, used));
      if (!first) throw new Untranslatable('it has no search');
      const text = more.reduce(continueSpl, first);
      return { used, result: translateSpl(text, { macros: this.ctx.macros, eventTypes: this.ctx.eventTypes, maxGroups: 4 }) };
    };
    const fixed = new Set(this.fixed);
    try {
      const { used, result } = run(true);
      for (const name of used) this.learn(name, result);
      return result;
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      try {
        return run(false).result;
      } catch (again) {
        this.fixed.clear();
        for (const name of fixed) this.fixed.add(name);
        throw again;
      }
    }
  }

  /** The variable for an input offers the values of the field that the input fills in. */
  private learn(name: string, r: SplResult): void {
    if (this.variables.has(name)) return;
    const queries = r.events ? [{ source: 'logs', query: r.events.query }] : r.columns.flatMap((c) => c.queries);
    const token = this.tokens.get(name)!;
    const own = variableName(name);
    const field = variableField(own, queries);
    if (!field) return;
    const several = this.several.has(name) || !PLAIN_VALUE.test(token.value);
    this.variables.set(name, { name: own, ...field, default: several ? '*' : token.value });
  }

  panel(title: string, layout: WidgetLayout, search: Search | null, look: Look): void {
    const shown = this.words(title) || 'Untitled';
    if (!search) return void this.widgets.push(untranslated(shown, layout, 'it has no search', []));
    this.searches++;
    if (search.earliest && !search.earliest.includes('$')) {
      const seconds = splRange(search.earliest, search.latest || 'now');
      if (seconds) this.ranges.set(durationText(seconds), (this.ranges.get(durationText(seconds)) ?? 0) + 1);
    }
    try {
      const r = this.translate(search);
      for (const t of r.todos) this.todos.add(t);
      r.uses.splunk.forEach((u) => this.uses.splunk.add(u));
      r.uses.attributes.forEach((u) => this.uses.attributes.add(u));
      if (r.conditions.length) this.todos.add(`"${shown}" left out rows unless ${r.conditions.map((any) => any.map(conditionText).join(' or ')).join(' and ')}; the widget shows all of them`);
      this.widgets.push(drawResult(shown, layout, r, look, this.todos));
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      this.widgets.push(untranslated(shown, layout, err.message, [[...search.base, search.text].filter(Boolean).join('\n')]));
    }
  }

  finish(b: ImportBuilder, title: string, description: string, from: string): void {
    const [only, ...others] = [...this.ranges];
    if (only && !others.length && only[1] === this.searches) this.range = only[0];
    else if (only) this.todos.add(`Some panels had their own time range (${[...this.ranges.keys()].join(', ')}); in Opsvorn the range of the dashboard applies to all of them`);
    const fixed = [...this.fixed].filter((n) => !this.variables.has(n));
    if (fixed.length) this.todos.add(`The inputs ${fixed.join(', ')} change more than the value of a field, so the widgets use the values the inputs start with`);
    fieldNeeds(this.uses, this.todos);
    addDashboard(b, { title, description: description || undefined, defaultRange: this.range, variables: [...this.variables.values()], widgets: this.widgets, todos: this.todos, from });
  }
}

const precisionOf = (format: unknown) => (/^0(\.0+)?$/.test(str(format)) ? Math.min(6, str(format).length > 1 ? str(format).length - 2 : 0) : num(format));

// ---------------------------------------------------------------- Simple XML

const CHARTS: Record<string, Kind> = { line: 'line', area: 'area', column: 'column', bar: 'bar', pie: 'pie', scatter: 'table', bubble: 'table', radialGauge: 'single', fillerGauge: 'single', markerGauge: 'single' };
const PANEL_PX: Record<string, number> = { chart: 270, single: 150, table: 320, event: 340, map: 400, viz: 300, html: 130 };

function xmlOptions(n: XmlNode): Record<string, string> {
  return Object.fromEntries(kids(n, 'option').map((o) => [o.attrs.name ?? '', o.text.trim()]));
}

function xmlColors(o: Record<string, string>): Look['formats'] {
  if (!truthy(o.useColors)) return undefined;
  const items = (text = '') => [...text.replace(/^\[|\]$/g, '').split(',')].map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  return ranges(items(o.rangeValues).map(Number), items(o.rangeColors).map((c) => c.replace(/^0x/i, '#')));
}

/** `colors` has one more entry than `limits`: the first is for values up to the first limit. */
function ranges(limits: number[], colors: unknown[]): Look['formats'] {
  if (!limits.length || limits.some((v) => !Number.isFinite(v))) return undefined;
  const out = limits.flatMap((value, i) => {
    const color = colorOf(colors[i + 1]);
    return color ? [{ comparator: '>', value, color }] : [];
  });
  const lowest = colorOf(colors[0]);
  return [...out.reverse(), ...(lowest ? [{ comparator: '<=', value: limits[0]!, color: lowest }] : [])].slice(0, 10);
}

function xmlSearch(n: XmlNode, shared: Map<string, XmlNode>, saved: Map<string, Settings>, depth = 0): Search | null {
  const own = kid(n, 'search') ?? (n.name === 'search' ? n : null);
  const range = (x: XmlNode) => ({ earliest: said(x, 'earliest') || said(x, 'earliestTime') || undefined, latest: said(x, 'latest') || said(x, 'latestTime') || undefined });
  const ref = own?.attrs.ref ?? said(n, 'searchName');
  if (ref) {
    const known = saved.get(ref);
    if (!known) return missing(ref);
    const more = own ? said(own, 'query') : said(n, 'searchPostProcess');
    return { text: more, base: [known.search!], earliest: known['dispatch.earliest_time'], latest: known['dispatch.latest_time'], ...(own && kid(own, 'earliest') ? range(own) : {}) };
  }
  if (!own) {
    const text = said(n, 'searchString') || said(n, 'searchTemplate');
    return text ? { text, base: [], ...range(n) } : null;
  }
  const base = own.attrs.base ? shared.get(own.attrs.base) : undefined;
  if (!base || depth > 5) return { text: said(own, 'query'), base: [], ...range(own) };
  const before = xmlSearch(base, shared, saved, depth + 1);
  return before && { text: said(own, 'query'), base: [...before.base, before.text], earliest: before.earliest, latest: before.latest };
}

/** The panel's search is stored elsewhere; importing the file with the saved searches as well solves that. */
function missing(ref: string): never {
  throw new Untranslatable(`it shows the saved search "${ref}", which isn't in the imported files: import savedsearches.conf together with the dashboard`);
}

function xmlInput(board: Board, n: XmlNode): void {
  const token = n.attrs.token ?? '';
  const type = n.attrs.type ?? 'text';
  const initial = kid(n, 'default') ?? kid(n, 'initialValue');
  if (type === 'time') {
    if (initial) board.setTime(token || 'time', said(initial, 'earliest') || said(initial, 'earliestTime'), said(initial, 'latest') || said(initial, 'latestTime'));
    else board.setTime(token || 'time', '-24h', 'now');
    return;
  }
  if (!token) return;
  // Spaces inside a prefix like "host=" matter, so these texts are taken as they are.
  const raw = (name: string) => kid(n, name)?.text ?? '';
  const start = initial?.text.trim() ?? '';
  const many = type === 'multiselect' || type === 'checkbox';
  board.setInput(token, many ? start.split(',').map((v) => v.trim()).filter(Boolean) : start ? [start] : [], kids(n, 'choice').map((c) => c.attrs.value ?? c.text.trim()), type === 'text', {
    all: [raw('prefix'), raw('suffix')],
    each: [raw('valuePrefix'), raw('valueSuffix')],
    delimiter: raw('delimiter') || ' ',
  });
  const change = kid(n, 'change');
  if (!change) return;
  const match = kids(change, 'condition').find((c) => c.attrs.value === start || c.attrs.value === '*') ?? change;
  const label = kids(n, 'choice').find((c) => c.attrs.value === start)?.text.trim() ?? start;
  for (const set of kids(match, 'set')) {
    if (set.attrs.token && !set.attrs.token.startsWith('form.')) board.setToken(set.attrs.token, { value: set.text.trim().replaceAll('$value$', start).replaceAll('$label$', label) });
  }
}

const withoutStyles = (html: string) => html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '');

function xmlDashboard(b: ImportBuilder, view: SplunkView, text: string, ctx: SplunkContext): void {
  const studio = /<definition>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/definition>/.exec(text);
  if (studio) {
    const label = /<label>([\s\S]*?)<\/label>/.exec(text)?.[1]?.trim();
    return studioDashboard(b, { ...view, title: view.title || label }, JSON.parse(studio[1]!) as Json, ctx);
  }
  const file = parseXml(text.replace(/<html(\s[^>]*[^/>])?>([\s\S]*?)<\/html>/gi, (_all, attrs: string | undefined, body: string) => `<html${attrs ?? ''}><![CDATA[${body.replace(/<!\[CDATA\[|\]\]>/g, '')}]]></html>`));
  const root = file.children.find((n) => n.name === 'dashboard' || n.name === 'form') ?? file;
  const board = new Board(ctx);
  const shared = new Map(deep(root, 'search').flatMap((s) => (s.attrs.id ? [[s.attrs.id, s] as const] : [])));
  for (const init of kids(root, 'init')) for (const s of kids(init, 'set')) if (s.attrs.token) board.setToken(s.attrs.token.replace(/^form\./, ''), { value: s.text.trim() });
  for (const input of deep(root, 'input')) xmlInput(board, input);

  const hidden = (n: XmlNode) => (n.attrs.depends ?? '').split(',').some((t) => t.trim() && !board.isSet(t.trim().replace(/^\$|\$$/g, '')));
  let left = 0;
  let y = 0;
  for (const row of deep(root, 'row')) {
    const panels = kids(row, 'panel').length ? kids(row, 'panel') : row.children.filter((c) => c.name in PANEL_PX).map((c) => ({ name: 'panel', attrs: {}, text: '', children: [c] }));
    const columns = panels.flatMap((panel) => {
      const all = panel.children.filter((c) => c.name in PANEL_PX && (c.name !== 'html' || plainText(withoutStyles(c.text), 'html').trim()));
      const seen = hidden(row) || hidden(panel) ? [] : all.filter((c) => !hidden(c));
      left += all.length - seen.length;
      return seen.length ? [{ panel, lines: stack(seen) }] : [];
    });
    if (!columns.length) continue;
    const height = Math.max(...columns.map((c) => c.lines.reduce((sum, l) => sum + l.h, 0)));
    columns.forEach(({ panel, lines }, i) => {
      const w = 12 / columns.length;
      let top = y;
      lines.forEach((line, k) => {
        const h = k === lines.length - 1 ? y + height - top : line.h;
        line.items.forEach((el, j) => {
          const layout = { x: w * i + (w / line.items.length) * j, y: top, w: w / line.items.length, h };
          const titles = [k + j === 0 ? said(panel, 'title') : '', said(el, 'title')].filter(Boolean);
          xmlPanel(board, el, titles.join(': '), layout, shared, ctx);
        });
        top += h;
      });
    });
    y += height;
  }
  if (left) board.todos.add(`${left === 1 ? 'A panel' : `${left} panels`} that Splunk shows only after a click or a choice ${left === 1 ? 'was' : 'were'} left out`);
  if (deep(root, 'drilldown').some((d) => d.children.some((c) => c.name !== 'set' || c.attrs.token))) board.todos.add('What a click on a panel opened was left out: a click on a widget opens the data behind it');
  board.finish(b, view.title || said(root, 'label') || view.name, said(root, 'description'), view.from);
}

/** The elements of a panel from top to bottom; single values next to each other share a line. */
function stack(elements: XmlNode[]): Array<{ items: XmlNode[]; h: number }> {
  const out: Array<{ items: XmlNode[]; h: number }> = [];
  for (const el of elements) {
    const o = xmlOptions(el);
    const px = Number((o.height ?? o['charting.height'] ?? '').replace(/px$/, ''));
    const h = Math.min(20, Math.max(2, (px > 0 ? px + 36 : PANEL_PX[el.name]!) / ROW_PX));
    const last = out.at(-1);
    if (el.name === 'single' && last?.items[0]!.name === 'single' && last.items.length < 4) {
      last.items.push(el);
      last.h = Math.max(last.h, h);
    } else out.push({ items: [el], h });
  }
  return out;
}

function xmlPanel(board: Board, n: XmlNode, title: string, layout: WidgetLayout, shared: Map<string, XmlNode>, ctx: SplunkContext): void {
  if (n.name === 'html') return void board.widgets.push(note('', layout, `${title ? `### ${title}\n\n` : ''}${board.words(plainText(withoutStyles(n.text), 'html')).trim()}`));
  const o = xmlOptions(n);
  const chart = o['charting.chart'] ?? 'column';
  const kind: Kind = n.name === 'single' ? 'single' : n.name === 'table' ? 'table' : n.name === 'event' ? 'events' : n.name === 'chart' ? (CHARTS[chart] ?? 'column') : 'table';
  const look: Look = {
    kind,
    stacked: /^stacked/.test(o['charting.chart.stackMode'] ?? '') || undefined,
    unit: n.name === 'single' && o.unit ? (unitOf(o.unit) ?? o.unit).slice(0, 50) : undefined,
    precision: precisionOf(o.numberPrecision),
    formats: xmlColors(o),
  };
  let search: Search | null;
  try {
    search = xmlSearch(n, shared, ctx.searches);
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    return void board.widgets.push(untranslated(board.words(title) || 'Untitled', layout, err.message, []));
  }
  if (search?.earliest === '0' || search?.earliest === '') search.earliest = undefined;
  board.panel(title, layout, search, look);
}

// ---------------------------------------------------------------- Dashboard Studio

const STUDIO: Record<string, Kind> = {
  line: 'line', area: 'area', column: 'column', bar: 'bar', pie: 'pie', singlevalue: 'single', singlevalueicon: 'single', singlevalueradial: 'single',
  fillergauge: 'single', markergauge: 'single', table: 'table', events: 'events', scatter: 'table', bubble: 'table', punchcard: 'table', timeline: 'table',
  sankey: 'table', linkgraph: 'table', parallelcoordinates: 'table', map: 'table', network: 'table', 'choropleth.svg': 'table', 'choropleth.map': 'table',
};
const DECORATION = /^(image|rectangle|ellipse|abslayout\.line|line\.shape|choropleth\.svg)$/;

function studioSearch(id: string, sources: Json, defaults: Json, saved: Map<string, Settings>, depth = 0): Search | null {
  const source = obj(sources[id]);
  const type = str(source.type);
  const o = { ...obj(obj(obj(defaults.dataSources)[type]).options), ...obj(source.options) };
  const time = { ...obj(obj(obj(obj(defaults.dataSources)[type]).options).queryParameters), ...obj(o.queryParameters) };
  const range = { earliest: str(time.earliest) || undefined, latest: str(time.latest) || undefined };
  if (type === 'ds.chain') {
    const before = depth < 6 ? studioSearch(str(o.extend), sources, defaults, saved, depth + 1) : null;
    return before && { ...before, text: str(o.query), base: [...before.base, before.text] };
  }
  if (type === 'ds.savedSearch') {
    const known = saved.get(str(o.ref));
    return known ? { text: known.search!, base: [], earliest: range.earliest ?? known['dispatch.earliest_time'], latest: range.latest ?? known['dispatch.latest_time'] } : missing(str(o.ref));
  }
  if (type === 'ds.test') throw new Untranslatable('it shows made-up test data');
  return o.query ? { text: str(o.query), base: [], ...range } : null;
}

/** Colours by value: `[{value: '#…', from?, to?}]`, wherever the visualisation keeps them. */
function studioColors(viz: Json): Look['formats'] {
  for (const config of Object.values(obj(viz.context))) {
    const steps = list(config).filter((s) => str(s.value).startsWith('#') && (num(s.from) !== undefined || num(s.to) !== undefined));
    if (!steps.length) continue;
    const out = steps
      .filter((s) => num(s.from) !== undefined)
      .sort((a, c) => num(c.from)! - num(a.from)!)
      .flatMap((s) => (colorOf(s.value) ? [{ comparator: '>=', value: num(s.from)!, color: colorOf(s.value)! }] : []));
    const lowest = steps.find((s) => num(s.from) === undefined);
    if (lowest && colorOf(lowest.value)) out.push({ comparator: '<', value: num(lowest.to)!, color: colorOf(lowest.value)! });
    return out.slice(0, 10);
  }
  return undefined;
}

function studioDashboard(b: ImportBuilder, view: SplunkView, doc: Json, ctx: SplunkContext): void {
  const board = new Board(ctx);
  const vizs = obj(doc.visualizations);
  for (const raw of Object.values(obj(doc.inputs))) {
    const input = obj(raw);
    const o = obj(input.options);
    const token = str(o.token);
    if (str(input.type) === 'input.timerange') {
      const [earliest = '', latest = ''] = str(o.defaultValue).split(',');
      board.setTime(token || 'global_time', earliest || '-24h', latest);
    } else if (token) {
      const values = Array.isArray(o.defaultValue) ? o.defaultValue.map(str) : str(o.defaultValue).split(',').filter(Boolean);
      board.setInput(token, values, list(o.items).map((i) => str(i.value)), str(input.type) === 'input.text', { all: ['', ''], each: ['', ''], delimiter: ',' });
    }
  }
  for (const [name, value] of Object.entries(obj(obj(obj(doc.defaults).tokens).default))) board.setToken(name, { value: str(obj(value).value ?? value) });

  let shapes = 0;
  const place = (layout: Json): void => {
    const width = num(obj(layout.options).width) ?? (str(layout.type) === 'grid' ? 1200 : 1440);
    for (const item of list(layout.structure)) {
      const viz = obj(vizs[str(item.item)]);
      const type = str(viz.type).replace(/^(splunk|viz)\./, '');
      if (!type) continue;
      const at = obj(item.position);
      const o = obj(viz.options);
      const box = { x: ((num(at.x) ?? 0) / width) * 12, y: (num(at.y) ?? 0) / ROW_PX, w: ((num(at.w) ?? width / 2) / width) * 12, h: (num(at.h) ?? 300) / ROW_PX };
      if (DECORATION.test(type)) shapes++;
      else if (type === 'markdown' || type === 'text') board.widgets.push(note(str(viz.title), box, board.words(str(o.markdown ?? o.content ?? o.text))));
      else {
        const title = str(viz.title) || str(viz.description);
        const look: Look = {
          kind: STUDIO[type] ?? 'table',
          stacked: /^stacked/.test(str(o.stackMode)) || undefined,
          unit: o.unit ? (unitOf(o.unit) ?? str(o.unit)).slice(0, 50) : undefined,
          precision: precisionOf(o.numberPrecision),
          formats: studioColors(viz),
        };
        try {
          board.panel(title, box, studioSearch(str(obj(viz.dataSources).primary), obj(doc.dataSources), obj(doc.defaults), ctx.searches), look);
        } catch (err) {
          if (!(err instanceof Untranslatable)) throw err;
          board.widgets.push(untranslated(board.words(title) || 'Untitled', box, err.message, []));
        }
      }
    }
  };
  const layout = obj(doc.layout);
  const tabs = list(obj(layout.tabs).items);
  const pages = obj(layout.layoutDefinitions);
  if (tabs.length || Object.keys(pages).length) {
    const order = tabs.length ? tabs.map((t) => ({ id: str(t.layoutId), label: str(t.label) })) : Object.keys(pages).map((id) => ({ id, label: '' }));
    order.forEach(({ id, label }, i) => {
      const from = board.widgets.length;
      place(obj(pages[id]));
      const children = board.widgets.splice(from);
      if (order.length === 1) board.widgets.push(...children);
      else if (children.length) board.widgets.push({ type: 'group', title: label || `Page ${i + 1}`, layout: { x: 0, y: i * 1000, w: 12, h: 3 }, options: { color: 'none' }, children });
    });
  } else place(layout);
  if (shapes) board.todos.add(`${shapes === 1 ? 'A picture or shape' : `${shapes} pictures and shapes`} drawn around the panels ${shapes === 1 ? 'was' : 'were'} left out`);
  board.finish(b, view.title || str(doc.title) || view.name, str(doc.description), view.from);
}

/** One dashboard; what goes wrong with it doesn't stop the others. */
export function addSplunkDashboard(b: ImportBuilder, view: SplunkView, ctx: SplunkContext): void {
  try {
    const { data } = view;
    if (typeof data !== 'string') return studioDashboard(b, view, data, ctx);
    const text = data.trim();
    if (text.startsWith('{')) {
      const doc: unknown = JSON.parse(text);
      return studioDashboard(b, view, isObject(doc) ? doc : {}, ctx);
    }
    if (!/<(dashboard|form)[\s>]/i.test(text)) return b.skip('This view is not a dashboard', view.title || view.name, 'Dashboard');
    xmlDashboard(b, view, text, ctx);
  } catch (err) {
    b.skip(`The dashboard can't be read: ${(err as Error).message}`, view.title || view.name, 'Dashboard');
  }
}
