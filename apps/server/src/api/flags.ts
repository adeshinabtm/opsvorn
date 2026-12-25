// Feature flags: the management API under /api/v1/flags, and the public SDK surface at the root:
// OpenFeature Remote Evaluation Protocol (OFREP) endpoints, the config document and its event
// stream for local evaluation, exposure and track() intake, and the browser/Node SDK itself.
import crypto from 'node:crypto';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import {
  approveChange,
  cancelChange,
  createFlag,
  deleteFlag,
  listChanges,
  proposeEnvChange,
  rejectChange,
  setArchived,
  updateFlagSettings,
  userActor,
} from '../flags/changes';
import { createEnvironment, deleteEnvironment, reorderEnvironments, updateEnvironment } from '../flags/environments';
import { createExperiment, deleteExperiment, experimentResults, experimentRow, getExperiment, listExperiments, setExperimentStatus, updateExperiment } from '../flags/experiments';
import { hygieneReport, listCodeRefs, MAX_CODE_REFS, replaceCodeRefs } from '../flags/hygiene';
import { createSdkKey, deleteSdkKey, listSdkKeys, revokeSdkKey, type SdkKeyRow, updateSdkKey, verifySdkKey } from '../flags/keys';
import { advanceRollout, listRollouts, pauseRolloutById, resumeRollout, rollbackRolloutById, startRollout } from '../flags/rollouts';
import { flagsSdk } from '../flags/sdk';
import { createSegment, deleteSegment, getSegment, listSegments, updateSegment } from '../flags/segments';
import { configOf, envConfigRow, envSnapshot, type EnvSnapshot, getEnvironment, listEnvironments, loadFlag, shortId } from '../flags/store';
import { flagStreams, MAX_STREAMS, openFlagStream } from '../flags/stream';
import { deleteUsageFor, type Exposure, exposureSeries, flagImpact, recordExposures, recordTrackEvents } from '../flags/usage';
import { flagDetail, flagList } from '../flags/views';
import { errorMessage, forbidden, HttpError, notFound, unauthorized } from '../lib/util';
import {
  CHANGE_STATUSES,
  type ChangeStatus,
  CONDITION_OPS,
  type EvalContext,
  type EvalResult,
  evaluateFlag,
  FLAG_TYPES,
  type FlagEnvConfig,
  type FlagVariation,
  LIMITS,
  ROLLOUT_SCALE,
  targetingKeyOf,
  validateEnvConfig,
} from '../shared/flags';
import { originAllowed } from '../telemetry/rum/cors';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { parse, pid, type Routes, zId } from './helpers';

// ------------------------------------------------------------------------------------ schemas

const zKey = z.string().trim().min(1).max(100);
const zVariationKey = z.string().trim().min(1).max(64);
const zEnvKey = z.string().trim().min(1).max(32);
const zMs = z.coerce.number().int().min(0).max(8.64e15);
const zTags = z.array(z.string().trim().max(50)).max(30);
const zComment = z.string().max(2000);
const zIsoTime = z.iso.datetime({ offset: true });

const variationSchema = z.object({
  key: zVariationKey,
  value: z.unknown(),
  name: z.string().trim().max(200).optional(),
  description: z.string().max(1000).optional(),
});

const conditionSchema = z.object({
  attribute: z.string().trim().max(200),
  op: z.enum(CONDITION_OPS),
  values: z.array(z.string().max(LIMITS.matchInputLength)).max(LIMITS.conditionValues),
  negate: z.boolean().optional(),
});

const serveSchema = z.object({
  variation: zVariationKey.optional(),
  rollout: z
    .object({
      bucketBy: z.string().trim().max(200).optional(),
      weights: z.array(z.object({ variation: zVariationKey, weight: z.number().int().min(0).max(ROLLOUT_SCALE) })).max(LIMITS.variations),
    })
    .optional(),
});

const envConfigSchema = z.object({
  enabled: z.boolean(),
  offVariation: zVariationKey,
  fallthrough: serveSchema,
  rules: z
    .array(z.object({ id: z.string().trim().max(64).optional(), name: z.string().trim().max(200).optional(), conditions: z.array(conditionSchema).max(LIMITS.conditions), serve: serveSchema }))
    .max(LIMITS.rules)
    .default([]),
  targets: z
    .array(z.object({ variation: zVariationKey, values: z.array(z.string().max(500)).max(LIMITS.targetValues) }))
    .max(LIMITS.variations)
    .default([]),
  prerequisites: z
    .array(z.object({ flagKey: zKey, variations: z.array(zVariationKey).max(LIMITS.variations) }))
    .max(LIMITS.prerequisites)
    .default([]),
});

const guardSchema = z
  .object({
    monitorIds: z.array(zId).max(50),
    sloIds: z.array(zId).max(50),
    action: z.enum(['pause', 'rollback']),
    channelIds: z.array(zId).max(20),
    page: z.boolean(),
    errorRateDelta: z.number().min(0.1).max(100).nullable(),
    minSamples: z.number().int().min(1).max(1_000_000),
  })
  .partial();

