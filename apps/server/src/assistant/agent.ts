// The tool-using agent loop behind chat, evals and investigations: the model asks for tools, we run
// them (permission-checked, in parallel), feed the results back, and repeat until it answers.
import type { AuthUser } from '../auth';
import type { AiCitation, AiContext, AiProposedAction, AiSettings, AiToolCall } from '../shared/assistant';
import type { DemoHints } from './demo-model';
import { ProviderError, type ChatMessage, type ModelClient, type ModelToolCall } from './providers';
import { knownServices } from './targets';
import { clip, type ToolCtx, type ToolDef, type ToolOutput } from './tool-kit';
import { CitationBook, execTool, finishTool, toolSpecs, type ExecOptions } from './tools';

/** Tool calls run per model step; extra calls are answered with an error. */
export const MAX_CALLS_PER_STEP = 6;

export type AgentEvent =
  | { type: 'tool_start'; id: string; name: string; title: string; args: Record<string, unknown> }
  | { type: 'tool'; call: AiToolCall; citations: AiCitation[] }
  | { type: 'action'; action: AiProposedAction }
  | { type: 'delta'; text: string };

export interface AgentInput {
  tc: ToolCtx;
  client: ModelClient;
  settings: AiSettings;
  question: string;
  /** Earlier messages of the conversation (user and assistant text). */
  history?: ChatMessage[];
  tools: ToolDef[];
  writes: ExecOptions['writes'];
  signal?: AbortSignal;
  maxSteps?: number;
  onEvent?: (e: AgentEvent) => void;
  /** Replaces the default system prompt. */
  system?: string;
}

export interface AgentOutput {
  text: string;
  toolCalls: AiToolCall[];
  citations: AiCitation[];
  actions: AiProposedAction[];
  /** Tool outputs, for suggestions and investigations. */
  outputs: Array<{ name: string; args: Record<string, unknown>; output: ToolOutput | null }>;
  tokensIn: number;
  tokensOut: number;
  steps: number;
  error: string | null;
}

// ------------------------------------------------------------------------------------------ prompt

export function describeContext(c: AiContext): string {
  const parts: string[] = [];
  if (c.label) parts.push(c.label);
  if (c.alertId) parts.push(`alert #${c.alertId}`);
  if (c.incidentRef) parts.push(`incident ${c.incidentRef}`);
  if (c.service) parts.push(`service ${c.service}`);
  if (c.monitorId) parts.push(`monitor ${c.monitorId}`);
  if (c.dashboardId) parts.push(`dashboard ${c.dashboardId}`);
  if (c.traceId) parts.push(`trace ${c.traceId}`);
  if (c.query) parts.push(`query \`${clip(c.query, 300)}\``);
  if (c.from && c.to) parts.push(`time range ${new Date(c.from).toISOString()} to ${new Date(c.to).toISOString()}`);
  else if (c.range) parts.push(`time range: last ${c.range}`);
  if (c.path) parts.push(`page ${c.path}`);
  return [...new Set(parts)].join('; ');
}

export function systemPrompt(user: Pick<AuthUser, 'name' | 'role' | 'timezone'>, context: AiContext, settings: AiSettings, now = Date.now()): string {
  const page = describeContext(context);
  return [
    "You are Opsvorn's AI assistant: a senior site reliability engineer built into Opsvorn, an observability and on-call platform (metrics, logs, traces/APM, uptime, API, browser and certificate monitors, SLOs, change events, alerts, paging, on-call schedules and incidents).",
    `It is ${new Date(now).toISOString()}. You are helping ${user.name} (role: ${user.role}); show times in ${user.timezone || 'UTC'}.`,
    '',
    'How to work:',
    '- Look things up with the tools; never invent numbers, names, versions or times. Call several tools in one step when they are independent.',
    '- Tool results list their sources as [n]. Cite the sources behind each claim with those markers, e.g. "checkout fails 12% of requests [2]". Only use markers that appear in tool results.',
    '- For "why" questions, check what changed (deployments, config, flags), the error logs and traces of the affected service, its dependencies, insights and similar past incidents. Lead with the most likely explanation and how confident you are, then the evidence, then next steps.',
    '- ack_alert, add_incident_note, create_monitor and create_notebook only PROPOSE a change that the user confirms in the UI. Say that it is waiting for confirmation; never claim it is done.',
    '- Be concise: answer first, then short Markdown bullets. If the data cannot answer the question, say what is missing and how to find out.',
    ...(page ? ['', `The user is looking at: ${page}. "This" or "it" refers to that.`] : []),
    ...(settings.instructions.trim() ? ['', 'Instructions from your administrator:', settings.instructions.trim()] : []),
  ].join('\n');
}

// ------------------------------------------------------------------------------------------ answer cleanup

/** "[1, 2]" → "[1][2]"; drops markers that do not match a citation. */
export function cleanCitations(text: string, citations: AiCitation[]): string {
  const known = new Set(citations.map((c) => c.ref));
  return text
    .replace(/\[(\d{1,3}(?:\s*,\s*\d{1,3})+)\]/g, (_m, list: string) => list.split(/\s*,\s*/).map((n) => `[${n}]`).join(''))
    .replace(/【(\d{1,3})(?:†[^】]*)?】/g, '[$1]')
    .replace(/\s?\[(\d{1,3})\]/g, (m, n: string) => (known.has(Number(n)) ? m : ''));
}

