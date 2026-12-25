// Destination settings: one schema per type (validated on save, defaults filled in), plus secret
// handling (sealed at rest with the instance secret, masked in responses, kept when the mask is sent back).
import { z } from 'zod';
import { formatZodError } from '../../../checks';
import { SECRET_MASK } from '../../../shared/intake';
import { DATADOG_SITES, DEFAULT_BATCHING, DESTINATION_INFO, type DestinationBatching, type DestinationType } from '../../../shared/pipelines';
import { openValue, sealValue } from '../../intake/secrets';

export class DestinationConfigError extends Error {}

const httpUrl = z
  .string()
  .trim()
  .min(1, 'is required')
  .max(2000)
  .superRefine((v, zctx) => {
    let url: URL;
    try {
      url = new URL(v);
    } catch {
      zctx.addIssue({ code: 'custom', message: 'must be a URL' });
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') zctx.addIssue({ code: 'custom', message: 'must be an http:// or https:// URL' });
    if (url.username || url.password) zctx.addIssue({ code: 'custom', message: 'must not contain credentials; use the authentication settings' });
  });

const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

const optUrl = z
  .union([httpUrl, z.literal('')])
  .optional()
  .transform((v) => v || undefined);

/** A relative path below the archive root: letters, digits and . _ - = / only, no "." or ".." segments. */
const relPath = (what: string) =>
  z
    .string()
    .trim()
    .max(200)
    .transform((v) => v.replace(/\/+$/, '').replace(/\/{2,}/g, '/'))
    .refine((v) => /^[A-Za-z0-9._\-=/]*$/.test(v), `${what} may only contain letters, digits and . _ - = /`)
    .refine((v) => !v.startsWith('/'), `${what} must be relative`)
    .refine((v) => !v.split('/').some((s) => s === '.' || s === '..'), `${what} must not contain . or .. segments`);

const batching = z
  .object({
    maxEvents: z.number().int().min(1).max(100_000).default(DEFAULT_BATCHING.maxEvents),
    maxBytes: z.number().int().min(1_000).max(20_000_000).default(DEFAULT_BATCHING.maxBytes),
    maxWaitMs: z.number().int().min(50).max(300_000).default(DEFAULT_BATCHING.maxWaitMs),
  })
  .prefault({});

const buffer = z
  .object({
    maxEvents: z.number().int().min(100).max(1_000_000).default(10_000),
    /** drop_newest: new events are dropped (and counted) while full; block: ingestion waits up to 5 s for room. */
    whenFull: z.enum(['drop_newest', 'block']).default('drop_newest'),
  })
  .prefault({});

export type BufferSettings = z.output<typeof buffer>;

const common = { batching, buffer, maxRetries: z.number().int().min(0).max(20).default(6) };

const archiveCommon = {
  prefix: relPath('The prefix').default(''),
  /** A file is written at least this often while events arrive. */
  flushIntervalSeconds: z.number().int().min(1).max(3600).default(60),
  /** Uncompressed size at which a file is written early. */
  maxFileBytes: z.number().int().min(16_384).max(200_000_000).default(5_000_000),
  buffer,
  maxRetries: z.number().int().min(0).max(20).default(8),
};

const compression = z.enum(['none', 'gzip']);

export const DESTINATION_CONFIG = {
  local: z.object({
    directory: relPath('The directory')
      .default('logs')
      .refine((v) => v.length > 0, 'The directory is required'),
    ...archiveCommon,
  }),
  s3: z.object({
    bucket: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be a valid bucket name (3-63 lowercase letters, digits, dots and hyphens)'),
    region: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{2,32}$/, 'must be a region such as us-east-1')
      .default('us-east-1'),
    /** S3-compatible endpoint (MinIO, R2, Wasabi…). Custom endpoints always use path-style URLs. */
    endpoint: optUrl,
    /** Use path-style URLs for AWS (bucket in the path rather than the host name). */
    forcePathStyle: z.boolean().default(false),
    storageClass: z
      .enum(['STANDARD', 'STANDARD_IA', 'ONEZONE_IA', 'INTELLIGENT_TIERING', 'GLACIER_IR', 'GLACIER', 'DEEP_ARCHIVE'])
      .optional(),
    ...archiveCommon,
  }),
  http: z.object({
    url: httpUrl,
    method: z.enum(['POST', 'PUT']).default('POST'),
    compression: compression.default('none'),
    ...common,
  }),
  splunk_hec: z.object({
    url: httpUrl,
    index: optText(200),
    sourcetype: optText(200),
    source: optText(200),
    ...common,
  }),
  elasticsearch: z.object({
    url: httpUrl,
    /** Index name; %Y, %m and %d are replaced by the event's UTC date. */
    index: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[a-z0-9%][a-z0-9%._\-+]*$/, 'must be a lowercase index name (%Y, %m and %d are replaced by the date)')
      .default('opsvorn-%Y.%m.%d'),
    auth: z.enum(['none', 'basic', 'api_key']).default('none'),
    username: optText(200),
    /** Ingest pipeline to run (?pipeline=). */
    pipeline: optText(200),
    ...common,
  }),
  datadog: z.object({
    site: z.enum(DATADOG_SITES).default('datadoghq.com'),
    /** Overrides the intake URL (a proxy, or a test endpoint). */
    url: optUrl,
    compression: compression.default('gzip'),
    ...common,
  }),
  syslog: z.object({
    host: z
      .string()
      .trim()
      .min(1, 'is required')
      .max(255)
      .regex(/^[A-Za-z0-9.:_\-[\]]+$/, 'must be a host name or IP address'),
    port: z.number().int().min(1).max(65_535).default(514),
    protocol: z.enum(['tcp', 'udp', 'tls']).default('tcp'),
    /** Stream framing (RFC 6587): octet counting, or a newline after each message. */
    framing: z.enum(['octet', 'newline']).default('octet'),
    /** Facility (0-23); 16 is local0. */
    facility: z.number().int().min(0).max(23).default(16),
    appName: optText(48),
    tlsVerify: z.boolean().default(true),
    ...common,
  }),
  otlp: z.object({
    endpoint: httpUrl,
    compression: compression.default('none'),
    ...common,
  }),
} satisfies Record<DestinationType, z.ZodType>;