const flagFields = {
  name: z.string().trim().max(200),
  description: z.string().max(4000),
  tags: zTags,
  ownerId: zId.nullable(),
  temporary: z.boolean(),
  clientSide: z.boolean(),
  serviceId: zId.nullable(),
  guard: guardSchema,
  variations: z.array(variationSchema).min(1).max(LIMITS.variations),
  defaultOnVariation: zVariationKey,
  defaultOffVariation: zVariationKey,
};

const createFlagBody = z.object({
  ...flagFields,
  key: zKey,
  type: z.enum(FLAG_TYPES).default('boolean'),
  name: flagFields.name.default(''),
  description: flagFields.description.default(''),
  tags: zTags.default([]),
  ownerId: flagFields.ownerId.optional(),
  temporary: flagFields.temporary.default(true),
  clientSide: flagFields.clientSide.default(false),
  serviceId: flagFields.serviceId.default(null),
  guard: guardSchema.optional(),
  variations: flagFields.variations.optional(),
  defaultOnVariation: zVariationKey.optional(),
  defaultOffVariation: zVariationKey.optional(),
});

const settingsBody = z.object(flagFields).partial();

const envChangeBody = z.object({
  config: envConfigSchema,
  baseVersion: z.number().int().min(0).optional(),
  comment: zComment.optional(),
  scheduleAt: zIsoTime.nullable().optional(),
});

const toggleBody = z.object({ enabled: z.boolean(), comment: zComment.optional(), scheduleAt: zIsoTime.nullable().optional() });

const evaluateBody = z.object({ env: zEnvKey, context: z.record(z.string(), z.unknown()).default({}) });
/** The simulator can try unsaved targeting: `config` replaces the flag's saved config for this one evaluation. */
const simulateBody = evaluateBody.extend({ config: envConfigSchema.optional() });

const segmentRuleSchema = z.object({ id: z.string().trim().max(64).optional(), conditions: z.array(conditionSchema).max(LIMITS.conditions) });
const segmentFields = {
  name: z.string().trim().max(200),
  description: z.string().max(4000),
  included: z.array(z.string().max(500)).max(LIMITS.segmentValues),
  excluded: z.array(z.string().max(500)).max(LIMITS.segmentValues),
  rules: z.array(segmentRuleSchema).max(LIMITS.rules),
  tags: zTags,
};
const createSegmentBody = z.object({
  key: zKey,
  name: segmentFields.name.default(''),
  description: segmentFields.description.default(''),
  included: segmentFields.included.default([]),
  excluded: segmentFields.excluded.default([]),
  rules: segmentFields.rules.default([]),
  tags: segmentFields.tags.default([]),
});
const updateSegmentBody = z.object({ ...segmentFields, baseVersion: z.number().int().min(1) }).partial();

const metricSchema = z.object({
  id: z.string().trim().max(64).optional(),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['conversion', 'mean']),
  source: z.enum(['spans', 'events']),
  query: z.string().max(4000).default(''),
  unitField: z.string().trim().max(200).default(''),
  valueField: z.string().trim().max(200).optional(),
  higherIsBetter: z.boolean().default(true),
});
const experimentFields = {
  name: z.string().trim().min(1).max(200),
  hypothesis: z.string().max(4000),
  envKey: zEnvKey,
  controlVariation: zVariationKey,
  variations: z.array(zVariationKey).min(2).max(LIMITS.variations),
  metrics: z.array(metricSchema).min(1).max(10),
  confidence: z.number().min(0.8).max(0.999),
};
const createExperimentBody = z.object({
  ...experimentFields,
  flagKey: zKey,
  hypothesis: experimentFields.hypothesis.default(''),
  confidence: experimentFields.confidence.default(0.95),
});
const updateExperimentBody = z.object({ ...experimentFields, decision: z.string().max(2000).nullable() }).partial();

const rolloutBody = z.object({
  envKey: zEnvKey,
  ruleId: z.string().trim().max(64).nullable().default(null),
  variation: zVariationKey,
  baseline: zVariationKey.optional(),
  steps: z
    .array(z.object({ percent: z.number().min(0.001).max(100), minutes: z.number().int().min(0).max(10_080) }))
    .min(1)
    .max(10)
    .optional(),
  bucketBy: z.string().trim().max(200).optional(),
  comment: zComment.optional(),
});

const reasonBody = z.object({ reason: zComment.default('') });
const reviewBody = z.object({ comment: zComment.default('') });

const environmentBody = z.object({
  key: zEnvKey,
  name: z.string().trim().min(1).max(100),
  color: z.string().trim().max(7).optional(),
  requireApproval: z.boolean().optional(),
  production: z.boolean().optional(),
  copyFrom: zEnvKey.nullable().optional(),
});
const environmentPatch = z
  .object({
    name: z.string().trim().min(1).max(100),
    color: z.string().trim().max(7),
    requireApproval: z.boolean(),
    production: z.boolean(),
    position: z.number().int().min(0).max(1000),
  })
  .partial();

const sdkKeyBody = z.object({
  name: z.string().trim().max(100).default(''),
  envKey: zEnvKey,
  kind: z.enum(['server', 'client']),
  allowedOrigins: z.array(z.string().max(300)).max(50).default([]),
});
const sdkKeyPatch = z.object({ name: z.string().trim().max(100), allowedOrigins: z.array(z.string().max(300)).max(50) }).partial();

