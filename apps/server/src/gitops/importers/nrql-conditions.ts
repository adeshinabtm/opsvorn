// The WHERE clauses of NRQL as filters of Opsvorn's queries.

import { ALL, every, exists, NONE, none, type Out, type Query, QuerySet, some, term } from './columns';
import { containing, phrase, searchValue, statusValue } from './logql';
import type { Table } from './newrelic-names';
import type { NrqlExpr } from './nrqlparse';
import { hasVariable, markVariable, regexGlobs, unmarkVariables, Untranslatable } from './promparse';
import { quoteValue } from './promql';

export interface NrqlOptions {
  /** What the variables of the dashboard are called in Opsvorn, by their name in New Relic. */
  variables?: ReadonlyMap<string, string>;
  /** Names of the things that New Relic's ids stand for. */
  entities?: ReadonlyMap<string, string>;
  /** What the variables stand for at first, where they choose something else than the value of an attribute. */
  values?: ReadonlyMap<string, string>;
  /** The numbers are for a chart over time or an alert, also without TIMESERIES. */
  overTime?: boolean;
  /** Attributes a query can be grouped by at most. */
  maxGroups?: number;
}

export interface Ask extends Query {
  /** It counts what happened. */
  counts?: boolean;
  /** Its sum would be the seconds that something was in use. */
  used?: boolean;
}

/** A condition that says nothing about the data in Opsvorn. */
const SILENT: Out = { ...ALL };
const MEANT = /^(?:createdAt|collector\.(?:name|version)|instrumentation\.\w+|newrelic\.source|newrelicOnly|nr\.\w.*|accountId|metricName|azure\.resourceType|aws\.Namespace|timingName|provider|providerAccountName|integrationName|telemetry\.sdk\.\w+)$/;
const IDS = /^(?:entity\.?guid|entityid|entity\.id|appid|applicationids?|realagentid|monitorid|dashboardid|aws\.arn)$/i;
/** How long a satisfying request takes at most unless New Relic is told otherwise, in milliseconds. */
export const APDEX_T = 500;

const PROBES: Record<string, string> = { SIMPLE: 'http', BROWSER: 'browser', SCRIPT_BROWSER: 'browser', STEP_MONITOR: 'browser', SCRIPT_API: 'api', CERT_CHECK: 'tls' };

