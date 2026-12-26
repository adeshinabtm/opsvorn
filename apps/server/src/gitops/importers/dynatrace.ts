import { addMonitors, channelsByTag, type Check, check, type Severity, steadyCheck } from './alerts';
import { conditionText, type QueryResult } from './columns';
import { clamp, ImportBuilder, type ImportFile, type ImportOptions, type ImportResult, isObject, list, num, parseDocuments, str } from './common';
import { translateDql } from './dql';
import { addClassicDashboard, aggregationText, criteria, joined } from './dynatrace-dashboards';
import { addDocumentDashboard, type DocumentDashboard, documentDashboard } from './dynatrace-documents';
import { dimensionTag, isBuiltin } from './dynatrace-names';
import { addSyntheticMonitor } from './dynatrace-tests';
import { obj } from './grafana-query';
import { metricTitle, selectorText, translateSelector } from './metric-selector';
import { refusal } from './prometheus';
import { Untranslatable } from './promparse';

type Json = Record<string, unknown>;

const SEVERITY: Record<string, Severity> = { AVAILABILITY: 'critical', ERROR: 'high', SLOWDOWN: 'warning', PERFORMANCE: 'warning', RESOURCE: 'warning', RESOURCE_CONTENTION: 'warning', CUSTOM_ALERT: 'warning', INFO: 'info' };

/** Something Dynatrace raises an event for, whichever kind of query it watches. */
interface Alert {
  name: string;
  from: string;
  enabled: boolean;
  /** What kind of problem it is, such as `ERROR`. */
  kind: string;
  title: string;
  text: string;
  tags: string[];
  query: string;
  translate(): QueryResult;
  /** What `{metricname}` stands for. */
  metric: string;
  model: 'static' | 'adaptive' | 'seasonal';
  condition: string;
  threshold?: number;
  /** How far from the usual value it may be. */
  tolerance?: number;
  /** One-minute samples that must be over the threshold, out of this many. */
  violating: number;
  samples: number;
  missing: boolean;
  todos: Set<string>;
}

/** The check for a threshold that Dynatrace learns: the share of the samples that must be unusual. */
function learnedCheck(r: QueryResult, a: Alert): Check {
  const samples = clamp(a.samples, 5, 1440);
  const tolerance = a.tolerance ?? (a.model === 'seasonal' ? 4 : 1);
  return {
    ...check(r.columns[0]!, '>=', 0, samples * 60),
    threshold: Math.round((clamp(a.violating, 1, samples) / samples) * 100),
    detection: {
      mode: 'anomaly',
      algorithm: a.model === 'seasonal' ? 'agile' : 'basic',
      // An adaptive threshold lies above nearly all of the usual values, plus so many times what they vary by.
      deviations: clamp(a.model === 'seasonal' ? tolerance : Math.round(2 + 1.35 * tolerance), 1, 6),
      seasonality: a.model === 'seasonal' ? 'weekly' : 'daily',
      direction: a.condition === 'BELOW' ? 'below' : a.condition === 'OUTSIDE' ? 'both' : 'above',
    },
  };
}

/** Texts of events: `{dims:dt.entity.host}` is the value of one dimension, `{dims}` that of all. */
function eventText(text: string, a: Alert, r: QueryResult): string {
  const tags = new Set(r.by);
  return text
    .replace(/\{([a-z_]+)(?::([^{}]+))?\}/gi, (all, word: string, detail?: string) => {
      const name = word.toLowerCase();
      if (name === 'dims') {
        if (!detail) return '{{group}}';
        const tag = [dimensionTag(detail.trim(), true), dimensionTag(detail.trim(), false), detail.trim()].find((t) => tags.has(t));
        return tag ? `{{group.${tag}}}` : '{{group}}';
      }
      if (name === 'threshold') return a.model === 'static' ? '{{threshold}}' : 'its usual value';
      if (name === 'baseline') return 'the usual value';
      if (name === 'alert_condition') return a.condition === 'BELOW' ? 'below' : a.condition === 'OUTSIDE' ? 'outside' : 'above';
      if (name === 'metricname') return a.metric || r.columns[0]!.name;
      if (name === 'severity') return a.kind.toLowerCase().replace(/_/g, ' ') || 'custom alert';
      if (name === 'entityname') return '{{group}}';
      if (name === 'missing_data_samples') return '';
      return all;
    })
    .trim();
}