const codeRefsBody = z.object({
  repository: z.string().trim().min(1).max(300),
  branch: z.string().trim().min(1).max(300).default('main'),
  commit: z.string().trim().max(100).nullable().default(null),
  refs: z
    .array(
      z.object({
        flagKey: z.string().max(100),
        path: z.string().max(1000),
        line: z.number().int().min(1).max(10_000_000),
        snippet: z.string().max(2000).optional(),
      }),
    )
    .max(MAX_CODE_REFS),
});

const keyParams = z.object({ key: zKey });
const envKeyParams = z.object({ key: zEnvKey });
const envParams = z.object({ key: zKey, env: zEnvKey });
const zBool = z.enum(['0', '1', 'true', 'false']).optional();
const truthy = (v: string | undefined) => v === '1' || v === 'true';

const DAY = 86_400_000;

/** A time range from ?from=&to= (epoch ms), defaulting to the last `def` ms and capped at `max`. */
function rangeOf(query: unknown, def: number, max: number): { from: number; to: number } {
  const q = parse(z.object({ from: zMs.optional(), to: zMs.optional() }), query);
  const to = q.to ?? Date.now();
  const from = Math.max(q.from ?? to - def, to - max);
  if (from >= to) throw new HttpError(400, '"from" must be before "to"');
  return { from, to };
}

function variationsOf(list: z.infer<typeof variationSchema>[]): FlagVariation[] {
  return list.map((v) => {
    if (v.value === undefined) throw new HttpError(400, `Variation "${v.key}" needs a value`);
    return { key: v.key, value: v.value, ...(v.name ? { name: v.name } : {}), ...(v.description ? { description: v.description } : {}) };
  });
}

/** New rules and metrics arrive without an id. */
const withIds = <T extends { id?: string }>(list: T[]): Array<T & { id: string }> => list.map((r) => ({ ...r, id: r.id || shortId() }));

const scheduleOf = (v: string | null | undefined) => (v ? new Date(v) : null);

// ------------------------------------------------------------------------------ /api/v1 routes

/**
 * Management API. Viewers read; responders change flags, segments, rollouts and experiments;
 * admins manage environments and SDK keys and delete flags for good.
 */
