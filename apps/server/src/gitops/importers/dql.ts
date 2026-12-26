// Dynatrace's query language (DQL) as metric, log and span queries. A query is a list of commands that
// each change what the one before gave: single log lines or spans, or a table of numbers by groups.

import type { MeasureAgg } from '../../shared/query';
import { ALL, call, type Column, combine, type Compare, constant, every, none, NONE, type Out, type QueryResult, type RowCondition, some, term, together } from './columns';
import { type Argument, chain, type Command, type Expr, fieldName, parseDql, written } from './dqlparse';
import { ENTRY, spanField } from './dynatrace-names';
import { containing, FIELDS, phrase, searchValue, statusValue } from './logql';
import { type Ask, MetricSet, percentile } from './metric-selector';
import { hasVariable, markVariable, Untranslatable } from './promparse';
import { durationText } from './promql';

export interface DqlVariable {
  /** What it is called in the new dashboard. */
  name: string;
  /** What is chosen at first; nothing when that is everything. */
  value?: string;
}

export interface DqlOptions {
  variables?: Map<string, DqlVariable>;
  /** Whether the numbers are wanted over time, or one for the whole time range. */
  overTime?: boolean;
  /** The columns that are shown; without them, all are. */
  only?: string[];
  /** Tags or attributes a query can be grouped by. */
  maxGroups?: number;
}

/** What a field of a table stands for. */
type Value =
  | { is: 'number'; column: Column; series: boolean }
  | { is: 'group'; dimension: string }
  /** How long a point of a series is; `perSecond` is the number for one second. */
  | { is: 'length'; perSecond: number }
  | { is: 'time'; seconds: number }
  | { is: 'other'; why: string };

interface Rows {
  source: 'logs' | 'spans';
  filter: Out;
  /** Fields that the query itself made. */
  fields: Map<string, Expr>;
  shown: string[] | null;
  hidden: Set<string>;
  order?: 'asc' | 'desc';
  limit?: number;
}

interface Table {
  fields: Map<string, Value>;
  /** Other names of the fields, by which the query may speak of them. */
  also?: Map<string, string>;
  /** What was asked of the groups, for the columns that are added later. */
  filters: Expr[];
  overTime: boolean;
  entities?: boolean;
  span?: number;
  order?: 'asc' | 'desc';
  sortedBy?: string;
  limit?: number;
  conditions: RowCondition[];
}

type State = Rows | Table | { alerts: 'list' | 'count' };
type Leaf = (e: Expr) => Value | null;
/** The dimension that a name stands for. */
type Names = (name: string) => string;

/** A condition that says nothing by itself, such as "or everything is chosen". */
const SILENT: Out = { text: '', kind: 'and' };

