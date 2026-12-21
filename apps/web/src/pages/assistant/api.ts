import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AiConversation,
  AiConversationDetail,
  AiDocument,
  AiEvalCase,
  AiEvalRun,
  AiInvestigation,
  AiMessage,
  AiPrompt,
  AiProposedAction,
  AiProviderInfo,
  AiProviderInput,
  AiProviderTestResult,
  AiQueryRequest,
  AiQueryResult,
  AiSettings,
  AiSettingsView,
  AiStatus,
  AiStreamEvent,
  AiSummary,
  AiSummaryRequest,
  AiToolInfo,
  AiUsageReport,
  AiChatRequest,
} from '@shared/assistant';
import { ApiError, http } from '../../lib/api';

export const PROMPT_CATEGORIES = ['triage', 'investigate', 'on-call', 'reporting', 'monitoring', 'general'] as const;
export type PromptCategory = (typeof PROMPT_CATEGORIES)[number];

export const DOCUMENT_KINDS = ['notebook', 'incident_summary', 'postmortem', 'handoff', 'alert_storm'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_KIND_LABELS: Record<string, string> = {
  notebook: 'Notebook',
  incident_summary: 'Incident summary',
  postmortem: 'Postmortem draft',
  handoff: 'On-call handoff',
  alert_storm: 'Alert storm',
};

export type ProviderDraft = Partial<AiProviderInput> & { id?: string };
export interface PromptInput {
  title: string;
  description: string;
  prompt: string;
  category: PromptCategory;
}

const B = '/assistant';
const enc = encodeURIComponent;

export const aiApi = {
  status: () => http.get<AiStatus>(`${B}/status`),
  tools: () => http.get<{ tools: AiToolInfo[] }>(`${B}/tools`),
  settings: () => http.get<AiSettingsView>(`${B}/settings`),
  saveSettings: (s: Partial<AiSettings>) => http.put<AiSettings>(`${B}/settings`, s),

  createProvider: (p: AiProviderInput) => http.post<AiProviderInfo>(`${B}/providers`, p),
  updateProvider: (id: string, p: Partial<AiProviderInput>) => http.patch<AiProviderInfo>(`${B}/providers/${enc(id)}`, p),
  deleteProvider: (id: string) => http.del(`${B}/providers/${enc(id)}`),
  testDraft: (p: ProviderDraft) => http.post<AiProviderTestResult>(`${B}/providers/test`, p),
  testProvider: (id: string) => http.post<AiProviderTestResult>(`${B}/providers/${enc(id)}/test`),
  models: (p: ProviderDraft) => http.post<{ models: string[]; error: string | null }>(`${B}/providers/models`, p),

  chat: (body: AiChatRequest) =>
    http.post<{ conversationId: string; title: string; userMessageId: string; message: AiMessage }>(`${B}/chat?stream=0`, body),
  conversations: (q?: { q?: string; limit?: number }) => http.get<AiConversation[]>(`${B}/conversations`, q),
  conversation: (id: string) => http.get<AiConversationDetail>(`${B}/conversations/${enc(id)}`),
  updateConversation: (id: string, patch: { title?: string; pinned?: boolean }) => http.patch<AiConversation>(`${B}/conversations/${enc(id)}`, patch),
  deleteConversation: (id: string) => http.del(`${B}/conversations/${enc(id)}`),
  resolveAction: (messageId: string, actionId: string, decision: 'apply' | 'dismiss') =>
    http.post<{ action: AiProposedAction; message: AiMessage }>(`${B}/actions/${enc(messageId)}/${enc(actionId)}/${decision}`),

  query: (body: AiQueryRequest) => http.post<AiQueryResult>(`${B}/query`, body),
  summary: (body: AiSummaryRequest) => http.post<AiSummary>(`${B}/summaries`, body),

  investigations: (q?: { targetType?: 'alert' | 'incident'; ref?: string; limit?: number }) => http.get<AiInvestigation[]>(`${B}/investigations`, q),
  investigation: (id: string) => http.get<AiInvestigation>(`${B}/investigations/${enc(id)}`),
  investigate: (body: { targetType: 'alert' | 'incident'; ref: string; providerId?: string | null }) => http.post<AiInvestigation>(`${B}/investigations`, body),
  postInvestigation: (id: string) => http.post<AiInvestigation>(`${B}/investigations/${enc(id)}/post`),

  documents: (q?: { kind?: string; q?: string; limit?: number }) => http.get<AiDocument[]>(`${B}/documents`, q),
  document: (id: string) => http.get<AiDocument>(`${B}/documents/${enc(id)}`),
  createDocument: (body: { title: string; markdown: string; kind?: DocumentKind; conversationId?: string | null }) => http.post<AiDocument>(`${B}/documents`, body),
  updateDocument: (id: string, patch: { title?: string; markdown?: string }) => http.patch<AiDocument>(`${B}/documents/${enc(id)}`, patch),
  deleteDocument: (id: string) => http.del(`${B}/documents/${enc(id)}`),

  prompts: () => http.get<AiPrompt[]>(`${B}/prompts`),
  createPrompt: (p: PromptInput) => http.post<AiPrompt>(`${B}/prompts`, p),
  updatePrompt: (id: string, p: Partial<PromptInput>) => http.patch<AiPrompt>(`${B}/prompts/${enc(id)}`, p),
  deletePrompt: (id: string) => http.del(`${B}/prompts/${enc(id)}`),
  usePrompt: (id: string) => http.post<{ uses: number }>(`${B}/prompts/${enc(id)}/use`),

  evals: () => http.get<{ cases: AiEvalCase[]; runs: AiEvalRun[] }>(`${B}/evals`),
  evalRun: (id: string) => http.get<AiEvalRun>(`${B}/evals/${enc(id)}`),
  runEvals: (body: { providerId?: string | null; cases?: string[] }) => http.post<AiEvalRun>(`${B}/evals`, body),

  usage: (q: { days: number; all?: boolean }) => http.get<AiUsageReport>(`${B}/usage`, { days: q.days, all: q.all ? 1 : undefined }),
};

// ------------------------------------------------------------------------------------------ query hooks

export const aiKeys = {
  status: ['assistant', 'status'] as const,
  tools: ['assistant', 'tools'] as const,
  settings: ['assistant', 'settings'] as const,
  conversations: (q: string) => ['assistant', 'conversations', q] as const,
  conversation: (id: string) => ['assistant', 'conversation', id] as const,
  investigations: (q: object) => ['assistant', 'investigations', q] as const,
  investigation: (id: string) => ['assistant', 'investigation', id] as const,
  documents: (q: object) => ['assistant', 'documents', q] as const,
  document: (id: string) => ['assistant', 'document', id] as const,
  prompts: ['assistant', 'prompts'] as const,
  evals: ['assistant', 'evals'] as const,
  evalRun: (id: string) => ['assistant', 'eval', id] as const,
  usage: (days: number, all: boolean) => ['assistant', 'usage', days, all] as const,
};

export const useAiStatus = () => useQuery({ queryKey: aiKeys.status, queryFn: aiApi.status, staleTime: 30_000 });
export const useAiTools = () => useQuery({ queryKey: aiKeys.tools, queryFn: aiApi.tools, staleTime: 60_000 });
export const useAiSettings = (enabled = true) => useQuery({ queryKey: aiKeys.settings, queryFn: aiApi.settings, enabled });

export const useConversations = (q = '') =>
  useQuery({ queryKey: aiKeys.conversations(q), queryFn: () => aiApi.conversations({ q: q || undefined, limit: 100 }), placeholderData: keepPreviousData });
export const useConversation = (id: string | undefined) =>
  useQuery({ queryKey: aiKeys.conversation(id ?? ''), queryFn: () => aiApi.conversation(id!), enabled: Boolean(id) });

const running = (s: { status: string } | undefined) => s?.status === 'running';

export const useInvestigations = (q: { targetType?: 'alert' | 'incident'; ref?: string; limit?: number } = {}, enabled = true) =>
  useQuery({
    queryKey: aiKeys.investigations(q),
    queryFn: () => aiApi.investigations(q),
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.some(running) ? 2000 : 30_000),
  });
