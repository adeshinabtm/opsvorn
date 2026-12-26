// Root-level dev tools endpoints with their own authentication:
// - POST /webhooks/:provider/:token: signed webhooks from GitHub, GitLab, flag tools… (token in the URL + provider signature)
// - POST /intake/v1/deployments, /intake/v1/ci/pipelines, /intake/v1/ci/junit: ingest-key intake
// - POST /api/v2/ci/pipeline, /api/v2/dora/{deployment,failure,incident}: Datadog-compatible
//   intake (ingest key as DD-API-KEY), answering with Datadog's JSON:API bodies
import crypto from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from '../auth';
import { errorMessage, HttpError } from '../lib/util';
import { storeCoverage } from '../quality/reports';
import { decodeBody, type IntakeLimits, isJsonType, mediaType, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { ingestTests, locateRun } from '../telemetry/devtools/ci';
import { assembleCiEvents, failureChangeEvents, parseCiPipelineEvents, parseDoraDeployment, parseDoraFailure, PendingCiEvents } from '../telemetry/devtools/datadog';
import { attributeIncident } from '../telemetry/devtools/deployments';
import { parseDeploymentsBody, parsePipelinesBody, type Parsed } from '../telemetry/devtools/generic';
import { ingestNormalized } from '../telemetry/devtools/ingest';
import { apiSource, findByToken } from '../telemetry/devtools/integrations';
import { parseJunit, XmlError } from '../telemetry/devtools/junit';
import { emptyNormalized, type DeploymentEvent, type PipelineRecord } from '../telemetry/devtools/model';
import type { HeaderMap } from '../telemetry/devtools/providers/common';
import { normalizeRepo } from '../telemetry/devtools/repo';
import { str } from '../telemetry/devtools/util';
import { resolveEnv } from '../telemetry/devtools/resolve';
import { processWebhook } from '../telemetry/devtools/webhooks';
import { recordChangeEvents } from '../telemetry/intake/changes';
import { parse, type Deps, type Routes } from './helpers';

const MB = 1024 * 1024;
export const WEBHOOK_LIMITS: IntakeLimits = { maxBodyBytes: 5 * MB, maxDecompressedBytes: 5 * MB };
export const DEVTOOLS_INTAKE_LIMITS: IntakeLimits = { maxBodyBytes: 10 * MB, maxDecompressedBytes: 50 * MB };

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/** `{error}` for Opsvorn's own endpoints; Datadog's `{errors: [{status, title, detail}]}` for its API. */
function errorHandler(ctx: Deps['ctx'], limits: IntakeLimits, style: 'opsvorn' | 'jsonapi' = 'opsvorn') {
  return (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = `Request body exceeds ${Math.round(limits.maxBodyBytes / MB)} MB`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // URLs carry tokens or keys: log the route pattern only, never the URL or the body.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'devtools intake'} failed: ${errorMessage(err)}`);
      message = 'Internal server error';
    }
    if (status === 429 || status === 503) reply.header('retry-after', '30');
    if (style === 'jsonapi') return reply.code(status).send({ errors: [{ status: String(status), title: STATUS_TITLES[status] ?? 'Error', detail: message }] });
    return reply.code(status).send({ error: message });
  };
}

function lowerHeaders(req: FastifyRequest): HeaderMap {
  const out: HeaderMap = {};
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = v;
  return out;
}

/** Webhooks scope: no session or ingest-key auth; the URL token selects the integration and the provider signature proves the sender. */
function webhookRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);
  registerRawBodies(app, WEBHOOK_LIMITS);
  app.setErrorHandler(errorHandler(ctx, WEBHOOK_LIMITS));

  app.post('/webhooks/:provider/:token', { bodyLimit: WEBHOOK_LIMITS.maxBodyBytes }, async (req, reply) => {
    const { provider, token } = req.params as { provider: string; token: string };
    limiter.check(`${provider}/${token.slice(0, 64)}`);
    const row = await findByToken(ctx, provider, token);
    if (!row) return reply.code(404).send({ error: 'Unknown webhook URL: check the integration in Opsvorn (Data sources → Dev tools)' });
    const { buffer } = await decodeBody(req, WEBHOOK_LIMITS);
    const out = await processWebhook(ctx, row, { headers: lowerHeaders(req), body: buffer, now: Date.now() });
    return reply.code(out.status).send(out.body);
  });
}

