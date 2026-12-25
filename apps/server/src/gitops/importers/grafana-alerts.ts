import { addMonitors, type Check, logCheck, metricCheck, type MonitorDraft, templateLabels } from './alerts';
import { type ImportBuilder, type ImportOptions, isObject, list, num, str, strings } from './common';
import { CALCS, datasourceType, interpolate, languageOf, macro, obj, type Reducer } from './grafana-query';
import { logCondition } from './logql';
import { alertDraft, type Recorded, refusal, withRecorded } from './prometheus';
import { constant, type Node, parseLogQL, parsePromQL, promDuration, Untranslatable, walk } from './promparse';
import { promConditions } from './promql';

type Json = Record<string, unknown>;

interface RuleQuery {
  refId: string;
  /** Type of the data source, `__expr__` for expressions, '' when the file doesn't say. */
  type: string;
  model: Json;
  /** Seconds that the query looks back. */
  range: number;
}

export interface GrafanaRule {
  name: string;
  from: string;
  condition: string;
  data: RuleQuery[];
  labels: Record<string, string>;
  annotations: Record<string, string>;
  forSeconds: number;
  receiver?: string;
  noData: string;
  paused: boolean;
  /** Fills in the variables of the dashboard that an alert belongs to. */
  variables?: (text: string) => string;
}

const seconds = (v: unknown): number => num(v) ?? promDuration(str(v)) ?? 0;

function rule(r: Json, outer: Json, place: { folder?: string; group?: string }): GrafanaRule | null {
  const name = str(r.title);
  if (!name || !Array.isArray(r.data) || !str(r.condition)) return null;
  const folder = place.folder ?? '';
  const group = place.group || str(r.ruleGroup ?? r.rule_group);
  const settings = r.notification_settings ?? r.notificationSettings;
  return {
    name,
    from: `grafana:${[folder, group, name].filter(Boolean).join('/')}`,
    condition: str(r.condition),
    data: list(r.data).map((q) => ({
      refId: str(q.refId),
      type: str(q.datasourceUid) === '__expr__' || str(q.datasourceUid) === '-100' ? '__expr__' : datasourceType(obj(q.model).datasource),
      model: obj(q.model),
      range: num(obj(q.relativeTimeRange).from) ?? 600,
    })),
    labels: { ...(folder ? { folder } : {}), ...strings(outer.labels ?? r.labels) },
    annotations: strings(outer.annotations ?? r.annotations),
    forSeconds: seconds(outer.for ?? r.for),
    receiver: str(isObject(settings) ? settings.receiver : undefined) || undefined,
    noData: str(r.noDataState ?? r.no_data_state),
    paused: (r.isPaused ?? r.is_paused) === true,
  };
}

/** Alert rules from provisioning files and exports, the provisioning API, or the ruler API. */
export function readGrafanaRules(doc: Json): GrafanaRule[] {
  const alone = rule(doc, doc, {});
  if (alone) return [alone];
  const from = (groups: Json[], folder: string) =>
    groups.flatMap((g) =>
      list(g.rules).flatMap((r) => rule(isObject(r.grafana_alert) ? r.grafana_alert : r, r, { folder: str(g.folder) || folder, group: str(g.name ?? g.title) }) ?? []),
    );
  if (Array.isArray(doc.groups)) return from(list(doc.groups), '');
  if (Array.isArray(doc.rules)) return from([doc], '');
  return Object.entries(doc).flatMap(([folder, groups]) => from(list(groups), folder));
}

/** The alert of a panel, as Grafana kept them before version 9. */
export function legacyAlert(panel: Json, dashboard: { title: string; interpolate: (text: string) => string }): GrafanaRule {
  const alert = obj(panel.alert);
  const ranges = new Map(list(alert.conditions).map((c) => (Array.isArray(obj(c.query).params) ? (obj(c.query).params as unknown[]).map(str) : [])).map(([ref, range]) => [ref ?? '', seconds(range)]));
  const states: Record<string, string> = { alerting: 'Alerting', no_data: 'NoData', ok: 'OK', keep_state: 'KeepLast' };
  const name = str(alert.name) || str(panel.title) || 'Alert';
  return {
    name,
    from: `grafana:${dashboard.title}/${name}`,
    condition: '__condition',
    data: [
      ...list(panel.targets).map((t) => ({ refId: str(t.refId), type: datasourceType(t.datasource) || datasourceType(panel.datasource), model: t, range: ranges.get(str(t.refId)) || 300 })),
      { refId: '__condition', type: '__expr__', model: { type: 'classic_conditions', conditions: alert.conditions }, range: 0 },
    ],
    labels: strings(alert.alertRuleTags),
    annotations: strings({ message: alert.message }),
    forSeconds: seconds(alert.for),
    noData: states[str(alert.noDataState)] ?? 'NoData',
    paused: false,
    variables: (text) => dashboard.interpolate(text),
  };
}

// ---------------------------------------------------------------- conditions

interface Value {
  node: Node;
  language?: 'promql' | 'logql';
  /** How the rule reduces the query's series to one number, and over which time. */
  reduce?: { reducer: Reducer; range: number };
  recovery?: number;
}

