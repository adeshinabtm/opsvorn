// Opsvorn as an MCP server: AI clients (VS Code / GitHub Copilot, Claude Desktop, Cursor…) connect to
// POST /mcp with an Opsvorn API key and get the assistant's tools, a few live resources and the prompt
// library. Streamable HTTP transport, stateless, JSON responses (no server-initiated messages).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../api/helpers';
import { RateLimiter, resolveUser, type AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import { errorMessage, HttpError } from '../lib/util';
import type { AiSettings } from '../shared/assistant';
import { VERSION } from '../version';
import { getDocument, listDocuments } from './documents';
import { findPrompt, listPrompts, usePrompt } from './prompts';
import { getAiSettings } from './settings';
import { absoluteUrl, type ToolCtx } from './tool-kit';
import { CitationBook, execTool, finishTool, getTool, inputSchema, resultText, toolsFor } from './tools';
import { recordUsage } from './usage';

export const MCP_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_PATH = '/mcp';

const limiter = new RateLimiter(300, 60_000);

const INSTRUCTIONS = [
  'Opsvorn is an observability and on-call platform: metrics, logs, traces (APM), uptime/API/browser/TLS monitors, SLOs, change events, alerts, on-call schedules and incidents.',
  'Use get_overview for "what is going on", get_service to check one service, list_services to rank services by errors or latency, get_change_events for "what changed", search_logs / find_traces / query_metrics for telemetry, and get_alert / get_incident / get_oncall for paging.',
  'Search syntax for logs and spans: service:checkout status:error @http.status_code:[500 TO 599] "free text". Metric queries: avg:http.server.duration{service:checkout} by {host}.',
  'Every result lists its sources with links to the Opsvorn UI; cite them. Write tools (ack_alert, add_incident_note, create_monitor, create_notebook) change Opsvorn immediately when called here, so confirm with the user first.',
].join('\n');

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type RpcId = string | number | null;

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const isId = (v: unknown): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const rpcError = (id: RpcId, code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0' as const, id, error: { code, message, ...(data === undefined ? {} : { data }) } });

const normalizeHost = (host: string | undefined) => (host ?? '').trim().toLowerCase().replace(/:(80|443)$/, '');

/** DNS-rebinding protection: a browser Origin must match the host it was sent to (or the base URL). */
function originAllowed(ctx: Ctx, req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  let host: string;
  try {
    host = normalizeHost(new URL(origin).host);
  } catch {
    return false;
  }
  const expected = [(req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim(), req.headers.host];
  try {
    expected.push(new URL(ctx.config.baseUrl).host);
  } catch {
    // no usable base URL
  }
  return expected.some((e) => e && normalizeHost(e) === host);
}

interface Session {
  ctx: Ctx;
  req: FastifyRequest;
  user: AuthUser;
  settings: AiSettings;
  protocol: string;
}

// ------------------------------------------------------------------------------------------ tools

function toolList(s: Session) {
  return toolsFor(s.user, s.settings.mcpWrites).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputSchema(t),
    annotations: {
      title: t.title,
      readOnlyHint: t.kind === 'read',
      destructiveHint: false,
      idempotentHint: t.kind === 'read',
      openWorldHint: false,
    },
  }));
}

async function callTool(s: Session, params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : '';
  const tool = getTool(name);
  if (!tool || !toolsFor(s.user, s.settings.mcpWrites).includes(tool)) {
    if (tool?.kind === 'write' && !s.settings.mcpWrites) throw new RpcError(-32602, `Tool ${name} is disabled: an admin turned off write tools over MCP`);
    throw new RpcError(-32602, tool ? `Tool ${name} requires the ${tool.role} role` : `Unknown tool: ${name}`);
  }
  const started = Date.now();
  const tc: ToolCtx = { ctx: s.ctx, user: s.user, now: Date.now(), context: {}, via: 'mcp' };
  const exec = await execTool(tc, name, params.arguments ?? {}, { writes: 'apply' });
  const r = finishTool(exec, new CitationBook(), { redact: false, urls: (u) => absoluteUrl(s.ctx, u) });
  const ok = exec.status === 'ok';
  await recordUsage(s.ctx, { userId: s.user.id, feature: 'mcp', via: 'mcp', provider: null, tool: name, tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: Date.now() - started, ok }).catch(() => undefined);
  if (exec.applied?.audit) {
    const a = exec.applied.audit;
    await audit(s.ctx, s.req, a.action, a.entityType, a.entityId, { ...(a.meta ?? {}), via: 'mcp', assistantAction: name });
  }
  if (!ok) return { content: [{ type: 'text', text: exec.error ?? r.call.summary }], isError: true };
  return { content: [{ type: 'text', text: resultText(r, exec) }], isError: false };
}

