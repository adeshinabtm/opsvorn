// The browser SDK's wire format: one JSON batch per request. The envelope is validated as a whole;
// each event is validated on its own so one malformed event never costs the rest of the batch.
// Unknown fields are ignored (newer SDKs may send more) and long strings are truncated.
import { z } from 'zod';
import { RUM_ERROR_SOURCES, RUM_FRUSTRATIONS, RUM_LIMITS, RUM_RESOURCE_KINDS } from '../../shared/rum';

const MAX_ATTRIBUTE_BYTES = 8192;
const DAY_MS = 86_400_000;

const str = (max: number) => z.string().transform((s) => s.slice(0, max));
const optStr = (max: number) =>
  z
    .string()
    .transform((s) => s.trim().slice(0, max) || undefined)
    .optional();
const ms = z.number().min(0).max(DAY_MS);
const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'invalid id');

/** Free-form attributes: at most 50 keys and 8 KB of JSON, otherwise dropped. */
const attributes = z
  .record(z.string(), z.unknown())
  .transform((v) => {
    const keys = Object.keys(v);
    if (!keys.length) return undefined;
    const out: Record<string, unknown> = {};
    for (const k of keys.slice(0, 50)) out[k.slice(0, 100)] = v[k];
    try {
      return JSON.stringify(out).length <= MAX_ATTRIBUTE_BYTES ? out : undefined;
    } catch {
      return undefined;
    }
  })
  .optional()
  .catch(undefined);

const viewContext = z.object({
  url: str(2000),
  /** Route name set with OpsvornRum.startView(name). */
  name: optStr(200),
  referrer: optStr(2000),
});

const base = {
  ts: z.number().min(0),
  session_id: id,
  view_id: id,
  view: viewContext,
  attributes,
};

const viewEvent = z.object({
  type: z.literal('view'),
  ...base,
  loading_type: z.enum(['initial_load', 'route_change']).optional().catch(undefined),
  active: z.boolean().optional(),
  time_spent: ms.optional(),
  loading_time: ms.optional(),
  lcp: ms.optional(),
  fcp: ms.optional(),
  inp: ms.optional(),
  ttfb: ms.optional(),
  cls: z.number().min(0).max(1000).optional(),
});

const actionEvent = z.object({
  type: z.literal('action'),
  ...base,
  action: z.object({
    type: z.enum(['click', 'custom']),
    name: str(200),
    target: optStr(300),
    frustration: z.array(z.enum(RUM_FRUSTRATIONS)).max(4).optional(),
    /** Clicks folded into one rage click. */
    count: z.number().int().min(1).max(1000).optional(),
    duration: ms.optional(),
  }),
});

const traceId = z.string().regex(/^[0-9a-f]{32}$/).optional().catch(undefined);
const spanId = z.string().regex(/^[0-9a-f]{16}$/).optional().catch(undefined);

const errorEvent = z.object({
  type: z.literal('error'),
  ...base,
  error: z.object({
    message: str(2000),
    type: optStr(200),
    stack: optStr(16_000),
    source: z.enum(RUM_ERROR_SOURCES).optional().catch('source'),
    handling: z.enum(['handled', 'unhandled']).optional().catch(undefined),
    // The failed request, with its trace context when it was traced.
    resource: z
      .object({
        method: optStr(16),
        url: str(2000),
        status: z.number().int().min(0).max(999).optional(),
        trace_id: traceId,
        span_id: spanId,
      })
      .optional(),
  }),
});

const resourceEvent = z.object({
  type: z.literal('resource'),
  ...base,
  resource: z.object({
    type: z.enum(RUM_RESOURCE_KINDS).catch('other'),
    method: optStr(16),
    url: str(2000),
    status: z.number().int().min(0).max(999).optional(),
    duration: ms,
    size: z.number().min(0).max(1e12).optional(),
    trace_id: traceId,
    span_id: spanId,
  }),
});

const longTaskEvent = z.object({
  type: z.literal('long_task'),
  ...base,
  long_task: z.object({ duration: ms }),
});

export const rumEventSchema = z.discriminatedUnion('type', [viewEvent, actionEvent, errorEvent, resourceEvent, longTaskEvent]);
export type RumWireEvent = z.infer<typeof rumEventSchema>;
export type RumWireView = z.infer<typeof viewEvent>;
export type RumWireAction = z.infer<typeof actionEvent>;
export type RumWireError = z.infer<typeof errorEvent>;
export type RumWireResource = z.infer<typeof resourceEvent>;

const user = z
  .object({ id: optStr(200), name: optStr(200), email: optStr(200) })
  .optional()
  .catch(undefined);

export const rumBatchSchema = z.object({
  /** Client clock when the batch was sent (epoch ms), used to correct clock skew. */
  sent_at: z.number().optional().catch(undefined),
  sdk: optStr(32).catch(undefined),
  service: optStr(100).catch(undefined),
  env: optStr(100).catch(undefined),
  version: optStr(100).catch(undefined),
  user,
  context: attributes,
  /** Set when the page runs inside an Opsvorn browser check. */
  synthetic: z.boolean().optional().catch(undefined),
  events: z.array(z.unknown()).max(RUM_LIMITS.batchEvents, `at most ${RUM_LIMITS.batchEvents} events per batch`),
});
export type RumBatch = z.infer<typeof rumBatchSchema>;

export interface ParsedEvents {
  events: RumWireEvent[];
  rejected: number;
  /** The first few validation problems, for the response. */
  errors: string[];
}

export function parseEvents(raw: unknown[]): ParsedEvents {
  const events: RumWireEvent[] = [];
  const errors: string[] = [];
  let rejected = 0;
  raw.forEach((item, i) => {
    const res = rumEventSchema.safeParse(item);
    if (res.success) {
      events.push(res.data);
      return;
    }
    rejected++;
    if (errors.length < 5) {
      const issue = res.error.issues[0];
      errors.push(`events[${i}]${issue?.path.length ? `.${issue.path.join('.')}` : ''}: ${issue?.message ?? 'invalid event'}`);
    }
  });
  return { events, rejected, errors };
}