/** Ingest-key authentication, body decoding and the error style shared by the intake scopes. */
function intakeScope(app: FastifyInstance, ctx: Deps['ctx'], style: 'opsvorn' | 'jsonapi') {
  const limits = DEVTOOLS_INTAKE_LIMITS;
  registerRawBodies(app, limits);
  app.addHook('onRequest', async (req) => {
    await authenticateIntake(ctx, req);
  });
  app.setErrorHandler(errorHandler(ctx, limits, style));
  return {
    limits,
    body: { bodyLimit: limits.maxBodyBytes },
    async json(req: FastifyRequest): Promise<unknown> {
      const mt = mediaType(req);
      if (mt && !isJsonType(mt) && mt !== 'text/plain') throw new HttpError(415, `Unsupported content type "${mt}": send application/json`);
      const { buffer } = await decodeBody(req, limits);
      return parseJsonBody(buffer);
    },
  };
}

function reject<T>(parsed: Parsed<T>): never {
  throw new HttpError(400, parsed.errors.slice(0, 5).join('; ') || 'No valid records in payload');
}

const optional = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
const commit = z.string().trim().toLowerCase().regex(/^[0-9a-f]{7,64}$/, 'must be a hex commit id');

const zCoverage = z.object({
  repositoryUrl: z.string().trim().min(1).max(500),
  sha: commit,
  branch: optional(300),
  base: commit.nullish().transform((v) => v ?? null),
  baseBranch: optional(300),
  pr: z.number().int().positive().nullish().transform((v) => v ?? null),
  flag: z.string().trim().max(100).nullish().transform((v) => v ?? ''),
  files: z.array(z.string().max(1000)).max(200_000).nullish().transform((v) => v ?? null),
  changes: z.record(z.string().max(1000), z.array(z.tuple([z.number().int().min(1), z.number().int().min(1)])).max(5000)).nullish().transform((v) => v ?? null),
  reports: z.array(z.object({ name: z.string().max(300).default('report'), text: z.string() })).min(1, 'Send at least one report').max(200),
});

/** Ingest-key scope: Opsvorn-native deployment, pipeline, JUnit and coverage intake. */
function intakeKeyRoutes(app: FastifyInstance, { ctx }: Deps) {
  const { limits, body, json } = intakeScope(app, ctx, 'opsvorn');

  app.post('/intake/v1/deployments', body, async (req, reply) => {
    const now = Date.now();
    const parsed = parseDeploymentsBody(await json(req), now);
    if (!parsed.items.length) reject<DeploymentEvent>(parsed);
    const out = await ingestNormalized(ctx, apiSource('api'), { ...emptyNormalized('deployment'), deployments: parsed.items }, { now });
    return reply.code(202).send({ accepted: parsed.items.length, deployments: out.deploymentIds, errors: parsed.errors });
  });

  app.post('/intake/v1/ci/pipelines', body, async (req, reply) => {
    const now = Date.now();
    const parsed = parsePipelinesBody(await json(req), now);
    if (!parsed.items.length) reject<PipelineRecord>(parsed);
    const out = await ingestNormalized(ctx, apiSource('api'), { ...emptyNormalized('pipeline'), pipelines: parsed.items }, { now });
    return reply.code(202).send({ accepted: parsed.items.length, runs: out.runIds, jobs: out.produced.jobs ?? 0, tests: out.produced.tests ?? 0, errors: parsed.errors });
  });

  app.post('/intake/v1/ci/junit', body, async (req, reply) => {
    const now = Date.now();
    const q = (req.query ?? {}) as Record<string, unknown>;
    const repoUrl = str(q.repository_url, 500);
    if (!repoUrl || !normalizeRepo(repoUrl)) throw new HttpError(400, 'Query parameter "repository_url" is required (e.g. https://github.com/acme/checkout)');
    const sha = str(q.sha, 64);
    if (sha && !/^[0-9a-f]{7,64}$/i.test(sha)) throw new HttpError(400, '"sha" must be a hex commit id');
    const { buffer } = await decodeBody(req, limits);
    let report;
    try {
      report = parseJunit(buffer.toString('utf8'));
    } catch (err) {
      if (err instanceof XmlError) throw new HttpError(400, `Invalid JUnit XML: ${err.message}`);
      throw err;
    }
    if (!report.tests.length) throw new HttpError(400, 'No test cases found in the report');
    const target = await locateRun(ctx, {
      repoUrl,
      service: str(q.service, 200),
      branch: str(q.branch, 300),
      sha,
      pipeline: str(q.pipeline, 300),
      runId: str(q.run_id, 200),
      job: str(q.job, 300),
    });
    const stored = await ingestTests(
      ctx,
      { repo: target.repo, service: str(q.service, 200), pipelineRunId: target.runRowId, jobId: target.jobRowId, sha: target.sha, branch: target.branch, ts: Math.min(target.finishedAt ?? now, now) },
      report.tests,
      now,
    );
    return reply.code(202).send({
      accepted: stored,
      failed: report.tests.filter((t) => t.status === 'failed').length,
      suites: report.suites,
      truncated: report.truncated,
      attachedToRun: target.runRowId,
    });
  });

  // Either a JSON envelope with several reports, or one report as the body and the rest in the query.
  app.post('/intake/v1/ci/coverage', body, async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const { buffer } = await decodeBody(req, limits);
    const single = q.repository_url !== undefined || q.sha !== undefined;
    const up = parse(
      zCoverage,
      single
        ? { repositoryUrl: q.repository_url, sha: q.sha, branch: q.branch, base: q.base, baseBranch: q.base_branch, pr: q.pr ? Number(q.pr) : null, flag: q.flag, reports: [{ name: str(q.name, 300) ?? 'report', text: buffer.toString('utf8') }] }
        : parseJsonBody(buffer),
    );
    if (!normalizeRepo(up.repositoryUrl)) throw new HttpError(400, '"repositoryUrl" must be the address of a repository (e.g. https://github.com/acme/checkout)');
    const stored = await storeCoverage(ctx, up);
    return reply.code(202).send({ ...stored, url: `${ctx.config.baseUrl}/quality/coverage/${stored.id}` });
  });
}

