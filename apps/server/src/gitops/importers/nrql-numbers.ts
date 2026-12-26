// The aggregate functions of NRQL as measured queries and formulas of Opsvorn.

import type { MeasureAgg } from '../../shared/query';
import { broken, call, type Column, combine, constant, every, NONE, type Out, per, term } from './columns';
import { metricTitle, percentile } from './metric-selector';
import { type Found, metricTable, OTHERS, type Source, type Table } from './newrelic-names';
import { APDEX_T, type Ask, Conditions } from './nrql-conditions';
import type { NrqlExpr } from './nrqlparse';
import { Untranslatable } from './promparse';

export type NrqlCall = Extract<NrqlExpr, { t: 'call' }>;

const MEASURES: Record<string, MeasureAgg> = { average: 'avg', avg: 'avg', sum: 'sum', min: 'min', max: 'max', latest: 'avg', median: 'p50' };
const PARTS: Record<string, MeasureAgg | 'latest'> = { count: 'count', sum: 'sum', total: 'sum', average: 'avg', avg: 'avg', min: 'min', max: 'max', latest: 'latest' };
const PLAIN = /^(?:numeric|string|boolean|tonumber|tostring|toboolean|lower|upper|trim)$/;

/** Functions that Opsvorn has nothing for, and what to do instead. */
const WITHOUT: Record<string, string> = {
  earliest: 'it shows the first value of the time range',
  stddev: 'it shows how far values are apart',
  stdvar: 'it shows how far values are apart',
  lookup: 'it reads a table that was uploaded to New Relic',
  bytecountestimate: 'it is about how much data New Relic was sent',
  funnel: 'it is a funnel of steps',
  keyset: 'it lists the attributes of events, which Opsvorn shows next to every search',
  cdfpercentage: 'it shows the share of values under a limit',
  predictlinear: 'it forecasts a value: add a forecast monitor',
  capture: 'it reads a part of a text: add a log pipeline that makes it an attribute, and use that',
  aparse: 'it reads a part of a text: add a log pipeline that makes it an attribute, and use that',
  latestrate: 'it shows the rate between the last two values',
  bucketpercentile: 'it reads the buckets of a histogram',
  histogrampercentile: 'it reads the buckets of a histogram',
};
export const AGGREGATE = /^(?:count|average|avg|sum|min|max|latest|earliest|median|percentile|uniquecount|cardinality|uniques|percentage|filter|rate|apdex|derivative|histogram|histogrampercentile|bucketpercentile|irate|increase|stddev|stdvar|bytecountestimate|funnel|keyset|cdfpercentage|predictlinear|latestrate)$/;

/** What a fixed calculation comes to. */
export function fixedNumber(e: NrqlExpr): number | null {
  if (e.t === 'number') return e.value;
  if (e.t === 'neg') return fixedNumber(e.of) === null ? null : -fixedNumber(e.of)!;
  if (e.t === 'text' && /^-?\d+(?:\.\d+)?$/.test(e.value)) return Number(e.value);
  if (e.t !== 'bin' || !'+-*/'.includes(e.op)) return null;
  const [left, right] = [fixedNumber(e.left), fixedNumber(e.right)];
  if (left === null || right === null) return null;
  return { '+': left + right, '-': left - right, '*': left * right, '/': left / right }[e.op as '+'];
}

const INSTANCES = 'apm.service.instance.count';
/** New Relic turns the average of a service's instances into their sum by multiplying it with their number. */
const isInstances = (e: NrqlExpr): boolean => e.t === 'call' && /^(?:rate|count|uniquecount|sum)$/.test(e.name) && !!e.args[0] && (isInstances(e.args[0].value) || (e.args[0].value.t === 'field' && e.args[0].value.name === INSTANCES));

const only = (text: string): Out => ({ text, kind: text.includes(' ') ? 'and' : 'term' });

