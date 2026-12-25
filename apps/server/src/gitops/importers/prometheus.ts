import {
  addMonitors, type Check, convertTemplate, logCheck, mappedChannels, metricCheck, type MonitorDraft, severityOf, templateLabels,
} from './alerts';
import {
  ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, list, num, parseDocuments, str, strings,
} from './common';
import { logCondition } from './logql';
import { constant, type Matcher, type Node, parseLogQL, parsePromQL, promDuration, type Selector, Untranslatable, walk } from './promparse';
import { promConditions } from './promql';

type Json = Record<string, unknown>;

/** An alerting or recording rule of Prometheus, Loki, Mimir or VictoriaMetrics. */
export interface PromRule {
  name: string;
  expr: string;
  recording: boolean;
  forSeconds: number;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  group: string;
}

const seconds = (v: unknown): number => num(v) ?? promDuration(str(v)) ?? 0;

export function toRule(r: Json, group: string): PromRule | null {
  const type = str(r.type).toLowerCase();
  const recording = r.record !== undefined || type === 'recording';
  const name = str(r.alert ?? r.record ?? (type ? r.name : undefined));
  const expr = str(r.expr ?? r.query).trim();
  if (!name || !expr) return null;
  return { name, expr, recording, forSeconds: seconds(r.for ?? r.duration), labels: strings(r.labels), annotations: strings(r.annotations), group };
}

/** Finds the rules of a document; says so when it is another kind of file. */
export function findRules(b: ImportBuilder, doc: unknown, file: string, out: PromRule[]): void {
  if (Array.isArray(doc)) return doc.forEach((d) => findRules(b, d, file, out));
  if (!isObject(doc)) return;
  const groups = Array.isArray(doc.groups) ? doc.groups : isObject(doc.spec) && Array.isArray(doc.spec.groups) ? doc.spec.groups : isObject(doc.data) && Array.isArray(doc.data.groups) ? doc.data.groups : null;
  if (groups) {
    for (const g of list(groups)) for (const r of list(g.rules)) {
      const rule = toRule(r, str(g.name));
      if (rule) out.push(rule);
    }
    return;
  }
  if (Array.isArray(doc.items)) return findRules(b, doc.items, file, out);
  if (str(doc.kind) === 'ConfigMap' && isObject(doc.data)) {
    for (const [name, text] of Object.entries(doc.data)) if (/\.(ya?ml|rules|json)$/.test(name)) readRules(b, { name: `${file}/${name}`, text: str(text) }, out);
    return;
  }
  if (doc.route !== undefined || doc.receivers !== undefined) {
    return b.skip('This is an Alertmanager configuration. Create the receivers as notification channels, then map labels such as team=payments, or a receiver, to them when you import the rules', file);
  }
  if (doc.scrape_configs !== undefined || doc.global !== undefined || doc.remote_write !== undefined) {
    return b.skip('This is the Prometheus configuration, which holds no alerts. Add a remote_write entry for Opsvorn to it, and import the files listed under rule_files', file);
  }
  const nested = Object.entries(doc).filter(([, v]) => list(v).some((g) => Array.isArray(g.rules)));
  nested.forEach(([, v]) => findRules(b, { groups: v }, file, out));
}

export function readRules(b: ImportBuilder, file: ImportFile, out: PromRule[]): void {
  let docs: unknown[];
  try {
    docs = parseDocuments(file.text);
  } catch (err) {
    return b.skip(`The file can't be read as YAML or JSON: ${(err as Error).message}`, file.name);
  }
  const before = out.length + b.skipped.length;
  for (const doc of docs) findRules(b, doc, file.name ?? 'the file', out);
  if (out.length + b.skipped.length === before) b.skip('No alerting rules were found in this file', file.name);
}

