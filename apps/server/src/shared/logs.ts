// Log management types shared by the server and the web UI (imported as @shared/logs).
// Request validation (zod) lives server-side in telemetry/logs/validation.ts so the web bundle
// stays free of it; both sides use these types.
import type { LogStatus } from './telemetry';

export { LOG_STATUSES } from './telemetry';
export type { LogStatus } from './telemetry';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Limits applied by the store and the query API. */
export const LOG_LIMITS = {
  /** Longer messages are truncated (characters). */
  maxMessageLength: 64 * 1024,
  /** Serialized attributes beyond this are dropped key by key (characters of JSON). */
  maxAttributesSize: 64 * 1024,
  maxTags: 100,
  /** Timestamps further in the future than this are replaced with the intake time. */
  maxFutureSkewMs: 10 * MINUTE,
  /** Longest time range a query may cover; longer ranges are clamped to the most recent part. */
  maxQueryRangeMs: 31 * DAY,
  defaultSearchLimit: 100,
  maxSearchLimit: 1000,
  maxHistogramBuckets: 300,
  /** Facets are computed over at most this many of the most recent matching logs. */
  facetSampleSize: 50_000,
  /** Patterns are computed over at most this many of the most recent matching logs. */
  patternSampleSize: 100_000,
  /** Live tail sends at most this many logs per second per connection. */
  tailMaxPerSecond: 200,
} as const;

/** Attribute listing the parts of a log that were truncated at intake ("message", "attributes"). */
export const LOG_TRUNCATED_ATTRIBUTE = '_truncated';
/** Attribute listing processors that failed on a log (the log is kept). */
export const LOG_PIPELINE_ERRORS_ATTRIBUTE = '_pipeline_errors';
/** Group value used by analytics for logs that lack a grouped field. */
export const LOG_GROUP_MISSING = '(none)';

/** Reserved log fields (searchable as bare names; everything else is a tag or an @attribute). */
export const LOG_RESERVED_FIELDS = ['status', 'service', 'host', 'source', 'env', 'message', 'trace_id', 'span_id', 'fingerprint'] as const;
/** Fields offered as facets by default. */
export const LOG_DEFAULT_FACETS = ['status', 'service', 'host', 'source', 'env'] as const;

// ------------------------------------------------------------------------------------- records

export interface LogEntry {
  id: string;
  /** ISO 8601. */
  timestamp: string;
  status: LogStatus;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  traceId: string | null;
  spanId: string | null;
  /** Pattern fingerprint (see the Patterns view; searchable as `fingerprint:<value>`). */
  fingerprint: string | null;
}

/** A log as seen by a pipeline preview (not necessarily stored). */
export type LogRecordView = Omit<LogEntry, 'id' | 'fingerprint'> & { id?: string };

// ------------------------------------------------------------------------------------- search

export type LogSort = 'desc' | 'asc';

export interface LogSearchRequest {
  query?: string;
  /** Epoch ms (inclusive). */
  from: number;
  /** Epoch ms (exclusive). */
  to: number;
  limit?: number;
  cursor?: string;
  sort?: LogSort;
}

export interface LogSearchResponse {
  logs: LogEntry[];
  nextCursor: string | null;
  /** Present only in the static demo: records searched before applying the query. */
  sampleSize?: number;
}

export interface LogHistogramRequest {
  query?: string;
  from: number;
  to: number;
  /** Bucket size in ms; chosen automatically (and raised to keep ≤ 300 buckets). */
  step?: number;
}

export interface LogHistogramResponse {
  /** First bucket start (aligned to `step`). */
  from: number;
  to: number;
  step: number;
  total: number;
  /** One series per status that has logs, most severe first; every bucket is present. */
  series: Array<{ status: LogStatus; points: Array<[number, number]> }>;
}

export interface LogFacetsRequest {
  query?: string;
  from: number;
  to: number;
  /** Extra facets: tags ("team"), attributes ("@http.status_code") or reserved fields. */
  facets?: string[];
  /** Values per facet (default 10, max 50). */
  limit?: number;
}

