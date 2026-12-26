// NRQL, New Relic's query language, as queries of Opsvorn.

import { parseFormula } from '../../shared/query';
import { type Column, NONE, type QueryResult, type ResultColumn } from './columns';
import { degree, percentile, phases } from './metric-selector';
import { eventTable, OTHERS, type Table } from './newrelic-names';
import type { NrqlOptions } from './nrql-conditions';
import { AGGREGATE, fixedNumber, Numbers } from './nrql-numbers';
import { type NrqlExpr, type NrqlQuery, parseNrql } from './nrqlparse';
import { Untranslatable } from './promparse';
import { durationText } from './promql';

/** One of the groups that FACET CASES() names. */
interface Case {
  name: string;
  when: NrqlExpr;
}

interface Named {
  name: string;
  column: Column;
}

/** Functions of the time of an event, with the seconds that one of their groups covers. */
const TIMES: Record<string, number> = { minuteof: 60, hourof: 3600, dateof: 86_400, weekdayof: 86_400, dayofmonthof: 86_400, dayof: 86_400, weekof: 604_800, monthof: 2_592_000, quarterof: 7_776_000, yearof: 31_536_000 };
const HISTOGRAM = [50, 90, 99];

/** "1 week", "5 minutes". */
function ageText(seconds: number): string {
  const [, n, unit] = /^(\d+)(\w)$/.exec(durationText(seconds))!;
  return `${n} ${{ s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week' }[unit as 's']}${n === '1' ? '' : 's'}`;
}

/** The expression with every part of it changed that `change` has something for. */
function rewritten(e: NrqlExpr, change: (e: NrqlExpr) => NrqlExpr | undefined): NrqlExpr {
  const made = change(e);
  if (made) return made;
  const of = (x: NrqlExpr) => rewritten(x, change);
  switch (e.t) {
    case 'call':
      return { ...e, args: e.args.map((a) => ({ ...a, value: of(a.value) })) };
    case 'bin':
      return { ...e, left: of(e.left), right: of(e.right) };
    case 'not':
    case 'neg':
    case 'is':
    case 'where':
      return { ...e, of: of(e.of) };
    case 'list':
      return { ...e, items: e.items.map(of) };
  }
  return e;
}

function some(e: NrqlExpr, test: (e: NrqlExpr) => boolean): boolean {
  let found = false;
  rewritten(e, (x) => {
    found ||= test(x);
    return undefined;
  });
  return found;
}

const isAggregate = (e: NrqlExpr) => some(e, (x) => x.t === 'call' && AGGREGATE.test(x.name));

/** The conditions that must all be true. */
const all = (e?: NrqlExpr): NrqlExpr[] => (!e ? [] : e.t === 'bin' && e.op === 'and' ? [...all(e.left), ...all(e.right)] : [e]);

class Nrql extends Numbers {
  private facets: NrqlExpr[] = [];
  private cases: Case[] = [];
  private span?: number;
  private outer?: string[];
  private alerts = false;

  run(asked: NrqlQuery): QueryResult {
    if (asked.joined) throw new Untranslatable('it joins two queries');
    const q = this.chosen(asked.defined.size ? this.substituted(asked) : asked);
    const inside = q.from.length === 1 && typeof q.from[0] === 'object' && 'select' in q.from[0] ? q.from[0] : null;
    if (inside) return this.nested(q, inside);
    this.read(q);
    if (this.alerts) {
      if (q.timeseries !== undefined) throw new Untranslatable('it counts the incidents over time, which the page of the incidents does');
      const counted = !q.facet.length && q.select.every((s) => isAggregate(s.value));
      return { columns: [], by: [], overTime: false, conditions: [], alerts: counted ? 'count' : 'list', todos: [...this.todos] };
    }
    this.split(q.facet);
    const listed = q.select.length === 1 && q.select[0]!.value.t === 'call' && q.select[0]!.value.name === 'uniques' ? q.select[0]!.value.args[0]?.value : undefined;
    if (listed) {
      this.split([{ value: listed }]);
      return this.answer({ ...q, limit: q.limit ?? 100 }, [{ value: { t: 'call', name: 'count', args: [{ value: { t: 'all' } }] } }], all(q.where));
    }
    if (!q.select.some((s) => isAggregate(s.value))) return this.events(q);
    return this.answer(q, q.select.filter((s) => isAggregate(s.value) || fixedNumber(s.value) !== null), all(q.where));
  }

