// Building blocks shared by the assistant tools: the tool contract, time ranges, formatting and the
// app URLs that citations point to (each one opens the exact explorer view behind a claim).
import type { z } from 'zod';
import type { AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import type { AiCitationKind, AiContext, AiDiffRow, AiActionKind } from '../shared/assistant';
import type { Role } from '../shared/types';

export interface ToolCtx {
  ctx: Ctx;
  user: AuthUser;
  now: number;
  context: AiContext;
  via: 'web' | 'api' | 'mcp' | 'investigation' | 'eval';
  /** The previous assistant answer (create_notebook saves it by default). */
  lastAnswer?: string;
  conversationId?: string | null;
}

export interface ToolCitation {
  kind: AiCitationKind;
  title: string;
  url: string;
}

export interface ToolAction {
  kind: AiActionKind;
  title: string;
  description: string;
  diff: AiDiffRow[];
  payload: Record<string, unknown>;
}

export interface ToolOutput {
  /** One line; `{c0}`, `{c1}`… are replaced by the citation markers ([3]). */
  summary: string;
  /** Short bullet facts (same placeholders). */
  facts?: string[];
  /** The key takeaway, when the result points at something (a deploy, a hot dimension…). */
  insight?: string;
  data: unknown;
  citations?: ToolCitation[];
  /** Calls worth making next (followed by the built-in model, offered to real models as hints). */
  next?: Array<{ tool: string; args: Record<string, unknown> }>;
  /** Write tools: the change to confirm. */
  action?: ToolAction;
}

export interface ApplyResult {
  message: string;
  url?: string;
  data?: Record<string, unknown>;
  /** Written to the audit log by the caller (it has the request). */
  audit?: { action: string; entityType: string; entityId?: string | number | null; meta?: Record<string, unknown> };
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  kind: 'read' | 'write';
  role: Role;
  schema: S;
  run(tc: ToolCtx, args: z.infer<S>): Promise<ToolOutput>;
  /** Write tools: performs the confirmed change described by `payload`. */
  apply?(tc: ToolCtx, payload: Record<string, unknown>): Promise<ApplyResult>;
}

export const defineTool = <S extends z.ZodObject>(t: ToolDef<S>): ToolDef => t as unknown as ToolDef;

export class ToolError extends Error {}

// ------------------------------------------------------------------------------------------ time

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** "15m", "1h", "24h", "7d", "2w" → ms. */
export function parseRange(spec: string | null | undefined): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|min|h|d|w)\s*$/i.exec(spec ?? '');
  if (!m) return null;
  const ms = Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!;
  return ms > 0 ? ms : null;
}

function parseInstant(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  if (/^\d{10,13}$/.test(v.trim())) return Number(v.trim());
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export interface RangeArgs {
  range?: string;
  from?: string;
  to?: string;
}

/** The window a tool looks at: explicit args, else the page context, else `defMs` back from now. */
export function rangeOf(tc: ToolCtx, args: RangeArgs, defMs: number, maxMs = 30 * DAY): { from: number; to: number } {
  let to = parseInstant(args.to) ?? null;
  let from = parseInstant(args.from) ?? null;
  const rel = parseRange(args.range);
  if (from === null && rel) {
    to = to ?? tc.now;
    from = to - rel;
  }
  if (from === null && !args.range && tc.context.from && tc.context.to) {
    from = tc.context.from;
    to = tc.context.to;
  }
  if (from === null) {
    const ctxRel = parseRange(tc.context.range);
    to = to ?? tc.now;
    from = to - (ctxRel ?? defMs);
  }
  to = Math.min(to ?? tc.now, tc.now + MINUTE);
  if (from >= to) from = to - defMs;
  if (to - from > maxMs) from = to - maxMs;
  return { from: Math.round(from), to: Math.round(to) };
}

// ------------------------------------------------------------------------------------------ formatting

function zone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

export function fmtTime(ms: number, tz = 'UTC', withDate = false): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone(tz),
    hour: '2-digit',
    minute: '2-digit',
    ...(withDate ? { month: 'short', day: 'numeric' } : {}),
    hour12: false,
  }).format(new Date(ms));
}

/** Short zone label for document headings ("UTC", "PST", "GMT+1"), since readers may sit in other zones. */
export function zoneName(tz = 'UTC', at = Date.now()): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: zone(tz), timeZoneName: 'short' }).formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName');
  return part?.value ?? zone(tz);
}

/** Lowercases a leading capital so a title can continue a sentence; acronyms ("API", "INC-1") keep their case. */
export const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** An Insights cause ("Likely caused by …", an analysis headline or a change) phrased to follow "the likely cause:". */
export const insightCause = (cause: string) => lowerFirst(cause.replace(/^likely caused by\s+/i, '').trim());

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 2 * DAY) return `${(ms / 3_600_000).toFixed(1).replace(/\.0$/, '')} h`;
  return `${Math.round(ms / DAY)} d`;
}