/** Whether a query is LogQL: selectors without a metric name, filters or parsers. */
export function isLogQL(text: string): boolean {
  try {
    let nameless = false;
    walk(parsePromQL(text), (n) => {
      if (n.t === 'sel' && !n.name && !n.matchers.some((m) => m.label === '__name__')) nameless = true;
    });
    return nameless;
  } catch {
    try {
      let logs = false;
      walk(parseLogQL(text), (n) => {
        if (n.t === 'logs') logs = true;
      });
      return logs;
    } catch {
      return /\{[^}]*\}\s*(\|[=~>]|!=|!~|\|\s*\w)/.test(text);
    }
  }
}

function rewrite(node: Node, leaf: (sel: Selector) => Node): Node {
  switch (node.t) {
    case 'sel':
      return leaf(node);
    case 'sub':
    case 'neg':
      return { ...node, arg: rewrite(node.arg, leaf) };
    case 'call':
      return { ...node, args: node.args.map((a) => rewrite(a, leaf)) };
    case 'agg':
      return { ...node, arg: rewrite(node.arg, leaf), param: node.param && rewrite(node.param, leaf) };
    case 'bin':
      return { ...node, left: rewrite(node.left, leaf), right: rewrite(node.right, leaf) };
    default:
      return node;
  }
}

/** Recorded metrics by name; rules that share a name differ in their fixed labels. */
export type Recorded = Map<string, Array<{ expr: string; labels: Record<string, string> }>>;

export function recordedBy(rules: PromRule[]): Recorded {
  const out: Recorded = new Map();
  for (const r of rules) if (r.recording) out.set(r.name, [...(out.get(r.name) ?? []), { expr: r.expr, labels: r.labels }]);
  return out;
}

const matches = (m: Matcher, value: string) => {
  if (m.op === '=' || m.op === '!=') return (m.value === value) === (m.op === '=');
  try {
    return new RegExp(`^(?:${m.value})$`).test(value) === (m.op === '=~');
  } catch {
    return false;
  }
};

/** Replaces recorded metrics by the queries that record them. */
function expand(node: Node, recorded: Recorded, used: Set<string>, depth = 0): Node {
  return rewrite(node, (sel) => {
    const rules = recorded.get(sel.name);
    if (!rules || sel.offset || depth > 8) return sel;
    const fits = rules.filter((r) => sel.matchers.every((m) => r.labels[m.label] === undefined || matches(m, r.labels[m.label]!)));
    if (fits.length !== 1) return sel;
    const extra = sel.matchers.filter((m) => fits[0]!.labels[m.label] === undefined);
    const body = rewrite(expand(parsePromQL(fits[0]!.expr), recorded, used, depth + 1), (s) => ({ ...s, matchers: [...s.matchers, ...extra] }));
    used.add(sel.name);
    return sel.range ? { t: 'sub', arg: body, range: sel.range } : body;
  });
}

const recordedTodo = (names: string[]) =>
  `Uses the recorded metric${names.length > 1 ? 's' : ''} ${names.join(', ')}: Prometheus has to keep evaluating the recording rule${names.length > 1 ? 's' : ''} and sending the result to Opsvorn`;

/** Runs a translation with recorded metrics replaced, or with the recorded metrics themselves when that isn't possible. */
export function withRecorded<T>(node: Node, recorded: Recorded, todos: Set<string>, translate: (node: Node, todos: Set<string>) => T): T {
  const attempt = (n: Node) => {
    const own = new Set<string>();
    const out = translate(n, own);
    const names = new Set<string>();
    walk(n, (s) => {
      if (s.t === 'sel' && (s.name.includes(':') || recorded.has(s.name))) names.add(s.name);
    });
    if (names.size) own.add(recordedTodo([...names]));
    own.forEach((t) => todos.add(t));
    return out;
  };
  const used = new Set<string>();
  let expanded = node;
  try {
    expanded = expand(node, recorded, used);
    if (used.size) return attempt(expanded);
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
  }
  return attempt(node);
}

export interface RuleContext {
  hints: string[];
  forSeconds: number;
  recorded: Recorded;
  scraped: boolean;
  todos: Set<string>;
}

