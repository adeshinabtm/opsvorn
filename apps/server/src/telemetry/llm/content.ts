// Prepares the content of an LLM span for storage: scans every text for secrets and PII, redacts per
// the settings, bounds the total size (short fields are kept whole, long ones are cut evenly) and
// derives the one-line previews shown in lists.
import type { LlmContentExtra, LlmDocument, LlmMessage, LlmPart, LlmRedactionMode, LlmSpanContent, LlmToolDefinition } from '../../shared/llm';
import type { LlmExtract } from './extract';
import { emptyCounts, scanText, type ScanCounts } from './scan';

export const PREVIEW_CHARS = 300;
const MAX_MESSAGES = 100;
const KEEP_HEAD_MESSAGES = 2;
const MAX_DOCUMENTS = 50;
const MAX_INPUTS = 100;
const MAX_VARIABLES = 50;
const METADATA_CHARS = 1024;
const TOOLS_CHARS = 8192;
const MIN_SLOT_CHARS = 64;
/** Texts are scanned up to this many characters beyond the storage limit. */
const SCAN_MARGIN = 512;

/**
 * Where a text sits in the exchange. PII is counted in new input, output and documents only (history
 * was counted when it was new; system prompts are written by the developer); secrets everywhere.
 */
type Category = 'system' | 'history' | 'new' | 'output' | 'doc';

interface Slot {
  obj: Record<string, unknown>;
  key: string;
  /** Length before any cut. */
  original: number;
  /** Value to put back when the text was neither redacted nor cut (structured metadata). */
  restore?: unknown;
}

export interface PreparedContent {
  /** Bounded and redacted content (stored when content capture is on). */
  content: LlmSpanContent;
  inputPreview: string | null;
  outputPreview: string | null;
  secrets: ScanCounts['secrets'];
  pii: ScanCounts['pii'];
  /** Redacted texts that may carry injected instructions: new user and tool input, tool output, documents. */
  untrusted: string[];
  /** Tool results new in this span (tool failures). */
  toolResults: Array<{ name?: string; text: string; isError?: boolean }>;
  /** Redacted text of the answer (refusals). */
  outputText: string;
}

class Processor {
  readonly slots: Slot[] = [];
  readonly counted: ScanCounts = emptyCounts();
  readonly uncounted: ScanCounts = emptyCounts();
  truncated = false;

  constructor(
    private readonly mode: LlmRedactionMode,
    private readonly limit: number,
  ) {}

  /** Scans and redacts a text and registers it for the size bound; returns the redacted text. */
  text(obj: Record<string, unknown>, key: string, value: string, cat: Category, restore?: unknown): string {
    const original = value.length;
    let v = value;
    if (v.length > this.limit + SCAN_MARGIN) v = v.slice(0, this.limit + SCAN_MARGIN);
    const counts = cat === 'system' || cat === 'history' ? this.uncounted : this.counted;
    const out = scanText(v, this.mode, counts);
    obj[key] = out;
    const slot: Slot = { obj, key, original };
    if (restore !== undefined && out === value) slot.restore = restore;
    this.slots.push(slot);
    return out;
  }

  /** Cuts the longest texts to a common length so the total fits the limit. */
  bound(): void {
    const lengths = this.slots.map((s) => (s.obj[s.key] as string).length);
    let total = 0;
    for (const l of lengths) total += l;
    if (total > this.limit) {
      const cap = waterLevel(lengths, this.limit);
      this.slots.forEach((s, i) => {
        if (lengths[i] <= cap) return;
        const v = s.obj[s.key] as string;
        s.obj[s.key] = `${v.slice(0, cap)}…[+${s.original - cap} chars]`;
        s.restore = undefined;
        this.truncated = true;
      });
    }
    for (const s of this.slots) {
      if (s.original > this.limit + SCAN_MARGIN) this.truncated = true;
      if (s.restore !== undefined) s.obj[s.key] = s.restore;
    }
  }
}

