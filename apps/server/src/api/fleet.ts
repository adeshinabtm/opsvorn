// Fleet automation under /api/v1/fleet (inventory, configurations, rollouts, rules, upgrade
// targets), plus the root-level agent endpoints: the OpAMP server (POST /v1/opamp, HTTP transport)
// and SDK remote configuration (GET /v1/fleet/sdk-config). Both authenticate with an ingest key.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { fleetAgents } from '../db/schema';
import { busyAgents, configDetail, configSummaries, createConfig, deleteConfig, diffVersions, findConfig, getVersion, previewConfig, updateConfig, versionDetail, assignVersion, autoAssign, setDesired } from '../fleet/configs';
import { discoverFleet } from '../fleet/discovery';
import { clearAgentStates, createRule, deleteRule, listRules, updateRule } from '../fleet/health';
import { handleAgentMessage, OpampBadRequest, SERVER_CAPABILITIES } from '../fleet/opamp';
import { AgentCapabilities, decodeAgentToServer, encodeServerToAgent, ServerErrorResponseType } from '../fleet/opamp-proto';
import { fleetOverview } from '../fleet/overview';
import { createRollout, listRollouts, pauseRollout, planRollout, resumeRollout, rollbackRollout, rolloutDetail, type RolloutActor } from '../fleet/rollouts';
import { pollSdkConfig } from '../fleet/sdk-config';
import { agentDetail, configKindAccepts, getAgent, isConfigurable, isRemoval, listAgents, listEvents, recordEvent, withCommand } from '../fleet/store';
import { EMPTY_HASH, validateTemplate } from '../fleet/template';
import { deleteTarget, listTargets, setTarget } from '../fleet/upgrades';
import { badRequest, conflict, HttpError, notFound } from '../lib/util';
import { FLEET_CONFIG_KINDS, FLEET_CONFIG_STATES, FLEET_HEALTH, FLEET_KINDS, FLEET_RULE_TYPES, FLEET_ROLLOUT_STATUSES, type FleetAgentDetail, type FleetSelector } from '../shared/fleet';
import { decodeBody, intakeLimits, isProtobufType, mediaType, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { audit, parse, pid, zId, zSeverity, type Routes } from './helpers';

const zShort = z.string().trim().min(1).max(200);
const zGlobs = z.array(zShort).max(50);
const zTags = z
  .record(z.string().trim().min(1).max(100), z.string().trim().max(200))
  .refine((t) => Object.keys(t).length <= 50, 'At most 50 tags');

const zSelector = z
  .object({
    kinds: z.array(z.enum(FLEET_KINDS)).max(FLEET_KINDS.length).optional(),
    envs: zGlobs.optional(),
    tags: zTags.optional(),
    hosts: zGlobs.optional(),
    names: zGlobs.optional(),
    services: zGlobs.optional(),
    version: z.string().trim().max(50).optional(),
  })
  .strict()
  .transform((s): FleetSelector => {
    // Empty lists and blank fields mean "any"; keep stored selectors minimal.
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (Array.isArray(v) ? v.length : typeof v === 'string' ? v : v && Object.keys(v).length) out[k] = v;
    }
    return out as FleetSelector;
  });

const zVariables = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'Variable names are letters, digits and underscores'), z.string().max(10_000))
  .refine((v) => Object.keys(v).length <= 100, 'At most 100 variables');
const zBody = z.string().max(512 * 1024, 'The configuration is larger than 512 KB');

const configCreate = z.object({
  name: z.string().trim().min(1, 'Name the configuration').max(100),
  description: z.string().trim().max(1000).optional(),
  kind: z.enum(FLEET_CONFIG_KINDS),
  selector: zSelector.optional(),
  variables: zVariables.optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  body: zBody,
  message: z.string().trim().max(500).optional(),
});
const configPatch = configCreate.omit({ kind: true }).partial();

const validateBody = z.object({ kind: z.enum(FLEET_CONFIG_KINDS), body: zBody, variables: zVariables.optional() });
const previewBody = z.object({ agentId: zId.optional(), body: zBody.optional(), variables: zVariables.optional(), version: z.number().int().positive().optional() });
const diffQuery = z.object({ from: z.coerce.number().int().positive(), to: z.coerce.number().int().positive() });
const versionParams = z.object({ id: zId, version: z.coerce.number().int().positive() });