export interface LogFacetValue {
  value: string;
  count: number;
}

export interface LogFacet {
  field: string;
  values: LogFacetValue[];
  /** Distinct values (within the sample). */
  distinct: number;
  /** Logs (within the sample) where the field is set. */
  present: number;
  /** Set when every value is numeric. */
  numeric: { min: number; max: number } | null;
}

export interface LogFacetsResponse {
  facets: LogFacet[];
  /** Logs the counts are based on. */
  total: number;
  /** True when only the most recent `total` matching logs were counted. */
  sampled: boolean;
  /** When sampled: the timestamp (ms) of the oldest counted log. */
  sampleFrom: number | null;
}

export type LogFieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface LogField {
  /** Search name: "service", "team" (tag) or "@http.status_code" (attribute). */
  field: string;
  kind: 'reserved' | 'tag' | 'attribute';
  types: LogFieldType[];
  /** Share of sampled logs that have the field (0–1). */
  frequency: number;
  /** A few example values. */
  examples: string[];
}

export interface LogFieldsResponse {
  fields: LogField[];
  sampleSize: number;
}

export interface LogPatternsRequest {
  query?: string;
  from: number;
  to: number;
  /** Max patterns (default 50, max 200). */
  limit?: number;
}

export interface LogPattern {
  fingerprint: string;
  /** The message with variable parts masked (<num>, <ip>, <uuid>, <hex>, <date>, <time>, <email>, <*>). */
  template: string;
  /** The most recent message with this pattern. */
  sample: string;
  sampleId: string;
  count: number;
  statuses: Partial<Record<LogStatus, number>>;
  services: string[];
  firstSeen: string;
  lastSeen: string;
  /** Counts per bucket over the (possibly sampled) time range. */
  sparkline: number[];
}

export interface LogPatternsResponse {
  patterns: LogPattern[];
  /** Logs considered. */
  total: number;
  sampled: boolean;
  sampleFrom: number | null;
  /** Sparkline bucket size and range (ms). */
  step: number;
  from: number;
  to: number;
}