/** Largest per-text length such that keeping every text up to it fits the budget (at least MIN_SLOT_CHARS). */
function waterLevel(lengths: number[], budget: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let remaining = budget;
  let n = sorted.length;
  for (const l of sorted) {
    if (l * n <= remaining) {
      remaining -= l;
      n--;
    } else return Math.max(MIN_SLOT_CHARS, Math.floor(remaining / n));
  }
  return Number.POSITIVE_INFINITY;
}

function processPart(p: Processor, part: LlmPart, cat: Category): LlmPart {
  const out = { ...part } as Record<string, unknown>;
  switch (part.type) {
    case 'text':
    case 'reasoning':
    case 'tool_result':
      p.text(out, 'text', part.text, cat);
      break;
    case 'tool_call':
      if (part.arguments !== undefined) p.text(out, 'arguments', part.arguments, cat);
      break;
    case 'media':
      if (part.uri !== undefined) p.text(out, 'uri', part.uri, cat);
      if (part.text !== undefined) p.text(out, 'text', part.text, cat);
      break;
  }
  return out as unknown as LlmPart;
}

function processMessages(p: Processor, messages: LlmMessage[] | null, categoryOf: (m: LlmMessage, index: number) => Category): LlmMessage[] | null {
  if (!messages) return null;
  const out: LlmMessage[] = [];
  const omitted = Math.max(0, messages.length - MAX_MESSAGES);
  messages.forEach((m, i) => {
    if (omitted && i >= KEEP_HEAD_MESSAGES && i < KEEP_HEAD_MESSAGES + omitted) {
      if (i === KEEP_HEAD_MESSAGES) out.push({ role: 'omitted', parts: [{ type: 'text', text: `${omitted} messages omitted` }] });
      return;
    }
    const cat = categoryOf(m, i);
    out.push({ ...m, parts: m.parts.map((part) => processPart(p, part, cat)) });
  });
  if (omitted) p.truncated = true;
  return out;
}

function boundTools(tools: LlmToolDefinition[]): { tools: LlmToolDefinition[]; cut: boolean } {
  let out = tools;
  let size = JSON.stringify(out).length;
  if (size <= TOOLS_CHARS) return { tools: out, cut: false };
  out = tools.map(({ parameters: _parameters, ...t }) =>
    t.description && t.description.length > 300 ? { ...t, description: `${t.description.slice(0, 299)}…` } : t,
  );
  size = JSON.stringify(out).length;
  while (size > TOOLS_CHARS && out.length > 1) {
    out = out.slice(0, -1);
    size = JSON.stringify(out).length;
  }
  return { tools: out, cut: true };
}

// ------------------------------------------------------------------------------------------ previews

export function collapse(s: string | null | undefined, max = PREVIEW_CHARS): string | null {
  if (!s) return null;
  const t = s.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** JSON payloads are summarized by their string values ("question · user-42"). */
function readable(s: string): string {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return s;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return s;
  }
  const leaves: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (leaves.length >= 8 || depth > 6) return;
    if (typeof v === 'string') {
      if (v.trim()) leaves.push(v.trim());
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(parsed, 0);
  return leaves.length ? leaves.join(' · ') : s;
}

function messageText(m: LlmMessage): string {
  const out: string[] = [];
  for (const part of m.parts) {
    if (part.type === 'text' || part.type === 'tool_result') out.push(part.text);
    else if (part.type === 'media' && part.text) out.push(`[${part.text}]`);
  }
  return out.join(' ');
}

function toolCallLabel(part: Extract<LlmPart, { type: 'tool_call' }>): string {
  const args = part.arguments ? readable(part.arguments).replace(/\s+/g, ' ') : '';
  return `${part.name}(${args.length > 120 ? `${args.slice(0, 119)}…` : args})`;
}

function lastText(messages: LlmMessage[] | null, roles: readonly string[] | null): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (roles && !roles.includes(m.role)) continue;
    const t = messageText(m);
    if (t.trim()) return t;
  }
  return null;
}