const COMPARATORS: Record<string, string> = { gt: '>', lt: '<', gte: '>=', lte: '<=', eq: '==', ne: '!=' };
const OPPOSITE: Record<string, string> = { '>': '<=', '<': '>=', '>=': '<', '<=': '>', '==': '!=', '!=': '==' };
const holds = (a: number, op: string, b: number) => (op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : op === '<=' ? a <= b : op === '==' ? a === b : a !== b);
const isNumber = (v: Node, n: number) => constant(v) === n;

/** `node op value`, where the query itself may already compare. */
function compare(node: Node, op: string, value: number): Node {
  if (node.t === 'call' && /^absent/.test(node.fn) && holds(1, op, value)) return node;
  if (node.t === 'bin' && OPPOSITE[node.op]) {
    if (node.bool) {
      if (holds(1, op, value) && !holds(0, op, value)) return { ...node, bool: false };
      if (holds(0, op, value) && !holds(1, op, value)) return { ...node, bool: false, op: OPPOSITE[node.op]! };
    } else {
      const own = constant(node.right);
      const same = op[0] === node.op[0] && own !== null;
      if (!(same && (op[0] === '>' ? value > own : value < own))) return node;
      return { ...node, op, right: { t: 'num', v: value } };
    }
  }
  if (node.t === 'bin' && (node.op === 'and' || node.op === 'or' || node.op === 'unless') && holds(1, op, value)) return node;
  return { t: 'bin', op, bool: false, left: node, right: { t: 'num', v: value } };
}

function evaluate(v: Value, evaluator: Json): Node {
  const type = str(evaluator.type);
  const [first = 0, second = 0] = Array.isArray(evaluator.params) ? evaluator.params.map((p) => num(p) ?? 0) : [];
  if (type === 'no_value') return { t: 'call', fn: 'absent', args: [v.node] };
  if (COMPARATORS[type]) return compare(v.node, COMPARATORS[type], first);
  const range = /^(within|outside)_range(_included)?$/.exec(type);
  if (!range) throw new Untranslatable(`its condition "${type}" has no equivalent`);
  if (v.language === 'logql') throw new Untranslatable('it compares a log query with a range of values');
  const middle: Node = { t: 'bin', op: '-', bool: false, left: v.node, right: { t: 'num', v: (first + second) / 2 } };
  const op = range[1] === 'within' ? (range[2] ? '<=' : '<') : range[2] ? '>=' : '>';
  return { t: 'bin', op, bool: false, left: { t: 'call', fn: 'abs', args: [middle] }, right: { t: 'num', v: Math.abs(second - first) / 2 } };
}

const REF = '__ref_';

class Conditions {
  private seen = new Set<string>();

  constructor(private readonly rule: GrafanaRule) {}

  private value(ref: string): Value {
    const q = this.rule.data.find((d) => d.refId === ref);
    if (!q) throw new Untranslatable(`its condition uses "${ref}", which isn't in the rule`);
    if (this.seen.has(ref)) throw new Untranslatable('its expressions refer to each other');
    this.seen.add(ref);
    const out = q.type === '__expr__' ? this.expression(q.model) : this.query(q);
    this.seen.delete(ref);
    return out;
  }

  private query(q: RuleQuery): Value {
    const expr = str(q.model.expr);
    const language = languageOf(q.type, expr);
    if (!expr.trim()) throw new Untranslatable(`its query ${q.refId} is empty`);
    const text = interpolate(this.rule.variables?.(expr) ?? expr, macro);
    const node = language === 'logql' ? parseLogQL(text) : parsePromQL(text);
    const instant = q.model.instant === true || str(q.model.queryType) === 'instant';
    return { node, language, reduce: instant ? undefined : { reducer: 'last', range: q.range } };
  }

  private expression(m: Json): Value {
    const type = str(m.type);
    const ref = str(m.expression).trim().replace(/^\$\{?(\w+)\}?$/, '$1');
    if (type === 'resample') return this.value(ref);
    if (type === 'reduce') return this.reduced(this.value(ref), str(m.reducer));
    if (type === 'math') return this.math(str(m.expression));
    const conditions = list(m.conditions);
    if (type === 'threshold') {
      const v = this.value(ref);
      const c = conditions[0] ?? {};
      return { ...v, node: evaluate(v, obj(c.evaluator)), recovery: num((obj(c.unloadEvaluator).params as unknown[] | undefined)?.[0]) };
    }
    if (type !== 'classic_conditions') throw new Untranslatable(`"${type || 'unknown'}" expressions have no equivalent`);
    let out: Value | undefined;
    for (const c of conditions) {
      const params = obj(c.query).params;
      const v = this.reduced(this.value(str(Array.isArray(params) ? params[0] : '')), str(obj(c.reducer).type));
      const node = evaluate(v, obj(c.evaluator));
      out = out ? this.join(out, { ...v, node }, str(obj(c.operator).type) === 'or' ? 'or' : 'and') : { ...v, node };
    }
    if (!out) throw new Untranslatable('it has no condition');
    return out;
  }