export const conversationTitle = (question: string) => clip(question.replace(/[#*_`>]/g, ''), 60) || 'New conversation';

// ------------------------------------------------------------------------------------------ suggestions

export function suggestionsFor(out: Pick<AgentOutput, 'outputs' | 'actions'>, question: string, context: AiContext, canWrite: boolean): string[] {
  const s: string[] = [];
  const asked = question.trim().toLowerCase();
  const add = (x: string | null | undefined) => {
    if (x && x.toLowerCase() !== asked && !s.includes(x)) s.push(x);
  };
  const args = (name: string) => out.outputs.find((o) => o.name === name)?.args;
  const services = new Set<string>();
  for (const o of out.outputs) {
    for (const v of [o.args.service, o.name === 'get_service' ? o.args.name : null]) if (typeof v === 'string' && v) services.add(v);
    for (const n of o.output?.next ?? []) for (const v of [n.args.service, n.tool === 'get_service' ? n.args.name : null]) if (typeof v === 'string' && v) services.add(v);
  }
  const svc = [...services][0] ?? context.service ?? null;
  const alertId = (args('get_alert')?.id as number | undefined) ?? context.alertId;
  const incident = (args('get_incident')?.ref as string | undefined) ?? context.incidentRef;
  const why = /\b(why|cause|investigat)/i.test(question);

  if (alertId && !why) add(`Why did alert #${alertId} fire?`);
  if (incident && !why) add(`What caused ${incident}?`);
  if (incident) add(`Find incidents similar to ${incident}`);
  if (svc && !why && !alertId) add(`Why is ${svc} failing?`);
  if (svc) add(`What changed in ${svc} in the last 6 hours?`);
  if (svc) add(`Show ${svc} error logs`);
  if (svc) add(`Who is on call for ${svc}?`);
  if (alertId && canWrite && !out.actions.some((a) => a.kind === 'ack_alert')) add(`Acknowledge alert #${alertId}`);
  if (svc && canWrite) add(`Create a monitor for ${svc} error rate above 5%`);
  if (out.outputs.length && !out.actions.length) add('Save this answer as a notebook');
  add('What is going on right now?');
  add('Any failing monitors or expiring certificates?');
  add('Who is on call?');
  return s.slice(0, 3);
}

// ------------------------------------------------------------------------------------------ loop

export async function runAgent(input: AgentInput): Promise<AgentOutput> {
  const { tc, client, settings } = input;
  const maxSteps = Math.max(1, input.maxSteps ?? settings.maxSteps);
  const emit = input.onEvent ?? (() => undefined);
  const book = new CitationBook();
  const out: AgentOutput = { text: '', toolCalls: [], citations: book.list, actions: [], outputs: [], tokensIn: 0, tokensOut: 0, steps: 0, error: null };
  const specs = toolSpecs(input.tools);
  const hints: DemoHints | undefined =
    client.ref.kind === 'demo' ? { services: await knownServices(tc.ctx, tc.now).catch(() => []), context: tc.context, now: tc.now, role: tc.user.role } : undefined;
  const messages: ChatMessage[] = [
    { role: 'system', content: input.system ?? systemPrompt(tc.user, tc.context, settings, tc.now) },
    ...(input.history ?? []),
    { role: 'user', content: input.question },
  ];
  const redact = settings.redact && client.external;

  try {
    for (let step = 0; step <= maxSteps; step++) {
      const last = step === maxSteps || !specs.length;
      out.steps = step + 1;
      const res = await client.complete({
        messages,
        tools: last ? undefined : specs,
        signal: input.signal,
        hints,
        onDelta: (text) => emit({ type: 'delta', text }),
      });
      out.tokensIn += res.tokensIn;
      out.tokensOut += res.tokensOut;
      if (!res.toolCalls.length || last) {
        out.text = res.text;
        break;
      }
      const calls: ModelToolCall[] = res.toolCalls;
      messages.push({ role: 'assistant', content: res.text, toolCalls: calls });
      const runnable = calls.slice(0, MAX_CALLS_PER_STEP);
      for (const c of runnable) emit({ type: 'tool_start', id: c.id, name: c.name, title: input.tools.find((t) => t.name === c.name)?.title ?? c.name, args: c.args });
      const offered = new Set(input.tools.map((t) => t.name));
      const execs = await Promise.all(
        runnable.map((c) =>
          offered.has(c.name)
            ? execTool(tc, c.name, c.args, { writes: input.writes, id: c.id })
            : Promise.resolve({
                id: c.id,
                tool: null,
                name: c.name,
                args: c.args,
                status: 'error' as const,
                output: null,
                error: `Tool "${c.name}" is not available`,
                applied: null,
                durationMs: 0,
              }),
        ),
      );
      for (const ex of execs) {
        const r = finishTool(ex, book, { redact });
        out.toolCalls.push(r.call);
        out.outputs.push({ name: ex.name, args: ex.args, output: ex.output });
        if (r.action) {
          out.actions.push(r.action);
          emit({ type: 'action', action: r.action });
        }
        emit({ type: 'tool', call: r.call, citations: r.citations });
        messages.push({ role: 'tool', content: r.content, toolCallId: ex.id, toolName: ex.name });
      }
      for (const c of calls.slice(MAX_CALLS_PER_STEP))
        messages.push({ role: 'tool', content: JSON.stringify({ error: `Skipped: at most ${MAX_CALLS_PER_STEP} tool calls per step` }), toolCallId: c.id, toolName: c.name });
    }
  } catch (err) {
    out.error = err instanceof ProviderError ? err.message : `The model failed: ${(err as Error).message}`;
  }
  out.text = cleanCitations(out.text, out.citations).trim();
  if (!out.text && !out.error && out.actions.length) out.text = 'I prepared the change below. Review it and press Apply to confirm.';
  return out;
}

/** Earlier messages as model history: the last `limit` messages, clipped. */
export function historyMessages(list: Array<{ role: string; content: string; error?: string | null }>, limit = 10): ChatMessage[] {
  return list
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
    .slice(-limit)
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content.length > 4000 ? `${m.content.slice(0, 4000)}…` : m.content }));
}