function addAlert(b: ImportBuilder, a: Alert, opts: ImportOptions): void {
  try {
    if (a.model === 'static' && a.threshold === undefined) throw new Untranslatable('it has no threshold');
    if (a.model === 'static' && a.condition === 'OUTSIDE') {
      a.condition = 'ABOVE';
      a.todos.add('It alerted outside a range, of which only the upper end was in the file: add a second monitor for the lower end');
    }
    const r = a.translate();
    for (const todo of r.todos) a.todos.add(todo.replace(/^Dynatrace showed a line for each/, 'Dynatrace alerted for each'));
    if (r.conditions.length) a.todos.add(`It looked only at rows where ${r.conditions.map((any) => any.map(conditionText).join(' or ')).join(' and ')}; the monitor looks at all of them`);
    const c = a.model === 'static' ? steadyCheck(r.columns[0]!, a.condition === 'BELOW' ? '<' : '>', a.threshold!, { seconds: clamp(a.violating, 1, 2 * 1440) * 60, every: 60 }) : learnedCheck(r, a);
    const text = eventText(a.text || a.title, a, r);
    addMonitors(b, { name: a.name, severity: SEVERITY[a.kind], tags: [...a.tags, 'source:dynatrace'], channels: channelsByTag(a.tags, SEVERITY[a.kind], opts.channelMap), message: text, enabled: a.enabled, noData: a.missing ? 'alert' : undefined, from: a.from }, [c], a.todos);
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    b.skip(refusal(err, a.query), a.name, 'Monitor');
  }
}

// ------------------------------------------------------------------ metric events

const OPERATORS: Record<string, { how?: 'contains' | 'startsWith'; not: boolean }> = {
  EQUALS: { not: false },
  DOES_NOT_EQUAL: { not: true },
  STARTS_WITH: { how: 'startsWith', not: false },
  DOES_NOT_START_WITH: { how: 'startsWith', not: true },
};
const operator = (raw: unknown) => {
  const name = str(raw).toUpperCase() || 'EQUALS';
  return OPERATORS[name] ?? (/CONTAIN/.test(name) ? { how: 'contains' as const, not: /NOT/.test(name) } : undefined);
};

/** The selector for an event that names its metric and its filters one by one. */
function keySelector(q: Json, split: string[], todos: Set<string>): string {
  const key = str(q.metricKey);
  const terms: string[] = [];
  const entity = obj(q.entityFilter);
  const own = str(entity.dimensionKey) || (/^(?:builtin:)?(host|service|process|kubernetes)\b/.exec(key)?.[1] === 'service' ? 'dt.entity.service' : 'dt.entity.host');
  for (const c of list(entity.conditions)) {
    const how = operator(c.operator);
    const type = str(c.type);
    const kind = type === 'TAG' ? 'TAG' : type === 'ID' || type === 'ENTITY_ID' ? 'ID' : /^NAME$|^(HOST|SERVICE|CUSTOM_DEVICE)_NAME$/.test(type) ? 'NAME' : '';
    if (!how || !kind || (kind !== 'NAME' && how.how)) todos.add(`It was limited by ${type.toLowerCase().replace(/_/g, ' ')} ("${str(c.value)}"): add a filter for that`);
    else terms.push(...criteria(kind, own, [{ value: str(c.value), ...how }]));
  }
  for (const d of list(q.dimensionFilter)) {
    const how = operator(d.operator);
    if (how) terms.push(...criteria('DIMENSION', str(d.dimensionKey), [{ value: str(d.dimensionValue), ...how }]));
    else todos.add(`The filter on ${str(d.dimensionKey)} was left out`);
  }
  const by = split.length && !isBuiltin(key) ? `:splitBy(${split.map(selectorText).join(',')})` : '';
  return key && `${key}${terms.length ? `:filter(${joined('and', terms)})` : ''}${by}${aggregationText(q.aggregation)}`;
}

/** An event of the configuration API in the form that the settings API has. */
function currentForm(o: Json): Json {
  const s = { ...o, ...obj(o.monitoringStrategy) };
  const conditions = list(o.alertingScope).map((f): Json => {
    const type = str(f.filterType);
    if (type === 'TAG') {
      const tag = obj(f.tagFilter);
      return { type, operator: 'EQUALS', value: [str(tag.key), str(tag.value)].filter(Boolean).join(':') };
    }
    const name = obj(f.nameFilter);
    return { type, operator: name.operator, value: name.value ?? f.entityId ?? f.mzId };
  });
  const dimensions = list(o.metricDimensions ?? o.dimensions).map((d) => ({ dimensionKey: d.key ?? d.name, operator: obj(d.textFilter ?? d.nameFilter).operator, dimensionValue: obj(d.textFilter ?? d.nameFilter).value ?? d.value }));
  return {
    enabled: o.enabled,
    summary: o.name,
    queryDefinition: str(o.metricSelector) ? { type: 'METRIC_SELECTOR', metricSelector: o.metricSelector } : { type: 'METRIC_KEY', metricKey: o.metricId, aggregation: o.aggregationType, entityFilter: { conditions }, dimensionFilter: dimensions.filter((d) => d.dimensionValue !== undefined) },
    modelProperties: { ...s, alertOnNoData: s.alertingOnMissingData, signalFluctuation: s.numberOfSignalFluctuations },
    eventTemplate: { title: o.name, description: o.description, eventType: s.severity ?? s.eventType },
  };
}

