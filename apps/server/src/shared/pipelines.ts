// Observability pipelines, archives and the Sensitive Data Scanner: types and constants shared by
// the server (telemetry/pipelines) and the web app. No Node-only imports here.
import type { Point } from './query';

export const PIPELINE_SIGNALS = ['logs', 'spans'] as const;
export type PipelineSignal = (typeof PIPELINE_SIGNALS)[number];

// ---------------------------------------------------------------- processors

export const PROCESSOR_TYPES = ['exclusion', 'dedupe', 'throttle', 'add_fields', 'remove_fields', 'rename_field', 'truncate', 'generate_metrics'] as const;
export type ProcessorType = (typeof PROCESSOR_TYPES)[number];

interface ProcessorBase {
  /** Stable id (metrics and the test trace refer to it). */
  id: string;
  name: string;
  enabled: boolean;
  /** Only events matching this search are processed ('' = every event reaching the processor). */
  query: string;
}

/** Drops matching events, or keeps a deterministic percentage of them (sampling). */
export interface ExclusionProcessor extends ProcessorBase {
  type: 'exclusion';
  /** 0 drops every matching event; 1–99 samples; 100 keeps everything (a no-op, handy to pause). */
  keepPercent: number;
  /** Always keep error and critical events (logs) or error spans. */
  keepErrors: boolean;
  /** Field whose value decides sampling ('' = the trace id, else the event content). */
  sampleBy: string;
}

/** Drops events identical (on the chosen fields) to one seen within the window. */
export interface DedupeProcessor extends ProcessorBase {
  type: 'dedupe';
  fields: string[];
  windowSeconds: number;
}

/** Lets at most `limit` events per window through per group; the rest are dropped. */
export interface ThrottleProcessor extends ProcessorBase {
  type: 'throttle';
  limit: number;
  windowSeconds: number;
  groupBy: string[];
}

export interface AddFieldsProcessor extends ProcessorBase {
  type: 'add_fields';
  tags: Record<string, string>;
  /** Attribute paths ("team", "deploy.region") → values. */
  attributes: Record<string, string>;
  /** Replace values that are already set. */
  override: boolean;
}

export interface RemoveFieldsProcessor extends ProcessorBase {
  type: 'remove_fields';
  /** "@attr.path", "tags.key" (or a bare tag name), or host / env / source / trace_id / span_id. */
  fields: string[];
}

export interface RenameFieldProcessor extends ProcessorBase {
  type: 'rename_field';
  from: string;
  to: string;
  keepSource: boolean;
  override: boolean;
}

/** Logs only: caps the message length. */
export interface TruncateProcessor extends ProcessorBase {
  type: 'truncate';
  maxMessageLength: number;
}

/** Turns matching events into a metric (written every 10 s), before any later processor drops them. */
export interface GenerateMetricsProcessor extends ProcessorBase {
  type: 'generate_metrics';
  metric: string;
  measure: 'count' | 'sum' | 'distribution';
  /** Numeric field for sum and distribution ("@duration", "@http.response_size"…). */
  field: string;
  groupBy: string[];
}

export type PipelineProcessor =
  | ExclusionProcessor
  | DedupeProcessor
  | ThrottleProcessor
  | AddFieldsProcessor
  | RemoveFieldsProcessor
  | RenameFieldProcessor
  | TruncateProcessor
  | GenerateMetricsProcessor;

export interface ProcessorTypeInfo {
  type: ProcessorType;
  label: string;
  description: string;
  signals: PipelineSignal[];
  /** Whether the processor can drop events. */
  drops: boolean;
}