function answerPreview(messages: LlmMessage[] | null): string | null {
  if (!messages) return null;
  for (const m of messages) {
    const t = messageText(m);
    if (t.trim()) return collapse(readable(t));
  }
  for (const m of messages) {
    const calls = m.parts.filter((p): p is Extract<LlmPart, { type: 'tool_call' }> => p.type === 'tool_call');
    if (calls.length) return collapse(`→ ${calls.map(toolCallLabel).join(', ')}`);
  }
  return null;
}

const TURN_CHARS = 20_000;

/** Full (stored, already redacted) user and assistant text of a span, for conversation views. */
export function turnText(kind: string, c: Pick<LlmSpanContent, 'input' | 'output'>, side: 'input' | 'output'): string | null {
  const cap = (s: string) => (s.length > TURN_CHARS ? `${s.slice(0, TURN_CHARS)}…` : s);
  if (side === 'input') {
    if (kind === 'llm') {
      const t = lastText(c.input, ['user']) ?? lastText(c.input, null);
      return t === null ? null : cap(t);
    }
    const t = lastText(c.input, ['user', 'input']) ?? lastText(c.input, null);
    return t === null ? null : cap(readable(t));
  }
  for (const m of c.output ?? []) {
    const t = messageText(m);
    if (t.trim()) return cap(readable(t));
  }
  return null;
}

function previews(x: LlmExtract, c: LlmSpanContent): { input: string | null; output: string | null } {
  const { input, output, extra } = c;
  switch (x.kind) {
    case 'llm':
      return {
        input: collapse(lastText(input, ['user']) ?? lastText(input, null)),
        output: answerPreview(output),
      };
    case 'tool': {
      const call = input?.[0]?.parts.find((p): p is Extract<LlmPart, { type: 'tool_call' }> => p.type === 'tool_call');
      return { input: collapse(call ? toolCallLabel(call) : lastText(input, null)), output: collapse(readable(lastText(output, null) ?? '')) };
    }
    case 'retrieval':
    case 'reranker': {
      const docs = extra.documents ?? [];
      const first = docs.find((d) => d.content)?.content;
      return {
        input: collapse(extra.query ? readable(extra.query) : lastText(input, null)),
        output: docs.length ? collapse(`${docs.length} document${docs.length === 1 ? '' : 's'}${first ? ` · ${first}` : ''}`) : answerPreview(output),
      };
    }
    case 'embedding': {
      const inputs = extra.inputs ?? [];
      return {
        input: inputs.length ? (collapse(`${inputs[0]}`, PREVIEW_CHARS - 12)?.concat(inputs.length > 1 ? ` (+${inputs.length - 1} more)` : '') ?? null) : null,
        output: inputs.length ? `${inputs.length} embedding${inputs.length === 1 ? '' : 's'}` : null,
      };
    }
    default:
      return {
        input: collapse(readable(lastText(input, ['user', 'input']) ?? lastText(input, null) ?? '')),
        output: answerPreview(output),
      };
  }
}

// ------------------------------------------------------------------------------------------ entry point

