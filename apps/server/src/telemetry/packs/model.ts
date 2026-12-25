// The pack definition format: what every catalog file under ./catalog exports and what a custom
// opsvorn-pack.json contains. Plain data; rendering for a naming scheme happens in render.ts.
import { z } from 'zod';
import { CORE_WIDGET_TYPES, METRIC_NAME_RE, VARIABLE_NAME_RE } from '../../shared/dashboards';
import { NO_DATA_ACTIONS } from '../../shared/monitorquery';
import {
  NAMING_SCHEMES,
  PACK_CATEGORIES,
  PACK_ID_RE,
  PACK_KEY_RE,
  PACK_KINDS,
  PACK_SOURCE_KINDS,
  PACK_VERSION_RE,
  type NamingScheme,
} from '../../shared/packs';
import { MEASURE_AGGS, QUERY_SOURCES, RANGE_REDUCERS } from '../../shared/query';
import { METRIC_KINDS } from '../../shared/telemetry';

const zScheme = z.enum(NAMING_SCHEMES);
const zMetricName = z.string().regex(METRIC_NAME_RE, 'is not a valid metric name');
const zTagKey = z.string().regex(/^[A-Za-z0-9_.\-/@]{1,200}$/, 'is not a valid tag key');
const zKey = z.string().regex(PACK_KEY_RE, 'must be lowercase letters, digits, - or _');
const zSeverity = z.enum(['critical', 'high', 'warning', 'info']);

/** `{ datadog?, otel?, prometheus? }` */
const perScheme = <T extends z.ZodType>(schema: T) =>
  z.object({ datadog: schema.optional(), otel: schema.optional(), prometheus: schema.optional() }).strict();

/**
 * A metric's name in another scheme: a plain name, or a name plus how it differs (Prometheus and
 * OpenTelemetry counters arrive as `count` deltas where the Datadog Agent reports per-second
 * `rate`s; `scale` converts units, e.g. 1000 for seconds → milliseconds; `filter` narrows a
 * shared metric such as `postgresql.operations{operation:ins}`).
 */
export const zMetricAlias = z.union([
  zMetricName,
  z
    .object({
      name: zMetricName,
      type: z.enum(METRIC_KINDS).optional(),
      scale: z.number().positive().finite().optional(),
      filter: z.string().min(1).max(300).optional(),
    })
    .strict(),
]);
export type MetricAlias = z.output<typeof zMetricAlias>;

export const zPackMetric = z
  .object({
    name: zMetricName,
    type: z.enum(METRIC_KINDS),
    unit: z.string().max(50).optional(),
    description: z.string().max(300).default(''),
    /** Headline metric: listed first and used for health. */
    key: z.boolean().optional(),
    /** Also emitted by other technologies (process_*, system.*…): shown, but never used to detect the pack. */
    shared: z.boolean().optional(),
    /** Names in other schemes; a scheme without an alias (other than the canonical one) lacks the metric. */
    aliases: perScheme(zMetricAlias).optional(),
  })
  .strict();
export type PackMetricDef = z.output<typeof zPackMetric>;

const zSnippet = z.object({ language: z.string().min(1).max(20).default('yaml'), code: z.string().min(1).max(20_000) }).strict();
const zStep = z
  .object({ title: z.string().min(1).max(200), body: z.string().max(4000).optional(), snippet: zSnippet.optional() })
  .strict();

/** A setup guide. Snippets may use {{baseUrl}}, {{intakeHost}}, {{intakePort}}, {{logsNoSsl}}, {{statsdHost}}, {{statsdPort}} (filled in by the server) and {{ingestKey}} (filled in by the browser). */
export const zPackSource = z
  .object({
    kind: z.enum(PACK_SOURCE_KINDS),
    title: z.string().min(1).max(120).optional(),
    scheme: zScheme.optional(),
    steps: z.array(zStep).min(1).max(12),
  })
  .strict();
export type PackSourceDef = z.output<typeof zPackSource>;