export const PROCESSOR_INFO: Record<ProcessorType, ProcessorTypeInfo> = {
  exclusion: { type: 'exclusion', label: 'Exclusion filter', description: 'Drop matching events, or keep a deterministic percentage (spans are sampled by trace id, so traces stay whole).', signals: ['logs', 'spans'], drops: true },
  dedupe: { type: 'dedupe', label: 'Deduplicate', description: 'Drop events identical on the chosen fields to one seen within the window.', signals: ['logs', 'spans'], drops: true },
  throttle: { type: 'throttle', label: 'Throttle', description: 'Let at most N events per window through, per group; drop the rest.', signals: ['logs', 'spans'], drops: true },
  add_fields: { type: 'add_fields', label: 'Add fields', description: 'Add tags and attributes (team, cost center, region…).', signals: ['logs', 'spans'], drops: false },
  remove_fields: { type: 'remove_fields', label: 'Remove fields', description: 'Delete attributes or tags you do not want to store or forward.', signals: ['logs', 'spans'], drops: false },
  rename_field: { type: 'rename_field', label: 'Rename field', description: 'Move an attribute or tag to a new name.', signals: ['logs', 'spans'], drops: false },
  truncate: { type: 'truncate', label: 'Truncate message', description: 'Cap the message length to keep oversized logs cheap.', signals: ['logs'], drops: false },
  generate_metrics: { type: 'generate_metrics', label: 'Generate metric', description: 'Count matching events (or sum / distribute a numeric field) into a metric before anything is dropped.', signals: ['logs', 'spans'], drops: false },
};

export interface PipelineSnapshot {
  name: string;
  description: string;
  signal: PipelineSignal;
  filter: string;
  enabled: boolean;
  processors: PipelineProcessor[];
}