function metricEvent(v: Json, file: string, from: string): Alert {
  const q = obj(v.queryDefinition);
  const m = obj(v.modelProperties);
  const t = obj(v.eventTemplate);
  const todos = new Set<string>();
  const byKey = str(q.type) === 'METRIC_KEY' || !str(q.metricSelector);
  // An event for a metric is raised for each combination of its dimensions, which only the texts tell.
  const named = [...`${str(t.title)} ${str(t.description)}`.matchAll(/\{dims:([^{}]+)\}/g)].map((x) => x[1]!.trim());
  const query = byKey ? keySelector(q, [...new Set(named)], todos) : str(q.metricSelector);
  if (str(q.managementZone)) todos.add(`It was limited to the management zone "${str(q.managementZone)}": add a filter for that`);
  const model = str(m.type);
  return {
    name: title(str(v.summary) || str(t.title), file),
    from: `dynatrace:event:${from}`,
    enabled: v.enabled !== false,
    kind: str(t.eventType).toUpperCase(),
    title: str(t.title),
    text: str(t.description),
    tags: list(t.metadata).map((x) => `${str(x.metadataKey)}:${str(x.metadataValue)}`),
    query,
    translate: () => {
      if (!query) throw new Untranslatable('it has no metric');
      return translateSelector(query);
    },
    metric: metricTitle(str(q.metricKey) || /[\w.:/-]+/.exec(query)?.[0] || 'the metric'),
    model: model === 'SEASONAL_BASELINE' ? 'seasonal' : /ADAPTIVE/.test(model) ? 'adaptive' : 'static',
    condition: str(m.alertCondition).toUpperCase() || 'ABOVE',
    threshold: num(m.threshold),
    tolerance: num(m.tolerance) ?? num(m.signalFluctuation),
    violating: Math.round(num(m.violatingSamples) ?? 3),
    samples: Math.round(num(m.samples) ?? 5),
    missing: m.alertOnNoData === true,
    todos,
  };
}

// ------------------------------------------------------------------ anomaly detectors

/** A detector that watches a query in DQL: its settings and its texts are lists of keys and values. */
function detector(v: Json, file: string, from: string): Alert {
  const pairs = (items: unknown) => new Map(list(items).map((i) => [str(i.key), typeof i.value === 'object' ? '' : String(i.value ?? '')]));
  const analyzer = obj(v.analyzer);
  const input = pairs(analyzer.input);
  const event = pairs(obj(v.eventTemplate).properties);
  const number = (key: string) => num(input.get(key) || undefined);
  const query = input.get('query') ?? '';
  const todos = new Set<string>();
  return {
    name: title(str(v.title) || (event.get('event.name') ?? ''), file),
    from: `dynatrace:detector:${from}`,
    enabled: v.enabled !== false,
    kind: (event.get('event.type') ?? '').toUpperCase().replace(/_EVENT$/, ''),
    title: event.get('event.name') || str(v.title),
    text: event.get('event.description') || str(v.description),
    tags: [...event].filter(([key, value]) => !/^(event|dt)\./.test(key) && value && !value.includes('{')).map(([key, value]) => `${key}:${value}`),
    query,
    translate: () => {
      const r = translateDql(query, { overTime: true, maxGroups: 4 });
      if (r.alerts) throw new Untranslatable('it looks at the problems that Dynatrace found');
      if (!r.columns.length) throw new Untranslatable('it lists lines without counting them');
      if (r.columns.length > 1) todos.add(`The query had several numbers; the monitor watches the first, "${r.columns[0]!.name}"`);
      return r;
    },
    metric: '',
    model: /seasonal/i.test(str(analyzer.name)) ? 'seasonal' : /adaptive/i.test(str(analyzer.name)) ? 'adaptive' : 'static',
    condition: (input.get('alertCondition') ?? '').toUpperCase() || 'ABOVE',
    threshold: number('threshold'),
    tolerance: number('tolerance') ?? number('numberOfSignalFluctuations'),
    violating: Math.round(number('violatingSamples') ?? 3),
    samples: Math.round(number('slidingWindow') ?? 5),
    missing: input.get('alertOnMissingData') === 'true',
    todos,
  };
}

// ------------------------------------------------------------------ files

