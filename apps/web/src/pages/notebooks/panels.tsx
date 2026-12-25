// Notebook side panels and dialogs: comment threads with @mentions, version history with diffs,
// share links, the scheduled report, links to a service, incident or alert, the template gallery,
// JSON import and "save as template".
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  AtSign,
  CalendarCheck,
  CalendarClock,
  Check,
  ClipboardCheck,
  Ellipsis,
  FileUp,
  Gauge,
  LayoutTemplate,
  Link2,
  MessageSquare,
  Microscope,
  Pencil,
  RotateCcw,
  Send,
  Share2,
  Snowflake,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { VariableValues } from '@shared/dashboards';
import {
  CELL_META,
  diffNotebooks,
  mentionedUsers,
  NOTEBOOK_LIMITS,
  SHARE_EXPIRIES,
  type Cell,
  type CellChange,
  type LineChange,
  type Notebook,
  type NotebookComment,
  type NotebookDiff,
  type NotebookInput,
  type NotebookReportInput,
  type NotebookShare,
  type NotebookShareCreated,
  type NotebookTemplateInfo,
  type ShareExpiry,
} from '@shared/notebooks';
import { CopyField, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Field, Input, MultiSelect, Select, SegmentedControl, TagInput, Textarea, Toggle, useTagDraft } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, IconButton, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { hasRole, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, pluralize, timezones } from '../../lib/format';
import { useAction, useAlerts, useChannels, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useIncidentList } from '../incidents/api';
import { nbKeys, notebooksApi, useComments, useNotebookTemplates, usePeople, type Person } from './api';
import { useListKeys } from './editors';
import { CELL_ICONS, cellLabel, timeLabel } from './lib';
import { CommentText } from './markdown';

// ---------------------------------------------------------------- @mention textarea