export interface PipelineInfo extends PipelineSnapshot {
  id: string;
  position: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PipelineVersionInfo {
  id: string;
  version: number;
  note: string;
  actorName: string | null;
  createdAt: string;
  snapshot: PipelineSnapshot;
}

// ---------------------------------------------------------------- quotas

export const QUOTA_GROUP_BY = ['none', 'service', 'source', 'host', 'env'] as const;
export type QuotaGroupBy = (typeof QUOTA_GROUP_BY)[number];
export const QUOTA_UNITS = ['events', 'bytes'] as const;
export type QuotaUnit = (typeof QUOTA_UNITS)[number];
export const QUOTA_ACTIONS = ['drop', 'sample', 'alert'] as const;
export type QuotaAction = (typeof QUOTA_ACTIONS)[number];

export interface QuotaUsageInfo {
  key: string;
  events: number;
  bytes: number;
  droppedEvents: number;
  droppedBytes: number;
  /** Usage in the quota's unit. */
  used: number;
  percent: number;
  warnedAt: string | null;
  exceededAt: string | null;
}

export type QuotaState = 'ok' | 'warning' | 'exceeded';

export interface QuotaInfo {
  id: string;
  name: string;
  signal: PipelineSignal;
  query: string;
  groupBy: QuotaGroupBy;
  unit: QuotaUnit;
  dailyLimit: number;
  warnPercent: number;
  action: QuotaAction;
  samplePercent: number;
  channelIds: string[];
  serviceId: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  /** UTC day the usage belongs to (YYYY-MM-DD). */
  day: string;
  /** Today's usage per group, highest first (at most 50). */
  usage: QuotaUsageInfo[];
  state: QuotaState;
  /** Next reset (midnight UTC). */
  resetsAt: string;
}

export interface QuotaHistoryDay {
  day: string;
  /** Usage of all groups together, in the quota's unit. */
  used: number;
  /** Dropped (or, for sample quotas, not kept), in the quota's unit. */
  dropped: number;
  /** Usage of the busiest group (what the limit applies to). */
  peak: number;
}

// ---------------------------------------------------------------- sensitive data scanner

export const SDS_ACTIONS = ['redact', 'mask', 'hash', 'tag'] as const;
export type SdsAction = (typeof SDS_ACTIONS)[number];

export const SDS_ACTION_INFO: Record<SdsAction, { label: string; description: string }> = {
  redact: { label: 'Redact', description: 'Replace the match with a fixed string.' },
  mask: { label: 'Partial mask', description: 'Keep the last characters, mask the rest (****-****-****-1111 style).' },
  hash: { label: 'Hash', description: 'Replace the match with a salted SHA-256 hash, so equal values stay correlatable.' },
  tag: { label: 'Tag only', description: 'Leave the value; tag the event with sensitive_data:<rule>.' },
};

export interface SdsTargets {
  message: boolean;
  /** all: every attribute (span tags for spans); paths: only `paths`; none. */
  attributes: 'all' | 'paths' | 'none';
  paths: string[];
  tags: boolean;
}

export const SDS_DEFAULT_TARGETS: SdsTargets = { message: true, attributes: 'all', paths: [], tags: true };

/** Tag (logs) or attribute (spans) listing the rules that matched an event, comma-separated. */
export const SDS_EVENT_TAG = 'sensitive_data';

/** A rule's name as it appears in the sensitive_data tag. */
export const sdsRuleSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'rule';

/** Search for the events a rule matched (the tag holds a sorted, comma-separated list of slugs). */
export function sdsRuleQuery(name: string): string {
  const s = sdsRuleSlug(name);
  return `${SDS_EVENT_TAG}:(${s} OR ${s},* OR *,${s} OR *,${s},*)`;
}

export const SDS_CATEGORIES = ['Payment', 'Personal', 'Credentials', 'Network'] as const;
export type SdsCategory = (typeof SDS_CATEGORIES)[number];

export interface SdsLibraryEntry {
  id: string;
  name: string;
  category: SdsCategory;
  description: string;
  /** JavaScript regular expression source (compiled with the g, d and `flags` flags). */
  pattern: string;
  flags?: string;
  /** Capture group holding the sensitive part (default: the whole match). */
  group?: number;
  /** Default keywords. */
  keywords?: string[];
  /** Matches count only when a keyword appears shortly before them. */
  keywordsRequired?: boolean;
  /** Extra check applied after the regex. */
  validation?: string;
  example: string;
  defaultAction: SdsAction;
  defaultReplacement: string;
}

export const SDS_LIBRARY: SdsLibraryEntry[] = [
  {
    id: 'credit_card',
    name: 'Credit card number',
    category: 'Payment',
    description: 'Visa, Mastercard, American Express, Discover, JCB and Diners numbers, with or without spaces or dashes.',
    pattern: String.raw`(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])`,
    validation: 'Luhn checksum and issuer prefix',
    example: 'charged card 4111 1111 1111 1111 for order 1042',
    defaultAction: 'mask',
    defaultReplacement: '[REDACTED_CARD]',
  },
  {
    id: 'iban',
    name: 'IBAN',
    category: 'Payment',
    description: 'International bank account numbers (with or without spaces).',
    pattern: String.raw`\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b`,
    validation: 'Country code, length and ISO 13616 mod-97 checksum',
    example: 'payout to GB82 WEST 1234 5698 7654 32 scheduled',
    defaultAction: 'mask',
    defaultReplacement: '[REDACTED_IBAN]',
  },
  {
    id: 'us_ssn',
    name: 'US Social Security number',
    category: 'Personal',
    description: 'SSNs written as AAA-GG-SSSS (never-issued areas, groups and serials are ignored).',
    pattern: String.raw`\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b`,
    validation: 'Area, group and serial ranges',
    example: 'kyc check for ssn 123-45-6789 passed',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_SSN]',
  },
  {
    id: 'email',
    name: 'Email address',
    category: 'Personal',
    description: 'Email addresses.',
    pattern: String.raw`\b[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}\b`,
    example: 'password reset sent to ada.lovelace@example.com',
    defaultAction: 'hash',
    defaultReplacement: '[REDACTED_EMAIL]',
  },
  {
    id: 'phone',
    name: 'Phone number',
    category: 'Personal',
    description: 'North American numbers with separators and international E.164 numbers.',
    pattern: String.raw`(?<![\w+.])(?:(?:\+?\d{1,3}[ .-])?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4}|\+[1-9]\d{7,14})(?![\w.])`,
    example: 'sms code sent to +1 415-555-0132',
    defaultAction: 'mask',
    defaultReplacement: '[REDACTED_PHONE]',
  },
  {
    id: 'ipv4',
    name: 'IPv4 address',
    category: 'Network',
    description: 'Dotted-quad IPv4 addresses.',
    pattern: String.raw`(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\.?\d)`,
    example: 'login from 203.0.113.42 rejected',
    defaultAction: 'hash',
    defaultReplacement: '[REDACTED_IP]',
  },
  {
    id: 'ipv6',
    name: 'IPv6 address',
    category: 'Network',
    description: 'Full and compressed IPv6 addresses.',
    pattern: String.raw`(?<![:\w])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,7}:|(?:[0-9A-Fa-f]{1,4}:){1,6}:[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,5}(?::[0-9A-Fa-f]{1,4}){1,2}|(?:[0-9A-Fa-f]{1,4}:){1,4}(?::[0-9A-Fa-f]{1,4}){1,3}|(?:[0-9A-Fa-f]{1,4}:){1,3}(?::[0-9A-Fa-f]{1,4}){1,4}|(?:[0-9A-Fa-f]{1,4}:){1,2}(?::[0-9A-Fa-f]{1,4}){1,5}|[0-9A-Fa-f]{1,4}:(?::[0-9A-Fa-f]{1,4}){1,6}|::(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,6})?)(?![:\w])`,
    validation: 'Parsed as an IPv6 address',
    example: 'client 2001:db8::8a2e:370:7334 connected',
    defaultAction: 'hash',
    defaultReplacement: '[REDACTED_IP]',
  },
  {
    id: 'aws_access_key',
    name: 'AWS access key ID',
    category: 'Credentials',
    description: 'AWS access key IDs (AKIA…, ASIA… for temporary credentials).',
    pattern: String.raw`\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b`,
    example: 'using credentials AKIAIOSFODNN7EXAMPLE',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_AWS_KEY]',
  },
  {
    id: 'aws_secret_key',
    name: 'AWS secret access key',
    category: 'Credentials',
    description: '40-character AWS secret keys near a keyword such as aws_secret_access_key.',
    pattern: String.raw`(?<![A-Za-z0-9/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])`,
    keywords: ['aws_secret', 'secret_access_key', 'secretaccesskey', 'aws secret', 'secret key'],
    keywordsRequired: true,
    validation: 'Keyword within the proximity window; mixed case and digits',
    example: 'aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_AWS_SECRET]',
  },
  {
    id: 'github_token',
    name: 'GitHub token',
    category: 'Credentials',
    description: 'GitHub personal access, OAuth, app and refresh tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_).',
    pattern: String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{60,255})\b`,
    example: 'clone failed with token ghp_1234567890abcdefghijklmnopqrstuvwxyz',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    id: 'slack_token',
    name: 'Slack token',
    category: 'Credentials',
    description: 'Slack bot, user, app and configuration tokens (xoxb-, xoxp-, xoxa-…).',
    pattern: String.raw`\bxox[abposre]-[A-Za-z0-9-]{10,250}\b`,
    example: 'posting with xoxb-2048-4096-AbCdEfGhIjKlMnOpQrStUv',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_SLACK_TOKEN]',
  },
  {
    id: 'slack_webhook',
    name: 'Slack webhook URL',
    category: 'Credentials',
    description: 'Incoming webhook URLs, which let anyone post to the channel.',
    pattern: String.raw`https://hooks\.slack\.com/services/T[A-Z0-9]{6,12}/B[A-Z0-9]{6,12}/[A-Za-z0-9]{20,32}`,
    example: 'notify https://hooks.slack.com/services/T0AB12CD3/B0CD34EF5/abcdefghijklmnopqrstuvwx',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_SLACK_WEBHOOK]',
  },
  {
    id: 'stripe_key',
    name: 'Stripe secret key',
    category: 'Credentials',
    description: 'Stripe secret and restricted keys (sk_live_, rk_live_, and their test-mode variants).',
    pattern: String.raw`\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,247}\b`,
    example: 'stripe client created with sk_live_51Habcdefghijklmnop',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_STRIPE_KEY]',
  },
  {
    id: 'jwt',
    name: 'JSON Web Token',
    category: 'Credentials',
    description: 'Bearer JWTs (header.payload.signature).',
    pattern: String.raw`\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*`,
    example: 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_JWT]',
  },
  {
    id: 'bearer_token',
    name: 'HTTP bearer token',
    category: 'Credentials',
    description: 'The credential in "Authorization: Bearer …" headers.',
    pattern: String.raw`\bbearer\s+([A-Za-z0-9._~+/-]{12,}=*)`,
    flags: 'i',
    group: 1,
    example: 'upstream call with Authorization: Bearer 8f14e45fceea167a5a36dedd4bea2543',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_TOKEN]',
  },
  {
    id: 'google_api_key',
    name: 'Google API key',
    category: 'Credentials',
    description: 'Google Cloud and Maps API keys (AIza…).',
    pattern: String.raw`\bAIza[0-9A-Za-z_-]{35}\b`,
    example: 'maps key AIzaSyA1234567890abcdefghijklmnopqrstuv',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_GOOGLE_KEY]',
  },
  {
    id: 'private_key',
    name: 'Private key block',
    category: 'Credentials',
    description: 'PEM private keys (RSA, EC, OpenSSH, PKCS#8…), including truncated ones.',
    pattern: String.raw`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]{0,8192}?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[A-Za-z0-9+/=\s\\]{0,8192})`,
    example: 'loaded -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\n-----END RSA PRIVATE KEY-----',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    id: 'url_password',
    name: 'Password in URL',
    category: 'Credentials',
    description: 'The password of user:password@host credentials in URLs (database DSNs, proxies…).',
    pattern: String.raw`\b[A-Za-z][A-Za-z0-9+.-]{1,20}://[^\s:/@]{1,128}:([^\s/@]{1,256})@`,
    group: 1,
    example: 'connecting to postgres://app:s3cr3t-pass@db.internal:5432/shop',
    defaultAction: 'redact',
    defaultReplacement: '[REDACTED]',
  },
];

