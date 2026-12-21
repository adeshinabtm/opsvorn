// Tool registry and runner shared by chat, investigations, evals and the MCP server. Runs are
// permission-checked, time-limited and size-capped; citations get numbered per answer.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hasRole, type AuthUser } from '../auth';
import { HttpError, errorMessage } from '../lib/util';
import type { AiCitation, AiProposedAction, AiToolCall, AiToolInfo, AiToolStatus } from '../shared/assistant';
import type { ToolSpec } from './providers';
import { redactDeep } from './redact';
import { ToolError, type ApplyResult, type ToolCitation, type ToolCtx, type ToolDef, type ToolOutput } from './tool-kit';
import { READ_TOOLS } from './tools-read';
import { WRITE_TOOLS, assertCanApply } from './tools-write';

export const ALL_TOOLS: ToolDef[] = [...READ_TOOLS, ...WRITE_TOOLS];
const BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));

export const getTool = (name: string): ToolDef | undefined => BY_NAME.get(name);

/** Characters of tool output sent back to the model. */
export const RESULT_CAP = 12_000;
const PREVIEW_CAP = 2_500;
const TOOL_TIMEOUT_MS = 30_000;

const schemas = new Map<string, Record<string, unknown>>();

export function inputSchema(tool: ToolDef): Record<string, unknown> {
  let s = schemas.get(tool.name);
  if (!s) {
    s = z.toJSONSchema(tool.schema, { io: 'input' }) as Record<string, unknown>;
    delete s.$schema;
    schemas.set(tool.name, s);
  }
  return s;
}

export const toolInfo = (t: ToolDef): AiToolInfo => ({
  name: t.name,
  title: t.title,
  description: t.description,
  kind: t.kind,
  role: t.role,
  inputSchema: inputSchema(t),
});

/** Tools a user may call: everything their role allows, write tools only when `writes`. */
export function toolsFor(user: Pick<AuthUser, 'role'>, writes = true): ToolDef[] {
  return ALL_TOOLS.filter((t) => hasRole(user, t.role) && (writes || t.kind === 'read'));
}

export const toolSpecs = (tools: ToolDef[]): ToolSpec[] => tools.map((t) => ({ name: t.name, description: t.description, parameters: inputSchema(t) }));

// ------------------------------------------------------------------------------------------ citations

/** Numbers citations across one answer; the same view cited twice keeps one number. */
export class CitationBook {
  readonly list: AiCitation[] = [];
  private readonly byUrl = new Map<string, number>();

  constructor(private next = 1) {}

  add(c: ToolCitation, tool: string): number {
    const hit = this.byUrl.get(c.url);
    if (hit !== undefined) return hit;
    const ref = this.next++;
    this.list.push({ ref, kind: c.kind, title: c.title, url: c.url, tool });
    this.byUrl.set(c.url, ref);
    return ref;
  }

  get(ref: number): AiCitation | undefined {
    return this.list.find((c) => c.ref === ref);
  }
}

/** Replaces `{c0}` placeholders with `[n]` markers (unknown ones are dropped). */
export function fillRefs(text: string, refs: number[]): string {
  return text
    .replace(/\s*\{c(\d+)\}/g, (_m, i: string) => {
      const ref = refs[Number(i)];
      return ref === undefined ? '' : ` [${ref}]`;
    })
    .trim();
}

// ------------------------------------------------------------------------------------------ size caps