const zStrategy = z
  .object({
    canary: z.number().min(0).max(100_000),
    canaryUnit: z.enum(['agents', 'percent']),
    batches: z.number().int().min(1).max(100),
    waitSeconds: z.number().int().min(0).max(86_400),
    applyTimeoutSeconds: z.number().int().min(10).max(86_400),
    maxFailures: z.number().int().min(0).max(100_000),
    autoRollback: z.boolean(),
    requireData: z.boolean(),
  })
  .partial();
const rolloutBody = z.object({
  name: z.string().trim().max(200).optional(),
  configId: zId,
  version: z.number().int().positive().optional(),
  selector: zSelector.optional(),
  strategy: zStrategy.optional(),
});
const rolloutQuery = z.object({
  configId: zId.optional(),
  status: z.enum([...FLEET_ROLLOUT_STATUSES, 'active']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const agentQuery = z.object({
  kind: z.enum(FLEET_KINDS).optional(),
  health: z.enum(FLEET_HEALTH).optional(),
  configState: z.enum(FLEET_CONFIG_STATES).optional(),
  env: z.string().max(100).optional(),
  q: z.string().max(200).optional(),
  config: zId.optional(),
  limit: z.coerce.number().int().min(1).max(20_000).optional(),
});
const agentPatch = z.object({ tags: zTags });
const assignBody = z.object({ configId: zId.nullable(), version: z.number().int().positive().optional() });
const eventsQuery = z.object({
  agentId: zId.optional(),
  rolloutId: zId.optional(),
  type: z.string().max(50).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const ruleBody = z.object({
  name: z.string().trim().min(1, 'Name the rule').max(200),
  type: z.enum(FLEET_RULE_TYPES),
  selector: zSelector.optional(),
  threshold: z.number().int().min(0).max(100_000).optional(),
  action: z.enum(['page', 'notify']).optional(),
  serviceId: zId.nullish(),
  channelIds: z.array(zId).max(50).optional(),
  severity: zSeverity.optional(),
  enabled: z.boolean().optional(),
});
const targetParams = z.object({ key: z.string().min(1).max(300) });
const targetBody = z.object({ version: z.string().trim().min(1).max(50), notes: z.string().trim().max(1000).optional() });

const sdkQuery = z.object({
  service: z.string().trim().min(1, 'Pass ?service= (the service.name of the application)').max(200),
  env: z.string().trim().max(100).optional(),
  version: z.string().max(100).optional(),
  sdk: z.string().max(200).optional(),
  sdk_version: z.string().max(100).optional(),
  language: z.string().max(50).optional(),
  host: z.string().max(255).optional(),
});

const actorName = (req: FastifyRequest) => req.user?.name || req.user?.email || 'Someone';
const actorOf = (req: FastifyRequest): RolloutActor => ({ id: req.user?.id ?? null, name: actorName(req) });

export const fleetRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  const agentOr404 = async (id: string) => {
    const a = await getAgent(ctx, id);
    if (!a) throw notFound('Agent');
    return a;
  };
  const detailOr404 = async (id: string): Promise<FleetAgentDetail> => {
    const d = await agentDetail(ctx, id);
    if (!d) throw notFound('Agent');
    return d;
  };
  const assertIdle = async (id: string, name: string) => {
    if ((await busyAgents(ctx)).has(id)) throw conflict(`${name} is part of a rollout in progress; let it finish or roll it back first`);
  };

  // ------------------------------------------------------------ inventory

  app.get('/fleet/overview', viewer, async () => fleetOverview(ctx));

  app.get('/fleet/agents', viewer, async (req) => listAgents(ctx, parse(agentQuery, req.query)));

  app.get('/fleet/agents/:id', viewer, async (req) => detailOr404(pid(req)));

  app.patch('/fleet/agents/:id', responder, async (req) => {
    const id = pid(req);
    const { tags } = parse(agentPatch, req.body);
    const a = await agentOr404(id);
    await ctx.db.update(fleetAgents).set({ tags, updatedAt: new Date() }).where(eq(fleetAgents.id, id));
    a.tags = tags;
    await autoAssign(ctx, a);
    await audit(ctx, req, 'fleet.agent.update', 'fleet_agent', id, { tags });
    return detailOr404(id);
  });

  app.delete('/fleet/agents/:id', responder, async (req, reply) => {
    const id = pid(req);
    const a = await agentOr404(id);
    await assertIdle(id, a.name);
    await clearAgentStates(ctx, id);
    await ctx.db.delete(fleetAgents).where(eq(fleetAgents.id, id));
    await recordEvent(ctx, { type: 'removed', message: `${actorName(req)} removed ${a.name} from the inventory`, actor: actorName(req), meta: { key: a.key } });
    await audit(ctx, req, 'fleet.agent.delete', 'fleet_agent', id, { name: a.name, key: a.key });
    return reply.code(204).send();
  });

  app.post('/fleet/agents/:id/restart', responder, async (req) => {
    const id = pid(req);
    const a = await agentOr404(id);
    if (a.source !== 'opamp' || !(Number(a.capabilities) & AgentCapabilities.AcceptsRestartCommand)) {
      throw badRequest(`${a.name} does not accept restart commands`);
    }
    await ctx.db.update(fleetAgents).set({ pendingCommand: withCommand(a.pendingCommand, 'restart', true), updatedAt: new Date() }).where(eq(fleetAgents.id, id));
    await recordEvent(ctx, { agentId: id, type: 'restart_requested', message: `${actorName(req)} asked ${a.name} to restart`, actor: actorName(req) });
    await audit(ctx, req, 'fleet.agent.restart', 'fleet_agent', id);
    return detailOr404(id);
  });

  // Sends the assigned configuration again on the next poll, even though the agent reported it: the
  // way back from drift (someone edited the running configuration by hand).
  app.post('/fleet/agents/:id/resend', responder, async (req) => {
    const id = pid(req);
    const a = await agentOr404(id);
    if (a.source !== 'opamp') throw badRequest(`${a.name} fetches its configuration itself; only OpAMP agents are sent theirs`);
    if (!isConfigurable(a)) throw badRequest(`${a.name} can't receive remote configuration`);
    if (!a.desiredHash || isRemoval(a)) throw badRequest(`${a.name} has no configuration from Opsvorn to re-send`);
    await ctx.db.update(fleetAgents).set({ pendingCommand: withCommand(a.pendingCommand, 'resend', true), updatedAt: new Date() }).where(eq(fleetAgents.id, id));
    await recordEvent(ctx, { agentId: id, type: 'resend_requested', message: `${actorName(req)} asked Opsvorn to re-send ${a.name}'s configuration`, actor: actorName(req) });
    await audit(ctx, req, 'fleet.agent.resend', 'fleet_agent', id);
    return detailOr404(id);
  });

  app.put('/fleet/agents/:id/config', responder, async (req) => {
    const id = pid(req);
    const b = parse(assignBody, req.body);
    const a = await agentOr404(id);
    await assertIdle(id, a.name);
    if (!isConfigurable(a)) throw badRequest(`${a.name} can't receive remote configuration`);
    if (b.configId === null) {
      await setDesired(ctx, id, null, EMPTY_HASH);
      await recordEvent(ctx, { agentId: id, type: 'config_unassigned', message: `${actorName(req)} stopped managing ${a.name}'s configuration`, actor: actorName(req) });
      await audit(ctx, req, 'fleet.agent.unmanage', 'fleet_agent', id);
      return detailOr404(id);
    }
    const config = await findConfig(ctx, b.configId);
    if (!config) throw notFound('Configuration');
    if (!configKindAccepts(config.kind, a.kind)) throw badRequest(`${config.name} is a ${config.kind} configuration; ${a.name} is a ${a.kind}`);
    const number = b.version ?? config.deployedVersion ?? config.currentVersion;
    const v = await getVersion(ctx, config.id, number);
    if (!v) throw notFound('Configuration version');
    if (!v.valid) throw badRequest(`${config.name} v${v.version} has errors; fix them first`);
    await assignVersion(ctx, a, v);
    await recordEvent(ctx, {
      agentId: id,
      type: 'config_assigned',
      message: `${actorName(req)} assigned ${config.name} v${v.version}`,
      actor: actorName(req),
      meta: { configId: config.id, version: v.version },
    });
    await audit(ctx, req, 'fleet.agent.assign', 'fleet_agent', id, { configId: config.id, version: v.version });
    return detailOr404(id);
  });

  app.get('/fleet/events', viewer, async (req) => listEvents(ctx, parse(eventsQuery, req.query)));

  app.post('/fleet/discover', responder, async (req) => {
    const result = await discoverFleet(ctx);
    await audit(ctx, req, 'fleet.discover', 'fleet', null, { ...result });
    return result;
  });

  // ------------------------------------------------------------ configurations

  const configOr404 = async (id: string) => {
    const d = await configDetail(ctx, id);
    if (!d) throw notFound('Configuration');
    return d;
  };

  app.get('/fleet/configs', viewer, async () => configSummaries(ctx));

  app.post('/fleet/configs/validate', viewer, async (req) => {
    const b = parse(validateBody, req.body);
    return validateTemplate(b.kind, b.body, b.variables ?? {});
  });

  app.post('/fleet/configs', responder, async (req, reply) => {
    const b = parse(configCreate, req.body);
    const { config, validation } = await createConfig(ctx, b, req.user?.id ?? null);
    await audit(ctx, req, 'fleet.config.create', 'fleet_config', config.id, { name: config.name, kind: config.kind });
    return reply.code(201).send({ ...(await configOr404(config.id)), validation });
  });

  app.get('/fleet/configs/:id', viewer, async (req) => configOr404(pid(req)));

  app.patch('/fleet/configs/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(configPatch, req.body);
    const { validation, newVersion } = await updateConfig(ctx, id, b, req.user?.id ?? null);
    await audit(ctx, req, 'fleet.config.update', 'fleet_config', id, { fields: Object.keys(b), newVersion });
    return { ...(await configOr404(id)), validation, newVersion };
  });

  app.delete('/fleet/configs/:id', responder, async (req, reply) => {
    const id = pid(req);
    const config = await deleteConfig(ctx, id);
    await audit(ctx, req, 'fleet.config.delete', 'fleet_config', id, { name: config.name });
    return reply.code(204).send();
  });

  app.get('/fleet/configs/:id/versions/:version', viewer, async (req) => {
    const p = parse(versionParams, req.params);
    const v = await versionDetail(ctx, p.id, p.version);
    if (!v) throw notFound('Configuration version');
    return v;
  });

  app.get('/fleet/configs/:id/diff', viewer, async (req) => {
    const id = pid(req);
    const q = parse(diffQuery, req.query);
    if (!(await findConfig(ctx, id))) throw notFound('Configuration');
    return diffVersions(ctx, id, q.from, q.to);
  });

  app.post('/fleet/configs/:id/preview', viewer, async (req) => {
    const id = pid(req);
    const b = parse(previewBody, req.body);
    const config = await findConfig(ctx, id);
    if (!config) throw notFound('Configuration');
    return previewConfig(ctx, config, b);
  });

  // ------------------------------------------------------------ rollouts

  const rolloutOr404 = async (id: string) => {
    const d = await rolloutDetail(ctx, id);
    if (!d) throw notFound('Rollout');
    return d;
  };

  app.get('/fleet/rollouts', viewer, async (req) => listRollouts(ctx, parse(rolloutQuery, req.query)));

  app.post('/fleet/rollouts/plan', viewer, async (req) => planRollout(ctx, parse(rolloutBody, req.body)));

  app.post('/fleet/rollouts', responder, async (req, reply) => {
    const b = parse(rolloutBody, req.body);
    const r = await createRollout(ctx, b, actorOf(req));
    await audit(ctx, req, 'fleet.rollout.create', 'fleet_rollout', r.id, { configId: r.configId, version: r.version, strategy: r.strategy });
    return reply.code(201).send(await rolloutOr404(r.id));
  });

  app.get('/fleet/rollouts/:id', viewer, async (req) => rolloutOr404(pid(req)));

  const action = (name: 'pause' | 'resume' | 'rollback', fn: typeof pauseRollout) =>
    app.post(`/fleet/rollouts/:id/${name}`, responder, async (req) => {
      const id = pid(req);
      await fn(ctx, id, actorOf(req));
      await audit(ctx, req, `fleet.rollout.${name}`, 'fleet_rollout', id);
      return rolloutOr404(id);
    });
  action('pause', pauseRollout);
  action('resume', resumeRollout);
  action('rollback', rollbackRollout);

  // ------------------------------------------------------------ alert rules

  app.get('/fleet/rules', viewer, async () => listRules(ctx));

  app.post('/fleet/rules', responder, async (req, reply) => {
    const b = parse(ruleBody, req.body);
    const rule = await createRule(ctx, b);
    await audit(ctx, req, 'fleet.rule.create', 'fleet_rule', rule.id, { name: rule.name, type: rule.type, action: rule.action });
    return reply.code(201).send(rule);
  });

  app.patch('/fleet/rules/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(ruleBody.partial(), req.body);
    const rule = await updateRule(ctx, id, b);
    await audit(ctx, req, 'fleet.rule.update', 'fleet_rule', id, { fields: Object.keys(b) });
    return rule;
  });

  app.delete('/fleet/rules/:id', responder, async (req, reply) => {
    const id = pid(req);
    const rule = await deleteRule(ctx, id);
    await audit(ctx, req, 'fleet.rule.delete', 'fleet_rule', id, { name: rule.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ upgrade targets

  app.get('/fleet/targets', viewer, async () => listTargets(ctx));

  app.put('/fleet/targets/:key', responder, async (req) => {
    const { key } = parse(targetParams, req.params);
    const b = parse(targetBody, req.body);
    await setTarget(ctx, key, b, req.user?.id ?? null);
    await audit(ctx, req, 'fleet.target.set', 'fleet_target', key, { version: b.version });
    const t = (await listTargets(ctx)).find((x) => x.key === key);
    if (!t) throw notFound('Upgrade target');
    return t;
  });

  app.delete('/fleet/targets/:key', responder, async (req, reply) => {
    const { key } = parse(targetParams, req.params);
    await deleteTarget(ctx, key);
    await audit(ctx, req, 'fleet.target.delete', 'fleet_target', key);
    return reply.code(204).send();
  });
};

// ------------------------------------------------------------------------------ agent endpoints

function sendOpampError(reply: FastifyReply, status: number, instanceUid: Uint8Array, type: number, message: string) {
  const body = encodeServerToAgent({ instanceUid, flags: 0, capabilities: SERVER_CAPABILITIES, errorResponse: { type, errorMessage: message } });
  return reply.code(status).header('content-type', 'application/x-protobuf').send(body);
}

const unquote = (tag: string) => tag.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');

export const fleetRootRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  registerRawBodies(app, limits);

  // OpAMP over plain HTTP: every poll is one AgentToServer message answered by one ServerToAgent.
  app.post('/v1/opamp', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
    const mt = mediaType(req);
    if (!isProtobufType(mt)) throw unsupportedType(mt, 'application/x-protobuf (OpAMP over HTTP)');
    const principal = await authenticateIntake(ctx, req);
    const { buffer } = await decodeBody(req, limits);
    let msg;
    try {
      msg = decodeAgentToServer(buffer);
    } catch (err) {
      return sendOpampError(reply, 400, new Uint8Array(0), ServerErrorResponseType.BadRequest, `Malformed AgentToServer message: ${(err as Error).message}`);
    }
    try {
      const out = await handleAgentMessage(ctx, msg, principal);
      return reply.code(200).header('content-type', 'application/x-protobuf').send(encodeServerToAgent(out));
    } catch (err) {
      if (err instanceof OpampBadRequest) return sendOpampError(reply, 400, msg.instanceUid, ServerErrorResponseType.BadRequest, err.message);
      if (err instanceof HttpError) throw err;
      ctx.log.error('OpAMP message failed', err);
      reply.header('retry-after', '30');
      return sendOpampError(reply, 503, msg.instanceUid, ServerErrorResponseType.Unavailable, 'The server could not process the message; try again later');
    }
  });

  // SDK remote configuration: sampling, log level and feature toggles for one service.
  app.get('/v1/fleet/sdk-config', async (req, reply) => {
    const principal = await authenticateIntake(ctx, req);
    const q = parse(sdkQuery, req.query);
    const res = await pollSdkConfig(
      ctx,
      { service: q.service, env: q.env, version: q.version, sdk: q.sdk, sdkVersion: q.sdk_version, language: q.language, host: q.host },
      principal,
    );
    reply.header('etag', `"${res.etag}"`).header('cache-control', 'private, max-age=60');
    const match = String(req.headers['if-none-match'] ?? '')
      .split(',')
      .map(unquote)
      .filter(Boolean);
    if (match.includes(res.etag) || match.includes('*')) return reply.code(304).send();
    return res;
  });
};