export const SDS_LIBRARY_BY_ID: Record<string, SdsLibraryEntry> = Object.fromEntries(SDS_LIBRARY.map((e) => [e.id, e]));

export interface SdsRuleInput {
  name: string;
  description: string;
  libraryId: string | null;
  pattern: string;
  keywords: string[];
  proximity: number;
  signals: PipelineSignal[];
  scope: string;
  targets: SdsTargets;
  action: SdsAction;
  replacement: string;
  maskKeep: number;
  enabled: boolean;
}

export interface SdsRuleInfo extends SdsRuleInput {
  id: string;
  position: number;
  createdAt: string;
  updatedAt: string;
  /** Matches in the last 24 hours. */
  findings24h: number;
}

export interface SdsScanMatch {
  ruleId: string | null;
  ruleName: string;
  field: string;
  /** Position in the scanned text. */
  start: number;
  end: number;
  /** Position of the (possibly replaced) value in the output. */
  outStart: number;
  outEnd: number;
}

export interface SdsScanResult {
  output: string;
  matches: SdsScanMatch[];
  tookMs: number;
}

export interface SdsFindingsSummary {
  from: string;
  to: string;
  total: number;
  events: number;
  byRule: Array<{ ruleId: string; ruleName: string; action: SdsAction; count: number; events: number }>;
  byService: Array<{ service: string; count: number }>;
  byField: Array<{ field: string; count: number }>;
  bySignal: Array<{ signal: string; count: number }>;
  series: Array<{ ruleId: string; ruleName: string; points: Point[] }>;
  step: number;
}