export const LOG_AGGREGATIONS = ['count', 'cardinality', 'sum', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99'] as const;
export type LogAggregation = (typeof LOG_AGGREGATIONS)[number];

export interface LogMeasure {
  agg: LogAggregation;
  /** Field for every aggregation except count: "@duration", "service", a tag… */
  field?: string;
}

export interface LogAggregateRequest {
  query?: string;
  from: number;
  to: number;
  /** Bucket size in ms for a timeseries; omit for one value per group over the whole range. */
  step?: number;
  /** Up to 3 fields: reserved fields, tags or @attributes. */
  groupBy?: string[];
  measure?: LogMeasure;
  /** Top groups by value (default 10, max 100). */
  limit?: number;
}

export interface LogSeries {
  group: Record<string, string>;
  /** [bucket start ms, value]; a single point at `from` when no step was requested. */
  points: Array<[number, number | null]>;
  /** The measure over the whole range for this group. */
  value: number | null;
}

export interface LogAggregateResponse {
  series: LogSeries[];
  step: number | null;
  /** The measure over every matching log in the range (all groups). */
  total: number | null;
}

export interface LogContextResponse {
  log: LogEntry;
  /** Older logs, oldest first. */
  before: LogEntry[];
  /** Newer logs, oldest first. */
  after: LogEntry[];
  /** What the surrounding logs share with the log. */
  by: 'host' | 'service' | 'all';
}

/** Server-sent events of GET /logs/tail (event name → data). */
export interface LogTailEvents {
  ready: { query: string };
  logs: { logs: LogEntry[] };
  /** Logs that matched but were not sent because the stream exceeded its rate limit. */
  dropped: { count: number };
}

// ------------------------------------------------------------------------------------- pipelines

interface ProcessorCommon {
  /** Display name. */
  name?: string;
  /** Disabled processors are skipped (default: enabled). */
  enabled?: boolean;
  /** Search query; the processor only runs on logs matching it (default: all). */
  filter?: string;
}

/** Attribute path ("http.status_code"); "message" means the log message where noted. */
type Path = string;

export interface GrokProcessor extends ProcessorCommon {
  type: 'grok';
  /** Attribute to parse (default: the message). */
  source?: Path;
  /** Match rules tried in order: regular expressions with %{PATTERN:attribute[:int|float|bool|json]} tokens. */
  rules: string[];
  /** Extra named patterns usable in rules as %{NAME}. */
  patterns?: Record<string, string>;
  /** Let rules match part of the value instead of all of it. */
  partial?: boolean;
}

export interface RegexProcessor extends ProcessorCommon {
  type: 'regex';
  source?: Path;
  /** Named groups become attributes; "__" in a group name stands for "." (http__method → http.method). */
  pattern: string;
  caseInsensitive?: boolean;
  /** Prefix for extracted attributes. */
  target?: Path;
}

export interface JsonProcessor extends ProcessorCommon {
  type: 'json';
  /** Attribute holding JSON text (default: the message). */
  source?: Path;
  /** Where to put the parsed object (default: the attribute root). */
  target?: Path;
  /** Replace existing attributes (default true). */
  override?: boolean;
}

export interface KvProcessor extends ProcessorCommon {
  type: 'kv';
  source?: Path;
  target?: Path;
  /** Between a key and its value (default "="). */
  kvSeparator?: string;
  /** Between pairs (default: any whitespace). */
  pairSeparator?: string;
  /** Characters that quote values (default `"'`). */
  quotes?: string;
  /** Store numeric-looking values as numbers (default true). */
  convertNumbers?: boolean;
  /** Replace existing attributes (default true). */
  override?: boolean;
}

export interface RemapProcessor extends ProcessorCommon {
  type: 'remap';
  /** Candidates in order; the first present one is remapped. */
  sources: string[];
  sourceType?: 'attribute' | 'tag';
  target: string;
  targetType?: 'attribute' | 'tag';
  /** Copy instead of move. */
  preserveSource?: boolean;
  /** Overwrite the target when it already has a value. */
  overrideOnConflict?: boolean;
  targetFormat?: 'auto' | 'string' | 'integer' | 'double';
}

export interface StatusRemapper extends ProcessorCommon {
  type: 'status_remapper';
  /**
   * Candidates in order. Accepted values: level names (error, warn, fatal, notice…), syslog
   * severities 0–7, OpenTelemetry severity numbers 8–24 and pino/bunyan levels 10–60.
   */
  sources: Path[];
}

export interface ServiceRemapper extends ProcessorCommon {
  type: 'service_remapper';
  sources: Path[];
}

export interface MessageRemapper extends ProcessorCommon {
  type: 'message_remapper';
  /** Candidates in order; the attribute is kept. */
  sources: Path[];
}

export type LogDateFormat = 'auto' | 'epoch_s' | 'epoch_ms' | 'epoch_us' | 'epoch_ns';

export interface DateRemapper extends ProcessorCommon {
  type: 'date_remapper';
  sources: Path[];
  /** auto: ISO 8601, RFC 2822, HTTP/syslog dates and epoch numbers (unit guessed from magnitude). */
  format?: LogDateFormat;
}

export interface TraceIdRemapper extends ProcessorCommon {
  type: 'trace_id_remapper';
  /** Attributes holding the trace id (hex, UUID or Datadog decimal ids). */
  sources: Path[];
  /** Attributes holding the span id. */
  spanSources?: Path[];
}

export interface CategoryProcessor extends ProcessorCommon {
  type: 'category';
  target: Path;
  /** The value of the first rule whose query matches is assigned. */
  rules: Array<{ query: string; value: string }>;
}

export interface StringBuilderProcessor extends ProcessorCommon {
  type: 'string_builder';
  target: Path;
  /** Text with %{@attribute}, %{service}, %{tag} references. */
  template: string;
  /** Use "" for missing references instead of skipping the log. */
  replaceMissing?: boolean;
}

export interface ArithmeticProcessor extends ProcessorCommon {
  type: 'arithmetic';
  target: Path;
  /** + - * / % and parentheses over numbers and attributes, plus abs/round/ceil/floor/min/max. */
  expression: string;
  /** Treat missing attributes as 0 instead of skipping the log. */
  replaceMissing?: boolean;
}

export interface LookupProcessor extends ProcessorCommon {
  type: 'lookup';
  source: Path;
  target: Path;
  table: Record<string, string>;
  defaultValue?: string;
  caseInsensitive?: boolean;
}

export interface UrlParserProcessor extends ProcessorCommon {
  type: 'url_parser';
  /** Default "http.url". */
  source?: Path;
  /** Default "http.url_details". */
  target?: Path;
}

export interface UserAgentParserProcessor extends ProcessorCommon {
  type: 'user_agent_parser';
  /** Default "http.useragent". */
  source?: Path;
  /** Default "http.useragent_details". */
  target?: Path;
}

export interface ExclusionProcessor extends ProcessorCommon {
  type: 'exclusion';
  /** Logs matching this query are dropped (default: all logs reaching the processor). */
  query?: string;
  /**
   * Fraction of matching logs to keep (0 = drop all). The choice is deterministic: a hash of the
   * trace id (so a trace keeps all or none of its logs) or of the log content.
   */
  rate?: number;
}

export const REDACT_PRESETS = ['email', 'credit_card', 'ipv4', 'bearer_token', 'api_key', 'jwt'] as const;
export type RedactPreset = (typeof REDACT_PRESETS)[number];

export interface RedactProcessor extends ProcessorCommon {
  type: 'redact';
  presets?: RedactPreset[];
  /** Extra regular expressions to redact. */
  patterns?: string[];
  /** Default "[REDACTED]". */
  replacement?: string;
  /** "message" and/or attribute paths (default: the message and every string attribute). */
  sources?: string[];
}

export interface AddTagProcessor extends ProcessorCommon {
  type: 'add_tag';
  tags: Record<string, string>;
  /** Replace existing tags with the same key (default false). */
  override?: boolean;
}

export interface SetAttributeProcessor extends ProcessorCommon {
  type: 'set_attribute';
  attributes: Record<string, string | number | boolean | null>;
  /** Replace existing attributes (default false). */
  override?: boolean;
}

export type LogProcessor =
  | GrokProcessor
  | RegexProcessor
  | JsonProcessor
  | KvProcessor
  | RemapProcessor
  | StatusRemapper
  | ServiceRemapper
  | MessageRemapper
  | DateRemapper
  | TraceIdRemapper
  | CategoryProcessor
  | StringBuilderProcessor
  | ArithmeticProcessor
  | LookupProcessor
  | UrlParserProcessor
  | UserAgentParserProcessor
  | ExclusionProcessor
  | RedactProcessor
  | AddTagProcessor
  | SetAttributeProcessor;

export type LogProcessorType = LogProcessor['type'];

export const LOG_PROCESSOR_TYPES: LogProcessorType[] = [
  'grok',
  'regex',
  'json',
  'kv',
  'remap',
  'status_remapper',
  'service_remapper',
  'message_remapper',
  'date_remapper',
  'trace_id_remapper',
  'category',
  'string_builder',
  'arithmetic',
  'lookup',
  'url_parser',
  'user_agent_parser',
  'exclusion',
  'redact',
  'add_tag',
  'set_attribute',
];

export const LOG_PROCESSOR_LABELS: Record<LogProcessorType, string> = {
  grok: 'Grok parser',
  regex: 'Regex parser',
  json: 'JSON parser',
  kv: 'Key-value parser',
  remap: 'Remapper',
  status_remapper: 'Status remapper',
  service_remapper: 'Service remapper',
  message_remapper: 'Message remapper',
  date_remapper: 'Date remapper',
  trace_id_remapper: 'Trace ID remapper',
  category: 'Category processor',
  string_builder: 'String builder',
  arithmetic: 'Arithmetic processor',
  lookup: 'Lookup processor',
  url_parser: 'URL parser',
  user_agent_parser: 'User-agent parser',
  exclusion: 'Exclusion filter',
  redact: 'Sensitive data redaction',
  add_tag: 'Add tags',
  set_attribute: 'Set attributes',
};

export interface LogPipelineStats {
  /** Logs that matched the pipeline filter since this server started. */
  processed: number;
  dropped: number;
  errors: number;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface LogPipeline {
  id: string;
  name: string;
  filter: string;
  position: number;
  enabled: boolean;
  processors: LogProcessor[];
  createdAt: string;
  updatedAt: string;
  stats: LogPipelineStats;
}

export interface LogPipelineInput {
  name: string;
  filter?: string;
  enabled?: boolean;
  processors?: LogProcessor[];
}

/** A sample log for previews: only the message is required. */
export interface LogSampleInput {
  message: string;
  status?: string;
  service?: string | null;
  host?: string | null;
  source?: string | null;
  env?: string | null;
  attributes?: Record<string, unknown>;
  tags?: Record<string, string>;
  /** Epoch ms or ISO 8601. */
  timestamp?: number | string;
  traceId?: string | null;
  spanId?: string | null;
}

export interface LogPipelinePreviewRequest {
  pipeline: { name?: string; filter?: string; processors: LogProcessor[] };
  /** Logs to run through the pipeline; when omitted, recent stored logs matching `query`. */
  logs?: LogSampleInput[];
  /** Defaults to the pipeline filter. */
  query?: string;
  from?: number;
  to?: number;
  /** Stored logs to fetch (default 10, max 50). */
  limit?: number;
}

export interface LogPreviewChange {
  /** "status", "message", "tags.team", "@http.status_code"… */
  field: string;
  before: unknown;
  after: unknown;
}

export interface LogPreviewResult {
  input: LogRecordView;
  /** Null when the log was dropped by an exclusion processor. */
  output: LogRecordView | null;
  /** Whether the pipeline filter matched the log. */
  matched: boolean;
  dropped: boolean;
  changes: LogPreviewChange[];
  errors: Array<{ processor: number; name: string; error: string }>;
}

export interface LogPipelinePreviewResponse {
  results: LogPreviewResult[];
}

// ------------------------------------------------------------------------------------- saved views

export interface LogSavedView {
  id: string;
  name: string;
  query: string;
  /** Extra list columns (tags or @attributes). */
  columns: string[];
  /** Relative range such as "1h", or null to keep the current one. */
  timeRange: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LogSavedViewInput {
  name: string;
  query?: string;
  columns?: string[];
  timeRange?: string | null;
}

// ------------------------------------------------------------------------------------- grok

/**
 * Named patterns available in grok rules as %{NAME} or %{NAME:attribute}. Patterns may reference
 * each other. Composite access-log patterns extract standard attribute names.
 */
export const GROK_PATTERNS: Record<string, string> = {
  // text
  WORD: '\\b\\w+\\b',
  NOTSPACE: '\\S+',
  SPACE: '\\s*',
  DATA: '.*?',
  GREEDYDATA: '.*',
  QS: '"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'',
  QUOTEDSTRING: '%{QS}',
  UUID: '[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}',
  BOOL: '[Tt]rue|[Ff]alse|TRUE|FALSE',
  // numbers
  INT: '[+-]?\\d+',
  POSINT: '\\d+',
  NUMBER: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
  BASE16NUM: '(?:0[xX])?[0-9A-Fa-f]+',
  // network
  IPV4: '(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)',
  IPV6: '(?:[0-9A-Fa-f]{0,4}:){2,7}(?:%{IPV4}|[0-9A-Fa-f]{0,4})',
  IP: '%{IPV6}|%{IPV4}',
  HOSTNAME: '\\b[0-9A-Za-z](?:[0-9A-Za-z-]{0,62}[0-9A-Za-z])?(?:\\.[0-9A-Za-z](?:[0-9A-Za-z-]{0,62}[0-9A-Za-z])?)*\\.?',
  IPORHOST: '%{IP}|%{HOSTNAME}',
  HOSTPORT: '%{IPORHOST}:%{POSINT}',
  MAC: '(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}',
  EMAILADDRESS: '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+',
  USER: '[\\w.@-]+',
  USERNAME: '%{USER}',
  // paths and URLs
  PATH: '(?:/[^\\s/]*)+',
  URIPROTO: '[A-Za-z][A-Za-z0-9+.-]*',
  URIHOST: '(?:%{IPORHOST})(?::%{POSINT})?',
  URIPATH: '(?:/[\\w$.+!*\'(){},~:;=@#%&-]*)+',
  URIPARAM: '\\?[\\w$.+!*\'|(){},~@#%&/=:;?\\[\\]<>-]*',
  URIPATHPARAM: '%{URIPATH}(?:%{URIPARAM})?',
  URI: '%{URIPROTO}://(?:%{USER}(?::[^@\\s]*)?@)?(?:%{URIHOST})?(?:%{URIPATHPARAM})?',
  // dates and times
  MONTH: '\\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\b',
  MONTHNUM: '0?[1-9]|1[0-2]',
  MONTHDAY: '0[1-9]|[12]\\d|3[01]|[1-9]',
  DAY: '\\b(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\\b',
  YEAR: '\\d{4}|\\d{2}',
  HOUR: '2[0-3]|[01]?\\d',
  MINUTE: '[0-5]\\d',
  SECOND: '(?:[0-5]?\\d|60)(?:[.,]\\d+)?',
  TIME: '%{HOUR}:%{MINUTE}(?::%{SECOND})?',
  ISO8601_TIMEZONE: 'Z|[+-](?:%{HOUR})(?::?%{MINUTE})?',
  TIMESTAMP_ISO8601: '\\d{4}-\\d{2}-\\d{2}[T ](?:%{HOUR}):?%{MINUTE}(?::?%{SECOND})?(?:%{ISO8601_TIMEZONE})?',
  DATE_US: '(?:%{MONTHNUM})[/-](?:%{MONTHDAY})[/-](?:%{YEAR})',
  DATE_EU: '(?:%{MONTHDAY})[./-](?:%{MONTHNUM})[./-](?:%{YEAR})',
  DATE: '%{DATE_US}|%{DATE_EU}',
  DATESTAMP: '(?:%{DATE})[- ]%{TIME}',
  HTTPDATE: '(?:%{MONTHDAY})/%{MONTH}/\\d{4}:%{TIME} [+-]\\d{4}',
  SYSLOGTIMESTAMP: '%{MONTH} +(?:%{MONTHDAY}) %{TIME}',
  // levels
  LOGLEVEL:
    '\\b(?:[Tt]race|TRACE|[Dd]ebug|DEBUG|[Ii]nfo|INFO|[Nn]otice|NOTICE|[Ww]arn(?:ing)?|WARN(?:ING)?|[Ee]rr(?:or)?|ERR(?:OR)?|[Cc]rit(?:ical)?|CRIT(?:ICAL)?|[Ff]atal|FATAL|[Ss]evere|SEVERE|[Ee]merg(?:ency)?|EMERG(?:ENCY)?|[Aa]lert|ALERT|[Pp]anic|PANIC)\\b',
  // web server access logs ("common" and "combined" formats)
  HTTP_ACCESS_COMMON:
    '%{IPORHOST:network.client.ip} %{NOTSPACE:http.ident} %{NOTSPACE:http.auth} \\[%{HTTPDATE:date_access}\\] "(?:%{WORD:http.method} %{NOTSPACE:http.url}(?: HTTP/%{NUMBER:http.version})?|%{DATA:http.request})" %{INT:http.status_code:int} (?:%{INT:network.bytes_written:int}|-)',
  HTTP_ACCESS_COMBINED: '%{HTTP_ACCESS_COMMON} "%{DATA:http.referer}" "%{DATA:http.useragent}"',
  COMMONAPACHELOG: '%{HTTP_ACCESS_COMMON}',
  COMBINEDAPACHELOG: '%{HTTP_ACCESS_COMBINED}',
};
