import clsx from 'clsx';
import {
  AlarmClock,
  ArrowRightLeft,
  ArrowUpRight,
  Bell,
  BellOff,
  Bot,
  CalendarClock,
  ChevronLeft,
  CircleCheck,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Flag,
  History,
  Link2,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Tag,
  Ticket,
  Trash2,
  Unlink,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  CASE_LINK_KINDS,
  CASE_PRIORITIES,
  CATEGORY_META,
  firstStatusOf,
  LINK_KIND_META,
  linkPath,
  PRIORITY_META,
  ticketStatusLabel,
  type CaseActivity,
  type CaseComment,
  type CaseDetail,
  type CaseLinkKind,
  type CasePriority,
  type CaseTicket,
} from '@shared/cases';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Field, Input, Select, TagInput } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { Avatar, Badge, Button, IconButton } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, fromLocalInput, pluralize, toLocalInput } from '../../lib/format';
import { useAction, useDocumentTitle, useMonitors, useServices, useUsers } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { PublicUser } from '../../lib/types';
import { Markdown, MarkdownEditor } from '../incidents/markdown';
import { casesApi, fileToBase64, useCase, useCaseAction, useCaseFacets, useConnectionOptions, useUpdateCase, type LinkInput } from './api';
import { caseHref, Person, PriorityChip, SlaBadge, SlaClockRow, sourceText, STATUS_DOT, StatusChip, TICKET_LABEL, TicketGlyph } from './common';

const MAX_ATTACHMENT = 5 * 1024 * 1024;

function Panel({ title, icon, actions, children, className }: { title: ReactNode; icon?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx('rounded-xl border border-zinc-800/80 bg-zinc-900/40', className)}>
      <header className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        {icon && <span className="text-zinc-500 [&_svg]:size-3.5">{icon}</span>}
        <h3 className="text-[12.5px] font-semibold text-zinc-200">{title}</h3>
        {actions && <div className="ml-auto flex items-center gap-1">{actions}</div>}
      </header>
      <div className="px-4 py-3">{children}</div>
    </section>
  );
}

function PropRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-2 py-1">
      <span className="text-xs text-zinc-500">{label}</span>
      <div className="min-w-0 text-[13px]">{children}</div>
    </div>
  );
}

// ------------------------------------------------------------------ title

function TitleEditor({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.title);
  const update = useUpdateCase(c.key);
  const save = () => {
    const t = value.trim();
    if (t && t !== c.title) update.mutate({ title: t });
    setEditing(false);
  };
  if (editing) {
    return (
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
          maxLength={300}
          className="!h-9 text-lg font-semibold"
          aria-label="Title"
        />
        <Button type="submit" variant="primary" size="sm">
          Save
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </form>
    );
  }
  return (
    <h1 className="group flex items-start gap-2 text-xl leading-snug font-semibold text-zinc-50">
      <span className="min-w-0 break-words">{c.title}</span>
      {canAct && (
        <button
          type="button"
          aria-label="Rename"
          onClick={() => {
            setValue(c.title);
            setEditing(true);
          }}
          className="mt-1 cursor-pointer rounded p-1 text-zinc-600 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-zinc-800 hover:text-zinc-200 focus:opacity-100"
        >
          <Pencil className="size-3.5" />
        </button>
      )}
    </h1>
  );
}

// ------------------------------------------------------------------ description