export const useInvestigation = (id: string | undefined) =>
  useQuery({
    queryKey: aiKeys.investigation(id ?? ''),
    queryFn: () => aiApi.investigation(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => (running(query.state.data) ? 1200 : false),
  });

export const useDocuments = (q: { kind?: string; q?: string } = {}) =>
  useQuery({ queryKey: aiKeys.documents(q), queryFn: () => aiApi.documents({ ...q, limit: 200 }), placeholderData: keepPreviousData });
export const useDocument = (id: string | undefined) =>
  useQuery({ queryKey: aiKeys.document(id ?? ''), queryFn: () => aiApi.document(id!), enabled: Boolean(id) });

export const usePrompts = () => useQuery({ queryKey: aiKeys.prompts, queryFn: aiApi.prompts, staleTime: 30_000 });

export const useEvals = () =>
  useQuery({ queryKey: aiKeys.evals, queryFn: aiApi.evals, refetchInterval: (query) => (query.state.data?.runs.some(running) ? 1500 : false) });

export const useUsage = (days: number, all: boolean) =>
  useQuery({ queryKey: aiKeys.usage(days, all), queryFn: () => aiApi.usage({ days, all }), placeholderData: keepPreviousData });

// ------------------------------------------------------------------------------------------ chat stream

/**
 * Posts a chat message and reads the Server-Sent Events answer. Aborting the signal stops the
 * run on the server too; the partial answer is kept with the error "Stopped".
 */
export async function streamChat(body: AiChatRequest, onEvent: (e: AiStreamEvent) => void, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/v1/assistant/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  if (!res.ok || !res.body) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      message = data.error ?? data.message ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (chunk: string) => {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const json = line.slice(5).trim();
      if (!json) continue;
      try {
        onEvent(JSON.parse(json) as AiStreamEvent);
      } catch {
        /* a malformed line is skipped */
      }
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut = buffer.indexOf('\n\n');
    while (cut >= 0) {
      flush(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
      cut = buffer.indexOf('\n\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) flush(buffer);
}