export abstract class Numbers extends Conditions {
  /** The event types the query reads. */
  protected readonly places: Array<{ name: string; table: Table }> = [];
  /** It reads metrics, whose names say where they are. */
  protected metrics = false;
  /** The Azure resource type the query names. */
  protected azure?: string;
  /** The metric that a condition names. */
  protected metric?: string;
  /** The columns of a query inside this one. */
  protected inner?: Map<string, Column>;
  /** That query has a number for each moment instead of each group. */
  protected apart = false;
  /** That query has every single series, so its result can be grouped by any attribute. */
  protected each?: Table;

  protected abstract groups(table: Table): string[];

  /** A calculation with aggregated numbers. */
  protected column(e: NrqlExpr, conditions: NrqlExpr[]): Column {
    const fixed = fixedNumber(e);
    if (fixed !== null) return constant(fixed);
    if (e.t === 'neg') return combine('-', constant(0), this.column(e.of, conditions));
    if (e.t === 'call') return this.called(e, conditions);
    if (e.t === 'bin' && '+-*/'.includes(e.op)) {
      const each = e.op === '*' ? (isInstances(e.right) ? e.left : isInstances(e.left) ? e.right : null) : null;
      if (each) return this.edit(this.column(each, conditions), (q) => (q.measure.agg === 'avg' ? { ...q, measure: { ...q.measure, agg: 'sum' } } : q));
      const added = e.op === '*' ? this.series(e.left, e.right) : null;
      if (added) return { ...this.edit(this.number(added, 'sum', conditions), (q) => (q.suffix === '.as_count()' ? { ...q, counts: undefined, suffix: undefined } : q)), additive: undefined };
      return combine(e.op, this.column(e.left, conditions), this.column(e.right, conditions));
    }
    throw new Untranslatable(e.t === 'field' ? `it lists the single values of "${e.name}"` : 'it shows something that is not a number');
  }

  /** `average(x) * cardinality(x)`, New Relic's way to add up all series of a metric. */
  private series(a: NrqlExpr, b: NrqlExpr): NrqlExpr | null {
    if (a.t !== 'call' || b.t !== 'call') return null;
    if (/^(?:cardinality|uniquecount)$/.test(a.name)) return this.series(b, a);
    const [x, y] = [a.args[0]?.value, b.args[0]?.value];
    return /^(?:average|avg|latest)$/.test(a.name) && b.name === 'cardinality' && x?.t === 'field' && y?.t === 'field' && x.name === y.name ? x : null;
  }

  protected edit(c: Column, change: (q: Ask) => Ask): Column {
    return c.problem ? c : { ...c, text: this.change(c.text, change) };
  }

