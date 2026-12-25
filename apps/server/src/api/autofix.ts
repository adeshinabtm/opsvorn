// Autofix API under /api/v1/autofix: fix sessions that turn a production signal (an error, a failing
// or flaky test, a security finding, a slow query, a rightsizing recommendation) into a root cause and
// a validated patch, opened as a draft pull request after approval; plus the policy, the GitHub and
// GitLab connections and the metrics.
//
// Roles: viewers read; responders start, retry and refresh sessions; the policy's open role (responder
// by default) approves or rejects patches; admins manage the policy and connections (tokens are
// write-only).
import { z } from 'zod';
import { requireRole } from '../auth';
import { connectionPatchSchema, connectionSchema, createConnection, deleteConnection, getPolicy, listConnections, policySchema, savePolicy, testConnection, updateConnection } from '../autofix/connections';
import { autofixMetrics, autofixOverview } from '../autofix/metrics';
import { approveSession, createSession, getSession, listSessions, refreshSession, rejectSession, retrySession, sessionsFor } from '../autofix/sessions';
import { badRequest } from '../lib/util';
import { AUTOFIX_RETRY_STEPS, AUTOFIX_SOURCES, AUTOFIX_STATUSES, type AutofixStatus } from '../shared/autofix';
import { audit, parse, pid, type Routes, zId } from './helpers';

// ---------------------------------------------------------------- schemas

const zText = (max: number) => z.string().trim().max(max);
const MAX_FILE_CHARS = 400_000;
const MAX_FILES_TOTAL = 4_000_000;
const BODY_LIMIT = 6 * 2 ** 20;

const zFinding = z.object({
  rule: z.string().trim().min(1, 'The finding needs a rule').max(500),
  severity: zText(50).optional(),
  message: zText(4000).optional(),
  file: zText(500).nullable().optional(),
  line: z.number().int().min(1).max(10_000_000).nullable().optional(),
  package: zText(300).nullable().optional(),
  version: zText(100).nullable().optional(),
  fixedVersion: zText(100).nullable().optional(),
  ecosystem: zText(50).nullable().optional(),
  cve: zText(100).nullable().optional(),
});

const zPayload = z.object({
  title: zText(300).optional(),
  service: zText(200).optional(),
  env: zText(100).optional(),
  version: zText(200).optional(),
  errorType: zText(300).optional(),
  message: zText(10_000).optional(),
  stack: z.string().max(200_000).optional(),
  logs: z.array(z.string().max(4000)).max(200).optional(),
  variables: z
    .array(z.object({ name: z.string().trim().min(1).max(200), value: z.string().max(4000), frame: z.number().int().min(0).max(1000).optional() }))
    .max(100)
    .optional(),
  test: z
    .object({
      suite: zText(500).optional(),
      name: z.string().trim().min(1, 'The test needs a name').max(1000),
      file: zText(500).optional(),
      error: z.string().max(20_000).optional(),
      flaky: z.boolean().optional(),
    })
    .optional(),
  finding: zFinding.optional(),
  file: zText(500).optional(),
  line: z.number().int().min(1).max(10_000_000).optional(),
  files: z
    .array(z.object({ path: z.string().trim().min(1).max(500), content: z.string().max(MAX_FILE_CHARS, `A file can have at most ${MAX_FILE_CHARS} characters`) }))
    .max(20, 'At most 20 files')
    .refine((fs) => fs.reduce((n, f) => n + f.content.length, 0) <= MAX_FILES_TOTAL, 'The files add up to more than 4 MB')
    .optional(),
});

const zCreate = z.object({
  source: z.enum(AUTOFIX_SOURCES),
  sourceRef: zText(500).optional(),
  repo: zText(300).optional(),
  ref: zText(200).optional(),
  incidentId: zId.optional(),
  payload: zPayload.optional(),
});