export const flagRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const actorOf = (req: FastifyRequest) => userActor(req.user!);
  const flagOf = (req: FastifyRequest) => loadFlag(ctx.db, parse(keyParams, req.params).key);

  // Environments.
  app.get('/flags/environments', viewer, async () => listEnvironments(ctx));
  app.post('/flags/environments', admin, async (req, reply) => reply.code(201).send(await createEnvironment(ctx, parse(environmentBody, req.body), actorOf(req))));
  app.put('/flags/environments/order', admin, async (req) => reorderEnvironments(ctx, parse(z.object({ keys: z.array(zEnvKey).max(100) }), req.body).keys, actorOf(req)));
  app.patch('/flags/environments/:key', admin, async (req) => updateEnvironment(ctx, parse(envKeyParams, req.params).key, parse(environmentPatch, req.body), actorOf(req)));
  app.delete('/flags/environments/:key', admin, async (req, reply) => {
    await deleteEnvironment(ctx, parse(envKeyParams, req.params).key, actorOf(req));
    return reply.code(204).send();
  });

  // SDK keys. The key itself is only returned at creation.
  app.get('/flags/sdk-keys', admin, async () => listSdkKeys(ctx));
  app.post('/flags/sdk-keys', admin, async (req, reply) => reply.code(201).send(await createSdkKey(ctx, parse(sdkKeyBody, req.body), actorOf(req))));
  app.patch('/flags/sdk-keys/:id', admin, async (req) => updateSdkKey(ctx, pid(req), parse(sdkKeyPatch, req.body), actorOf(req)));
  app.post('/flags/sdk-keys/:id/revoke', admin, async (req) => revokeSdkKey(ctx, pid(req), actorOf(req)));
  app.delete('/flags/sdk-keys/:id', admin, async (req, reply) => {
    await deleteSdkKey(ctx, pid(req), actorOf(req));
    return reply.code(204).send();
  });

  // Change requests (approvals and schedules) across flags.
  app.get('/flags/changes', viewer, async (req) => {
    const q = parse(
      z.object({
        status: z.string().max(200).optional(),
        env: zEnvKey.optional(),
        flag: zKey.optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: zIsoTime.optional(),
      }),
      req.query,
    );
    const status = q.status
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of status ?? []) if (!(CHANGE_STATUSES as readonly string[]).includes(s)) throw new HttpError(400, `Unknown status "${s}"`);
    return listChanges(ctx, {
      status: status?.length ? (status as ChangeStatus[]) : undefined,
      env: q.env,
      flagKey: q.flag,
      limit: q.limit,
      before: q.before ? new Date(q.before) : undefined,
    });
  });
  app.post('/flags/changes/:id/approve', responder, async (req) => approveChange(ctx, pid(req), actorOf(req), parse(reviewBody, req.body ?? {}).comment));
  app.post('/flags/changes/:id/reject', responder, async (req) => rejectChange(ctx, pid(req), actorOf(req), parse(reviewBody, req.body ?? {}).comment));
  app.post('/flags/changes/:id/cancel', responder, async (req) => cancelChange(ctx, pid(req), actorOf(req)));

  // Progressive rollouts across flags.
  app.get('/flags/rollouts', viewer, async (req) => {
    const q = parse(z.object({ active: zBool, limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    return listRollouts(ctx, { active: truthy(q.active), limit: q.limit });
  });
  app.post('/flags/rollouts/:id/pause', responder, async (req) => pauseRolloutById(ctx, pid(req), actorOf(req), parse(reasonBody, req.body ?? {}).reason));
  app.post('/flags/rollouts/:id/resume', responder, async (req) => resumeRollout(ctx, pid(req), actorOf(req)));
  app.post('/flags/rollouts/:id/rollback', responder, async (req) => rollbackRolloutById(ctx, pid(req), actorOf(req), parse(reasonBody, req.body ?? {}).reason));
  app.post('/flags/rollouts/:id/advance', responder, async (req) => advanceRollout(ctx, pid(req), actorOf(req), false));
  app.post('/flags/rollouts/:id/complete', responder, async (req) => advanceRollout(ctx, pid(req), actorOf(req), true));

  // Segments.
  app.get('/flags/segments', viewer, async () => listSegments(ctx));
  app.post('/flags/segments', responder, async (req, reply) => {
    const b = parse(createSegmentBody, req.body);
    return reply.code(201).send(await createSegment(ctx, { ...b, rules: withIds(b.rules) }, actorOf(req)));
  });
  app.get('/flags/segments/:key', viewer, async (req) => getSegment(ctx, parse(keyParams, req.params).key));
  app.patch('/flags/segments/:key', responder, async (req) => {
    const { rules, ...b } = parse(updateSegmentBody, req.body);
    return updateSegment(ctx, parse(keyParams, req.params).key, { ...b, ...(rules ? { rules: withIds(rules) } : {}) }, actorOf(req));
  });
  app.delete('/flags/segments/:key', responder, async (req, reply) => {
    await deleteSegment(ctx, parse(keyParams, req.params).key, actorOf(req));
    return reply.code(204).send();
  });

  // Experiments.
  app.get('/flags/experiments', viewer, async (req) => {
    const q = parse(z.object({ flag: zKey.optional() }), req.query);
    return listExperiments(ctx, q.flag ? { flagId: (await loadFlag(ctx.db, q.flag)).id } : {});
  });
  app.post('/flags/experiments', responder, async (req, reply) => {
    const { flagKey, metrics, ...b } = parse(createExperimentBody, req.body);
    const flag = await loadFlag(ctx.db, flagKey);
    return reply.code(201).send(await createExperiment(ctx, flag, { ...b, metrics: withIds(metrics) }, actorOf(req)));
  });
  app.get('/flags/experiments/:id', viewer, async (req) => getExperiment(ctx, pid(req)));
  app.patch('/flags/experiments/:id', responder, async (req) => {
    const { metrics, ...b } = parse(updateExperimentBody, req.body);
    const row = await experimentRow(ctx, pid(req));
    return updateExperiment(ctx, row, { ...b, ...(metrics ? { metrics: withIds(metrics) } : {}) }, actorOf(req));
  });
  app.delete('/flags/experiments/:id', responder, async (req, reply) => {
    await deleteExperiment(ctx, await experimentRow(ctx, pid(req)), actorOf(req));
    return reply.code(204).send();
  });
  app.post('/flags/experiments/:id/start', responder, async (req) => setExperimentStatus(ctx, await experimentRow(ctx, pid(req)), 'running', actorOf(req)));
  app.post('/flags/experiments/:id/stop', responder, async (req) => {
    const b = parse(z.object({ decision: z.string().max(2000).nullable().optional() }), req.body ?? {});
    return setExperimentStatus(ctx, await experimentRow(ctx, pid(req)), 'stopped', actorOf(req), b.decision);
  });
  app.get('/flags/experiments/:id/results', viewer, async (req) => experimentResults(ctx, await experimentRow(ctx, pid(req))));

  // Hygiene, and code references uploaded by CI (see docs/feature-flags.md).
  app.get('/flags/hygiene', viewer, async () => hygieneReport(ctx));
  app.post('/flags/code-refs', responder, async (req) => replaceCodeRefs(ctx, parse(codeRefsBody, req.body)));

  // Everything a context gets in an environment.
  app.post('/flags/evaluate', viewer, async (req) => {
    const b = parse(evaluateBody, req.body);
    const snap = await envSnapshot(ctx, b.env);
    if (!snap) throw notFound('Environment');
    return { environment: b.env, revision: snap.revision, results: Object.keys(snap.doc.flags).map((key) => evaluateFlag(snap.doc, key, b.context)) };
  });

  // Flags.
  app.get('/flags', viewer, async (req) => {
    const q = parse(z.object({ archived: zBool }), req.query);
    return flagList(ctx, { includeArchived: truthy(q.archived) });
  });
  app.post('/flags', responder, async (req, reply) => {
    const { variations, ownerId, ...b } = parse(createFlagBody, req.body);
    const list =
      variations ??
      (b.type === 'boolean'
        ? [
            { key: 'on', value: true, name: 'On' },
            { key: 'off', value: false, name: 'Off' },
          ]
        : null);
    if (!list) throw new HttpError(400, `A ${b.type} flag needs its variations`);
    const flag = await createFlag(ctx, { ...b, name: b.name || b.key, variations: variationsOf(list), ownerId: ownerId === undefined ? req.user!.id : ownerId }, actorOf(req));
    return reply.code(201).send(await flagDetail(ctx, flag));
  });
  app.get('/flags/:key', viewer, async (req) => flagDetail(ctx, await flagOf(req)));
  app.patch('/flags/:key', responder, async (req) => {
    const { variations, ...b } = parse(settingsBody, req.body);
    const flag = await updateFlagSettings(ctx, await flagOf(req), { ...b, ...(variations ? { variations: variationsOf(variations) } : {}) }, actorOf(req));
    return flagDetail(ctx, flag);
  });
  app.post('/flags/:key/archive', responder, async (req) => flagDetail(ctx, await setArchived(ctx, await flagOf(req), true, actorOf(req))));
  app.post('/flags/:key/restore', responder, async (req) => flagDetail(ctx, await setArchived(ctx, await flagOf(req), false, actorOf(req))));
  app.delete('/flags/:key', admin, async (req, reply) => {
    const flag = await flagOf(req);
    await deleteFlag(ctx, flag, actorOf(req));
    await deleteUsageFor(ctx, flag.key);
    return reply.code(204).send();
  });

  // One environment's targeting. Changes go through approvals and schedules (flags/changes.ts).
  app.put('/flags/:key/envs/:env', responder, async (req) => {
    const p = parse(envParams, req.params);
    const b = parse(envChangeBody, req.body);
    const flag = await loadFlag(ctx.db, p.key);
    const config = { ...b.config, rules: withIds(b.config.rules) } as FlagEnvConfig;
    const outcome = await proposeEnvChange(ctx, flag, p.env, config, actorOf(req), { baseVersion: b.baseVersion, comment: b.comment, scheduleAt: scheduleOf(b.scheduleAt) });
    return { ...outcome, flag: await flagDetail(ctx, await loadFlag(ctx.db, p.key)) };
  });
  app.post('/flags/:key/envs/:env/toggle', responder, async (req) => {
    const p = parse(envParams, req.params);
    const b = parse(toggleBody, req.body);
    const flag = await loadFlag(ctx.db, p.key);
    await getEnvironment(ctx, p.env);
    const current = configOf(flag, await envConfigRow(ctx.db, flag.id, p.env));
    const outcome = await proposeEnvChange(ctx, flag, p.env, { ...current, enabled: b.enabled }, actorOf(req), { comment: b.comment, scheduleAt: scheduleOf(b.scheduleAt) });
    return { ...outcome, flag: await flagDetail(ctx, await loadFlag(ctx.db, p.key)) };
  });

  // The simulator: what a context gets in an environment, and why.
  app.post('/flags/:key/evaluate', viewer, async (req) => {
    const flag = await flagOf(req);
    const b = parse(simulateBody, req.body);
    if (flag.archivedAt) throw new HttpError(409, 'This flag is archived: SDKs get FLAG_NOT_FOUND for it');
    const snap = await envSnapshot(ctx, b.env);
    if (!snap) throw notFound('Environment');
    let doc = snap.doc;
    const saved = doc.flags[flag.key];
    if (b.config && saved) {
      const draft = { ...b.config, rules: withIds(b.config.rules) } as FlagEnvConfig;
      const err = validateEnvConfig(draft, saved.variations, { selfKey: flag.key });
      if (err) throw new HttpError(400, err);
      doc = { ...doc, flags: { ...doc.flags, [flag.key]: { ...saved, ...draft } } };
    }
    return evaluateFlag(doc, flag.key, b.context, { explain: true });
  });

  app.get('/flags/:key/changes', viewer, async (req) => {
    const { key } = parse(keyParams, req.params);
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: zIsoTime.optional() }), req.query);
    return listChanges(ctx, { flagKey: key, limit: q.limit, before: q.before ? new Date(q.before) : undefined });
  });
  app.get('/flags/:key/exposures', viewer, async (req) => {
    const { key } = parse(keyParams, req.params);
    const q = parse(z.object({ env: zEnvKey.optional() }), req.query);
    const { from, to } = rangeOf(req.query, DAY, 30 * DAY);
    const env = q.env ?? (await listEnvironments(ctx)).find((e) => e.production)?.key ?? 'production';
    return { environment: env, from, to, ...(await exposureSeries(ctx, key, env, from, to)) };
  });
  app.get('/flags/:key/impact', viewer, async (req) => {
    const { key } = parse(keyParams, req.params);
    const { from, to } = rangeOf(req.query, DAY, 7 * DAY);
    return { from, to, ...(await flagImpact(ctx, key, from, to)) };
  });
  app.get('/flags/:key/code-refs', viewer, async (req) => listCodeRefs(ctx, parse(keyParams, req.params).key));
  app.get('/flags/:key/rollouts', viewer, async (req) => listRollouts(ctx, { flagId: (await flagOf(req)).id, limit: 50 }));
  app.post('/flags/:key/rollouts', responder, async (req, reply) => {
    const b = parse(rolloutBody, req.body);
    return reply.code(201).send(await startRollout(ctx, await flagOf(req), b, actorOf(req)));
  });
};

