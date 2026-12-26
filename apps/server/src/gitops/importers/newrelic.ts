import { addMonitors, channelsByTag, type Check, check, steadyCheck } from './alerts';
import { type Compare, conditionText, type QueryResult } from './columns';
import { clamp, ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, list, num, parseDocuments, str } from './common';
import { obj } from './grafana-query';
import { addNewRelicDashboard, isNewRelicDashboard } from './newrelic-dashboards';
import { addNewRelicMonitor, isNewRelicMonitor } from './newrelic-tests';
import { translateNrql } from './nrql';
import { refusal } from './prometheus';
import { Untranslatable } from './promparse';
import { durationText } from './promql';

type Json = Record<string, unknown>;

/** NerdGraph writes `thresholdDuration`, the older API `threshold_duration`. */
const get = (o: Json, name: string): unknown => o[name] ?? o[name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
const word = (v: unknown) => str(v).toUpperCase();

const OPERATORS: Record<string, Compare> = { ABOVE: '>', BELOW: '<', EQUAL: '=', EQUALS: '=', ABOVE_OR_EQUALS: '>=', BELOW_OR_EQUALS: '<=', NOT_EQUALS: '!=' };
const DIRECTIONS: Record<string, 'above' | 'below' | 'both'> = { UPPER_ONLY: 'above', LOWER_ONLY: 'below', UPPER_AND_LOWER: 'both' };

interface Term {
  critical: boolean;
  op: Compare;
  value: number;
  seconds: number;
  /** One value over the threshold is enough. */
  once: boolean;
}

/** Everything that alerts in New Relic, whichever API it came from. */
interface Condition {
  name: string;
  from: string;
  enabled: boolean;
  text: string;
  runbook: string;
  policy: string;
  query: string;
  terms: Term[];
  /** Seconds that each value covers. */
  every: number;
  /** The values are added up before they are compared. */
  sum: boolean;
  learned?: 'above' | 'below' | 'both';
  /** What happens when the data stops. */
  silence?: 'alert' | 'resolve';
  /** The alert is only about data that stops. */
  missing: boolean;
}

function term(t: Json): Term | null {
  const value = num(get(t, 'threshold'));
  const op = OPERATORS[word(t.operator)];
  if (value === undefined || !op) return null;
  const minutes = num(t.duration);
  return {
    critical: word(t.priority) !== 'WARNING',
    op,
    value,
    seconds: clamp(num(get(t, 'thresholdDuration')) ?? (minutes ?? 5) * 60, 60, 2 * 86_400),
    once: word(get(t, 'thresholdOccurrences')) === 'AT_LEAST_ONCE' || word(get(t, 'timeFunction')) === 'ANY',
  };
}

function nrqlCondition(o: Json, file: string): Condition {
  const [signal, expiration] = [obj(o.signal), obj(o.expiration)];
  const terms = list(o.terms).map(term).filter((t): t is Term => t !== null);
  return {
    name: str(o.name).trim() || file,
    from: `new-relic:condition:${str(o.id) || file}`,
    enabled: o.enabled !== false,
    text: str(o.description).trim(),
    runbook: str(get(o, 'runbookUrl')),
    policy: str(get(o, 'policyId')),
    query: str(obj(o.nrql).query),
    terms,
    every: clamp(num(get(signal, 'aggregationWindow')) ?? 60, 30, 21_600),
    sum: word(get(o, 'valueFunction')) === 'SUM',
    learned: word(o.type) === 'BASELINE' || get(o, 'baselineDirection') ? (DIRECTIONS[word(get(o, 'baselineDirection'))] ?? 'above') : undefined,
    silence: get(expiration, 'openViolationOnExpiration') === true ? 'alert' : get(expiration, 'closeViolationsOnExpiration') === true ? 'resolve' : undefined,
    missing: false,
  };
}

/** What each kind of sample of the infrastructure agent is about, beyond its host. */
const SAMPLES: Record<string, string> = {
  SystemSample: 'hostname', StorageSample: 'hostname, mountPoint', NetworkSample: 'hostname, interfaceName', ProcessSample: 'hostname, processDisplayName', ContainerSample: 'containerName',
};

/** Conditions on hosts name a kind of sample and a number of it instead of a query. */
function hostCondition(o: Json, file: string): Condition {
  const missing = str(o.type) === 'infra_host_not_reporting';
  const sample = missing ? 'SystemSample' : str(get(o, 'eventType'));
  const where = str(get(o, 'whereClause')).trim();
  const number = str(get(o, 'selectValue'));
  const limits = [
    { limit: obj(get(o, 'criticalThreshold')), priority: 'critical' },
    { limit: obj(get(o, 'warningThreshold')), priority: 'warning' },
  ];
  return {
    name: str(o.name).trim() || file,
    from: `new-relic:condition:${str(o.id) || file}`,
    enabled: o.enabled !== false,
    text: str(o.description).trim(),
    runbook: str(get(o, 'runbookUrl')),
    policy: str(get(o, 'policyId')),
    query: missing || (sample && number) ? `SELECT ${missing ? 'average(cpuPercent)' : /\w\(/.test(number) ? number : `average(${number})`} FROM ${sample}${where ? ` WHERE ${where}` : ''} FACET ${SAMPLES[sample] ?? 'entityName'}` : '',
    terms: limits.flatMap(({ limit, priority }) => term({ priority, operator: missing ? 'BELOW' : o.comparison, threshold: num(limit.value) ?? (missing ? 0 : undefined), duration: get(limit, 'durationMinutes'), time_function: get(limit, 'timeFunction') }) ?? []).slice(0, missing ? 1 : 2),
    every: 60,
    sum: false,
    missing,
  };
}

function fixedCheck(r: QueryResult, c: Condition, t: Term): Check {
  const column = r.columns[0]!;
  if (c.sum) return { ...check(column, t.op, t.value, t.seconds), aggregation: 'sum' };
  return steadyCheck(column, t.op, t.value, { seconds: t.seconds, every: Math.max(60, c.every), once: t.once && t.seconds > c.every });
}

/** The check for a value that must be usual: so many standard deviations around what New Relic predicts. */
function learnedCheck(r: QueryResult, c: Condition, t: Term): Check {
  const window = Math.max(t.seconds, 300);
  return {
    ...check(r.columns[0]!, '>=', 0, window),
    threshold: t.once ? clamp(Math.round((Math.max(60, c.every) / window) * 100), 1, 100) : 100,
    detection: { mode: 'anomaly', algorithm: 'agile', deviations: clamp(t.value, 1, 6), seasonality: 'daily', direction: c.learned },
  };
}

/** Descriptions name what an incident is about in double braces. */
function message(c: Condition, by: string[]): string {
  const text = c.text.replace(/\{\{\s*(?:json\s+)?([\w.-]+)\s*\}\}/g, (_, name: string) => {
    if (/^(?:targetName|entity\.name|accumulations\.tag\.\w+)$/.test(name)) return '{{group}}';
    if (name === 'conditionName') return c.name;
    if (name === 'policyName') return c.policy;
    if (name === 'threshold') return '{{threshold}}';
    const tag = /^(?:tags?|labels?)\.(.+)$/.exec(name)?.[1];
    if (tag) return by.includes(tag) ? `{{group.${tag}}}` : '{{group}}';
    return '';
  });
  return [text.trim(), /^https?:\/\//.test(c.runbook) ? `Runbook: ${c.runbook}` : ''].filter(Boolean).join('\n\n');
}

function addCondition(b: ImportBuilder, c: Condition, opts: ImportOptions, entities: ReadonlyMap<string, string>): void {
  const todos = new Set<string>();
  try {
    if (!c.query.trim()) throw new Untranslatable('it has no query');
    const main = c.terms.find((t) => t.critical) ?? c.terms[0];
    if (!main) throw new Untranslatable('it has no threshold');
    const r = translateNrql(c.query, { maxGroups: 3, entities });
    if (r.alerts) throw new Untranslatable('it counts the incidents of New Relic, for which Opsvorn has composite monitors');
    if (r.events || !r.columns.length) throw new Untranslatable('it lists events instead of counting them');
    for (const todo of r.todos) todos.add(todo);
    if (r.columns.length > 1) todos.add(`The query has ${r.columns.length} numbers; the monitor watches the first one, "${r.columns[0]!.name}"`);
    if (r.conditions.length) todos.add(`It looked only at rows where ${r.conditions.map((any) => any.map(conditionText).join(' or ')).join(' and ')}; the monitor looks at all of them`);

    const made = c.learned ? learnedCheck(r, c, main) : fixedCheck(r, c, main);
    const early = main.critical ? c.terms.find((t) => !t.critical) : undefined;
    if (early && c.learned) todos.add(`It warned at ${early.value} standard deviations already; the monitor has one limit, the critical one of ${main.value}`);
    else if (early) {
      const warned = fixedCheck(r, c, { ...early, seconds: main.seconds, once: main.once });
      if (warned.comparator !== made.comparator || warned.formula !== made.formula) todos.add(`Its warning used another comparison (${early.op} ${early.value}): make a second monitor for that`);
      else if (warned.threshold === made.threshold || warned.threshold > made.threshold !== made.comparator.startsWith('<')) todos.add(`Its warning at ${early.value} came no earlier than the alert at ${main.value}, so it was left out`);
      else {
        made.warning = warned.threshold;
        if (early.seconds !== main.seconds) todos.add(`Its warning came after ${durationText(early.seconds)}; now it comes after ${durationText(main.seconds)}, as the alert does`);
      }
    }
    const severity = main.critical ? 'critical' : 'warning';
    const tags = [...(c.policy ? [`policy:${c.policy}`] : []), 'source:new-relic'];
    addMonitors(b, { name: c.name, severity, tags, channels: channelsByTag(tags, severity, opts.channelMap), message: message(c, r.by), enabled: c.enabled, noData: c.silence, from: c.from }, [{ ...made, missing: c.missing || undefined }], todos);
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    b.skip(refusal(err, c.query), c.name, 'Monitor');
  }
}

// ------------------------------------------------------------------ files

interface Found {
  conditions: Condition[];
  dashboards: Array<{ doc: Json; from: string }>;
  tests: Array<{ doc: Json; file: string }>;
  policies: Map<string, string>;
  /** Names of what New Relic refers to by an id. */
  entities: Map<string, string>;
}

const count = (f: Found) => f.conditions.length + f.dashboards.length + f.tests.length;

/** Where the answers of New Relic's APIs, and files made from them, keep their objects. */
const PLACES = [
  'data', 'actor', 'account', 'accounts', 'alerts', 'policiesSearch', 'policies', 'nrqlConditionsSearch', 'nrqlConditions', 'nrql_conditions', 'infrastructureConditions', 'conditions', 'entitySearch', 'results', 'entities', 'entity', 'dashboards',
  'dashboard', 'monitors', 'synthetics',
];

function collect(b: ImportBuilder, doc: unknown, file: string, out: Found, place = '', depth = 0): void {
  if (depth > 12) return;
  if (Array.isArray(doc)) {
    for (const d of doc) collect(b, d, file, out, place, depth + 1);
    return;
  }
  if (!isObject(doc)) return;
  const name = str(doc.name).trim();
  if (doc.guid && name) out.entities.set(str(doc.guid), name);
  if (isObject(doc.nrql) && Array.isArray(doc.terms)) out.conditions.push(nrqlCondition(doc, file));
  else if (isNewRelicMonitor(doc)) out.tests.push({ doc, file });
  else if (isNewRelicDashboard(doc)) out.dashboards.push({ doc, from: `new-relic:dashboard:${str(doc.guid) || file}` });
  else if (/^infra_(?:metric|host_not_reporting)$/.test(str(doc.type))) out.conditions.push(hostCondition(doc, file));
  else if (str(doc.type) === 'infra_process_running') b.skip('It counted the processes of a host, which Opsvorn shows but has no monitor for', name || file, 'Monitor');
  else if (Array.isArray(doc.terms) && doc.metric) b.skip('It is one of the older conditions on applications picked by their ids: turn it into an NRQL condition in New Relic first', name || file, 'Monitor');
  else if (place === 'policies' && name && doc.id !== undefined) out.policies.set(str(doc.id), name);
  else {
    const before = count(out) + b.skipped.length + out.policies.size + out.entities.size;
    const inside = PLACES.filter((p) => isObject(doc[p]) || Array.isArray(doc[p]));
    for (const p of inside) collect(b, doc[p], file, out, p, depth + 1);
    if (!depth && inside.some((p) => Array.isArray(doc[p]) && list(doc[p]).length) && count(out) + b.skipped.length + out.policies.size + out.entities.size === before) b.skip('This list holds only names: export the objects themselves, or let opsvornctl fetch them', file);
  }
}

/** Alert conditions, dashboards and synthetic monitors of New Relic. */
export function importNewRelic(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('new-relic', 'newrelic-import');
  const found: Found = { conditions: [], dashboards: [], tests: [], policies: new Map(), entities: new Map() };
  files.forEach((f, i) => {
    const file = f.name ?? (files.length > 1 ? `file ${i + 1}` : 'the file');
    const before = count(found) + b.skipped.length + found.policies.size + found.entities.size;
    try {
      for (const doc of parseDocuments(f.text)) collect(b, doc, file, found);
    } catch (err) {
      b.skip(`The file can't be read: ${(err as Error).message}`, file);
    }
    if (count(found) + b.skipped.length + found.policies.size + found.entities.size === before) b.skip('No alert conditions, dashboards or synthetic monitors were found in this file', file);
  });
  for (const c of found.conditions) addCondition(b, { ...c, policy: found.policies.get(c.policy) ?? '' }, opts, found.entities);
  for (const { doc, from } of found.dashboards) addNewRelicDashboard(b, doc, str(doc.name).trim() || from.split(/[:/]/).pop()!.replace(/\.\w+$/, ''), from, found.entities);
  for (const { doc, file } of found.tests) addNewRelicMonitor(b, doc, opts, file);
  return b.result();
}