  private substituted(q: NrqlQuery): NrqlQuery {
    const put = (e: NrqlExpr): NrqlExpr => rewritten(e, (x) => (x.t === 'field' && q.defined.has(x.name) ? put(q.defined.get(x.name)!) : undefined));
    return { ...q, select: q.select.map((s) => ({ as: s.as ?? (s.value.t === 'field' ? s.value.name : undefined), value: put(s.value) })), facet: q.facet.map((f) => ({ ...f, value: put(f.value) })), ...(q.where ? { where: put(q.where) } : {}) };
  }

  /** Variables that choose a number, an attribute or an event type stand for what they start with. */
  private chosen(q: NrqlQuery): NrqlQuery {
    const value = (name: string) => {
      const start = this.opts.values?.get(name)?.trim();
      if (start) this.todos.add(`The variable ${name} chooses more than the value of an attribute, so the widgets use "${start.slice(0, 60)}", with which it starts`);
      return start;
    };
    const put = (e: NrqlExpr): NrqlExpr =>
      rewritten(e, (x) => {
        const start = x.t === 'variable' ? value(x.name) : undefined;
        return start === undefined ? undefined : Number.isFinite(Number(start)) ? { t: 'number', value: Number(start) } : { t: 'field', name: start };
      });
    return {
      ...q,
      from: q.from.map((f) => (typeof f === 'object' && 'variable' in f ? (value(f.variable) ?? f) : f)),
      select: q.select.map((s) => ({ ...s, value: put(s.value) })),
      facet: q.facet.map((f) => ({ ...f, value: put(f.value) })),
    };
  }

  /** The event types, and what the conditions say about the metrics. */
  private read(q: NrqlQuery) {
    for (const from of q.from) {
      if (typeof from !== 'string') throw new Untranslatable('variable' in from ? `it reads the event type that the variable ${from.variable} names` : 'it reads several queries');
      if (from === 'Metric') {
        this.metrics = true;
        continue;
      }
      const table = eventTable(from);
      if ('refused' in table) throw new Untranslatable(`it reads ${from}: ${table.refused}`);
      if (table.store === 'alerts') this.alerts = true;
      if (table.base?.startsWith('@eventType:')) this.todos.add(`Send your ${from} events to Opsvorn as logs with the attribute eventType`);
      this.places.push({ name: from, table });
    }
    if (this.metrics && this.places.length) throw new Untranslatable('it reads metrics and events together');
    for (const c of all(q.where)) {
      if (c.t === 'bin' && c.left.t === 'field' && c.right.t === 'text' && /^(?:=|in|like)$/.test(c.op)) {
        if (c.left.name === 'azure.resourceType') this.azure = c.right.value;
        if (c.left.name === 'metricName' && !c.right.value.includes('%')) this.metric = c.right.value;
      }
      if (c.t === 'is' && c.not && c.what === 'null' && c.of.t === 'field' && /\w\.\w/.test(c.of.name)) this.metric ??= c.of.name;
    }
  }

  /** What FACET groups by: attributes, named conditions or times. */
  private split(facet: NrqlQuery['facet']) {
    for (const { value } of facet) this.facet(value);
  }