export type DestinationConfigs = { [K in DestinationType]: z.output<(typeof DESTINATION_CONFIG)[K]> };
export type ArchiveConfig = DestinationConfigs['local'] | DestinationConfigs['s3'];

export function parseDestinationConfig(
  type: DestinationType,
  raw: unknown,
): { ok: true; config: Record<string, unknown> } | { ok: false; error: string } {
  const schema = DESTINATION_CONFIG[type];
  if (!schema) return { ok: false, error: `Unknown destination type ${type}` };
  const res = schema.safeParse(raw ?? {});
  if (!res.success) return { ok: false, error: formatZodError(res.error) };
  return { ok: true, config: res.data as Record<string, unknown> };
}

/** Parses a saved config (throws DestinationConfigError when it is no longer valid). */
export function loadDestinationConfig<T extends DestinationType>(type: T, raw: unknown): DestinationConfigs[T] {
  const res = parseDestinationConfig(type, raw);
  if (!res.ok) throw new DestinationConfigError(res.error);
  return res.config as DestinationConfigs[T];
}

/** Batch limits, with each destination's own caps applied. */
export function batchingOf(type: DestinationType, config: Record<string, unknown>): DestinationBatching {
  if (type === 'local' || type === 's3') {
    const c = config as ArchiveConfig;
    // Archives batch one file at a time: sized by maxFileBytes, written at least every flush interval.
    return { maxEvents: 1_000_000, maxBytes: c.maxFileBytes, maxWaitMs: c.flushIntervalSeconds * 1000 };
  }
  const b = (config as { batching: DestinationBatching }).batching ?? DEFAULT_BATCHING;
  if (type === 'datadog') return { maxEvents: Math.min(b.maxEvents, 1000), maxBytes: Math.min(b.maxBytes, 4_500_000), maxWaitMs: b.maxWaitMs };
  if (type === 'syslog') return { ...b, maxBytes: Math.min(b.maxBytes, 4_000_000) };
  return b;
}

export const bufferOf = (config: Record<string, unknown>): BufferSettings =>
  (config as { buffer?: BufferSettings }).buffer ?? { maxEvents: 10_000, whenFull: 'drop_newest' };

export const retriesOf = (config: Record<string, unknown>): number => {
  const n = (config as { maxRetries?: number }).maxRetries;
  return typeof n === 'number' ? n : 6;
};

// ---------------------------------------------------------------- secrets

export interface OpenSecrets {
  token?: string;
  password?: string;
  apiKey?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  headers?: Record<string, string>;
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'content-encoding', 'transfer-encoding', 'connection']);

function checkValue(name: string, value: string): void {
  if (/[\r\n\0]/.test(value)) throw new DestinationConfigError(`${name} must not contain line breaks`);
  if (value.length > 8192) throw new DestinationConfigError(`${name} is too long`);
}