/** Datadog-compatible scope: CI Visibility pipeline events and DORA deployments and failures. */
function datadogRoutes(app: FastifyInstance, { ctx }: Deps) {
  const { body, json } = intakeScope(app, ctx, 'jsonapi');
  const source = () => apiSource('datadog');
  const pending = new PendingCiEvents();

  app.post('/api/v2/ci/pipeline', body, async (req, reply) => {
    const now = Date.now();
    const batch = parseCiPipelineEvents(await json(req));
    const accepted = batch.pipelines.length + batch.jobs.length + batch.steps.length + batch.stages;
    if (!accepted) throw new HttpError(400, batch.errors.slice(0, 5).join('; ') || 'No pipeline events in payload');
    const pipelines = await assembleCiEvents(ctx, 'datadog', batch, pending, now);
    const out = pipelines.length ? await ingestNormalized(ctx, source(), { ...emptyNormalized('pipeline'), pipelines }, { now }) : null;
    // Datadog answers 202 {}; `meta` (allowed by JSON:API) tells curl users what Opsvorn did.
    return reply.code(202).send({ meta: { accepted, runs: [...new Set(out?.runIds ?? [])], waiting: pending.size, errors: batch.errors } });
  });

  app.post('/api/v2/dora/deployment', body, async (req, reply) => {
    const now = Date.now();
    const raw = await json(req);
    const parsed = parseDoraDeployment(raw);
    if (!parsed.items.length) reject(parsed);
    const data = [];
    for (const ev of parsed.items) {
      const out = await ingestNormalized(ctx, source(), { ...emptyNormalized('dora_deployment'), deployments: [ev] }, { now });
      data.push({ id: ev.externalId?.replace(/^dd:/, '') ?? out.deploymentIds[0] ?? crypto.randomUUID(), type: 'dora_deployment' });
    }
    return reply.code(200).send({ data: Array.isArray((raw as { data?: unknown }).data) ? data : data[0] });
  });

  async function doraFailure(req: FastifyRequest, reply: FastifyReply) {
    const now = Date.now();
    const raw = await json(req);
    const parsed = parseDoraFailure(raw);
    if (!parsed.items.length) reject(parsed);
    const src = source();
    const data = [];
    const deployments: string[] = [];
    for (const f of parsed.items) {
      deployments.push(...(await attributeIncident(ctx, src, f, now)));
      await recordChangeEvents(ctx, failureChangeEvents(f, f.env ? resolveEnv(src.config, f.env) : null));
      data.push({ id: f.key, type: 'dora_failure' });
    }
    return reply.code(200).send({ data: Array.isArray((raw as { data?: unknown }).data) ? data : data[0], meta: { deployments } });
  }
  app.post('/api/v2/dora/failure', body, doraFailure);
  // Deprecated by Datadog in favor of /failure; same body and answer.
  app.post('/api/v2/dora/incident', body, doraFailure);
}

export const devtoolsIntakeRoutes: Routes = async (app, deps) => {
  await app.register(async (scope) => webhookRoutes(scope, deps));
  await app.register(async (scope) => intakeKeyRoutes(scope, deps));
  await app.register(async (scope) => datadogRoutes(scope, deps));
};
