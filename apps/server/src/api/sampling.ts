// Ingestion control: sampling rules, the global adaptive target, the per-service overview and the
// rule preview (/api/v1/sampling/...). Rules and targets are served to tracers and SDKs by the
// wire intake (Datadog rate_by_service, Jaeger remote sampling).
import { eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { samplingRates, samplingRules, samplingSettings } from '../db/schema';
import { badRequest, conflict, notFound } from '../lib/util';
import { MAX_TARGET_TPS, SAMPLING_RULE_MODES, type SamplingRule, validateSamplingRule } from '../shared/sampling';
import { loadSamplingRules, loadSamplingSettings, pruneAdaptiveRates, SAMPLING_SETTINGS_ID, samplingControl } from '../telemetry/wire/sampling';
import { previewSamplingRule, samplingOverview } from '../telemetry/wire/sampling-overview';
import { audit, parse, pid, type Routes, zId } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Statistics are kept for 30 days. */
const MAX_RANGE = 31 * DAY;
const MAX_RULES = 500;

const ruleFields = {
  service: z.string().trim().min(1, 'Service is required (use * for every service)').max(200),
  env: z.string().trim().max(200),
  operation: z.string().trim().max(300).nullable(),
  mode: z.enum(SAMPLING_RULE_MODES),
  sampleRate: z.number().nullable(),
  targetTps: z.number().nullable(),
  priority: z.number().int(),
  enabled: z.boolean(),
  description: z.string().trim().max(500),
};
const createSchema = z.object({ ...ruleFields }).partial().required({ service: true, mode: true });
const patchSchema = z.object({ ...ruleFields }).partial();
const previewSchema = createSchema.extend({ id: zId.nullable().optional() });
const settingsSchema = z.object({ defaultTargetTps: z.number().nullable() });
const zMs = z.coerce.number().finite().nonnegative();
const rangeQuery = z.object({ from: zMs.optional(), to: zMs.optional() });

type RuleFields = { [K in keyof typeof ruleFields]: z.infer<(typeof ruleFields)[K]> };

/** A complete rule from the request (merged over the rule being edited), validated. */
function normalize(body: Partial<RuleFields>, base?: SamplingRule): RuleFields {
  const mode = body.mode ?? base?.mode ?? 'fixed';
  const keepMode = base && base.mode === mode;
  const out: RuleFields = {
    service: body.service ?? base?.service ?? '',
    env: body.env ?? base?.env ?? '*',
    operation: (body.operation !== undefined ? body.operation : base?.operation) || null,
    mode,
    sampleRate: mode === 'fixed' ? (body.sampleRate !== undefined ? body.sampleRate : keepMode ? base.sampleRate : null) : null,
    targetTps: mode === 'adaptive' ? (body.targetTps !== undefined ? body.targetTps : keepMode ? base.targetTps : null) : null,
    priority: body.priority ?? base?.priority ?? 0,
    enabled: body.enabled ?? base?.enabled ?? true,
    description: body.description ?? base?.description ?? '',
  };
  const error = validateSamplingRule(out);
  if (error) throw badRequest(error);
  return out;
}

export const samplingRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const control = samplingControl(ctx);

  const load = async (id: string) => {
    const rule = (await loadSamplingRules(ctx)).find((r) => r.id === id);
    if (!rule) throw notFound('Sampling rule');
    return rule;
  };
  const reload = async (id: string) => {
    control.invalidate();
    return load(id);
  };

  /** Rules in resolution order (the first matching rule applies). */
  app.get('/sampling/rules', viewer, async () => loadSamplingRules(ctx));

  app.get('/sampling/rules/:id', viewer, async (req) => load(pid(req)));

  app.post('/sampling/rules', admin, async (req) => {
    const rule = normalize(parse(createSchema, req.body));
    const count = await ctx.db.$count(samplingRules);
    if (count >= MAX_RULES) throw conflict(`At most ${MAX_RULES} sampling rules are supported`);
    const now = new Date();
    const [row] = await ctx.db
      .insert(samplingRules)
      .values({ ...rule, createdBy: req.user?.id ?? null, createdAt: now, updatedAt: now })
      .returning({ id: samplingRules.id });
    await audit(ctx, req, 'create', 'sampling_rule', row!.id, describe(rule));
    return reload(row!.id);
  });

  app.patch('/sampling/rules/:id', admin, async (req) => {
    const before = await load(pid(req));
    const body = parse(patchSchema, req.body);
    const rule = normalize(body, before);
    await ctx.db
      .update(samplingRules)
      .set({ ...rule, updatedAt: new Date() })
      .where(eq(samplingRules.id, before.id));
    // Adaptive rates computed for this rule no longer apply (the leader recomputes them for adaptive rules).
    if (before.mode === 'adaptive' && (rule.mode !== 'adaptive' || !rule.enabled || rule.service !== before.service || rule.env !== before.env)) {
      await pruneAdaptiveRates(ctx, [before.id]);
    }
    await audit(ctx, req, 'update', 'sampling_rule', before.id, { fields: Object.keys(body), ...describe(rule) });
    return reload(before.id);
  });

  app.delete('/sampling/rules/:id', admin, async (req) => {
    const rule = await load(pid(req));
    // Adaptive rates of the rule are deleted with it (foreign key cascade).
    await ctx.db.delete(samplingRules).where(eq(samplingRules.id, rule.id));
    await audit(ctx, req, 'delete', 'sampling_rule', rule.id, describe(rule));
    control.invalidate();
    return { ok: true };
  });

  /** Which services a rule would apply to, and their rates before and after saving it. */
  app.post('/sampling/rules/preview', viewer, async (req) => {
    const { id, ...body } = parse(previewSchema, req.body);
    const base = id ? await load(id) : undefined;
    const rule = normalize(body, base);
    return previewSamplingRule(ctx, rule, base?.id ?? null);
  });

  app.get('/sampling/settings', viewer, async () => loadSamplingSettings(ctx));

  app.put('/sampling/settings', admin, async (req) => {
    const { defaultTargetTps } = parse(settingsSchema, req.body);
    if (defaultTargetTps !== null && (!Number.isFinite(defaultTargetTps) || defaultTargetTps <= 0 || defaultTargetTps > MAX_TARGET_TPS)) {
      throw badRequest(`Target must be between 0 and ${MAX_TARGET_TPS} traces per second`);
    }
    const before = await loadSamplingSettings(ctx);
    const values = { defaultTargetTps, updatedBy: req.user?.id ?? null, updatedAt: new Date() };
    await ctx.db
      .insert(samplingSettings)
      .values({ id: SAMPLING_SETTINGS_ID, ...values })
      .onConflictDoUpdate({ target: samplingSettings.id, set: values });
    if (defaultTargetTps === null) await ctx.db.delete(samplingRates).where(isNull(samplingRates.ruleId));
    await audit(ctx, req, 'update', 'sampling_settings', SAMPLING_SETTINGS_ID, { defaultTargetTps, previous: before.defaultTargetTps });
    control.invalidate();
    return loadSamplingSettings(ctx);
  });

  /** Traffic, effective and configured rates per service and environment (default: the last hour). */
  app.get('/sampling/overview', viewer, async (req) => {
    const q = parse(rangeQuery, req.query);
    const to = q.to || Date.now();
    let from = q.from || to - HOUR;
    if (from >= to) throw badRequest('"from" must be before "to"');
    if (to - from > MAX_RANGE) from = to - MAX_RANGE;
    return samplingOverview(ctx, { from, to });
  });
};

function describe(rule: RuleFields): Record<string, unknown> {
  return {
    service: rule.service,
    env: rule.env,
    operation: rule.operation,
    mode: rule.mode,
    ...(rule.mode === 'fixed' ? { sampleRate: rule.sampleRate } : { targetTps: rule.targetTps }),
    enabled: rule.enabled,
  };
}
