import clsx from 'clsx';
import { MessageSquarePlus, MoreHorizontal, Pencil, Pin, PinOff, Settings2, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import type { AiContext, AiConversation } from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Input, SearchInput } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Button, ButtonLink, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { aiApi, useAiStatus, useConversations } from './api';
import { Composer, MessageList, StarterPrompts, useChat } from './chat';
import { AssistantDisabled, AssistantNav, ProviderBadge } from './util';

const CONVERSATION_RE = /^\/assistant\/c\/([^/]+)/;

/** /assistant and /assistant/c/:id. Stays mounted across both so a new conversation keeps streaming. */
export default function ChatPage() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const id = CONVERSATION_RE.exec(pathname)?.[1] ?? null;
  const status = useAiStatus();
  const admin = useCan('admin');
  const chat = useChat({ conversationId: id, onStarted: (cid) => cid !== id && navigate(`/assistant/c/${cid}`, { replace: !id }) });
  useDocumentTitle(chat.title ? `${chat.title} · Assistant` : 'Assistant');

  // Context attached to the next message (from ?alert=, ?incident= or ?service=); cleared when it's sent.
  const [ctx, setCtx] = useState<AiContext | null>(null);
  useEffect(() => setCtx(null), [id]);

  // ?prompt= prefills the composer; ?ask= sends right away. Both keep the alert/incident/service context.
  const [prefill, setPrefill] = useState<string | undefined>(undefined);
  const consumed = useRef(false);
  useEffect(() => {
    const prompt = params.get('prompt');
    const ask = params.get('ask');
    if (!prompt && !ask) {
      consumed.current = false;
      return;
    }
    if (consumed.current) return;
    consumed.current = true;
    const context: AiContext = {};
    const alert = Number(params.get('alert'));
    if (alert > 0) context.alertId = alert;
    if (params.get('incident')) context.incidentRef = params.get('incident')!.slice(0, 64);
    if (params.get('service')) context.service = params.get('service')!.slice(0, 200);
    const labels = [context.alertId && `Alert #${context.alertId}`, context.incidentRef, context.service].filter(Boolean);
    if (labels.length) context.label = labels.join(' · ');
    setParams({}, { replace: true });
    if (ask && status.data?.enabled !== false) void chat.send(ask, labels.length ? context : undefined);
    else {
      setPrefill(prompt ?? ask ?? undefined);
      setCtx(labels.length ? context : null);
    }
  }, [params, setParams, chat, status.data?.enabled]);
  const send = (text: string) => {
    void chat.send(text, ctx ?? undefined);
    setCtx(null);
  };

  if (status.data && !status.data.enabled)
    return (
      <div>
        <Header />
        <AssistantNav />
        <AssistantDisabled />
      </div>
    );

  // Fills the space under the app header (3.5rem) and the main padding (2 × 1.5rem); the message list scrolls.
  return (
    <div className="flex h-[calc(100dvh-6.5rem)] min-h-[36rem] flex-col">
      <Header
        actions={
          <>
            {status.data && <ProviderBadge provider={status.data.providers.chat} className="mr-1" />}
            {admin && (
              <ButtonLink to="/assistant/settings" size="sm" variant="ghost" icon={<Settings2 />}>
                Models
              </ButtonLink>
            )}
            <Button size="sm" icon={<MessageSquarePlus />} onClick={() => navigate('/assistant')} disabled={!id && !chat.messages.length}>
              New chat
            </Button>
          </>
        }
      />
      <AssistantNav />
      {status.data?.demoOnly && admin && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-accent-500/25 bg-accent-500/[0.06] px-3 py-2 text-[12.5px] text-zinc-300">
          <Sparkles className="size-3.5 text-accent-300" />
          <span>
            Answers come from the built-in offline model, which works without any key. Connect OpenAI, Azure OpenAI, Anthropic or a local model for free-form answers.
          </span>
          <Link to="/assistant/settings" className="ml-auto font-medium text-accent-300 hover:text-accent-200">
            Connect a model →
          </Link>
        </div>
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/40">
        <ConversationSidebar activeId={id} />
        <section className="flex min-w-0 flex-1 flex-col">
          {id && !chat.loadError && <ConversationBar id={id} title={chat.title} onRenamed={chat.setTitle} />}
          {chat.loading ? (
            <LoadingState label="Loading conversation" />
          ) : chat.loadError instanceof ApiError && chat.loadError.status === 404 ? (
            <EmptyState
              title="Conversation unavailable"
              description="This chat is private or no longer exists. Choose one of your conversations or start a new chat."
              action={<ButtonLink to="/assistant" variant="primary">Start a new chat</ButtonLink>}
            />
          ) : chat.loadError ? (
            <div className="p-6">
              <ErrorState error={chat.loadError} onRetry={() => id && chat.reload(id)} />
            </div>
          ) : (
            <MessageList chat={chat} onAsk={send} empty={<StarterPrompts onAsk={send} />} />
          )}
          <div className="border-t border-zinc-800/80 bg-zinc-950/60 p-3">
            <div className="mx-auto max-w-3xl">
              <Composer
                onSend={send}
                onStop={chat.stop}
                streaming={chat.streaming}
                initial={prefill}
                context={ctx}
                onClearContext={() => setCtx(null)}
                autoFocus
                disabled={chat.loading || Boolean(chat.loadError)}
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

function Header({ actions }: { actions?: ReactNode }) {
  return (
    <PageHeader
      icon={<Sparkles />}
      title="Assistant"
      description="Ask about your systems in plain language. Answers cite the live data they come from, and changes wait for your confirmation."
      actions={actions}
      className="mb-4"
    />
  );
}

function ConversationSidebar({ activeId }: { activeId: string | null }) {
  const [q, setQ] = useState('');
  const debounced = useDebounced(q, 250);
  const list = useConversations(debounced);
  const items = list.data ?? [];
  const pinned = items.filter((c) => c.pinned);
  const rest = items.filter((c) => !c.pinned);
  return (
    <aside className="hidden w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/20 md:flex">
      <div className="p-2.5">
        <SearchInput value={q} onChange={setQ} placeholder="Search conversations…" className="sm:w-full" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {list.isLoading && <div className="px-3 py-6 text-center text-[12px] text-zinc-600">Loading…</div>}
        {!list.isLoading && !items.length && (
          <div className="px-3 py-8 text-center text-[12px] leading-relaxed text-zinc-600">{q ? 'No conversations match.' : 'Your conversations show up here.'}</div>
        )}
        {pinned.length > 0 && <Group label="Pinned" items={pinned} activeId={activeId} />}
        {rest.length > 0 && <Group label={pinned.length ? 'Recent' : undefined} items={rest} activeId={activeId} />}
      </div>
    </aside>
  );
}

function Group({ label, items, activeId }: { label?: string; items: AiConversation[]; activeId: string | null }) {
  return (
    <div className="mb-2">
      {label && <div className="px-2 pt-1 pb-1 text-[10.5px] font-medium tracking-wide text-zinc-600 uppercase">{label}</div>}
      {items.map((c) => (
        <ConversationItem key={c.id} c={c} active={c.id === activeId} />
      ))}
    </div>
  );
}

function ConversationItem({ c, active }: { c: AiConversation; active: boolean }) {
  return (
    <Link
      to={`/assistant/c/${c.id}`}
      title={`${c.title}\n${formatDateTime(c.updatedAt)}`}
      className={clsx(
        'group flex min-w-0 items-start gap-2 rounded-md px-2 py-1.5 transition-colors',
        active ? 'bg-zinc-800/80 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          {c.pinned && <Pin className="size-3 shrink-0 text-accent-400" />}
          <span className="truncate text-[12.5px] font-medium">{c.title}</span>
        </div>
        <div className="truncate text-[11px] text-zinc-600">
          {relativeTime(c.updatedAt)}
          {c.context.label && ` · ${c.context.label}`}
        </div>
      </div>
    </Link>
  );
}

function ConversationBar({ id, title, onRenamed }: { id: string; title: string; onRenamed: (title: string) => void }) {
  const navigate = useNavigate();
  const list = useConversations('');
  const conv = useMemo(() => list.data?.find((c) => c.id === id), [list.data, id]);
  const [renaming, setRenaming] = useState(false);
  const invalidate = [['assistant', 'conversations']];
  const pin = useAction((pinned: boolean) => aiApi.updateConversation(id, { pinned }), { invalidate, success: (_d, p) => (p ? 'Pinned' : 'Unpinned') });
  const remove = useAction(() => aiApi.deleteConversation(id), {
    invalidate,
    success: 'Conversation deleted',
    onSuccess: () => navigate('/assistant', { replace: true }),
  });
  return (
    <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-2">
      <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-200">{title || conv?.title || 'Conversation'}</h2>
      {conv?.context.label && <span className="hidden truncate text-[11px] text-zinc-600 lg:block">Started from {conv.context.label}</span>}
      <Menu
        width="w-44"
        trigger={({ toggle }) => (
          <IconButton label="Conversation actions" size="sm" onClick={toggle}>
            <MoreHorizontal />
          </IconButton>
        )}
        items={[
          { label: conv?.pinned ? 'Unpin' : 'Pin', icon: conv?.pinned ? <PinOff /> : <Pin />, onClick: () => pin.mutate(!conv?.pinned) },
          { label: 'Rename', icon: <Pencil />, onClick: () => setRenaming(true) },
          'divider',
          {
            label: 'Delete',
            icon: <Trash2 />,
            danger: true,
            onClick: async () => {
              if (await confirmDialog({ title: 'Delete this conversation?', message: 'Its messages are deleted for good.', confirmLabel: 'Delete' })) remove.mutate();
            },
          },
        ]}
      />
      {renaming && <RenameModal id={id} title={conv?.title ?? title} onClose={() => setRenaming(false)} onRenamed={onRenamed} />}
    </div>
  );
}

function RenameModal({ id, title, onClose, onRenamed }: { id: string; title: string; onClose: () => void; onRenamed: (title: string) => void }) {
  const [value, setValue] = useState(title);
  const save = useAction(() => aiApi.updateConversation(id, { title: value.trim() }), {
    invalidate: [['assistant', 'conversations']],
    success: 'Renamed',
    onSuccess: (c) => {
      onRenamed(c.title);
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      title="Rename conversation"
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!value.trim()} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) save.mutate();
        }}
      >
        <Input autoFocus value={value} maxLength={200} onChange={(e) => setValue(e.target.value)} aria-label="Title" />
      </form>
    </Modal>
  );
}