export function fmtNum(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(digits)}M`;
  if (a >= 1e4) return `${(n / 1e3).toFixed(digits)}k`;
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return a >= 100 ? n.toFixed(0) : a >= 1 ? n.toFixed(digits + 1).replace(/0+$/, '').replace(/\.$/, '') : n.toPrecision(2);
}

export const fmtPct = (n: number | null | undefined, digits = 1) => (n === null || n === undefined || !Number.isFinite(n) ? 'n/a' : `${n.toFixed(digits)}%`);

export function ago(ms: number, now: number): string {
  const d = Math.max(0, now - ms);
  if (d < 60_000) return 'just now';
  return `${fmtDuration(d)} ago`;
}

export const plural = (n: number, word: string, many = `${word}s`) => `${fmtNum(n)} ${n === 1 ? word : many}`;

export const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Like clip, but cuts at a word boundary when one is reasonably close. */
export const clipWords = (s: string | null | undefined, n: number) => {
  const t = clip(s, n);
  if (!t.endsWith('…')) return t;
  const cut = t.slice(0, -1).replace(/[\s,;:(]+\S*$/, '');
  return `${cut.length >= n * 0.6 ? cut : t.slice(0, -1)}…`;
};

/** Keeps whole sentences up to n characters; falls back to clipWords when even the first sentence is too long. */
export const clipSentences = (s: string | null | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  let out = '';
  for (const part of t.split(/(?<=[.!?])\s+/)) {
    if (out.length + (out ? 1 : 0) + part.length > n) break;
    out = out ? `${out} ${part}` : part;
  }
  return out || clipWords(t, n);
};

/** Ends text with exactly one sentence terminator. */
export const endSentence = (s: string) => (/[.!?…]$/.test(s) ? s : `${s}.`);

/** A timeline note on one line: paragraphs joined, Markdown links kept whole, clipped on the visible text. */
export function noteLine(body: string, n: number): string {
  const text = body
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[#>*`]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' — ');
  let out = '';
  let used = 0;
  for (const m of text.matchAll(/\[([^\]]*)\]\([^)\s]*\)|[^[]+|\[/g)) {
    const visible = m[1] ?? m[0];
    if (used + visible.length <= n) {
      out += m[0];
      used += visible.length;
      continue;
    }
    const room = n - used;
    const lead = /^\s*/.exec(m[0])![0];
    if (m[1] === undefined && room - lead.length >= 12) return out + lead + clipWords(m[0], room - lead.length);
    return `${out.replace(/[\s·—,;:]+$/, '')}…`;
  }
  return out;
}

/** Escapes a value for LIKE patterns. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Quotes a value for search syntax when needed (`service:"my svc"`). */
export const searchValue = (v: string) => (/^[\w.\-/*]+$/.test(v) ? v : `"${v.replace(/["\\]/g, '\\$&')}"`);

// ------------------------------------------------------------------------------------------ urls

function qs(params: Record<string, string | number | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const urls = {
  logs: (q: string, r: { from: number; to: number }) => `/logs${qs({ q, from: r.from, to: r.to })}`,
  patterns: (q: string, r: { from: number; to: number }) => `/logs/patterns${qs({ q, from: r.from, to: r.to })}`,
  traces: (q: string, r: { from: number; to: number }, extra: Record<string, string> = {}) => `/apm/traces${qs({ q, ...extra, from: r.from, to: r.to })}`,
  trace: (id: string) => `/apm/traces/${encodeURIComponent(id)}`,
  metrics: (q: string, r: { from: number; to: number }) => `/metrics${qs({ q, from: r.from, to: r.to })}`,
  apmService: (name: string, r?: { from: number; to: number }) => `/apm/services/${encodeURIComponent(name)}${r ? qs({ from: r.from, to: r.to }) : ''}`,
  apmServices: () => '/apm/services',
  serviceMap: () => '/apm/map',
  events: (f: { service?: string | null; q?: string | null; kind?: string | null }, r: { from: number; to: number }) =>
    `/events${qs({ service: f.service, q: f.q, kind: f.kind, from: r.from, to: r.to })}`,
  alert: (id: number) => `/alerts/${id}`,
  alerts: () => '/alerts',
  incident: (key: string) => `/incidents/${encodeURIComponent(key)}`,
  incidents: () => '/incidents',
  monitor: (id: string) => `/monitors/${id}`,
  monitors: () => '/monitors',
  dashboard: (id: string) => `/dashboards/${id}`,
  insight: (id: string) => `/insights/${encodeURIComponent(id)}`,
  insights: () => '/insights',
  slo: (id: string) => `/slos/${id}`,
  slos: () => '/slos',
  schedule: (id: string) => `/schedules/${id}`,
  oncallService: (id: string) => `/services/${id}`,
  oncall: () => '/on-call',
  document: (id: string) => `/assistant/documents/${id}`,
  investigation: (id: string) => `/assistant/investigations/${id}`,
};

/** Absolute URL for links that leave the app (MCP clients, posted notes). */
export const absoluteUrl = (ctx: Pick<Ctx, 'config'>, url: string) => (/^https?:\/\//.test(url) ? url : `${ctx.config.baseUrl.replace(/\/+$/, '')}${url}`);
