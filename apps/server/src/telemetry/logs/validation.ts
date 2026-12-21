// Request validation for the logs API: processors and pipelines (checked by compiling them, so the
// API rejects exactly what the pipeline runtime could not run), queries and saved views.
import { z } from 'zod';
import { LOG_AGGREGATIONS, LOG_LIMITS, REDACT_PRESETS, type LogProcessor } from '../../shared/logs';
import { MAX_SEARCH_LENGTH } from '../../shared/search';
import { compileProcessor, compileQuery, ProcessorConfigError } from './processors';

const zQuery = z.string().max(MAX_SEARCH_LENGTH, `Queries are limited to ${MAX_SEARCH_LENGTH} characters`);
const zPath = z.string().trim().min(1).max(200);
const zSources = z.array(zPath).min(1).max(20);
const zName = z.string().trim().max(100);

const common = {
  name: zName.optional(),
  enabled: z.boolean().optional(),
  filter: zQuery.optional(),
};

const zProcessorShape = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('grok'),
    ...common,
    source: zPath.optional(),
    rules: z.array(z.string().max(4000)).min(1).max(20),
    patterns: z.record(z.string().max(100), z.string().max(4000)).optional(),
    partial: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('regex'),
    ...common,
    source: zPath.optional(),
    pattern: z.string().min(1).max(4000),
    caseInsensitive: z.boolean().optional(),
    target: zPath.optional(),
  }),
  z.object({ type: z.literal('json'), ...common, source: zPath.optional(), target: zPath.optional(), override: z.boolean().optional() }),
  z.object({
    type: z.literal('kv'),
    ...common,
    source: zPath.optional(),
    target: zPath.optional(),
    kvSeparator: z.string().min(1).max(5).optional(),
    pairSeparator: z.string().max(5).optional(),
    quotes: z.string().max(4).optional(),
    convertNumbers: z.boolean().optional(),
    override: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('remap'),
    ...common,
    sources: zSources,
    sourceType: z.enum(['attribute', 'tag']).optional(),
    target: zPath,
    targetType: z.enum(['attribute', 'tag']).optional(),
    preserveSource: z.boolean().optional(),
    overrideOnConflict: z.boolean().optional(),
    targetFormat: z.enum(['auto', 'string', 'integer', 'double']).optional(),
  }),
  z.object({ type: z.literal('status_remapper'), ...common, sources: zSources }),
  z.object({ type: z.literal('service_remapper'), ...common, sources: zSources }),
  z.object({ type: z.literal('message_remapper'), ...common, sources: zSources }),
  z.object({
    type: z.literal('date_remapper'),
    ...common,
    sources: zSources,
    format: z.enum(['auto', 'epoch_s', 'epoch_ms', 'epoch_us', 'epoch_ns']).optional(),
  }),
  z.object({ type: z.literal('trace_id_remapper'), ...common, sources: z.array(zPath).max(20), spanSources: z.array(zPath).max(20).optional() }),
  z.object({
    type: z.literal('category'),
    ...common,
    target: zPath,
    rules: z.array(z.object({ query: zQuery, value: z.string().max(1000) })).min(1).max(100),
  }),
  z.object({ type: z.literal('string_builder'), ...common, target: zPath, template: z.string().min(1).max(4000), replaceMissing: z.boolean().optional() }),
  z.object({ type: z.literal('arithmetic'), ...common, target: zPath, expression: z.string().min(1).max(1000), replaceMissing: z.boolean().optional() }),
  z.object({
    type: z.literal('lookup'),
    ...common,
    source: zPath,
    target: zPath,
    table: z
      .record(z.string().max(1000), z.string().max(1000))
      .refine((t) => Object.keys(t).length <= 10_000, 'Lookup tables are limited to 10,000 entries'),
    defaultValue: z.string().max(1000).optional(),
    caseInsensitive: z.boolean().optional(),
  }),
  z.object({ type: z.literal('url_parser'), ...common, source: zPath.optional(), target: zPath.optional() }),
  z.object({ type: z.literal('user_agent_parser'), ...common, source: zPath.optional(), target: zPath.optional() }),
  z.object({ type: z.literal('exclusion'), ...common, query: zQuery.optional(), rate: z.number().min(0).max(1).optional() }),
  z.object({
    type: z.literal('redact'),
    ...common,
    presets: z.array(z.enum(REDACT_PRESETS)).max(REDACT_PRESETS.length).optional(),
    patterns: z.array(z.string().min(1).max(1000)).max(20).optional(),
    replacement: z.string().max(100).optional(),
    sources: z.array(zPath).max(50).optional(),
  }),
  z.object({
    type: z.literal('add_tag'),
    ...common,
    tags: z.record(z.string().trim().min(1).max(200), z.string().max(1000)).refine((t) => Object.keys(t).length <= 100, 'At most 100 tags'),
    override: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('set_attribute'),
    ...common,
    attributes: z
      .record(z.string().trim().min(1).max(200), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]))
      .refine((t) => Object.keys(t).length <= 100, 'At most 100 attributes'),
    override: z.boolean().optional(),
  }),
]);

// The schema and the shared LogProcessor type must describe the same thing.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameShape: Same<z.infer<typeof zProcessorShape>, LogProcessor> = true;
void sameShape;