// ----------------------------------------------------------------------------- SDK surface

const OFREP_BULK = '/ofrep/v1/evaluate/flags';
const OFREP_ONE = '/ofrep/v1/evaluate/flags/:key';
const OFREP_CONFIGURATION = '/ofrep/v1/configuration';
const CONFIG = '/flags/v1/config';
const STREAM = '/flags/v1/stream';
const EXPOSURES = '/flags/v1/exposures';
const TRACK = '/flags/v1/track';
const KEYED = [OFREP_BULK, OFREP_ONE, OFREP_CONFIGURATION, CONFIG, STREAM, EXPOSURES, TRACK];
const KEYED_SET = new Set(KEYED);

const ALLOW_HEADERS = 'authorization, content-type, if-none-match, last-event-id, x-api-key';
const HEADER_LIST_RE = /^[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9-]+)*$/;
/** Requests per second per SDK key, and the burst allowed after a quiet period. */
const RATE = 1000;
const BURST = 10_000;
/** OFREP's evaluation failure codes; the evaluator's others are reported as GENERAL. */
const OFREP_FAILURES = new Set(['PARSE_ERROR', 'TARGETING_KEY_MISSING', 'INVALID_CONTEXT', 'GENERAL']);

const exposuresBody = z.object({
  exposures: z
    .array(
      z.object({
        flagKey: z.string().max(100),
        variant: z.string().max(64).optional(),
        count: z.number().int().min(0).max(1e9).optional(),
        units: z.array(z.string().max(256)).max(1000).optional(),
      }),
    )
    .max(5000),
});