// ---------------------------------------------------------------- destinations

export const DESTINATION_KINDS = ['archive', 'forwarder'] as const;
export type DestinationKind = (typeof DESTINATION_KINDS)[number];
export const DESTINATION_TYPES = ['local', 's3', 'http', 'splunk_hec', 'elasticsearch', 'datadog', 'syslog', 'otlp'] as const;
export type DestinationType = (typeof DESTINATION_TYPES)[number];

export interface DestinationTypeInfo {
  type: DestinationType;
  kind: DestinationKind;
  label: string;
  description: string;
  signals: PipelineSignal[];
  /** Secret settings: sealed at rest, masked in responses. */
  secrets: string[];
}

export const DESTINATION_INFO: Record<DestinationType, DestinationTypeInfo> = {
  local: { type: 'local', kind: 'archive', label: 'Local disk', description: 'gzip NDJSON files under the data directory, partitioned by date and hour.', signals: ['logs'], secrets: [] },
  s3: { type: 's3', kind: 'archive', label: 'Amazon S3 / S3-compatible', description: 'AWS S3, MinIO, Cloudflare R2, Wasabi… signed with AWS Signature V4.', signals: ['logs'], secrets: ['accessKeyId', 'secretAccessKey', 'sessionToken'] },
  http: { type: 'http', kind: 'forwarder', label: 'HTTP (NDJSON)', description: 'POST batches of JSON lines to any endpoint, optionally gzip-compressed.', signals: ['logs', 'spans'], secrets: ['headers'] },
  splunk_hec: { type: 'splunk_hec', kind: 'forwarder', label: 'Splunk HEC', description: 'Splunk HTTP Event Collector (/services/collector/event).', signals: ['logs', 'spans'], secrets: ['token'] },
  elasticsearch: { type: 'elasticsearch', kind: 'forwarder', label: 'Elasticsearch / OpenSearch', description: 'Bulk API into a date-stamped index, with basic or API key auth.', signals: ['logs', 'spans'], secrets: ['password', 'apiKey'] },
  datadog: { type: 'datadog', kind: 'forwarder', label: 'Datadog logs', description: 'Datadog logs intake (v2) with a DD-API-KEY, for any Datadog site.', signals: ['logs'], secrets: ['apiKey'] },
  syslog: { type: 'syslog', kind: 'forwarder', label: 'Syslog', description: 'RFC 5424 messages over TCP or TLS (octet counting or newline framing), or UDP.', signals: ['logs'], secrets: [] },
  otlp: { type: 'otlp', kind: 'forwarder', label: 'OpenTelemetry (OTLP/HTTP)', description: 'OTLP/HTTP JSON to a collector: /v1/logs for logs, /v1/traces for spans.', signals: ['logs', 'spans'], secrets: ['headers'] },
};