// ------------------------------------------------------------------------------------------ resources

const STATIC_RESOURCES: Array<{ uri: string; name: string; title: string; description: string; tool: string; args: Record<string, unknown> }> = [
  { uri: 'opsvorn://overview', name: 'overview', title: 'What is going on', description: 'Open incidents, firing alerts, failing monitors and active anomalies.', tool: 'get_overview', args: {} },
  { uri: 'opsvorn://incidents/open', name: 'open-incidents', title: 'Open incidents', description: 'Incidents that are not resolved yet.', tool: 'list_incidents', args: { status: 'open' } },
  { uri: 'opsvorn://alerts/open', name: 'open-alerts', title: 'Open alerts', description: 'Triggered and acknowledged alerts.', tool: 'list_alerts', args: { status: 'open' } },
  { uri: 'opsvorn://oncall', name: 'oncall', title: 'On call now', description: 'Who is on call for each schedule.', tool: 'get_oncall', args: {} },
  { uri: 'opsvorn://monitors/problems', name: 'monitor-problems', title: 'Monitors with problems', description: 'Monitors that are down or degraded.', tool: 'list_monitors', args: { status: 'problems' } },
];

const TEMPLATES = [
  { uriTemplate: 'opsvorn://incidents/{key}', name: 'incident', title: 'Incident', description: 'Incident detail with timeline, e.g. opsvorn://incidents/INC-7', mimeType: 'text/markdown' },
  { uriTemplate: 'opsvorn://alerts/{id}', name: 'alert', title: 'Alert', description: 'Alert detail with its history, e.g. opsvorn://alerts/12', mimeType: 'text/markdown' },
  { uriTemplate: 'opsvorn://services/{name}', name: 'service', title: 'Service health', description: 'Requests, errors, latency, owner and runbook of a service', mimeType: 'text/markdown' },
  { uriTemplate: 'opsvorn://dashboards/{id}', name: 'dashboard', title: 'Dashboard', description: 'What a dashboard shows right now', mimeType: 'text/markdown' },
  { uriTemplate: 'opsvorn://documents/{id}', name: 'document', title: 'AI document', description: 'Notebook, postmortem draft or handoff written by the assistant', mimeType: 'text/markdown' },
];

async function listResources(s: Session) {
  const tc: ToolCtx = { ctx: s.ctx, user: s.user, now: Date.now(), context: {}, via: 'mcp' };
  const dashboards = await execTool(tc, 'list_dashboards', {}, { writes: 'deny' });
  const dashList = ((dashboards.output?.data ?? []) as Array<{ id: string; title?: string; name?: string; description?: string }>).slice(0, 50);
  const docs = await listDocuments(s.ctx, s.user, { limit: 50 });
  return {
    resources: [
      ...STATIC_RESOURCES.map((r) => ({ uri: r.uri, name: r.name, title: r.title, description: r.description, mimeType: 'text/markdown' })),
      ...dashList.map((d) => ({ uri: `opsvorn://dashboards/${d.id}`, name: `dashboard-${d.id}`, title: `Dashboard: ${d.title ?? d.name ?? d.id}`, description: d.description || 'Opsvorn dashboard', mimeType: 'text/markdown' })),
      ...docs.map((d) => ({ uri: `opsvorn://documents/${d.id}`, name: `document-${d.id}`, title: d.title, description: `${d.kind.replace(/_/g, ' ')} by ${d.createdBy?.name ?? 'Opsvorn AI'}`, mimeType: 'text/markdown' })),
    ],
  };
}