const zSample = z
  .object({
    message: z.string().max(16_000),
    status: z.string().max(50).optional(),
    service: z.string().max(200).nullable().optional(),
    host: z.string().max(200).nullable().optional(),
    env: z.string().max(200).nullable().optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const zPackLogs = z
  .object({
    /** The `source` the logs carry (set by the shipper's config in the guides). */
    source: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, 'must be lowercase letters, digits, ., - or _'),
    title: z.string().min(1).max(120).optional(),
    /** Pipeline filter; defaults to `source:<source>`. */
    filter: z.string().max(1000).optional(),
    processors: z.array(z.record(z.string(), z.unknown())).max(50).default([]),
    /** Raw lines (or log objects) the pipeline must parse; shown as previews and checked by tests. */
    samples: z.array(z.union([z.string().min(1).max(16_000), zSample])).max(20).default([]),
    /** Per sample (by index): fields the parsed log must have, e.g. { "status": "error", "attributes.http.status_code": 500 }. */
    expect: z.record(z.string().regex(/^\d+$/), z.record(z.string(), z.unknown())).optional(),
  })
  .strict();
export type PackLogsDef = z.output<typeof zPackLogs>;

const zLayout = z.tuple([z.number().int().min(0).max(11), z.number().int().min(0).max(5000), z.number().int().min(1).max(12), z.number().int().min(1).max(30)]);

export const zWidgetSpec = z
  .object({
    type: z.enum(CORE_WIDGET_TYPES),
    title: z.string().max(200).default(''),
    /** [x, y, w, h] on the 12-column grid. */
    layout: zLayout,
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type PackWidgetSpec = z.output<typeof zWidgetSpec>;

const zVariable = z
  .object({
    name: z.string().regex(VARIABLE_NAME_RE, 'must be a lowercase identifier'),
    tag: zTagKey,
    source: z.enum(QUERY_SOURCES).default('metrics'),
    metric: zMetricName.optional(),
    default: z.string().max(500).default('*'),
  })
  .strict();

export const zPackDashboard = z
  .object({
    key: zKey,
    title: z.string().min(1).max(200),
    description: z.string().max(2000).default(''),
    defaultRange: z.string().max(10).default('1h'),
    variables: z.array(zVariable).max(20).default([]),
    widgets: z.array(zWidgetSpec).min(1).max(100),
  })
  .strict();
export type PackDashboardDef = z.output<typeof zPackDashboard>;

const zMeasure = z.object({ agg: z.enum(MEASURE_AGGS), field: z.string().max(200).optional() }).strict();

const zMonitorQuery = z
  .object({
    name: z.string().regex(/^[a-z]$/, 'must be one lowercase letter'),
    query: z.string().max(2000),
    measure: zMeasure.optional(),
    groupBy: z.array(z.string().max(200)).max(4).optional(),
    hidden: z.boolean().optional(),
  })
  .strict();

export const zPackMonitor = z
  .object({
    key: zKey,
    name: z.string().min(1).max(150),
    description: z.string().max(2000).default(''),
    type: z.enum(['metric', 'log', 'apm']),
    /** One query: a metric expression (metric) or a log / span search (log, apm). */
    query: z.string().max(2000).optional(),
    /** log / apm: what to compute (default count) and how to group. */
    measure: zMeasure.optional(),
    groupBy: z.array(z.string().max(200)).max(4).optional(),
    /** Several queries combined by `formula` (instead of `query`). */
    queries: z.array(zMonitorQuery).min(1).max(5).optional(),
    formula: z.string().max(500).optional(),
    window: z.number().int().min(60).max(172_800).default(300),
    aggregation: z.enum(RANGE_REDUCERS).optional(),
    comparator: z.enum(['>', '>=', '<', '<=']).default('>'),
    critical: z.number().finite(),
    warning: z.number().finite().optional(),
    noData: z.object({ action: z.enum(NO_DATA_ACTIONS), afterSeconds: z.number().int().min(60).max(172_800) }).strict().optional(),
    multiAlert: z.boolean().default(false),
    severity: zSeverity.default('warning'),
    message: z.string().max(4000).default(''),
    /** Installed by default. */
    recommended: z.boolean().default(true),
  })
  .strict()
  .refine((m) => Boolean(m.query) !== Boolean(m.queries), { message: 'set either query or queries' });
export type PackMonitorDef = z.output<typeof zPackMonitor>;

export const zPackDetection = z
  .object({
    /** Match the pack's declared metric names (off for packs sharing generic names, e.g. system.* on Windows). */
    byMetricNames: z.boolean().optional(),
    /** Metric name prefixes per scheme (on top of the pack's exact metric names). */
    metricPrefixes: perScheme(z.array(z.string().min(2).max(100)).max(10)).optional(),
    /** Log `source` values. */
    logSources: z.array(z.string().min(1).max(100)).max(10).optional(),
    /** `db.system` values seen on client spans (APM dependencies), e.g. postgresql, redis. */
    dbSystems: z.array(z.string().min(1).max(100)).max(10).optional(),
    /** `messaging.system` values seen on producer / consumer spans, e.g. kafka, rabbitmq. */
    messagingSystems: z.array(z.string().min(1).max(100)).max(10).optional(),
    /** APM service languages (telemetry.sdk.language), e.g. nodejs, python, java. */
    languages: z.array(z.string().min(1).max(50)).max(10).optional(),
    /** Span service names, e.g. nginx (from OpenTelemetry instrumented proxies). */
    services: z.array(z.string().min(1).max(200)).max(10).optional(),
    /** Host platforms (linux, darwin, windows) reported by agents. */
    hostPlatforms: z.array(z.string().min(1).max(50)).max(10).optional(),
    /** Host sources (opsvorn-agent, datadog, otlp…). */
    hostSources: z.array(z.string().min(1).max(50)).max(10).optional(),
    /** A connected cloud account of this provider. */
    cloud: z.enum(['aws', 'gcp', 'azure']).optional(),
  })
  .strict();
export type PackDetectionDef = z.output<typeof zPackDetection>;

const HEX = /^#[0-9a-fA-F]{6}$/;
const zLogo = z.union([
  z.object({ svg: z.string().min(10).max(20_000), color: z.string().regex(HEX).optional() }).strict(),
  z.object({ monogram: z.string().min(1).max(3), color: z.string().regex(HEX), fg: z.string().regex(HEX).optional() }).strict(),
]);

export const zPackDefinition = z
  .object({
    id: z.string().regex(PACK_ID_RE, 'must be lowercase letters, digits or - (max 40)'),
    name: z.string().min(1).max(80),
    version: z.string().regex(PACK_VERSION_RE, 'must look like 1.0.0'),
    kind: z.enum(PACK_KINDS).default('pack'),
    category: z.enum(PACK_CATEGORIES),
    description: z.string().min(1).max(300),
    /** Longer text for the Overview tab (paragraphs separated by blank lines). */
    overview: z.string().max(6000).default(''),
    logo: zLogo,
    author: z.string().min(1).max(80).default('Opsvorn'),
    keywords: z.array(z.string().min(1).max(40)).max(20).default([]),
    links: z.array(z.object({ label: z.string().min(1).max(80), url: z.string().min(1).max(500) }).strict()).max(10).default([]),
    /** Tiles: the in-app path of the feature. */
    link: z.string().regex(/^\/[A-Za-z0-9/_?=&.-]*$/, 'must be an in-app path such as /ci').optional(),
    /** Scheme the metric names, tags and queries are written in. */
    canonical: zScheme.default('datadog'),
    /** Tag names in other schemes: { otel: { db: "postgresql.database.name" } }. */
    tagMap: perScheme(z.record(zTagKey, zTagKey)).optional(),
    metrics: z.array(zPackMetric).max(400).default([]),
    sources: z.array(zPackSource).max(10).default([]),
    logs: z.array(zPackLogs).max(5).default([]),
    dashboards: z.array(zPackDashboard).max(5).default([]),
    monitors: z.array(zPackMonitor).max(40).default([]),
    detection: zPackDetection.default({}),
  })
  .strict();

export type PackDef = z.output<typeof zPackDefinition>;
/** What catalog files are written as (defaults filled in by the schema). */
export type PackDefInput = z.input<typeof zPackDefinition>;

/** Schemes a pack can render for: the canonical one plus any with aliases or a tag map. */
export function packSchemes(def: PackDef): NamingScheme[] {
  const set = new Set<NamingScheme>([def.canonical]);
  for (const m of def.metrics) for (const s of NAMING_SCHEMES) if (m.aliases?.[s]) set.add(s);
  return NAMING_SCHEMES.filter((s) => set.has(s));
}

/** The name and conversion of a metric in `scheme`, or null when the scheme lacks it. */
export function metricIn(
  def: PackDef,
  metric: PackMetricDef,
  scheme: NamingScheme,
): { name: string; type: PackMetricDef['type']; scale: number | null; filter: string | null } | null {
  if (scheme === def.canonical) return { name: metric.name, type: metric.type, scale: null, filter: null };
  const alias = metric.aliases?.[scheme];
  if (!alias) return null;
  if (typeof alias === 'string') return { name: alias, type: metric.type, scale: null, filter: null };
  return { name: alias.name, type: alias.type ?? metric.type, scale: alias.scale ?? null, filter: alias.filter ?? null };
}
