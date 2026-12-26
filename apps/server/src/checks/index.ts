import { z } from 'zod';
import {
  ANOMALY_ALGORITHMS,
  ANOMALY_DIRECTIONS,
  CHANGE_TYPES,
  COMPARATORS,
  DEFAULT_NO_DATA,
  ERROR_TRIGGERS,
  MAX_EVALUATION_DELAY_SECONDS,
  MAX_MONITOR_QUERIES,
  NO_DATA_ACTIONS,
  SEASONALITIES,
  defaultAggregation,
  effectiveAggregation,
  validateCompositeConfig,
  validateErrorTrackingConfig,
  validateQueryMonitorConfig,
  type ConfigIssue,
  type QueryMonitorConfig,
  type QueryMonitorType,
} from '../shared/monitorquery';
import { MEASURE_AGGS, QUERY_SOURCES, RANGE_REDUCERS } from '../shared/query';
import { isProtocolType } from '../shared/protocols';
import { DNS_RECORD_TYPES, DNS_TRANSPORTS, type CheckOutcome, type MonitorType } from '../shared/types';
import { networkErrorText } from '../lib/outbound';
import { apiCheck } from './api';
import { browserCheck, type ScheduledRun } from './browser';
import { mobileCheck } from './mobile';
import { mobileConfigSchema } from './mobile/schema';
import { httpCheck } from './http';
import { apiConfigSchema, browserConfigSchema } from './synthetics-schema';
import { dnsCheck, pingCheck, tcpCheck, tlsCheck } from './network';
import { buildProtocolSchemas, PROTOCOL_CHECKS } from './protocols';
import { pluginCheckConfigSchema, runPluginCheck } from '../plugins/checks';

const httpUrl = z
  .string()
  .min(1)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Must be an http(s) URL');

const headers = z.record(z.string(), z.string()).optional();

export const assertionSchema = z.object({
  source: z.enum(['status', 'header', 'body', 'json', 'latency']),
  property: z.string().optional(),
  operator: z.enum(['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'not_contains', 'matches', 'exists', 'not_exists']),
  target: z.union([z.string(), z.number()]).optional(),
});

const statusSpec = z
  .string()
  .regex(/^\s*\d{3}(\s*-\s*\d{3})?(\s*,\s*\d{3}(\s*-\s*\d{3})?)*\s*$/, 'Use e.g. "200-299" or "200,301-302"')
  .optional();

// ---- telemetry monitors (shared/monitorquery.ts): shape here, semantic checks in the shared validators

const DAY_SECONDS = 86_400;

const monitorQuerySchema = z.object({
  name: z.string().max(20),
  source: z.enum(QUERY_SOURCES),
  query: z.string().max(4000).default(''),
  groupBy: z.array(z.string().trim().min(1).max(200)).max(4).optional(),
  measure: z.object({ agg: z.enum(MEASURE_AGGS), field: z.string().trim().min(1).max(200).optional() }).optional(),
  entryOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  hidden: z.boolean().optional(),
});

const optionalThreshold = z.number().nullable().optional();

const detectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('threshold') }),
  z.object({
    mode: z.literal('change'),
    compareToSeconds: z.number().int().positive().default(3600),
    changeType: z.enum(CHANGE_TYPES).default('percent'),
  }),
  z.object({
    mode: z.literal('anomaly'),
    algorithm: z.enum(ANOMALY_ALGORITHMS).default('agile'),
    deviations: z.number().min(1).max(6).default(2),
    seasonality: z.enum(SEASONALITIES).default('daily'),
    direction: z.enum(ANOMALY_DIRECTIONS).default('both'),
  }),
  z.object({
    mode: z.literal('forecast'),
    lookbackSeconds: z.number().int().positive().default(DAY_SECONDS),
    horizonSeconds: z.number().int().positive().default(7 * DAY_SECONDS),
  }),
  z.object({
    mode: z.literal('outlier'),
    tolerance: z.number().min(0.5).max(10).default(3),
    percent: z.number().min(0).max(1000).default(10),
  }),
]);