async function toolResource(s: Session, uri: string, tool: string, args: Record<string, unknown>) {
  const tc: ToolCtx = { ctx: s.ctx, user: s.user, now: Date.now(), context: {}, via: 'mcp' };
  const exec = await execTool(tc, tool, args, { writes: 'deny' });
  if (!exec.output) throw new RpcError(-32002, `Resource not found: ${exec.error ?? uri}`, { uri });
  const r = finishTool(exec, new CitationBook(), { redact: false, urls: (u) => absoluteUrl(s.ctx, u) });
  return { contents: [{ uri, mimeType: 'text/markdown', text: resultText(r, exec) }] };
}

async function readResource(s: Session, params: Record<string, unknown>) {
  const uri = typeof params.uri === 'string' ? params.uri : '';
  const fixed = STATIC_RESOURCES.find((r) => r.uri === uri);
  if (fixed) return toolResource(s, uri, fixed.tool, fixed.args);
  const m = /^opsvorn:\/\/(incidents|alerts|services|dashboards|documents)\/(.+)$/.exec(uri);
  if (!m) throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
  const id = decodeURIComponent(m[2]!);
  switch (m[1]) {
    case 'incidents':
      return toolResource(s, uri, 'get_incident', { ref: id });
    case 'alerts':
      if (!/^\d{1,9}$/.test(id)) throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
      return toolResource(s, uri, 'get_alert', { id: Number(id) });
    case 'services':
      return toolResource(s, uri, 'get_service', { name: id });
    case 'dashboards':
      return toolResource(s, uri, 'explain_dashboard', { id });
    default: {
      const doc = await getDocument(s.ctx, s.user, id).catch(() => null);
      if (!doc) throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
      return { contents: [{ uri, mimeType: 'text/markdown', text: `# ${doc.title}\n\n${doc.markdown}` }] };
    }
  }
}

// ------------------------------------------------------------------------------------------ prompts

const PARAM_PROMPTS = [
  {
    name: 'investigate_alert',
    title: 'Investigate an alert',
    description: 'Find the likely cause of an alert from changes, errors, traces and dependencies.',
    arguments: [{ name: 'id', description: 'Alert number, e.g. 12', required: true }],
    text: (a: Record<string, string>) => `Why did Opsvorn alert #${a.id} fire? Use the Opsvorn tools to check what changed, the error logs and traces of the affected service and its dependencies. Lead with the most likely cause and your confidence, cite the sources, then list next steps.`,
  },
  {
    name: 'summarize_incident',
    title: 'Summarize an incident',
    description: 'Status, impact, likely cause and next steps of an incident, for stakeholders.',
    arguments: [{ name: 'ref', description: 'Incident key, e.g. INC-7', required: true }],
    text: (a: Record<string, string>) => `Summarize Opsvorn incident ${a.ref} for stakeholders: current status, customer impact, likely cause and next steps. Cite the Opsvorn sources.`,
  },
  {
    name: 'service_health',
    title: 'Check a service',
    description: 'Requests, errors, latency, recent changes and open alerts of a service.',
    arguments: [{ name: 'service', description: 'Service name, e.g. checkout', required: true }],
    text: (a: Record<string, string>) => `How is the ${a.service} service doing? Check its health, recent changes, error logs and open alerts in Opsvorn.`,
  },
];

async function listMcpPrompts(s: Session) {
  const library = await listPrompts(s.ctx);
  return {
    prompts: [
      ...PARAM_PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description, arguments: p.arguments })),
      ...library.map((p) => ({ name: p.id, title: p.title, description: p.description || p.title })),
    ],
  };
}

async function getMcpPrompt(s: Session, params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : '';
  const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
  const strArgs = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, String(v ?? '').slice(0, 200)]));
  const param = PARAM_PROMPTS.find((p) => p.name === name);
  if (param) {
    const missing = param.arguments.filter((a) => a.required && !strArgs[a.name]?.trim()).map((a) => a.name);
    if (missing.length) throw new RpcError(-32602, `Missing required argument: ${missing.join(', ')}`);
    return { description: param.description, messages: [{ role: 'user', content: { type: 'text', text: param.text(strArgs) } }] };
  }
  const p = await findPrompt(s.ctx, name);
  if (!p) throw new RpcError(-32602, `Unknown prompt: ${name}`);
  await usePrompt(s.ctx, p.id).catch(() => undefined);
  return { description: p.description || p.title, messages: [{ role: 'user', content: { type: 'text', text: p.prompt } }] };
}