export function prepareContent(x: LlmExtract, opts: { mode: LlmRedactionMode; maxContentBytes: number }): PreparedContent {
  const p = new Processor(opts.mode, opts.maxContentBytes);
  const isLlm = x.kind === 'llm';
  let lastAssistant = -1;
  if (isLlm && x.input) x.input.forEach((m, i) => m.role === 'assistant' && (lastAssistant = i));
  const input = processMessages(p, x.input, (m, i) => (m.role === 'system' ? 'system' : i <= lastAssistant ? 'history' : 'new'));
  const output = processMessages(p, x.output, () => 'output');

  const extra: LlmContentExtra = {};
  const src = x.extra;
  if (src.tools?.length) {
    const t = boundTools(src.tools);
    extra.tools = t.tools;
    if (t.cut) p.truncated = true;
  }
  if (src.query !== undefined) p.text(extra as Record<string, unknown>, 'query', src.query, 'new');
  if (src.documents?.length) {
    if (src.documents.length > MAX_DOCUMENTS) p.truncated = true;
    extra.documents = src.documents.slice(0, MAX_DOCUMENTS).map((d) => {
      const out: LlmDocument = {};
      if (d.id !== undefined) out.id = d.id;
      if (d.score !== undefined) out.score = d.score;
      if (d.content !== undefined) p.text(out as Record<string, unknown>, 'content', d.content, 'doc');
      if (d.metadata !== undefined) {
        const s = typeof d.metadata === 'string' ? d.metadata : JSON.stringify(d.metadata);
        const cut = s.length > METADATA_CHARS ? `${s.slice(0, METADATA_CHARS)}…` : s;
        p.text(out as Record<string, unknown>, 'metadata', cut, 'doc', cut === s ? d.metadata : undefined);
      }
      return out;
    });
  }
  if (src.template !== undefined) p.text(extra as Record<string, unknown>, 'template', src.template, 'system');
  if (src.variables) {
    const vars: Record<string, unknown> = {};
    const entries = Object.entries(src.variables);
    if (entries.length > MAX_VARIABLES) p.truncated = true;
    for (const [k, v] of entries.slice(0, MAX_VARIABLES)) {
      if (v === undefined) continue;
      if (typeof v === 'number' || typeof v === 'boolean' || v === null) vars[k] = v;
      else p.text(vars, k, typeof v === 'string' ? v : JSON.stringify(v), 'new');
    }
    extra.variables = vars;
  }
  if (src.inputs?.length) {
    if (src.inputs.length > MAX_INPUTS) p.truncated = true;
    const holder: Record<string, unknown> = {};
    src.inputs.slice(0, MAX_INPUTS).forEach((s, i) => p.text(holder, String(i), s, 'new'));
    extra.inputs = src.inputs.slice(0, MAX_INPUTS).map((_, i) => holder[String(i)] as string);
  }

  // Check inputs are taken before the size bound (they cover the scanned length, not the stored one).
  const untrusted: string[] = [];
  const toolResults: PreparedContent['toolResults'] = [];
  if (isLlm) {
    input?.forEach((m, i) => {
      if (m.role === 'system' || i <= lastAssistant) return;
      for (const part of m.parts) {
        if (part.type === 'text') untrusted.push(part.text);
        else if (part.type === 'tool_result') {
          untrusted.push(part.text);
          toolResults.push({ name: part.name, text: part.text, isError: part.isError });
        }
      }
    });
  } else if (x.kind === 'tool') {
    for (const m of output ?? []) {
      for (const part of m.parts) {
        if (part.type === 'tool_result' || part.type === 'text') {
          untrusted.push(part.text);
          toolResults.push({ name: x.toolName ?? undefined, text: part.text, isError: part.type === 'tool_result' ? part.isError : undefined });
        }
      }
    }
  }
  for (const d of extra.documents ?? []) if (d.content) untrusted.push(d.content);
  const outputText = (output ?? [])
    .map((m) => m.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''))
    .join('\n')
    .slice(0, 4096);

  const content: LlmSpanContent = { input, output, extra, truncated: false };
  const pv = previews(x, content);
  p.bound();
  content.truncated = p.truncated;

  const secrets: ScanCounts['secrets'] = { ...p.uncounted.secrets };
  for (const [k, v] of Object.entries(p.counted.secrets)) secrets[k as keyof typeof secrets] = (secrets[k as keyof typeof secrets] ?? 0) + (v ?? 0);
  return { content, inputPreview: pv.input, outputPreview: pv.output, secrets, pii: p.counted.pii, untrusted, toolResults, outputText };
}
