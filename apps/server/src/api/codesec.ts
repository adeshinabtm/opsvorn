// Code security. `codeSecRoutes` (under /api/v1/code-security): overview, repositories, scans (JSON file
// maps and tarballs from opsvorn-scan, SARIF imports, local paths for admins), findings triage, the CI gate,
// rules (built-in toggles and custom YAML rules), secrets (masked), settings, SARIF export and the CLI.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { refreshRepoContext } from '../security/code/context';
import { fromDirectory, fromFileMap, fromTarball, HISTORY_BYTES, TarError } from '../security/code/files';
import { evaluateGate, gateForCommit } from '../security/code/gate';
import { exportSarif, SarifError } from '../security/code/sarif';
import { resolveLocalRoot, SCAN_SOURCES, type ScanInput, type ScanRequest, stopScans, submitScan } from '../security/code/scan';
import { listDetectors } from '../security/code/secrets';
import {
  createCustomRules,
  deleteCustomRule,
  getCodeSecSettings,
  listRules,
  saveCodeSecSettings,
  updateCustomRule,
  updateRuleState,
  validateCustomRules,
} from '../security/code/settings';
import {
  type Actor,
  addComment,
  deleteRepo,
  FINDING_SORTS,
  type FindingFilter,
  type FindingPatch,
  findingsForSarif,
  getFinding,
  getRepoDetail,
  getScan,
  listFindings,
  listRepos,
  listScans,
  overview,
  secretsSummary,
  updateFindings,
  updateRepo,
} from '../security/code/store';
import { CODE_LANGUAGES, CODE_SEVERITIES, FINDING_STATES, type FindingState, normalizeCwe } from '../shared/codesec';
import { VERSION } from '../version';
import { audit, parse, pid, type Routes, zId } from './helpers';

const P = '/code-security';
/** Largest upload body: a JSON file map, a tarball or a SARIF log. */
export const UPLOAD_BODY_LIMIT = 24 * 1024 * 1024;
/** Largest SARIF log after gunzip. */
const SARIF_MAX_BYTES = 64 * 1024 * 1024;
const BINARY_TYPES = ['application/gzip', 'application/x-gzip', 'application/x-tar', 'application/x-compressed-tar', 'application/octet-stream'];
const CLI_PATH = fileURLToPath(new URL('../../../../tools/opsvorn-scan/opsvorn-scan.mjs', import.meta.url));

// ---------------------------------------------------------------- parameters