function Description({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const update = useCaseAction(c.key, (description: string) => casesApi.update(c.key, { description }), { onSuccess: () => setEditing(false) });
  return (
    <Panel
      title="Description"
      icon={<FileText />}
      actions={
        canAct &&
        !editing && (
          <Button
            size="xs"
            variant="ghost"
            icon={<Pencil />}
            onClick={() => {
              setDraft(c.description);
              setEditing(true);
            }}
          >
            Edit
          </Button>
        )
      }
    >
      {editing ? (
        <MarkdownEditor
          value={draft}
          onChange={setDraft}
          autoFocus
          rows={8}
          onSubmit={() => update.mutate(draft)}
          footer={
            <>
              <span className="text-[11px] text-zinc-600">⌘↵ to save</span>
              <div className="ml-auto flex gap-1.5">
                <Button size="xs" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button size="xs" variant="primary" onClick={() => update.mutate(draft)} loading={update.isPending}>
                  Save
                </Button>
              </div>
            </>
          }
        />
      ) : c.description.trim() ? (
        <Markdown source={c.description} />
      ) : (
        <p className="text-[13px] text-zinc-500">No description yet. {canAct ? 'Add what is known, the impact and the next steps.' : ''}</p>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ links

const LINK_HELP: Partial<Record<CaseLinkKind, { placeholder: string; hint: string }>> = {
  alert: { placeholder: '1234', hint: 'The alert number.' },
  incident: { placeholder: 'INC-42', hint: 'An incident key or id.' },
  case: { placeholder: 'OPS-12', hint: 'Another case, by key.' },
  url: { placeholder: 'https://…', hint: 'Any web page: a runbook, a dashboard, a pull request.' },
  signal: { placeholder: 'Signal id', hint: 'A security signal id.' },
  finding: { placeholder: 'Finding id', hint: 'A security finding id.' },
  notebook: { placeholder: 'Notebook id', hint: 'A notebook id.' },
};

function AddLinkModal({ c, open, onClose }: { c: CaseDetail; open: boolean; onClose: () => void }) {
  const [kind, setKind] = useState<CaseLinkKind>('url');
  const [ref, setRef] = useState('');
  const [title, setTitle] = useState('');
  const monitors = useMonitors();
  const services = useServices();
  const add = useCaseAction(c.key, (body: LinkInput) => casesApi.link(c.key, body), {
    success: 'Linked',
    onSuccess: () => {
      setRef('');
      setTitle('');
      onClose();
    },
  });
  const pick = kind === 'monitor' ? (monitors.data ?? []) : kind === 'service' ? (services.data ?? []) : null;
  const submit = () => ref.trim() && add.mutate({ kind, ref: ref.trim(), title: title.trim() || undefined });
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      icon={<Link2 />}
      title="Link to this case"
      description="Links show up on the case and, for alerts and incidents, on the other side too."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={add.isPending} disabled={!ref.trim()}>
            Add link
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Kind" htmlFor="link-kind">
          <Select
            id="link-kind"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as CaseLinkKind);
              setRef('');
            }}
            options={CASE_LINK_KINDS.map((k) => ({ value: k, label: LINK_KIND_META[k].label }))}
          />
        </Field>
        {pick ? (
          <Field label={LINK_KIND_META[kind].label} htmlFor="link-ref">
            <Select
              id="link-ref"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              placeholder={`Choose a ${LINK_KIND_META[kind].label.toLowerCase()}…`}
              options={pick.map((x) => ({ value: x.id, label: x.name }))}
            />
          </Field>
        ) : (
          <Field label={kind === 'url' ? 'URL' : 'Reference'} htmlFor="link-ref" hint={LINK_HELP[kind]?.hint}>
            <Input id="link-ref" data-autofocus value={ref} onChange={(e) => setRef(e.target.value)} placeholder={LINK_HELP[kind]?.placeholder} maxLength={2000} />
          </Field>
        )}
        <Field label="Title" htmlFor="link-title" hint="Optional. Defaults to the linked item's name.">
          <Input id="link-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function Links({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const [adding, setAdding] = useState(false);
  const unlink = useCaseAction(c.key, (id: string) => casesApi.unlink(c.key, id), { success: 'Link removed' });
  const groups = useMemo(() => {
    const m = new Map<CaseLinkKind, CaseDetail['linksList']>();
    for (const l of c.linksList) m.set(l.kind, [...(m.get(l.kind) ?? []), l]);
    return [...m.entries()];
  }, [c.linksList]);
  return (
    <Panel
      title={
        <>
          Linked items <span className="ml-1 font-normal text-zinc-500">{c.linksList.length || ''}</span>
        </>
      }
      icon={<Link2 />}
      actions={
        canAct && (
          <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setAdding(true)}>
            Link
          </Button>
        )
      }
    >
      {!c.linksList.length ? (
        <p className="text-[13px] text-zinc-500">Nothing linked. Link the alerts, incidents, monitors, services or docs this case is about.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {groups.map(([kind, links]) => (
            <div key={kind}>
              <div className="mb-1 text-[10.5px] font-semibold tracking-wide text-zinc-500 uppercase">{LINK_KIND_META[kind].plural}</div>
              <ul className="flex flex-col">
                {links.map((l) => {
                  const path = linkPath(l.kind, l.ref) ?? (l.url?.startsWith('/') ? l.url : null);
                  const body = (
                    <>
                      <span className="min-w-0 truncate">{l.title}</span>
                      {!path && <ExternalLink className="size-3 shrink-0 text-zinc-500" />}
                    </>
                  );
                  return (
                    <li key={l.id} className="group -mx-2 flex items-center gap-2 rounded-md px-2 py-1 hover:bg-zinc-800/50">
                      {path ? (
                        <Link to={path} className="flex min-w-0 items-center gap-1.5 text-[13px] text-zinc-200 hover:text-zinc-50 hover:underline">
                          {body}
                        </Link>
                      ) : (
                        <a href={l.url ?? l.ref} target="_blank" rel="noreferrer noopener" className="flex min-w-0 items-center gap-1.5 text-[13px] text-zinc-200 hover:text-zinc-50 hover:underline">
                          {body}
                        </a>
                      )}
                      {l.status && (
                        <Badge tone={/firing|active|down|open|critical/i.test(l.status) ? 'rose' : /resolved|up|closed|done|ok/i.test(l.status) ? 'emerald' : 'neutral'}>{l.status}</Badge>
                      )}
                      {canAct && (
                        <button
                          type="button"
                          aria-label={`Remove link to ${l.title}`}
                          onClick={() => unlink.mutate(l.id)}
                          className="ml-auto cursor-pointer rounded p-0.5 text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-rose-300 focus:opacity-100"
                        >
                          <Unlink className="size-3.5" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
      <AddLinkModal c={c} open={adding} onClose={() => setAdding(false)} />
    </Panel>
  );
}

// ------------------------------------------------------------------ comments and activity

/** `@` + the email local part, or the whole email when two people share a local part. */
function mentionHandle(u: PublicUser, all: PublicUser[]): string {
  const local = u.email.split('@')[0]!.toLowerCase();
  return all.filter((x) => x.email.split('@')[0]!.toLowerCase() === local).length > 1 ? u.email.toLowerCase() : local;
}

function CommentComposer({ c, users }: { c: CaseDetail; users: PublicUser[] }) {
  const [body, setBody] = useState('');
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [mention, setMention] = useState<{ q: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const send = useCaseAction(c.key, (text: string) => casesApi.comment(c.key, text), {
    onSuccess: () => {
      setBody('');
      setTab('write');
    },
  });
  const matches = mention
    ? users.filter((u) => {
        const q = mention.q.toLowerCase();
        return !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().startsWith(q);
      }).slice(0, 6)
    : [];

  const detect = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(^|[\s(])@([\w.+-]*)$/.exec(before);
    if (m) {
      setMention({ q: m[2]!, start: caret - m[2]!.length - 1 });
      setActive(0);
    } else setMention(null);
  };
  const insert = (u: PublicUser) => {
    if (!mention || !ref.current) return;
    const caret = ref.current.selectionStart;
    const handle = `@${mentionHandle(u, users)} `;
    const next = body.slice(0, mention.start) + handle + body.slice(caret);
    setBody(next);
    setMention(null);
    const pos = mention.start + handle.length;
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(pos, pos);
    });
  };
  const submit = () => body.trim() && !send.isPending && send.mutate(body.trim());

  return (
    <div className="relative rounded-lg border border-zinc-700/80 bg-zinc-900/60 focus-within:border-accent-500/60">
      <div className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-900/80 px-1.5 py-1">
        {(['write', 'preview'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={clsx('cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium transition-colors', tab === t ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300')}
          >
            {t === 'write' ? 'Comment' : 'Preview'}
          </button>
        ))}
        <span className="ml-auto pr-1 text-[11px] text-zinc-600">Markdown · @mention to notify</span>
      </div>
      {tab === 'write' ? (
        <textarea
          ref={ref}
          value={body}
          rows={3}
          placeholder="Add an update, a finding or a question. @name notifies people and adds them as watchers."
          onChange={(e) => {
            setBody(e.target.value);
            detect(e.target.value, e.target.selectionStart);
          }}
          onClick={(e) => detect(body, e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            if (mention && matches.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                insert(matches[active]!);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setMention(null);
                return;
              }
            }
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
          className="block min-h-20 w-full resize-y bg-transparent px-3 py-2 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
          aria-label="Comment"
        />
      ) : (
        <div className="min-h-20 px-3 py-2.5">{body.trim() ? <Markdown source={body} /> : <p className="text-[13px] text-zinc-600">Nothing to preview</p>}</div>
      )}
      {mention && matches.length > 0 && tab === 'write' && (
        <ul role="listbox" className="absolute top-full left-2 z-30 mt-1 w-72 animate-pop-in rounded-lg border border-zinc-700/80 bg-zinc-900 p-1 shadow-2xl shadow-black/60">
          {matches.map((u, i) => (
            <li key={u.id} role="option" aria-selected={i === active}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  insert(u);
                }}
                className={clsx('flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]', i === active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300')}
              >
                <Avatar name={u.name} size="xs" />
                <span className="truncate">{u.name}</span>
                <span className="ml-auto truncate font-mono text-[11px] text-zinc-500">@{mentionHandle(u, users)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 border-t border-zinc-800 bg-zinc-900/80 px-2 py-1.5">
        <span className="text-[11px] text-zinc-600">⌘↵ to send{c.ticketsList.length && c.project.sync.syncComments ? ' · also posted to the linked ticket' : ''}</span>
        <Button size="xs" variant="primary" className="ml-auto" onClick={submit} loading={send.isPending} disabled={!body.trim()}>
          Comment
        </Button>
      </div>
    </div>
  );
}

const SOURCE_BADGE: Record<CaseComment['source'], string | null> = { opsvorn: null, jira: 'via Jira', servicenow: 'via ServiceNow', slack: 'via Slack', rule: 'automation' };

function CommentItem({ c, comment, canEdit }: { c: CaseDetail; comment: CaseComment; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const edit = useCaseAction(c.key, (body: string) => casesApi.editComment(c.key, comment.id, body), { onSuccess: () => setEditing(false) });
  const remove = useCaseAction(c.key, () => casesApi.deleteComment(c.key, comment.id), { success: 'Comment deleted' });
  const edited = new Date(comment.updatedAt).getTime() - new Date(comment.createdAt).getTime() > 1000;
  const name = comment.author?.name ?? comment.authorName ?? 'Someone';
  return (
    <li className="relative flex gap-3 pb-5">
      <div className="relative z-10 shrink-0">
        {comment.source === 'rule' ? (
          <span className="flex size-7 items-center justify-center rounded-full bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/30">
            <Bot className="size-3.5" />
          </span>
        ) : (
          <Avatar name={name} size="md" />
        )}
      </div>
      <div className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900/70">
        <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5 text-xs">
          <span className="font-medium text-zinc-200">{name}</span>
          {SOURCE_BADGE[comment.source] && <Badge tone={comment.source === 'rule' ? 'violet' : 'sky'}>{SOURCE_BADGE[comment.source]}</Badge>}
          <RelativeTime value={comment.createdAt} className="text-zinc-500" />
          {edited && <span className="text-zinc-600">· edited</span>}
          {canEdit && !editing && (
            <Menu
              align="right"
              width="w-40"
              items={[
                {
                  label: 'Edit',
                  icon: <Pencil />,
                  onClick: () => {
                    setDraft(comment.body);
                    setEditing(true);
                  },
                },
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (await confirmDialog({ title: 'Delete this comment?', message: 'It is removed here; copies already posted to Jira, ServiceNow or Slack stay.', confirmLabel: 'Delete', danger: true }))
                      remove.mutate();
                  },
                },
              ]}
              trigger={({ toggle }) => (
                <button type="button" aria-label="Comment actions" onClick={toggle} className="ml-auto cursor-pointer rounded p-0.5 text-zinc-600 hover:bg-zinc-800 hover:text-zinc-200">
                  <MoreHorizontal className="size-3.5" />
                </button>
              )}
            />
          )}
        </div>
        <div className="px-3 py-2">
          {editing ? (
            <MarkdownEditor
              value={draft}
              onChange={setDraft}
              autoFocus
              rows={3}
              onSubmit={() => draft.trim() && edit.mutate(draft.trim())}
              footer={
                <div className="ml-auto flex gap-1.5">
                  <Button size="xs" variant="ghost" onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                  <Button size="xs" variant="primary" onClick={() => draft.trim() && edit.mutate(draft.trim())} loading={edit.isPending}>
                    Save
                  </Button>
                </div>
              }
            />
          ) : (
            <Markdown source={comment.body} />
          )}
        </div>
      </div>
    </li>
  );
}

const ACTIVITY_ICON: Record<string, ReactNode> = {
  created: <Plus />,
  status: <ArrowRightLeft />,
  priority: <Flag />,
  assignee: <UserRound />,
  team: <Users />,
  labels: <Tag />,
  due: <CalendarClock />,
  title: <Pencil />,
  description: <FileText />,
  link: <Link2 />,
  unlink: <Unlink />,
  attachment: <Paperclip />,
  rule: <Bot />,
  ticket: <Ticket />,
  sla: <AlarmClock />,
  comment_deleted: <Trash2 />,
};

const VIA: Record<string, string> = { jira: 'Jira', servicenow: 'ServiceNow', slack: 'Slack', api: 'the API' };

function ActivityItem({ a }: { a: CaseActivity }) {
  const error = a.meta?.error === true;
  const via = typeof a.meta?.via === 'string' ? VIA[a.meta.via] : undefined;
  return (
    <li className="relative flex gap-3 pb-4">
      <div
        className={clsx(
          'relative z-10 ml-1 flex size-5 shrink-0 items-center justify-center rounded-full ring-4 ring-zinc-950 [&_svg]:size-3',
          error || a.type === 'sla' ? 'bg-rose-500/20 text-rose-300' : a.type === 'rule' ? 'bg-violet-500/20 text-violet-300' : 'bg-zinc-800 text-zinc-400',
        )}
      >
        {ACTIVITY_ICON[a.type] ?? <History />}
      </div>
      <div className="min-w-0 flex-1 pt-px text-[12.5px] leading-relaxed">
        <span className={clsx(error ? 'text-rose-300' : 'text-zinc-300')}>{a.body}</span>
        {via && <span className="text-zinc-500"> via {via}</span>}
        <span className="text-zinc-600"> · </span>
        <RelativeTime value={a.createdAt} className="text-zinc-500" />
      </div>
    </li>
  );
}

type FeedTab = 'all' | 'comments' | 'history';

function Feed({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const me = useUser();
  const isAdmin = useCan('admin');
  const users = useUsers();
  const [tab, setTab] = useState<FeedTab>('all');
  const entries = useMemo(() => {
    const out: Array<{ at: number; node: ReactNode; kind: 'comment' | 'activity' }> = [];
    if (tab !== 'history')
      for (const m of c.commentsList)
        out.push({
          at: new Date(m.createdAt).getTime(),
          kind: 'comment',
          node: <CommentItem key={`c-${m.id}`} c={c} comment={m} canEdit={canAct && (isAdmin || m.author?.id === me.id)} />,
        });
    if (tab !== 'comments') for (const a of c.activity) out.push({ at: new Date(a.createdAt).getTime(), kind: 'activity', node: <ActivityItem key={`a-${a.id}`} a={a} /> });
    return out.sort((x, y) => y.at - x.at);
  }, [c, tab, canAct, isAdmin, me.id]);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <h3 className="text-[13px] font-semibold text-zinc-100">Activity</h3>
        <div className="flex items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5">
          {(
            [
              ['all', 'All'],
              ['comments', `Comments ${c.commentsList.length || ''}`],
              ['history', 'History'],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              onClick={() => setTab(v)}
              aria-pressed={tab === v}
              className={clsx('cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium', tab === v ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300')}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {canAct && tab !== 'history' && <CommentComposer c={c} users={users.data ?? []} />}
      {entries.length ? (
        <ol className="relative mt-1 before:absolute before:top-2 before:bottom-4 before:left-[13px] before:w-px before:bg-zinc-800">{entries.map((e) => e.node)}</ol>
      ) : (
        <p className="py-4 text-center text-[13px] text-zinc-500">{tab === 'comments' ? 'No comments yet.' : 'Nothing yet.'}</p>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ side panels

function Properties({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const users = useUsers();
  const facets = useCaseFacets();
  const update = useUpdateCase(c.key);
  const [team, setTeam] = useState<string | null>(null);
  const me = useUser();
  return (
    <Panel title="Details" icon={<FileText />}>
      <div className="flex flex-col">
        <PropRow label="Assignee">
          {canAct ? (
            <div className="flex items-center gap-1.5">
              <Select
                inputSize="sm"
                value={c.assignee?.id ?? ''}
                onChange={(e) => update.mutate({ assigneeId: e.target.value || null })}
                placeholder="Unassigned"
                options={(users.data ?? []).map((u) => ({ value: u.id, label: u.id === me.id ? `${u.name} (you)` : u.name }))}
                className="min-w-0 flex-1"
                aria-label="Assignee"
              />
              {c.assignee?.id !== me.id && (
                <Button size="xs" variant="ghost" onClick={() => update.mutate({ assigneeId: me.id })} title="Assign to me">
                  Me
                </Button>
              )}
            </div>
          ) : (
            <Person user={c.assignee} />
          )}
        </PropRow>
        <PropRow label="Team">
          {canAct ? (
            <>
              <Input
                inputSize="sm"
                list="case-detail-teams"
                value={team ?? c.team ?? ''}
                onChange={(e) => setTeam(e.target.value)}
                onBlur={() => {
                  if (team !== null && team.trim() !== (c.team ?? '')) update.mutate({ team: team.trim() || null });
                  setTeam(null);
                }}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                placeholder="No team"
                maxLength={80}
                aria-label="Team"
              />
              <datalist id="case-detail-teams">
                {(facets.data?.teams ?? []).map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </>
          ) : (
            <span className={c.team ? 'text-zinc-200' : 'text-zinc-500'}>{c.team ?? 'None'}</span>
          )}
        </PropRow>
        <PropRow label="Due">
          {canAct ? (
            <Input
              inputSize="sm"
              type="datetime-local"
              defaultValue={toLocalInput(c.dueAt)}
              key={c.dueAt ?? 'none'}
              onBlur={(e) => {
                const next = fromLocalInput(e.target.value);
                if ((next ?? null) !== (c.dueAt ? new Date(c.dueAt).toISOString() : null)) update.mutate({ dueAt: next });
              }}
              aria-label="Due date"
              className={clsx(c.dueAt && new Date(c.dueAt).getTime() < Date.now() && c.category !== 'done' && 'text-rose-300')}
            />
          ) : (
            <span className="text-zinc-200">{c.dueAt ? formatDateTime(c.dueAt) : 'No due date'}</span>
          )}
        </PropRow>
        <div className="py-1.5">
          <div className="mb-1.5 text-xs text-zinc-500">Labels</div>
          {canAct ? (
            <TagInput value={c.labels} onChange={(labels) => update.mutate({ labels })} placeholder="Add a label" suggestions={(facets.data?.labels ?? []).map((l) => l.label)} />
          ) : c.labels.length ? (
            <div className="flex flex-wrap gap-1">
              {c.labels.map((l) => (
                <Badge key={l}>{l}</Badge>
              ))}
            </div>
          ) : (
            <span className="text-[13px] text-zinc-500">None</span>
          )}
        </div>
        <div className="mt-1 border-t border-zinc-800/70 pt-2">
          <PropRow label="Project">
            <Link to={`/cases?project=${c.project.key}`} className="text-zinc-200 hover:underline">
              {c.project.key} · {c.project.name}
            </Link>
          </PropRow>
          <PropRow label="Source">
            <span className="text-zinc-300">
              {c.source.kind === 'alert' && c.source.ref ? (
                <Link to={`/alerts/${c.source.ref}`} className="hover:underline">
                  {sourceText(c.source)}
                </Link>
              ) : (
                sourceText(c.source)
              )}
              {c.source.ruleId && <span className="text-zinc-500"> (rule)</span>}
            </span>
          </PropRow>
          <PropRow label="Opened">
            <span className="text-zinc-300">
              <RelativeTime value={c.createdAt} />
              {c.createdBy && <span className="text-zinc-500"> by {c.createdBy.name}</span>}
            </span>
          </PropRow>
          {c.closedAt && (
            <PropRow label="Closed">
              <RelativeTime value={c.closedAt} className="text-zinc-300" />
            </PropRow>
          )}
        </div>
      </div>
    </Panel>
  );
}

function SlaPanel({ c }: { c: CaseDetail }) {
  const target = c.project.slas[c.priority];
  if (!target?.responseMins && !target?.resolveMins) {
    return (
      <Panel title="SLA" icon={<AlarmClock />}>
        <p className="text-xs text-zinc-500">
          {c.project.key} has no SLA for {c.priority}.{' '}
          <Link to={`/cases/settings/projects/${c.project.key}?tab=slas`} className="text-accent-300 hover:underline">
            Set targets
          </Link>
        </p>
      </Panel>
    );
  }
  return (
    <Panel title="SLA" icon={<AlarmClock />} actions={<SlaBadge sla={c.sla} />}>
      <div className="flex flex-col gap-3">
        <SlaClockRow label="First response" clock={c.sla.response} createdAt={c.createdAt} />
        <SlaClockRow label="Resolution" clock={c.sla.resolution} createdAt={c.createdAt} />
      </div>
    </Panel>
  );
}

function TicketRow({ c, t, canAct }: { c: CaseDetail; t: CaseTicket; canAct: boolean }) {
  const refresh = useCaseAction(c.key, () => casesApi.refreshTicket(c.key, t.id), { success: `${t.externalKey} refreshed` });
  const unlink = useCaseAction(c.key, () => casesApi.unlinkTicket(c.key, t.id), { success: `${t.externalKey} unlinked` });
  return (
    <li className="flex flex-col gap-1 py-1.5">
      <div className="flex items-center gap-2">
        <TicketGlyph kind={t.kind} />
        <a href={t.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 font-mono text-[12.5px] font-medium text-zinc-100 hover:underline">
          {t.externalKey}
          <ArrowUpRight className="size-3 text-zinc-500" />
        </a>
        {t.status && <Badge tone={/done|closed|resolved/i.test(ticketStatusLabel(t.kind, t.status)) ? 'emerald' : 'neutral'}>{ticketStatusLabel(t.kind, t.status)}</Badge>}
        {canAct && (
          <Menu
            align="right"
            width="w-44"
            items={[
              { label: 'Refresh now', icon: <RefreshCw />, onClick: () => refresh.mutate() },
              {
                label: 'Unlink',
                icon: <Unlink />,
                danger: true,
                onClick: async () => {
                  if (await confirmDialog({ title: `Unlink ${t.externalKey}?`, message: `Opsvorn stops syncing with it. The ${TICKET_LABEL[t.kind]} ticket itself is left alone.`, confirmLabel: 'Unlink', danger: true }))
                    unlink.mutate();
                },
              },
            ]}
            trigger={({ toggle }) => <IconButton label={`${t.externalKey} actions`} size="sm" onClick={toggle} className="ml-auto">{refresh.isPending ? <RefreshCw className="animate-spin" /> : <MoreHorizontal />}</IconButton>}
          />
        )}
      </div>
      <div className="pl-7 text-[11px] text-zinc-500">
        {t.connectionName}
        {t.syncedAt && (
          <>
            {' · synced '}
            <RelativeTime value={t.syncedAt} />
          </>
        )}
      </div>
      {t.error && <div className="ml-7 rounded-md bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300">{t.error}</div>}
    </li>
  );
}

function Tickets({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const options = useConnectionOptions();
  const ticketConns = (options.data ?? []).filter((o) => (o.kind === 'jira' || o.kind === 'servicenow') && o.enabled);
  const linked = new Set(c.ticketsList.map((t) => t.connectionId));
  const free = ticketConns.filter((o) => !linked.has(o.id));
  const [linking, setLinking] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const create = useCaseAction(c.key, (connectionId: string) => casesApi.createTicket(c.key, { connectionId }), {
    success: (d) => {
      const t = d.ticketsList.find((x) => !linked.has(x.connectionId));
      return t ? `Opened ${t.externalKey}` : 'Ticket opened';
    },
  });
  const linkExisting = useCaseAction(c.key, (v: { connectionId: string; externalKey: string }) => casesApi.createTicket(c.key, v), {
    success: (_d, v) => `Linked ${v.externalKey}`,
    onSuccess: () => {
      setLinking(null);
      setKey('');
    },
  });

  const items: MenuItem[] = free.flatMap((o) => [
    { label: `Open a ${TICKET_LABEL[o.kind as 'jira' | 'servicenow']} ticket`, hint: o.name, icon: <Plus />, onClick: () => create.mutate(o.id) },
    { label: `Link an existing one`, hint: o.name, icon: <Link2 />, onClick: () => setLinking(o.id) },
  ]);

  return (
    <Panel
      title="Tickets"
      icon={<Ticket />}
      actions={
        canAct &&
        free.length > 0 && (
          <Menu
            align="right"
            width="w-72"
            items={items}
            trigger={({ toggle }) => (
              <Button size="xs" variant="ghost" icon={<Plus />} onClick={toggle} loading={create.isPending}>
                Add
              </Button>
            )}
          />
        )
      }
    >
      {c.ticketsList.length ? (
        <ul className="-my-1 flex flex-col divide-y divide-zinc-800/60">
          {c.ticketsList.map((t) => (
            <TicketRow key={t.id} c={c} t={t} canAct={canAct} />
          ))}
        </ul>
      ) : ticketConns.length ? (
        <p className="text-xs text-zinc-500">Not synced. Open a Jira or ServiceNow ticket and status, priority and comments sync both ways.</p>
      ) : (
        <p className="text-xs text-zinc-500">
          No ticketing connection yet.{' '}
          <Link to="/cases/settings?tab=connections" className="text-accent-300 hover:underline">
            Connect Jira or ServiceNow
          </Link>
        </p>
      )}
      {linking && (
        <form
          className="mt-2 flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) linkExisting.mutate({ connectionId: linking, externalKey: key.trim() });
          }}
        >
          <Input inputSize="sm" autoFocus value={key} onChange={(e) => setKey(e.target.value)} placeholder={ticketConns.find((o) => o.id === linking)?.kind === 'jira' ? 'OPS-123' : 'INC0010001'} aria-label="Ticket key" mono />
          <Button size="sm" type="submit" loading={linkExisting.isPending} disabled={!key.trim()}>
            Link
          </Button>
          <IconButton label="Cancel" size="sm" onClick={() => setLinking(null)}>
            <X />
          </IconButton>
        </form>
      )}
    </Panel>
  );
}

function Watchers({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const users = useUsers();
  const add = useCaseAction(c.key, (id: string) => casesApi.addWatchers(c.key, [id]), { success: 'Watcher added' });
  const remove = useCaseAction(c.key, (id: string) => casesApi.removeWatcher(c.key, id));
  const ids = new Set(c.watchers.map((w) => w.id));
  const others = (users.data ?? []).filter((u) => !ids.has(u.id));
  return (
    <Panel
      title={
        <>
          Watchers <span className="ml-1 font-normal text-zinc-500">{c.watchers.length || ''}</span>
        </>
      }
      icon={<Bell />}
      actions={
        canAct &&
        others.length > 0 && (
          <Menu
            align="right"
            width="w-56"
            items={others.slice(0, 25).map((u) => ({ label: u.name, icon: <Avatar name={u.name} size="xs" />, onClick: () => add.mutate(u.id) }))}
            trigger={({ toggle }) => (
              <Button size="xs" variant="ghost" icon={<Plus />} onClick={toggle}>
                Add
              </Button>
            )}
          />
        )
      }
    >
      {c.watchers.length ? (
        <ul className="flex flex-wrap gap-1.5">
          {c.watchers.map((w) => (
            <li key={w.id} className="group inline-flex items-center gap-1.5 rounded-full bg-zinc-800/70 py-0.5 pr-2 pl-0.5 text-xs text-zinc-300">
              <Avatar name={w.name} size="xs" />
              {w.name}
              {canAct && (
                <button type="button" aria-label={`Remove ${w.name}`} onClick={() => remove.mutate(w.id)} className="-mr-1 hidden cursor-pointer text-zinc-500 group-hover:inline hover:text-rose-300">
                  <X className="size-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-zinc-500">Nobody yet. Watchers get an email for comments and status changes.</p>
      )}
    </Panel>
  );
}

function Attachments({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useCaseAction(c.key, (v: { name: string; contentType: string; data: string }) => casesApi.attach(c.key, v), { success: (_d, v) => `Attached ${v.name}` });
  const remove = useCaseAction(c.key, (id: string) => casesApi.deleteAttachment(c.key, id), { success: 'Attachment removed' });
  const onFiles = async (files: FileList | null) => {
    for (const f of Array.from(files ?? [])) {
      if (f.size > MAX_ATTACHMENT) {
        toast.error(`${f.name} is larger than 5 MB`);
        continue;
      }
      try {
        upload.mutate({ name: f.name, contentType: f.type || 'application/octet-stream', data: await fileToBase64(f) });
      } catch (err) {
        toast.error(`Could not read ${f.name}`, { description: err instanceof Error ? err.message : undefined });
      }
    }
    if (input.current) input.current.value = '';
  };
  return (
    <Panel
      title={
        <>
          Attachments <span className="ml-1 font-normal text-zinc-500">{c.attachments.length || ''}</span>
        </>
      }
      icon={<Paperclip />}
      actions={
        canAct && (
          <>
            <input ref={input} type="file" multiple hidden onChange={(e) => void onFiles(e.target.files)} />
            <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => input.current?.click()} loading={upload.isPending}>
              Upload
            </Button>
          </>
        )
      }
    >
      {c.attachments.length ? (
        <ul className="-my-1 flex flex-col">
          {c.attachments.map((a) => {
            const viewable = /^(image\/|text\/|application\/pdf)/.test(a.contentType);
            return (
              <li key={a.id} className="group flex items-center gap-2 py-1">
                {a.contentType.startsWith('image/') ? (
                  <img src={casesApi.attachmentUrl(c.key, a.id, true)} alt="" className="size-8 shrink-0 rounded border border-zinc-800 object-cover" />
                ) : (
                  <span className="flex size-8 shrink-0 items-center justify-center rounded border border-zinc-800 bg-zinc-900 text-zinc-500">
                    <FileText className="size-4" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <a
                    href={casesApi.attachmentUrl(c.key, a.id, viewable)}
                    target={viewable ? '_blank' : undefined}
                    rel="noreferrer noopener"
                    className="block truncate text-[12.5px] text-zinc-200 hover:underline"
                    title={a.name}
                  >
                    {a.name}
                  </a>
                  <div className="text-[11px] text-zinc-500">
                    {formatBytes(a.size)}
                    {a.uploadedBy && ` · ${a.uploadedBy.name}`}
                  </div>
                </div>
                <a href={casesApi.attachmentUrl(c.key, a.id)} download={a.name} aria-label={`Download ${a.name}`} className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                  <Download className="size-3.5" />
                </a>
                {canAct && (
                  <button
                    type="button"
                    aria-label={`Delete ${a.name}`}
                    className="cursor-pointer rounded p-1 text-zinc-600 opacity-0 group-hover:opacity-100 hover:text-rose-300 focus:opacity-100"
                    onClick={async () => {
                      if (await confirmDialog({ title: `Delete ${a.name}?`, confirmLabel: 'Delete', danger: true })) remove.mutate(a.id);
                    }}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-zinc-500">Screenshots, logs or exports, up to 5 MB each.</p>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ header

function StatusControl({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const update = useUpdateCase(c.key);
  const chip = <StatusChip name={c.statusName} color={c.statusColor} category={c.category} className="!h-6 !px-2 !text-[12px]" />;
  if (!canAct) return chip;
  const items: MenuItem[] = [];
  for (const cat of ['open', 'active', 'done'] as const) {
    const list = c.project.statuses.filter((s) => s.category === cat);
    if (!list.length) continue;
    if (items.length) items.push('divider');
    for (const s of list)
      items.push({
        label: s.name,
        hint: s.key === c.status ? 'current' : CATEGORY_META[cat].label,
        icon: <span className={clsx('ml-0.5 size-2 rounded-full', STATUS_DOT[s.color])} />,
        disabled: s.key === c.status,
        onClick: () => update.mutate({ status: s.key }),
      });
  }
  return (
    <Menu
      align="left"
      width="w-56"
      items={items}
      trigger={({ toggle }) => (
        <button type="button" onClick={toggle} className="cursor-pointer rounded-md hover:brightness-125" aria-label="Change status">
          {chip}
        </button>
      )}
    />
  );
}

function PriorityControl({ c, canAct }: { c: CaseDetail; canAct: boolean }) {
  const update = useUpdateCase(c.key);
  const chip = <PriorityChip priority={c.priority} label className="!h-6 !px-2 !text-[12px]" />;
  if (!canAct) return chip;
  return (
    <Menu
      align="left"
      width="w-64"
      items={CASE_PRIORITIES.map((p: CasePriority) => ({
        label: `${p} · ${PRIORITY_META[p].label}`,
        hint: p === c.priority ? 'current' : undefined,
        icon: <Flag />,
        disabled: p === c.priority,
        onClick: () => update.mutate({ priority: p }),
      }))}
      trigger={({ toggle }) => (
        <button type="button" onClick={toggle} className="cursor-pointer rounded-md hover:brightness-125" aria-label="Change priority">
          {chip}
        </button>
      )}
    />
  );
}

/** The obvious next step for the current category: start, resolve or reopen. */
function NextStep({ c }: { c: CaseDetail }) {
  const update = useUpdateCase(c.key);
  const next =
    c.category === 'open'
      ? { status: firstStatusOf(c.project.statuses, 'active'), label: 'Start work', icon: <Play /> }
      : c.category === 'active'
        ? { status: firstStatusOf(c.project.statuses, 'done'), label: 'Close case', icon: <CircleCheck /> }
        : { status: firstStatusOf(c.project.statuses, 'open'), label: 'Reopen', icon: <RotateCcw /> };
  return (
    <Button variant={c.category === 'active' ? 'success' : 'secondary'} icon={next.icon} onClick={() => update.mutate({ status: next.status.key })} loading={update.isPending}>
      {next.label}
    </Button>
  );
}

function CaseHeader({ c }: { c: CaseDetail }) {
  const navigate = useNavigate();
  const canAct = useCan('responder');
  const isAdmin = useCan('admin');
  const watch = useCaseAction(c.key, (on: boolean) => casesApi.watch(c.key, on), { success: (_d, on) => (on ? 'Watching this case' : 'Stopped watching') });
  const remove = useAction(() => casesApi.remove(c.key), {
    invalidate: ['cases'],
    success: `Deleted ${c.key}`,
    onSuccess: () => void navigate('/cases', { replace: true }),
  });
  const menu: MenuItem[] = [
    {
      label: 'Copy link',
      icon: <Copy />,
      onClick: () => void navigator.clipboard?.writeText(`${window.location.origin}${caseHref(c)}`).then(() => toast.success('Link copied')),
    },
    { label: 'Copy key', icon: <Copy />, onClick: () => void navigator.clipboard?.writeText(c.key).then(() => toast.success(`${c.key} copied`)) },
    { label: 'Open the board', icon: <ArrowRightLeft />, href: `/cases/board?project=${c.project.key}` },
  ];
  if (isAdmin)
    menu.push('divider', {
      label: 'Delete case',
      icon: <Trash2 />,
      danger: true,
      onClick: async () => {
        if (
          await confirmDialog({
            title: `Delete ${c.key}?`,
            message: 'Comments, links, attachments and history are deleted. Linked tickets stay in Jira or ServiceNow.',
            confirmLabel: 'Delete case',
            danger: true,
            typeToConfirm: c.key,
          })
        )
          remove.mutate();
      },
    });

  return (
    <div className="mb-6 flex flex-col gap-3">
      <Link to="/cases" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300">
        <ChevronLeft className="size-3.5" /> Cases
      </Link>
      <div className="flex flex-wrap items-center gap-2">
        <span className="tabular font-mono text-[13px] text-zinc-400">{c.key}</span>
        <StatusControl c={c} canAct={canAct} />
        <PriorityControl c={c} canAct={canAct} />
        <SlaBadge sla={c.sla} className="!h-6 !px-2 !text-[12px]" />
        {c.tickets.map((t) => (
          <a key={`${t.kind}-${t.key}`} href={t.url ?? undefined} target="_blank" rel="noreferrer noopener" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-zinc-800/70 pr-2 pl-0.5 font-mono text-[11.5px] text-zinc-300 hover:text-zinc-50">
            <TicketGlyph kind={t.kind} />
            {t.key}
          </a>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" icon={c.watching ? <BellOff /> : <Bell />} onClick={() => watch.mutate(!c.watching)} loading={watch.isPending}>
            {c.watching ? 'Unwatch' : 'Watch'}
          </Button>
          {canAct && <NextStep c={c} />}
          <Menu
            align="right"
            width="w-48"
            items={menu}
            trigger={({ toggle }) => (
              <IconButton label="More actions" onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      </div>
      <TitleEditor key={c.title} c={c} canAct={canAct} />
    </div>
  );
}

export default function CasePage() {
  const { ref = '' } = useParams();
  const q = useCase(ref);
  const canAct = useCan('responder');
  const c = q.data;
  useDocumentTitle(c ? `${c.key} ${c.title}` : ref);

  if (q.isLoading) return <LoadingState />;
  if (q.error && !c)
    return (q.error as { status?: number }).status === 404 ? (
      <EmptyState
        icon={<MessageSquare />}
        title={`${ref} doesn't exist`}
        description="It may have been deleted, or the key is mistyped."
        action={
          <Link to="/cases" className="text-sm text-accent-300 hover:underline">
            Back to cases
          </Link>
        }
      />
    ) : (
      <ErrorState error={q.error} onRetry={() => void q.refetch()} />
    );
  if (!c) return null;

  return (
    <>
      <CaseHeader c={c} />
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Description c={c} canAct={canAct} />
          <Links c={c} canAct={canAct} />
          <Feed c={c} canAct={canAct} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Properties c={c} canAct={canAct} />
          <SlaPanel c={c} />
          <Tickets c={c} canAct={canAct} />
          <Watchers c={c} canAct={canAct} />
          <Attachments c={c} canAct={canAct} />
          {c.project.counts && (
            <p className="px-1 text-[11px] text-zinc-600">
              {c.project.key} has {pluralize(c.project.counts.open + c.project.counts.active, 'open case')}
              {c.project.counts.breached ? `, ${c.project.counts.breached} past SLA` : ''}.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