function jsonLen(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

function largestArray(v: unknown): unknown[] | null {
  let best: unknown[] | null = null;
  let bestLen = 0;
  const walk = (x: unknown, depth: number) => {
    if (depth > 6 || !x || typeof x !== 'object') return;
    if (Array.isArray(x)) {
      const len = jsonLen(x);
      if (x.length > 1 && len > bestLen) {
        best = x;
        bestLen = len;
      }
      for (const e of x) walk(e, depth + 1);
      return;
    }
    for (const e of Object.values(x)) walk(e, depth + 1);
  };
  walk(v, 0);
  return best;
}

function clipStrings(v: unknown, max: number): unknown {
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}…` : v;
  if (Array.isArray(v)) return v.map((e) => clipStrings(e, max));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, clipStrings(e, max)]));
  return v;
}

/** Shrinks a JSON value under `cap` characters by halving its largest arrays, then clipping strings. */
export function capJson(value: unknown, cap = RESULT_CAP): unknown {
  if (jsonLen(value) <= cap) return value;
  let v: unknown = structuredClone(value);
  for (let i = 0; i < 40 && jsonLen(v) > cap; i++) {
    const arr = largestArray(v);
    if (!arr) break;
    arr.splice(Math.max(1, Math.ceil(arr.length / 2)));
  }
  if (jsonLen(v) > cap) v = clipStrings(v, 200);
  if (jsonLen(v) > cap) return { truncated: true, preview: JSON.stringify(v).slice(0, cap - 100) };
  return v;
}

// ------------------------------------------------------------------------------------------ running

export interface ToolExec {
  id: string;
  tool: ToolDef | null;
  name: string;
  args: Record<string, unknown>;
  status: AiToolStatus;
  output: ToolOutput | null;
  error: string | null;
  /** Set when a write tool ran in apply mode. */
  applied: ApplyResult | null;
  durationMs: number;
}

export interface ExecOptions {
  /** propose: write tools return an action to confirm (chat); apply: they run (MCP, confirmed by the client). */
  writes: 'propose' | 'apply' | 'deny';
  id?: string;
}

function argError(err: z.ZodError): string {
  return err.issues
    .slice(0, 4)
    .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
    .join('; ');
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_r, reject) => {
      timer = setTimeout(() => reject(new ToolError(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]);
}

/** Runs one tool call. Never throws: failures come back as `error` / `denied` statuses. */
export async function execTool(tc: ToolCtx, name: string, rawArgs: unknown, opts: ExecOptions): Promise<ToolExec> {
  const started = Date.now();
  const id = opts.id ?? `call_${randomUUID().slice(0, 12)}`;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  const base = { id, name, args, output: null, applied: null };
  const done = (x: Partial<ToolExec> & { status: AiToolStatus }): ToolExec => ({ tool: getTool(name) ?? null, error: null, ...base, ...x, durationMs: Date.now() - started });

  const tool = getTool(name);
  if (!tool) return done({ status: 'error', error: `Unknown tool "${name}"` });
  if (!hasRole(tc.user, tool.role)) return done({ status: 'denied', error: `Permission denied: ${tool.title} requires the ${tool.role} role` });
  if (tool.kind === 'write' && opts.writes === 'deny') return done({ status: 'denied', error: `${tool.title} is disabled here` });

  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) return done({ status: 'error', error: `Invalid arguments: ${argError(parsed.error)}` });
  try {
    const output = await withTimeout(tool.run(tc, parsed.data as never), TOOL_TIMEOUT_MS, tool.title);
    if (tool.kind === 'write' && output.action) {
      if (opts.writes === 'propose') return done({ status: 'proposed', args: parsed.data as Record<string, unknown>, output });
      assertCanApply(tc, tool);
      const applied = await withTimeout(tool.apply!(tc, output.action.payload), TOOL_TIMEOUT_MS, tool.title);
      return done({ status: 'ok', args: parsed.data as Record<string, unknown>, output, applied });
    }
    return done({ status: 'ok', args: parsed.data as Record<string, unknown>, output });
  } catch (err) {
    const known = err instanceof ToolError || err instanceof HttpError;
    if (err instanceof HttpError && err.statusCode === 403) return done({ status: 'denied', error: err.message });
    return done({ status: 'error', error: known ? (err as Error).message : `Tool failed: ${errorMessage(err)}` });
  }
}

export interface ToolResult {
  call: AiToolCall;
  /** Citations this call added to the book. */
  citations: AiCitation[];
  action: AiProposedAction | null;
  /** JSON string returned to the model. */
  content: string;
}

export interface FinishOptions {
  /** Redact secrets and personal data from what the model sees. */
  redact: boolean;
  /** Include citation URLs in the content (MCP clients show them; chat models only need the numbers). */
  urls?: (url: string) => string;
}

/** Numbers citations, renders the model-facing JSON and the "show your work" record. */
export function finishTool(exec: ToolExec, book: CitationBook, opts: FinishOptions): ToolResult {
  const title = exec.tool?.title ?? exec.name;
  if (!exec.output) {
    const summary = exec.error ?? 'Failed';
    return {
      call: { id: exec.id, name: exec.name, title, args: exec.args, status: exec.status, summary, citations: [], durationMs: exec.durationMs },
      citations: [],
      action: null,
      content: JSON.stringify({ error: summary }),
    };
  }
  const out = exec.output;
  const before = book.list.length;
  const refs = (out.citations ?? []).map((c) => book.add(c, exec.name));
  const added = book.list.slice(before);
  const summary = fillRefs(out.summary, refs);
  const facts = (out.facts ?? []).map((f) => fillRefs(f, refs)).filter(Boolean);
  const insight = out.insight ? fillRefs(out.insight, refs) : undefined;

  let action: AiProposedAction | null = null;
  if (exec.status === 'proposed' && out.action && exec.tool) {
    action = {
      id: randomUUID(),
      kind: out.action.kind,
      title: out.action.title,
      description: out.action.description,
      role: exec.tool.role,
      diff: out.action.diff,
      payload: out.action.payload,
      status: 'pending',
      result: null,
    };
  }

  const uniqueRefs = [...new Set(refs)];
  const sources = uniqueRefs.map((r) => {
    const c = book.get(r)!;
    return opts.urls ? { ref: r, title: c.title, url: opts.urls(c.url) } : { ref: r, title: c.title };
  });
  const body: Record<string, unknown> = { summary };
  if (insight) body.insight = insight;
  if (facts.length) body.facts = facts;
  if (sources.length) body.sources = sources;
  if (out.next?.length) body.suggested_next = out.next;
  if (action) body.proposed_action = { id: action.id, title: action.title, status: 'waiting for the user to confirm in the chat (not applied yet)', changes: action.diff };
  if (exec.applied) body.applied = { message: exec.applied.message, url: exec.applied.url && opts.urls ? opts.urls(exec.applied.url) : exec.applied.url };
  body.data = capJson(out.data, Math.max(2000, RESULT_CAP - jsonLen(body)));
  const modelBody = opts.redact ? redactDeep(body) : body;

  let preview: string | undefined;
  try {
    const p = JSON.stringify(out.data, null, 1) ?? '';
    preview = p.length > PREVIEW_CAP ? `${p.slice(0, PREVIEW_CAP)}\n…` : p;
  } catch {
    preview = undefined;
  }

  return {
    call: {
      id: exec.id,
      name: exec.name,
      title,
      args: exec.args,
      status: exec.status,
      summary: exec.applied ? exec.applied.message : summary,
      citations: uniqueRefs,
      durationMs: exec.durationMs,
      preview,
    },
    citations: added,
    action,
    content: JSON.stringify(modelBody),
  };
}

/** Plain-text rendering of a result for MCP clients. */
export function resultText(r: ToolResult, exec: ToolExec): string {
  if (!exec.output) return r.call.summary;
  const body = JSON.parse(r.content) as Record<string, unknown>;
  const lines: string[] = [String(body.summary ?? '')];
  if (body.insight) lines.push('', `Key finding: ${String(body.insight)}`);
  if (Array.isArray(body.facts) && body.facts.length) lines.push('', ...body.facts.map((f) => `- ${String(f)}`));
  if (body.applied) {
    const a = body.applied as { message: string; url?: string };
    lines.push('', `Done: ${a.message}${a.url ? ` (${a.url})` : ''}`);
  }
  if (Array.isArray(body.sources) && body.sources.length) {
    lines.push('', 'Sources:', ...(body.sources as Array<{ ref: number; title: string; url?: string }>).map((s) => `[${s.ref}] ${s.title}${s.url ? ` — ${s.url}` : ''}`));
  }
  lines.push('', 'Data:', JSON.stringify(body.data ?? null));
  return lines.join('\n');
}
