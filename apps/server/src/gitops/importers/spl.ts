// Splunk's search language (SPL) as Opsvorn queries: the search before the first aggregation becomes the
// filter, stats and its relatives become measures and groups, and what follows becomes formulas,
// conditions, order and limit.

import { ALL, broken, call, type Column, combine, type Compare, constant, every, exists, NONE, none, type Out, per, type Query, type QueryResult, QuerySet, REF, type ResultColumn, some, term } from './columns';
import { numText, type Reduce } from './promql';
import { hasVariable, regexGlobs, unmarkVariables, Untranslatable } from './promparse';
import { formatSearchValue } from '../../shared/search';
import type { Measure } from '../../shared/query';
import { containing, lineWords, phrase, searchValue, statusValue } from './logql';
import { parseAggregation, parseAssignments, parseEval, parseRenames, parseSearchTerms, splCommands, splDuration, splitOutside, splRange, splWords, unquoteSpl, type AggCall, type AggCommand, type Expr, type Macros, type Term } from './splparse';

const unsupported = (message: string) => new Untranslatable(message);

export interface SplOptions {
  macros: Macros;
  eventTypes: Map<string, string>;
  /** Fields a query can be grouped by. */
  maxGroups: number;
}

export interface SplResult extends QueryResult {
  /** Fields and tags that the logs need. */
  uses: { splunk: Set<string>; attributes: Set<string> };
}

// ---------------------------------------------------------------- fields

const FIELDS: Record<string, string> = {
  _raw: 'message',
  host: 'host',
  sourcetype: 'source',
  source: '@splunk.source',
  index: 'index',
  level: 'status',
  severity: 'status',
  log_level: 'status',
  loglevel: 'status',
  levelname: 'status',
  'log.level': 'status',
  service: 'service',
  'service.name': 'service',
  service_name: 'service',
  env: 'env',
  environment: 'env',
  'deployment.environment': 'env',
  trace_id: 'trace_id',
  traceId: 'trace_id',
  span_id: 'span_id',
  spanId: 'span_id',
};
const ONLY_SPLUNK = /^(punct|linecount|splunk_server(_group)?|eventtype|tag(::.*)?|timestartpos|timeendpos|_cd|_bkt|_indextime|_si|_serial)$/;
/** Splunk always has these, so a comparison with them needs no check that they exist. */
const ALWAYS = new Set(['host', 'source', 'index', '@splunk.source']);

/** What a name of the search stands for before anything is counted. */
type Def =
  | { d: 'field'; field: string; scale: number; offset: number; when?: Out; zero?: boolean; fold?: boolean }
  | { d: 'const'; value: string | number | null }
  | { d: 'cases'; cases: Array<{ value: string; when: Out }> }
  | { d: 'concat'; fields: string[] }
  | { d: 'problem'; why: string };

const problem = (why: string): Def => ({ d: 'problem', why });
const plainField = (field: string): Def => ({ d: 'field', field, scale: 1, offset: 0 });

// ---------------------------------------------------------------- numbers

interface Stage {
  by: Array<{ name: string; field: string }>;
  overTime: boolean;
  span?: number;
  columns: Map<string, Column>;
  conditions: Array<Array<{ column: Column; op: Compare; value: number }>>;
  limit?: number;
  order?: 'desc' | 'asc';
  sorted?: Column;
}

const PERCENTILES = [50, 75, 90, 95, 99] as const;
const SIMPLE: Record<string, 'avg' | 'sum' | 'min' | 'max' | 'p50' | 'cardinality'> = {
  avg: 'avg',
  mean: 'avg',
  sum: 'sum',
  min: 'min',
  max: 'max',
  median: 'p50',
  dc: 'cardinality',
  distinct_count: 'cardinality',
  estdc: 'cardinality',
};
const PER: Record<string, number | undefined> = { per_second: 1, per_minute: 60, per_hour: 3600, per_day: 86_400 };

const NOT_KEPT: Record<string, string> = {
  values: 'it lists the values of a field',
  list: 'it lists the values of a field',
  latest: 'it takes the newest value of a field',
  last: 'it takes the newest value of a field',
  earliest: 'it takes the oldest value of a field',
  first: 'it takes the oldest value of a field',
  latest_time: 'it takes the time of the newest line',
  earliest_time: 'it takes the time of the oldest line',
  mode: 'it takes the most frequent value of a field',
  stdev: 'it calculates a standard deviation',
  stdevp: 'it calculates a standard deviation',
  var: 'it calculates a variance',
  varp: 'it calculates a variance',
  sumsq: 'it adds up squares',
};

const COMMANDS: Record<string, string> = {
  transaction: 'it groups lines into transactions',
  join: 'it joins the results of two searches',
  selfjoin: 'it joins the results of two searches',
  append: 'it combines the results of several searches',
  appendcols: 'it combines the results of several searches',
  multisearch: 'it combines the results of several searches',
  union: 'it combines the results of several searches',
  set: 'it combines the results of several searches',
  map: 'it runs a search for every row',
  foreach: 'it calculates every column of a pattern',
  transpose: 'it turns rows into columns',
  untable: 'it turns columns into rows',
  timewrap: 'it compares periods with timewrap',
  geostats: 'it groups places on a map',
  inputlookup: 'it reads a lookup table',
  makeresults: 'it makes up its rows',
  gentimes: 'it makes up its rows',
  rest: "it reads Splunk's own settings",
  metadata: "it reads Splunk's own metadata",
  eventcount: "it reads Splunk's own metadata",
  dbinspect: "it reads Splunk's own metadata",
  mcatalog: "it reads Splunk's own metadata",
  loadjob: 'it reads the result of another search',
  savedsearch: 'it runs another saved search',
  datamodel: 'it reads a data model',
  pivot: 'it reads a data model',
  from: 'it reads a dataset',
  cluster: 'it groups similar lines (see Patterns in the log explorer)',
  script: 'it runs a script',
};
/** Commands that change nothing Opsvorn needs. */
const HARMLESS = new Set(
  'fillnull fieldformat addtotals addcoltotals makemv nomv mvcombine mvexpand convert highlight localize xyseries makecontinuous outputlookup outputcsv collect sendemail sendalert abstract reverse tail typer tags extract kv multikv xmlkv xpath format gauge rangemap appendpipe filldown setfields strcat tojson fromjson noop return bucketdir relevancy iconify'.split(' '),
);
/** Commands whose new columns can't be calculated. The others stay. */
const ADDS: Record<string, string> = {
  eventstats: 'it compares rows with a total (eventstats)',
  streamstats: 'it calculates running values (streamstats)',
  accum: 'it calculates a running total',
  delta: 'it compares a row with the one before',
  autoregress: 'it compares a row with the one before',
  trendline: 'it calculates a trend line',
  predict: 'it predicts values (see forecast monitors)',
  anomalydetection: 'it looks for anomalies (see anomaly monitors)',
  anomalies: 'it looks for anomalies (see anomaly monitors)',
  outlier: 'it looks for outliers (see outlier monitors)',
  iplocation: 'it looks up where an address is',
};