const trackBody = z.object({
  events: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        unit: z.string().min(1).max(256),
        value: z.number().finite().nullable().optional(),
        ts: z.number().int().optional(),
      }),
    )
    .max(5000),
});

/** An OFREP failure, sent with the spec's body. */
class OfrepError extends Error {
  constructor(
    readonly statusCode: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.errorDetails ?? 'error'));
  }
}

function presentedKey(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.trim()) return auth.replace(/^Bearer\s+/i, '').trim();
  const header = req.headers['x-api-key'];
  const fromHeader = (Array.isArray(header) ? header[0] : header)?.trim();
  if (fromHeader) return fromHeader;
  // For EventSource and beacons, which cannot send headers.
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.key;
  return typeof fromQuery === 'string' && fromQuery ? fromQuery : null;
}

/** Whether an If-None-Match header matches an ETag (weak comparison, lists and "*"). */
function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return false;
  return value.split(',').some((t) => {
    const tag = t.trim().replace(/^W\//, '');
    return tag === '*' || tag === etag;
  });
}

const originOf = (req: FastifyRequest) => (typeof req.headers.origin === 'string' ? req.headers.origin : null);

/** A JSON body, also when it arrives as text/plain. */
function jsonBody(req: FastifyRequest): unknown {
  if (typeof req.body !== 'string') return req.body ?? {};
  try {
    return req.body.trim() ? JSON.parse(req.body) : {};
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON');
  }
}