  private facet(e: NrqlExpr): void {
    if (e.t === 'field') {
      if (e.name === 'metricName' && this.metrics) return;
      if (e.name === 'timestamp') this.time('timestamp', 60);
      else this.facets.push(e);
      return;
    }
    if (e.t === 'text' || e.t === 'number') return;
    if (e.t === 'bin' && e.op === 'or') return this.facet({ t: 'field', name: this.named(e) });
    if (e.t !== 'call') throw new Untranslatable('it groups by a condition or a calculation');
    const args = e.args.map((a) => a.value);
    if (Object.hasOwn(TIMES, e.name)) return this.time(e.name.replace(/of$/, ''), TIMES[e.name]!);
    if (e.name === 'cases') {
      for (const a of args) {
        if (a.t !== 'where') this.facet(a);
        else this.cases.push({ name: a.as ?? this.words(a.of), when: a.of });
      }
      return;
    }
    if (e.name === 'if' && args.slice(1).every((a) => a.t === 'text' || (a.t === 'call' && a.name === 'if'))) return this.choices(e, []);
    if (e.name === 'dimensions') {
      this.todos.add('It had a line for every single series; choose the attributes to group by');
      return;
    }
    if (/^(?:tuple|concat)$/.test(e.name)) return args.forEach((a) => this.facet(a));
    if (e.name === 'eventtype') {
      if (this.places.length > 1) this.cases.push(...this.places.map(({ name }): Case => ({ name, when: { t: 'bin', op: '=', left: e, right: { t: 'text', value: name } } })));
      return;
    }
    if (/^(?:capture|aparse|substring)$/.test(e.name) && args[0]) {
      const name = this.named(args[0]);
      if (name === 'metricName') return;
      if (/^message$/i.test(name)) throw new Untranslatable(`it groups log lines by a part of their text with ${e.name}(): add a log pipeline that makes it an attribute, and use that`);
      this.todos.add(`The groups were a part of "${name}"; now they are the whole text`);
      this.facets.push({ t: 'field', name });
      return;
    }
    if (/^(?:string|numeric|lower|upper|trim)$/.test(e.name) && args[0]) return this.facet(args[0]);
    throw new Untranslatable(e.name === 'buckets' ? 'it groups by ranges of a number' : `it groups by the result of ${e.name}()`);
  }

  private time(name: string, seconds: number) {
    this.span = seconds;
    if (name !== 'timestamp') this.todos.add(`It grouped by ${name === 'date' ? 'day' : name}, which is a chart over time now`);
  }

  /** `if(a, 'x', if(b, 'y', 'z'))` as named conditions. */
  private choices(e: NrqlExpr, before: NrqlExpr[]) {
    const and = (items: NrqlExpr[]) => items.reduce((left, right): NrqlExpr => ({ t: 'bin', op: 'and', left, right }));
    if (e.t === 'text') this.cases.push({ name: e.value, when: and(before) });
    if (e.t !== 'call' || !e.args[0]) return;
    const [when, yes, no] = e.args.map((a) => a.value);
    if (yes) this.choices(yes, [...before, when!]);
    if (no) this.choices(no, [...before, { t: 'not', of: when! }]);
  }

  /** A condition in words, as the name of a group. */
  private words(e: NrqlExpr): string {
    if (e.t === 'field') return e.name;
    if (e.t === 'text') return e.value.replace(/%/g, '…');
    if (e.t === 'number' || e.t === 'truth') return `${e.value}`;
    if (e.t === 'list') return e.items.map((i) => this.words(i)).join(', ');
    if (e.t === 'bin') return `${this.words(e.left)} ${e.op} ${this.words(e.right)}`.slice(0, 80);
    if (e.t === 'is') return `${this.words(e.of)} is ${e.not ? 'not ' : ''}${e.what === 'null' ? 'missing' : e.what}`;
    if (e.t === 'not') return `not ${this.words(e.of)}`;
    return e.t === 'call' ? `${e.name}(${e.args.map((a) => this.words(a.value)).join(', ')})`.slice(0, 80) : '…';
  }

  protected groups(table: Table): string[] {
    if (this.outer && !this.each) return this.outer;
    const by = [...new Set(this.facets.map((f) => this.tag(table, this.named(f))))];
    if (by.includes('message')) throw new Untranslatable('it groups by the whole text of the lines; the Patterns view of the logs does that');
    const most = table.store === 'metrics' ? 10 : Math.min(this.opts.maxGroups ?? 4, 4);
    if (by.length > most) throw new Untranslatable(`it groups by ${by.length} attributes, and Opsvorn by ${most} at most`);
    return by;
  }

