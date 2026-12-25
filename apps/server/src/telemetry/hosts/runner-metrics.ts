// POST /api/v1/runner/metrics: host metrics from the Opsvorn agent inside a private-location runner.
import { z } from 'zod';
import type { Ctx } from '../../engine/context';
import { parse } from '../../api/helpers';
import { badRequest } from '../../lib/util';
import { METRIC_LIMITS } from '../../shared/metrics';
import type { HostMeta } from '../../shared/infrastructure';
import { writeMetrics } from '../metrics/store';
import type { MetricSample, WriteResult } from '../types';
import { cleanMeta, recordHosts } from './store';

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
export const MAX_RUNNER_SAMPLES = 1000;
const MAX_PAST_MS = 60 * 60_000;
const MAX_FUTURE_MS = 10 * 60_000;

const tagsSchema = z
  .record(z.string().min(1).max(METRIC_LIMITS.tagKeyLength), z.string().max(METRIC_LIMITS.tagValueLength))
  .refine((t) => Object.keys(t).length <= METRIC_LIMITS.tags, `At most ${METRIC_LIMITS.tags} tags`);

const runnerMetricsSchema = z.object({
  host: z.object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^\u0000-\u001f]+$/, 'Invalid host name'),
    tags: tagsSchema.optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  }),
  samples: z
    .array(
      z.object({
        name: z.string().min(1).max(METRIC_LIMITS.nameLength).regex(NAME_RE, 'Invalid metric name'),
        kind: z.enum(['gauge', 'count', 'rate', 'distribution']),
        timestamp: z.number(),
        value: z.number(),
        tags: tagsSchema.default({}),
        host: z.string().max(255).nullish(),
        unit: z.string().max(50).nullish(),
        description: z.string().max(1000).nullish(),
      }),
    )
    .max(MAX_RUNNER_SAMPLES),
});

/** Validates and stores a runner's host metrics; the host is recorded as an 'opsvorn-agent' host. */
export async function ingestRunnerMetrics(ctx: Ctx, location: { id: string; name: string } | null, body: unknown, now = Date.now()): Promise<WriteResult> {
  const payload = parse(runnerMetricsSchema, body);
  const host = payload.host.name;
  for (const [i, s] of payload.samples.entries()) {
    if (s.timestamp < now - MAX_PAST_MS || s.timestamp > now + MAX_FUTURE_MS) {
      throw badRequest(`samples[${i}].timestamp is outside the accepted window (1 hour past, 10 minutes ahead); check the runner's clock`);
    }
  }
  const sourceTags: Record<string, string> = location ? { location: location.name } : { opsvorn_agent: 'true' };
  const tags = { ...(payload.host.tags ?? {}), ...sourceTags };
  const samples: MetricSample[] = payload.samples.map((s) => ({
    name: s.name,
    kind: s.kind,
    timestamp: s.timestamp,
    value: s.value,
    tags: { ...s.tags, ...sourceTags },
    host,
    unit: s.unit ?? null,
    description: s.description ?? null,
  }));
  const res: WriteResult = samples.length ? await writeMetrics(ctx, samples) : { accepted: 0, rejected: 0 };
  await recordHosts(
    ctx,
    [{ name: host, source: 'opsvorn-agent', agent: true, tags, meta: { ...cleanMeta(payload.host.meta as HostMeta), ...(location && { locationId: location.id }) } }],
    now,
  );
  return res;
}