const zList = z.object({
  status: zText(300).optional(),
  source: z.enum(AUTOFIX_SOURCES).optional(),
  q: zText(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const zWait = z.object({ wait: z.enum(['true', 'false', '1', '0']).optional() });
const waitFlag = (q: unknown) => {
  const w = parse(zWait, q).wait;
  return w === 'true' || w === '1';
};

function statusFilter(raw: string | undefined): AutofixStatus[] | 'active' | undefined {
  if (!raw) return undefined;
  if (raw === 'active') return 'active';
  const out = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = out.filter((s) => !(AUTOFIX_STATUSES as readonly string[]).includes(s));
  if (bad.length) throw badRequest(`Unknown status: ${bad.join(', ')}`);
  return out as AutofixStatus[];
}

// ---------------------------------------------------------------- routes

export const autofixRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/autofix/overview', viewer, async () => autofixOverview(ctx));
  app.get('/autofix/metrics', viewer, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    return autofixMetrics(ctx, days);
  });

  // ---- sessions

  app.get('/autofix/sessions', viewer, async (req) => {
    const q = parse(zList, req.query);
    return listSessions(ctx, { status: statusFilter(q.status), source: q.source, q: q.q, limit: q.limit, offset: q.offset });
  });

  // Sessions started from one problem, for the "Fix with Opsvorn" buttons on other pages.
  app.get('/autofix/sessions/for', viewer, async (req) => {
    const q = parse(z.object({ source: z.enum(AUTOFIX_SOURCES), sourceRef: z.string().trim().min(1).max(500) }), req.query);
    return { sessions: await sessionsFor(ctx, q.source, q.sourceRef) };
  });

  app.post('/autofix/sessions', { ...responder, bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const body = parse(zCreate, req.body);
    const { session, created } = await createSession(ctx, req.user!, body, { wait: waitFlag(req.query) });
    if (created) await audit(ctx, req, 'autofix.create', 'autofix_session', session.id, { source: body.source, sourceRef: body.sourceRef ?? null, repo: body.repo ?? null });
    return reply.code(created ? 201 : 200).send({ ...session, created });
  });

  app.get('/autofix/sessions/:id', viewer, async (req) => getSession(ctx, pid(req), req.user!));

  // The policy's open role is checked by each action.
  app.post('/autofix/sessions/:id/approve', viewer, async (req) => {
    const s = await approveSession(ctx, pid(req), req.user!, { wait: waitFlag(req.query) });
    await audit(ctx, req, 'autofix.approve', 'autofix_session', s.id, { repo: s.repo });
    return s;
  });

  app.post('/autofix/sessions/:id/reject', viewer, async (req) => {
    const { reason } = parse(z.object({ reason: zText(2000).optional() }), req.body);
    const s = await rejectSession(ctx, pid(req), req.user!, reason || null);
    await audit(ctx, req, 'autofix.reject', 'autofix_session', s.id, reason ? { reason } : undefined);
    return s;
  });

  app.post('/autofix/sessions/:id/retry', responder, async (req) => {
    const { step } = parse(z.object({ step: z.enum(AUTOFIX_RETRY_STEPS) }), req.body);
    const s = await retrySession(ctx, pid(req), req.user!, step, { wait: waitFlag(req.query) });
    await audit(ctx, req, 'autofix.retry', 'autofix_session', s.id, { step });
    return s;
  });

  app.post('/autofix/sessions/:id/refresh', responder, async (req) => refreshSession(ctx, pid(req), req.user!));

  // ---- policy

  app.get('/autofix/policy', viewer, async () => getPolicy(ctx));
  app.put('/autofix/policy', admin, async (req) => {
    const patch = parse(policySchema, req.body);
    const policy = await savePolicy(ctx, patch);
    await audit(ctx, req, 'autofix.policy', 'setting', 'autofix.policy', { fields: Object.keys(patch) });
    return policy;
  });

  // ---- connections

  app.get('/autofix/connections', viewer, async () => ({ connections: await listConnections(ctx) }));

  app.post('/autofix/connections', admin, async (req, reply) => {
    const c = await createConnection(ctx, parse(connectionSchema, req.body), req.user?.id ?? null);
    await audit(ctx, req, 'autofix.connection.create', 'autofix_connection', c.id, { name: c.name, provider: c.provider, apiUrl: c.apiUrl });
    return reply.code(201).send(c);
  });

  app.patch('/autofix/connections/:id', admin, async (req) => {
    const patch = parse(connectionPatchSchema, req.body);
    const c = await updateConnection(ctx, pid(req), patch);
    const fields = Object.keys(patch).map((k) => (k === 'token' ? (patch.token ? 'token' : 'token cleared') : k));
    await audit(ctx, req, 'autofix.connection.update', 'autofix_connection', c.id, { fields });
    return c;
  });

  app.delete('/autofix/connections/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteConnection(ctx, id);
    await audit(ctx, req, 'autofix.connection.delete', 'autofix_connection', id);
    return reply.code(204).send();
  });

  app.post('/autofix/connections/:id/test', admin, async (req) => testConnection(ctx, pid(req)));
};