const addIssues = (issues: ConfigIssue[], zctx: z.RefinementCtx) => {
  for (const i of issues) zctx.addIssue({ code: 'custom', path: i.path, message: i.message });
};

const queryMonitorSchema = (type: QueryMonitorType) =>
  z
    .object({
      queries: z.array(monitorQuerySchema).min(1).max(MAX_MONITOR_QUERIES),
      formula: z.string().trim().max(1000).optional(),
      window: z.number().int().positive().default(300),
      aggregation: z.enum(RANGE_REDUCERS).optional(),
      comparator: z.enum(COMPARATORS).default('>'),
      thresholds: z.object({ critical: z.number(), warning: optionalThreshold, criticalRecovery: optionalThreshold, warningRecovery: optionalThreshold }),
      detection: detectionSchema.default({ mode: 'threshold' }),
      evaluationDelaySeconds: z.number().int().min(0).max(MAX_EVALUATION_DELAY_SECONDS).default(0),
      requireFullWindow: z.boolean().default(false),
      noData: z
        .object({ action: z.enum(NO_DATA_ACTIONS).default(DEFAULT_NO_DATA.action), afterSeconds: z.number().int().min(0).max(7 * DAY_SECONDS).default(DEFAULT_NO_DATA.afterSeconds) })
        .default({ ...DEFAULT_NO_DATA }),
      multiAlert: z.boolean().default(false),
      notifyOnWarn: z.boolean().default(false),
      message: z.string().max(10_000).default(''),
    })
    .transform((c) => ({ ...c, aggregation: c.aggregation ? effectiveAggregation({ ...c, aggregation: c.aggregation }) : defaultAggregation(type, c) }))
    .superRefine((c, zctx) => addIssues(validateQueryMonitorConfig(type, c as QueryMonitorConfig), zctx));

export const configSchemas = {
  http: z.object({
    url: httpUrl,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).optional(),
    headers,
    body: z.string().optional(),
    followRedirects: z.boolean().optional(),
    ignoreTls: z.boolean().optional(),
    expectedStatus: statusSpec,
    keyword: z.string().optional(),
    keywordInvert: z.boolean().optional(),
    assertions: z.array(assertionSchema).optional(),
    basicAuth: z.object({ username: z.string(), password: z.string() }).optional(),
    maxRedirects: z.number().int().min(0).max(20).optional(),
    bodyEncoding: z.enum(['json', 'form', 'xml', 'text']).optional(),
    mtls: z
      .object({ cert: z.string().max(20_000), key: z.string().max(20_000), ca: z.string().max(50_000).optional(), passphrase: z.string().max(1024).optional() })
      .refine((m) => m.cert.includes('-----BEGIN') && m.key.includes('-----BEGIN'), 'Client certificate and key must be PEM')
      .optional(),
    proxy: z
      .object({
        url: z
          .string()
          .min(1)
          .refine((v) => {
            try {
              return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(new URL(v).protocol);
            } catch {
              return false;
            }
          }, 'Proxy must be an http://, https:// or socks5:// URL'),
        username: z.string().max(256).optional(),
        password: z.string().max(1024).optional(),
      })
      .optional(),
    oauth2: z
      .object({
        tokenUrl: httpUrl,
        clientId: z.string().min(1).max(1024),
        clientSecret: z.string().max(4096),
        scope: z.string().max(2048).optional(),
        audience: z.string().max(2048).optional(),
        authStyle: z.enum(['body', 'basic']).optional(),
      })
      .optional(),
  }),
  tcp: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    tls: z.boolean().optional(),
  }),
  dns: z
    .object({
      hostname: z.string().min(1),
      recordType: z.enum(DNS_RECORD_TYPES),
      resolver: z.string().optional(),
      expected: z.string().optional(),
      transport: z.enum(DNS_TRANSPORTS).optional(),
      dohUrl: httpUrl.optional(),
      port: z.number().int().min(1).max(65535).optional(),
      dnssec: z.boolean().optional(),
    })
    .refine((c) => c.transport !== 'doh' || Boolean(c.dohUrl), { message: 'DNS-over-HTTPS needs a resolver URL', path: ['dohUrl'] }),
  ping: z.object({
    host: z.string().min(1),
    count: z.number().int().min(1).max(10).optional(),
    maxPacketLossPercent: z.number().min(0).max(100).optional(),
  }),
  tls: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).optional(),
    servername: z.string().optional(),
    minDaysRemaining: z.number().int().min(0).optional(),
    ca: z
      .string()
      .max(50_000)
      .refine((v) => !v.trim() || v.includes('-----BEGIN CERTIFICATE-----'), 'CA certificates must be PEM')
      .optional(),
  }),
  heartbeat: z.object({
    graceSeconds: z.number().int().min(0).optional(),
  }),
  api: apiConfigSchema,
  browser: browserConfigSchema,
  mobile: mobileConfigSchema,
  metric: queryMonitorSchema('metric'),
  log: queryMonitorSchema('log'),
  apm: queryMonitorSchema('apm'),
  event: queryMonitorSchema('event'),
  error_tracking: z
    .object({
      query: z.string().max(4000).default(''),
      trigger: z.enum(ERROR_TRIGGERS).default('new_issue'),
      threshold: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
      window: z.number().int().positive().default(3600),
      message: z.string().max(10_000).default(''),
    })
    .superRefine((c, zctx) => addIssues(validateErrorTrackingConfig(c), zctx)),
  composite: z
    .object({
      monitors: z
        .array(z.object({ ref: z.string().max(5), monitorId: z.string().min(1).max(64) }))
        .min(1)
        .max(26),
      expression: z.string().trim().min(1).max(1000),
      includeWarn: z.boolean().default(false),
      message: z.string().max(10_000).default(''),
    })
    .superRefine((c, zctx) => addIssues(validateCompositeConfig(c), zctx)),
  ...buildProtocolSchemas(assertionSchema),
  plugin: pluginCheckConfigSchema,
} satisfies Record<MonitorType, z.ZodType>;