  private events(q: NrqlQuery): QueryResult {
    const place = this.places[0];
    if (!place || place.table.store === 'metrics') throw new Untranslatable(`it lists the single measurements of ${place?.table.what ?? 'metrics'}`);
    if (place.table.store !== 'logs') throw new Untranslatable(`it lists single ${place.table.what}, which Opsvorn shows under Traces`);
    if (this.places.length > 1) throw new Untranslatable('it lists several event types together');
    this.current = place.name;
    const filter = this.filter(all(q.where), place.table);
    if (filter === NONE) throw new Untranslatable('nothing matches its conditions');
    const columns = q.select.flatMap(({ value }) => (some(value, (x) => x.t === 'field') && value.t !== 'all' ? [this.tag(place.table, this.named(value))] : [])).filter((c) => !/^(?:message|timestamp|@timestamp)$/.test(c));
    return { events: { query: [place.table.base, filter.kind === 'or' && place.table.base ? `(${filter.text})` : filter.text].filter(Boolean).join(' ') || '*', columns: [...new Set(columns)] }, columns: [], by: [], overTime: false, ...this.times(q), conditions: [], todos: [...this.todos] };
  }

  /** Which time the query is about. */
  private times(q: NrqlQuery): Pick<QueryResult, 'window' | 'span'> {
    if (q.until) this.todos.add(`It ended ${ageText(q.until)} ago; now it shows the time chosen above`);
    if (q.since === null || q.until === null) this.todos.add('It was about a fixed time; now it shows the time chosen above');
    const window = typeof q.since === 'number' ? q.since - (q.until ?? 0) : undefined;
    const span = this.span ?? (q.timeseries || undefined);
    return { ...(window && window > 0 ? { window } : {}), ...(span ? { span } : {}) };
  }

  /** The columns of one item after SELECT. */
  private items(item: NrqlQuery['select'][number], conditions: NrqlExpr[]): Named[] {
    const e = item.value;
    if (e.t === 'call' && /^(?:percentile|histogram)$/.test(e.name) && e.args[0]) {
      const plain = e.args.slice(1).filter((a) => !a.name).flatMap((a) => (a.value.t === 'list' ? a.value.items : [a.value]));
      const asked = e.name === 'histogram' ? HISTOGRAM : plain.map(fixedNumber).filter((n): n is number => n !== null);
      if (e.name === 'histogram') this.todos.add('A histogram became the median, p90 and p99');
      const of = this.title(e.args[0].value).toLowerCase();
      const list = [...new Set((asked.length ? asked : [95]).map((n) => percentile(n).slice(1)))].map(Number);
      return list.map((n) => ({ name: item.as && list.length === 1 ? item.as : item.as ? `${item.as} p${n}` : `p${n} ${of}`, column: this.number(e.args[0]!.value, percentile(n), conditions) }));
    }
    return [{ name: item.as || this.title(e), column: this.column(e, conditions) }];
  }

  private answer(q: NrqlQuery, select: NrqlQuery['select'], conditions: NrqlExpr[]): QueryResult {
    const overTime = q.timeseries !== undefined || !!this.span || !!this.opts.overTime;
    const columns: ResultColumn[] = [];
    const by = new Set<string>();
    let why = '';
    const names = new Map<string, number>();
    const add = ({ name, column }: Named) => {
      if (column.problem) throw new Untranslatable(column.problem);
      if (column.value !== undefined) throw new Untranslatable('it is a fixed number');
      const settled = this.edit(column, phases);
      const used = [...settled.text.matchAll(/\uE010(\d+)\uE011/g)].map((m) => this.queries[Number(m[1])]!);
      const groups = used[0]!.by;
      if (used.some((u) => `${u.by}` !== `${groups}`) || (by.size && `${[...by]}` !== `${groups}`)) throw new Untranslatable('its numbers have different names for what it groups by');
      const n = (names.get(name) ?? 0) + 1;
      names.set(name, n);
      const c = this.shown(n > 1 ? `${name} (${n})` : name, settled);
      // What has happened is added up over a time range, everything else is averaged.
      if (!c.reduce && used.every((u) => u.counts) && (!c.formula || degree(parseFormula(c.formula)) === 1)) c.reduce = 'sum';
      columns.push(c);
      groups.forEach((g) => by.add(g));
    };
    const cases: Array<Case | null> = this.cases.length ? this.cases : [null];
    for (const item of select) {
      for (const one of cases) {
        try {
          for (const { name, column } of this.items(item, one ? [...conditions, one.when] : conditions)) {
            const shown = !one ? name : select.length > 1 ? `${one.name}: ${name}` : one.name;
            add({ name: shown, column });
            if (q.compare !== undefined) this.compared(shown, column, q.compare, overTime, add);
          }
        } catch (err) {
          if (!(err instanceof Untranslatable)) throw err;
          why ||= err.message;
          this.todos.add(`"${item.as ?? one?.name ?? this.title(item.value)}" was left out: ${err.message}`);
        }
      }
    }
    if (!columns.length) throw new Untranslatable(why || 'it shows nothing that can be measured');
    const sorted = q.order && columns.find((c) => c.name === (q.order!.value.t === 'field' ? q.order!.value.name : this.title(q.order!.value)));
    const limit = q.limit === 'max' ? 100 : (q.limit ?? 10);
    return {
      columns,
      by: [...by],
      overTime,
      ...this.times(q),
      conditions: [],
      ...(by.size ? { limit, order: q.order && !q.order.desc ? 'asc' : 'desc', ...(sorted ? { sortedBy: sorted.name } : {}) } : {}),
      todos: [...this.todos],
    };
  }