/** What monitors have to check for an alert's expression. */
export function ruleChecks(text: string, ctx: RuleContext): { checks: Check[]; logs: boolean } {
  const { hints, forSeconds, recorded, scraped, todos } = ctx;
  if (isLogQL(text)) return { checks: [logCheck(logCondition(parseLogQL(text), forSeconds, { hints, todos }))], logs: true };
  const node = parsePromQL(text);
  if (constant(node) !== null || (node.t === 'call' && node.fn === 'vector')) throw new Untranslatable('it always fires, to prove that alerting works: create a heartbeat monitor for that');
  return { checks: withRecorded(node, recorded, todos, (n, own) => promConditions(n, forSeconds, { hints, scraped, todos: own }).map(metricCheck)), logs: false };
}

export const refusal = (err: Untranslatable, query: string) => `Not converted because ${err.message}. Query: ${query.replace(/\s+/g, ' ').trim().slice(0, 1500)}`;

/** Name, severity, tags, channels and message of an alert from its labels and annotations. */
export function alertDraft(rule: Pick<PromRule, 'name' | 'labels' | 'annotations' | 'forSeconds'> & { receiver?: string }, logs: boolean, opts: ImportOptions, todos: Set<string>): Omit<MonitorDraft, 'from'> {
  const { labels, annotations } = rule;
  const text = ['summary', 'message', 'description'].map((k) => annotations[k]?.trim()).filter((t, i, all): t is string => Boolean(t) && all.indexOf(t) === i);
  const runbook = annotations.runbook_url ?? annotations.runbook;
  const plain = Object.entries(labels).filter(([k, v]) => !['severity', 'alertname'].includes(k) && v && !v.includes('{{'));
  return {
    name: rule.name,
    severity: severityOf(labels.severity ?? labels.priority ?? labels.level),
    tags: plain.map(([k, v]) => `${k}:${v}`),
    channels: mappedChannels(labels, rule.receiver, opts.channelMap ?? {}),
    message: convertTemplate([...text, ...(runbook ? [`Runbook: ${runbook}`] : [])].join('\n\n'), logs, todos),
    forSeconds: rule.forSeconds,
  };
}

/** Converts alerting rules, reading the queries of recording rules where alerts use them. */
export function convertRules(b: ImportBuilder, rules: PromRule[], opts: ImportOptions): void {
  const recorded = recordedBy(rules);
  let unrouted = 0;
  for (const r of rules) {
    if (r.recording) continue;
    const todos = new Set<string>();
    const hints = templateLabels([...Object.values(r.annotations), ...Object.values(r.labels)]);
    try {
      const { checks, logs } = ruleChecks(r.expr, { hints, forSeconds: r.forSeconds, recorded, scraped: opts.metricsFrom === 'scrape', todos });
      const draft = alertDraft(r, logs, opts, todos);
      if (!draft.channels?.length) unrouted++;
      addMonitors(b, { ...draft, from: `prometheus:${r.group ? `${r.group}/` : ''}${r.name}` }, checks, todos);
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      b.skip(refusal(err, r.expr), r.name, 'Monitor');
    }
  }
  if (unrouted) b.todos.push({ message: `${unrouted} alert${unrouted > 1 ? 's have' : ' has'} no notification channel: map labels (severity=critical) or "default" to a channel, or add channels to the monitors` });
}

/** Alerting rules of Prometheus, Loki, Mimir and VictoriaMetrics: rule files, PrometheusRule resources or `/api/v1/rules`. */
export function importPrometheus(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('prometheus', 'prometheus-import');
  const rules: PromRule[] = [];
  for (const file of files) readRules(b, file, rules);
  convertRules(b, rules, opts);
  if (rules.length && rules.every((r) => r.recording)) b.skip('The files hold only recording rules. Prometheus keeps evaluating those; Opsvorn needs none for its monitors and dashboards');
  return b.result();
}