  private called(e: NrqlCall, conditions: NrqlExpr[]): Column {
    const plain = e.args.filter((a) => !a.name && a.value.t !== 'where').map((a) => a.value);
    const when = e.args.map((a) => a.value).find((v) => v.t === 'where');
    const first = plain[0] ?? { t: 'all' };
    const own = Object.hasOwn(MEASURES, e.name) ? MEASURES[e.name] : undefined;
    if (own) {
      const c = this.number(first, own, conditions);
      return e.name === 'latest' ? { ...c, reduce: 'last' } : own === 'min' || own === 'max' ? { ...c, reduce: own } : c;
    }
    switch (e.name) {
      case 'count':
        return this.counted(when && !plain.length ? { t: 'all' } : first, when ? [...conditions, when] : conditions);
      case 'cardinality':
        // Of a metric it is the number of its series.
        if (this.metrics && !this.inner && (first.t === 'all' || (first.t === 'field' && !OTHERS.things![this.tag(OTHERS, first.name)]))) return this.counted(first, conditions);
        return this.unique(first, conditions);
      case 'uniquecount':
        return this.unique(first, conditions);
      case 'percentile':
        return this.number(first, percentile(plain[1] ? (fixedNumber(plain[1]) ?? 95) : 95), conditions);
      case 'filter':
        return this.column(first, when ? [...conditions, when] : conditions);
      case 'percentage':
        if (!when) throw new Untranslatable('it shows a percentage without saying of what');
        return this.share(first, when, conditions);
      case 'rate':
        return isInstances(first) ? this.column(first, conditions) : this.rate(this.column(first, conditions), plain[1]?.t === 'time' ? plain[1].seconds : 60);
      case 'irate':
      case 'increase':
        return this.rate(this.number(first, 'sum', conditions), e.name === 'irate' ? 1 : plain[1]?.t === 'time' ? plain[1].seconds : 60);
      case 'derivative': {
        const c = this.edit(this.column(first.t === 'call' ? first : { t: 'call', name: 'average', args: [{ value: first }] }, conditions), (q) => {
          if (!q.metric) throw new Untranslatable('it shows how fast a number of logs or spans changes');
          return { ...q, counts: undefined, suffix: undefined, around: [...(q.around ?? []), ['derivative']] };
        });
        return combine('*', c, constant(plain[1]?.t === 'time' ? plain[1].seconds : 60));
      }
      case 'apdex': {
        const limit = e.args.find((a) => a.name === 't')?.value ?? plain[1];
        return this.apdex(limit ? (fixedNumber(limit) ?? APDEX_T / 1000) * 1000 : APDEX_T, conditions);
      }
      case 'round': {
        const digits = plain[1] ? fixedNumber(plain[1]) : 0;
        return { ...this.column(first, conditions), precision: Math.min(Math.max(Math.round(digits ?? 0), 0), 6) };
      }
      case 'floor':
      case 'ceil':
        return { ...this.column(first, conditions), precision: 0 };
      case 'abs':
      case 'sqrt':
      case 'log2':
      case 'log10':
        return call(e.name, this.column(first, conditions));
      case 'clamp_max':
      case 'clamp_min':
        return call(e.name === 'clamp_max' ? 'min' : 'max', this.column(first, conditions), this.column(plain[1] ?? { t: 'number', value: 0 }, conditions));
      case 'numeric':
      case 'string':
        return this.column(first, conditions);
      case 'getfield':
        return this.number(e, 'avg', conditions);
      case 'if':
      case 'conditional': {
        // if(latest(x) = 1, 'OK', 'FAIL') is about the number in its condition.
        const asked = first.t === 'bin' && !/^(?:and|or|[-+*/])$/.test(first.op) ? first.left : first;
        const shown = plain.slice(1).map((x) => (x.t === 'text' ? `"${x.value}"` : ''));
        if (asked.t !== 'call' || !AGGREGATE.test(asked.name) || shown.some((x) => !x)) throw new Untranslatable('it chooses between two results with if()');
        this.todos.add(`It showed ${shown.join(' or ')}; now it shows the number that decides which`);
        return this.column(asked, conditions);
      }
    }
    throw new Untranslatable(WITHOUT[e.name] ?? `it uses ${e.name}(), which has no counterpart`);
  }