/** Templates of Dynatrace's own configuration tool have placeholders where names should be. */
const title = (name: string, file: string) => (!name.trim() || /\{\{/.test(name) ? (file.split('/').pop() ?? file).replace(/\.\w+$/, '') : name.trim());

interface Found {
  dashboards: Array<{ doc: Json; from: string }>;
  documents: Array<{ doc: DocumentDashboard; file: string; from: string }>;
  alerts: Alert[];
  tests: Json[];
}

const count = (f: Found) => f.dashboards.length + f.documents.length + f.alerts.length + f.tests.length;

/** Sorts what a file holds: objects of the settings and configuration APIs, exported dashboards, or lists of them. */
function collect(b: ImportBuilder, doc: unknown, file: string, out: Found, depth = 0): void {
  if (depth > 6) return;
  if (Array.isArray(doc)) {
    for (const d of doc) collect(b, d, file, out, depth + 1);
    return;
  }
  if (!isObject(doc)) return;
  const at = str(doc.objectId) || str(doc.id) || str(doc.entityId) || file;
  const document = documentDashboard(doc);
  if (document) out.documents.push({ doc: document, file, from: `dynatrace:dashboard:${at}` });
  else if (str(doc.type) === 'notebook' || (Array.isArray(doc.sections) && doc.version !== undefined)) b.skip("Notebooks aren't converted, only dashboards are", str(doc.name) || file);
  else if (isObject(doc.analyzer) && Array.isArray(doc.analyzer.input)) out.alerts.push(detector(doc, file, at));
  else if (Array.isArray(doc.tiles) && isObject(doc.dashboardMetadata)) out.dashboards.push({ doc, from: `dynatrace:dashboard:${at}` });
  else if (isObject(doc.queryDefinition) && isObject(doc.modelProperties)) out.alerts.push(metricEvent(doc, file, at));
  else if (isObject(doc.value) && (doc.schemaId || doc.scope || doc.objectId)) {
    const inner = doc.value;
    const before = count(out);
    collect(b, { ...inner, objectId: str(doc.objectId) || undefined }, file, out, depth + 1);
    if (count(out) === before) b.skip(`Settings of the kind "${str(doc.schemaId) || 'unknown'}" can't be converted: only metric events and anomaly detectors can`, str(inner.name) || str(inner.title) || str(inner.summary) || file);
  } else if (isObject(doc.script) && (doc.frequencyMin !== undefined || /^(HTTP|BROWSER)$/i.test(str(doc.type)))) out.tests.push(doc);
  else if ((doc.metricId || doc.metricSelector) && (doc.monitoringStrategy || doc.threshold !== undefined || doc.alertCondition)) out.alerts.push(metricEvent(currentForm(doc), file, at));
  else if (doc.constraints !== undefined && doc.allowedScopes !== undefined) b.skip('This is the description of a kind of settings, not the settings themselves', file);
  else if (doc.metricExpression !== undefined && doc.target !== undefined) b.skip('Service-level objectives aren\'t converted: create an SLO from the monitors that watch the same service', str(doc.name) || file, 'SLO');
  else {
    const lists = [doc.items, doc.dashboards, doc.monitors, doc.values, doc.slo, doc.documents].filter(Array.isArray);
    const before = count(out) + b.skipped.length;
    for (const l of lists) collect(b, l, file, out, depth + 1);
    if (lists.some((l) => l.length) && count(out) + b.skipped.length === before) b.skip('This list holds only names: export the objects themselves, or let opsvornctl fetch them', file);
  }
}

/** Metric events, dashboards and synthetic monitors of Dynatrace. */
export function importDynatrace(files: ImportFile[], opts: ImportOptions = {}): ImportResult {
  const b = new ImportBuilder('dynatrace', 'dynatrace-import');
  const found: Found = { dashboards: [], documents: [], alerts: [], tests: [] };
  files.forEach((f, i) => {
    const file = f.name ?? (files.length > 1 ? `file ${i + 1}` : 'the file');
    const before = count(found) + b.skipped.length;
    try {
      for (const doc of parseDocuments(f.text)) collect(b, doc, file, found);
    } catch (err) {
      b.skip(`The file can't be read: ${(err as Error).message}`, file);
    }
    if (count(found) + b.skipped.length === before) b.skip('No metric events, anomaly detectors, dashboards or synthetic monitors were found in this file', file);
  });
  for (const a of found.alerts) addAlert(b, a, opts);
  for (const { doc, from } of found.dashboards) addClassicDashboard(b, doc, from);
  for (const { doc, file, from } of found.documents) addDocumentDashboard(b, doc, title(doc.name, file), from);
  for (const t of found.tests) addSyntheticMonitor(b, t, opts);
  return b.result();
}