/** The evaluation context of an OFREP request: `{ "context": { … } }`, possibly empty. */
function ofrepContext(req: FastifyRequest, key: string | undefined): EvalContext {
  const fail = (errorCode: string, errorDetails: string) => new OfrepError(400, { ...(key ? { key } : {}), errorCode, errorDetails });
  let body: unknown;
  try {
    body = jsonBody(req);
  } catch {
    throw fail('PARSE_ERROR', 'The request body is not valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fail('PARSE_ERROR', 'The request body must be a JSON object');
  const context = (body as { context?: unknown }).context;
  if (context === undefined || context === null) return {};
  if (typeof context !== 'object' || Array.isArray(context)) throw fail('INVALID_CONTEXT', '"context" must be an object');
  return context as EvalContext;
}

const metadataOf = (r: EvalResult) => ({ ...(r.version !== undefined ? { version: r.version } : {}), ...(r.ruleId ? { ruleId: r.ruleId } : {}) });
const successOf = (r: EvalResult) => ({ key: r.key, value: r.value, reason: r.reason, variant: r.variant, metadata: metadataOf(r) });
const failureOf = (r: EvalResult) => ({
  key: r.key,
  errorCode: r.errorCode && OFREP_FAILURES.has(r.errorCode) ? r.errorCode : 'GENERAL',
  errorDetails: r.errorDetails ?? r.errorCode ?? 'Evaluation failed',
});

/**
 * Public SDK endpoints, mounted at the root. Every call authenticates with an environment's SDK
 * key, sent as `Authorization: Bearer <key>`, `X-API-Key` or `?key=`. Server keys may fetch the
 * whole config document (local evaluation); client keys only see flags marked client-side and
 * only from their allowed origins.
 */
export const flagRootRoutes: Routes = (app, { ctx }) => {
  const limiter = new TokenBucketLimiter(RATE, BURST);
  const resolved = new WeakMap<FastifyRequest, SdkKeyRow | null>();

  // Without the engine (tests, CLI) the flags runtime never starts, so end the streams here.
  app.addHook('preClose', async () => flagStreams(ctx).closeAll());

  // Resolve the key first so that every response, errors included, carries the right CORS headers.
  app.addHook('onRequest', async (req, reply) => {
    const url = req.routeOptions.url;
    if (!url || !KEYED_SET.has(url) || req.method === 'OPTIONS') return;
    reply.header('vary', 'Origin');
    const key = presentedKey(req);
    const row = key ? await verifySdkKey(ctx, key) : null;
    resolved.set(req, row);
    const origin = originOf(req);
    if (origin && (!row || row.kind !== 'client' || originAllowed(row.allowedOrigins, origin))) {
      reply.header('access-control-allow-origin', origin).header('access-control-expose-headers', 'etag, retry-after');
    }
  });

  app.setErrorHandler((err: FastifyError | OfrepError, req, reply) => {
    if (err instanceof OfrepError) return reply.code(err.statusCode).send(err.body);
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = 'Request body too large';
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The URL may carry the SDK key: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'flags SDK route'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503 && !reply.hasHeader('retry-after')) reply.header('retry-after', '30');
    if (!req.url.startsWith('/ofrep/')) return reply.code(status).send({ error: message });
    const key = req.routeOptions.url === OFREP_ONE ? (req.params as { key?: string }).key : undefined;
    const errorCode = status === 400 ? 'PARSE_ERROR' : status >= 500 ? 'GENERAL' : undefined;
    return reply.code(status).send({ ...(key ? { key } : {}), ...(errorCode ? { errorCode } : {}), errorDetails: message, error: message });
  });

  // Preflights carry no key, so they are answered for any origin; the actual request is checked.
  const preflight = async (req: FastifyRequest, reply: FastifyReply) => {
    const asked = req.headers['access-control-request-headers'];
    const headers = typeof asked === 'string' && asked.length <= 500 && HEADER_LIST_RE.test(asked.trim()) ? asked.trim() : ALLOW_HEADERS;
    return reply
      .header('access-control-allow-origin', originOf(req) ?? '*')
      .header('vary', 'Origin')
      .header('access-control-allow-methods', 'GET, POST, OPTIONS')
      .header('access-control-allow-headers', headers)
      .header('access-control-max-age', '86400')
      .code(204)
      .send();
  };
  for (const path of KEYED) app.options(path, preflight);

  /** The request's SDK key, checked against where it is used. Throws 401, 403 or 429. */
  const sdkKeyOf = (req: FastifyRequest, reply: FastifyReply): SdkKeyRow => {
    const row = resolved.get(req) ?? null;
    if (!row) throw unauthorized(presentedKey(req) ? 'Invalid or revoked SDK key' : 'Missing SDK key: send it as "Authorization: Bearer <key>"');
    const origin = originOf(req);
    if (row.kind === 'server' && origin) throw forbidden('Server SDK keys must not be used in browsers: create a client key for this environment');
    if (row.kind === 'client' && !originAllowed(row.allowedOrigins, origin)) throw forbidden(`Origin ${origin ?? '(none)'} is not allowed for this SDK key`);
    const wait = limiter.take(row.id, 1);
    if (wait > 0) {
      reply.header('retry-after', String(Math.max(1, Math.ceil(wait))));
      throw new HttpError(429, `Rate limit exceeded: at most ${RATE} requests per second per SDK key`);
    }
    return row;
  };

  const snapshotOf = async (row: SdkKeyRow): Promise<EnvSnapshot> => {
    const snap = await envSnapshot(ctx, row.envKey);
    // The environment was deleted after the key was looked up (its keys go with it).
    if (!snap) throw unauthorized('Invalid or revoked SDK key');
    return snap;
  };

  const visible = (snap: EnvSnapshot, row: SdkKeyRow, key: string) => {
    const def = Object.hasOwn(snap.doc.flags, key) ? snap.doc.flags[key] : undefined;
    return def && (row.kind === 'server' || def.clientSide) ? def : undefined;
  };

  const record = (env: string, list: Exposure[], opts?: { usageOnly?: boolean }) =>
    recordExposures(ctx, env, list, opts).catch((err) => ctx.log.warn(`recording flag evaluations failed: ${errorMessage(err)}`));

  app.post(OFREP_ONE, async (req, reply) => {
    const { key } = req.params as { key: string };
    const row = sdkKeyOf(req, reply);
    const context = ofrepContext(req, key);
    const snap = await snapshotOf(row);
    if (!visible(snap, row, key)) return reply.code(404).send({ key, errorCode: 'FLAG_NOT_FOUND', errorDetails: `Flag "${key}" was not found` });
    // The whole document, so that server-only prerequisites still apply.
    const res = evaluateFlag(snap.doc, key, context);
    if (res.errorCode === 'FLAG_NOT_FOUND') return reply.code(404).send({ key, errorCode: 'FLAG_NOT_FOUND', errorDetails: res.errorDetails ?? `Flag "${key}" was not found` });
    if (res.errorCode) return reply.code(400).send(failureOf(res));
    await record(row.envKey, [{ flagKey: key, variant: res.variant, unit: targetingKeyOf(context) }]);
    return successOf(res);
  });

  app.post(OFREP_BULK, async (req, reply) => {
    const row = sdkKeyOf(req, reply);
    const context = ofrepContext(req, undefined);
    const snap = await snapshotOf(row);
    // The answer depends on the flags, on what the key may see and on the context; never on the clock.
    const digest = crypto.createHash('sha256').update(`${snap.etag}\0${row.kind}\0${JSON.stringify(context)}`).digest('base64url').slice(0, 27);
    const etag = `"b-${digest}"`;
    reply.header('etag', etag).header('cache-control', 'private, no-cache');
    if (etagMatches(req.headers['if-none-match'], etag)) return reply.code(304).send();
    const flags: Array<Record<string, unknown>> = [];
    const evaluated: Exposure[] = [];
    for (const key of Object.keys(snap.doc.flags)) {
      if (!visible(snap, row, key)) continue;
      const res = evaluateFlag(snap.doc, key, context);
      if (res.errorCode) flags.push(failureOf(res));
      else {
        flags.push(successOf(res));
        evaluated.push({ flagKey: key, variant: res.variant });
      }
    }
    // Usage only: SDKs report the flags actually read through /flags/v1/exposures.
    await record(row.envKey, evaluated, { usageOnly: true });
    return { flags, metadata: { environment: row.envKey, revision: snap.revision } };
  });

  app.get(OFREP_CONFIGURATION, async (req, reply) => {
    sdkKeyOf(req, reply);
    return {
      name: 'Opsvorn',
      capabilities: {
        cacheInvalidation: { polling: { enabled: true, minPollingIntervalMs: 30_000 } },
        flagEvaluation: { supportedTypes: ['boolean', 'string', 'integer', 'float', 'object'] },
      },
    };
  });

  app.get(CONFIG, async (req, reply) => {
    const row = sdkKeyOf(req, reply);
    if (row.kind !== 'server') throw forbidden('The config document needs a server key; client keys evaluate remotely with POST /ofrep/v1/evaluate/flags');
    const snap = await snapshotOf(row);
    reply.header('etag', snap.etag).header('cache-control', 'private, no-cache');
    if (etagMatches(req.headers['if-none-match'], snap.etag)) return reply.code(304).send();
    return reply.type('application/json; charset=utf-8').send(snap.body);
  });

  app.get(STREAM, async (req, reply) => {
    const row = sdkKeyOf(req, reply);
    await snapshotOf(row);
    if (flagStreams(ctx).clients.size >= MAX_STREAMS) {
      reply.header('retry-after', '30');
      throw new HttpError(503, 'Too many open flag streams: poll instead');
    }
    // Hijacked responses skip Fastify's hooks, so carry over what they would have added.
    const headers: Record<string, string> = { 'x-content-type-options': 'nosniff' };
    for (const h of ['access-control-allow-origin', 'access-control-expose-headers', 'vary']) {
      const v = reply.getHeader(h);
      if (typeof v === 'string') headers[h] = v;
    }
    reply.hijack();
    await openFlagStream(ctx, reply.raw, { id: row.id, envKey: row.envKey, kind: row.kind === 'client' ? 'client' : 'server' }, headers);
  });

  app.post(EXPOSURES, async (req, reply) => {
    const row = sdkKeyOf(req, reply);
    const body = parse(exposuresBody, jsonBody(req));
    const snap = await snapshotOf(row);
    const list: Exposure[] = [];
    for (const e of body.exposures) {
      const def = visible(snap, row, e.flagKey);
      if (!def) continue;
      const variant = e.variant !== undefined && def.variations.some((v) => v.key === e.variant) ? e.variant : undefined;
      list.push({ flagKey: e.flagKey, variant, count: e.count ?? 1, units: e.units });
    }
    await record(row.envKey, list);
    return reply.code(202).send({ accepted: list.length });
  });

  app.post(TRACK, async (req, reply) => {
    const row = sdkKeyOf(req, reply);
    const body = parse(trackBody, jsonBody(req));
    const stored = await recordTrackEvents(ctx, row.envKey, body.events);
    return reply.code(202).send({ accepted: body.events.length, stored });
  });

  const serveSdk = (module: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const sdk = flagsSdk();
    const etag = module ? sdk.etag.replace(/"$/, '-m"') : sdk.etag;
    reply
      .header('etag', etag)
      .header('cache-control', 'public, max-age=3600, stale-while-revalidate=86400')
      .header('access-control-allow-origin', '*')
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('timing-allow-origin', '*');
    if (etagMatches(req.headers['if-none-match'], etag)) return reply.code(304).send();
    return reply.type('text/javascript; charset=utf-8').send(module ? sdk.mjs : sdk.js);
  };
  app.get('/flags/v1/sdk.js', serveSdk(false));
  app.get('/flags/v1/sdk.mjs', serveSdk(true));
};