  private reduced(v: Value, name: string): Value {
    const reducer = CALCS[name.toLowerCase()];
    if (reducer) return { ...v, reduce: v.reduce ? { ...v.reduce, reducer } : undefined };
    if (name === 'count_non_null' || name === 'count') throw new Untranslatable('it counts the points of a series');
    throw new Untranslatable(`its calculation "${name}" has no equivalent`);
  }

  private join(a: Value, b: Value, op: string): Value {
    if (a.language && b.language && a.language !== b.language) throw new Untranslatable('it combines metrics with logs');
    return { node: { t: 'bin', op, bool: false, left: a.node, right: b.node }, language: a.language ?? b.language, reduce: a.reduce?.reducer !== 'last' ? (a.reduce ?? b.reduce) : (b.reduce ?? a.reduce) };
  }

  private math(text: string): Value {
    const values = new Map<string, Value>();
    const source = text
      .replace(/\$\{([^}]+)\}|\$(\w+)/g, (_all, a?: string, b?: string) => {
        const ref = a ?? b!;
        if (!values.has(ref)) values.set(ref, this.value(ref));
        return ` ${REF}${ref} `;
      })
      .replace(/&&/g, ' and ')
      .replace(/\|\|/g, ' or ')
      .replace(/\*\*/g, '^')
      .replace(/\blog\(/g, 'ln(');
    const used = [...values.values()];
    const languages = new Set(used.map((v) => v.language).filter(Boolean));
    if (languages.size > 1) throw new Untranslatable('it combines metrics with logs');
    const fill = (n: Node): Node => {
      if (n.t === 'sel' && n.name.startsWith(REF)) return values.get(n.name.slice(REF.length))!.node;
      if (n.t === 'call') return { ...n, args: n.args.map(fill) };
      if (n.t === 'neg') return { ...n, arg: fill(n.arg) };
      if (n.t !== 'bin') return n;
      const [left, right] = [fill(n.left), fill(n.right)];
      const value = constant(right);
      return OPPOSITE[n.op] && value !== null ? compare(left, n.op, value) : { ...n, left, right };
    };
    const node = fill(parsePromQL(source));
    return { node, language: [...languages][0], reduce: used.find((v) => v.reduce && v.reduce.reducer !== 'last')?.reduce ?? used[0]?.reduce };
  }

  run(): Value {
    const v = this.value(this.rule.condition);
    let compares = false;
    walk(v.node, (n) => {
      if ((n.t === 'bin' && OPPOSITE[n.op]) || (n.t === 'call' && /^absent/.test(n.fn))) compares = true;
    });
    return compares ? v : { ...v, node: { t: 'bin', op: '!=', bool: false, left: v.node, right: { t: 'num', v: 0 } } };
  }
}

function checks(rule: GrafanaRule, recorded: Recorded, opts: ImportOptions, todos: Set<string>): { checks: Check[]; logs: boolean } {
  const v = new Conditions(rule).run();
  const hints = templateLabels([...Object.values(rule.annotations), ...Object.values(rule.labels)]);
  const timing = v.reduce && v.reduce.reducer !== 'last' ? { window: Math.max(v.reduce.range, rule.forSeconds), aggregation: v.reduce.reducer } : {};
  const recovery = v.recovery;
  if (v.language === 'logql') {
    const c = logCheck(logCondition(v.node, rule.forSeconds, { hints, todos }));
    return { checks: [{ ...c, recovery }], logs: true };
  }
  if (v.node.t === 'bin' && isNumber(v.node.left, 0) && isNumber(v.node.right, 0)) throw new Untranslatable('it compares two fixed numbers');
  const found = withRecorded(v.node, recorded, todos, (n, own) => promConditions(n, rule.forSeconds, { hints, scraped: opts.metricsFrom === 'scrape', todos: own }).map(metricCheck));
  return { checks: found.map((c) => (c.missing || c.detection ? c : { ...c, ...timing, recovery: found.length === 1 ? recovery : undefined })), logs: false };
}

const NO_DATA: Record<string, MonitorDraft['noData']> = { Alerting: 'alert', NoData: 'warn', OK: 'resolve', KeepLast: 'last' };

export function convertGrafanaAlerts(b: ImportBuilder, rules: GrafanaRule[], recorded: Recorded, opts: ImportOptions): void {
  let unrouted = 0;
  for (const r of rules) {
    const todos = new Set<string>();
    try {
      const { checks: found, logs } = checks(r, recorded, opts, todos);
      const draft = alertDraft(r, logs, opts, todos);
      if (!draft.channels?.length) unrouted++;
      addMonitors(b, { ...draft, enabled: !r.paused, noData: NO_DATA[r.noData], from: r.from }, found, todos);
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      b.skip(refusal(err, r.data.map((q) => str(q.model.expr ?? q.model.rawSql ?? q.model.query)).filter(Boolean).join(' ; ')), r.name, 'Monitor');
    }
  }
  if (unrouted) b.todos.push({ message: `${unrouted} alert${unrouted > 1 ? 's have' : ' has'} no notification channel: map contact points, labels (severity=critical) or "default" to a channel, or add channels to the monitors` });
}
