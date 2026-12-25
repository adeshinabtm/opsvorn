// Product analytics API types, shared with the web app (type-only imports; no runtime code here).

/** Comparison of a property against a value (`set` / `not_set` take no value). */
export type PropOp = 'eq' | 'neq' | 'contains' | 'not_contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'set' | 'not_set' | 'in' | 'not_in';

/**
 * A property filter. Event scope reads the event's `properties` (dotted paths reach nested values)
 * plus the built-in columns `$browser`, `$os`, `$device`, `$country`, `$version`, `$page`, `$url`,
 * `$referrer`, `$type`; user scope reads the person's traits (`plan`, `$country`, …).
 */
export interface PropFilter {
  scope?: 'event' | 'user';
  key: string;
  op: PropOp;
  value?: string | number | boolean | Array<string | number>;
}

export interface Breakdown {
  scope: 'event' | 'user';
  key: string;
}

/** `$any` matches every event; `$pageview` and `$screen` are page and screen calls. */
export interface EventMatcher {
  event: string;
  filters?: PropFilter[];
  label?: string;
}

export type InsightMath = 'total' | 'uniques' | 'per_user' | 'sum' | 'avg' | 'min' | 'max' | 'p50' | 'p90';
export type Interval = 'hour' | 'day' | 'week' | 'month';

export interface InsightSeries extends EventMatcher {
  math?: InsightMath;
  /** Numeric event property for sum / avg / min / max / percentiles. */
  property?: string;
}

export interface CommonQuery {
  from: number;
  to: number;
  /** Filters applied to every event of the analysis. */
  filters?: PropFilter[];
  /** Only people in this segment. */
  segmentId?: string | null;
}

export interface InsightQuery extends CommonQuery {
  series: InsightSeries[];
  interval?: Interval;
  breakdown?: Breakdown | null;
  breakdownLimit?: number;
  /** Arithmetic over series letters, e.g. `B / A * 100`. */
  formula?: string | null;
  /** Adds the previous period as dashed lines. */
  compare?: boolean;
  display?: 'line' | 'bar' | 'area' | 'table' | 'number';
}

export interface ChartMarker {
  ts: number;
  kind: 'deploy' | 'change' | 'incident' | 'flag';
  title: string;
  url?: string | null;
}

export interface InsightSeriesResult {
  key: string;
  label: string;
  /** Index into the query series (-1 for the formula). */
  seriesIndex: number;
  breakdown: string | null;
  values: number[];
  total: number;
  /** Previous-period values aligned with `buckets` when `compare` is set. */
  compare?: number[];
  compareTotal?: number;
}

export interface InsightResult {
  interval: Interval;
  buckets: number[];
  series: InsightSeriesResult[];
  markers: ChartMarker[];
  tookMs: number;
}

export type FunnelOrder = 'ordered' | 'strict' | 'any';

export interface FunnelQuery extends CommonQuery {
  steps: EventMatcher[];
  /** Conversion window: every step must happen within this long of the first. */
  windowMinutes?: number;
  order?: FunnelOrder;
  breakdown?: Breakdown | null;
  breakdownLimit?: number;
  interval?: Interval;
}

export interface FunnelStepResult {
  index: number;
  event: string;
  label: string;
  count: number;
  /** Share of the previous step that reached this one (1 for the first step). */
  conversion: number;
  /** Share of the first step that reached this one. */
  overall: number;
  dropped: number;
  medianMsFromPrev: number | null;
  avgMsFromPrev: number | null;
}

export interface FunnelResult {
  steps: FunnelStepResult[];
  breakdowns: Array<{ value: string; counts: number[]; conversion: number }>;
  overTime: { interval: Interval; buckets: number[]; entered: number[]; converted: number[]; conversion: Array<number | null> };
  timeToConvert: { bins: Array<{ fromMs: number; toMs: number; count: number }>; medianMs: number | null; p90Ms: number | null };
  people: number;
  markers: ChartMarker[];
  tookMs: number;
}

export interface FunnelPerson {
  personId: string;
  userId: string | null;
  name: string | null;
  /** Last step reached (0-based). */
  reached: number;
  lastTs: number;
  sessionId: string | null;
  /** Opsvorn RUM session to open (with its application) when the session was recorded. */
  rumSession: { id: string; appId: string } | null;
}

export interface DropFactor {
  dimension: string;
  value: string;
  label: string;
  /** People in the population with this attribute. */
  reached: number;
  dropped: number;
  dropRate: number;
  /** Drop rate of everyone else. */
  otherDropRate: number;
  /** dropRate / otherDropRate */
  lift: number;
  /** Drop-offs above what the rest's rate predicts. */
  excessDrops: number;
  /** excessDrops / all drop-offs */
  share: number;
  z: number;
  pValue: number;
  examples: FunnelPerson[];
}