export function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');
}

export function validateConfig(type: MonitorType, config: unknown): { ok: true; config: Record<string, unknown> } | { ok: false; error: string } {
  const schema = configSchemas[type];
  if (!schema) return { ok: false, error: `Unknown monitor type ${type}` };
  const parsed = schema.safeParse(config ?? {});
  if (!parsed.success) return { ok: false, error: formatZodError(parsed.error) };
  return { ok: true, config: parsed.data as Record<string, unknown> };
}

/** Options of one scheduled or preview run (see `ScheduledRun`). */
export type RunContext = ScheduledRun;

export interface RunOutcome extends CheckOutcome {
  artifactBase64?: string;
}

/** Executes one check. Never throws: failures become `down` outcomes. */
export async function runCheck(type: MonitorType, config: Record<string, unknown>, ctx: RunContext): Promise<RunOutcome> {
  const started = Date.now();
  try {
    if (isProtocolType(type)) return await PROTOCOL_CHECKS[type](config, ctx);
    switch (type) {
      case 'http':
        return await httpCheck(config as never, ctx);
      case 'tcp':
        return await tcpCheck(config as never, ctx);
      case 'dns':
        return await dnsCheck(config as never, ctx);
      case 'ping':
        return await pingCheck(config as never, ctx);
      case 'tls':
        return await tlsCheck(config as never, ctx);
      case 'api':
        return await apiCheck(config as never, ctx);
      case 'browser':
        return await browserCheck(config as never, ctx);
      case 'mobile':
        return await mobileCheck(config as never, ctx);
      case 'heartbeat':
        return { status: 'up', latencyMs: 0, message: 'Heartbeat monitors are passive' };
      case 'plugin':
        return await runPluginCheck(config, ctx);
      case 'metric':
      case 'log':
      case 'apm':
      case 'event':
      case 'error_tracking':
      case 'composite':
        return { status: 'down', latencyMs: 0, message: 'Telemetry monitors are evaluated by the query engine, not by probes' };
    }
  } catch (err) {
    return { status: 'down', latencyMs: Date.now() - started, message: networkErrorText(err as Error) || 'Check failed' };
  }
}