/** `WebTransaction/Go/GET /users` and `/users (GET)` are both `GET /users` here. */
export function transactionName(name: string): string {
  const path = name.replace(/^(?:Web|Other)Transaction\/(?:[\w.%-]+\/)?/, '').replace(/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\/+/, '$1 /');
  const method = /^(.*) \((GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\)$/.exec(path);
  return method ? `${method[2]} ${method[1]}` : path;
}

export class Conditions extends QuerySet<Ask> {
  protected readonly todos = new Set<string>();
  /** The event type whose events a filter is being made for. */
  protected current = '';

  constructor(protected readonly opts: NrqlOptions) {
    super();
  }

  /** What an attribute is called. */
  protected tag(table: Table, name: string): string {
    if (Object.hasOwn(table.tags, name)) return table.tags[name]!;
    if (IDS.test(name) && table.tags['entity.name']) return table.tags['entity.name'];
    const why = table.without?.find(([re]) => re.test(name))?.[1];
    if (why) throw new Untranslatable(`it uses "${name}": ${why}`);
    if (!table.other) throw new Untranslatable(`it uses "${name}", which ${table.what} don't have in Opsvorn`);
    const tag = table.other(name);
    if (table.store === 'metrics' && table.things && (table.what !== 'metrics' || tag !== name)) this.todos.add(`Your ${table.what} need the tag ${tag} for what was "${name}" in New Relic`);
    return tag;
  }

  /** All the conditions of a query for what one table holds. */
  protected filter(conditions: NrqlExpr[], table: Table): Out {
    const parts = conditions.map((c) => this.test(c, table)).filter((c) => c !== SILENT);
    return every(parts);
  }

  private test(e: NrqlExpr, table: Table): Out {
    if (e.t === 'bin' && (e.op === 'and' || e.op === 'or')) {
      const parts = [this.test(e.left, table), this.test(e.right, table)];
      const said = parts.filter((p) => p !== SILENT);
      if (e.op === 'or') return said.length < 2 ? SILENT : some(said);
      return said.length ? every(said) : SILENT;
    }
    if (e.t === 'where') return this.test(e.of, table);
    if (e.t === 'not') {
      const of = this.test(e.of, table);
      return of === SILENT ? SILENT : none(of);
    }
    if (e.t === 'is') {
      const is = (what: string) => this.compare(e.of, e.not ? '!=' : '=', { t: 'truth', value: what === 'true' }, table);
      if (e.what === 'true' || e.what === 'false') return is(e.what);
      const name = this.named(e.of);
      if (e.what === 'nan' || MEANT.test(name) || this.isNumber(table, name)) return SILENT;
      const there = this.has(table, name);
      return e.not ? there : none(there);
    }
    if (e.t === 'bin') {
      const flipped: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=', '!=': '!=' };
      const fixed = (x: NrqlExpr) => x.t === 'text' || x.t === 'number' || x.t === 'truth' || x.t === 'variable';
      if (fixed(e.left) && !fixed(e.right) && flipped[e.op]) return this.compare(e.right, flipped[e.op]!, e.left, table);
      return this.compare(e.left, e.op, e.right, table);
    }
    if (e.t === 'field') return this.compare(e, '=', { t: 'truth', value: true }, table);
    if (e.t === 'variable') {
      this.todos.add(`A whole condition came from the variable ${e.name}, which was left out`);
      return SILENT;
    }
    if (e.t === 'truth' && e.value) return SILENT;
    if (e.t === 'call' && e.name === 'allcolumnsearch' && e.args[0]?.value.t === 'text') return term(phrase(e.args[0].value.value));
    throw new Untranslatable('it has a condition that is not a comparison');
  }

  private isNumber(table: Table, name: string): boolean {
    return Object.hasOwn(table.numbers, name) || (table.store === 'metrics' && /^(?:apm|newrelic|k8s|aws|azure|gcp|host|container)\./.test(name) && !Object.hasOwn(table.tags, name));
  }

  private has(table: Table, name: string): Out {
    const field = this.tag(table, name);
    return field === 'message' ? SILENT : field === 'service' || field === 'host' ? SILENT : exists(field);
  }

  /** The attribute that is compared. */
  protected named(e: NrqlExpr): string {
    if (e.t === 'field') return e.name;
    // `a OR b`: the names that two versions of an agent use for the same thing.
    if (e.t === 'bin' && e.op === 'or') {
      const [first, second] = [this.named(e.left), this.named(e.right)];
      this.todos.add(`It read "${first}" or "${second}"; now it reads "${first}"`);
      return first;
    }
    if (e.t === 'call') {
      const of = e.args[0]?.value;
      if (/^(?:lower|upper|string|numeric|boolean|tostring|trim)$/.test(e.name) && of) return this.named(of);
      if (/^(?:capture|aparse|substring|position|length|jparse|decode|mapkeys|mapvalues)$/.test(e.name)) throw new Untranslatable(`it reads a part of a text with ${e.name}(): add a log pipeline that makes it an attribute, and use that`);
      if (/(?:of)$/.test(e.name)) throw new Untranslatable('it only looks at some hours or days');
      if (e.name === 'eventtype') return 'eventType';
      throw new Untranslatable(`it has a condition on ${e.name}()`);
    }
    throw new Untranslatable('it compares a calculation with a value');
  }

  private compare(left: NrqlExpr, op: string, right: NrqlExpr, table: Table): Out {
    const name = this.named(left);
    if (name === 'eventType') {
      const named = (right.t === 'list' ? right.items : [right]).some((v) => v.t === 'text' && v.value === this.current);
      return named === /^(?:=|in|like)$/.test(op) ? SILENT : NONE;
    }
    if (name === 'timestamp') {
      this.todos.add('It was limited to a fixed time, which was left out');
      return SILENT;
    }
    const special = this.special(name, op, right, table);
    if (special) return special;
    if (MEANT.test(name)) return SILENT;
    const inverted = op === '!=' || op.startsWith('not ');
    const test = this.positive(name, inverted ? (op === '!=' ? '=' : op.slice(4)) : op, right, table);
    return test === SILENT ? SILENT : inverted ? none(test) : test;
  }

  /** Conditions that Opsvorn has another word for. */
  private special(name: string, op: string, right: NrqlExpr, table: Table): Out | null {
    if (table.store !== 'spans') return null;
    const value = right.t === 'text' ? right.value : right.t === 'truth' ? `${right.value}` : right.t === 'number' ? `${right.value}` : '';
    const not = op === '!=' || op.startsWith('not ');
    const either = (yes: string, is: boolean) => term(is === not ? `-${yes}` : yes);
    if (/^error$|^otel\.status_code$|^status\.code$|^nr\.hasError$/.test(name)) return either('status:error', /^(?:true|error|2)$/i.test(value));
    if (name === 'nr.entryPoint' || name === 'isRoot') return either(name === 'isRoot' ? 'root:true' : 'entry:true', value !== 'false');
    if (name === 'transactionType' || (name === 'name' && /^(?:Web|Other)Transaction\/?%?$/.test(value))) return either('kind:server', /^web/i.test(value));
    if (name === 'category' && /^(?:datastore|http)$/.test(value)) return either(value === 'http' ? '@http.request.method:*' : '@db.system:*', true);
    if (name === 'apdexPerfZone' || name === 'apdex') {
      this.todos.add(`The Apdex zones assume that a request may take ${APDEX_T / 1000} s; change the durations when yours is another`);
      const zones: Record<string, string> = { S: `@duration:<=${APDEX_T}`, T: `@duration:[${APDEX_T} TO ${4 * APDEX_T}]`, F: `@duration:>${4 * APDEX_T}` };
      const zone = zones[value];
      if (zone) return either(zone, true);
    }
    return null;
  }

  private positive(name: string, op: string, right: NrqlExpr, table: Table): Out {
    if (op === 'in') {
      const items = right.t === 'list' ? right.items : [right];
      if (items.some((i) => i.t === 'query')) throw new Untranslatable('it takes the values to look for from another query');
      return this.any(items.map((i) => this.positive(name, '=', i, table)));
    }
    const value = this.fixed(right);
    if (value === null) return SILENT;
    if (IDS.test(name)) return this.byId(name, value, table);
    if (/^[<>]/.test(op)) return this.sized(name, op, value, table);
    const field = this.tag(table, name);
    if (field === 'status_class') return term(`status_class:${/^[1-5]/.exec(value)?.[0] ?? '*'}xx`);
    if (op === 'rlike') {
      const found = regexGlobs(value.replace(/^\(\?i\)/, ''));
      if (!found) throw new Untranslatable('it has a regular expression that no wildcards can stand for');
      if (found.approximate) this.todos.add(`The regular expression ${value.slice(0, 80)} became wildcards, which may match more`);
      return this.any(found.globs.map((g) => this.like(table, field, name, g.replace(/\*/g, '%'))));
    }
    if (op === 'like') return this.like(table, field, name, value);
    return this.is(table, field, this.meaning(field, name, value, table));
  }

  /** One of several; one that says nothing leaves nothing to look for. */
  private any(items: Out[]): Out {
    if (!items.length || items.includes(SILENT)) return SILENT;
    return some(items);
  }

  /** The text of a value, with a mark for a variable; null when it is a variable that Opsvorn can't put there. */
  private fixed(e: NrqlExpr): string | null {
    if (e.t === 'variable') return this.variable(e.name);
    if (e.t === 'regex') return e.value;
    if (e.t === 'number' || e.t === 'truth') return `${e.value}`;
    if (e.t === 'neg' && e.of.t === 'number') return `${-e.of.value}`;
    if (e.t === 'field') throw new Untranslatable(`it compares with another attribute, "${e.name}"`);
    if (e.t !== 'text') throw new Untranslatable('it compares with a calculated value');
    const whole = /^%?\{\{\s*([\w.-]+)\s*\}\}%?$/.exec(e.value);
    if (whole) return this.variable(whole[1]!);
    const part = /\{\{\s*([\w.-]+)\s*\}\}/.exec(e.value);
    if (part) {
      this.todos.add(`A filter put the variable ${part[1]} into a longer text, which was left out`);
      return null;
    }
    return e.value;
  }

  private variable(name: string): string | null {
    const ours = this.opts.variables?.get(name);
    if (ours) return markVariable(ours);
    this.todos.add(`The filter by the variable ${name} was left out`);
    return null;
  }

  private byId(name: string, value: string, table: Table): Out {
    const known = this.opts.entities?.get(value);
    if (known && table.tags['entity.name']) return this.is(table, table.tags['entity.name'], known);
    this.todos.add(`New Relic's own ids mean nothing in Opsvorn: choose by name instead of by ${name}`);
    return SILENT;
  }

  private sized(name: string, op: string, value: string, table: Table): Out {
    const number = Number(value);
    if (hasVariable(value) || !Number.isFinite(number)) throw new Untranslatable(`it compares "${name}" with a text by size`);
    const field = Object.hasOwn(table.numbers, name) ? undefined : this.tag(table, name);
    if (field === 'status_class') {
      const classes = [1, 2, 3, 4, 5].filter((c) => (op.startsWith('>') ? c * 100 + 99 >= number + (op === '>' ? 1 : 0) : c * 100 <= number - (op === '<' ? 1 : 0)));
      return this.any(classes.map((c) => term(`status_class:${c}xx`)));
    }
    if (table.store === 'metrics') throw new Untranslatable(`it leaves out single measurements by the size of "${name}", which Opsvorn's metrics can't`);
    const measured = table.numbers[name];
    return term(`${measured?.field ?? field}:${op}${Number((number / (measured?.scale ?? 1)).toPrecision(12))}`);
  }

  /** What a value is called in Opsvorn. */
  private meaning(field: string, name: string, value: string, table: Table): string {
    if (hasVariable(value)) return value;
    if (field === 'resource' && table.store === 'spans') return transactionName(value);
    if (table.store === 'logs' && field === 'status') return statusValue(value);
    if (field === 'status' && name === 'result') return /^success$/i.test(value) ? 'up' : /^fail/i.test(value) ? 'down' : value.toLowerCase();
    if (field === 'type' && Object.hasOwn(PROBES, value)) return PROBES[value]!;
    if (/^(?:pod_phase|kind|device|k8s\.container\.status\.state)$/.test(field)) return value.toLowerCase();
    return value;
  }

  private is(table: Table, field: string, value: string): Out {
    if (/[\0-\x1f\x7f]/.test(value)) throw new Untranslatable('it looks for a value with control characters');
    if (table.store !== 'metrics') return field === 'message' ? term(hasVariable(value) ? unmarkVariables(value) : phrase(value)) : term(`${field}:${searchValue(value, false)}`);
    return term(`${field}:${value === '' ? '""' : unmarkVariables(quoteValue(value))}`);
  }

  private like(table: Table, field: string, name: string, pattern: string): Out {
    if (hasVariable(pattern)) return this.is(table, field, pattern);
    if (/^%*$/.test(pattern)) return this.has(table, name);
    if (field === 'message') return every(pattern.split('%').filter((p) => p.trim()).map((p) => term(containing(p.trim()))));
    const parts = field === 'resource' && table.store === 'spans' ? transactionName(pattern).replace(/^%+$/, '%') : pattern;
    if (/^%$/.test(parts)) return SILENT;
    if (!parts.includes('%')) return this.is(table, field, this.meaning(field, name, parts, table));
    if (field === 'pod_phase') throw new Untranslatable('it looks at the phase of pods in a way that Opsvorn has no query for');
    const lower = /^(?:kind|device|status)$/.test(field) ? parts.toLowerCase() : parts;
    if (table.store !== 'metrics') return term(`${field}:${searchValue(lower.replace(/%+/g, '*'), true)}`);
    return term(`${field}:${lower.replace(/%/g, '*').replace(/[\s,{}()"'\\]+/g, '*').replace(/\*{2,}/g, '*')}`);
  }
}