  /** What an aggregate function is given: an attribute, or a calculation with one. */
  protected number(e: NrqlExpr, agg: MeasureAgg, conditions: NrqlExpr[]): Column {
    if (e.t === 'field') return this.inner ? this.regrouped(e.name, agg) : this.attribute(e.name, agg, conditions);
    const fixed = fixedNumber(e);
    if (e.t === 'bin' && e.op === 'or') return this.number({ t: 'field', name: this.named(e) }, agg, conditions);
    if (fixed !== null) return agg !== 'sum' ? constant(fixed) : fixed === 1 ? this.counted({ t: 'all' }, conditions) : combine('*', this.counted({ t: 'all' }, conditions), constant(fixed));
    if (e.t === 'bin' && '+-*/'.includes(e.op)) {
      const [left, right] = [fixedNumber(e.left), fixedNumber(e.right)];
      if (right !== null && (agg !== 'sum' || /[*/]/.test(e.op))) return combine(e.op, this.number(e.left, agg, conditions), constant(right));
      if (left !== null && e.op === '*') return combine('*', this.number(e.right, agg, conditions), constant(left));
      if (left !== null && agg === 'avg') return combine(e.op, constant(left), this.number(e.right, agg, conditions));
      if (/[+-]/.test(e.op) && /^(?:avg|sum)$/.test(agg)) return combine(e.op, this.number(e.left, agg, conditions), this.number(e.right, agg, conditions));
      if (e.op === '/' && /^(?:avg|max|p\d+)$/.test(agg)) {
        this.todos.add('The average of a ratio became the ratio of two averages, which can differ a little');
        return combine('/', this.number(e.left, agg, conditions), this.number(e.right, 'avg', conditions));
      }
      throw new Untranslatable('it calculates with the attributes of single events');
    }
    if (e.t !== 'call') throw new Untranslatable('it measures something that is not a number');
    const [first, second, third] = e.args.map((a) => a.value);
    if (PLAIN.test(e.name) && first) return this.number(first, agg, conditions);
    if (/^(?:round|floor|ceil|abs)$/.test(e.name) && first) return this.number(first, agg, conditions);
    if (e.name === 'getfield' && first) {
      const part = second?.t === 'text' || second?.t === 'field' ? PARTS[second.t === 'text' ? second.value : second.name] : undefined;
      if (!part) throw new Untranslatable('it reads a part of a metric that Opsvorn has no name for');
      return part === 'latest' ? { ...this.number(first, 'avg', conditions), reduce: 'last' } : part === 'count' ? this.counted(first, conditions) : this.number(first, part, conditions);
    }
    if (/^(?:if|conditional)$/.test(e.name) && first && second) {
      const nothing = !third || third.t === 'nothing' || (agg === 'sum' && fixedNumber(third) === 0);
      if (nothing) return this.number(second, agg, [...conditions, first]);
      if (agg === 'sum') return combine('+', this.number(second, agg, [...conditions, first]), this.number(third, agg, [...conditions, { t: 'not', of: first }]));
    }
    throw new Untranslatable(WITHOUT[e.name] ?? `it measures the result of ${e.name}() for every event`);
  }

