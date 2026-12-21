// Editor state for telemetry monitors (metric, log, APM, error tracking, composite): drafts that
// may be incomplete while the form is edited, conversion to the stored config, client-side
// validation with the shared rules the API applies, preview requests and the prefill contract
// explorers and dashboards link with.
import { metricQueries, tryParseMetricExpression } from '@shared/metrics-query';
import {
  COMPARATOR_WORDS,
  DEFAULT_NO_DATA,
  DETECTION_DEFAULTS,
  formatMonitorValue,
  groupNoun,
  MONITOR_QUERY_SOURCE,
  isQueryMonitorType,
  monitorGroupBy,
  validateCompositeConfig,
  validateErrorTrackingConfig,
  validateQueryMonitorConfig,
  type CompositeMonitorConfig,
  type ConfigIssue,
  type Detection,
  type DetectionMode,
  type ErrorTrackingMonitorConfig,
  type MonitorThresholds,
  type QueryMonitorConfig,
  type QueryMonitorType,
  type TelemetryMonitorType,
} from '@shared/monitorquery';
import { MEASURE_AGGS, QUERY_NAME_RE, type MeasureAgg, type NamedQuery } from '@shared/query';
import { tryParseSearch } from '@shared/search';

export type Cfg = Record<string, unknown>;

export interface DraftThresholds {
  critical: number | null;
  warning: number | null;
  criticalRecovery: number | null;
  warningRecovery: number | null;
}

/** A query monitor config while it is edited: thresholds may be empty and the formula is a plain string. */
export interface QueryDraft extends Omit<QueryMonitorConfig, 'thresholds' | 'formula'> {
  formula: string;
  thresholds: DraftThresholds;
  /** Set once simple or multi alert is chosen, so later group-by edits no longer switch it. */
  __alertTouched?: boolean;
}

export interface ErrorDraft extends Omit<ErrorTrackingMonitorConfig, 'threshold'> {
  threshold: number | null;
}

export type CompositeDraft = CompositeMonitorConfig & {
  /** Set once the expression is edited by hand, so adding monitors no longer rewrites it. */
  __exprTouched?: boolean;
};

/** Detection modes whose value is the share of window points flagged (thresholds are 0-100 %). */
export const isPercentMode = (mode: DetectionMode) => mode === 'anomaly' || mode === 'outlier';

const LETTERS = 'abcdefghijklmnoprstuvwxyz'; // no "q", as in the metrics explorer

