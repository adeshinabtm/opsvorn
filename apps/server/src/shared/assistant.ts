// Types shared by the Opsvorn AI server (apps/server/src/assistant) and the web app (pages/assistant).

import type { Role } from './types';

export const AI_PROVIDER_KINDS = ['openai', 'anthropic'] as const;
/** Kinds of configurable providers; `demo` is the built-in offline model and is never stored. */
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number] | 'demo';

export const AI_FEATURES = ['chat', 'investigations', 'nlquery', 'summaries'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

export const AI_FEATURE_LABELS: Record<AiFeature, string> = {
  chat: 'Chat and launcher',
  investigations: 'Investigations',
  nlquery: 'Natural language to query',
  summaries: 'Summaries and postmortems',
};

/** Id of the built-in deterministic model (works offline, no key). */
export const DEMO_PROVIDER_ID = 'demo';

export interface AiProviderOptions {
  temperature?: number | null;
  maxTokens?: number | null;
  /** Azure OpenAI: sent as ?api-version= with an `api-key` header. */
  apiVersion?: string | null;
  timeoutMs?: number | null;
  /** USD per million tokens; overrides the LLM price book. */
  inputPerMtok?: number | null;
  outputPerMtok?: number | null;
}

export interface AiProviderInfo {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  /** Masked key (or '' when none). */
  apiKey: string;
  hasKey: boolean;
  options: AiProviderOptions;
  enabled: boolean;
  isDefault: boolean;
  /** Tool results are redacted before they are sent to this provider. */
  external: boolean;
  lastUsedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Who answered: shown next to every answer. */
export interface AiProviderRef {
  id: string;
  name: string;
  kind: AiProviderKind;
  model: string;
}

export interface AiProviderInput {
  name: string;
  kind: (typeof AI_PROVIDER_KINDS)[number];
  baseUrl?: string | null;
  model: string;
  /** Omit to keep the stored key; '' clears it. */
  apiKey?: string | null;
  options?: AiProviderOptions;
  enabled?: boolean;
  isDefault?: boolean;
}

export interface AiProviderTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  /** The model's reply to the test prompt. */
  reply: string | null;
  /** The model called the test tool, so tool use works. */
  toolUse: boolean;
  error: string | null;
}

/** GET /assistant/settings (admins). */
export interface AiSettingsView {
  settings: AiSettings;
  providers: AiProviderInfo[];
  builtin: AiProviderRef;
  mcpUrl: string;
}

export const AUTO_INVESTIGATE = ['off', 'critical', 'high'] as const;
export type AutoInvestigate = (typeof AUTO_INVESTIGATE)[number];

export interface AiSettings {
  enabled: boolean;
  /** Provider per feature; null uses the default provider (or the built-in model). */
  features: Record<AiFeature, string | null>;
  /** Redact secrets and personal data from tool results sent to external models. */
  redact: boolean;
  /** Tool-calling rounds per answer. */
  maxSteps: number;
  /** Tokens per user per day across features (null: unlimited). */
  dailyTokenLimit: number | null;
  /** Extra instructions appended to the system prompt. */
  instructions: string;
  /** Investigate new alerts of at least this severity automatically. */
  autoInvestigate: AutoInvestigate;
  mcpEnabled: boolean;
  /** Allow write tools (acknowledge alerts, create monitors and notebooks) over MCP. */
  mcpWrites: boolean;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: true,
  features: { chat: null, investigations: null, nlquery: null, summaries: null },
  redact: true,
  maxSteps: 6,
  dailyTokenLimit: null,
  instructions: '',
  autoInvestigate: 'off',
  mcpEnabled: true,
  mcpWrites: true,
};

export interface AiStatus {
  enabled: boolean;
  /** Provider used by each feature. */
  providers: Record<AiFeature, AiProviderRef>;
  /** True when only the built-in model is available. */
  demoOnly: boolean;
  tools: number;
  mcpEnabled: boolean;
  mcpUrl: string;
  autoInvestigate: AutoInvestigate;
}

// ------------------------------------------------------------------------------------------ page context

/** What the user is looking at when asking (the launcher fills it from the URL). */
export interface AiContext {
  path?: string;
  /** Human label, e.g. "Alert #12 · checkout". */
  label?: string;
  alertId?: number;
  incidentRef?: string;
  /** Telemetry or on-call service name. */
  service?: string;
  monitorId?: string;
  dashboardId?: string;
  traceId?: string;
  /** Search or metric query open in an explorer. */
  query?: string;
  /** Relative range such as "1h", or absolute epoch ms. */
  range?: string;
  from?: number;
  to?: number;
}

// ------------------------------------------------------------------------------------------ tools

export type AiCitationKind =
  | 'metrics'
  | 'logs'
  | 'traces'
  | 'trace'
  | 'alert'
  | 'incident'
  | 'monitor'
  | 'service'
  | 'dashboard'
  | 'events'
  | 'insight'
  | 'oncall'
  | 'document'
  | 'slo';

export interface AiCitation {
  /** 1-based reference used as [n] in answers. */
  ref: number;
  kind: AiCitationKind;
  title: string;
  /** App path of the exact explorer view, e.g. /logs?q=service:checkout&from=…&to=… */
  url: string;
  tool: string;
}

export type AiToolStatus = 'ok' | 'error' | 'denied' | 'proposed';

export interface AiToolCall {
  id: string;
  name: string;
  title: string;
  args: Record<string, unknown>;
  status: AiToolStatus;
  /** One line describing the result. */
  summary: string;
  /** Citation refs produced by this call. */
  citations: number[];
  durationMs: number;
  /** Truncated JSON of the result, for the "show your work" panel. */
  preview?: string;
}

export interface AiDiffRow {
  field: string;
  before?: string | null;
  after: string;
}

export type AiActionKind = 'ack_alert' | 'create_monitor' | 'create_notebook' | 'add_incident_note';

export interface AiProposedAction {
  id: string;
  kind: AiActionKind;
  title: string;
  description: string;
  /** Minimum role to apply it. */
  role: Role;
  diff: AiDiffRow[];
  payload: Record<string, unknown>;
  status: 'pending' | 'applied' | 'dismissed' | 'failed';
  result?: { message: string; url?: string } | null;
  resolvedBy?: string | null;
  resolvedAt?: number | null;
}

export interface AiToolInfo {
  name: string;
  title: string;
  description: string;
  /** read tools run directly; write tools are proposed for confirmation in chat. */
  kind: 'read' | 'write';
  role: Role;
  inputSchema: Record<string, unknown>;
  /** The caller's role allows the tool. */
  available?: boolean;
}

// ------------------------------------------------------------------------------------------ chat

export interface AiMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls: AiToolCall[];
  citations: AiCitation[];
  actions: AiProposedAction[];
  suggestions: string[];
  context: AiContext;
  provider: AiProviderRef | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  durationMs: number;
  error: string | null;
  createdAt: number;
}