export const DATADOG_SITES = ['datadoghq.com', 'us3.datadoghq.com', 'us5.datadoghq.com', 'datadoghq.eu', 'ap1.datadoghq.com', 'ddog-gov.com'] as const;

export interface DestinationBatching {
  maxEvents: number;
  maxBytes: number;
  maxWaitMs: number;
}

export const DEFAULT_BATCHING: DestinationBatching = { maxEvents: 500, maxBytes: 1_000_000, maxWaitMs: 2_000 };

export interface DestinationStats {
  sentEvents: number;
  sentBytes: number;
  failedBatches: number;
  deadLetterEvents: number;
  droppedEvents: number;
  /** Events waiting in this node's buffer. */
  queued: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

export interface ArchiveSummary {
  files: number;
  events: number;
  bytes: number;
  rawBytes: number;
  oldest: string | null;
  newest: string | null;
  /** Where the files go ("data/archives/prod-logs", "s3://bucket/prefix", "memory"). */
  location: string;
}

/** active: sending; pending: not loaded yet on this node; failed: could not start (see statusMessage). */
export type DestinationStatus = 'active' | 'pending' | 'failed' | 'disabled';

export interface DestinationInfo {
  id: string;
  name: string;
  kind: DestinationKind;
  type: DestinationType;
  signal: PipelineSignal;
  query: string;
  includeDropped: boolean;
  enabled: boolean;
  status: DestinationStatus;
  statusMessage: string | null;
  /** Non-secret settings. */
  config: Record<string, unknown>;
  /** Secret settings that are set, masked. */
  secrets: Record<string, string | Record<string, string>>;
  stats: DestinationStats;
  archive?: ArchiveSummary;
  createdAt: string;
  updatedAt: string;
}

export interface DestinationTestResult {
  ok: boolean;
  message: string;
  tookMs: number;
}

export interface ArchiveFileInfo {
  id: string;
  path: string;
  minTs: string;
  maxTs: string;
  events: number;
  bytes: number;
  rawBytes: number;
  createdAt: string;
}

// ---------------------------------------------------------------- rehydration

export const REHYDRATION_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled', 'expired'] as const;
export type RehydrationStatus = (typeof REHYDRATION_STATUSES)[number];

export interface RehydrationInfo {
  id: string;
  name: string;
  destinationId: string | null;
  archiveName: string;
  from: string;
  to: string;
  query: string;
  /** Only events that pipelines or quotas dropped before storage (archived with includeDropped). */
  onlyDropped: boolean;
  maxEvents: number;
  status: RehydrationStatus;
  filesTotal: number;
  filesDone: number;
  /** Events read from archive files. */
  scanned: number;
  /** Events added to the log store. */
  loaded: number;
  /** Matching events that were not loaded: invalid, or excluded by the log pipelines. */
  skipped: number;
  /** Matching events older than the log retention, which would be deleted right away. */
  tooOld: number;
  bytesRead: number;
  capped: boolean;
  error: string | null;
  expiresAt: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  purgedAt: string | null;
  createdByName: string | null;
  /** Logs explorer link showing the rehydrated logs. */
  logsUrl: string;
}

/** What a rehydration would read, from the archive manifest. */
export interface RehydrationEstimate {
  files: number;
  events: number;
  /** Compressed bytes. */
  bytes: number;
  /** The range that would be loaded: `from` is moved up to the log retention limit. */
  from: string;
  to: string;
  /** Whether `from` was moved up. */
  clamped: boolean;
  retentionDays: number;
  /** Oldest time rehydrated logs can have (older ones would be deleted by the log retention right away). */
  oldest: string;
}

// ---------------------------------------------------------------- overview and testing

export interface PipelineCounts {
  in: number;
  out: number;
  dropped: number;
}

export interface PipelinesOverview {
  from: number;
  to: number;
  step: number;
  totals: {
    received: number;
    stored: number;
    dropped: number;
    redacted: number;
    findings: number;
    forwarded: number;
    archived: number;
    errors: number;
  };
  series: {
    received: Point[];
    stored: Point[];
    dropped: Point[];
    /** Events sent to destinations (archives and forwarders). */
    forwarded: Point[];
  };
  bySignal: Record<PipelineSignal, { received: number; stored: number; dropped: number }>;
  pipelines: Record<string, PipelineCounts>;
  processors: Record<string, { matched: number; dropped: number }>;
  destinations: Record<string, { sent: number; failed: number; dropped: number }>;
  quotas: Record<string, { dropped: number }>;
  rules: Record<string, number>;
  warnings: string[];
}

export type TestStepOutcome = 'disabled' | 'nomatch' | 'kept' | 'dropped' | 'changed' | 'unchanged' | 'counted';

export interface PipelineTestStep {
  processorId: string;
  name: string;
  type: ProcessorType;
  outcome: TestStepOutcome;
  detail?: string;
}

export interface PipelineTestChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface PipelineTestEvent {
  index: number;
  /** Whether the pipeline filter matched. */
  matched: boolean;
  dropped: boolean;
  droppedBy: string | null;
  steps: PipelineTestStep[];
  /** Scanner matches; `action` "tag" leaves the value in place, the other actions rewrite it. */
  findings: Array<{ ruleId: string; ruleName: string; action: SdsAction; field: string; count: number }>;
  before: Record<string, unknown>;
  after: Record<string, unknown> | null;
  changes: PipelineTestChange[];
  error?: string;
}

/** What generate_metrics processors would write for the test events (one entry per metric and tag set). */
export interface PipelineTestMetric {
  metric: string;
  measure: 'count' | 'sum' | 'distribution';
  tags: Record<string, string>;
  /** Events counted. */
  count: number;
  /** count: events; sum: the total; distribution: the average. */
  value: number;
}

export interface PipelineTestResult {
  events: PipelineTestEvent[];
  kept: number;
  dropped: number;
  metrics: PipelineTestMetric[];
}

export const PIPELINE_LIMITS = {
  maxPipelines: 100,
  maxProcessors: 50,
  maxQuotas: 200,
  maxRules: 200,
  maxDestinations: 50,
  maxTestEvents: 100,
  maxPatternLength: 1000,
  maxKeywords: 20,
  /** Characters of each string value the scanner reads. */
  maxScanLength: 65_536,
  defaultRehydrationEvents: 100_000,
  maxRehydrationEvents: 2_000_000,
  maxRehydrationDays: 31,
  defaultRehydrationExpiryDays: 3,
  maxRehydrationExpiryDays: 30,
} as const;

/** UTC day key (YYYY-MM-DD) of an epoch-ms time. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Logs explorer link for the logs a rehydration loaded. */
export function rehydratedLogsUrl(id: string, from: string | number, to: string | number): string {
  const ms = (v: string | number) => (typeof v === 'number' ? v : Date.parse(v));
  return `/logs?q=${encodeURIComponent(`rehydrated:${id}`)}&from=${ms(from)}&to=${ms(to)}`;
}