const AGGREGATIONS: Record<string, MeasureAgg> = { avg: 'avg', sum: 'sum', min: 'min', max: 'max', count: 'count', median: 'p50' };
const REDUCERS: Record<string, Column['reduce']> = { arrayavg: 'avg', arraysum: 'sum', arraymin: 'min', arraymax: 'max', arraylast: 'last' };
const MOVING: Record<string, string> = { arraymovingavg: 'avg', arraymovingsum: 'sum', arraymovingmin: 'min', arraymovingmax: 'max', arraymovingmedian: 'median' };
/** Functions that give the same number or name, perhaps in another form. */
const SAME = new Set(['todouble', 'tolong', 'toint', 'tonumber', 'toduration', 'asdouble', 'aslong', 'asnumber', 'asduration', 'duration', 'tostring', 'asstring', 'touid', 'tosmartscapeid', 'toarray']);
const TEXTS = new Set(['lower', 'upper', 'trim', 'substring', 'replacestring', 'replacepattern', 'splitstring', 'concat', 'coalesce', 'entityname', 'getnodename', 'indexof', 'punctuation', ...SAME]);
const COMPARISONS: Record<string, Compare> = { '==': '=', '!=': '!=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };
const TURNED: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const OPPOSITE: Record<Compare, Compare> = { '=': '!=', '!=': '=', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
const TIMES = new Set(['timestamp', 'start_time', 'end_time', 'timeframe', 'observed_timestamp', 'event.start', 'event.end']);
const MAX_FORMULA = 1500;
const MAX_SIZE = 4000;

const NOT_HERE: Record<string, string> = {
  bizevents: 'it reads business events, which Opsvorn takes as logs: send them as such and search for their attributes',
  events: 'it reads events that Dynatrace makes itself',
  'dt.system.events': "it reads Dynatrace's own bookkeeping",
  'dt.system.query_executions': "it reads Dynatrace's own bookkeeping",
  'security.events': 'it reads security findings, which are under Security',
  'user.events': 'it reads what users did, which is under Real user monitoring',
  'user.sessions': 'it reads user sessions, which are under Real user monitoring',
  'user.replays': 'it reads session replays, which are under Real user monitoring',
  'metric.series': 'it lists the metrics there are, which the metrics page does',
};
const ENTITIES = 'it lists what Dynatrace has found, such as hosts or services; Opsvorn shows these on their own pages';

const other = (why: string): Value => ({ is: 'other', why });
const isGroupName = (e: Expr) => e.kind === 'text' && /(?:^|\.)name$/.test(e.value);
const plain = (args: Argument[]) => args.filter((a) => !a.option);
const option = (args: Argument[], name: string) => args.find((a) => a.option && a.name!.toLowerCase() === name)?.value;
/** `a, b` and `{a, b}` are the same list. */
const items = (args: Argument[]): Argument[] => args.flatMap((a) => (!a.name && a.value.kind === 'list' ? items(a.value.items) : [a]));
const listed = (e: Expr | undefined): Argument[] => (e ? items([{ value: e }]) : []);
const titleOf = (a: Argument) => a.name ?? written(a.value);
const isZero = (e: Expr | undefined): boolean => !!e && ((e.kind === 'number' && e.value === 0) || (e.kind === 'call' && SAME.has(e.name) && isZero(e.args[0]?.value)));

const sizes = new WeakMap<Expr, number>();

/** How many parts an expression has once everything it refers to is written out. */
function size(e: Expr): number {
  const known = sizes.get(e);
  if (known !== undefined) return known;
  const args = (list: Argument[]) => list.reduce((n, a) => n + size(a.value), 1);
  const n =
    e.kind === 'call' ? args(e.args) : e.kind === 'list' ? args(e.items) : e.kind === 'binary' ? 1 + size(e.left) + size(e.right) : e.kind === 'part' ? 1 + size(e.of) + size(e.index) : 'of' in e ? 1 + size(e.of) : 1;
  sizes.set(e, n);
  return n;
}

/** The expression with the fields that the query made written out. */
function resolved(e: Expr, fields: Map<string, Expr>): Expr {
  const go = (x: Expr): Expr => {
    const args = (list: Argument[]) => list.map((a) => ({ ...a, value: go(a.value) }));
    switch (x.kind) {
      case 'field':
        return fields.get(x.name) ?? x;
      case 'call':
        return { ...x, args: args(x.args) };
      case 'list':
        return { ...x, items: args(x.items) };
      case 'each':
      case 'not':
      case 'negative':
        return { ...x, of: go(x.of) };
      case 'part':
        return { ...x, of: go(x.of), index: go(x.index) };
      case 'binary':
        return { ...x, left: go(x.left), right: go(x.right) };
      default:
        return x;
    }
  };
  const out = go(e);
  if (size(out) > MAX_SIZE) throw new Untranslatable('its query is too long');
  return out;
}

/** Names of log fields: what came with the sender is a tag, what is in the line itself an attribute. */
export function logField(name: string): string {
  if (name === 'content') return 'message';
  if (name === 'loglevel' || name === 'status') return 'status';
  if (name === 'log.source') return 'source';
  if (/^(?:dt\.entity\.(?:host|service)|dt\.smartscape\.(?:host|service)|dt\.service\.name|dt\.host\.name)$/.test(name)) return name.includes('host') ? 'host' : 'service';
  if (name === 'host.name' || name === 'service.name') return name.slice(0, -5);
  if (/^deployment\.environment(?:\.name)?$/.test(name)) return 'env';
  if (name === 'service.version') return 'version';
  if (name === 'trace_id' || name === 'span_id') return name;
  if (Object.hasOwn(FIELDS, name)) return FIELDS[name]!;
  return /^(?:k8s|container|cloud|aws|azure|gcp|process|os|deployment|telemetry|faas|service)\./.test(name) ? name : `@${name}`;
}

const SPAN_FIELDS: Record<string, string> = {
  duration: '@duration', 'span.name': 'operation_name', 'endpoint.name': 'resource', 'span.kind': 'kind', 'trace.id': 'trace_id', 'span.id': 'span_id', 'span.parent_id': 'parent_id',
  'span.status_code': 'status',
};

/** Reads one time: `-2h`, `now()-7d`. */
function secondsAgo(e: Expr | undefined): number | null {
  if (!e) return null;
  if (e.kind === 'call' && e.name === 'now') return 0;
  if (e.kind === 'field' && e.name === 'now') return 0;
  if (e.kind === 'negative') return e.of.kind === 'time' ? e.of.seconds : null;
  if (e.kind === 'binary' && (e.op === '-' || e.op === '+') && e.right.kind === 'time') {
    const start = secondsAgo(e.left);
    return start === null ? null : start + (e.op === '-' ? e.right.seconds : -e.right.seconds);
  }
  return null;
}

class Dql extends MetricSet {
  private window?: number;
  private zones = false;

  constructor(private readonly opts: DqlOptions) {
    super();
  }

  run(commands: Command[]): QueryResult {
    const state = this.pipeline(commands);
    if ('alerts' in state) return { columns: [], by: [], overTime: false, conditions: [], alerts: state.alerts, ...this.range(), todos: [...this.todos] };
    if ('source' in state) return this.lines(state);
    const all = [...state.fields].filter((f): f is [string, Extract<Value, { is: 'number' }>] => f[1].is === 'number');
    const chosen = all.filter(([name]) => this.opts.only?.includes(name));
    const numbers = chosen.length ? chosen : all;
    if (!numbers.length) {
      const why = [...state.fields.values()].find((v) => v.is === 'other');
      throw new Untranslatable(state.entities ? ENTITIES : why?.is === 'other' ? `it shows ${why.why}` : 'it lists names without any numbers');
    }
    const [series, single] = [numbers.filter(([, v]) => v.series), numbers.filter(([, v]) => !v.series)];
    const shown = this.opts.overTime ? (series.length ? series : single) : single.length ? single : series;
    const results = shown.map(([name, v]) => this.answer({ column: v.column }, name.slice(0, 100), this.opts.maxGroups ?? 10));
    const overTime = !!this.opts.overTime && shown === series;
    if (!overTime && results.some((r) => r.by.join() !== results[0]!.by.join())) throw new Untranslatable('its columns are grouped in different ways');
    const sorted = state.sortedBy && shown.some(([name]) => name === state.sortedBy) ? { sortedBy: state.sortedBy } : {};
    return {
      ...together(results),
      overTime,
      conditions: state.conditions,
      ...(state.span ? { span: state.span } : {}),
      ...(state.order && state.sortedBy ? { order: state.order, ...sorted } : {}),
      ...(state.limit ? { limit: state.limit } : {}),
      ...this.range(),
      todos: [...this.todos],
    };
  }

  private range(): { window?: number } {
    return this.window ? { window: this.window } : {};
  }

  private lines(rows: Rows): QueryResult {
    if (rows.source === 'spans') throw new Untranslatable('it lists single spans, which the trace explorer does');
    const columns = (rows.shown ?? []).flatMap((name) => {
      if (TIMES.has(name) || rows.hidden.has(name)) return [];
      const e = rows.fields.get(name);
      const field = e ? this.plainField(e) : name;
      return field ? [logField(field)] : [];
    });
    return { events: { query: rows.filter.text || '*', columns: [...new Set(columns)] }, columns: [], by: [], overTime: false, conditions: [], ...(rows.limit ? { limit: rows.limit } : {}), ...this.range(), todos: [...this.todos] };
  }

  // -------------------------------------------------------------- commands

  private pipeline([first, ...rest]: Command[]): State {
    let state = this.start(first!, rest);
    for (const c of rest) state = 'alerts' in state ? this.onAlerts(state, c) : 'source' in state ? this.onRows(state, c) : this.onTable(state, c);
    return state;
  }

  private start({ name, args }: Command, rest: Command[]): State {
    switch (name) {
      case 'timeseries':
        return this.timeseries(args);
      case 'fetch': {
        const what = fieldName(plain(args)[0]?.value ?? { kind: 'nothing' }) ?? '';
        this.times(args);
        if (what === 'logs' || what === 'spans') return { source: what, filter: ALL, fields: new Map(), shown: null, hidden: new Set() };
        if (what === 'dt.davis.problems' || (/^(?:dt\.davis\.)?events$/.test(what) && JSON.stringify(rest).includes('DAVIS_PROBLEM'))) return { alerts: 'list' };
        if (/^dt\.(?:entity|smartscape)\./.test(what)) return this.entities(what);
        throw new Untranslatable(NOT_HERE[what] ?? `it reads "${what}", which Opsvorn doesn't have`);
      }
      case 'smartscapenodes':
        return this.entities(`dt.smartscape.${(fieldName(plain(args)[0]?.value ?? { kind: 'nothing' }) ?? '').toLowerCase()}`);
      case 'data':
        throw new Untranslatable('it shows fixed values and no measurements');
      case 'load':
        throw new Untranslatable('it reads a table that was uploaded to Dynatrace');
      case 'metrics':
        throw new Untranslatable(NOT_HERE['metric.series']!);
      default:
        throw new Untranslatable(name === 'smartscapeedges' ? ENTITIES : `it starts with "${name}", which Opsvorn has nothing like`);
    }
  }

  private entities(what: string): Table {
    const group: Value = { is: 'group', dimension: what };
    return { fields: new Map([['id', group], ['entity.name', group], ['name', group]]), filters: [], overTime: false, entities: true, conditions: [] };
  }

  /** The time range that a command asks for; the shift when it isn't the latest. */
  private times(args: Argument[]): number {
    const frame = option(args, 'timeframe');
    const from = secondsAgo(option(args, 'from'));
    const to = secondsAgo(option(args, 'to')) ?? 0;
    if (frame && frame.kind !== 'variable') this.todos.add('Dynatrace showed a fixed time range, the widget shows the one of the dashboard');
    if (from !== null && from > to) this.window = Math.round(from - to);
    return to > 0 ? to : 0;
  }

  private onAlerts(state: { alerts: 'list' | 'count' }, { name, args }: Command): State {
    if (name === 'maketimeseries') throw new Untranslatable('it counts the problems over time, which the alerts page does');
    if (name !== 'summarize') return state;
    return { alerts: listed(option(args, 'by')).length ? 'list' : 'count' };
  }

  private onRows(rows: Rows, { name, args }: Command): State {
    const read = (e: Expr) => resolved(e, rows.fields);
    const set = (list: Argument[]) => {
      const made = list.map((a) => [titleOf(a), read(a.value)] as const);
      for (const [key, e] of made) {
        // `content = content` or a name that only repeats itself changes nothing.
        if (!(e.kind === 'field' && e.name === key)) rows.fields.set(key, e);
        rows.hidden.delete(key);
      }
      return made.map(([key]) => key);
    };
    switch (name) {
      case 'filter':
      case 'filterout': {
        const q: Ask = { ...(rows.source === 'spans' ? { source: 'spans' as const } : {}), filter: ALL, by: [], measure: { agg: 'count' } };
        const conditions = every(items(args).map((a) => this.condition(read(a.value), q, (n) => n)));
        return { ...rows, filter: every([rows.filter, name === 'filter' || !conditions.text ? conditions : none(conditions)]) };
      }
      case 'search': {
        const words = items(args).flatMap((a) => (a.value.kind === 'text' ? [a.value.value] : a.value.kind === 'variable' ? [this.word(a.value)] : []));
        return { ...rows, filter: every([rows.filter, ...words.map((w) => this.message('has', w))]) };
      }
      case 'fieldsadd':
        set(items(args));
        return rows;
      case 'fields':
      case 'fieldskeep':
        return { ...rows, shown: set(items(args)) };
      case 'fieldsremove':
        for (const a of items(args)) rows.hidden.add(titleOf(a));
        return rows;
      case 'fieldsrename': {
        const made = set(items(args));
        return { ...rows, shown: rows.shown ? [...rows.shown, ...made] : null };
      }
      case 'parse': {
        const [from, pattern] = plain(args).map((a) => a.value);
        const names = pattern?.kind === 'text' ? [...pattern.value.replace(/"[^"]*"|'[^']*'/g, ' ').matchAll(/:\s*([A-Za-z_][\w.]*)/g)].map((m) => m[1]!) : [];
        for (const n of names) rows.fields.delete(n);
        if (names.length && from) this.todos.add(`Dynatrace cut ${names.slice(0, 6).join(', ')} out of "${written(from).slice(0, 60)}": add a log pipeline that makes attributes of the same names`);
        return rows;
      }
      case 'sort': {
        const [by] = items(args);
        return by && TIMES.has(fieldName(by.value) ?? '') ? { ...rows, order: by.order ?? 'asc' } : rows;
      }
      case 'limit':
        return { ...rows, limit: this.limit(args, rows.limit) };
      case 'summarize':
        return this.summarize(rows, args, false);
      case 'maketimeseries':
        return this.summarize(rows, args, true);
      case 'lookup':
        // What is looked up only adds fields; a condition on them says so itself.
        return rows;
      default:
        throw this.unknown(name);
    }
  }

  private unknown(name: string): Untranslatable {
    const why: Record<string, string> = {
      dedup: 'it keeps one line of several that are alike',
      expand: 'it takes lists apart',
      append: 'it puts rows of several queries below each other',
      join: 'it joins single rows of two queries',
      joinnested: 'it joins single rows of two queries',
      parse: 'it takes text apart',
      maketimeseries: 'it makes a chart of what was already added up',
    };
    return new Untranslatable(why[name] ?? `it uses the command "${name}", which Opsvorn has nothing like`);
  }

  private limit(args: Argument[], before?: number): number | undefined {
    const e = plain(args)[0]?.value;
    const n = e?.kind === 'number' ? Math.round(e.value) : e?.kind === 'variable' ? Number(this.opts.variables?.get(e.name)?.value) : 0;
    return n >= 1 ? Math.min(n, before ?? n, 500) : before;
  }

  private timeseries(args: Argument[]): Table {
    const earlier = this.times(args);
    const by = new Map(listed(option(args, 'by')).map((a) => [titleOf(a), this.dimension(a.value)]));
    const common = { filter: option(args, 'filter'), rate: option(args, 'rate'), fill: option(args, 'default'), shift: option(args, 'shift'), earlier };
    const also = new Map<string, string>();
    const table: Table = { fields: new Map(), also, filters: [], overTime: true, conditions: [] };
    for (const [name, dimension] of by) table.fields.set(name, { is: 'group', dimension });
    for (const a of items(plain(args))) {
      const value = this.measured(a.value, [...by.values()], common);
      table.fields.set(titleOf(a), value);
      if (!a.name && a.value.kind === 'call') also.set(written({ ...a.value, args: plain(a.value.args) }), titleOf(a));
    }
    return table;
  }

  private dimension(e: Expr): string {
    const name = this.plainField(e);
    if (!name) throw new Untranslatable(`it is split by "${written(e).slice(0, 80)}", which Dynatrace works out itself`);
    return name;
  }

  /** `avg(dt.host.cpu.usage, filter: …)` */
  private measured(e: Expr, by: string[], common: { filter?: Expr; rate?: Expr; fill?: Expr; shift?: Expr; earlier: number }): Value {
    if (e.kind !== 'call') throw new Untranslatable(`it calculates "${written(e).slice(0, 80)}" of metrics`);
    if (e.name === 'start' || e.name === 'end') return other('times');
    const args = plain(e.args);
    const key = fieldName(args[0]?.value ?? { kind: 'nothing' });
    if (!key) throw new Untranslatable(args[0]?.value.kind === 'variable' ? 'its metric is chosen with a variable' : 'it names no metric');
    const agg = this.aggregation(e.name, args[1]?.value);
    if (!agg) throw new Untranslatable(`it uses ${e.name}() of a metric, which Opsvorn has nothing like`);
    let c = this.split(this.aggregate(this.metric(key), agg), by);
    if (c.problem) throw new Untranslatable(c.problem);
    for (const f of [common.filter, option(e.args, 'filter')]) if (f) c = this.where(c, (q) => this.condition(f, q, (n) => n));
    const rate = option(e.args, 'rate') ?? common.rate;
    if (rate?.kind === 'time') c = this.rate(c, rate.seconds);
    const shift = option(e.args, 'shift') ?? common.shift;
    const moved = common.earlier + (shift ? (shift.kind === 'time' ? -shift.seconds : (secondsAgo(shift) ?? NaN)) : 0);
    if (Number.isNaN(moved) || moved < 0) throw new Untranslatable("it is moved by a time that Opsvorn can't move by");
    if (moved) c = this.wrap(c, 'it compares with an earlier time', 'timeshift', `'-${durationText(Math.round(moved))}'`);
    if (isZero(option(e.args, 'default') ?? common.fill)) c = call('default_zero', c);
    if (agg === 'count' && !rate) c = { ...c, reduce: 'sum' };
    const scalar = option(e.args, 'scalar');
    if (scalar?.kind !== 'truth' || !scalar.value) return { is: 'number', column: c, series: true };
    return { is: 'number', series: false, column: { ...c, reduce: c.reduce ?? (agg === 'sum' || agg === 'min' || agg === 'max' ? agg : 'avg') } };
  }

  private aggregation(name: string, share: Expr | undefined): MeasureAgg | null {
    if (Object.hasOwn(AGGREGATIONS, name)) return AGGREGATIONS[name]!;
    if (!/^percentile(?:approx|exact|fromsamples)?$/.test(name)) return null;
    const n = share?.kind === 'number' ? share.value : Number.NaN;
    if (!(n >= 0 && n <= 100)) throw new Untranslatable('its percentile is no number from 0 to 100');
    const agg = percentile(n);
    if (Number(agg.slice(1)) !== n) this.todos.add(`Dynatrace showed percentile ${n}, Opsvorn ${agg.slice(1)}`);
    return agg;
  }

  // -------------------------------------------------------------- tables

  private onTable(t: Table, { name, args }: Command): Table {
    const leaf: Leaf = (e) => (e.kind === 'field' ? this.field(t, e.name) : null);
    const set = (list: Argument[]) => list.filter((a) => !a.option).map((a) => [titleOf(a), this.evaluate(a.value, leaf)] as const);
    switch (name) {
      case 'fieldsadd':
        for (const [key, value] of set(items(args))) t.fields.set(key, value);
        return t;
      case 'fields':
        return { ...t, fields: new Map(set(items(args))) };
      case 'fieldskeep':
      case 'fieldsremove': {
        const names = items(args).map((a) => titleOf(a));
        const meant = (key: string) => names.some((n) => (n.includes('*') ? key.startsWith(n.split('*')[0]!) && key.endsWith(n.split('*').pop()!) : n === key));
        return { ...t, fields: new Map([...t.fields].filter(([key]) => meant(key) === (name === 'fieldskeep'))) };
      }
      case 'fieldsrename': {
        const made = new Map(items(args).flatMap((a) => (a.name ? [[fieldName(a.value) ?? '', a.name] as const] : [])));
        return { ...t, fields: new Map([...t.fields].map(([key, v]) => [made.get(key) ?? key, v])), ...(t.sortedBy ? { sortedBy: made.get(t.sortedBy) ?? t.sortedBy } : {}) };
      }
      case 'filter':
      case 'filterout':
        for (const a of items(args)) for (const part of name === 'filter' ? chain(a.value, 'and') : [{ kind: 'not', of: a.value } as Expr]) this.keep(t, part, leaf);
        return t;
      case 'sort': {
        const by = items(args).find((a) => this.evaluate(a.value, leaf).is === 'number');
        if (!by) return t;
        const title = titleOf(by);
        // Sorted by a number that isn't shown: the column it was made of is the next best.
        return { ...t, order: by.order ?? 'asc', sortedBy: title };
      }
      case 'limit':
        return { ...t, limit: this.limit(args, t.limit) };
      case 'summarize':
        return this.regrouped(t, args, leaf);
      case 'append':
      case 'join':
      case 'joinnested':
      case 'lookup':
        return this.joined(t, name, args);
      default:
        throw this.unknown(name);
    }
  }

  private field(t: Table, name: string): Value {
    const known = t.fields.get(name) ?? t.fields.get(t.also?.get(name) ?? '');
    if (known) return known;
    if (name === 'interval') return { is: 'length', perSecond: 1e9 };
    // Names of what is looked up get a prefix that queries often leave to chance.
    return other(`"${name.slice(0, 60)}"`);
  }

  /** A condition on the rows of a table: on its groups it becomes part of the queries, on numbers it stays one. */
  private keep(t: Table, e: Expr, leaf: Leaf): void {
    const kinds = new Set<Value['is']>();
    let unknown = '';
    const visit = (x: Expr): void => {
      if (x.kind === 'field') {
        const v = this.evaluate(x, leaf);
        kinds.add(v.is);
        if (v.is === 'other') unknown = x.name;
      } else if (x.kind === 'call' || x.kind === 'list') for (const a of x.kind === 'call' ? x.args : x.items) visit(a.value);
      else if (x.kind === 'binary') [x.left, x.right].forEach(visit);
      else if (x.kind === 'part') visit(x.of);
      else if ('of' in x) visit(x.of);
    };
    visit(e);
    if (kinds.has('other')) throw new Untranslatable(`it is filtered by "${unknown.slice(0, 60)}", which Dynatrace adds itself`);
    if (!kinds.has('number')) {
      const names: Names = (n) => {
        const v = t.fields.get(n);
        return v?.is === 'group' ? v.dimension : n;
      };
      this.condition(e, { filter: ALL, by: [], measure: { agg: 'count' } }, names);
      t.filters.push(e);
      this.apply(t, [e], names);
      return;
    }
    if (kinds.has('group')) throw new Untranslatable('it is filtered by names and numbers at once');
    const parts = chain(e.kind === 'not' ? e.of : e, e.kind === 'not' ? 'and' : 'or');
    const row = parts.flatMap((p) => this.numberCondition(p, e.kind === 'not', leaf) ?? []);
    if (row.length === parts.length) t.conditions.push(row);
  }

  private apply(t: Table, conditions: Expr[], names: Names): void {
    for (const [key, v] of t.fields) {
      if (v.is !== 'number') continue;
      t.fields.set(key, { ...v, column: conditions.reduce((c, e) => this.where(c, (q) => this.condition(e, q, names)), v.column) });
    }
  }

  /** One comparison of a number; null when it only asks whether there is one. */
  private numberCondition(e: Expr, negative: boolean, leaf: Leaf): RowCondition[number] | null {
    if (e.kind === 'not') return this.numberCondition(e.of, !negative, leaf);
    if (e.kind === 'call' && (e.name === 'isnotnull' || e.name === 'isnull')) {
      if ((e.name === 'isnull') !== negative) throw new Untranslatable('it looks for groups without a number');
      return null;
    }
    const op = e.kind === 'binary' ? COMPARISONS[e.op] : undefined;
    if (e.kind !== 'binary' || !op) throw new Untranslatable(`its condition "${written(e).slice(0, 80)}" has nothing like it in Opsvorn`);
    const [a, b] = [this.evaluate(e.left, leaf), this.evaluate(e.right, leaf)];
    if (a.is !== 'number' || b.is !== 'number' || (a.column.value === undefined) === (b.column.value === undefined)) throw new Untranslatable(`its condition "${written(e).slice(0, 80)}" doesn't compare with a fixed number`);
    const [column, value, turned] = b.column.value !== undefined ? [a.column, b.column.value, false] : [b.column, a.column.value!, true];
    const right = turned ? ((TURNED[op] ?? op) as Compare) : op;
    return { column: this.shown('Its number', column), op: negative ? OPPOSITE[right] : right, value };
  }

  /** `summarize` after a table: groups are put together. */
  private regrouped(t: Table, args: Argument[], leaf: Leaf): Table {
    const fields = new Map<string, Value>();
    const by: string[] = [];
    for (const a of listed(option(args, 'by'))) {
      const v = this.evaluate(a.value, leaf);
      if (v.is !== 'group') throw new Untranslatable(`it is grouped by "${written(a.value).slice(0, 80)}", which Dynatrace works out itself`);
      fields.set(titleOf(a), v);
      by.push(v.dimension);
    }
    let overTime = false;
    const inner: Leaf = (e) => {
      if (e.kind !== 'call') return null;
      const of = plain(e.args)[0]?.value;
      if (e.name === 'count' && !of) return this.groupCount(t, by);
      const agg = this.aggregation(e.name, plain(e.args)[1]?.value);
      if (!agg) return /^(?:take|collect|count|stddev|variance|correlation)/.test(e.name) ? other(`"${written(e).slice(0, 60)}"`) : null;
      const v = this.evaluate(of ?? { kind: 'nothing' }, leaf);
      if (v.is !== 'number') return v.is === 'other' ? v : other(`"${written(e).slice(0, 60)}"`);
      if (v.series) overTime = true;
      return { ...v, column: this.gathered(v.column, agg, by) };
    };
    for (const a of items(plain(args))) fields.set(titleOf(a), this.evaluate(a.value, inner));
    return { fields, filters: t.filters, overTime, conditions: t.conditions };
  }

  /** The same numbers for bigger groups. */
  private gathered(c: Column, agg: MeasureAgg, by: string[]): Column {
    return this.edit(c, (q) => {
      const own = q.measure.agg;
      const adds = own === 'sum' || own === 'count' || own === 'avg';
      const fits = agg === 'sum' ? adds : agg === 'avg' ? own !== 'sum' && own !== 'count' : agg === own;
      const kept = [...new Set(by.map((d) => this.tag(q, d)))];
      if (kept.join() === [...q.by].sort((a, b) => kept.indexOf(a) - kept.indexOf(b)).join()) return q;
      if (q.around?.length || !fits) throw new Untranslatable(`it takes the ${agg === 'p50' ? 'median' : agg} of numbers that were already put together`);
      return { ...q, by: kept, measure: { ...q.measure, agg: agg === 'sum' && own === 'avg' ? 'sum' : own } };
    });
  }

  /** How many groups there are. */
  private groupCount(t: Table, by: string[]): Value {
    const first = [...t.fields.values()].find((v) => v.is === 'number');
    if (first?.is !== 'number') return other('how many things Dynatrace has found');
    if (t.conditions.length) throw new Untranslatable('it counts how many groups fulfil a condition');
    let counted = false;
    const column = this.edit(first.column, (q) => {
      if (!q.metric || q.around?.length) throw new Untranslatable('it counts groups, which Opsvorn can only do with metrics');
      counted = true;
      const kept = by.map((d) => this.tag(q, d));
      return { ...q, suffix: undefined, counts: undefined, inner: q.by, by: kept, around: [['combine', "'count'", `'${kept.join(',')}'`]] };
    });
    const only = this.only(column.text.replace(/^default_zero\((.*)\)$/, '$1'));
    if (!counted || !only) throw new Untranslatable('it counts the groups of a calculation');
    return { is: 'number', series: false, column: { ...this.ask(only), reduce: 'max' } };
  }

  /** `append`, `join` and `lookup`: columns of another query. */
  private joined(t: Table, how: string, args: Argument[]): Table {
    const from = plain(args).find((a) => a.value.kind === 'query')?.value;
    if (from?.kind !== 'query') throw new Untranslatable(`its "${how}" has no query`);
    const right = this.pipeline(from.commands);
    if (!('fields' in right) || 'source' in right) throw this.unknown(how === 'lookup' ? 'join' : how);
    const given = option(args, 'prefix');
    const chosen = listed(option(args, 'fields'));
    const prefix = how === 'append' ? '' : given?.kind === 'text' ? given.value : chosen.length ? '' : how === 'lookup' ? 'lookup.' : 'right.';
    const key = option(args, 'sourcefield') ?? option(args, 'on');
    const keyed = key && this.keyGroup(t, key);
    const fields = new Map(t.fields);
    for (const [name, v] of right.fields) {
      const pick = chosen.find((a) => fieldName(a.value) === name);
      if (chosen.length && !pick) continue;
      const title = `${prefix}${pick?.name ?? name}`;
      if (v.is === 'number') {
        const free = [title, ...Array.from({ length: 20 }, (_, i) => `${title} (${i + 2})`)].find((n) => !fields.has(n)) ?? title;
        fields.set(free, v);
      } else if (right.entities && v.is === 'group') fields.set(title, keyed ?? v);
      else if (!fields.has(title)) fields.set(title, v);
    }
    const out: Table = { ...t, fields, overTime: t.overTime || right.overTime, entities: t.entities && right.entities, conditions: [...t.conditions, ...right.conditions] };
    if (how !== 'append') {
      const names: Names = (n) => {
        const v = fields.get(n);
        return v?.is === 'group' ? v.dimension : n;
      };
      this.apply(out, right.entities ? [] : t.filters, names);
    }
    return out;
  }

  /** What two tables are joined by. */
  private keyGroup(t: Table, key: Expr): Value | undefined {
    const names: string[] = [];
    const visit = (e: Expr): void => {
      if (e.kind === 'field') names.push(e.name);
      else if (e.kind === 'part' && e.index.kind === 'field') names.push(e.index.name);
      else if (e.kind === 'binary') [e.left, e.right].forEach(visit);
      else if (e.kind === 'list') for (const a of e.items) visit(a.value);
    };
    visit(key);
    return names.map((n) => t.fields.get(n)).find((v) => v?.is === 'group');
  }

  // -------------------------------------------------------------- single rows, added up

  private summarize(rows: Rows, args: Argument[], chart: boolean): Table {
    const fields = new Map<string, Value>();
    const by: string[] = [];
    let overTime = chart;
    let span: number | undefined;
    const every_ = option(args, 'interval');
    if (every_?.kind === 'time') span = every_.seconds;
    this.times(args);
    for (const a of listed(option(args, 'by'))) {
      const e = resolved(a.value, rows.fields);
      if (e.kind === 'call' && e.name === 'bin' && TIMES.has(fieldName(e.args[0]?.value ?? { kind: 'nothing' }) ?? '')) {
        overTime = true;
        const width = e.args[1]?.value;
        if (width?.kind === 'time') span = width.seconds;
        fields.set(titleOf(a), other('times'));
        continue;
      }
      const name = this.plainField(e);
      if (!name || TIMES.has(name)) throw new Untranslatable(`it is grouped by "${written(e).slice(0, 80)}", which Dynatrace works out itself`);
      fields.set(titleOf(a), { is: 'group', dimension: name });
      by.push(name);
    }
    const q: Ask = { ...(rows.source === 'spans' ? { source: 'spans' as const } : {}), filter: rows.filter, by: [], measure: { agg: 'count' } };
    q.by = [...new Set(by.map((d) => this.tag(q, d)))];
    if (q.by.length > 4) throw new Untranslatable(`it is grouped by ${q.by.length} fields, and Opsvorn groups ${rows.source} by 4 at most`);
    if (q.by.includes('message')) throw new Untranslatable('it groups by the whole text of the lines; the Patterns view of the logs does that');
    const leaf: Leaf = (e) => {
      const c = e.kind === 'call' ? this.counted(e, q) : null;
      return c && ('is' in c ? c : { is: 'number', column: c, series: overTime });
    };
    for (const a of items(plain(args))) {
      const value = this.evaluate(resolved(a.value, rows.fields), leaf);
      if (isZero(option(args, 'default')) && value.is === 'number') value.column = call('default_zero', value.column);
      fields.set(titleOf(a), value);
    }
    return { fields, filters: [], overTime, ...(span ? { span } : {}), conditions: [] };
  }

  /** An aggregation of single rows. */
  private counted(e: Extract<Expr, { kind: 'call' }>, q: Ask): Column | Value | null {
    const args = plain(e.args);
    const of = args[0]?.value;
    const only = (condition: Expr) => this.ask({ ...q, filter: every([q.filter, this.condition(condition, q, (n) => n)]) });
    if (e.name === 'count') return this.ask(q);
    if (e.name === 'countif' && of) return only(of);
    if (/^countdistinct(?:exact|approx)?$/.test(e.name) && of) {
      const name = this.plainField(of);
      if (!name) return other(`"${written(e).slice(0, 60)}"`);
      return this.ask({ ...q, measure: { agg: 'cardinality', field: this.tag(q, name) } });
    }
    const agg = this.aggregation(e.name, args[1]?.value);
    if (!agg || !of) return /^(?:take|collect|count|stddev|variance|correlation)/.test(e.name) ? other(`"${written(e).slice(0, 60)}"`) : null;
    if (of.kind === 'call' && of.name === 'if' && (agg === 'sum' || agg === 'avg')) {
      const [condition, yes] = plain(of.args);
      const no = option(of.args, 'else') ?? plain(of.args)[2]?.value;
      if (condition && yes?.value.kind === 'number' && (isZero(no) || (agg === 'sum' && (!no || no.kind === 'nothing')))) {
        const n = combine('*', only(condition.value), constant(yes.value.value));
        return agg === 'sum' ? n : combine('/', n, this.ask(q));
      }
    }
    const scaled = this.scaled(of);
    if (!scaled) return other(`"${written(e).slice(0, 60)}"`);
    const field = this.tag(q, scaled.name);
    if (field === 'time' || TIMES.has(scaled.name)) return other('times');
    const time = q.source === 'spans' && field === '@duration';
    // Dynatrace has durations in nanoseconds.
    const c: Column = { ...this.ask({ ...q, measure: { agg, field } }), ...(time ? { scale: 1e6, unit: 'millisecond' } : {}) };
    return scaled.factor === 1 ? c : combine('*', c, constant(scaled.factor));
  }

  /** A field, perhaps multiplied by a number. */
  private scaled(e: Expr): { name: string; factor: number } | null {
    if (e.kind === 'binary' && (e.op === '*' || e.op === '/')) {
      const n = (x: Expr) => (x.kind === 'number' ? x.value : x.kind === 'time' ? x.seconds * 1e9 : 0);
      const [a, b] = [this.scaled(e.left), this.scaled(e.right)];
      if (a && n(e.right) > 0) return { ...a, factor: e.op === '*' ? a.factor * n(e.right) : a.factor / n(e.right) };
      return b && e.op === '*' && n(e.left) > 0 ? { ...b, factor: b.factor * n(e.left) } : null;
    }
    const name = this.plainField(e);
    return name ? { name, factor: 1 } : null;
  }

  /** The field whose value an expression gives, perhaps written differently. */
  private plainField(e: Expr): string | null {
    if (e.kind === 'field') return e.name;
    if (e.kind === 'each') return this.plainField(e.of);
    if (e.kind === 'part') return this.plainField(e.of);
    if (e.kind === 'list' && e.items.length === 1) return this.plainField(e.items[0]!.value);
    if (e.kind !== 'call') return null;
    if (e.name === 'entityattr' || e.name === 'getnodefield') return e.args[1] && isGroupName(e.args[1].value) ? this.plainField(e.args[0]!.value) : null;
    if (!TEXTS.has(e.name)) return null;
    const names = [...new Set(plain(e.args).map((a) => this.plainField(a.value)).filter((n): n is string => !!n))];
    return names.length === 1 || (e.name === 'coalesce' && names.length) ? names[0]! : null;
  }

  // -------------------------------------------------------------- numbers

  private evaluate(e: Expr, leaf: Leaf): Value {
    const known = leaf(e);
    if (known) return this.short(known);
    switch (e.kind) {
      case 'number':
        return { is: 'number', column: constant(e.value), series: false };
      case 'time':
        return { is: 'time', seconds: e.seconds };
      case 'variable': {
        const value = Number(this.opts.variables?.get(e.name)?.value || Number.NaN);
        if (Number.isNaN(value)) return other(`the variable "${e.name}"`);
        this.todos.add(`The number of the variable "${e.name}" is written into the queries as ${value}`);
        return { is: 'number', column: constant(value), series: false };
      }
      case 'negative': {
        const v = this.evaluate(e.of, leaf);
        return v.is === 'number' ? { ...v, column: combine('*', v.column, constant(-1)) } : v;
      }
      case 'each':
        return this.evaluate(e.of, leaf);
      case 'list':
        return e.items.length === 1 ? this.evaluate(e.items[0]!.value, leaf) : other('lists');
      case 'binary':
        return this.short(this.calculated(e, leaf));
      case 'call':
        return this.short(this.function(e, leaf));
      case 'part': {
        const v = this.evaluate(e.of, leaf);
        return v.is === 'group' ? v : other(`"${written(e).slice(0, 60)}"`);
      }
      default:
        return other(`"${written(e).slice(0, 60)}"`);
    }
  }

  private short(v: Value): Value {
    if (v.is !== 'number') return v;
    if (v.column.problem) return other(v.column.problem);
    if (v.column.text.length > MAX_FORMULA) throw new Untranslatable('its formula is too long');
    return v;
  }

  private calculated(e: Extract<Expr, { kind: 'binary' }>, leaf: Leaf): Value {
    if (!['+', '-', '*', '/'].includes(e.op)) return other('the result of a comparison');
    const [a, b] = [this.evaluate(e.left, leaf), this.evaluate(e.right, leaf)];
    const per = (v: Value) => (v.is === 'time' ? v.seconds * 1e9 : v.is === 'number' ? v.column.value : undefined);
    if (a.is === 'length' && (e.op === '/' || e.op === '*') && per(b)) return { is: 'length', perSecond: e.op === '/' ? a.perSecond / per(b)! : a.perSecond * per(b)! };
    if (b.is === 'length' && e.op === '/' && a.is === 'number') return { ...a, column: { ...this.rate(a.column, 1 / b.perSecond), reduce: undefined } };
    if (a.is === 'other') return a;
    if (b.is === 'other') return b;
    const number = (v: Value): Extract<Value, { is: 'number' }> | null => (v.is === 'number' ? v : v.is === 'time' ? { is: 'number', column: constant(v.seconds * 1e9), series: false } : null);
    const [x, y] = [number(a), number(b)];
    if (!x || !y) return a.is === 'group' && b.is !== 'group' ? a : other(`"${written(e).slice(0, 60)}"`);
    const column = combine(e.op, x.column, y.column);
    const precision = Math.max(x.column.precision ?? -1, y.column.precision ?? -1);
    return { is: 'number', column: precision >= 0 ? { ...column, precision } : column, series: x.series || y.series };
  }

  private function(e: Extract<Expr, { kind: 'call' }>, leaf: Leaf): Value {
    const args = plain(e.args);
    const first = args[0]?.value;
    const unknown = other(`"${written(e).slice(0, 60)}"`);
    if (!first) return unknown;
    if (e.name === 'if') return this.chosen(e, leaf) ?? unknown;
    if (e.name === 'entityattr' || e.name === 'getnodefield') return args[1] && isGroupName(args[1].value) ? this.evaluate(first, leaf) : unknown;
    const values = args.map((a) => this.evaluate(a.value, leaf));
    const v = values[0]!;
    if (e.name === 'coalesce') {
      const known = values.find((x) => x.is === 'group' || (x.is === 'number' && x.column.value === undefined));
      return known?.is === 'number' && isZero(args[args.length - 1]!.value) ? { ...known, column: call('default_zero', known.column) } : (known ?? unknown);
    }
    if (v.is !== 'number') {
      if (v.is === 'length' && SAME.has(e.name)) return v;
      const groups = values.filter((x) => x.is === 'group');
      return TEXTS.has(e.name) && groups.length === 1 ? groups[0]! : v.is === 'other' && SAME.has(e.name) ? v : unknown;
    }
    if (SAME.has(e.name)) return v;
    if (REDUCERS[e.name]) return { ...v, series: false, column: v.series ? { ...v.column, reduce: REDUCERS[e.name] } : v.column };
    if (MOVING[e.name]) {
      const points = args[1]?.value.kind === 'number' ? args[1].value.value : 5;
      this.todos.add(`Dynatrace smoothed over ${points} points of a chart, Opsvorn over ${durationText(Math.round(points) * 60)}`);
      return { ...v, column: this.wrap(v.column, 'it smooths a chart', 'moving_rollup', `'${durationText(Math.max(1, Math.round(points)) * 60)}'`, `'${MOVING[e.name]}'`) };
    }
    switch (e.name) {
      case 'arraycumulativesum':
        return { ...v, column: this.wrap(v.column, 'it adds up from the start of the time range', 'cumsum') };
      case 'arraydelta':
        return { ...v, column: this.wrap(v.column, 'it shows how much a value changed', 'diff') };
      case 'arrayremovenulls':
        return v;
      case 'round':
      case 'floor':
      case 'ceil':
      case 'trunc':
      case 'bin': {
        const digits = option(e.args, 'decimals') ?? (e.name === 'round' ? args[1]?.value : undefined);
        return { ...v, column: { ...v.column, precision: digits?.kind === 'number' ? Math.min(6, Math.max(0, Math.round(digits.value))) : 0 } };
      }
      case 'abs':
      case 'sqrt':
      case 'log2':
      case 'log10':
        return { ...v, column: call(e.name, v.column) };
      default:
        return unknown;
    }
  }

  /** `if(b > 0, a / b, else: 0)`: a number, and what stands for it when there is none. */
  private chosen(e: Extract<Expr, { kind: 'call' }>, leaf: Leaf): Value | null {
    const args = plain(e.args);
    const condition = args[0]!.value;
    const otherwise = option(e.args, 'else') ?? args[2]?.value;
    const guard =
      (condition.kind === 'call' && /^is(?:not)?null$/.test(condition.name)) ||
      (condition.kind === 'binary' && COMPARISONS[condition.op] && [condition.left, condition.right].some((x) => isZero(x) || x.kind === 'nothing'));
    if (!guard) return null;
    const [yes, no] = [args[1]?.value, otherwise].map((x) => (x ? this.evaluate(x, leaf) : null));
    const real = [yes, no].filter((v): v is Extract<Value, { is: 'number' }> => v?.is === 'number' && v.column.value === undefined);
    if (real.length !== 1) return null;
    const rest = real[0] === yes ? otherwise : args[1]?.value;
    if (rest && rest.kind !== 'nothing' && !isZero(rest)) return null;
    return isZero(rest) ? { ...real[0]!, column: call('default_zero', real[0]!.column) } : real[0]!;
  }

  // -------------------------------------------------------------- conditions

  protected override tag(q: Ask, dimension: string): string {
    if (q.metric) return super.tag(q, dimension);
    if (q.source !== 'spans') return logField(dimension);
    return Object.hasOwn(SPAN_FIELDS, dimension) ? SPAN_FIELDS[dimension]! : spanField(dimension);
  }

  private condition(e: Expr, q: Ask, names: Names): Out {
    switch (e.kind) {
      case 'truth':
        return e.value ? ALL : NONE;
      case 'not': {
        const c = this.condition(e.of, q, names);
        return c === SILENT ? SILENT : none(c);
      }
      case 'list':
        return this.both(e.items.map((a) => a.value), q, names, every);
      case 'binary':
        if (e.op === 'and') return this.both(chain(e, 'and'), q, names, every);
        if (e.op === 'or') return this.both(chain(e, 'or'), q, names, some);
        return this.comparison(e, q, names);
      case 'call':
        return this.test(e, q, names);
      case 'field':
      case 'part':
      case 'each':
        return this.compared(e, 'is', [{ kind: 'truth', value: true }], q, names);
      default:
        throw this.strange(e);
    }
  }

  private strange(e: Expr): Untranslatable {
    return new Untranslatable(`its condition "${written(e).replace(/\s+/g, ' ').slice(0, 90)}" has nothing like it in Opsvorn`);
  }

  private both(parts: Expr[], q: Ask, names: Names, join: (list: Out[]) => Out): Out {
    const said = parts.map((p) => this.condition(p, q, names)).filter((c) => c !== SILENT);
    return said.length ? join(said) : SILENT;
  }

  private comparison(e: Extract<Expr, { kind: 'binary' }>, q: Ask, names: Names): Out {
    const fixed = (x: Expr) => ['text', 'number', 'truth', 'time', 'nothing', 'variable'].includes(x.kind);
    if (e.op === 'in') return this.among(e.left, [e.right], q, names);
    let { op, left, right } = e;
    if (fixed(left) && !fixed(right)) [op, left, right] = [TURNED[op] ?? op, right, left];
    if (fixed(left)) return SILENT;
    const name = this.plainField(left);
    if (name && TIMES.has(names(name))) {
      const ago = secondsAgo(right);
      if (ago && op.startsWith('>')) this.window = Math.round(ago);
      return SILENT;
    }
    if (op === '~') return this.compared(left, 'has', [right], q, names);
    if (right.kind === 'nothing') return op === '==' ? none(this.compared(left, 'any', [], q, names)) : this.compared(left, 'any', [], q, names);
    if (op === '==' || op === '!=') {
      const c = this.compared(left, 'is', [right], q, names);
      return op === '==' || c === SILENT ? c : none(c);
    }
    if (left.kind === 'call' && left.name === 'arraysize') return SILENT;
    if (!name || !['<', '<=', '>', '>='].includes(op)) throw this.strange(e);
    return this.range_(e, this.tag(q, names(name)), op, right, q);
  }

  /** `status_code >= 500` */
  private range_(e: Expr, field: string, op: string, right: Expr, q: Ask): Out {
    const n = right.kind === 'number' ? right.value : right.kind === 'time' ? right.seconds * 1e9 : right.kind === 'negative' && right.of.kind === 'number' ? -right.of.value : Number.NaN;
    if (Number.isNaN(n)) throw this.strange(e);
    if (q.metric) {
      // Tags are text, but the classes of status codes can be told by their first digit.
      if (!/status_?code$/i.test(field) || n % 100 || n < 100 || n > 500 || (op !== '>=' && op !== '<')) throw new Untranslatable(`it compares ${field} with a number, and tags are text in Opsvorn`);
      const classes = [1, 2, 3, 4, 5].filter((c) => (op === '>=' ? c * 100 >= n : c * 100 < n));
      return some(classes.map((c) => term(`${field}:${c}*`)));
    }
    return term(`${field}:${op}${field === '@duration' && q.source === 'spans' ? n / 1e6 : n}`);
  }

  private test(e: Extract<Expr, { kind: 'call' }>, q: Ask, names: Names): Out {
    const args = plain(e.args).map((a) => a.value);
    const [first, ...more] = args;
    if (!first) throw this.strange(e);
    switch (e.name) {
      case 'not': {
        const c = this.condition(first, q, names);
        return c === SILENT ? c : none(c);
      }
      case 'in':
        return this.among(first, more, q, names);
      case 'matchesvalue':
        return this.compared(first, 'like', more, q, names);
      case 'like': {
        const patterns = more.map((x): Expr => (x.kind === 'text' ? { kind: 'text', value: x.value.replace(/%/g, '*').replace(/(?<!\\)_/g, '?') } : x));
        return this.compared(first, 'like', patterns, q, names);
      }
      case 'contains':
        return this.compared(first, 'has', more, q, names);
      case 'matchesphrase':
        return this.compared(first, 'says', more, q, names);
      case 'startswith':
        return this.compared(first, 'starts', more, q, names);
      case 'endswith':
        return this.compared(first, 'ends', more, q, names);
      case 'isnotnull':
        return this.compared(first, 'any', [], q, names);
      case 'isnull':
        return none(this.compared(first, 'any', [], q, names));
      case 'istrueornull':
        return none(this.compared(first, 'is', [{ kind: 'truth', value: false }], q, names));
      case 'isfalseornull':
        return none(this.compared(first, 'is', [{ kind: 'truth', value: true }], q, names));
      case 'iany':
        return this.condition(first, q, names);
      case 'coalesce':
        return this.condition(first, q, names);
      case 'if': {
        // `if($all, true, else: x == 1)`
        const otherwise = option(e.args, 'else') ?? more[1];
        const said = [more[0], otherwise].filter((x): x is Expr => !!x && x.kind !== 'truth' && x.kind !== 'nothing');
        if (said.length === 1) return this.condition(said[0]!, q, names);
        throw this.strange(e);
      }
      default:
        throw this.strange(e);
    }
  }

  /** `in(k8s.namespace.name, {"a", "b"})`, `in(x, array($v))`, `x in [fetch …]` */
  private among(field: Expr, values: Expr[], q: Ask, names: Names): Out {
    const flat = (list: Expr[]): Expr[] => list.flatMap((v) => (v.kind === 'list' ? flat(v.items.map((a) => a.value)) : v.kind === 'call' && v.name === 'array' ? flat(v.args.map((a) => a.value)) : [v]));
    const all = flat(values);
    // `in("everything", $choice)`: another way to leave a condition out.
    if (field.kind === 'text' || field.kind === 'variable') {
      const [array] = all;
      if (all.length !== 1 || array?.kind === 'variable') return SILENT;
      return this.compared(array!, 'is', [field], q, names);
    }
    const [query] = all;
    if (query?.kind === 'query') return this.found(field, query.commands, q, names);
    if (!all.length) return NONE;
    return this.compared(field, 'is', all, q, names);
  }

  /** What a list of Dynatrace's entities was filtered by, as a condition on their names. */
  private found(field: Expr, commands: Command[], q: Ask, names: Names): Out {
    const [first, ...rest] = commands;
    const what = first && (first.name === 'fetch' ? (fieldName(plain(first.args)[0]?.value ?? { kind: 'nothing' }) ?? '') : first.name === 'smartscapenodes' ? 'dt.smartscape.' : '');
    const name = this.plainField(field);
    if (!what || !name || !/^dt\.(?:entity|smartscape)\./.test(what)) throw new Untranslatable('it is filtered by the result of another query');
    const inner: Names = (n) => (/^(?:id|entity\.name|name|dt\.entity\.\w+)$/.test(n) ? names(name) : n);
    const said = rest.flatMap((c) => {
      if (c.name !== 'filter' && c.name !== 'filterout') return [];
      const o = this.both(items(c.args).map((a) => a.value), q, inner, every);
      return o === SILENT ? [] : [c.name === 'filter' ? o : none(o)];
    });
    return said.length ? every(said) : SILENT;
  }

  /** The text of a fixed value or a variable. */
  private word(e: Expr): string {
    switch (e.kind) {
      case 'text':
        return e.value;
      case 'number':
      case 'truth':
        return String(e.value);
      case 'variable': {
        const v = this.opts.variables?.get(e.name);
        if (!v) throw new Untranslatable(`it uses the variable "${e.name}", which the dashboard doesn't have`);
        return markVariable(v.name);
      }
      case 'call':
        if (e.name === 'concat') return plain(e.args).map((a) => this.word(a.value)).join('');
        if (TEXTS.has(e.name) && e.args[0]) return e.name === 'lower' ? this.word(e.args[0].value).toLowerCase() : this.word(e.args[0].value);
        break;
      case 'list':
        if (e.items.length === 1) return this.word(e.items[0]!.value);
    }
    throw new Untranslatable(`it compares with "${written(e).slice(0, 80)}", which isn't a fixed value`);
  }

  private compared(left: Expr, how: 'is' | 'has' | 'says' | 'starts' | 'ends' | 'any' | 'like', values: Expr[], q: Ask, names: Names): Out {
    const inner = this.plainField(left);
    if (!inner) throw new Untranslatable(`it is filtered by "${written(left).slice(0, 80)}", which Dynatrace works out itself`);
    const name = names(inner);
    if (/^(?:tags|entity\.(?:tags|customized_name|detected_name)|managementZones|dt\.system\.bucket|dt\.security_context|dt\.cost\.\w+)$/.test(name)) {
      if (/tags$|Zones$/.test(name) && !this.zones) {
        this.zones = true;
        this.todos.add(`Dynatrace showed only what has certain ${/tags$/.test(name) ? 'tags' : 'management zones'}: filter by your own tags, such as env or team, instead`);
      }
      return SILENT;
    }
    if (left.kind === 'call' && /^entity(?:attr)$/.test(left.name) && !isGroupName(left.args[1]?.value ?? { kind: 'nothing' })) return SILENT;
    if (how === 'any') return this.tested(q, name, 'any', '');
    const flat = values.flatMap((v) => (v.kind === 'list' ? v.items.map((a) => a.value) : v.kind === 'call' && v.name === 'array' ? v.args.map((a) => a.value) : [v]));
    const parts = flat.map((v) => {
      const text = this.word(v);
      if (how !== 'like') return this.tested(q, name, how, text);
      const m = /^(\**)([\s\S]*?)(\**)$/.exec(text)!;
      return m[2] ? this.tested(q, name, m[1] ? (m[3] ? 'has' : 'ends') : m[3] ? 'starts' : 'is', m[2]) : this.tested(q, name, 'any', '');
    });
    return some(parts);
  }

  private tested(q: Ask, name: string, way: 'is' | 'has' | 'says' | 'starts' | 'ends' | 'any', text: string): Out {
    const how = way === 'says' ? 'has' : way;
    const chosen = hasVariable(text);
    if (chosen && how !== 'is') {
      // Only searches of logs and spans can have a variable inside a longer text.
      if (q.metric || /[^\uE000-\uE001\w-]/.test(text)) {
        const [, own] = /\uE000([^\uE001]*)\uE001/.exec(text)!;
        const value = [...(this.opts.variables?.values() ?? [])].find((v) => v.name === own)?.value;
        this.todos.add(`The variable "${own}" stood for a part of ${name}, which only whole values can: ${value ? `its queries look for "${value}"` : 'that condition was left out'}`);
        if (!value) return SILENT;
        return this.tested(q, name, way, text.replace(`\uE000${own}\uE001`, value));
      }
    }
    if (q.metric) return this.value(q, name, how, text);
    const field = this.tag(q, name);
    if (q.source === 'spans') {
      if (name === 'request.is_failed' || (name === 'span.status_code' && how === 'is')) return /^(?:true|error)$/i.test(text) ? term('status:error') : none(term('status:error'));
      if (name === 'request.is_root_span') return text === 'true' ? term(ENTRY) : none(term(ENTRY));
    } else if (field === 'message') return how === 'any' ? ALL : way === 'says' && /\w/.test(text) && !text.includes('*') ? term(phrase(text)) : this.message(how, text);
    else if (field === 'status' && how !== 'any') return term(`status:${searchValue(statusValue(text), false)}`);
    if (how !== 'any' && !chosen && /[*?]/.test(text)) return term(`${field}:${searchValue(`${how === 'is' || how === 'starts' ? '' : '*'}${text}${how === 'is' || how === 'ends' ? '' : '*'}`, true)}`);
    return this.value(q, name, how, text);
  }

  /** Lines with a text in them. */
  private message(how: string, text: string): Out {
    const words = text.split(/\*+/).map((w) => w.trim()).filter(Boolean);
    if (!words.length) return ALL;
    if (how === 'starts' || how === 'ends' || how === 'is') this.todos.add(`Dynatrace looked for "${text.replace(/[\uE000\uE001]/g, '').slice(0, 60)}" at one place of the line, Opsvorn looks for it anywhere`);
    return every(words.map((w) => term(containing(w))));
  }
}

export const translateDql = (text: string, opts: DqlOptions = {}): QueryResult => new Dql(opts).run(parseDql(text));