  /** The same numbers of an earlier time. */
  private compared(name: string, column: Column, ago: number | null, overTime: boolean, add: (c: Named) => void) {
    const metrics = [...column.text.matchAll(/\uE010(\d+)\uE011/g)].every((m) => !!this.queries[Number(m[1])]!.metric);
    if (!ago || !overTime || !metrics || this.opts.maxGroups !== undefined) {
      this.todos.add(`It also showed the numbers of ${ago ? `${ageText(ago)} earlier` : 'an earlier time'}, which were left out`);
      return;
    }
    add({ name: `${name}, ${ageText(ago)} earlier`, column: this.edit(column, (x) => ({ ...x, around: [...(x.around ?? []), ['timeshift', `'-${durationText(ago)}'`]] })) });
  }

  /** `SELECT max(pods) FROM (SELECT … AS pods … FACET …)`: the groups of one query put together. */
  private nested(q: NrqlQuery, asked: NrqlQuery): QueryResult {
    const inside = asked.defined.size ? this.substituted(asked) : asked;
    if (inside.joined || inside.from.some((f) => typeof f !== 'string')) throw new Untranslatable('it calculates with a query inside a query inside it');
    if (q.where) throw new Untranslatable('it filters the result of another query');
    this.read(inside);
    const each = inside.facet.length === 1 && inside.facet[0]!.value.t === 'call' && inside.facet[0]!.value.name === 'dimensions';
    if (!each) this.split(inside.facet);
    if (this.cases.length || this.span) throw new Untranslatable('it calculates with the named groups of another query');
    const conditions = all(inside.where);
    const inner = new Map<string, Column>();
    for (const item of inside.select) for (const { name, column } of this.items(item, conditions)) inner.set(name, column);
    if (each) {
      if (!this.metrics || [...inner.values()].some((c) => !c.problem && !/^[\uE010\uE011\d\s()*/.]+$/.test(c.text))) throw new Untranslatable('it calculates with every single series of a metric');
      this.each = this.metric ? this.found(this.metric).table : OTHERS;
      this.inner = inner;
      this.split(q.facet);
      return this.answer({ ...q, since: q.since ?? inside.since, until: q.until ?? inside.until }, q.select.filter((s) => isAggregate(s.value)), []);
    }
    const names = inside.facet.map((f) => f.as ?? (f.value.t === 'field' ? f.value.name : ''));
    const tags = this.queries[0]?.by ?? [];
    this.outer = q.facet.map((f) => {
      const at = f.value.t === 'field' ? names.indexOf(f.value.name) : -1;
      if (at < 0 || !tags[at] || tags.length !== names.length) throw new Untranslatable('it groups the result of another query by something else');
      return tags[at];
    });
    this.inner = inner;
    this.apart = inside.timeseries !== undefined && !inside.facet.length;
    if (!q.select.some((s) => isAggregate(s.value))) throw new Untranslatable('it lists the result of another query');
    return this.answer({ ...q, since: q.since ?? inside.since, until: q.until ?? inside.until }, q.select.filter((s) => isAggregate(s.value)), []);
  }
}

/** The queries that show what an NRQL query shows. */
export function translateNrql(text: string, opts: NrqlOptions = {}): QueryResult {
  return new Nrql(opts).run(parseNrql(text));
}