// ------------------------------------------------------------------------------------------ dispatch

async function dispatch(s: Session, method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (MCP_PROTOCOLS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOLS[0];
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: 'opsvorn', title: 'Opsvorn', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: toolList(s) };
    case 'tools/call':
      return callTool(s, params);
    case 'resources/list':
      return listResources(s);
    case 'resources/templates/list':
      return { resourceTemplates: TEMPLATES };
    case 'resources/read':
      return readResource(s, params);
    case 'prompts/list':
      return listMcpPrompts(s);
    case 'prompts/get':
      return getMcpPrompt(s, params);
    case 'logging/setLevel':
      return {};
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

async function handleOne(s: Session, msg: unknown): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid Request');
  const m = msg as RpcMessage;
  const hasId = 'id' in m && m.id !== undefined;
  // Responses from the client (we never send requests) and notifications get no answer.
  if (m.method === undefined && ('result' in m || 'error' in m)) return null;
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return hasId && isId(m.id) ? rpcError(m.id, -32600, 'Invalid Request') : rpcError(null, -32600, 'Invalid Request');
  if (!hasId) return null;
  if (!isId(m.id)) return rpcError(null, -32600, 'Invalid Request: id must be a string or a number');
  const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : {};
  try {
    return { jsonrpc: '2.0', id: m.id, result: await dispatch(s, m.method, params) };
  } catch (err) {
    if (err instanceof RpcError) return rpcError(m.id, err.code, err.message, err.data);
    if (err instanceof HttpError) return rpcError(m.id, err.statusCode === 404 ? -32002 : -32603, err.message);
    s.ctx.log.warn(`mcp ${m.method} failed: ${errorMessage(err)}`);
    return rpcError(m.id, -32603, `Internal error: ${errorMessage(err)}`);
  }
}

/** POST /mcp */
export async function handleMcp(ctx: Ctx, req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  if (!originAllowed(ctx, req)) return reply.code(403).send(rpcError(null, -32000, 'Forbidden: Origin not allowed'));
  const header = req.headers.authorization ?? '';
  const user = header.startsWith('Bearer vgl_') ? await resolveUser(ctx, req) : null;
  if (!user) {
    reply.header('www-authenticate', 'Bearer realm="opsvorn", error="invalid_token", error_description="Use an Opsvorn API key: Authorization: Bearer vgl_..."');
    return reply.code(401).send(rpcError(null, -32001, 'Unauthorized: send an Opsvorn API key as "Authorization: Bearer vgl_…"'));
  }
  // Audit entries of applied writes name the key's owner.
  req.user = user;
  const settings = await getAiSettings(ctx);
  if (!settings.enabled || !settings.mcpEnabled) return reply.code(403).send(rpcError(null, -32000, 'The Opsvorn MCP server is turned off (Assistant → Settings)'));
  const version = req.headers['mcp-protocol-version'];
  if (typeof version === 'string' && version && !(MCP_PROTOCOLS as readonly string[]).includes(version))
    return reply.code(400).send(rpcError(null, -32600, `Unsupported MCP-Protocol-Version ${version}; supported: ${MCP_PROTOCOLS.join(', ')}`));
  try {
    limiter.check(`mcp:${user.id}`);
  } catch (err) {
    return reply.code(429).send(rpcError(null, -32000, errorMessage(err)));
  }

  let body: unknown = req.body;
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(String(body));
    } catch {
      return reply.code(400).send(rpcError(null, -32700, 'Parse error'));
    }
  }
  const s: Session = { ctx, req, user, settings, protocol: typeof version === 'string' && version ? version : MCP_PROTOCOLS[0] };
  if (Array.isArray(body)) {
    if (!body.length) return reply.code(400).send(rpcError(null, -32600, 'Invalid Request: empty batch'));
    const out = (await Promise.all(body.slice(0, 50).map((m) => handleOne(s, m)))).filter((x): x is object => x !== null);
    return out.length ? reply.type('application/json').send(out) : reply.code(202).send();
  }
  const res = await handleOne(s, body);
  return res ? reply.type('application/json').send(res) : reply.code(202).send();
}