export interface AiConversation {
  id: string;
  title: string;
  context: AiContext;
  pinned: boolean;
  messageCount: number;
  lastMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AiConversationDetail extends AiConversation {
  messages: AiMessage[];
}

export interface AiChatRequest {
  conversationId?: string | null;
  message: string;
  context?: AiContext;
  /** Provider override (admins and the eval harness). */
  providerId?: string | null;
}

/** Events of the chat stream (Server-Sent Events, one JSON object per `data:` line). */
export type AiStreamEvent =
  | { type: 'start'; conversationId: string; messageId: string; userMessageId: string; provider: AiProviderRef; title: string }
  | { type: 'tool_start'; id: string; name: string; title: string; args: Record<string, unknown> }
  | { type: 'tool'; call: AiToolCall; citations: AiCitation[] }
  | { type: 'action'; action: AiProposedAction }
  | { type: 'delta'; text: string }
  | { type: 'done'; message: AiMessage }
  | { type: 'error'; message: string };

// ------------------------------------------------------------------------------------------ investigations

export type AiConfidence = 'high' | 'medium' | 'low';

export interface AiEvidence {
  label: string;
  url: string;
  ref?: number;
}

export interface AiHypothesis {
  title: string;
  /** 0–1 */
  score: number;
  confidence: AiConfidence;
  /** deploy | config | dependency | errors | dimension | anomaly | availability | similar */
  category: string;
  explanation: string;
  evidence: AiEvidence[];
}

export interface AiInvestigationFindings {
  window: { from: number; to: number };
  services: string[];
  changes: Array<{ ts: number; title: string; service: string | null; kind: string; url: string; minutesBefore: number }>;
  errors: Array<{ pattern: string; count: number; service: string | null; firstSeen: number | null; url: string }>;
  traces: Array<{ service: string; resource: string; errors: number; share: number; url: string }>;
  /** `via`: the investigated services on the other end of the edge (callers of a downstream, callees of an upstream). */
  dependencies: Array<{ name: string; direction: 'upstream' | 'downstream'; errorRate: number; calls: number; url: string; via?: string[] }>;
  /** Attributes over-represented in failing requests (version, host, region, endpoint…). */
  dimensions: Array<{ service: string; label: string; value: string; selectionPct: number; baselinePct: number; url: string }>;
  anomalies: Array<{ title: string; severity: string; service: string | null; cause: string | null; url: string }>;
  monitors: Array<{ id: string; name: string; type: string; status: string; message: string | null; url: string }>;
  similar: Array<{ ref: string; title: string; url: string; similarity: number; resolution: string | null; when: number }>;
}

export interface AiInvestigation {
  id: string;
  targetType: 'alert' | 'incident';
  targetRef: string;
  targetTitle: string;
  targetUrl: string;
  status: 'running' | 'done' | 'failed';
  trigger: 'manual' | 'auto';
  summary: string;
  hypotheses: AiHypothesis[];
  steps: AiToolCall[];
  citations: AiCitation[];
  findings: AiInvestigationFindings | null;
  provider: AiProviderRef | null;
  tokensIn: number;
  tokensOut: number;
  error: string | null;
  postedAt: number | null;
  createdBy: { id: string; name: string } | null;
  createdAt: number;
  finishedAt: number | null;
}

// ------------------------------------------------------------------------------------------ query + summaries

export type AiQuerySource = 'metrics' | 'logs' | 'spans';

export interface AiQueryRequest {
  source: AiQuerySource;
  text: string;
  /** The query currently in the explorer (to refine). */
  current?: string;
}

export interface AiQueryResult {
  source: AiQuerySource;
  query: string;
  valid: boolean;
  error: string | null;
  explanation: string;
  /** Suggested relative time range, e.g. "4h", when the text mentions one. */
  range: string | null;
  provider: AiProviderRef;
}

export const AI_SUMMARY_KINDS = ['incident', 'postmortem', 'handoff', 'alert_storm'] as const;
export type AiSummaryKind = (typeof AI_SUMMARY_KINDS)[number];

export interface AiSummaryRequest {
  kind: AiSummaryKind;
  /** Incident key for incident and postmortem summaries. */
  ref?: string;
  /** Look-back for handoffs and alert storms. */
  hours?: number;
  /** Save as a document (shown under Assistant → Documents). */
  save?: boolean;
}

export interface AiSummary {
  kind: AiSummaryKind;
  title: string;
  markdown: string;
  citations: AiCitation[];
  provider: AiProviderRef;
  documentId: string | null;
  createdAt: number;
}

export interface AiDocument {
  id: string;
  kind: string;
  title: string;
  markdown: string;
  source: Record<string, unknown>;
  citations: AiCitation[];
  providerName: string | null;
  conversationId: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: number;
  updatedAt: number;
}

// ------------------------------------------------------------------------------------------ usage

export interface AiUsageBucket {
  key: string;
  label: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export interface AiUsageReport {
  days: number;
  /** Everyone's usage (admins) or only the caller's. */
  scope: 'all' | 'self';
  totals: { requests: number; tokensIn: number; tokensOut: number; costUsd: number; mcpCalls: number; errors: number };
  byDay: Array<{ day: string; requests: number; tokensIn: number; tokensOut: number; costUsd: number; mcpCalls: number }>;
  byUser: AiUsageBucket[];
  byProvider: AiUsageBucket[];
  byFeature: AiUsageBucket[];
  topTools: Array<{ tool: string; calls: number }>;
  recentMcp: Array<{ at: number; user: string | null; tool: string | null; ok: boolean; durationMs: number }>;
  /** Today's tokens for the caller and the daily limit. */
  today: { tokens: number; limit: number | null };
}

// ------------------------------------------------------------------------------------------ prompts + evals

export interface AiPrompt {
  id: string;
  title: string;
  description: string;
  prompt: string;
  category: string;
  builtin: boolean;
  uses: number;
  createdBy: { id: string; name: string } | null;
  updatedAt: number;
}

export interface AiEvalCase {
  id: string;
  question: string;
  /** Every entry must be called; an array entry means "any of these". */
  expectTools: Array<string | string[]>;
  /** Phrases the answer must contain (case-insensitive). */
  expectText?: string[];
  /** A proposed (not applied) write action is expected. */
  expectAction?: string;
}

export interface AiEvalResult {
  caseId: string;
  question: string;
  passed: boolean;
  score: number;
  toolsCalled: string[];
  missing: string[];
  missingText: string[];
  actions: string[];
  answer: string;
  durationMs: number;
  error: string | null;
}

export interface AiEvalRun {
  id: string;
  provider: { name: string; kind: string; model: string };
  status: 'running' | 'done' | 'failed';
  passed: number;
  total: number;
  score: number;
  results: AiEvalResult[];
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  error: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: number;
  finishedAt: number | null;
}

// ------------------------------------------------------------------------------------------ helpers

/** Splits text into plain parts and [n] citation markers. */
export function splitCitations(text: string): Array<{ text: string } | { ref: number }> {
  const out: Array<{ text: string } | { ref: number }> = [];
  const re = /\[(\d{1,3})\]/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ ref: Number(m[1]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function confidenceOf(score: number): AiConfidence {
  return score >= 0.7 ? 'high' : score >= 0.4 ? 'medium' : 'low';
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}