const FLIP: Record<Compare, Compare> = { '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const OPPOSITE: Record<Compare, Compare> = { '=': '!=', '!=': '=', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
const COMPARISONS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const TIME_FIELDS = new Set(['earliest', 'latest', '_index_earliest', '_index_latest']);
const isNumber = (text: string) => text.trim() !== '' && !Number.isNaN(Number(text));

const holds = (a: string | number | null, op: Compare, b: string | number): boolean => {
  if (a === null) return false;
  const [x, y] = isNumber(String(a)) && isNumber(String(b)) ? [Number(a), Number(b)] : [String(a), String(b)];
  return op === '=' ? x === y : op === '!=' ? x !== y : op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
};

class Translation extends QuerySet {
  private readonly todos = new Set<string>();
  private readonly uses = { splunk: new Set<string>(), attributes: new Set<string>() };
  private readonly defs = new Map<string, Def>();
  private filters: Out[] = [];
  private shownFields: string[] = [];
  private earliest = '';
  private latest = '';
  private span?: number;
  private limit?: number;
  private dedup: string[] = [];
  private stage: Stage | null = null;
  private metric: { name?: string } | null = null;

  constructor(private readonly opts: SplOptions) {
    super();
  }

  run(text: string): SplResult {
    const commands = splCommands(text, this.opts.macros);
    if (!commands.length) throw unsupported('the search is empty');
    for (const command of commands) {
      const m = /^(\w+)\s*([\s\S]*)$/.exec(command);
      if (!m) throw unsupported(`"${command.slice(0, 40)}" can't be read`);
      this.command(m[1]!.toLowerCase(), m[2]!);
    }
    return this.result();
  }

  // -------------------------------------------------------------- commands

  private command(name: string, rest: string): void {
    const refused = COMMANDS[name];
    if (refused) throw unsupported(refused);
    if (HARMLESS.has(name)) return;
    if (ADDS[name]) return this.adds(name, rest);
    switch (name) {
      case 'search':
        if (this.stage) return this.keep(fromTerm(parseSearchTerms(rest)));
        return void this.filters.push(this.search(parseSearchTerms(rest), true));
      case 'where':
        if (this.stage) return this.keep(parseEval(rest));
        return void this.filters.push(this.test(parseEval(rest)));
      case 'regex': {
        const m = /^\s*(?:([^\s=!]+)\s*(!?=)\s*)?("[\s\S]*"|\S+)\s*$/.exec(rest);
        if (!m || this.stage) throw unsupported('it filters rows with a regular expression');
        const found = this.matches(m[1] ?? '_raw', unquoteSpl(m[3]!));
        return void this.filters.push(m[2] === '!=' ? none(found) : found);
      }
      case 'eval':
        for (const { name: column, value } of parseAssignments(rest)) this.assign(column, value);
        return;
      case 'rename':
        for (const { from, to } of parseRenames(rest)) this.rename(from, to);
        return;
      case 'rex':
        return this.rex(rest);
      case 'spath':
        return this.spath(rest);
      case 'lookup': {
        const [table, ...words] = splWords(rest.replace(/\b\w+=\S+/g, '')).map((w) => unquoteSpl(w.text));
        const out = words.findIndex((w) => /^output(new)?$/i.test(w));
        const added = out < 0 ? [] : words.slice(out + 1).filter((w, i, all) => !/^as$/i.test(w) && !/^as$/i.test(all[i + 1] ?? ''));
        for (const f of added) this.set(f, `it needs the lookup table "${table}" (a log pipeline can add its fields with a lookup processor)`);
        if (out < 0) this.todos.add(`Fields from the lookup table "${table}" need a log pipeline with a lookup processor`);
        return;
      }
      case 'bin':
      case 'bucket':
      case 'discretize': {
        const span = /\bspan\s*=\s*(\S+)/i.exec(rest)?.[1];
        if (/(^|\s)_time(\s|$)/.test(rest)) this.span = span ? (splDuration(span) ?? undefined) : undefined;
        else for (const w of splWords(rest)) if (!w.text.includes('=')) this.set(unquoteSpl(w.text), 'it groups numbers into ranges');
        return;
      }
      case 'dedup':
        if (!this.stage) this.dedup = splWords(rest).map((w) => unquoteSpl(w.text)).filter((w) => !/^\d+$|=/.test(w));
        return;
      case 'sort':
        return this.sort(rest);
      case 'head': {
        const n = /\d+/.exec(rest)?.[0];
        return this.cap(n ? Number(n) : 10);
      }
      case 'fields':
      case 'table':
        return this.pick(rest);
      case 'stats':
      case 'sistats':
      case 'chart':
      case 'sichart':
      case 'timechart':
      case 'sitimechart':
        return this.count(name.replace(/^si/, ''), parseAggregation(rest));
      case 'top':
      case 'rare':
      case 'sitop':
      case 'sirare':
        return this.top(name.endsWith('rare'), parseAggregation(rest));
      case 'tstats':
      case 'mstats':
        return this.fast(name, rest);
      default:
        throw unsupported(`it uses the command ${name}`);
    }
  }

  private set(name: string, why: string) {
    if (this.stage) this.stage.columns.set(name, broken(why));
    else this.defs.set(name, problem(why));
  }

  private adds(name: string, rest: string) {
    const why = ADDS[name]!;
    if (name === 'iplocation') {
      const prefix = /\bprefix\s*=\s*(\S+)/i.exec(rest)?.[1] ?? '';
      for (const f of ['City', 'Country', 'Region', 'Continent', 'lat', 'lon', 'Timezone']) this.set(prefix + f, why);
      return;
    }
    const names = name.endsWith('stats') ? parseAggregation(rest).calls.map((c) => c.name) : [...rest.matchAll(/\bas\s+("[^"]+"|\S+)/gi)].map((m) => unquoteSpl(m[1]!));
    for (const n of names) this.set(n, why);
  }

  private assign(name: string, value: string) {
    if (this.stage) return void this.stage.columns.set(name, this.attempt(() => this.calc(parseEval(value))));
    try {
      this.defs.set(name, this.define(parseEval(value)));
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      this.defs.set(name, problem(err.message));
    }
  }

  private attempt(calc: () => Column): Column {
    try {
      return calc();
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      return broken(err.message);
    }
  }

  private rename(from: string, to: string) {
    if (from.includes('*')) return;
    const s = this.stage;
    if (!s) {
      this.defs.set(to, this.resolve(from));
      return;
    }
    const group = s.by.find((b) => b.name === from);
    if (group) group.name = to;
    if (!s.columns.has(from)) return;
    const renamed = [...s.columns].map(([k, v]) => [k === from ? to : k, v] as const);
    s.columns = new Map(renamed);
  }

  private rex(rest: string) {
    if (/\bmode\s*=\s*sed\b/i.test(rest)) {
      const field = /\bfield\s*=\s*(\S+)/i.exec(rest)?.[1];
      if (field) this.set(unquoteSpl(field), 'it rewrites a field with a regular expression');
      return;
    }
    const field = unquoteSpl(/\bfield\s*=\s*("[^"]+"|\S+)/i.exec(rest)?.[1] ?? '_raw');
    const pattern = unquoteSpl(/"(?:[^"\\]|\\[\s\S])*"\s*$/.exec(rest.trim())?.[0] ?? '');
    const names = [...pattern.matchAll(/\(\?P?<([A-Za-z_]\w*)>/g)].map((m) => m[1]!);
    if (this.stage) for (const n of names) this.set(n, 'it reads a part of a calculated column');
    else if (names.length) this.todos.add(`Add a log pipeline with a regex processor that reads ${names.join(', ')} from ${field === '_raw' ? 'the message' : field}: ${pattern}`);
  }

  private spath(rest: string) {
    const option = (name: string) => {
      const m = new RegExp(`\\b${name}\\s*=\\s*("[^"]+"|\\S+)`, 'i').exec(rest)?.[1];
      return m === undefined ? undefined : unquoteSpl(m);
    };
    const path = option('path') ?? splWords(rest).map((w) => w.text).find((w) => !w.includes('='));
    if (path && !this.stage) this.defs.set(option('output') ?? unquoteSpl(path), this.resolve(unquoteSpl(path)));
  }

  private sort(rest: string) {
    const words = splWords(rest.replace(/([-+])\s+/g, '$1')).map((w) => w.text);
    const n = /^\d+$/.test(words[0] ?? '') ? Number(words.shift()) : 0;
    const key = words[0] ?? '';
    const name = unquoteSpl(key.replace(/^[-+]/, '').replace(/^(?:num|str|auto|ip)\((.*)\)$/i, '$1'));
    if (this.stage?.columns.has(name)) {
      this.stage.order = key.startsWith('-') || /^(d|desc)$/i.test(words[words.length - 1]!) ? 'desc' : 'asc';
      this.stage.sorted = this.stage.columns.get(name);
    }
    if (n) this.cap(n);
  }

  private cap(n: number) {
    const s = this.stage;
    if (!s) this.limit = Math.min(n, this.limit ?? n);
    else if (!s.overTime) s.limit = Math.min(n, s.limit ?? n);
  }

  private pick(rest: string) {
    const removes = /^\s*-/.test(rest);
    const names = splWords(rest.replace(/^\s*[-+]\s*/, '')).map((w) => unquoteSpl(w.text));
    const s = this.stage;
    if (!s) {
      if (!removes && !names.includes('*')) this.shownFields = names;
      return;
    }
    if (removes) for (const n of names) s.columns.delete(n);
    else {
      const kept = names.filter((n) => s.columns.has(n));
      if (kept.length) s.columns = new Map(kept.map((n) => [n, s.columns.get(n)!]));
    }
  }

  // -------------------------------------------------------------- fields and filters

  private resolve(name: string): Def {
    const known = this.defs.get(name);
    if (known) return known;
    const path = name.replace(/\{\d*\}/g, '');
    if (this.metric) return plainField(path);
    if (name === '_time') return problem('it calculates with the time of a line');
    if (/^date_(hour|mday|minute|month|second|wday|year|zone)$/.test(name)) return problem('it uses the hour or day of a line');
    if (ONLY_SPLUNK.test(name)) return problem(`it uses ${name}, a field that only Splunk has`);
    const field = FIELDS[path];
    if (field) {
      if (name === 'index' || name === 'sourcetype' || name === 'source') this.uses.splunk.add(name);
      return plainField(field);
    }
    if (hasVariable(path)) return problem('a variable stands for the name of a field');
    if (!/^[\w.@/-]+$/.test(path)) return problem(`the field name "${name}" has characters that Opsvorn doesn't allow`);
    this.uses.attributes.add(path);
    return plainField(`@${path}`);
  }

  private search(t: Term, top = false): Out {
    switch (t.t) {
      case 'and':
        return every(t.items.map((x) => this.search(x, top)));
      case 'or':
        return some(t.items.map((x) => this.search(x)));
      case 'not':
        return none(this.search(t.item));
      case 'text':
        return this.words(t.value);
      case 'in': {
        const list = some(t.values.map((v) => this.compare(t.field, '=', v)));
        const key = /^(-?[^\s:()"]+:)/.exec(list.text)?.[1];
        const values = list.text.split(' OR ');
        return list.kind === 'or' && key && values.every((v) => v.startsWith(key) && !/["\s]/.test(v)) ? term(`${key}(${values.map((v) => v.slice(key.length)).join(' OR ')})`) : list;
      }
      case 'cmp':
        if (TIME_FIELDS.has(t.field)) {
          if (!top) throw unsupported('it searches several time ranges');
          if (t.field.endsWith('earliest')) this.earliest = t.value;
          else this.latest = t.value;
          return ALL;
        }
        if (t.field === 'eventtype') {
          const definition = this.opts.eventTypes.get(t.value);
          if (definition === undefined) throw unsupported(`it uses the event type "${t.value}", which isn't in the files (add eventtypes.conf to the import)`);
          const found = this.search(parseSearchTerms(splCommands(definition, this.opts.macros)[0]!.replace(/^search\s/i, '')));
          return t.op === '!=' ? none(found) : found;
        }
        if (t.field === 'splunk_server' && t.value === '*') return ALL;
        return this.compare(t.field, t.op, t.value);
    }
  }

  /** Free text, or a comparison with the whole line. */
  private words(value: string): Out {
    const inner = value.replace(/^\*+|\*+$/g, '');
    if (!inner.trim()) return ALL;
    if (hasVariable(value)) return term(phrase(inner));
    if (!value.includes('*')) return term(formatSearchValue(value));
    if (!inner.includes('*') && /[^\w.-]/.test(inner)) return term(containing(inner.trim()));
    return term(value.trim().replace(/[\s()"\\:?]/g, '\\$&'));
  }

  private compare(name: string, op: Compare, value: string, kind: 'splunk' | 'literal' | 'glob' = 'splunk'): Out {
    const def = this.resolve(name);
    return this.compareDef(def, name, op, value, kind);
  }

  private compareDef(def: Def, name: string, op: Compare, value: string, kind: 'splunk' | 'literal' | 'glob'): Out {
    if (def.d === 'problem') throw unsupported(def.why);
    if (def.d === 'concat') throw unsupported(`it filters on ${name}, a text made of several fields`);
    if (def.d === 'const') return holds(def.value, op, value) ? ALL : NONE;
    if (def.d === 'cases') return some(def.cases.filter((c) => holds(c.value, op, value)).map((c) => c.when));
    const { field, scale, offset } = def;
    const eq = op === '=' || op === '!=';
    if (scale !== 1 || offset) {
      if (!isNumber(value)) throw unsupported(`it compares the calculated number ${name} with text`);
      const solved = numText(Number(((Number(value) - offset) / scale).toPrecision(12)));
      return this.compareDef(plainField(field), name, scale < 0 ? FLIP[op] : op, solved, 'literal');
    }
    if (field === 'message') {
      if (!eq) throw unsupported('it compares the whole line with a value');
      return op === '=' ? this.words(value) : none(this.words(value));
    }
    if (!eq) {
      if (!isNumber(value) && !hasVariable(value)) throw unsupported(`it compares ${name} with the text "${value}"`);
      return term(`${field}:${op}${unmarkVariables(value)}`);
    }
    if (field === 'index' && /^_/.test(value)) throw unsupported("it searches Splunk's own logs");
    if (!value) return op === '=' ? none(exists(field)) : exists(field);
    if (value === '*' && kind !== 'literal') return op === '!=' ? none(exists(field)) : ALWAYS.has(field) ? ALL : exists(field);
    const wanted = field === 'status' ? statusValue(value) : value;
    const forms = def.fold ? [...new Set([wanted, wanted.toLowerCase(), wanted.toUpperCase(), wanted[0]!.toUpperCase() + wanted.slice(1).toLowerCase()])] : [wanted];
    const text = (v: string) => {
      if (hasVariable(v) || kind === 'glob') return searchValue(v, kind === 'glob');
      return kind === 'literal' || !v.includes('*') ? formatSearchValue(v) : v.replace(/[\s()"\\:?]/g, '\\$&');
    };
    const equal = some(forms.map((v) => term(`${field}:${text(v)}`)));
    if (op === '=') return equal;
    return ALWAYS.has(field) || field === 'status' ? none(equal) : every([exists(field), none(equal)]);
  }

  private matches(name: string, pattern: string): Out {
    const def = this.resolve(name);
    if (def.d !== 'field') throw unsupported(def.d === 'problem' ? def.why : `it matches the calculated text ${name}`);
    if (def.field === 'message') {
      const words = lineWords(pattern);
      if (!words) throw unsupported(`the regular expression "${pattern}" can't be written as words`);
      return some(words.map((list) => every(list.map((w) => term(containing(w))))));
    }
    const source = pattern.replace(/^\(\?i\)/, '');
    const body = source.replace(/^\^/, '').replace(/(^|[^\\])\$$/, '$1');
    const globs = regexGlobs(`${source.startsWith('^') ? '' : '.*'}(?:${body})${/(^|[^\\])\$$/.test(source) ? '' : '.*'}`);
    if (!globs) throw unsupported(`the regular expression "${pattern}" can't be written with wildcards`);
    if (globs.approximate) this.todos.add(`The regular expression "${pattern}" became wildcards, which can match more`);
    return some(globs.globs.map((g) => term(`${def.field}:${searchValue(g, true)}`)));
  }

  /** A condition of `where`, `if()` or `count(eval())` on single lines. */
  private test(e: Expr): Out {
    if (e.t === 'term') return this.search(e.term);
    if (e.t === 'not') return none(this.test(e.arg));
    if (e.t === 'num') return e.v ? ALL : NONE;
    if (e.t === 'bin' && (e.op === 'and' || e.op === 'or')) return (e.op === 'and' ? every : some)([this.test(e.left), this.test(e.right)]);
    if (e.t === 'bin' && (COMPARISONS.has(e.op) || e.op === 'like')) {
      const left = this.define(e.left);
      const right = this.define(e.right);
      if (e.op === 'like') return this.like(e.left, e.right);
      const op = e.op as Compare;
      if (right.d === 'const') return right.value === null ? NONE : this.compareDef(left, nameOf(e.left), op, String(right.value), 'literal');
      if (left.d === 'const') return left.value === null ? NONE : this.compareDef(right, nameOf(e.right), FLIP[op], String(left.value), 'literal');
      for (const side of [left, right]) if (side.d === 'problem') throw unsupported(side.why);
      throw unsupported('it compares two fields of a line');
    }
    if (e.t === 'call') {
      const [a, b] = e.args;
      switch (e.fn) {
        case 'true':
          return ALL;
        case 'false':
          return NONE;
        case 'searchmatch':
          if (b === undefined && a?.t === 'str') return this.search(parseSearchTerms(a.v));
          break;
        case 'like':
          return this.like(a!, b!);
        case 'match':
          if (b?.t === 'str') return this.matches(nameOf(a!), b.v);
          break;
        case 'isnotnull':
        case 'isnull':
        case 'isnum': {
          const def = this.define(a!);
          if (def.d === 'problem') throw unsupported(def.why);
          const there = def.d === 'field' ? exists(def.field) : ALL;
          return e.fn === 'isnull' ? none(there) : there;
        }
        case 'in': {
          const def = this.define(a!);
          return some(e.args.slice(1).map((x) => this.compareDef(def, nameOf(a!), '=', x.t === 'str' ? x.v : x.t === 'num' ? String(x.v) : fail('it compares two fields of a line'), 'literal')));
        }
        case 'if':
          return some([every([this.test(a!), this.test(b!)]), every([none(this.test(a!)), this.test(e.args[2]!)])]);
        case 'cidrmatch':
          throw unsupported('it compares an address with a network');
      }
      throw unsupported(`it filters with ${e.fn}()`);
    }
    throw unsupported('a condition of the search is not a comparison');
  }

  private like(field: Expr, pattern: Expr): Out {
    if (pattern.t !== 'str') throw unsupported('it compares two fields of a line');
    const glob = pattern.v.replace(/[*?]/g, '\\$&').replace(/%/g, '*').replace(/_/g, '?');
    const def = this.define(field);
    if (def.d === 'field' && def.field === 'message') return this.words(pattern.v.replace(/%/g, '*'));
    return this.compareDef(def, nameOf(field), '=', /[*?]/.test(glob) ? glob : pattern.v, /[*?]/.test(glob) ? 'glob' : 'literal');
  }

  /** What an eval expression stands for, for one line. */
  private define(e: Expr): Def {
    switch (e.t) {
      case 'num':
        return { d: 'const', value: e.v };
      case 'str':
        return { d: 'const', value: e.v };
      case 'field':
        return this.resolve(e.name);
      case 'neg':
        return this.scaled(this.define(e.arg), -1, 0);
      case 'not':
      case 'term':
        return this.cases([[e, '1']], '0');
      case 'bin':
        return this.defineCalc(e);
      case 'call':
        return this.defineCall(e.fn, e.args);
    }
  }

  private defineCalc(e: Extract<Expr, { t: 'bin' }>): Def {
    if (COMPARISONS.has(e.op) || ['and', 'or', 'like'].includes(e.op)) return this.cases([[e, '1']], '0');
    const left = this.define(e.left);
    const right = this.define(e.right);
    for (const side of [left, right]) if (side.d === 'problem') return side;
    if (e.op === '.') {
      const fields = [left, right].flatMap((s) => (s.d === 'field' ? [s.field] : s.d === 'concat' ? s.fields : []));
      if (!fields.length && left.d === 'const' && right.d === 'const') return { d: 'const', value: `${left.value ?? ''}${right.value ?? ''}` };
      return [left, right].some((s) => s.d === 'cases') ? problem('it puts calculated texts together') : { d: 'concat', fields };
    }
    if (left.d === 'const' && right.d === 'const') {
      const value = combine(e.op, constant(Number(left.value)), constant(Number(right.value))).value;
      return value === undefined ? problem('it calculates with a text') : { d: 'const', value };
    }
    if (left.d === 'field' && right.d === 'const' && isNumber(String(right.value))) {
      const n = Number(right.value);
      if (e.op === '*') return this.scaled(left, n, 0);
      if (e.op === '/' && n) return this.scaled(left, 1 / n, 0);
      if (e.op === '+' || e.op === '-') return this.scaled(left, 1, e.op === '+' ? n : -n);
    }
    if (right.d === 'field' && left.d === 'const' && isNumber(String(left.value))) {
      const n = Number(left.value);
      if (e.op === '*') return this.scaled(right, n, 0);
      if (e.op === '+' || e.op === '-') return this.scaled(right, e.op === '+' ? 1 : -1, n);
    }
    return problem('it calculates with several fields of a line (a log pipeline can add the result with an arithmetic processor)');
  }

  private scaled(def: Def, scale: number, offset: number): Def {
    if (def.d === 'const') return { d: 'const', value: Number(def.value) * scale + offset };
    if (def.d !== 'field') return def.d === 'problem' ? def : problem('it calculates with a text');
    return { ...def, scale: def.scale * scale, offset: def.offset * scale + offset };
  }

  /** `if()` and `case()` that choose between fixed values. Earlier conditions exclude later ones. */
  private cases(list: Array<[Expr | null, string]>, otherwise: string | null): Def {
    const cases: Array<{ value: string; when: Out }> = [];
    const before: Out[] = [];
    for (const [when, value] of [...list, ...(otherwise === null ? [] : [[null, otherwise] as [null, string]])]) {
      const test = when ? this.test(when) : ALL;
      cases.push({ value, when: every([test, ...before.map(none)]) });
      before.push(test);
      if (test === ALL) break;
    }
    return { d: 'cases', cases: cases.filter((c) => c.when !== NONE) };
  }

  private defineCall(fn: string, args: Expr[]): Def {
    const [a, b, c] = args;
    switch (fn) {
      case 'round':
      case 'ceil':
      case 'ceiling':
      case 'floor':
      case 'exact':
      case 'tonumber':
      case 'tostring':
      case 'tostr':
      case 'trim':
      case 'urldecode':
      case 'mvdedup':
      case 'coalesce':
      case 'nullif':
        return this.define(a!);
      case 'lower':
      case 'upper': {
        const def = this.define(a!);
        return def.d === 'field' ? { ...def, fold: true } : def;
      }
      case 'null':
        return { d: 'const', value: null };
      case 'true':
        return { d: 'const', value: 1 };
      case 'false':
        return { d: 'const', value: 0 };
      case 'spath':
      case 'json_extract':
        if (a?.t === 'field' && a.name === '_raw' && b?.t === 'str') return this.resolve(b.v);
        break;
      case 'if': {
        const yes = this.define(b!);
        const no = this.define(c!);
        if (yes.d === 'const' && no.d === 'const') return this.cases([[a!, String(yes.value ?? '')]], no.value === null ? null : String(no.value));
        if (yes.d === 'cases' || no.d === 'cases') return this.nested(a!, yes, no);
        if (yes.d === 'field' && no.d === 'const' && (no.value === null || Number(no.value) === 0)) return { ...yes, when: every([this.test(a!), yes.when ?? ALL]), zero: no.value !== null };
        if (no.d === 'field' && yes.d === 'const' && (yes.value === null || Number(yes.value) === 0)) return { ...no, when: every([none(this.test(a!)), no.when ?? ALL]), zero: yes.value !== null };
        break;
      }
      case 'case':
      case 'validate': {
        const list: Array<[Expr, string]> = [];
        for (let i = 0; i + 1 < args.length; i += 2) {
          const value = this.define(args[i + 1]!);
          if (value.d !== 'const') return problem('it chooses between fields with case()');
          list.push([args[i]!, String(value.value ?? '')]);
        }
        return this.cases(list, null);
      }
      case 'strftime':
      case 'strptime':
      case 'relative_time':
      case 'now':
      case 'time':
        return problem('it calculates with times');
      case 'like':
      case 'match':
      case 'in':
      case 'isnull':
      case 'isnotnull':
      case 'searchmatch':
        return this.cases([[{ t: 'call', fn, args }, '1']], '0');
    }
    return problem(`it calculates a field with ${fn}() (a log pipeline can add it)`);
  }

  /** An `if()` inside another. */
  private nested(when: Expr, yes: Def, no: Def): Def {
    const test = this.test(when);
    const side = (def: Def, on: Out) => (def.d === 'cases' ? def.cases.map((x) => ({ value: x.value, when: every([on, x.when]) })) : def.d === 'const' && def.value !== null ? [{ value: String(def.value), when: on }] : def.d === 'const' ? [] : null);
    const both = [side(yes, test), side(no, none(test))];
    if (both.includes(null)) return problem('it chooses between fields with if()');
    return { d: 'cases', cases: both.flatMap((x) => x!).filter((x) => x.when !== NONE) };
  }

  // -------------------------------------------------------------- aggregation

  private count(kind: string, cmd: AggCommand) {
    const span = cmd.options.span ? (splDuration(cmd.options.span) ?? undefined) : undefined;
    const by = [...(cmd.over ? [cmd.over] : []), ...cmd.by];
    const overTime = kind === 'timechart' || by.includes('_time');
    const names = by.filter((n) => n !== '_time');
    const calls = cmd.calls.filter((c) => c.fn !== 'sparkline');
    if (!calls.length) throw unsupported(`"${kind}" calculates nothing`);
    if (this.stage) this.regroup(calls, names, overTime, span);
    else this.group(calls, names, overTime, span ?? this.span);
    const limit = Number(cmd.options.limit?.replace(/^(top|bottom)/i, ''));
    if (limit > 0 && names.length) this.stage!.limit = limit;
  }

  private top(rare: boolean, cmd: AggCommand) {
    if (this.stage) throw unsupported('it counts rows of a table');
    const n = Number(cmd.plain.find((w) => /^\d+$/.test(w)) ?? cmd.options.limit ?? 10);
    const fields = [...cmd.calls.map((c) => c.name), ...cmd.plain.filter((w) => !/^\d+$/.test(w)), ...cmd.by];
    this.group([{ fn: 'count', name: cmd.options.countfield ?? 'count' }], fields, false, undefined);
    this.stage!.columns.set(cmd.options.percentfield ?? 'percent', broken(''));
    this.stage!.order = rare ? 'asc' : 'desc';
    if (n) this.stage!.limit = n;
  }

  private group(calls: AggCall[], names: string[], overTime: boolean, span: number | undefined) {
    const by: Stage['by'] = [];
    let split: { name: string; cases: Array<{ value: string; when: Out }> } | null = null;
    for (const name of names) {
      const def = this.resolve(name);
      if (def.d === 'problem') throw unsupported(def.why);
      if (def.d === 'const') continue;
      if (def.d === 'concat') by.push(...def.fields.map((field) => ({ name: field, field })));
      else if (def.d === 'cases') {
        if (split) throw unsupported('it groups by two calculated fields');
        split = { name, cases: def.cases };
      } else {
        if (def.scale !== 1 || def.offset) throw unsupported(`it groups by the calculated number ${name}`);
        if (def.field === 'message') throw unsupported('it groups by the whole line');
        by.push({ name, field: def.field });
      }
    }
    const unique = by.filter((b, i) => by.findIndex((x) => x.field === b.field) === i);
    if (unique.length > this.opts.maxGroups) this.todos.add(`Grouped by the first ${this.opts.maxGroups} of ${unique.length} fields: ${unique.map((b) => b.name).join(', ')}`);
    const groups = unique.slice(0, this.opts.maxGroups);
    if (split && split.cases.length > 8) throw unsupported(`it sorts lines into ${split.cases.length} groups with case() (a log pipeline can add them with a category processor)`);
    const columns = new Map<string, Column>();
    const all = every(this.filters);
    for (const agg of calls) {
      if (!split) columns.set(agg.name, this.attempt(() => this.measure(agg, groups, all)));
      else
        for (const c of split.cases)
          columns.set(calls.length > 1 ? `${c.value}: ${agg.name}` : c.value, this.attempt(() => this.measure(agg, groups, every([all, c.when]))));
    }
    this.stage = { by: groups, overTime, columns, conditions: [], ...(span ? { span } : {}) };
  }

  private measure(agg: AggCall, groups: Stage['by'], filter: Out): Column {
    const by = groups.map((b) => b.field);
    const ask = (measure: Measure, when: Out = ALL) => this.ask({ filter: every([filter, when]), by, measure });
    const inner = agg.arg && /^eval\s*\(([\s\S]*)\)$/i.exec(agg.arg)?.[1];
    if (this.metric) return this.metricMeasure(agg, by, filter);
    if (agg.fn === 'count' || agg.fn === 'c') {
      if (!agg.arg) {
        if (!this.dedup.length) return ask({ agg: 'count' });
        const rest = this.dedup.filter((n) => !groups.some((g) => g.name === n));
        const def = rest.length === 1 ? this.resolve(rest[0]!) : null;
        if (def?.d !== 'field') return broken('it removes repeated lines (dedup)');
        return ask({ agg: 'cardinality', field: def.field });
      }
      if (inner) {
        const e = parseEval(inner);
        const onlyIf = e.t === 'call' && e.fn === 'if' && e.args[2]?.t === 'call' && e.args[2].fn === 'null' ? e.args[0]! : null;
        return ask({ agg: 'count' }, onlyIf ? this.test(onlyIf) : e.t === 'bin' || e.t === 'call' || e.t === 'not' ? this.test(e) : ALL);
      }
      const def = this.resolve(unquoteSpl(agg.arg));
      if (def.d === 'problem') return broken(def.why);
      return ask({ agg: 'count' }, def.d === 'field' && !ALWAYS.has(def.field) ? exists(def.field) : ALL);
    }
    const rate = PER[agg.fn];
    if (rate) return per(this.measure({ ...agg, fn: 'sum' }, groups, filter), rate);
    const percentile = /^(?:exact|upper)?p(?:erc)?(\d+(?:\.\d+)?)$/.exec(agg.fn)?.[1];
    let kind: Measure['agg'] | undefined = SIMPLE[agg.fn];
    if (percentile) {
      const p = Number(percentile);
      const near = PERCENTILES.find((x) => x >= p) ?? 99;
      if (near !== p) this.todos.add(`${agg.fn}() became the ${near}th percentile, the nearest that Opsvorn has`);
      kind = `p${near}`;
    }
    if (agg.fn === 'range') return combine('-', this.measure({ ...agg, fn: 'max' }, groups, filter), this.measure({ ...agg, fn: 'min' }, groups, filter));
    if (!kind) return broken(NOT_KEPT[agg.fn] ?? `it uses ${agg.fn}()`);
    if (!agg.arg) return broken(`${agg.fn}() names no field`);
    if (this.dedup.length) this.todos.add(`Repeated lines are counted: the search removed them with "dedup ${this.dedup.join(' ')}"`);
    const def = inner ? this.define(parseEval(inner)) : this.resolve(unquoteSpl(agg.arg));
    if (def.d === 'problem') return broken(def.why);
    if (def.d === 'cases') return this.measureCases(kind, def.cases, ask);
    if (def.d !== 'field') return broken('it calculates with a text');
    if (def.field === 'message') return broken('it calculates with the whole line');
    if (def.zero && kind !== 'sum') return broken('it calculates with a field that is 0 for some lines');
    const base = ask({ agg: kind, field: def.field }, def.when);
    if (kind === 'cardinality') return base;
    if (def.offset && kind === 'sum') return combine('+', this.scale(base, def.scale), combine('*', constant(def.offset), ask({ agg: 'count' }, exists(def.field))));
    if (def.scale < 0 && def.offset) return combine('-', constant(def.offset), this.scale(base, -def.scale));
    const scaled = this.scale(base, def.scale);
    return def.offset ? combine(def.offset < 0 ? '-' : '+', scaled, constant(Math.abs(def.offset))) : scaled;
  }

  /** `x / 1024` reads better than `x * 0.0009765625`. */
  private scale(c: Column, by: number): Column {
    if (by === 1) return c;
    const inverse = Number((1 / by).toPrecision(12));
    return Math.abs(by) < 1 && Number.isInteger(inverse) ? combine('/', c, constant(inverse)) : combine('*', c, constant(Number(by.toPrecision(12))));
  }

  private measureCases(kind: Measure['agg'], cases: Array<{ value: string; when: Out }>, ask: (m: Measure, when?: Out) => Column): Column {
    if (kind !== 'sum' && kind !== 'avg') return broken('it calculates with a text');
    if (cases.some((c) => c.value && !isNumber(c.value))) return broken('it calculates with a text');
    const parts = cases.filter((c) => Number(c.value)).map((c) => this.scale(ask({ agg: 'count' }, c.when), Number(c.value)));
    const sum = parts.length ? parts.reduce((a, b) => combine('+', a, b)) : constant(0);
    return kind === 'sum' ? sum : combine('/', sum, ask({ agg: 'count' }));
  }

  // -------------------------------------------------------------- tstats and mstats

  private fast(name: string, rest: string) {
    if (/\bdatamodel\s*[=:]|(^|\s)from\s/i.test(rest)) throw unsupported('it reads a data model');
    if (/\bPREFIX\s*\(/i.test(rest)) throw unsupported('it reads words of the raw index (PREFIX)');
    const cmd = parseAggregation(rest);
    const where = parseSearchTerms(cmd.where ?? '');
    const span = cmd.options.span ? (splDuration(cmd.options.span) ?? undefined) : undefined;
    if (name === 'mstats') {
      this.metric = {};
      const terms = where.t === 'and' ? where.items : [where];
      const named = terms.find((t) => t.t === 'cmp' && t.field === 'metric_name' && t.op === '=');
      if (named?.t === 'cmp') this.metric.name = named.value;
      this.filters.push(this.search({ t: 'and', items: terms.filter((t) => t !== named) }, true));
    } else this.filters.push(this.search(where, true));
    if (/^t/i.test(cmd.options.prestats ?? '')) {
      this.span = span;
      return;
    }
    if (!cmd.calls.length) throw unsupported(`"${name}" calculates nothing`);
    this.group(cmd.calls, cmd.by.filter((n) => n !== '_time'), cmd.by.includes('_time') || (name === 'mstats' && span !== undefined), span);
  }

  private metricMeasure(agg: AggCall, by: string[], filter: Out): Column {
    const arg = agg.arg && unquoteSpl(agg.arg);
    const metric = arg && arg !== '_value' ? arg : this.metric!.name;
    if (!metric || metric.includes('*')) return broken('it reads several metrics');
    const percentile = /^(?:exact|upper)?p(?:erc)?(\d+(?:\.\d+)?)$/.exec(agg.fn)?.[1];
    const rate = /^rate(?:_(avg|sum))?$/.exec(agg.fn);
    const kind = percentile ? `p${percentile}` : rate ? (rate[1] ?? 'sum') : ({ mean: 'avg', median: 'p50', latest: 'avg', last: 'avg' }[agg.fn] ?? agg.fn);
    if (!/^(avg|sum|min|max|count|p\d.*)$/.test(kind)) return broken(NOT_KEPT[agg.fn] ?? `it uses ${agg.fn}()`);
    const suffix = rate ? '.as_rate()' : agg.fn === 'latest' || agg.fn === 'last' ? '.rollup(last)' : undefined;
    return this.ask({ metric, filter, by, measure: { agg: kind as Measure['agg'] }, ...(suffix ? { suffix } : {}) });
  }

  // -------------------------------------------------------------- rows

  /** A second aggregation, over the rows of the first. */
  private regroup(calls: AggCall[], names: string[], overTime: boolean, span: number | undefined) {
    const s = this.stage!;
    if (s.conditions.length) throw unsupported('it counts the rows that pass a condition');
    const by = names.map((n) => s.by.find((b) => b.name === n) ?? fail(`it groups by ${n}, a calculated column`));
    const dropped = s.by.filter((b) => !by.includes(b));
    const columns = new Map<string, Column>();
    for (const agg of calls) {
      columns.set(
        agg.name,
        this.attempt(() => {
          const arg = agg.arg && unquoteSpl(agg.arg);
          const group = arg ? s.by.find((b) => b.name === arg) : undefined;
          if ((agg.fn === 'count' && !agg.arg) || ((agg.fn === 'dc' || agg.fn === 'distinct_count' || agg.fn === 'count') && group)) {
            const field = agg.fn === 'dc' || agg.fn === 'distinct_count' ? group : dropped.length === 1 ? dropped[0] : undefined;
            if (!field || (s.overTime && !overTime && agg.fn === 'count')) throw unsupported('it counts the rows of a table');
            return this.ask({ filter: every(this.filters), by: by.map((b) => b.field), measure: { agg: 'cardinality', field: field.field } });
          }
          const c = arg ? s.columns.get(arg) : undefined;
          if (!c) throw unsupported(NOT_KEPT[agg.fn] ?? `it uses ${agg.arg ?? agg.fn}, which the search doesn't calculate`);
          if (c.problem !== undefined) return c;
          if (!dropped.length && overTime === s.overTime) return c;
          if (agg.fn === 'sum' && c.additive) return { ...c, text: this.withGroups(c.text, by.map((b) => b.field)) };
          const reduce = ({ avg: 'avg', mean: 'avg', max: 'max', min: 'min', latest: 'last', last: 'last' } as Record<string, Reduce>)[agg.fn];
          if (reduce && !dropped.length && s.overTime) return { ...c, reduce, additive: undefined };
          const same = this.only(c.text);
          if (same && same.measure.agg === agg.fn && (agg.fn === 'max' || agg.fn === 'min')) return { ...c, text: this.withGroups(c.text, by.map((b) => b.field)) };
          throw unsupported('it aggregates the rows of a table again');
        }),
      );
    }
    this.stage = { by, overTime, columns, conditions: [], ...(overTime && (span ?? s.span) ? { span: span ?? s.span } : {}) };
  }

  /** A formula over the columns of a row. */
  private calc(e: Expr): Column {
    const s = this.stage!;
    switch (e.t) {
      case 'num':
        return constant(e.v);
      case 'str':
        return isNumber(e.v) ? constant(Number(e.v)) : broken('it is a text');
      case 'field': {
        const c = s.columns.get(e.name);
        return c ?? broken(s.by.some((b) => b.name === e.name) ? `it calculates with the group ${e.name}` : `it uses ${e.name}, which the search doesn't calculate`);
      }
      case 'neg':
        return combine('*', constant(-1), this.calc(e.arg));
      case 'bin':
        if (e.op === '.') {
          const [a, b] = [this.calc(e.left), this.calc(e.right)];
          if (e.right.t === 'str' && !a.problem) return { ...a, ...(e.right.v.trim() === '%' ? { unit: 'percent' } : {}) };
          return e.left.t === 'str' && !b.problem ? b : broken('it is a text');
        }
        if ('+-*/'.includes(e.op)) return combine(e.op, this.calc(e.left), this.calc(e.right));
        return broken(e.op === '%' ? 'it calculates a remainder' : 'it is a comparison');
      case 'call':
        return this.calcCall(e);
      default:
        return broken('it is a comparison');
    }
  }

  private calcCall(e: Extract<Expr, { t: 'call' }>): Column {
    const [a, b, c] = e.args;
    switch (e.fn) {
      case 'round': {
        const digits = b ? this.calc(b).value : 0;
        return { ...this.calc(a!), ...(digits !== undefined && digits >= 0 ? { precision: Math.min(6, digits) } : {}) };
      }
      case 'ceil':
      case 'ceiling':
      case 'floor':
        return { ...this.calc(a!), precision: 0 };
      case 'exact':
      case 'tonumber':
        return this.calc(a!);
      case 'tostring':
        return { ...this.calc(a!), ...(b?.t === 'str' && b.v === 'duration' ? { unit: 'second' } : {}) };
      case 'abs':
      case 'sqrt':
        return call(e.fn, this.calc(a!));
      case 'log': {
        const base = b ? this.calc(b).value : 10;
        return base === 10 || base === 2 ? call(`log${base}`, this.calc(a!)) : broken('it uses a logarithm');
      }
      case 'pow':
        return b?.t === 'num' && b.v === 2 ? combine('*', this.calc(a!), this.calc(a!)) : broken('it calculates a power');
      case 'min':
      case 'max':
        return e.args.map((x) => this.calc(x)).reduce((x, y) => call(e.fn, x, y));
      case 'coalesce': {
        const first = this.calc(a!);
        return b && this.calc(b).value === 0 ? call('default_zero', first) : first;
      }
      case 'if': {
        const [yes, no] = [this.calc(b!), this.calc(c!)];
        // `if(total=0, 0, errors/total)` only guards a division.
        if (this.isFixed(b!) && !this.isFixed(c!)) return no;
        if (this.isFixed(c!) && !this.isFixed(b!)) return yes;
        return broken('it chooses a value with if()');
      }
      case 'case': {
        const values = e.args.filter((_x, i) => i % 2 === 1 && !this.isFixed(e.args[i]!));
        return values.length === 1 ? this.calc(values[0]!) : broken('it chooses a value with case()');
      }
      default:
        return broken(`it calculates a column with ${e.fn}()`);
    }
  }

  private isFixed(e: Expr): boolean {
    return e.t === 'num' || e.t === 'str' || (e.t === 'call' && e.fn === 'null');
  }

  /** A condition on the rows: on their groups it narrows the search, on numbers it is kept as a condition. */
  private keep(e: Expr): void {
    const s = this.stage!;
    if (e.t === 'bin' && e.op === 'and') {
      this.keep(e.left);
      this.keep(e.right);
      return;
    }
    const names = fieldsOf(e);
    if (names.length && names.every((n) => n === '_time')) return;
    if (names.length && names.every((n) => s.by.some((b) => b.name === n))) {
      const before = new Map(names.map((n) => [n, this.defs.get(n)]));
      for (const n of names) this.defs.set(n, plainField(s.by.find((b) => b.name === n)!.field));
      const more = this.test(e);
      for (const [n, def] of before) if (def) this.defs.set(n, def);
        else this.defs.delete(n);
      for (const q of this.queries) q.filter = every([q.filter, more]);
      this.filters.push(more);
      return;
    }
    const any = (x: Expr): Expr[] => (x.t === 'bin' && x.op === 'or' ? [...any(x.left), ...any(x.right)] : [x]);
    s.conditions.push(any(e).map((x) => this.condition(x, false)));
  }

  private condition(e: Expr, negated: boolean): { column: Column; op: Compare; value: number } {
    if (e.t === 'not') return this.condition(e.arg, !negated);
    if (e.t !== 'bin' || !COMPARISONS.has(e.op)) throw unsupported('a condition on its rows is not a comparison of numbers');
    let [left, right] = [this.calc(e.left), this.calc(e.right)];
    let op = e.op as Compare;
    const why = left.problem ?? right.problem;
    if (why !== undefined) throw unsupported(why || 'it uses the share of a value in the total');
    if (left.value !== undefined) {
      [left, right] = [right, left];
      op = FLIP[op];
    }
    if (left.value !== undefined) throw unsupported('a condition on its rows compares two fixed numbers');
    if (right.value === undefined) [left, right] = [combine('-', left, right), constant(0)];
    return { column: left, op: negated ? OPPOSITE[op] : op, value: right.value! };
  }

  // -------------------------------------------------------------- result

  private result(): SplResult {
    const s = this.stage;
    const window = this.earliest ? (splRange(this.earliest, this.latest) ?? undefined) : undefined;
    const base = { todos: [...this.todos], uses: this.uses, ...(window && window > 0 ? { window } : {}) };
    if (!s) {
      if (this.metric) throw unsupported('it calculates nothing from its metrics');
      const columns = this.shownFields.flatMap((n) => {
        const def = n === '_time' ? null : this.resolve(n);
        return def?.d === 'field' && def.scale === 1 ? [def.field] : [];
      });
      return { ...base, todos: [...this.todos], events: { query: every(this.filters).text || '*', columns: [...new Set(columns)] }, columns: [], by: [], overTime: false, conditions: [], ...(this.limit ? { limit: this.limit } : {}) };
    }
    const columns: ResultColumn[] = [];
    const left: Array<[string, string]> = [];
    for (const [name, c] of s.columns) {
      if (c.problem !== undefined) left.push([name, c.problem]);
      else if (c.value === undefined) columns.push(this.shown(name, c));
    }
    if (!columns.length) throw unsupported(left.find(([, why]) => why)?.[1] ?? 'it calculates no number');
    const why = left.filter(([, reason]) => reason);
    const conditions = s.conditions.map((any) => any.map((x) => ({ ...x, column: this.shown('condition', x.column) })));
    const sortedBy = [...s.columns].find(([, c]) => c === s.sorted)?.[0];
    return {
      ...base,
      todos: [...this.todos, ...why.map(([name, reason]) => `The column "${name}" was left out: ${reason}`)],
      columns,
      by: s.by.map((b) => b.field),
      overTime: s.overTime,
      conditions,
      ...(s.span ? { span: s.span } : {}),
      ...(s.limit ? { limit: s.limit } : {}),
      ...(s.order ? { order: s.order } : {}),
      ...(sortedBy ? { sortedBy } : {}),
    };
  }
}

function fail(message: string): never {
  throw unsupported(message);
}

const nameOf = (e: Expr): string => (e.t === 'field' ? e.name : e.t === 'call' && e.args[0] ? nameOf(e.args[0]) : 'the value');

function fieldsOf(e: Expr): string[] {
  switch (e.t) {
    case 'field':
      return [e.name];
    case 'call':
      return e.args.flatMap(fieldsOf);
    case 'neg':
    case 'not':
      return fieldsOf(e.arg);
    case 'bin':
      return [...fieldsOf(e.left), ...fieldsOf(e.right)];
    case 'term':
      return termFields(e.term);
    default:
      return [];
  }
}

function termFields(t: Term): string[] {
  switch (t.t) {
    case 'and':
    case 'or':
      return t.items.flatMap(termFields);
    case 'not':
      return termFields(t.item);
    case 'text':
      return [''];
    default:
      return [t.field];
  }
}

/** The terms of `search` after an aggregation, as the expression `where` would have. */
function fromTerm(t: Term): Expr {
  if (t.t === 'and' || t.t === 'or') return t.items.map(fromTerm).reduce((left, right) => ({ t: 'bin', op: t.t, left, right }));
  if (t.t === 'not') return { t: 'not', arg: fromTerm(t.item) };
  if (t.t === 'cmp' && isNumber(t.value)) return { t: 'bin', op: t.op, left: { t: 'field', name: t.field }, right: { t: 'num', v: Number(t.value) } };
  return { t: 'term', term: t };
}

export function translateSpl(text: string, opts: SplOptions): SplResult {
  return new Translation(opts).run(text);
}

/** `base` continued by a post-process search. */
export const continueSpl = (base: string, more: string): string => (more.trim() ? `${base} | ${more.trim().replace(/^\|\s*/, '')}` : base);

export const splList = (text: string): string[] => splitOutside(text, ',').map(unquoteSpl).filter(Boolean);

/** What the logs need for the searches to find anything. */
export function fieldNeeds(uses: SplResult['uses'], todos: Set<string>): void {
  if (uses.splunk.size) {
    todos.add(`The searches filter by ${[...uses.splunk].sort().join(', ')}: only logs that arrive through the Splunk HTTP Event Collector address have that, so change the searches for logs from elsewhere`);
  }
  if (uses.attributes.size) {
    todos.add(`The logs need the attributes ${[...uses.attributes].sort().join(', ')}: logs sent as JSON have them, for others a log pipeline has to extract them`);
  }
}