/** A processor config; semantic problems (bad regex, unknown grok pattern, invalid query…) are reported too. */
export const zLogProcessor = zProcessorShape.superRefine((p, ctx) => {
  try {
    compileProcessor(p as LogProcessor, 0);
  } catch (err) {
    if (!(err instanceof ProcessorConfigError)) throw err;
    ctx.addIssue({ code: 'custom', message: err.message });
  }
});

const zFilter = zQuery.superRefine((q, ctx) => {
  try {
    compileQuery(q);
  } catch (err) {
    if (!(err instanceof ProcessorConfigError)) throw err;
    ctx.addIssue({ code: 'custom', message: err.message });
  }
});

export const zProcessors = z.array(zLogProcessor).max(50, 'A pipeline has at most 50 processors');

export const zPipelineCreate = z.object({
  name: zName.min(1, 'Name is required'),
  filter: zFilter.default(''),
  enabled: z.boolean().default(true),
  processors: zProcessors.default([]),
});

export const zPipelinePatch = z.object({
  name: zName.min(1, 'Name is required').optional(),
  filter: zFilter.optional(),
  enabled: z.boolean().optional(),
  processors: zProcessors.optional(),
});

export const zReorder = z.object({ ids: z.array(z.string().uuid()).max(1000) });

// ------------------------------------------------------------------------------------- queries

const zMs = z.coerce.number().refine(Number.isFinite, 'Expected a timestamp in milliseconds');
const zOptionalQuery = zQuery.optional().nullable();

export const zSearchRequest = z.object({
  query: zOptionalQuery,
  from: zMs,
  to: zMs,
  limit: z.coerce.number().optional(),
  cursor: z.string().max(200).optional().nullable(),
  sort: z.enum(['desc', 'asc']).optional(),
});

export const zHistogramRequest = z.object({
  query: zOptionalQuery,
  from: zMs,
  to: zMs,
  step: z.coerce.number().positive().optional().nullable(),
});

export const zFacetsRequest = z.object({
  query: zOptionalQuery,
  from: zMs,
  to: zMs,
  facets: z.array(z.string().trim().min(1).max(200)).max(30).optional(),
  limit: z.coerce.number().optional(),
});

export const zFieldsRequest = z.object({ from: zMs, to: zMs, query: zOptionalQuery });

export const zPatternsRequest = z.object({
  query: zOptionalQuery,
  from: zMs,
  to: zMs,
  limit: z.coerce.number().optional(),
});

export const zAggregateRequest = z
  .object({
    query: zOptionalQuery,
    from: zMs,
    to: zMs,
    step: z.coerce.number().positive().optional().nullable(),
    groupBy: z.array(z.string().trim().min(1).max(200)).max(3).optional(),
    measure: z.object({ agg: z.enum(LOG_AGGREGATIONS), field: z.string().trim().max(200).optional() }).optional(),
    limit: z.coerce.number().optional(),
  })
  .refine((r) => !r.measure || r.measure.agg === 'count' || !!r.measure.field, {
    message: 'Choose a field to aggregate',
    path: ['measure', 'field'],
  });

export const zContextQuery = z.object({
  before: z.coerce.number().optional(),
  after: z.coerce.number().optional(),
});

export const zTailQuery = z.object({ query: zOptionalQuery });

const zNullableName = z.string().max(255).nullable().optional();

export const zSampleLog = z.object({
  message: z.string().max(LOG_LIMITS.maxMessageLength),
  status: z.string().max(50).optional(),
  service: zNullableName,
  host: zNullableName,
  source: zNullableName,
  env: zNullableName,
  attributes: z.record(z.string(), z.unknown()).optional(),
  tags: z.record(z.string(), z.string()).optional(),
  timestamp: z.union([z.number(), z.string().max(64)]).optional(),
  traceId: z.string().max(64).nullable().optional(),
  spanId: z.string().max(64).nullable().optional(),
});

export const zPreviewRequest = z.object({
  // Only the shape is checked: a processor with a semantic problem (bad regex…) still previews, and
  // its error shows on every log it would run on, next to the output of the other processors.
  pipeline: z.object({ name: z.string().max(100).optional(), filter: zFilter.optional(), processors: z.array(zProcessorShape).max(50) }),
  logs: z.array(zSampleLog).max(50).optional(),
  query: zOptionalQuery,
  from: zMs.optional(),
  to: zMs.optional(),
  limit: z.coerce.number().optional(),
});

// ------------------------------------------------------------------------------------- views

const zColumns = z.array(z.string().trim().min(1).max(200)).max(20);
const zTimeRange = z
  .string()
  .trim()
  .regex(/^\d{1,4}[mhdw]$/, 'Use a relative range such as 15m, 1h, 7d')
  .nullable();

export const zViewCreate = z.object({
  name: zName.min(1, 'Name is required'),
  query: zFilter.default(''),
  columns: zColumns.default([]),
  timeRange: zTimeRange.optional().default(null),
});

export const zViewPatch = z.object({
  name: zName.min(1, 'Name is required').optional(),
  query: zFilter.optional(),
  columns: zColumns.optional(),
  timeRange: zTimeRange.optional(),
});