/** A textarea that completes `@name` from the people in Opsvorn. Cmd/Ctrl+Enter submits. */
export function MentionTextarea({
  value,
  onChange,
  onSubmit,
  placeholder,
  autoFocus,
  rows = 2,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  rows?: number;
}) {
  const people = usePeople();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const matches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return (people.data ?? [])
      .filter((p) => {
        const name = p.name.toLowerCase();
        return name.startsWith(q) || name.split(/\s+/).some((w) => w.startsWith(q)) || p.email.toLowerCase().startsWith(q);
      })
      .slice(0, 6);
  }, [mention, people.data]);
  const pick = (p: Person) => {
    const el = ref.current;
    if (!el || !mention) return;
    const caret = el.selectionStart;
    const next = `${value.slice(0, mention.start)}@${p.name} ${value.slice(caret)}`;
    const pos = mention.start + p.name.length + 2;
    onChange(next);
    setMention(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };
  const keys = useListKeys(matches, pick);
  const detect = (text: string, caret: number) => {
    const m = /(^|[^\p{L}\p{N}_])@([\p{L}\p{N}_.'-]*(?: [\p{L}\p{N}_.'-]*)?)$/u.exec(text.slice(0, caret));
    setMention(m ? { start: caret - m[2]!.length - 1, query: m[2]! } : null);
  };
  return (
    <div className="relative">
      <Textarea
        ref={ref}
        rows={rows}
        value={value}
        autoFocus={autoFocus}
        maxLength={NOTEBOOK_LIMITS.comment}
        placeholder={placeholder}
        onChange={(e) => {
          onChange(e.target.value);
          detect(e.target.value, e.target.selectionStart);
        }}
        onBlur={() => setTimeout(() => setMention(null), 120)}
        onKeyDown={(e) => {
          if (mention && matches.length) {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setMention(null);
              return;
            }
            if (keys.onKeyDown(e)) return;
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSubmit();
          }
        }}
        className="text-[13px]"
      />
      {mention && matches.length > 0 && (
        <div role="listbox" className="absolute top-full left-0 z-30 mt-1 w-64 overflow-hidden rounded-lg border border-zinc-700/80 bg-zinc-900 py-1 shadow-xl shadow-black/50">
          {matches.map((p, i) => (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={i === keys.active}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => keys.setActive(i)}
              onClick={() => pick(p)}
              className={clsx('flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left', i === keys.active ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300')}
            >
              <Avatar name={p.name} size="xs" />
              <span className="min-w-0">
                <span className="block truncate text-[13px]">{p.name}</span>
                <span className="block truncate text-[11px] text-zinc-500">{p.email}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- comments

interface Thread {
  root: NotebookComment;
  replies: NotebookComment[];
  last: string;
}

function threadsOf(comments: NotebookComment[]): Thread[] {
  const replies = new Map<string, NotebookComment[]>();
  for (const c of comments) if (c.parentId) replies.set(c.parentId, [...(replies.get(c.parentId) ?? []), c]);
  return comments
    .filter((c) => !c.parentId)
    .map((root) => {
      const r = (replies.get(root.id) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { root, replies: r, last: r.at(-1)?.createdAt ?? root.createdAt };
    })
    .sort((a, b) => b.last.localeCompare(a.last));
}

type ThreadFilter = 'open' | 'resolved' | 'all';

/** Who and what a comment scope is about: undefined is every thread, null the notebook itself. */
export type CommentScope = string | null | undefined;

export function CommentsDrawer({
  notebook,
  cells,
  values,
  scope,
  onScope,
  focusComment,
  open,
  onClose,
  onGoToCell,
}: {
  notebook: Notebook;
  cells: Cell[];
  values: VariableValues;
  scope: CommentScope;
  onScope: (s: CommentScope) => void;
  /** A comment to scroll to (from a mention link). */
  focusComment?: string | null;
  open: boolean;
  onClose: () => void;
  onGoToCell: (cellId: string) => void;
}) {
  const comments = useComments(notebook.id);
  const [filter, setFilter] = useState<ThreadFilter>('open');
  const cellById = useMemo(() => new Map(cells.map((c) => [c.id, c])), [cells]);
  const all = useMemo(() => threadsOf(comments.data ?? []), [comments.data]);
  const inScope = all.filter((t) => scope === undefined || t.root.cellId === scope);
  const shown = inScope.filter((t) => filter === 'all' || (filter === 'open' ? !t.root.resolvedAt : Boolean(t.root.resolvedAt)));
  const counts = { open: inScope.filter((t) => !t.root.resolvedAt).length, resolved: inScope.filter((t) => t.root.resolvedAt).length };
  const label = (cellId: string | null) => {
    if (cellId === null) return 'the notebook';
    const c = cellById.get(cellId);
    return c ? cellLabel(c, values) : 'a deleted cell';
  };

  // A mention link opens its thread even when it is resolved.
  useEffect(() => {
    if (!open || !focusComment || !comments.data) return;
    const c = comments.data.find((x) => x.id === focusComment);
    const root = c && (c.parentId ? comments.data.find((x) => x.id === c.parentId) : c);
    if (root?.resolvedAt) setFilter('all');
    const t = setTimeout(() => document.getElementById(`comment-${focusComment}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 80);
    return () => clearTimeout(t);
  }, [open, focusComment, comments.data]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Comments"
      description="Discuss a cell or the whole notebook. Mention someone with @ to notify them."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<ThreadFilter>
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'open', label: 'Open', count: counts.open },
              { value: 'resolved', label: 'Resolved', count: counts.resolved },
              { value: 'all', label: 'All' },
            ]}
          />
          {scope !== undefined && (
            <span className="inline-flex max-w-72 items-center gap-1 rounded-full bg-zinc-800 py-0.5 pr-1 pl-2.5 text-[11px] text-zinc-300">
              <span className="truncate">On {label(scope)}</span>
              <button type="button" aria-label="Show every thread" onClick={() => onScope(undefined)} className="cursor-pointer rounded-full p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200">
                <X className="size-3" />
              </button>
            </span>
          )}
        </div>
        <Composer key={String(scope)} notebookId={notebook.id} cellId={scope ?? null} placeholder={`Comment on ${label(scope ?? null)}…`} />
        {comments.isLoading ? (
          <LoadingState />
        ) : comments.error ? (
          <ErrorState error={comments.error} onRetry={() => void comments.refetch()} />
        ) : !shown.length ? (
          <EmptyState
            icon={<MessageSquare />}
            title={filter === 'resolved' ? 'No resolved threads' : inScope.length ? 'No open threads' : 'No comments yet'}
            description={inScope.length && filter === 'open' ? 'Every thread here is resolved.' : 'Start a thread above. Threads stay attached to their cell as the notebook changes.'}
          />
        ) : (
          <ul className="space-y-3">
            {shown.map((t) => (
              <ThreadCard
                key={t.root.id}
                thread={t}
                notebookId={notebook.id}
                where={scope === undefined ? label(t.root.cellId) : null}
                cellExists={t.root.cellId === null || cellById.has(t.root.cellId)}
                focus={focusComment ?? null}
                onGoToCell={
                  t.root.cellId && cellById.has(t.root.cellId)
                    ? () => {
                        onClose();
                        onGoToCell(t.root.cellId!);
                      }
                    : undefined
                }
              />
            ))}
          </ul>
        )}
      </div>
    </Drawer>
  );
}

function Composer({ notebookId, cellId, parentId, placeholder, onDone, autoFocus }: { notebookId: string; cellId: string | null; parentId?: string; placeholder: string; onDone?: () => void; autoFocus?: boolean }) {
  const [body, setBody] = useState('');
  const people = usePeople();
  const add = useAction(
    () => notebooksApi.addComment(notebookId, { cellId, parentId: parentId ?? null, body: body.trim(), mentions: mentionedUsers(body, people.data ?? []).map((p) => p.id) }),
    {
      invalidate: [nbKeys.comments(notebookId), nbKeys.one(notebookId)],
      onSuccess: () => {
        setBody('');
        onDone?.();
      },
    },
  );
  const mentions = mentionedUsers(body, people.data ?? []);
  const submit = () => body.trim() && !add.isPending && add.mutate();
  return (
    <div className="space-y-2">
      <MentionTextarea value={body} onChange={setBody} onSubmit={submit} placeholder={placeholder} autoFocus={autoFocus} rows={parentId ? 2 : 3} />
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
          {mentions.length ? (
            <>
              <AtSign className="mr-1 inline size-3" />
              Notifies {mentions.map((m) => m.name).join(', ')}
            </>
          ) : (
            'Markdown links and **bold** work · ⌘↵ to post'
          )}
        </span>
        {onDone && (
          <Button size="xs" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        )}
        <Button size="xs" variant="primary" disabled={!body.trim()} loading={add.isPending} onClick={submit}>
          {parentId ? 'Reply' : 'Comment'}
        </Button>
      </div>
    </div>
  );
}

function ThreadCard({
  thread,
  notebookId,
  where,
  cellExists,
  focus,
  onGoToCell,
}: {
  thread: Thread;
  notebookId: string;
  where: string | null;
  cellExists: boolean;
  focus: string | null;
  onGoToCell?: () => void;
}) {
  const [replying, setReplying] = useState(false);
  const resolved = Boolean(thread.root.resolvedAt);
  const resolve = useAction(() => notebooksApi.updateComment(notebookId, thread.root.id, { resolved: !resolved }), {
    invalidate: [nbKeys.comments(notebookId), nbKeys.one(notebookId)],
  });
  return (
    <li className={clsx('rounded-lg border bg-zinc-900/60', resolved ? 'border-zinc-800/60 opacity-75' : 'border-zinc-800')}>
      {(where || resolved) && (
        <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5 text-[11px] text-zinc-500">
          {where && (
            <span className="min-w-0 flex-1 truncate">
              on{' '}
              {onGoToCell ? (
                <button type="button" onClick={onGoToCell} className="cursor-pointer text-zinc-300 hover:text-accent-200 hover:underline">
                  {where}
                </button>
              ) : (
                <span className={clsx(!cellExists && 'italic')}>{where}</span>
              )}
            </span>
          )}
          {resolved && (
            <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-emerald-300/80">
              <Check className="size-3" /> Resolved {thread.root.resolvedBy ? `by ${thread.root.resolvedBy.name}` : ''} <RelativeTime value={thread.root.resolvedAt} />
            </span>
          )}
        </div>
      )}
      <div className="divide-y divide-zinc-800/50">
        <CommentItem c={thread.root} notebookId={notebookId} focus={focus === thread.root.id} />
        {thread.replies.map((r) => (
          <CommentItem key={r.id} c={r} notebookId={notebookId} focus={focus === r.id} reply />
        ))}
      </div>
      <div className="flex items-center gap-1 border-t border-zinc-800/70 px-2 py-1.5">
        {replying ? (
          <div className="w-full p-1">
            <Composer notebookId={notebookId} cellId={thread.root.cellId} parentId={thread.root.id} placeholder="Reply…" autoFocus onDone={() => setReplying(false)} />
          </div>
        ) : (
          <>
            <Button size="xs" variant="ghost" onClick={() => setReplying(true)}>
              Reply
            </Button>
            <Button size="xs" variant="ghost" icon={resolved ? <RotateCcw /> : <Check />} loading={resolve.isPending} onClick={() => resolve.mutate()}>
              {resolved ? 'Reopen' : 'Resolve'}
            </Button>
          </>
        )}
      </div>
    </li>
  );
}

function CommentItem({ c, notebookId, focus, reply }: { c: NotebookComment; notebookId: string; focus: boolean; reply?: boolean }) {
  const me = useUser();
  const mine = c.author?.id === me.id || hasRole(me, 'admin');
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(c.body);
  const update = useAction(() => notebooksApi.updateComment(notebookId, c.id, { body: body.trim() }), {
    invalidate: [nbKeys.comments(notebookId)],
    onSuccess: () => setEditing(false),
  });
  const remove = useAction(() => notebooksApi.deleteComment(notebookId, c.id), { invalidate: [nbKeys.comments(notebookId), nbKeys.one(notebookId)], success: 'Comment deleted' });
  return (
    <div id={`comment-${c.id}`} className={clsx('flex gap-2.5 px-3 py-2.5 transition-colors', reply && 'pl-6', focus && 'bg-accent-500/10')}>
      <Avatar name={c.author?.name ?? 'Deleted user'} size="sm" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[12px]">
          <span className="truncate font-medium text-zinc-200">{c.author?.name ?? 'Deleted user'}</span>
          <span className="text-zinc-500" title={formatDateTime(c.createdAt)}>
            <RelativeTime value={c.createdAt} />
          </span>
          {c.updatedAt !== c.createdAt && !c.resolvedAt && <span className="text-[11px] text-zinc-600">(edited)</span>}
          {mine && !editing && (
            <span className="ml-auto">
              <Menu
                width="w-36"
                items={[
                  { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(true) },
                  {
                    label: 'Delete',
                    icon: <Trash2 />,
                    danger: true,
                    onClick: () =>
                      void confirmDialog({
                        title: 'Delete this comment?',
                        message: reply ? 'The reply is removed for everyone.' : 'The whole thread, replies included, is removed for everyone.',
                        confirmLabel: 'Delete',
                        danger: true,
                      }).then((ok) => ok && remove.mutate()),
                  },
                ]}
                trigger={({ toggle }) => (
                  <IconButton label="Comment actions" size="sm" onClick={toggle}>
                    <Ellipsis />
                  </IconButton>
                )}
              />
            </span>
          )}
        </div>
        {editing ? (
          <div className="mt-1.5 space-y-2">
            <MentionTextarea value={body} onChange={setBody} onSubmit={() => body.trim() && update.mutate()} autoFocus />
            <div className="flex justify-end gap-2">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setBody(c.body);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
              <Button size="xs" variant="primary" disabled={!body.trim()} loading={update.isPending} onClick={() => update.mutate()}>
                Save
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-0.5 text-[13px] leading-5 text-zinc-300">
            <CommentText text={c.body} mentions={c.mentions} />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- versions

const EMPTY_DOC: NotebookInput = { title: '', tags: [], time: { preset: '1h' }, variables: [], cells: [] };

export function VersionsDrawer({
  notebook,
  values,
  open,
  onClose,
  canEdit,
  dirty,
  onRestored,
}: {
  notebook: Notebook;
  values: VariableValues;
  open: boolean;
  onClose: () => void;
  canEdit: boolean;
  /** Unsaved local edits that a restore discards. */
  dirty: boolean;
  onRestored: (nb: Notebook) => void;
}) {
  const versions = useQuery({ queryKey: nbKeys.versions(notebook.id), queryFn: () => notebooksApi.versions(notebook.id), enabled: open });
  const [selected, setSelected] = useState<number | null>(null);
  const list = versions.data ?? [];
  const index = Math.max(0, selected === null ? 0 : list.findIndex((v) => v.version === selected));
  const current = list[index];
  const previous = list[index + 1];
  const restore = useAction((v: number) => notebooksApi.restore(notebook.id, v), {
    invalidate: [nbKeys.versions(notebook.id), nbKeys.all],
    success: (_nb, v) => `Restored version ${v}`,
    onSuccess: (nb) => {
      setSelected(null);
      onRestored(nb);
    },
  });
  return (
    <Drawer open={open} onClose={onClose} size="lg" title="Version history" description="Every save is kept. Restoring a version saves it again as the newest version, so nothing is lost.">
      {versions.isLoading ? (
        <LoadingState />
      ) : versions.error ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : (
        <div className="grid gap-4 md:grid-cols-[14rem_1fr]">
          <ol className="space-y-0.5 md:max-h-[calc(100vh-10rem)] md:overflow-y-auto">
            {list.map((v, i) => (
              <li key={v.version}>
                <button
                  type="button"
                  onClick={() => setSelected(v.version)}
                  className={clsx(
                    'w-full cursor-pointer rounded-md px-2.5 py-2 text-left transition-colors',
                    i === index ? 'bg-accent-500/15 ring-1 ring-accent-500/30' : 'hover:bg-zinc-800/60',
                  )}
                >
                  <div className="flex items-center gap-2 text-[12px]">
                    <span className="tabular font-semibold text-zinc-200">v{v.version}</span>
                    {i === 0 && <Badge tone="emerald">Current</Badge>}
                    <span className="ml-auto text-[11px] text-zinc-500">
                      <RelativeTime value={v.createdAt} />
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-zinc-400">{v.summary || 'Saved'}</div>
                  <div className="truncate text-[11px] text-zinc-600">{v.author?.name ?? 'Opsvorn'}</div>
                </button>
              </li>
            ))}
          </ol>
          {current && (
            <div className="min-w-0">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-100">
                    Version {current.version} · {formatDateTime(current.createdAt)}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    {previous ? `Compared with version ${previous.version}` : 'The oldest kept version, compared with an empty notebook'} · {pluralize(current.cellCount, 'cell')}
                  </div>
                </div>
                {canEdit && index > 0 && (
                  <Button
                    size="sm"
                    icon={<RotateCcw />}
                    loading={restore.isPending}
                    onClick={() =>
                      void confirmDialog({
                        title: `Restore version ${current.version}?`,
                        message: `The notebook goes back to how it was ${formatDateTime(current.createdAt)}. That is saved as a new version, so the current one stays in the history.${dirty ? ' Your unsaved edits are discarded.' : ''}`,
                        confirmLabel: 'Restore',
                      }).then((ok) => ok && restore.mutate(current.version))
                    }
                  >
                    Restore this version
                  </Button>
                )}
              </div>
              <VersionDiff notebookId={notebook.id} version={current.version} previous={previous?.version ?? null} values={values} />
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

function VersionDiff({ notebookId, version, previous, values }: { notebookId: string; version: number; previous: number | null; values: VariableValues }) {
  const cur = useQuery({ queryKey: nbKeys.version(notebookId, version), queryFn: () => notebooksApi.version(notebookId, version), staleTime: Infinity });
  const prev = useQuery({
    queryKey: nbKeys.version(notebookId, previous ?? 0),
    queryFn: () => notebooksApi.version(notebookId, previous!),
    enabled: previous !== null,
    staleTime: Infinity,
  });
  const diff = useMemo(() => (cur.data && (previous === null || prev.data) ? diffNotebooks(prev.data?.content ?? EMPTY_DOC, cur.data.content) : null), [cur.data, prev.data, previous]);
  if (cur.error || prev.error) return <ErrorState error={cur.error ?? prev.error} />;
  if (!diff) return <LoadingState />;
  return <DiffView diff={diff} values={values} />;
}

const CHANGE_TONE = {
  added: { tone: 'emerald', label: 'Added' },
  removed: { tone: 'rose', label: 'Removed' },
  changed: { tone: 'amber', label: 'Edited' },
  moved: { tone: 'sky', label: 'Moved' },
} as const;

const FIELD_LABEL: Record<string, string> = { title: 'title', type: 'type', options: 'settings', time: 'time range', size: 'size', snapshot: 'snapshot' };

function DiffView({ diff, values }: { diff: NotebookDiff; values: VariableValues }) {
  const changes = diff.cells.filter((c): c is Exclude<CellChange, { kind: 'same' }> => c.kind !== 'same');
  const same = diff.cells.length - changes.length;
  const meta = [
    diff.title && (
      <span key="title">
        Renamed <span className="text-zinc-500 line-through">{diff.title.before || 'Untitled'}</span> → <span className="text-zinc-200">{diff.title.after}</span>
      </span>
    ),
    diff.tags && (
      <span key="tags" className="inline-flex flex-wrap items-center gap-1">
        Tags
        {diff.tags.added.map((t) => (
          <Badge key={`+${t}`} tone="emerald">
            +{t}
          </Badge>
        ))}
        {diff.tags.removed.map((t) => (
          <Badge key={`-${t}`} tone="rose">
            −{t}
          </Badge>
        ))}
      </span>
    ),
    diff.time && (
      <span key="time">
        Time range {timeLabel(diff.time.before)} → <span className="text-zinc-200">{timeLabel(diff.time.after)}</span>
      </span>
    ),
    diff.variables && <span key="vars">Template variables changed</span>,
  ].filter(Boolean);
  if (!changes.length && !meta.length) return <div className="rounded-lg border border-zinc-800 px-4 py-8 text-center text-xs text-zinc-500">No changes to the content in this version</div>;
  return (
    <div className="space-y-3">
      {meta.length > 0 && <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">{meta}</div>}
      <ul className="space-y-2">
        {changes.map((ch) => {
          const cell = ch.kind === 'changed' ? ch.after : ch.cell;
          const Icon = CELL_ICONS[cell.type];
          const t = CHANGE_TONE[ch.kind];
          return (
            <li key={`${ch.kind}-${cell.id}`} className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/50">
              <div className="flex items-center gap-2 px-3 py-2">
                <Badge tone={t.tone}>{t.label}</Badge>
                <Icon className="size-3.5 shrink-0 text-zinc-500" />
                <span className={clsx('min-w-0 flex-1 truncate text-[13px]', ch.kind === 'removed' ? 'text-zinc-500 line-through' : 'text-zinc-200')}>{cellLabel(cell, values)}</span>
                <span className="shrink-0 text-[11px] text-zinc-500">
                  {ch.kind === 'changed' && ch.fields.filter((f) => f !== 'options' || !ch.text).map((f) => FIELD_LABEL[f] ?? f).join(', ')}
                  {ch.kind === 'changed' && ch.moved && ' · moved'}
                  {ch.kind === 'moved' && `position ${ch.from + 1} → ${ch.index + 1}`}
                  {ch.kind !== 'changed' && ch.kind !== 'moved' && CELL_META[cell.type].label}
                </span>
              </div>
              {ch.kind === 'changed' && ch.text && <LineDiffView lines={ch.text} />}
              {(ch.kind === 'added' || ch.kind === 'removed') && cell.type === 'markdown' && cell.options.text.trim() && (
                <LineDiffView lines={cell.options.text.split('\n').map((line) => ({ op: ch.kind === 'added' ? '+' : '-', line }))} />
              )}
            </li>
          );
        })}
      </ul>
      {same > 0 && <p className="text-[11px] text-zinc-600">{pluralize(same, 'other cell')} unchanged</p>}
    </div>
  );
}

/** Changed lines with one line of context; longer unchanged runs fold. */
function LineDiffView({ lines }: { lines: LineChange[] }) {
  const keep = lines.map((l, i) => l.op !== '=' || lines[i - 1]?.op !== undefined && lines[i - 1]!.op !== '=' || (lines[i + 1] !== undefined && lines[i + 1]!.op !== '='));
  const rows: Array<LineChange | 'fold'> = [];
  lines.forEach((l, i) => {
    if (keep[i]) rows.push(l);
    else if (rows.at(-1) !== 'fold') rows.push('fold');
  });
  const shown = rows.slice(0, 80);
  return (
    <div className="max-h-72 overflow-auto border-t border-zinc-800 bg-zinc-950/60 py-1 font-mono text-[11.5px] leading-5">
      {shown.map((r, i) =>
        r === 'fold' ? (
          <div key={i} className="px-3 text-zinc-600 select-none">
            ⋯
          </div>
        ) : (
          <div
            key={i}
            className={clsx('flex gap-2 px-3 whitespace-pre-wrap', r.op === '+' ? 'bg-emerald-500/10 text-emerald-200' : r.op === '-' ? 'bg-rose-500/10 text-rose-200/90' : 'text-zinc-500')}
          >
            <span className="w-3 shrink-0 select-none">{r.op === '=' ? ' ' : r.op === '+' ? '+' : '−'}</span>
            <span className="min-w-0 break-words">{r.line || ' '}</span>
          </div>
        ),
      )}
      {rows.length > shown.length && <div className="px-3 text-zinc-600">… {rows.length - shown.length} more lines</div>}
    </div>
  );
}

// ---------------------------------------------------------------- share links

const EXPIRY_LABEL: Record<ShareExpiry, string> = { '1h': '1 hour', '1d': '1 day', '7d': '7 days', '30d': '30 days', '90d': '90 days' };

function shareState(s: NotebookShare): { label: string; tone: 'emerald' | 'neutral' | 'rose' } {
  if (s.revokedAt) return { label: 'Revoked', tone: 'rose' };
  if (Date.parse(s.expiresAt) <= Date.now()) return { label: 'Expired', tone: 'neutral' };
  return { label: 'Active', tone: 'emerald' };
}

export function ShareModal({ notebook, values, onClose }: { notebook: Notebook; values: VariableValues; onClose: () => void }) {
  const shares = useQuery({ queryKey: nbKeys.shares(notebook.id), queryFn: () => notebooksApi.shares(notebook.id) });
  const [expiresIn, setExpiresIn] = useState<ShareExpiry>('7d');
  const [frozen, setFrozen] = useState(false);
  const [created, setCreated] = useState<NotebookShareCreated | null>(null);
  const create = useAction(() => notebooksApi.share(notebook.id, { expiresIn, frozen, values }), {
    invalidate: [nbKeys.shares(notebook.id)],
    onSuccess: (s) => setCreated(s),
  });
  const revoke = useAction((s: NotebookShare) => notebooksApi.revokeShare(notebook.id, s.id), { invalidate: [nbKeys.shares(notebook.id)], success: 'Link revoked' });
  const list = shares.data ?? [];
  const active = list.filter((s) => shareState(s).label === 'Active');
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Share2 />}
      title="Share a read-only link"
      description="Anyone with the link can read this notebook without signing in, until it expires or you revoke it. Comments, people and edit controls are never shown."
      footer={
        <Button variant="ghost" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-5">
        {created ? (
          <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
            <div className="flex items-center gap-2 text-[13px] font-medium text-emerald-200">
              <Check className="size-4" /> Link created
            </div>
            <CopyField value={created.url} />
            <p className="text-[11px] text-zinc-400">
              Copy it now: for safety Opsvorn only shows a link once. It {created.frozen ? 'shows the data as it is right now' : 'shows live data'} and expires {formatDateTime(created.expiresAt)}.
            </p>
            <Button size="xs" variant="ghost" onClick={() => setCreated(null)}>
              Create another link
            </Button>
          </div>
        ) : (
          <div className="space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4">
            <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
              <Field label="Expires after">
                <Select value={expiresIn} onChange={(e) => setExpiresIn(e.target.value as ShareExpiry)} options={SHARE_EXPIRIES.map((e) => ({ value: e, label: EXPIRY_LABEL[e] }))} />
              </Field>
              <Field label="Data">
                <Toggle
                  checked={frozen}
                  onChange={setFrozen}
                  label="Freeze the data now"
                  description={frozen ? 'Readers see every graph and list as it is at this moment' : 'Readers see live data for the notebook time range'}
                />
              </Field>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] text-zinc-500">{Object.keys(values).length ? 'The current template variable values are kept with the link.' : ''}</span>
              <Button variant="primary" icon={<Link2 />} loading={create.isPending} onClick={() => create.mutate()}>
                Create link
              </Button>
            </div>
          </div>
        )}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Links</h3>
            <span className="text-[11px] text-zinc-600">{pluralize(active.length, 'active link')}</span>
          </div>
          {shares.isLoading ? (
            <Spinner />
          ) : !list.length ? (
            <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-center text-xs text-zinc-500">No links yet</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
              {list.map((s) => {
                const st = shareState(s);
                return (
                  <li key={s.id} className={clsx('flex items-center gap-3 px-3 py-2', st.label !== 'Active' && 'opacity-60')}>
                    <Badge tone={st.tone}>{st.label}</Badge>
                    {s.frozen && (
                      <Badge tone="sky" icon={<Snowflake />}>
                        Frozen
                      </Badge>
                    )}
                    <div className="min-w-0 flex-1 text-[12px] text-zinc-400">
                      <span className="text-zinc-300">{s.createdBy?.name ?? 'Someone'}</span> · <RelativeTime value={s.createdAt} /> ·{' '}
                      {st.label === 'Active' ? `expires ${formatDateTime(s.expiresAt)}` : st.label === 'Expired' ? `expired ${formatDateTime(s.expiresAt)}` : 'revoked'}
                      <span className="block text-[11px] text-zinc-500">
                        {pluralize(s.views, 'view')}
                        {s.lastViewedAt && (
                          <>
                            , last <RelativeTime value={s.lastViewedAt} />
                          </>
                        )}
                      </span>
                    </div>
                    {st.label === 'Active' && (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="hover:text-rose-300"
                        onClick={() =>
                          void confirmDialog({ title: 'Revoke this link?', message: 'People who open it will see that it no longer works.', confirmLabel: 'Revoke', danger: true }).then(
                            (ok) => ok && revoke.mutate(s),
                          )
                        }
                      >
                        Revoke
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- scheduled report

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

export function ReportModal({ notebook, onClose }: { notebook: Notebook; onClose: () => void }) {
  const typing = useTagDraft();
  const me = useUser();
  const qc = useQueryClient();
  const report = useQuery({ queryKey: nbKeys.report(notebook.id), queryFn: () => notebooksApi.report(notebook.id) });
  const channels = useChannels();
  const [form, setForm] = useState<NotebookReportInput | null>(null);
  const saved = report.data?.report ?? null;
  useEffect(() => {
    if (!report.data || form) return;
    const r = report.data.report;
    setForm(
      r
        ? { enabled: r.enabled, weekday: r.weekday, hour: r.hour, timezone: r.timezone, recipients: r.recipients, channelIds: r.channelIds }
        : { enabled: true, weekday: 1, hour: 9, timezone: browserTimezone(), recipients: [me.email], channelIds: [] },
    );
  }, [report.data, form, me.email]);
  const tzs = useMemo(() => timezones(), []);
  const invalid = form?.recipients.filter((r) => !EMAIL_RE.test(r)) ?? [];
  const dirty = Boolean(form && (!saved || JSON.stringify({ ...form }) !== JSON.stringify({ enabled: saved.enabled, weekday: saved.weekday, hour: saved.hour, timezone: saved.timezone, recipients: saved.recipients, channelIds: saved.channelIds })));
  const save = useAction(() => notebooksApi.saveReport(notebook.id, form!), {
    onSuccess: (r) => {
      qc.setQueryData(nbKeys.report(notebook.id), r);
      toast.success(r.report.enabled ? `Report scheduled for ${WEEKDAYS[r.report.weekday]}s at ${hourLabel(r.report.hour)}` : 'Report saved (paused)');
    },
  });
  const send = useAction(
    async () => {
      if (dirty) qc.setQueryData(nbKeys.report(notebook.id), await notebooksApi.saveReport(notebook.id, form!));
      return notebooksApi.sendReport(notebook.id);
    },
    {
      invalidate: [nbKeys.report(notebook.id), nbKeys.shares(notebook.id)],
      onSuccess: (d) => {
        const failed = d.channels.filter((c) => !c.ok);
        const what = [d.emailed ? pluralize(d.emailed, 'email') : '', d.channels.length - failed.length ? pluralize(d.channels.length - failed.length, 'channel') : ''].filter(Boolean).join(' and ');
        if (d.error || failed.length) toast.error(what ? `Sent to ${what}, with problems` : 'The report was not delivered', { description: d.error ?? failed.map((f) => `${f.name}: ${f.error ?? 'failed'}`).join('; ') });
        else toast.success(`Report sent to ${what || 'nobody'}`, { description: 'It links to a fresh read-only snapshot.' });
      },
    },
  );
  const remove = useAction(() => notebooksApi.deleteReport(notebook.id), {
    invalidate: [nbKeys.report(notebook.id)],
    success: 'Report schedule removed',
    onSuccess: onClose,
  });
  const set = (patch: Partial<NotebookReportInput>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const canSave = Boolean(form && !invalid.length && (form.recipients.length || form.channelIds.length));
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<CalendarClock />}
      title="Weekly report"
      description="Email this notebook every week as a read-only snapshot: graphs frozen at send time, with a link that works without signing in."
      footer={
        <>
          {saved && (
            <Button
              variant="ghost"
              className="mr-auto hover:text-rose-300"
              loading={remove.isPending}
              onClick={() => void confirmDialog({ title: 'Stop the weekly report?', confirmLabel: 'Remove schedule', danger: true }).then((ok) => ok && remove.mutate())}
            >
              Remove schedule
            </Button>
          )}
          <Button icon={<Send />} disabled={!canSave} loading={send.isPending} onClick={() => send.mutate()}>
            Send now
          </Button>
          <Button variant="primary" disabled={!typing && (!canSave || !dirty)} loading={save.isPending} onClick={() => save.mutate()}>
            {saved ? 'Save' : 'Schedule report'}
          </Button>
        </>
      }
    >
      {!form ? (
        report.error ? (
          <ErrorState error={report.error} onRetry={() => void report.refetch()} />
        ) : (
          <LoadingState />
        )
      ) : (
        <div className="space-y-4">
          <Toggle checked={form.enabled} onChange={(enabled) => set({ enabled })} label="Send every week" description={form.enabled ? 'On schedule' : 'Paused: “Send now” still works'} />
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Day">
              <Select value={String(form.weekday)} onChange={(e) => set({ weekday: Number(e.target.value) })} options={WEEKDAYS.map((d, i) => ({ value: String(i), label: d }))} />
            </Field>
            <Field label="Time">
              <Select value={String(form.hour)} onChange={(e) => set({ hour: Number(e.target.value) })} options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: hourLabel(h) }))} />
            </Field>
            <Field label="Time zone">
              <Select value={form.timezone} onChange={(e) => set({ timezone: e.target.value })} options={tzs.map((z) => ({ value: z, label: z.replace(/_/g, ' ') }))} />
            </Field>
          </div>
          <Field label="Email recipients" hint="Press Enter or comma after each address" error={invalid.length ? `Not an email address: ${invalid.join(', ')}` : undefined}>
            <TagInput value={form.recipients} onChange={(recipients) => set({ recipients })} placeholder="name@example.com" max={NOTEBOOK_LIMITS.reportRecipients} />
          </Field>
          <Field
            label="Also post to channels"
            hint="Slack, Teams, webhooks and the other notification channels get the snapshot link"
            aside={
              <Link to="/channels" className="text-[11px] text-accent-300 hover:underline">
                Manage channels
              </Link>
            }
          >
            <MultiSelect
              value={form.channelIds}
              onChange={(channelIds) => set({ channelIds })}
              placeholder={channels.data?.length ? 'No channels' : 'No channels set up yet'}
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            />
          </Field>
          {saved && (
            <div className="grid gap-x-6 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-[12px] text-zinc-400 sm:grid-cols-2">
              <span>
                Next: <span className="text-zinc-200">{saved.enabled && saved.nextRunAt ? formatDateTime(saved.nextRunAt) : 'paused'}</span>
              </span>
              <span>
                Last sent: <span className="text-zinc-200">{saved.lastSentAt ? <RelativeTime value={saved.lastSentAt} /> : 'never'}</span>
              </span>
              {saved.lastError && <span className="text-rose-300 sm:col-span-2">Last attempt failed: {saved.lastError}</span>}
            </div>
          )}
          {!form.recipients.length && !form.channelIds.length && <p className="text-[11px] text-amber-300/90">Add at least one email address or channel.</p>}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- links

export function LinksModal({ notebook, onClose, onSaved }: { notebook: Notebook; onClose: () => void; onSaved: (nb: Notebook) => void }) {
  const services = useServices();
  const incidents = useIncidentList({});
  const alerts = useAlerts({ status: 'all', limit: 100 });
  const [serviceId, setServiceId] = useState(notebook.links.service?.id ?? '');
  const [incidentId, setIncidentId] = useState(notebook.links.incident?.id ?? '');
  const [alertId, setAlertId] = useState(notebook.links.alert ? String(notebook.links.alert.id) : '');
  const save = useAction(
    () => notebooksApi.links(notebook.id, { serviceId: serviceId || null, incident: incidentId || null, alertId: alertId ? Number(alertId) : null }),
    {
      invalidate: [nbKeys.all],
      success: 'Links saved',
      onSuccess: (nb) => {
        onSaved(nb);
        onClose();
      },
    },
  );
  const incidentOptions = useMemo(() => {
    const list = (incidents.data ?? []).map((i) => ({ value: i.id, label: `${i.key} ${i.title}`, hint: i.state }));
    const cur = notebook.links.incident;
    return cur && !list.some((o) => o.value === cur.id) ? [{ value: cur.id, label: `${cur.key} ${cur.title}` }, ...list] : list;
  }, [incidents.data, notebook.links.incident]);
  const alertOptions = useMemo(() => {
    const list = (alerts.data?.items ?? []).map((a) => ({ value: String(a.id), label: `#${a.id} ${a.summary}`, hint: a.status }));
    const cur = notebook.links.alert;
    return cur && !list.some((o) => o.value === String(cur.id)) ? [{ value: String(cur.id), label: `#${cur.id} ${cur.summary}` }, ...list] : list;
  }, [alerts.data, notebook.links.alert]);
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Link2 />}
      title="Linked to"
      description="Linked notebooks show up on the service, incident or alert, and the list can be filtered by them."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save links
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Service">
          <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="No service" options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
        </Field>
        <Field label="Incident">
          <MultiSelect single value={incidentId ? [incidentId] : []} onChange={(v) => setIncidentId(v.at(-1) ?? '')} placeholder="No incident" options={incidentOptions} />
        </Field>
        <Field label="Alert">
          <MultiSelect single value={alertId ? [alertId] : []} onChange={(v) => setAlertId(v.at(-1) ?? '')} placeholder="No alert" options={alertOptions} />
        </Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- templates

export const TEMPLATE_ICONS: Record<string, LucideIcon> = {
  postmortem: ClipboardCheck,
  investigation: Microscope,
  weekly_service_review: CalendarCheck,
  capacity_review: Gauge,
};

export function TemplateGallery({ onClose, initial }: { onClose: () => void; initial?: string }) {
  const navigate = useNavigate();
  const templates = useNotebookTemplates();
  const services = useServices();
  const incidents = useIncidentList({});
  const [pickedId, setPickedId] = useState<string | null>(initial ?? null);
  const [title, setTitle] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [incident, setIncident] = useState('');
  const list = templates.data ?? [];
  const picked = list.find((t) => t.id === pickedId) ?? null;
  const create = useAction(
    () => notebooksApi.fromTemplate({ template: picked!.id, title: title.trim() || undefined, serviceId: serviceId || undefined, incident: incident || undefined }),
    {
      invalidate: [nbKeys.all],
      onSuccess: (nb) => {
        onClose();
        navigate(`/notebooks/${nb.id}`);
      },
    },
  );
  const builtins = list.filter((t) => t.builtin);
  const custom = list.filter((t) => !t.builtin);
  const needsService = Boolean(picked?.needsService && !serviceId);
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<LayoutTemplate />}
      title="New notebook from a template"
      description="Templates come with the right cells for the job. Pick a service and Opsvorn fills in its queries."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!picked || needsService} loading={create.isPending} onClick={() => create.mutate()}>
            Create notebook
          </Button>
        </>
      }
    >
      {templates.isLoading ? (
        <LoadingState />
      ) : templates.error ? (
        <ErrorState error={templates.error} onRetry={() => void templates.refetch()} />
      ) : (
        <div className="space-y-5">
          <TemplateGrid title="Built in" items={builtins} picked={pickedId} onPick={setPickedId} />
          {custom.length > 0 && <TemplateGrid title="Saved by your team" items={custom} picked={pickedId} onPick={setPickedId} />}
          {picked && (
            <div className="grid gap-4 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 sm:grid-cols-3">
              <Field label="Title" hint="Optional">
                <Input value={title} maxLength={NOTEBOOK_LIMITS.title} onChange={(e) => setTitle(e.target.value)} placeholder={picked.name} />
              </Field>
              <Field label="Service" required={picked.needsService} hint={picked.needsService ? 'The template queries this service' : 'Optional'}>
                <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Pick a service" options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
              {picked.builtin && (
                <Field label="Incident" hint={picked.id === 'postmortem' ? 'Fills in the timeline, impact and graphs' : 'Optional'}>
                  <MultiSelect
                    single
                    value={incident ? [incident] : []}
                    onChange={(v) => setIncident(v.at(-1) ?? '')}
                    placeholder="No incident"
                    options={(incidents.data ?? []).map((i) => ({ value: i.id, label: `${i.key} ${i.title}`, hint: i.state }))}
                  />
                </Field>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function TemplateGrid({ title, items, picked, onPick }: { title: string; items: NotebookTemplateInfo[]; picked: string | null; onPick: (id: string) => void }) {
  return (
    <div>
      <div className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{title}</div>
      <div className="grid gap-2 sm:grid-cols-2">
        {items.map((t) => {
          const Icon = TEMPLATE_ICONS[t.id] ?? LayoutTemplate;
          const on = t.id === picked;
          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={on}
              onClick={() => onPick(t.id)}
              className={clsx(
                'flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                on ? 'border-accent-500/60 bg-accent-500/10 ring-1 ring-accent-500/30' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-800/40',
              )}
            >
              <span className={clsx('flex size-9 shrink-0 items-center justify-center rounded-lg', on ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-300')}>
                <Icon className="size-4.5" />
              </span>
              <span className="min-w-0">
                <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                  {t.name}
                  {t.needsService && <Badge>per service</Badge>}
                </span>
                <span className="mt-0.5 line-clamp-2 block text-[12px] leading-snug text-zinc-400">{t.description || 'No description'}</span>
                <span className="mt-1 block text-[11px] text-zinc-600">
                  {pluralize(t.cellCount, 'cell')}
                  {t.owner && ` · ${t.owner.name}`}
                  {t.updatedAt && (
                    <>
                      {' · '}
                      <RelativeTime value={t.updatedAt} />
                    </>
                  )}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SaveTemplateModal({ notebook, onClose }: { notebook: Notebook; onClose: () => void }) {
  const [title, setTitle] = useState(notebook.title.replace(/\s*\(.*\)\s*$/, ''));
  const [description, setDescription] = useState(notebook.description);
  const save = useAction(() => notebooksApi.saveAsTemplate(notebook.id, { title: title.trim(), description: description.trim() }), {
    invalidate: [nbKeys.all],
    onSuccess: (t) => {
      toast.success(`Saved template “${t.title}”`, { description: 'It is in the template gallery for everyone.', href: `/notebooks/${t.id}` });
      onClose();
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      icon={<LayoutTemplate />}
      title="Save as template"
      description="The team can start new notebooks from it. Snapshots are dropped, so every notebook made from it starts with live data."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!title.trim()} loading={save.isPending} onClick={() => save.mutate()}>
            Save template
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name" required>
          <Input value={title} maxLength={NOTEBOOK_LIMITS.title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Description" hint="Shown in the template gallery">
          <Textarea rows={3} value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} placeholder="When to use it and what it covers" />
        </Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- import

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

export function ImportModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = useAction((body: unknown) => notebooksApi.importJson(body), {
    invalidate: [nbKeys.all],
    silent: true,
    onSuccess: (nb) => {
      toast.success(`Imported “${nb.title}”`);
      onClose();
      navigate(`/notebooks/${nb.id}`);
    },
    onError: (err) => setError(errorMessage(err)),
  });
  const submit = (raw: string) => {
    setError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      setError('That is not valid JSON. Export a notebook from Opsvorn (… → Export JSON) and import the file it downloads.');
      return;
    }
    run.mutate(parsed);
  };
  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setError('That file is too big to be a notebook export.');
      return;
    }
    const raw = await file.text();
    setText(raw);
    submit(raw);
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FileUp />}
      title="Import a notebook"
      description="Import a JSON export from this or another Opsvorn, or a bare notebook object. It is created as a new notebook you own."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!text.trim()} loading={run.isPending} onClick={() => submit(text)}>
            Import
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void readFile(e.dataTransfer.files[0]);
          }}
          className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-zinc-700 bg-zinc-950/40 px-4 py-3"
        >
          <span className="text-xs text-zinc-400">Drop a .json export here, or</span>
          <input ref={input} type="file" accept="application/json,.json" className="hidden" onChange={(e) => void readFile(e.target.files?.[0])} />
          <Button size="sm" icon={<FileUp />} onClick={() => input.current?.click()}>
            Choose file
          </Button>
        </div>
        <Field label="Or paste JSON">
          <Textarea mono rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder='{ "opsvorn": "notebook", "version": 1, "notebook": { … } }' />
        </Field>
        {error && <p className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}