export interface WhyResult {
  step: number;
  from: string;
  to: string;
  reached: number;
  dropped: number;
  dropRate: number;
  factors: DropFactor[];
  /** One-sentence explanation of the strongest factor. */
  summary: string;
  /** Share of the population with RUM performance data. */
  perfCoverage: number;
  tookMs: number;
}

export interface RetentionQuery extends CommonQuery {
  startEvent: EventMatcher;
  returnEvent: EventMatcher;
  period?: 'day' | 'week' | 'month';
  periods?: number;
  /** first_time: cohort by each person's first start event; recurring: by every start occurrence's period. */
  mode?: 'first_time' | 'recurring';
  /** bounded: returned in exactly period N; unbounded: in period N or later. */
  bounded?: boolean;
  breakdown?: Breakdown | null;
}

export interface RetentionCohort {
  start: number;
  breakdown: string | null;
  size: number;
  /** Returned people per period; null where the period has not completed yet. */
  values: Array<number | null>;
}

export interface RetentionResult {
  period: 'day' | 'week' | 'month';
  periods: number;
  cohorts: RetentionCohort[];
  /** Size-weighted share retained per period over the cohorts that completed it. */
  curve: Array<number | null>;
  breakdowns: Array<{ value: string; size: number; curve: Array<number | null> }>;
  tookMs: number;
}

export interface PathsQuery extends CommonQuery {
  start?: EventMatcher | null;
  end?: EventMatcher | null;
  depth?: number;
  /** pageviews: page paths only; events: custom events only; all: both. */
  include?: 'all' | 'pageviews' | 'events';
  nodesPerStep?: number;
}

export interface PathNode {
  id: string;
  step: number;
  name: string;
  count: number;
  /** People whose path ended at this node. */
  dropOff: number;
}

export interface PathsResult {
  nodes: PathNode[];
  links: Array<{ source: string; target: string; count: number }>;
  topPaths: Array<{ path: string[]; count: number }>;
  people: number;
  tookMs: number;
}

export type SegmentCondition =
  | { type: 'event'; event: string; filters?: PropFilter[]; op: 'gte' | 'lt' | 'eq'; count: number; days: number }
  | { type: 'property'; filter: PropFilter };

export interface SegmentDefinition {
  match: 'all' | 'any';
  conditions: SegmentCondition[];
}