  private attribute(name: string, agg: MeasureAgg, conditions: NrqlExpr[]): Column {
    if (this.metrics) {
      const { table, source } = this.found(name);
      return this.from(table, source, agg, conditions);
    }
    const place = this.places.find((p) => Object.hasOwn(p.table.numbers, name)) ?? (this.places.length === 1 ? this.places[0] : undefined);
    if (!place) throw new Untranslatable(`it reads "${name}" from several event types`);
    this.current = place.name;
    const known = Object.hasOwn(place.table.numbers, name) ? place.table.numbers[name] : undefined;
    if (!known && (Object.hasOwn(place.table.tags, name) || name === 'timestamp') && agg !== 'count') throw new Untranslatable(`it shows ${name === 'timestamp' ? 'a time' : `the text of "${name}"`}, and Opsvorn's charts and tables only have numbers`);
    if (known) return this.from(place.table, known, agg, conditions);
    const why = place.table.without?.find(([re]) => re.test(name))?.[1];
    if (place.table.store === 'metrics' || why) throw new Untranslatable(`it uses "${name}"${why ? `: ${why}` : `, which ${place.table.what} don't have in Opsvorn`}`);
    return this.from(place.table, { field: this.tag(place.table, name) }, agg, conditions);
  }

  protected found(name: string): Found {
    const found = metricTable(name, this.azure);
    if ('refused' in found) throw new Untranslatable(found.refused);
    return found;
  }

  /** The query for what a table holds. */
  protected from(table: Table, s: Source, agg: MeasureAgg, conditions: NrqlExpr[]): Column {
    if (s.hint) this.todos.add(s.hint);
    // How often something happened, asked of a metric that says how often it happens in a minute.
    if (s.metric && s.every && agg === 'count') return this.from(table, { ...s, every: undefined, counts: true }, 'sum', conditions);
    const filter = every([...(table.base ? [only(table.base)] : []), ...(s.only ? [only(s.only)] : []), this.filter(conditions, table)]);
    if (filter === NONE) return broken('nothing matches its conditions');
    const by = this.groups(table);
    let use = s.agg ?? agg;
    if (!s.metric) {
      const c = this.ask({ ...(table.store === 'spans' ? { source: 'spans' as const } : {}), filter, by, measure: s.agg ? { agg: s.agg } : s.field && agg !== 'count' ? { agg, field: s.field } : { agg: 'count' } });
      return this.finished(s.every && agg !== 'count' ? per(c, s.every) : c, s, agg);
    }
    if (/^p\d/.test(use) && !s.values) {
      this.todos.add(`Percentiles need every single value, which Opsvorn doesn't have of ${s.metric}: the ${use === 'p50' ? 'average' : 'maximum'} is shown instead`);
      use = use === 'p50' ? 'avg' : 'max';
    }
    const events = (s.counts && (use === 'sum' || use === 'count')) || (s.values && use === 'count');
    const q: Ask = { metric: s.metric, filter, by, measure: { agg: s.rising || (s.counts && use === 'count') ? 'sum' : use } };
    if (s.used) q.used = true;
    if (s.every) q.suffix = '.as_rate()';
    else if (s.rising) Object.assign(q, { counts: true, around: [['monotonic_diff']] });
    else if (events) Object.assign(q, { counts: true, suffix: '.as_count()' });
    let c = this.ask(q);
    if (s.minus) c = combine('-', c, this.ask({ ...q, metric: s.minus }));
    if (s.over) c = combine('/', c, this.ask({ ...q, metric: s.over }));
    if (s.rest) c = combine('-', constant(s.unit === 'fraction' ? 1 : 100), c);
    return this.finished(s.every && s.every !== 1 ? combine('*', c, constant(s.every)) : c, s, agg);
  }

  private finished(c: Column, s: Source, agg: MeasureAgg): Column {
    if (agg === 'count' || agg === 'cardinality' || (!s.unit && s.scale === undefined)) return c;
    return { ...c, ...(s.unit ? { unit: s.unit } : {}), scale: s.scale ?? 1 };
  }

  protected counted(of: NrqlExpr, conditions: NrqlExpr[]): Column {
    if (of.t === 'where') return this.counted({ t: 'all' }, [...conditions, of]);
    if (of.t === 'call' && /^(?:if|conditional)$/.test(of.name) && of.args[0]) return this.counted({ t: 'all' }, [...conditions, of.args[0].value]);
    if (of.t === 'call' && of.args[0] && (PLAIN.test(of.name) || of.name === 'getfield')) return this.counted(of.args[0].value, conditions);
    if (this.inner) return this.regrouped('*', 'count');
    const name = of.t === 'field' ? of.name : undefined;
    if (this.metrics) {
      const metric = name ?? this.metric;
      if (!metric) throw new Untranslatable('it counts the data points of all metrics');
      const { table, source } = this.found(metric);
      return this.from(table, source, 'count', conditions);
    }
    // Every event of these types has the attribute, so counting it counts the events.
    const having = this.places.filter((p) => name && (Object.hasOwn(p.table.numbers, name) || (/^error(?:Class|Message)$/.test(name) && p.name === 'JavaScriptError')));
    const asked = name && !having.length ? [...conditions, { t: 'is', of, what: 'null', not: true } as NrqlExpr] : conditions;
    let total: Column | null = null;
    let why = '';
    for (const { name: event, table } of having.length ? having : this.places) {
      this.current = event;
      if (!table.count) throw new Untranslatable(`it counts the single reports of ${table.what}`);
      const c = this.from(table, table.count, table.count.agg ?? (table.count.metric ? 'sum' : 'count'), asked);
      if (c.problem) why = c.problem;
      else total = total ? combine('+', total, c) : c;
    }
    return total ?? broken(why);
  }

  /** How many different values an attribute has. */
  private unique(of: NrqlExpr, conditions: NrqlExpr[]): Column {
    const name = this.named(of);
    if (this.inner) return this.regrouped('*', 'count');
    const place = this.metrics ? undefined : this.places[0];
    if (place) this.current = place.name;
    const found = this.metrics && this.metric ? this.found(this.metric) : undefined;
    const table = place?.table ?? found?.table ?? OTHERS;
    if (table.store !== 'metrics') return this.from(table, { field: this.tag(table, name) }, 'cardinality', conditions);
    if (/^session/i.test(name) && table.count?.metric === 'rum.view.count') {
      const c = this.from(table, { metric: 'rum.session.count', counts: true }, 'sum', conditions);
      const q = this.only(c.text);
      if (q && (/\bview:/.test(q.filter.text) || q.by.includes('view'))) throw new Untranslatable("it counts the visits of single pages, and Opsvorn's visits aren't split by page");
      return c;
    }
    if (table.count?.metric === 'synthetics.check.count' && /^(?:id|checkId|jobId)$/.test(name)) return this.counted({ t: 'all' }, conditions);
    const tag = this.tag(table, name);
    const filter = every([this.filter(conditions, table)]);
    const by = this.groups(table);
    const state = /k8s\.container\.status\.(?:state|reason)(?=:)/.exec(filter.text)?.[0];
    const metric = state ?? table.things?.[tag] ?? found?.source.metric;
    if (!metric) throw new Untranslatable(`it counts how many different values "${name}" has, which Opsvorn can't for ${this.metrics ? 'all metrics together: name one that has it' : table.what}`);
    const one: Ask = { metric, filter, by, measure: { agg: 'max' } };
    // A query of the pods in one phase counts them by itself.
    if (metric === 'k8s.pod.phase' && tag === 'k8s.pod.name' && /pod_phase:/.test(filter.text)) return { ...this.ask(one), reduce: 'max' };
    return { ...this.ask({ ...one, inner: [...new Set([...by, tag])], around: [['combine', "'count'", `'${by.join(',')}'`]] }), reduce: 'max' };
  }

  private share(of: NrqlExpr, when: NrqlExpr, conditions: NrqlExpr[]): Column {
    const part = this.column(of, [...conditions, when]);
    const all = this.column(of, conditions);
    const [p, a] = [this.only(part.text), this.only(all.text)];
    if (p && a && !part.problem) {
      const more = p.filter.text === a.filter.text ? '' : p.filter.text.slice(a.filter.text ? a.filter.text.length + 1 : 0);
      if (p.source === 'spans' && p.measure.agg === 'count' && more === 'status:error') return { ...this.ask({ ...a, measure: { agg: 'error_rate' } }), unit: 'percent', scale: 1 };
      if (p.metric === 'synthetics.check.count' && /^status:(?:up|down)$/.test(more)) {
        const up = this.ask({ metric: 'synthetics.check.up', filter: a.filter, by: a.by, measure: { agg: 'avg' } });
        return { ...(more === 'status:up' ? up : combine('-', constant(1), up)), additive: undefined, unit: 'fraction', scale: 100 };
      }
    }
    const some = p?.metric ? call('default_zero', part) : part;
    return { ...combine('/', combine('*', constant(100), some), all), unit: 'percent', scale: 1 };
  }

  private rate(c: Column, seconds: number): Column {
    if (c.problem) return c;
    let found = false;
    let share = false;
    const text = this.change(c.text, (q) => {
      if (q.used && q.measure.agg === 'sum') {
        share = true;
        return { ...q, measure: { agg: 'avg' } };
      }
      if (!q.metric) {
        found = true;
        return q;
      }
      if (q.around?.[0]?.[0] === 'monotonic_diff') return { ...q, counts: undefined, around: [q.around[0], ['per_second'], ...q.around.slice(1)] };
      return q.counts || q.measure.agg === 'sum' ? { ...q, counts: undefined, suffix: '.as_rate()' } : q;
    });
    const r: Column = { ...c, text, reduce: undefined, additive: undefined };
    if (share) return seconds === 1 ? r : combine('*', r, constant(seconds));
    return found ? per(r, seconds) : seconds === 1 || !/as_rate|per_second/.test(JSON.stringify(this.queries.filter((_q, n) => text.includes(`\uE010${n}\uE011`)))) ? r : combine('*', r, constant(seconds));
  }

  private apdex(limit: number, conditions: NrqlExpr[]): Column {
    const table = this.metrics ? this.found('apm.service.transaction.duration').table : this.places[0]?.table;
    if (table?.store !== 'spans') throw new Untranslatable(`it is the Apdex of ${table?.what ?? 'something else'}, which Opsvorn only has for services`);
    if (this.places[0]) this.current = this.places[0].name;
    const count = (search: string) => this.from(table, { only: search }, 'count', conditions);
    const all = this.from(table, {}, 'count', conditions);
    return { ...combine('/', combine('+', count(`-status:error @duration:<=${limit}`), combine('/', count(`-status:error @duration:>${limit} @duration:<=${4 * limit}`), constant(2))), all), precision: 2 };
  }

  /** The numbers of an inner query's groups put together. */
  private regrouped(name: string, agg: MeasureAgg): Column {
    const c = name === '*' || this.inner!.size === 1 ? [...this.inner!.values()][0] : this.inner!.get(name);
    if (!c) throw new Untranslatable(`it calculates with "${name}" of the query inside it`);
    if (c.problem) return c;
    if (this.each) {
      const by = this.groups(this.each);
      return { ...this.edit(c, (x) => ({ ...x, by, measure: { agg } })), reduce: undefined };
    }
    if (this.apart && /^(?:avg|min|max)$/.test(agg)) return { ...c, reduce: agg as 'avg' };
    const by = this.groups({ store: 'metrics', what: '', numbers: {}, tags: {} });
    const q = this.only(c.text);
    const fn = { avg: 'avg', sum: 'sum', max: 'max', min: 'min', count: 'count' }[agg as 'avg'];
    if (fn && q?.metric) {
      const text = this.change(c.text, (x) => ({ ...x, by, inner: x.inner ?? x.by, around: [...(x.around ?? []), ['combine', `'${fn}'`, `'${by.join(',')}'`]] }));
      return fn === 'count' ? { text, prec: 3, reduce: 'max' } : { ...c, text };
    }
    const lost = q?.by.filter((g) => !by.includes(g));
    if (fn === 'count' && q && lost?.length === 1) return this.ask({ ...q, by, measure: { agg: 'cardinality', field: lost[0]! } });
    if (fn === 'sum' && c.additive) return { ...c, text: this.withGroups(c.text, by) };
    throw new Untranslatable('it calculates with the groups of the query inside it');
  }

  /** What a column is called when the query doesn't say. */
  protected title(e: NrqlExpr): string {
    const first = e.t === 'call' ? e.args.find((a) => a.value.t !== 'where')?.value : undefined;
    if (e.t === 'field') return metricTitle(e.name);
    if (e.t === 'neg') return this.title(e.of);
    if (e.t === 'bin') {
      const [left, right] = [fixedNumber(e.left) === null ? this.title(e.left) : '', fixedNumber(e.right) === null && !isInstances(e.right) ? this.title(e.right) : ''];
      const both = left && right ? `${left} ${e.op} ${right[0]!.toLowerCase()}${right.slice(1)}` : left || right || 'Value';
      return both.length > 60 ? 'Value' : both;
    }
    if (e.t !== 'call') return 'Value';
    const of = first && first.t !== 'all' && first.t !== 'number' ? this.title(first) : '';
    const small = of && of !== 'Value' ? `${/^[A-Z]{2}/.test(of) ? of[0] : of[0]!.toLowerCase()}${of.slice(1)}` : '';
    if (/^(?:filter|round|floor|ceil|abs|numeric|string|getfield|if|clamp_max|clamp_min|sqrt|log2|log10)$/.test(e.name)) return of || 'Value';
    if (e.name === 'rate') return `${of || 'Value'} per ${RATE_NAMES[e.args[1]?.value.t === 'time' ? e.args[1].value.seconds : 60] ?? 'interval'}`;
    const word = { average: 'Average', sum: 'Total', min: 'Lowest', max: 'Highest', latest: 'Latest', median: 'Median', uniquecount: 'Different', cardinality: 'Different', derivative: 'Change of' }[e.name];
    return word ? `${word}${small ? ` ${small}` : ' value'}` : ({ count: 'Count', percentage: 'Percentage', apdex: 'Apdex' }[e.name] ?? 'Value');
  }
}

const RATE_NAMES: Record<number, string> = { 1: 'second', 60: 'minute', 3600: 'hour', 86_400: 'day' };