/** Optional parameter: an empty or null value counts as absent. */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
const zText = (max: number) => opt(z.string().trim().max(max));
const zBool = opt(z.union([z.boolean(), z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')]));
const zList = <T extends string>(values: readonly T[], what: string) =>
  opt(
    z
      .string()
      .max(500)
      .transform((s, c) => {
        const list = [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];
        const bad = list.find((v) => !values.includes(v as T));
        if (bad) {
          c.addIssue({ code: 'custom', message: `Unknown ${what} ${JSON.stringify(bad.slice(0, 40))}` });
          return z.NEVER;
        }
        return list as T[];
      }),
  );
const zRuleId = z.string().trim().min(1).max(200).regex(/^[\w.\-/:@]+$/, 'Invalid rule id');
const ruleParams = z.object({ id: zRuleId });

/** Repository, branch, commit and pull request of an upload (query string or JSON body). */
const zMetaShape = {
  repo: z.string().trim().min(1, 'repo is required').max(200),
  url: zText(500),
  branch: zText(255),
  defaultBranch: zText(255),
  commit: zText(64),
  baseBranch: zText(255),
  baseCommit: zText(64),
  pr: opt(z.coerce.number().int().min(1).max(1_000_000_000)),
  prTitle: zText(1000),
  source: opt(z.enum(SCAN_SOURCES)),
};
const zUploadQuery = z.object({ ...zMetaShape, wait: zBool, history: zBool, secrets: zBool, sast: zBool });
const zWaitQuery = z.object({ wait: zBool }).passthrough();

const zFileEntry = z.object({ path: z.string().max(4096), content: z.string(), encoding: z.enum(['utf8', 'base64']).optional() });
const zScanBody = z.object({
  ...zMetaShape,
  files: z.union([z.record(z.string().max(4096), z.string()), z.array(zFileEntry).max(50_000)]),
  history: opt(z.string().max(HISTORY_BYTES)),
  secrets: z.boolean().optional(),
  sast: z.boolean().optional(),
  wait: z.boolean().optional(),
});
const zLocalBody = z.object({ ...zMetaShape, path: z.string().trim().min(1).max(4096), secrets: z.boolean().optional(), sast: z.boolean().optional(), wait: z.boolean().optional() });

const zFindingQuery = z.object({
  repo: opt(zId),
  branch: zText(255),
  scan: opt(zId),
  onlyNew: zBool,
  state: zText(200),
  severity: zList(CODE_SEVERITIES, 'severity'),
  kind: opt(z.enum(['sast', 'secret'])),
  rule: zText(200),
  tool: zText(100),
  cwe: zText(300),
  language: opt(z.enum([...CODE_LANGUAGES, 'other'])),
  reachable: zBool,
  assignee: opt(z.union([zId, z.literal('none')])),
  q: zText(200),
  path: zText(500),
  slaBreached: zBool,
  secret: opt(z.string().regex(/^[0-9a-f]{8,64}$/, 'Invalid secret hash')),
  sort: opt(z.enum(FINDING_SORTS)),
  limit: opt(z.coerce.number().int().min(1).max(500)),
  offset: opt(z.coerce.number().int().min(0).max(1_000_000)),
});

const zScanQuery = z.object({
  repo: opt(zId),
  branch: zText(255),
  pr: opt(z.coerce.number().int().min(1)),
  commit: zText(64),
  status: opt(z.enum(['queued', 'running', 'completed', 'failed'])),
  kind: opt(z.enum(['sast', 'sarif', 'history'])),
  limit: opt(z.coerce.number().int().min(1).max(200)),
  offset: opt(z.coerce.number().int().min(0).max(1_000_000)),
});

const zPolicyPatch = z
  .object({
    failOn: z.array(z.enum(CODE_SEVERITIES)).max(5).optional(),
    failOnSecrets: z.boolean().optional(),
    onlyNew: z.boolean().optional(),
    productionOnly: z.boolean().optional(),
  })
  .strict();
const zGateBody = z.object({
  repo: z.string().trim().min(1).max(200),
  commit: z.string().trim().regex(/^[0-9a-fA-F]{4,64}$/, 'commit must be a hexadecimal SHA'),
  pr: opt(z.coerce.number().int().min(1).max(1_000_000_000)),
  policy: zPolicyPatch.optional(),
});
const zGateQuery = zGateBody.omit({ policy: true });

const patchShape = {
  ignore: z
    .object({
      reason: z.enum(['false_positive', 'accepted_risk', 'used_in_tests', 'revoked']),
      comment: z.string().trim().max(2000).nullish(),
      until: z.string().trim().max(40).nullish(),
    })
    .strict()
    .nullable()
    .optional(),
  assigneeId: zId.nullable().optional(),
  severity: z.enum(CODE_SEVERITIES).nullable().optional(),
};
const zFindingPatch = z.object(patchShape).strict();
const zBulkPatch = z.object({ ids: z.array(zId).min(1).max(200), ...patchShape }).strict();
const zComment = z.object({ text: z.string().trim().min(1).max(4000) }).strict();

const zRepoPatch = z
  .object({
    services: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    defaultBranch: z.string().trim().min(1).max(255).optional(),
    team: z.string().trim().max(200).nullable().optional(),
    url: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
const zRuleSource = z.object({ source: z.string().min(1).max(200_000) }).strict();

// ---------------------------------------------------------------- helpers

const actorOf = (req: FastifyRequest): Actor => ({ userId: req.user?.id ?? null, name: req.user?.name ?? 'API' });

function scanRequest(m: z.infer<typeof zUploadQuery> | z.infer<typeof zScanBody> | z.infer<typeof zLocalBody>, source: ScanRequest['source']): ScanRequest {
  return {
    repo: m.repo,
    url: m.url ?? null,
    branch: m.branch ?? null,
    defaultBranch: m.defaultBranch ?? null,
    commit: m.commit ?? null,
    baseBranch: m.baseBranch ?? null,
    baseCommit: m.baseCommit ?? null,
    pr: m.pr ?? null,
    prTitle: m.prTitle ?? null,
    source: m.source ?? source,
  };
}

function findingFilter(raw: unknown): FindingFilter {
  const q = parse(zFindingQuery, raw);
  let state: FindingFilter['state'];
  if (q.state === 'all' || q.state === 'active') state = q.state;
  else if (q.state) {
    const list = [...new Set(q.state.split(',').map((s) => s.trim()).filter(Boolean))];
    const bad = list.find((s) => !(FINDING_STATES as readonly string[]).includes(s));
    if (bad) throw badRequest(`Unknown state ${JSON.stringify(bad.slice(0, 40))}`);
    state = list as FindingState[];
  }
  const cwe = q.cwe
    ? q.cwe
        .split(',')
        .map((c) => normalizeCwe(c.trim()))
        .filter((c): c is string => !!c)
    : undefined;
  return {
    repoId: q.repo,
    branch: q.branch,
    scanId: q.scan,
    onlyNew: q.onlyNew,
    state,
    severity: q.severity,
    kind: q.kind,
    ruleId: q.rule,
    tool: q.tool,
    cwe: cwe?.length ? cwe : undefined,
    language: q.language,
    reachable: q.reachable,
    assigneeId: q.assignee,
    q: q.q,
    path: q.path,
    slaBreached: q.slaBreached,
    secretHash: q.secret,
    sort: q.sort,
    limit: q.limit,
    offset: q.offset,
  };
}

function toPatch(p: z.infer<typeof zFindingPatch>): FindingPatch {
  const patch: FindingPatch = {};
  if (p.ignore !== undefined) patch.ignore = p.ignore && { reason: p.ignore.reason, comment: p.ignore.comment ?? null, until: p.ignore.until ?? null };
  if (p.assigneeId !== undefined) patch.assigneeId = p.assigneeId;
  if (p.severity !== undefined) patch.severity = p.severity;
  if (!Object.keys(patch).length) throw badRequest('Nothing to update');
  return patch;
}

/** Parses a SARIF upload: a JSON document, a `{ sarif, ...metadata }` wrapper, or gzip of either. */
function sarifPayload(body: unknown): { doc: unknown; meta: Record<string, unknown> } {
  let value = body;
  if (Buffer.isBuffer(value)) {
    let buf = value;
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try {
        buf = gunzipSync(buf, { maxOutputLength: SARIF_MAX_BYTES });
      } catch {
        throw badRequest(`Invalid gzip data or SARIF larger than ${SARIF_MAX_BYTES / 1024 / 1024} MB`);
      }
    }
    try {
      value = JSON.parse(buf.toString('utf8'));
    } catch {
      throw badRequest('The SARIF upload is not valid JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('Expected a SARIF 2.1.0 log');
  const obj = value as Record<string, unknown>;
  if ('runs' in obj) return { doc: obj, meta: {} };
  if ('sarif' in obj) {
    const { sarif, ...meta } = obj;
    if (typeof sarif === 'string') {
      // GitHub's upload API format: base64 of a gzipped log.
      return { doc: sarifPayload(Buffer.from(sarif, 'base64')).doc, meta };
    }
    return { doc: sarif, meta };
  }
  throw badRequest('Expected a SARIF 2.1.0 log (an object with "runs")');
}

function sendSubmit(reply: FastifyReply, res: Awaited<ReturnType<typeof submitScan>>) {
  return reply.code(res.gate ? 200 : 202).send(res);
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'opsvorn';

// ---------------------------------------------------------------- routes

/** Routes under /api/v1/code-security (session or API-key auth). */
export const codeSecRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  // Uploads authenticate before the (large) body is read.
  const uploader = { onRequest: requireRole(ctx, 'responder'), bodyLimit: UPLOAD_BODY_LIMIT };
  const adminUpload = { onRequest: requireRole(ctx, 'admin'), bodyLimit: UPLOAD_BODY_LIMIT };

  app.addContentTypeParser(BINARY_TYPES, { parseAs: 'buffer', bodyLimit: UPLOAD_BODY_LIMIT }, (_req, body, done) => done(null, body));
  // Queued scans stop before the database closes (tests and the API-only server do not run the engine).
  app.addHook('onClose', async () => stopScans(ctx));

  // ---- overview and repositories
  app.get(`${P}/overview`, viewer, async () => overview(ctx));

  app.get(`${P}/repos`, viewer, async () => ({ items: await listRepos(ctx) }));

  app.get(`${P}/repos/:id`, viewer, async (req) => getRepoDetail(ctx, pid(req)));

  app.patch(`${P}/repos/:id`, responder, async (req) => {
    const id = pid(req);
    const body = parse(zRepoPatch, req.body);
    const repo = await updateRepo(ctx, id, {
      services: body.services,
      defaultBranch: body.defaultBranch,
      team: body.team === undefined ? undefined : body.team || null,
      url: body.url === undefined ? undefined : body.url || null,
    });
    await audit(ctx, req, 'codesec.repo.update', 'codesec_repo', id, { name: repo.name, fields: Object.keys(body) });
    return repo;
  });

  app.delete(`${P}/repos/:id`, admin, async (req, reply) => {
    const id = pid(req);
    const repo = await deleteRepo(ctx, id);
    await audit(ctx, req, 'codesec.repo.delete', 'codesec_repo', id, { name: repo.name });
    return reply.code(204).send();
  });

  app.post(`${P}/repos/:id/context`, responder, async (req) => {
    const id = pid(req);
    const result = await refreshRepoContext(ctx, id);
    return { result, repo: await getRepoDetail(ctx, id) };
  });

  // ---- scans
  app.get(`${P}/scans`, viewer, async (req) => {
    const q = parse(zScanQuery, req.query);
    return listScans(ctx, q);
  });

  app.get(`${P}/scans/:id`, viewer, async (req) => getScan(ctx, pid(req)));

  app.get(`${P}/scans/:id/gate`, viewer, async (req) => evaluateGate(ctx, pid(req)));

  // JSON upload: { repo, branch?, commit?, pr?, files: { path: content } | [{ path, content, encoding? }], history? }.
  app.post(`${P}/scans`, uploader, async (req, reply) => {
    const body = parse(zScanBody, req.body);
    const query = parse(zWaitQuery, req.query);
    const settings = await getCodeSecSettings(ctx);
    const intake = fromFileMap(body.files, settings.excludes);
    if (!intake.files.length && !body.history) throw badRequest('No source files to scan (everything was excluded, binary or too large)');
    const input: ScanInput = { kind: 'files', intake, history: body.history ?? null, secrets: body.secrets, sast: body.sast };
    const res = await submitScan(ctx, scanRequest(body, 'api'), input, { userId: req.user?.id ?? null, wait: body.wait ?? query.wait ?? false });
    await audit(ctx, req, 'codesec.scan.upload', 'codesec_repo', res.scans[0]?.repoId ?? null, { repo: res.scans[0]?.repo, files: intake.files.length, bytes: intake.bytes });
    return sendSubmit(reply, res);
  });

  // Tarball upload (tar or tar.gz, as sent by opsvorn-scan); metadata in the query string.
  app.post(`${P}/scans/tarball`, uploader, async (req, reply) => {
    const q = parse(zUploadQuery, req.query);
    if (!Buffer.isBuffer(req.body)) throw badRequest('Send the archive with content-type application/gzip or application/x-tar');
    const settings = await getCodeSecSettings(ctx);
    let intake;
    try {
      intake = fromTarball(req.body, settings.excludes);
    } catch (err) {
      if (err instanceof TarError) throw badRequest(`Invalid archive: ${err.message}`);
      throw err;
    }
    const history = q.history === false ? null : (intake.history ?? null);
    delete intake.history;
    if (!intake.files.length && !history) throw badRequest('No source files to scan (everything was excluded, binary or too large)');
    const input: ScanInput = { kind: 'files', intake, history, secrets: q.secrets, sast: q.sast };
    const res = await submitScan(ctx, scanRequest(q, 'cli'), input, { userId: req.user?.id ?? null, wait: q.wait ?? false });
    await audit(ctx, req, 'codesec.scan.upload', 'codesec_repo', res.scans[0]?.repoId ?? null, {
      repo: res.scans[0]?.repo,
      files: intake.files.length,
      bytes: intake.bytes,
      history: !!history,
    });
    return sendSubmit(reply, res);
  });

  // Scans a directory on the server; only below OPSVORN_CODESEC_LOCAL_ROOTS (fixtures, mounted checkouts).
  app.post(`${P}/scans/local`, adminUpload, async (req, reply) => {
    const body = parse(zLocalBody, req.body);
    const root = await resolveLocalRoot(body.path);
    const settings = await getCodeSecSettings(ctx);
    const intake = await fromDirectory(root, settings.excludes);
    if (!intake.files.length) throw badRequest('No source files to scan in that directory');
    const input: ScanInput = { kind: 'files', intake, secrets: body.secrets, sast: body.sast };
    const res = await submitScan(ctx, scanRequest(body, 'local'), input, { userId: req.user?.id ?? null, wait: body.wait ?? false });
    await audit(ctx, req, 'codesec.scan.local', 'codesec_repo', res.scans[0]?.repoId ?? null, { repo: res.scans[0]?.repo, files: intake.files.length });
    return sendSubmit(reply, res);
  });

  // SARIF 2.1.0 import from any scanner; one scan per tool (run.tool.driver.name).
  app.post(`${P}/sarif`, uploader, async (req, reply) => {
    const { doc, meta } = sarifPayload(req.body);
    const q = parse(zUploadQuery, { ...meta, ...(req.query as Record<string, unknown>) });
    try {
      const res = await submitScan(ctx, scanRequest(q, 'upload'), { kind: 'sarif', doc }, { userId: req.user?.id ?? null, wait: q.wait ?? false });
      await audit(ctx, req, 'codesec.sarif.import', 'codesec_repo', res.scans[0]?.repoId ?? null, { repo: res.scans[0]?.repo, tools: res.scans.map((s) => s.tool) });
      return sendSubmit(reply, res);
    } catch (err) {
      if (err instanceof SarifError) return reply.code(400).send({ error: err.message, errors: err.errors.slice(0, 50) });
      throw err;
    }
  });

  app.get(`${P}/sarif`, viewer, async (req, reply) => {
    const filter = findingFilter(req.query);
    const { items, repo } = await findingsForSarif(ctx, filter);
    const doc = exportSarif(items, {
      toolVersion: VERSION,
      informationUri: `${ctx.config.baseUrl.replace(/\/+$/, '')}/code-security`,
      repoUrl: repo?.url ?? null,
      branch: filter.branch && filter.branch !== 'all' ? filter.branch : (repo?.defaultBranch ?? null),
      automationId: `opsvorn/${repo?.name ?? 'all'}`,
    });
    reply.header('content-type', 'application/sarif+json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${safeName(repo?.name ?? 'opsvorn')}.sarif"`);
    return JSON.stringify(doc, null, 2);
  });

  // ---- gate
  app.post(`${P}/gate`, viewer, async (req) => {
    const body = parse(zGateBody, req.body);
    return gateForCommit(ctx, { repo: body.repo, commit: body.commit.toLowerCase(), pr: body.pr ?? null, policy: body.policy ?? null });
  });

  app.get(`${P}/gate`, viewer, async (req) => {
    const q = parse(zGateQuery, req.query);
    return gateForCommit(ctx, { repo: q.repo, commit: q.commit.toLowerCase(), pr: q.pr ?? null });
  });

  // ---- findings
  app.get(`${P}/findings`, viewer, async (req) => listFindings(ctx, findingFilter(req.query)));

  app.get(`${P}/findings/:id`, viewer, async (req) => getFinding(ctx, pid(req)));

  app.patch(`${P}/findings`, responder, async (req) => {
    const body = parse(zBulkPatch, req.body);
    const { ids, ...rest } = body;
    const patch = toPatch(rest);
    const updated = await updateFindings(ctx, ids, patch, actorOf(req));
    await audit(ctx, req, 'codesec.finding.update', 'codesec_finding', ids.length === 1 ? ids[0] : null, { ids: ids.slice(0, 50), count: ids.length, fields: Object.keys(patch) });
    return { updated };
  });

  app.patch(`${P}/findings/:id`, responder, async (req) => {
    const id = pid(req);
    const patch = toPatch(parse(zFindingPatch, req.body));
    await updateFindings(ctx, [id], patch, actorOf(req));
    await audit(ctx, req, 'codesec.finding.update', 'codesec_finding', id, { fields: Object.keys(patch) });
    return getFinding(ctx, id);
  });

  app.post(`${P}/findings/:id/comments`, responder, async (req, reply) => {
    const id = pid(req);
    const { text } = parse(zComment, req.body);
    const event = await addComment(ctx, id, text, actorOf(req));
    return reply.code(201).send(event);
  });

  // ---- rules
  app.get(`${P}/rules`, viewer, async () => ({ items: await listRules(ctx) }));

  app.patch(`${P}/rules/:id`, admin, async (req) => {
    const { id } = parse(ruleParams, req.params);
    const rule = await updateRuleState(ctx, id, req.body, req.user?.id ?? null);
    await audit(ctx, req, 'codesec.rule.update', 'codesec_rule', id, { enabled: rule.enabled, severityOverride: rule.severityOverride });
    return rule;
  });

  app.post(`${P}/rules/validate`, responder, async (req) => {
    const { source } = parse(zRuleSource, req.body);
    const { valid, error, rules } = validateCustomRules(source);
    return { valid, error, rules };
  });

  app.post(`${P}/rules/custom`, admin, async (req, reply) => {
    const { source } = parse(zRuleSource, req.body);
    const rules = await createCustomRules(ctx, source, req.user?.id ?? null);
    await audit(ctx, req, 'codesec.rule.create', 'codesec_rule', rules[0]?.id ?? null, { ids: rules.map((r) => r.id) });
    return reply.code(201).send({ items: rules });
  });

  app.put(`${P}/rules/custom/:id`, admin, async (req) => {
    const { id } = parse(ruleParams, req.params);
    const { source } = parse(zRuleSource, req.body);
    const rule = await updateCustomRule(ctx, id, source);
    await audit(ctx, req, 'codesec.rule.update', 'codesec_rule', rule.id, { source: true });
    return rule;
  });

  app.delete(`${P}/rules/custom/:id`, admin, async (req, reply) => {
    const { id } = parse(ruleParams, req.params);
    await deleteCustomRule(ctx, id);
    await audit(ctx, req, 'codesec.rule.delete', 'codesec_rule', id);
    return reply.code(204).send();
  });

  // ---- secrets (masked previews and keyed hashes only)
  app.get(`${P}/secrets`, viewer, async (req) => {
    const q = parse(z.object({ repo: opt(zId), active: zBool }), req.query);
    return { items: await secretsSummary(ctx, { repoId: q.repo, active: q.active }) };
  });

  app.get(`${P}/detectors`, viewer, async () => ({ items: listDetectors() }));

  // ---- settings
  app.get(`${P}/settings`, viewer, async () => getCodeSecSettings(ctx));

  app.put(`${P}/settings`, admin, async (req) => {
    const settings = await saveCodeSecSettings(ctx, req.body);
    await audit(ctx, req, 'codesec.settings.update', 'codesec_settings', null, { fields: Object.keys((req.body as object) ?? {}) });
    return settings;
  });

  // ---- CLI download (zero-dependency Node.js script)
  app.get(`${P}/cli/opsvorn-scan.mjs`, viewer, async (_req, reply) => {
    let source: string;
    try {
      source = await readFile(process.env.OPSVORN_SCAN_CLI?.trim() || CLI_PATH, 'utf8');
    } catch {
      throw notFound('opsvorn-scan CLI');
    }
    reply.header('content-type', 'text/javascript; charset=utf-8');
    reply.header('content-disposition', 'attachment; filename="opsvorn-scan.mjs"');
    return source;
  });
};

/** Root-level routes: none (everything is under /api/v1/code-security). */
export const codeSecRootRoutes: Routes = () => {};