function openHeaderBlob(secret: string, stored: string | undefined): Record<string, string> {
  if (!stored) return {};
  try {
    const parsed = JSON.parse(openValue(secret, stored)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch (err) {
    if (err instanceof SyntaxError) return {};
    throw err;
  }
}

/**
 * Stored (sealed) secrets after an update. Only the type's secret names are accepted. A value equal
 * to the mask keeps the stored value, '' or null clears it, anything else replaces it. `headers` is
 * a name → value map sealed as one value (masked values are kept per header).
 */
export function storeSecrets(
  secret: string,
  type: DestinationType,
  input: Record<string, unknown> | undefined,
  previous: Record<string, string> = {},
): Record<string, string> {
  const allowed = new Set(DESTINATION_INFO[type].secrets);
  const out: Record<string, string> = {};
  for (const name of allowed) if (previous[name]) out[name] = previous[name]!;
  if (!input) return out;
  for (const [name, value] of Object.entries(input)) {
    if (!allowed.has(name)) throw new DestinationConfigError(`Unknown secret setting ${name} for ${DESTINATION_INFO[type].label}`);
    if (value === undefined) continue;
    if (value === null || value === '') {
      delete out[name];
      continue;
    }
    if (name === 'headers') {
      if (typeof value !== 'object' || Array.isArray(value)) throw new DestinationConfigError('headers must be an object of header names and values');
      const before = openHeaderBlob(secret, previous.headers);
      const next: Record<string, string> = {};
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 50) throw new DestinationConfigError('At most 50 headers');
      for (const [header, v] of entries) {
        const key = header.trim();
        if (!HEADER_NAME.test(key)) throw new DestinationConfigError(`Invalid header name ${JSON.stringify(header)}`);
        if (FORBIDDEN_HEADERS.has(key.toLowerCase())) throw new DestinationConfigError(`The ${key} header cannot be set`);
        if (typeof v !== 'string') throw new DestinationConfigError(`The value of header ${key} must be a string`);
        if (v === SECRET_MASK) {
          const kept = Object.entries(before).find(([k]) => k.toLowerCase() === key.toLowerCase());
          if (kept) next[key] = kept[1];
          continue;
        }
        checkValue(`The value of header ${key}`, v);
        next[key] = v;
      }
      if (Object.keys(next).length) out.headers = sealValue(secret, JSON.stringify(next));
      else delete out.headers;
      continue;
    }
    if (typeof value !== 'string') throw new DestinationConfigError(`${name} must be a string`);
    if (value === SECRET_MASK) continue;
    checkValue(name, value);
    out[name] = sealValue(secret, value.trim());
  }
  return out;
}

/** Decrypted secrets for sending. Throws HeaderSecretError when the instance secret changed. */
export function openSecrets(secret: string, stored: Record<string, string> | null | undefined): OpenSecrets {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(stored ?? {})) {
    if (name === 'headers') out.headers = openHeaderBlob(secret, value);
    else out[name] = openValue(secret, value);
  }
  return out as OpenSecrets;
}

/** Secrets for API responses: which are set (masked); header names with masked values. */
export function maskSecrets(secret: string, stored: Record<string, string> | null | undefined): Record<string, string | Record<string, string>> {
  const out: Record<string, string | Record<string, string>> = {};
  for (const [name, value] of Object.entries(stored ?? {})) {
    if (name !== 'headers') {
      out[name] = SECRET_MASK;
      continue;
    }
    try {
      out.headers = Object.fromEntries(Object.keys(openHeaderBlob(secret, value)).map((k) => [k, SECRET_MASK]));
    } catch {
      out.headers = {};
    }
  }
  return out;
}

/** Human-readable location of an archive ("data/archives/logs", "s3://bucket/prefix", "logs (in memory)"). */
export function archiveLocation(type: DestinationType, config: Record<string, unknown>, dataDir: string): string {
  const c = config as Partial<ArchiveConfig> & { bucket?: string; endpoint?: string; directory?: string };
  const prefix = c.prefix ? `/${c.prefix}` : '';
  if (type === 's3') return `s3://${c.bucket ?? '?'}${prefix}${c.endpoint ? ` (${new URL(c.endpoint).host})` : ''}`;
  if (dataDir === ':memory:') return `${c.directory ?? 'logs'}${prefix} (in memory)`;
  return `${dataDir.replace(/\/+$/, '')}/archives/${c.directory ?? 'logs'}${prefix}`;
}
