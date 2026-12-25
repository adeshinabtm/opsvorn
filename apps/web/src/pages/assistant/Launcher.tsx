import clsx from 'clsx';
import { Maximize2, MessageSquarePlus, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import type { AiContext } from '@shared/assistant';
import { ErrorState, LoadingState } from '../../components/data';
import { IconButton } from '../../components/ui';
import { useAiStatus } from './api';
import { Composer, MessageList, StarterPrompts, useChat } from './chat';
import { contextFromLocation, ProviderBadge } from './util';

const OPEN_KEY = 'opsvorn.assistant.launcher.open';
const CONVERSATION_KEY = 'opsvorn.assistant.launcher.conversation';

const read = (k: string) => {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string | null) => {
  try {
    if (v === null) sessionStorage.removeItem(k);
    else sessionStorage.setItem(k, v);
  } catch {
    // Storage can be unavailable (private mode); the launcher still works for this page view.
  }
};

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The assistant on every page: a button in the header (or Ctrl/⌘ + /) opens a side panel that knows what you're
 * looking at. Mounted once by the app shell; hidden on the assistant's own pages.
 */
export function AssistantLauncher() {
  const { pathname } = useLocation();
  const status = useAiStatus();
  const [open, setOpen] = useState(() => read(OPEN_KEY) === '1');
  const [mounted, setMounted] = useState(open);
  const onAssistant = pathname === '/assistant' || pathname.startsWith('/assistant/');
  const available = Boolean(status.data?.enabled) && !onAssistant;

  useEffect(() => {
    write(OPEN_KEY, open ? '1' : null);
    if (open) setMounted(true);
  }, [open]);

  useEffect(() => {
    if (!available) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '/') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [available]);

  if (!available) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={`Ask Opsvorn (${isMac ? '⌘' : 'Ctrl'} /)`}
        aria-expanded={open}
        className="focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] font-medium text-zinc-200 hover:bg-zinc-800 aria-expanded:bg-accent-400/10"
      >
        <Sparkles className="size-4 text-accent-300" />
        <span className="max-xl:sr-only">Ask Opsvorn</span>
      </button>
      {mounted && createPortal(<LauncherPanel open={open} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function LauncherPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const status = useAiStatus();
  const [conversationId, setConversationId] = useState<string | null>(() => read(CONVERSATION_KEY));
  const chat = useChat({ conversationId, onStarted: setConversationId });
  const pageContext = useMemo(() => contextFromLocation(pathname, search), [pathname, search]);
  const [dropped, setDropped] = useState<string | null>(null);
  const context: AiContext | null = pageContext.label && dropped !== pageContext.path ? pageContext : null;

  useEffect(() => write(CONVERSATION_KEY, conversationId), [conversationId]);
  // A conversation deleted elsewhere: start fresh instead of showing the error.
  useEffect(() => {
    if (chat.loadError && conversationId) setConversationId(null);
  }, [chat.loadError, conversationId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && document.activeElement?.closest('[data-assistant-launcher]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const send = (text: string) => void chat.send(text, context ?? { path: pageContext.path });
  const openFull = () => {
    navigate(conversationId ? `/assistant/c/${conversationId}` : '/assistant');
    onClose();
  };

  return (
    <aside
      data-assistant-launcher
      aria-label="Assistant"
      aria-hidden={!open}
      inert={!open}
      className={clsx(
        'fixed top-14 right-0 bottom-0 z-30 flex w-[min(27rem,100vw)] flex-col border-l border-zinc-800 bg-zinc-950 shadow-(--panel-shadow) transition-transform duration-200 ease-out sm:top-16',
        open ? 'translate-x-0' : 'pointer-events-none translate-x-full',
      )}
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-800/80 pr-2 pl-4">
        <Sparkles className="size-4 shrink-0 text-accent-300" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-zinc-100">{chat.title || 'Assistant'}</div>
        </div>
        {status.data && <ProviderBadge provider={status.data.providers.chat} className="hidden sm:inline-flex" />}
        <IconButton label="New chat" onClick={() => setConversationId(null)} disabled={!conversationId && !chat.messages.length}>
          <MessageSquarePlus />
        </IconButton>
        <IconButton label="Open in the assistant" onClick={openFull}>
          <Maximize2 />
        </IconButton>
        <IconButton label="Close" onClick={onClose}>
          <X />
        </IconButton>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {chat.loading ? (
          <LoadingState label="Loading conversation" />
        ) : chat.loadError ? (
          <div className="p-4">
            <ErrorState error={chat.loadError} />
          </div>
        ) : (
          <MessageList chat={chat} onAsk={send} compact empty={<LauncherEmpty context={context} onAsk={send} />} />
        )}
      </div>
      <div className="shrink-0 border-t border-zinc-800/80 p-3">
        <Composer
          onSend={send}
          onStop={chat.stop}
          streaming={chat.streaming}
          context={context}
          onClearContext={() => setDropped(pageContext.path ?? '')}
          autoFocus={open}
          compact
          placeholder={context?.label ? `Ask about ${context.label}…` : 'Ask anything about your systems…'}
        />
      </div>
    </aside>
  );
}

function suggestionsFor(ctx: AiContext | null): string[] {
  if (!ctx) return [];
  if (ctx.incidentRef)
    return [`Summarize ${ctx.incidentRef} so far`, `What changed right before ${ctx.incidentRef} started?`, `Which customers and services does ${ctx.incidentRef} affect?`];
  if (ctx.alertId) return [`Why did alert #${ctx.alertId} fire?`, `Is alert #${ctx.alertId} related to a recent deploy?`, `Who is on call for alert #${ctx.alertId}?`];
  if (ctx.traceId) return ['Why is this trace slow?', 'Which span failed, and why?', 'Are other traces failing the same way?'];
  if (ctx.service) return [`How is ${ctx.service} doing right now?`, `What changed in ${ctx.service} today?`, `Show ${ctx.service} errors from the last hour`];
  if (ctx.monitorId) return ['Why is this monitor failing?', 'How reliable has this monitor been this week?'];
  if (ctx.dashboardId) return ['Summarize what this dashboard shows right now', 'Is anything on this dashboard unusual?'];
  if (ctx.query) return ['Explain these results', 'What stands out in this data?', 'Narrow this down to errors only'];
  return [];
}

function LauncherEmpty({ context, onAsk }: { context: AiContext | null; onAsk: (text: string) => void }) {
  const suggestions = suggestionsFor(context);
  if (!suggestions.length) return <StarterPrompts onAsk={onAsk} compact title="Ask Opsvorn" />;
  return (
    <div className="flex flex-col items-center px-4 py-8 text-center">
      <div className="mb-3 grid size-10 place-items-center rounded-xl bg-accent-500/10 text-accent-300">
        <Sparkles className="size-5" />
      </div>
      <h3 className="text-[14px] font-medium text-zinc-100">Ask about {context?.label}</h3>
      <p className="mt-1 text-[12px] text-zinc-500">The assistant reads the live data behind this page and cites it.</p>
      <div className="mt-4 flex w-full flex-col gap-1.5">
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onAsk(s)}
            className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-left text-[12.5px] text-zinc-300 transition-colors hover:border-zinc-700 hover:bg-zinc-900 hover:text-zinc-100"
          >
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}
