import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  ArrowUp,
  Ban,
  BookOpen,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Copy,
  ExternalLink,
  FileText,
  Lock,
  Pencil,
  Sparkles,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AiCitation, AiContext, AiMessage, AiPrompt, AiProposedAction, AiProviderRef, AiToolCall } from '@shared/assistant';
import { formatTokens } from '@shared/assistant';
import { Badge, Button, Spinner } from '../../components/ui';
import { copyText } from '../../components/data';
import { errorMessage } from '../../lib/api';
import { hasRole, useUser } from '../../lib/auth';
import { formatMs, relativeTime } from '../../lib/format';
import { toast } from '../../lib/toast';
import { aiApi, aiKeys, streamChat, usePrompts } from './api';
import { AnswerMarkdown, CitationChip } from './markdown';
import { CITATION_ICONS, ProviderBadge, formatUsd } from './util';

// ------------------------------------------------------------------------------------------ state

export interface PendingStep {
  id: string;
  name: string;
  title: string;
  args: Record<string, unknown>;
  call?: AiToolCall;
}

export interface PendingAnswer {
  messageId: string | null;
  provider: AiProviderRef | null;
  content: string;
  steps: PendingStep[];
  citations: AiCitation[];
  actions: AiProposedAction[];
  error: string | null;
  startedAt: number;
}

const mergeCitations = (a: AiCitation[], b: AiCitation[]) => {
  const seen = new Set(a.map((c) => c.ref));
  return [...a, ...b.filter((c) => !seen.has(c.ref))].sort((x, y) => x.ref - y.ref);
};

function localMessage(partial: Partial<AiMessage> & Pick<AiMessage, 'id' | 'role' | 'content'>): AiMessage {
  return {
    conversationId: '',
    toolCalls: [],
    citations: [],
    actions: [],
    suggestions: [],
    context: {},
    provider: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    durationMs: 0,
    error: null,
    createdAt: Date.now(),
    ...partial,
  };
}

/**
 * A conversation with streaming answers. `conversationId` selects the conversation to show (null for a
 * new one); `onStarted` reports the id the server assigned to a new conversation. Switching away while
 * an answer streams leaves it running on the server, so it is saved and shows up when you come back.
 */