export function nextName(taken: Iterable<string>): string {
  const used = new Set(taken);
  for (const l of LETTERS) if (!used.has(l)) return l;
  for (let i = 1; ; i++) if (!used.has(`a${i}`)) return `a${i}`;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A query row with every field the editor needs. */
export function draftQuery(q: Partial<NamedQuery>, name: string, source: NamedQuery['source']): NamedQuery {
  const out: NamedQuery = { name, source, query: typeof q.query === 'string' ? q.query : '' };
  if (source !== 'metrics') {
    const agg = MEASURE_AGGS.includes(q.measure?.agg as MeasureAgg) ? (q.measure!.agg as MeasureAgg) : 'count';
    out.measure = { agg, ...(q.measure?.field ? { field: q.measure.field } : {}) };
    out.groupBy = Array.isArray(q.groupBy) ? q.groupBy.filter((g): g is string => typeof g === 'string' && Boolean(g.trim())) : [];
    if (q.entryOnly) out.entryOnly = true;
  }
  if (q.hidden) out.hidden = true;
  if (typeof q.limit === 'number') out.limit = q.limit;
  return out;
}

function draftQueries(list: unknown, source: NamedQuery['source']): NamedQuery[] {
  const rows = Array.isArray(list) ? (list as Partial<NamedQuery>[]).filter((q) => q && typeof q === 'object') : [];
  const taken = new Set<string>();
  const out = rows.map((q) => {
    const name = typeof q.name === 'string' && QUERY_NAME_RE.test(q.name) && !taken.has(q.name) ? q.name : nextName(taken);
    taken.add(name);
    return draftQuery(q, name, source);
  });
  return out.length ? out : [draftQuery({}, 'a', source)];
}

/** A complete draft from a stored config, a prefill or nothing (defaults). */
export function toQueryDraft(type: QueryMonitorType, raw: Cfg = {}): QueryDraft {
  const source = MONITOR_QUERY_SOURCE[type];
  const c = raw as Partial<QueryMonitorConfig> & { thresholds?: Partial<MonitorThresholds> };
  const mode = c.detection?.mode;
  const detection = (mode && mode in DETECTION_DEFAULTS ? { ...DETECTION_DEFAULTS[mode], ...c.detection } : { mode: 'threshold' }) as Detection;
  const t = c.thresholds;
  const thresholds: DraftThresholds = t
    ? { critical: num(t.critical), warning: num(t.warning), criticalRecovery: num(t.criticalRecovery), warningRecovery: num(t.warningRecovery) }
    : { critical: isPercentMode(detection.mode) ? 50 : null, warning: null, criticalRecovery: null, warningRecovery: null };
  return {
    queries: draftQueries(c.queries, source),
    formula: typeof c.formula === 'string' ? c.formula : '',
    window: num(c.window) ?? 300,
    aggregation: c.aggregation ?? (type === 'metric' ? 'avg' : 'sum'),
    comparator: c.comparator ?? '>',
    thresholds,
    detection,
    evaluationDelaySeconds: num(c.evaluationDelaySeconds) ?? 0,
    requireFullWindow: Boolean(c.requireFullWindow),
    noData: { action: c.noData?.action ?? DEFAULT_NO_DATA.action, afterSeconds: num(c.noData?.afterSeconds) ?? DEFAULT_NO_DATA.afterSeconds },
    multiAlert: Boolean(c.multiAlert),
    notifyOnWarn: Boolean(c.notifyOnWarn),
    message: typeof c.message === 'string' ? c.message : '',
    // A stored monitor keeps the alert grouping it was saved with.
    __alertTouched: typeof c.multiAlert === 'boolean' && Boolean(t),
  };
}

export function toErrorDraft(raw: Cfg = {}): ErrorDraft {
  const c = raw as Partial<ErrorTrackingMonitorConfig>;
  return {
    query: typeof c.query === 'string' ? c.query : '',
    trigger: c.trigger ?? 'new_issue',
    threshold: num(c.threshold),
    window: num(c.window) ?? 3600,
    message: typeof c.message === 'string' ? c.message : '',
  };
}

export function toCompositeDraft(raw: Cfg = {}): CompositeDraft {
  const c = raw as Partial<CompositeMonitorConfig>;
  return {
    monitors: Array.isArray(c.monitors)
      ? c.monitors.filter((m) => m && typeof m.ref === 'string' && typeof m.monitorId === 'string').map(({ ref, monitorId }) => ({ ref, monitorId }))
      : [],
    expression: typeof c.expression === 'string' ? c.expression : '',
    includeWarn: Boolean(c.includeWarn),
    message: typeof c.message === 'string' ? c.message : '',
    __exprTouched: typeof c.expression === 'string' && c.expression.trim() !== '',
  };
}

/** The editor draft for a telemetry type, from a stored config (or defaults). */
export function draftFromConfig(type: TelemetryMonitorType, raw: Cfg = {}): Cfg {
  if (type === 'error_tracking') return toErrorDraft(raw) as unknown as Cfg;
  if (type === 'composite') return toCompositeDraft(raw) as unknown as Cfg;
  return toQueryDraft(type, raw) as unknown as Cfg;
}

// ---------------------------------------------------------------- build

function buildQuery(q: NamedQuery): NamedQuery {
  const out: NamedQuery = { name: q.name, source: q.source, query: q.query.trim() };
  if (q.source !== 'metrics') {
    const agg = q.measure?.agg ?? 'count';
    const field = q.measure?.field?.trim();
    out.measure = agg === 'count' || agg === 'error_rate' || !field ? { agg } : { agg, field };
    const groupBy = (q.groupBy ?? []).map((g) => g.trim()).filter(Boolean);
    if (groupBy.length) out.groupBy = groupBy;
    if (q.entryOnly) out.entryOnly = true;
  }
  if (q.hidden) out.hidden = true;
  if (q.limit) out.limit = q.limit;
  return out;
}

export function buildQueryConfig(d: QueryDraft): QueryMonitorConfig {
  const formula = d.formula.trim();
  const t = d.thresholds;
  const thresholds: MonitorThresholds = { critical: t.critical ?? Number.NaN };
  if (t.warning !== null) thresholds.warning = t.warning;
  if (t.criticalRecovery !== null) thresholds.criticalRecovery = t.criticalRecovery;
  if (t.warningRecovery !== null) thresholds.warningRecovery = t.warningRecovery;
  return {
    queries: d.queries.map(buildQuery),
    ...(formula ? { formula } : {}),
    window: d.window,
    aggregation: d.aggregation,
    comparator: d.comparator,
    thresholds,
    detection: d.detection,
    evaluationDelaySeconds: d.evaluationDelaySeconds,
    requireFullWindow: d.requireFullWindow,
    noData: d.noData,
    multiAlert: d.multiAlert,
    notifyOnWarn: d.notifyOnWarn,
    message: d.message,
  };
}

export function buildErrorConfig(d: ErrorDraft): ErrorTrackingMonitorConfig {
  return {
    query: d.query.trim(),
    trigger: d.trigger,
    ...(d.trigger === 'high_impact' ? { threshold: d.threshold } : {}),
    window: d.window,
    message: d.message,
  };
}

export function buildCompositeConfig(d: CompositeDraft): CompositeMonitorConfig {
  return { monitors: d.monitors.map(({ ref, monitorId }) => ({ ref, monitorId })), expression: d.expression.trim(), includeWarn: d.includeWarn, message: d.message };
}

/** The config payload the API stores. */
export function buildTelemetryConfig(type: TelemetryMonitorType, raw: Cfg): Cfg {
  if (type === 'error_tracking') return buildErrorConfig(raw as unknown as ErrorDraft) as unknown as Cfg;
  if (type === 'composite') return buildCompositeConfig(raw as unknown as CompositeDraft) as unknown as Cfg;
  return buildQueryConfig(raw as unknown as QueryDraft) as unknown as Cfg;
}

// ---------------------------------------------------------------- validation

/** The form step an issue belongs to. */
export type IssueStep = 'query' | 'conditions' | 'grouping' | 'notify';

export interface DraftIssue extends ConfigIssue {
  step: IssueStep;
  /** Something not filled in yet (rather than wrong): the form shows these once saving is tried. */
  missing?: boolean;
}

function queryStep(path: ConfigIssue['path']): IssueStep {
  const head = path[0];
  if (head === 'queries' || head === 'formula') return 'query';
  if (head === 'multiAlert' || head === 'noData') return 'grouping';
  if (head === 'message') return 'notify';
  return 'conditions';
}

const allEmpty = (d: QueryDraft) => d.queries.every((q) => !q.query.trim());

/** Log and span searches use the search syntax; a typo would only surface when the monitor runs. */
function searchIssue(query: string, path: ConfigIssue['path'], prefix: string): ConfigIssue | null {
  const parsed = tryParseSearch(query.trim());
  return parsed.error ? { path, message: `${prefix}${parsed.error.message} (at character ${parsed.error.position + 1})` } : null;
}

/** Problems that block saving, tagged with the form step they belong to. */
export function telemetryIssues(type: TelemetryMonitorType, raw: Cfg, selfId?: string | null): DraftIssue[] {
  if (type === 'error_tracking') {
    const d = raw as unknown as ErrorDraft;
    const search = searchIssue(d.query, ['query'], 'Query: ');
    return [...(search ? [search] : []), ...validateErrorTrackingConfig(buildErrorConfig(d))].map((i) => ({ ...i, step: i.path[0] === 'window' ? 'conditions' : 'query' }));
  }
  if (type === 'composite') {
    const d = raw as unknown as CompositeDraft;
    const issues = validateCompositeConfig(buildCompositeConfig(d), selfId);
    // An empty expression is reported once, as a prompt rather than a parse error.
    const blank = !d.expression.trim();
    const out: DraftIssue[] = issues
      .filter((i) => !(blank && i.path[0] === 'expression'))
      .map((i) => ({ ...i, step: 'query', missing: i.path[0] === 'monitors' && !d.monitors.length }));
    if (blank && d.monitors.length) out.push({ path: ['expression'], message: 'Write the expression, e.g. a && b', step: 'query', missing: true });
    return out;
  }
  const d = raw as unknown as QueryDraft;
  const issues: DraftIssue[] = [];
  const empty = type === 'metric' && allEmpty(d);
  if (empty) issues.push({ path: ['queries'], message: 'Enter a metric query, e.g. avg:system.cpu.user{*} by {host}', step: 'query', missing: true });
  if (type !== 'metric' && type !== 'event') {
    d.queries.forEach((q, i) => {
      const search = searchIssue(q.query, ['queries', i, 'query'], `Query ${q.name}: `);
      if (search) issues.push({ ...search, step: 'query' });
    });
  }
  if (d.thresholds.critical === null) issues.push({ path: ['thresholds', 'critical'], message: 'Set the alert threshold', step: 'conditions', missing: true });
  for (const i of validateQueryMonitorConfig(type as QueryMonitorType, buildQueryConfig(d))) {
    if (empty && i.path[0] === 'queries') continue;
    if (d.thresholds.critical === null && i.path[0] === 'thresholds' && i.path[1] === 'critical') continue;
    issues.push({ ...i, step: queryStep(i.path) });
  }
  return issues;
}

// ---------------------------------------------------------------- preview

export interface PreviewPlan {
  /** Config to preview, or null when nothing can be previewed yet. */
  config: Cfg | null;
  /** Why there is no preview (null with no config: nothing entered yet). */
  blocked: string | null;
  /** False when the thresholds are incomplete: the chart is meaningful, the evaluation is not. */
  evaluable: boolean;
}

/**
 * What to send to the preview endpoint. The chart only needs valid queries, so missing or invalid
 * thresholds are dropped (or replaced by ones that never trigger) and the evaluation is flagged.
 */
export function previewPlan(type: TelemetryMonitorType, raw: Cfg, selfId?: string | null): PreviewPlan {
  const issues = telemetryIssues(type, raw, selfId);
  if (!isQueryMonitorType(type)) {
    if (type === 'composite' && !(raw as unknown as CompositeDraft).monitors.length) return { config: null, blocked: null, evaluable: false };
    if (issues.length) return { config: null, blocked: issues[0].message, evaluable: false };
    return { config: buildTelemetryConfig(type, raw), blocked: null, evaluable: true };
  }
  const d = raw as unknown as QueryDraft;
  if (type === 'metric' && allEmpty(d)) return { config: null, blocked: null, evaluable: false };
  const soft = (i: DraftIssue) => i.path[0] === 'thresholds' || i.path[0] === 'comparator' || i.path[0] === 'multiAlert' || i.step === 'notify';
  const blocking = issues.find((i) => !soft(i));
  if (blocking) return { config: null, blocked: blocking.message, evaluable: false };

  const config = buildQueryConfig(d);
  if (issues.some((i) => i.path[0] === 'multiAlert')) config.multiAlert = false;
  if (issues.some((i) => i.path[0] === 'comparator')) config.comparator = '>';
  const bad = new Set(issues.filter((i) => i.path[0] === 'thresholds').map((i) => String(i.path[1])));
  if (bad.has('warning')) bad.add('warningRecovery');
  let evaluable = !bad.has('critical');
  if (evaluable) {
    const t = config.thresholds as unknown as Record<string, unknown>;
    for (const k of bad) delete t[k];
    evaluable = validateQueryMonitorConfig(type, config).length === 0;
  }
  if (!evaluable) {
    const pct = isPercentMode(d.detection.mode);
    const above = config.comparator === '>' || config.comparator === '>=';
    config.thresholds = { critical: pct ? 100 : above ? Number.MAX_VALUE : -Number.MAX_VALUE };
  }
  return { config: config as unknown as Cfg, blocked: null, evaluable };
}

// ---------------------------------------------------------------- names

const MEASURE_WORDS: Record<MeasureAgg, string> = {
  count: 'count',
  cardinality: 'unique',
  sum: 'sum of',
  avg: 'avg',
  min: 'min',
  max: 'max',
  p50: 'p50',
  p75: 'p75',
  p90: 'p90',
  p95: 'p95',
  p99: 'p99',
  error_rate: 'error rate',
};

/** What a query monitor watches, in a few words: "system.cpu.user", "Error logs count", "p95 @duration". */
function querySubject(type: QueryMonitorType, d: QueryDraft): string {
  const q = d.queries.find((x) => !x.hidden) ?? d.queries[0];
  if (!q) return 'Query';
  if (type === 'metric') {
    const parsed = tryParseMetricExpression(q.query);
    const names = parsed.ok ? [...new Set(metricQueries(parsed.expr).map((n) => n.metric))] : [];
    if (d.formula.trim()) return names.length ? `${names.slice(0, 2).join(' / ')} formula` : 'Metric formula';
    return names[0] ?? 'Metric';
  }
  const agg = q.measure?.agg ?? 'count';
  const what = type === 'log' ? 'logs' : type === 'event' ? 'events' : 'spans';
  const scope = q.query.trim() ? ` ${q.query.trim()}` : '';
  if (agg === 'count') return `${what.replace(/^./, (c) => c.toUpperCase())}${scope}`;
  if (agg === 'error_rate') return `Error rate${scope}`;
  return `${MEASURE_WORDS[agg]} ${q.measure?.field?.trim() || 'value'}${scope}`;
}

/** A name for a new monitor from its definition, e.g. "system.cpu.user above 90". */
export function suggestMonitorName(type: TelemetryMonitorType, raw: Cfg, unit?: string | null): string {
  let name: string;
  if (type === 'error_tracking') {
    const d = raw as unknown as ErrorDraft;
    const scope = d.query.trim() ? ` in ${d.query.trim()}` : '';
    name = d.trigger === 'new_issue' ? `New error issues${scope}` : d.trigger === 'regression' ? `Regressed error issues${scope}` : `High-impact error issues${scope}`;
  } else if (type === 'composite') {
    const d = raw as unknown as CompositeDraft;
    name = d.expression.trim() ? `Composite: ${d.expression.trim()}` : 'Composite monitor';
  } else {
    const d = raw as unknown as QueryDraft;
    const subject = querySubject(type, d);
    const critical = d.thresholds.critical;
    const words = COMPARATOR_WORDS[d.comparator];
    const fmt = (v: number) => formatMonitorValue(v, d.detection, unit);
    const mode = d.detection.mode;
    if (mode === 'anomaly') name = `Anomalous ${subject}`;
    else if (mode === 'outlier') name = `Outlier ${groupNoun(monitorGroupBy(buildQueryConfig(d)), 2)} on ${subject}`;
    else if (critical === null) name = subject;
    else if (mode === 'change') name = `${subject} changed ${words.replace(/^at or /, '')} ${fmt(critical)}`;
    else if (mode === 'forecast') name = `${subject} forecast ${words} ${fmt(critical)}`;
    else name = `${subject} ${words} ${fmt(critical)}`;
  }
  // Metric names keep their case ("system.cpu.user above 90"); phrases start with a capital.
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+/.test(name)) name = name.charAt(0).toUpperCase() + name.slice(1);
  return name.length > 120 ? `${name.slice(0, 119)}…` : name;
}