export interface AnalyticsSegment {
  id: string;
  name: string;
  description: string;
  definition: SegmentDefinition;
  size: number | null;
  sizeAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SegmentDetail extends AnalyticsSegment {
  history: Array<{ day: string; size: number }>;
  members: PersonSummary[];
}

export interface PersonSummary {
  personId: string;
  userId: string | null;
  name: string | null;
  email: string | null;
  identified: boolean;
  firstSeen: string;
  lastSeen: string;
  eventCount: number;
  country: string | null;
  browser: string | null;
  plan: string | null;
}

export interface SessionSummary {
  sessionId: string;
  startedAt: string;
  endedAt: string;
  pageCount: number;
  eventCount: number;
  errorCount: number;
  lcpMs: number | null;
  inpMs: number | null;
  slowRequests: Array<{ name: string; ms: number }>;
  topError: string | null;
  browser: string | null;
  country: string | null;
  device: string | null;
  version: string | null;
  rum: { id: string; appId: string } | null;
}

export interface AnalyticsEventRow {
  id: number;
  ts: string;
  type: string;
  name: string;
  personId: string;
  userId: string | null;
  anonymousId: string | null;
  sessionId: string | null;
  page: string | null;
  url: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  version: string | null;
  source: string | null;
  properties: Record<string, unknown>;
}

export interface PersonProfile extends PersonSummary {
  properties: Record<string, unknown>;
  identities: string[];
  groupId: string | null;
  group: { groupId: string; name: string | null; properties: Record<string, unknown> } | null;
  sessions: SessionSummary[];
  topEvents: Array<{ name: string; count: number }>;
  segments: Array<{ id: string; name: string }>;
  activity: Array<{ day: string; count: number }>;
}

export interface EventDef {
  name: string;
  description: string;
  verified: boolean;
  hidden: boolean;
  tags: string[];
  firstSeen: string;
  lastSeen: string;
  volume30d: number;
  daily: number[];
}

export interface PropDef {
  scope: 'event' | 'user' | 'group';
  event: string;
  key: string;
  type: string;
  samples: string[];
  description: string;
  hidden: boolean;
  lastSeen: string;
}

export type SavedKind = 'insight' | 'funnel' | 'retention' | 'paths' | 'experiment';

export interface SavedAnalysis {
  id: string;
  kind: SavedKind;
  name: string;
  description: string;
  query: Record<string, unknown>;
  pinned: boolean;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MonitorCondition =
  | { type: 'threshold'; op: 'below' | 'above'; value: number }
  | { type: 'change'; op: 'drop' | 'rise'; pct: number; compareTo: '1d' | '1w' };

/** Insight monitors measure one series; funnel monitors measure conversion from the first to the last step (%). */
export type MonitorQuery =
  | { kind: 'insight'; series: InsightSeries; filters?: PropFilter[]; segmentId?: string | null }
  | { kind: 'funnel'; steps: EventMatcher[]; windowMinutes?: number; order?: FunnelOrder; filters?: PropFilter[]; segmentId?: string | null };

export type MonitorState = 'ok' | 'alert' | 'no_data';

export interface AnalyticsMonitor {
  id: string;
  name: string;
  enabled: boolean;
  kind: 'insight' | 'funnel';
  query: MonitorQuery;
  condition: MonitorCondition;
  windowMinutes: number;
  lagMinutes: number;
  minSample: number;
  intervalMinutes: number;
  action: 'notify' | 'page';
  channelIds: string[];
  serviceId: string | null;
  severity: 'critical' | 'high' | 'warning' | 'info';
  state: MonitorState;
  lastValue: number | null;
  lastBaseline: number | null;
  lastSample: number | null;
  lastEvaluatedAt: string | null;
  lastTriggeredAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MonitorEvaluation {
  value: number | null;
  baseline: number | null;
  sample: number;
  state: MonitorState;
  breached: boolean;
  /** Human readable, e.g. "Conversion 24.1% is below 30% (412 people)". */
  message: string;
}

export interface AnalyticsSource {
  id: string;
  name: string;
  kind: 'browser' | 'server' | 'mobile' | 'import';
  writeKey: string;
  allowedOrigins: string[];
  enabled: boolean;
  /** Messages received (every call type, duplicates excluded). */
  eventCount: number;
  lastEventAt: string | null;
  createdAt: string;
}

export interface AnalyticsOverview {
  events24h: number;
  eventsPrev24h: number;
  dau: number;
  wau: number;
  mau: number;
  identifiedShare: number;
  people: number;
  daily: Array<{ day: number; events: number; users: number }>;
  topEvents: Array<{ name: string; count: number }>;
  topPages: Array<{ page: string; count: number }>;
  sources: number;
  monitors: { total: number; alerting: number };
}

export interface ExperimentQuery extends CommonQuery {
  exposure: EventMatcher;
  /** Event property (on the exposure event) holding the variant, e.g. `variant` or `$feature/new-checkout`. */
  variantProperty: string;
  goal: EventMatcher;
  /** Variant treated as control (default: the most common). */
  control?: string | null;
  windowMinutes?: number;
}

export interface ExperimentVariant {
  variant: string;
  exposed: number;
  converted: number;
  rate: number;
  /** Relative change of the rate against control. */
  lift: number | null;
  /** 95% confidence interval of the rate difference against control (percentage points). */
  ci: [number, number] | null;
  pValue: number | null;
  significant: boolean;
}

export interface ExperimentResult {
  control: string | null;
  variants: ExperimentVariant[];
  winner: string | null;
  tookMs: number;
}

export interface LiveEvent extends AnalyticsEventRow {
  receivedAt: string;
}

export interface AnalyticsSettings {
  /** RUM views and custom actions copied into product analytics. */
  bridge: { enabled: boolean; excludeApps: string[] };
  retentionDays: number;
  /** Where SDKs send data (derived from the server's base URL). */
  endpoints: {
    baseUrl: string;
    /** analytics-next / mobile `apiHost`: host and path, no scheme. */
    apiHost: string;
    protocol: 'http' | 'https';
    /** analytics-next `cdnURL` (serves /v1/projects/<writeKey>/settings). */
    cdnUrl: string;
    /** HTTP tracking API batch endpoint (server libraries). */
    batchUrl: string;
    /** Native intake (ingest key). */
    nativeUrl: string;
    /** History import: Amplitude / Mixpanel exports and Segment archives (ingest key). */
    importUrl: string;
  };
}

export type AnalyticsImportFormat = 'auto' | 'amplitude' | 'mixpanel' | 'segment';

/** Answer of POST /analytics/import. */
export interface AnalyticsImportResult {
  /** The format read (with `auto`, the first one recognized). */
  format: AnalyticsImportFormat;
  /** Records read: lines, or the items of a JSON array. */
  records: number;
  /** Events stored. */
  events: number;
  /** Events stored before (same insert id), not stored again. */
  duplicates: number;
  /** People, alias (merge) and group updates. */
  profiles: number;
  /** Events older than the retention period, not imported. */
  tooOld: number;
  /** Records that could not be imported; the first 20 are in `errors`. */
  skipped: number;
  errors: Array<{ line: number; error: string }>;
  /** Time span of the imported events (epoch ms). */
  from: number | null;
  to: number | null;
  tookMs: number;
}