export function useChat({ conversationId, onStarted }: { conversationId: string | null; onStarted?: (id: string) => void }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState('');
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [pending, setPending] = useState<PendingAnswer | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [loading, setLoading] = useState(Boolean(conversationId));
  const [loadError, setLoadError] = useState<unknown>(null);
  const shown = useRef<string | null | undefined>(undefined);
  const token = useRef(0);
  const ctrl = useRef<AbortController | null>(null);
  const started = useRef(onStarted);
  useEffect(() => {
    started.current = onStarted;
  }, [onStarted]);

  const load = useCallback(
    (id: string) => {
      setLoading(true);
      setLoadError(null);
      qc.fetchQuery({ queryKey: aiKeys.conversation(id), queryFn: () => aiApi.conversation(id), staleTime: 0 })
        .then((d) => {
          if (shown.current !== id) return;
          setTitle(d.title);
          setMessages(d.messages);
        })
        .catch((err: unknown) => shown.current === id && setLoadError(err))
        .finally(() => shown.current === id && setLoading(false));
    },
    [qc],
  );

  useEffect(() => {
    if (conversationId === shown.current) return;
    shown.current = conversationId;
    token.current++;
    ctrl.current = null;
    setStreaming(false);
    setPending(null);
    setMessages([]);
    setTitle('');
    setLoadError(null);
    if (conversationId) load(conversationId);
    else setLoading(false);
  }, [conversationId, load]);

  const send = useCallback(
    async (text: string, context?: AiContext) => {
      const message = text.trim();
      if (!message || ctrl.current) return;
      const my = ++token.current;
      const abort = new AbortController();
      ctrl.current = abort;
      const live = () => token.current === my;
      const tempId = `local-user-${my}`;
      const acc: PendingAnswer = { messageId: null, provider: null, content: '', steps: [], citations: [], actions: [], error: null, startedAt: Date.now() };
      const show = () => live() && setPending({ ...acc });
      setStreaming(true);
      setMessages((m) => [...m, localMessage({ id: tempId, role: 'user', content: message, context: context ?? {} })]);
      show();
      let finished = false;
      let convId: string | null = shown.current ?? null;
      let failure: string | null = null;
      try {
        await streamChat(
          { conversationId: convId, message, context },
          (e) => {
            switch (e.type) {
              case 'start':
                convId = e.conversationId;
                acc.messageId = e.messageId;
                acc.provider = e.provider;
                if (live()) {
                  shown.current = e.conversationId;
                  setTitle(e.title);
                  setMessages((m) => m.map((x) => (x.id === tempId ? { ...x, id: e.userMessageId, conversationId: e.conversationId } : x)));
                  started.current?.(e.conversationId);
                }
                break;
              case 'tool_start':
                acc.steps = [...acc.steps, { id: e.id, name: e.name, title: e.title, args: e.args }];
                break;
              case 'tool':
                acc.steps = acc.steps.some((s) => s.id === e.call.id)
                  ? acc.steps.map((s) => (s.id === e.call.id ? { ...s, call: e.call } : s))
                  : [...acc.steps, { id: e.call.id, name: e.call.name, title: e.call.title, args: e.call.args, call: e.call }];
                acc.citations = mergeCitations(acc.citations, e.citations);
                break;
              case 'action':
                acc.actions = [...acc.actions, e.action];
                break;
              case 'delta':
                acc.content += e.text;
                break;
              case 'done':
                finished = true;
                if (live()) {
                  setMessages((m) => [...m, e.message]);
                  setPending(null);
                }
                return;
              case 'error':
                acc.error = e.message;
                break;
            }
            show();
          },
          abort.signal,
        );
        if (!finished) failure = acc.error ?? 'The answer ended before it was finished';
      } catch (err) {
        failure = abort.signal.aborted ? 'Stopped' : errorMessage(err);
      }
      if (live()) {
        if (failure)
          setMessages((m) => [
            ...m,
            localMessage({
              id: acc.messageId ?? `local-answer-${my}`,
              conversationId: convId ?? '',
              role: 'assistant',
              content: acc.content,
              toolCalls: acc.steps.flatMap((s) => (s.call ? [s.call] : [])),
              citations: acc.citations,
              provider: acc.provider,
              error: failure,
            }),
          ]);
        setPending(null);
        ctrl.current = null;
        setStreaming(false);
      } else if (ctrl.current === abort) ctrl.current = null;
      void qc.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
      void qc.invalidateQueries({ queryKey: ['assistant', 'usage'] });
      if (convId) void qc.invalidateQueries({ queryKey: aiKeys.conversation(convId) });
    },
    [qc],
  );

  const stop = useCallback(() => ctrl.current?.abort(), []);

  const resolveAction = useCallback(async (messageId: string, actionId: string, decision: 'apply' | 'dismiss') => {
    try {
      const res = await aiApi.resolveAction(messageId, actionId, decision);
      setMessages((m) => m.map((x) => (x.id === messageId ? res.message : x)));
      if (decision === 'apply') {
        if (res.action.status === 'failed') toast.error(res.action.result?.message ?? 'The action failed');
        else toast.success(res.action.result?.message ?? 'Done');
      }
      void qc.invalidateQueries({ queryKey: aiKeys.conversation(res.message.conversationId) });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [qc]);

  return { conversationId: shown.current ?? null, title, setTitle, messages, pending, streaming, loading, loadError, send, stop, resolveAction, reload: load };
}

export type ChatController = ReturnType<typeof useChat>;

// ------------------------------------------------------------------------------------------ messages

export function MessageList({
  chat,
  onAsk,
  onNavigate,
  compact,
  empty,
}: {
  chat: ChatController;
  onAsk: (text: string) => void;
  onNavigate?: () => void;
  compact?: boolean;
  empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const { messages, pending } = chat;
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  if (!messages.length && !pending) return <div className="min-h-0 flex-1 overflow-y-auto">{empty}</div>;
  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      className={clsx('min-h-0 flex-1 overflow-y-auto', compact ? 'px-4 py-4' : 'px-5 py-5')}
    >
      <div className={clsx('mx-auto flex flex-col', compact ? 'gap-5' : 'max-w-3xl gap-6')}>
        {messages.map((m) =>
          m.role === 'user' ? (
            <UserMessage key={m.id} message={m} />
          ) : (
            <AssistantMessage
              key={m.id}
              message={m}
              onAction={chat.resolveAction}
              onNavigate={onNavigate}
              suggestions={m === lastAssistant && !pending ? m.suggestions : []}
              onAsk={onAsk}
              compact={compact}
            />
          ),
        )}
        {pending && <PendingMessage pending={pending} onNavigate={onNavigate} />}
      </div>
    </div>
  );
}

function UserMessage({ message }: { message: AiMessage }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-zinc-800/90 px-3.5 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-100 ring-1 ring-zinc-700/60">
        {message.content}
      </div>
      {message.context.label && <span className="text-[11px] text-zinc-600">while viewing {message.context.label}</span>}
    </div>
  );
}

function AiAvatar({ busy }: { busy?: boolean }) {
  return (
    <div
      className={clsx(
        'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent-500/30 to-violet-500/20 text-accent-200 ring-1 ring-accent-500/30',
        busy && 'animate-pulse',
      )}
    >
      <Sparkles className="size-3.5" />
    </div>
  );
}

function AssistantMessage({
  message: m,
  onAction,
  onNavigate,
  suggestions,
  onAsk,
  compact,
}: {
  message: AiMessage;
  onAction: (messageId: string, actionId: string, decision: 'apply' | 'dismiss') => Promise<void>;
  onNavigate?: () => void;
  suggestions: string[];
  onAsk: (text: string) => void;
  compact?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const qc = useQueryClient();
  const saveDoc = async () => {
    setSaving(true);
    try {
      const doc = await aiApi.createDocument({ title: firstLine(m.content) || 'Assistant answer', markdown: m.content, kind: 'notebook', conversationId: m.conversationId || null });
      void qc.invalidateQueries({ queryKey: ['assistant', 'documents'] });
      toast.success(`Saved “${doc.title}” to documents`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex gap-3">
      <AiAvatar />
      <div className="min-w-0 flex-1">
        <MessageHeader provider={m.provider} at={m.createdAt} />
        {m.toolCalls.length > 0 && <ToolSteps steps={m.toolCalls.map((c) => ({ id: c.id, name: c.name, title: c.title, args: c.args, call: c }))} citations={m.citations} onNavigate={onNavigate} />}
        {m.content && <AnswerMarkdown source={m.content} citations={m.citations} onCite={onNavigate} className="mt-1.5" />}
        {m.error && <ErrorNote error={m.error} />}
        {m.actions.length > 0 && (
          <div className="mt-3 flex flex-col gap-2">
            {m.actions.map((a) => (
              <ActionCard key={a.id} action={a} onDecide={(d) => onAction(m.id, a.id, d)} onNavigate={onNavigate} />
            ))}
          </div>
        )}
        {m.citations.length > 0 && <Sources citations={m.citations} onNavigate={onNavigate} compact={compact} />}
        {m.content && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-600">
            {m.tokensIn + m.tokensOut > 0 && (
              <span title={`${m.tokensIn} tokens in · ${m.tokensOut} tokens out`}>
                {formatTokens(m.tokensIn)} in · {formatTokens(m.tokensOut)} out
              </span>
            )}
            {m.costUsd > 0 && <span>{formatUsd(m.costUsd)}</span>}
            {m.durationMs > 0 && <span>{formatMs(m.durationMs)}</span>}
            <span className="flex-1" />
            <FooterButton icon={<Copy />} label="Copy" onClick={() => void copyText(m.content).then(() => toast.success('Answer copied'))} />
            {!m.id.startsWith('local-') && <FooterButton icon={saving ? <Spinner className="size-3" /> : <FileText />} label="Save to documents" onClick={() => void saveDoc()} />}
          </div>
        )}
        {suggestions.length > 0 && <Suggestions items={suggestions} onAsk={onAsk} />}
      </div>
    </div>
  );
}

function PendingMessage({ pending, onNavigate }: { pending: PendingAnswer; onNavigate?: () => void }) {
  const working = !pending.content;
  return (
    <div className="flex gap-3">
      <AiAvatar busy={working} />
      <div className="min-w-0 flex-1">
        <MessageHeader provider={pending.provider} />
        {pending.steps.length > 0 && <ToolSteps steps={pending.steps} citations={pending.citations} running onNavigate={onNavigate} />}
        {pending.content ? (
          <div className="relative mt-1.5">
            <AnswerMarkdown source={pending.content} citations={pending.citations} onCite={onNavigate} />
            <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-accent-400 align-middle" aria-hidden />
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-2 text-[12.5px] text-zinc-500">
            <Spinner className="size-3.5" />
            {pending.steps.length ? 'Reading the results…' : 'Thinking…'}
          </div>
        )}
        {pending.actions.map((a) => (
          <div key={a.id} className="mt-3">
            <ActionCard action={a} />
          </div>
        ))}
        {pending.error && <ErrorNote error={pending.error} />}
      </div>
    </div>
  );
}

function MessageHeader({ provider, at }: { provider: AiProviderRef | null; at?: number }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-[12px]">
      <span className="font-semibold text-zinc-200">Opsvorn AI</span>
      <ProviderBadge provider={provider} />
      {at ? <span className="text-[11px] text-zinc-600">{relativeTime(new Date(at).toISOString())}</span> : null}
    </div>
  );
}

function ErrorNote({ error }: { error: string }) {
  const stopped = error === 'Stopped';
  return (
    <div
      className={clsx(
        'mt-2 flex items-start gap-2 rounded-lg px-3 py-2 text-[12.5px] ring-1',
        stopped ? 'bg-zinc-900 text-zinc-400 ring-zinc-800' : 'bg-rose-500/10 text-rose-200 ring-rose-500/25',
      )}
    >
      {stopped ? <Square className="mt-0.5 size-3.5 shrink-0" /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0" />}
      <span className="min-w-0 break-words">{stopped ? 'Stopped before the answer was finished.' : error}</span>
    </div>
  );
}

function FooterButton({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 [&_svg]:size-3">
      {icon}
      {label}
    </button>
  );
}

const firstLine = (s: string) =>
  s
    .split('\n')
    .map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/\*\*/g, '').replace(/\[\d+\]/g, '').trim())
    .find(Boolean)
    ?.slice(0, 120) ?? '';

// ------------------------------------------------------------------------------------------ tool steps

const STEP_ICON: Record<string, ReactNode> = {
  ok: <CircleCheck className="size-3.5 text-emerald-400" />,
  error: <CircleAlert className="size-3.5 text-rose-400" />,
  denied: <Lock className="size-3.5 text-amber-400" />,
  proposed: <Pencil className="size-3.5 text-accent-300" />,
};

/** The "show your work" panel: every tool the assistant ran, its arguments, result and sources. */
export function ToolSteps({
  steps,
  citations,
  running,
  onNavigate,
  defaultOpen,
}: {
  steps: PendingStep[];
  citations: AiCitation[];
  running?: boolean;
  onNavigate?: () => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen ?? false);
  const expanded = open || Boolean(running);
  const total = steps.reduce((n, s) => n + (s.call?.durationMs ?? 0), 0);
  const cites = useMemo(() => new Map(citations.map((c) => [c.ref, c])), [citations]);
  return (
    <div className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/40">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-zinc-400 hover:text-zinc-200"
        aria-expanded={expanded}
      >
        <Wrench className="size-3.5 text-zinc-500" />
        <span className="font-medium">{running ? 'Working' : 'Show your work'}</span>
        <span className="text-zinc-600">
          {steps.length} {steps.length === 1 ? 'step' : 'steps'}
          {!running && total > 0 && ` · ${formatMs(total)}`}
        </span>
        <ChevronRight className={clsx('ml-auto size-3.5 text-zinc-600 transition-transform', expanded && 'rotate-90')} />
      </button>
      {expanded && (
        <ol className="flex flex-col border-t border-zinc-800/80 px-2 py-1.5">
          {steps.map((s) => (
            <StepRow key={s.id} step={s} cites={cites} onNavigate={onNavigate} />
          ))}
        </ol>
      )}
    </div>
  );
}

function StepRow({ step, cites, onNavigate }: { step: PendingStep; cites: Map<number, AiCitation>; onNavigate?: () => void }) {
  const [open, setOpen] = useState(false);
  const c = step.call;
  const args = Object.entries(step.args ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return (
    <li className="rounded-md px-1.5 py-1 hover:bg-zinc-800/30">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">{c ? STEP_ICON[c.status] : <Spinner className="size-3" />}</span>
        <button type="button" onClick={() => setOpen((o) => !o)} className="min-w-0 flex-1 cursor-pointer text-left">
          <span className="text-[12px] font-medium text-zinc-200">{step.title}</span>
          <span className="ml-1.5 font-mono text-[11px] text-zinc-600">{step.name}</span>
          {c?.summary && <span className="block truncate text-[11.5px] text-zinc-500">{c.summary}</span>}
        </button>
        <span className="flex shrink-0 items-center gap-0.5">
          {c?.citations.map((r) => <CitationChip key={r} refNo={r} citation={cites.get(r)} onClick={onNavigate} />)}
        </span>
        {c && <span className="w-12 shrink-0 text-right text-[11px] text-zinc-600 tabular-nums">{formatMs(c.durationMs)}</span>}
      </div>
      {open && (
        <div className="mt-1 ml-5.5 flex flex-col gap-1.5 pb-1">
          {args.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {args.map(([k, v]) => (
                <span key={k} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400">
                  {k}: <span className="text-zinc-200">{typeof v === 'string' ? v : JSON.stringify(v)}</span>
                </span>
              ))}
            </div>
          )}
          {c?.preview && (
            <pre className="max-h-48 overflow-auto rounded-md border border-zinc-800 bg-zinc-950/80 px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-zinc-400">
              {c.preview}
            </pre>
          )}
        </div>
      )}
    </li>
  );
}

// ------------------------------------------------------------------------------------------ sources + actions

export function Sources({ citations, onNavigate, compact }: { citations: AiCitation[]; onNavigate?: () => void; compact?: boolean }) {
  return (
    <div className="mt-3">
      <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Sources</div>
      <div className={clsx('grid gap-1', compact ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2')}>
        {citations.map((c) => {
          const Icon = CITATION_ICONS[c.kind] ?? BookOpen;
          return (
            <Link
              key={c.ref}
              to={c.url}
              onClick={onNavigate}
              title={c.title}
              className="group flex min-w-0 items-center gap-2 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1 text-[12px] text-zinc-400 transition-colors hover:border-zinc-700 hover:bg-zinc-800/50 hover:text-zinc-100"
            >
              <span className="flex h-4 min-w-4 items-center justify-center rounded bg-zinc-800 px-1 font-mono text-[10px] font-semibold text-zinc-400 group-hover:text-zinc-100">
                {c.ref}
              </span>
              <Icon className="size-3.5 shrink-0 text-zinc-500" />
              <span className="truncate">{c.title}</span>
              <ExternalLink className="ml-auto size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
            </Link>
          );
        })}
      </div>
    </div>
  );
}

/** A write the assistant proposed; nothing changes until someone with the right role applies it. */
export function ActionCard({
  action: a,
  onDecide,
  onNavigate,
}: {
  action: AiProposedAction;
  onDecide?: (decision: 'apply' | 'dismiss') => Promise<void>;
  onNavigate?: () => void;
}) {
  const user = useUser();
  const [busy, setBusy] = useState<'apply' | 'dismiss' | null>(null);
  const allowed = hasRole(user, a.role);
  const decide = async (d: 'apply' | 'dismiss') => {
    if (!onDecide) return;
    setBusy(d);
    try {
      await onDecide(d);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={clsx('overflow-hidden rounded-lg border', a.status === 'pending' ? 'border-accent-500/40 bg-accent-500/[0.04]' : 'border-zinc-800 bg-zinc-900/40')}>
      <div className="flex items-start gap-2.5 px-3 py-2.5">
        <Pencil className="mt-0.5 size-3.5 shrink-0 text-accent-300" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-medium text-zinc-100">{a.title}</span>
            <ActionStatus action={a} />
          </div>
          {a.description && <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-400">{a.description}</p>}
        </div>
      </div>
      {a.diff.length > 0 && (
        <div className="border-t border-zinc-800/80 px-3 py-2">
          <table className="w-full text-[12px]">
            <tbody>
              {a.diff.map((d) => (
                <tr key={d.field} className="align-top">
                  <td className="w-32 py-0.5 pr-3 text-zinc-500">{d.field}</td>
                  <td className="py-0.5 font-mono text-[11.5px] break-all">
                    {d.before !== undefined && d.before !== null && d.before !== d.after && (
                      <span className="mr-1.5 text-rose-300/80 line-through decoration-rose-400/50">{d.before}</span>
                    )}
                    <span className="text-emerald-300">{d.after}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {a.status === 'pending' && onDecide && (
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800/80 bg-zinc-900/50 px-3 py-2">
          <Button size="sm" variant="primary" icon={<Check />} loading={busy === 'apply'} disabled={!allowed || busy !== null} onClick={() => void decide('apply')}>
            Apply
          </Button>
          <Button size="sm" variant="ghost" icon={<X />} loading={busy === 'dismiss'} disabled={busy !== null} onClick={() => void decide('dismiss')}>
            Dismiss
          </Button>
          <span className="ml-auto text-[11px] text-zinc-500">{allowed ? 'Nothing changes until you apply it.' : `Needs the ${a.role} role to apply.`}</span>
        </div>
      )}
      {a.status !== 'pending' && a.result?.message && (
        <div className="flex items-center gap-2 border-t border-zinc-800/80 px-3 py-1.5 text-[12px] text-zinc-400">
          <span className="min-w-0 flex-1 truncate">{a.result.message}</span>
          {a.result.url && (
            <Link to={a.result.url} onClick={onNavigate} className="inline-flex shrink-0 items-center gap-1 text-accent-300 hover:text-accent-200">
              Open <ExternalLink className="size-3" />
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

function ActionStatus({ action: a }: { action: AiProposedAction }) {
  if (a.status === 'applied') return <Badge tone="emerald" icon={<Check />}>Applied{a.resolvedBy ? ` by ${a.resolvedBy}` : ''}</Badge>;
  if (a.status === 'dismissed') return <Badge icon={<Ban />}>Dismissed</Badge>;
  if (a.status === 'failed') return <Badge tone="rose">Failed</Badge>;
  return <Badge tone="accent">Needs confirmation</Badge>;
}

function Suggestions({ items, onAsk }: { items: string[]; onAsk: (text: string) => void }) {
  return (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {items.map((s) => (
        <button
          key={s}
          type="button"
          onClick={() => onAsk(s)}
          className="cursor-pointer rounded-full border border-zinc-700/80 bg-zinc-900/60 px-2.5 py-1 text-[12px] text-zinc-300 transition-colors hover:border-accent-500/50 hover:bg-accent-500/10 hover:text-zinc-50"
        >
          {s}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ composer

export function Composer({
  onSend,
  onStop,
  streaming,
  disabled,
  placeholder = 'Ask about alerts, incidents, logs, traces, metrics or on-call…',
  context,
  onClearContext,
  initial,
  autoFocus,
  compact,
}: {
  onSend: (text: string) => void;
  onStop: () => void;
  streaming: boolean;
  disabled?: boolean;
  placeholder?: string;
  context?: AiContext | null;
  onClearContext?: () => void;
  initial?: string;
  autoFocus?: boolean;
  compact?: boolean;
}) {
  const [text, setText] = useState(initial ?? '');
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };
  useEffect(() => {
    if (initial) {
      setText(initial);
      requestAnimationFrame(() => {
        resize();
        ref.current?.focus();
      });
    }
  }, [initial]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  const submit = () => {
    if (streaming || disabled || !text.trim()) return;
    onSend(text);
    setText('');
    requestAnimationFrame(resize);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="rounded-xl border border-zinc-700/80 bg-zinc-900/80 shadow-lg shadow-black/20 transition-colors focus-within:border-accent-500/60"
    >
      {context?.label && (
        <div className="flex items-center gap-1.5 px-3 pt-2 text-[11px] text-zinc-500">
          <span>Context</span>
          <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
            <span className="truncate">{context.label}</span>
            {onClearContext && (
              <button type="button" aria-label="Remove context" onClick={onClearContext} className="cursor-pointer text-zinc-500 hover:text-zinc-200">
                <X className="size-3" />
              </button>
            )}
          </span>
        </div>
      )}
      <textarea
        ref={ref}
        rows={compact ? 1 : 2}
        value={text}
        disabled={disabled}
        aria-label="Message"
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          resize();
        }}
        onKeyDown={onKeyDown}
        className="block max-h-[200px] w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[13px] leading-relaxed text-zinc-100 placeholder:text-zinc-600 focus:outline-none disabled:opacity-50"
      />
      <div className="flex items-center gap-2 px-2 pb-2">
        <PromptPicker
          onPick={(p) => {
            setText(p.prompt);
            requestAnimationFrame(() => {
              resize();
              ref.current?.focus();
            });
          }}
        />
        {!compact && <span className="hidden text-[11px] text-zinc-600 sm:block">Enter to send · Shift+Enter for a new line</span>}
        <span className="flex-1" />
        {streaming ? (
          <Button type="button" size="sm" variant="secondary" icon={<Square className="fill-current" />} onClick={onStop}>
            Stop
          </Button>
        ) : (
          <Button type="submit" size="sm" variant="primary" icon={<ArrowUp />} disabled={disabled || !text.trim()} aria-label="Send">
            Send
          </Button>
        )}
      </div>
    </form>
  );
}

const CATEGORY_LABEL: Record<string, string> = {
  triage: 'Triage',
  investigate: 'Investigate',
  'on-call': 'On-call',
  reporting: 'Reporting',
  monitoring: 'Monitoring',
  general: 'General',
};

export const categoryLabel = (c: string) => CATEGORY_LABEL[c] ?? c;

/** Saved prompts; opens upwards because it sits in the composer at the bottom. */
function PromptPicker({ onPick }: { onPick: (p: AiPrompt) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const prompts = usePrompts();
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => root.current && !root.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const list = (prompts.data ?? []).filter((p) => !q || `${p.title} ${p.description} ${p.prompt}`.toLowerCase().includes(q.toLowerCase()));
  const groups = [...new Set(list.map((p) => p.category))];
  return (
    <div ref={root} className="relative">
      <Button type="button" size="xs" variant="ghost" icon={<BookOpen />} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        Prompts
      </Button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 flex max-h-[min(26rem,60vh)] w-[22rem] animate-pop-in flex-col overflow-hidden rounded-lg border border-zinc-700/80 bg-zinc-900 shadow-2xl shadow-black/60">
          <div className="border-b border-zinc-800 p-2">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search prompts…"
              className="h-7 w-full rounded-md bg-zinc-800/70 px-2 text-[12px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {prompts.isLoading && <div className="p-3 text-center text-[12px] text-zinc-500">Loading…</div>}
            {!prompts.isLoading && !list.length && <div className="p-3 text-center text-[12px] text-zinc-500">No prompts match</div>}
            {groups.map((g) => (
              <div key={g} className="mb-1">
                <div className="px-2 pt-1.5 pb-0.5 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">{categoryLabel(g)}</div>
                {list
                  .filter((p) => p.category === g)
                  .map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        onPick(p);
                        setOpen(false);
                        void aiApi.usePrompt(p.id).catch(() => undefined);
                      }}
                      className="block w-full cursor-pointer rounded-md px-2 py-1.5 text-left hover:bg-zinc-800"
                    >
                      <span className="block text-[12.5px] text-zinc-200">{p.title}</span>
                      {p.description && <span className="block truncate text-[11.5px] text-zinc-500">{p.description}</span>}
                    </button>
                  ))}
              </div>
            ))}
          </div>
          <Link to="/assistant/prompts" onClick={() => setOpen(false)} className="border-t border-zinc-800 px-3 py-2 text-[12px] text-accent-300 hover:bg-zinc-800/60">
            Manage the prompt library →
          </Link>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ empty state

export function StarterPrompts({ onAsk, compact, title = 'How can I help?' }: { onAsk: (text: string) => void; compact?: boolean; title?: string }) {
  const prompts = usePrompts();
  const top = (prompts.data ?? [])
    .slice()
    .sort((a, b) => b.uses - a.uses || Number(b.builtin) - Number(a.builtin))
    .slice(0, compact ? 4 : 6);
  return (
    <div className={clsx('mx-auto flex w-full flex-col items-center', compact ? 'px-4 py-6' : 'max-w-3xl px-6 py-12')}>
      <div className="flex size-11 items-center justify-center rounded-xl bg-gradient-to-br from-accent-500/30 to-violet-500/20 text-accent-200 ring-1 ring-accent-500/30">
        <Sparkles className="size-5" />
      </div>
      <h2 className={clsx('mt-3 font-semibold text-zinc-50', compact ? 'text-[15px]' : 'text-lg')}>{title}</h2>
      <p className="mt-1 max-w-md text-center text-[12.5px] leading-relaxed text-zinc-500">
        I answer from your live alerts, incidents, monitors, logs, traces, metrics and on-call data, cite every fact, and ask before changing anything.
      </p>
      <div className={clsx('mt-5 grid w-full gap-2', compact ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3')}>
        {top.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => {
              onAsk(p.prompt);
              void aiApi.usePrompt(p.id).catch(() => undefined);
            }}
            className="group flex cursor-pointer flex-col justify-start rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-left transition-colors hover:border-accent-500/40 hover:bg-accent-500/[0.06]"
          >
            <span className="block text-[12.5px] font-medium text-zinc-200 group-hover:text-zinc-50">{p.title}</span>
            <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug text-zinc-500">{p.description || p.prompt}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