// ---------------------------------------------------------------- prefill (/monitors/new?type=…&def=… or &q=…)

export interface Prefill {
  config: Cfg;
  notice: string | null;
}

/** Turns on multi alert when the evaluated output is grouped, as the form does for new monitors. */
export function autoAlertGrouping(d: QueryDraft): QueryDraft {
  const grouped = monitorGroupBy(buildQueryConfig(d)).length > 0;
  if (!grouped) return d.multiAlert ? { ...d, multiAlert: false } : d;
  return d.__alertTouched || d.multiAlert ? d : { ...d, multiAlert: true };
}

/**
 * Reads the prefill contract dashboards and explorers link with:
 * `?type=metric|log|apm&def=<JSON {queries, formula?}>`, or `?type=metric&q=<metric expression>`.
 */
export function readPrefill(type: TelemetryMonitorType, params: URLSearchParams): Prefill | null {
  if (!isQueryMonitorType(type)) return null;
  const source = MONITOR_QUERY_SOURCE[type];
  const def = params.get('def');
  const q = params.get('q');
  const empty = () => toQueryDraft(type) as unknown as Cfg;
  if (def) {
    let parsed: { queries?: unknown; formula?: unknown };
    try {
      parsed = JSON.parse(def) ?? {};
    } catch {
      return { config: empty(), notice: 'The linked query could not be read, so the form starts empty.' };
    }
    const list = Array.isArray(parsed.queries) ? (parsed.queries as Partial<NamedQuery>[]).filter((x) => x && typeof x === 'object') : [];
    if (!list.length) return { config: empty(), notice: 'The link did not include any queries.' };
    const usable = list.filter((x) => !x.source || x.source === source).slice(0, 5);
    const skipped = list.length - usable.length;
    if (!usable.length) return { config: empty(), notice: `The linked queries read ${list[0].source}, which ${type} monitors cannot evaluate.` };
    const formula = typeof parsed.formula === 'string' ? parsed.formula : '';
    let draft = toQueryDraft(type, { queries: usable, formula });
    if (!formula.trim() && draft.queries.filter((x) => !x.hidden).length !== 1) {
      // Without a formula one query is evaluated: keep the first visible one.
      const keep = Math.max(
        0,
        draft.queries.findIndex((x) => !x.hidden),
      );
      draft = { ...draft, queries: draft.queries.map((x, i) => ({ ...x, hidden: i !== keep || undefined })) };
    }
    draft = autoAlertGrouping({ ...draft, __alertTouched: false });
    const notice = skipped ? `Skipped ${skipped} linked ${skipped === 1 ? 'query' : 'queries'} from another data source.` : null;
    return { config: draft as unknown as Cfg, notice };
  }
  if (q && type === 'metric') {
    const draft = autoAlertGrouping({ ...toQueryDraft(type, { queries: [{ name: 'a', source, query: q }] }), __alertTouched: false });
    return { config: draft as unknown as Cfg, notice: null };
  }
  return null;
}

/** The link that opens the monitor form prefilled with queries (explorers and dashboards). */
export function newMonitorLink(type: QueryMonitorType, queries: NamedQuery[], formula?: string): string {
  const def = JSON.stringify({ queries, ...(formula?.trim() ? { formula: formula.trim() } : {}) });
  return `/monitors/new?type=${type}&def=${encodeURIComponent(def)}`;
}
