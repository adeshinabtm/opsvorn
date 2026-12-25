import clsx from 'clsx';
import {
  Activity,
  ArrowDownUp,
  BellMinus,
  BellPlus,
  BellRing,
  CircleCheck,
  Clock,
  Ellipsis,
  ExternalLink,
  FileText,
  Flame,
  Gauge,
  Link2,
  ListChecks,
  Megaphone,
  MessageSquare,
  Pencil,
  PhoneCall,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Siren,
  Star,
  Trash2,
  UserCheck,
  UserCog,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  guessLinkKind,
  LINK_KIND_LABEL,
  LINK_KINDS,
  TIMELINE_GROUPS,
  type IncidentDetail,
  type IncidentStatus,
  type IncidentTimelineEntry,
  type LinkKind,
  type TimelineType,
} from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Input, SegmentedControl, Select } from '../../components/form';
import { Menu } from '../../components/overlay';
import { IncidentStatusBadge } from '../../components/status';
import { Avatar, Button, Card, IconButton } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, fromLocalInput, toLocalInput } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, useTimeline, type TimelineGroup } from './api';
import { Markdown, MarkdownEditor } from './markdown';

const GROUP_LABEL: Record<TimelineGroup, string> = {
  notes: 'Notes',
  changes: 'Changes',
  alerts: 'Signals',
  paging: 'Paging',
  updates: 'Updates',
  tasks: 'Tasks',
};

const GROUP_OF = Object.fromEntries(
  (Object.entries(TIMELINE_GROUPS) as Array<[TimelineGroup, TimelineType[]]>).flatMap(([g, types]) => types.map((t) => [t, g])),
) as Record<TimelineType, TimelineGroup>;

const TONE = {
  rose: 'bg-rose-500/10 text-rose-300 ring-rose-500/25',
  amber: 'bg-amber-500/10 text-amber-300 ring-amber-500/25',
  orange: 'bg-orange-500/10 text-orange-300 ring-orange-500/25',
  emerald: 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25',
  sky: 'bg-sky-500/10 text-sky-300 ring-sky-500/25',
  violet: 'bg-violet-500/10 text-violet-300 ring-violet-500/25',
  teal: 'bg-teal-500/10 text-teal-300 ring-teal-500/25',
  accent: 'bg-accent-500/10 text-accent-300 ring-accent-500/25',
  zinc: 'bg-zinc-800/80 text-zinc-400 ring-zinc-700/60',
} as const;

function entryStyle(e: IncidentTimelineEntry): { icon: LucideIcon; tone: keyof typeof TONE } {
  const meta = e.meta as Record<string, unknown>;
  switch (e.type) {
    case 'declared':
      return { icon: Siren, tone: 'rose' };
    case 'state':
      return meta.to === 'resolved'
        ? { icon: CircleCheck, tone: 'emerald' }
        : meta.to === 'stable'
          ? { icon: ShieldCheck, tone: 'sky' }
          : { icon: meta.from === 'resolved' ? RotateCcw : Flame, tone: 'amber' };
    case 'severity':
      return { icon: Gauge, tone: 'amber' };
    case 'role':
      return { icon: UserCog, tone: 'violet' };
    case 'field':
      return { icon: Pencil, tone: 'zinc' };
    case 'status_update':
      return { icon: Megaphone, tone: 'sky' };
    case 'alert_linked':
      return { icon: BellPlus, tone: 'orange' };
    case 'alert_unlinked':
      return { icon: BellMinus, tone: 'zinc' };
    case 'alert':
      return { icon: BellRing, tone: meta.event === 'resolved' ? 'emerald' : meta.event === 'acknowledged' ? 'sky' : 'orange' };
    case 'monitor_linked':
    case 'monitor':
      return { icon: Activity, tone: meta.status === 'up' ? 'emerald' : meta.status === 'down' ? 'rose' : 'teal' };
    case 'monitor_unlinked':
      return { icon: Activity, tone: 'zinc' };
    case 'paged':
      return { icon: PhoneCall, tone: 'rose' };
    case 'responder':
      return { icon: UserCheck, tone: meta.event === 'acknowledged' ? 'emerald' : 'violet' };
    case 'notified':
      return { icon: Send, tone: meta.ok === false ? 'rose' : 'zinc' };
    case 'rule':
      return { icon: Workflow, tone: 'violet' };
    case 'task':
      return { icon: ListChecks, tone: meta.action === 'completed' ? 'emerald' : 'zinc' };
    case 'postmortem':
      return { icon: FileText, tone: 'zinc' };
    case 'note':
      return { icon: MessageSquare, tone: 'accent' };
    case 'link':
      return { icon: Link2, tone: 'accent' };
  }
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return formatDate(iso);
}

type Filter = TimelineGroup | 'all';

export default function TimelineTab({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const timeline = useTimeline(i.key, {});
  const [filter, setFilter] = useState<Filter>('all');
  const [starredOnly, setStarredOnly] = useState(false);
  const [newestFirst, setNewestFirst] = useState(true);
  const [q, setQ] = useState('');
  const [flash, setFlash] = useState<string | null>(null);

  const all = timeline.data ?? [];
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: all.length, notes: 0, changes: 0, alerts: 0, paging: 0, updates: 0, tasks: 0 };
    for (const e of all) c[GROUP_OF[e.type]] += 1;
    return c;
  }, [all]);
  const starred = useMemo(() => all.filter((e) => e.starred), [all]);

  const days = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = all.filter(
      (e) =>
        (filter === 'all' || GROUP_OF[e.type] === filter) &&
        (!starredOnly || e.starred) &&
        (!needle || e.body.toLowerCase().includes(needle) || e.author?.name.toLowerCase().includes(needle)),
    );
    if (newestFirst) list.reverse();
    const out: Array<{ label: string; entries: IncidentTimelineEntry[] }> = [];
    for (const e of list) {
      const label = dayLabel(e.at);
      const last = out[out.length - 1];
      if (last?.label === label) last.entries.push(e);
      else out.push({ label, entries: [e] });
    }
    return out;
  }, [all, filter, starredOnly, newestFirst, q]);

  const jumpTo = (id: string) => {
    setFilter('all');
    setStarredOnly(false);
    setQ('');
    setFlash(id);
    requestAnimationFrame(() => document.getElementById(`entry-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(t);
  }, [flash]);

  const shown = days.reduce((n, d) => n + d.entries.length, 0);

  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">
        {canEdit && <Composer incident={i} />}
        <div className="flex flex-wrap items-center gap-2">
          <div className="max-w-full overflow-x-auto">
            <SegmentedControl<Filter>
              size="sm"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All', count: counts.all },
                ...(Object.keys(GROUP_LABEL) as TimelineGroup[]).map((g) => ({ value: g, label: GROUP_LABEL[g], count: counts[g] })),
              ]}
            />
          </div>
          <button
            type="button"
            onClick={() => setStarredOnly(!starredOnly)}
            aria-pressed={starredOnly}
            className={clsx(
              'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
              starredOnly ? 'border-amber-500/40 bg-amber-500/10 text-amber-200' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200',
            )}
          >
            <Star className={clsx('size-3.5', starredOnly && 'fill-amber-300 text-amber-300')} />
            Starred
          </button>
          <div className="ml-auto flex items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-500" />
              <Input inputSize="sm" className="w-48 pl-8" placeholder="Search timeline…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search timeline" />
            </div>
            <IconButton label={newestFirst ? 'Showing newest first' : 'Showing oldest first'} onClick={() => setNewestFirst(!newestFirst)}>
              <ArrowDownUp />
            </IconButton>
          </div>
        </div>

        {timeline.isLoading ? (
          <LoadingState label="Loading timeline" />
        ) : timeline.error ? (
          <ErrorState error={timeline.error} onRetry={() => timeline.refetch()} />
        ) : !shown ? (
          <Card>
            <EmptyState
              icon={<MessageSquare />}
              title={all.length ? 'Nothing matches these filters' : 'No timeline entries yet'}
              description={all.length ? 'Try another filter or clear the search.' : 'Notes, state changes, pages and alert activity show up here as the incident unfolds.'}
            />
          </Card>
        ) : (
          <div className="flex flex-col gap-5">
            {days.map((d) => (
              <section key={d.label}>
                <h3 className="sticky top-0 z-10 -mx-1 mb-1 bg-zinc-950/90 px-1 py-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase backdrop-blur">
                  {d.label}
                </h3>
                <ol className="relative">
                  {d.entries.map((e, idx) => (
                    <Entry key={e.id} incident={i} entry={e} canEdit={canEdit} last={idx === d.entries.length - 1} flash={flash === e.id} />
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-5 xl:sticky xl:top-4">
        <Card className="p-4">
          <h3 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-zinc-100">
            <Star className="size-4 fill-amber-300/80 text-amber-300/80" />
            Highlights
          </h3>
          {starred.length ? (
            <ul className="-mx-1.5 flex flex-col">
              {starred.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    onClick={() => jumpTo(e.id)}
                    className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-zinc-800/70"
                  >
                    <span className="tabular text-[11px] text-zinc-500">{formatDateTime(e.at)}</span>
                    <span className="line-clamp-2 text-[13px] text-zinc-300">{plain(e)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs leading-relaxed text-zinc-500">Star the key moments (the first symptom, the fix, the all-clear). Starred entries always make it into the postmortem timeline.</p>
          )}
        </Card>
      </div>
    </div>
  );
}

/** One line of plain text for an entry (for lists and search). */
function plain(e: IncidentTimelineEntry): string {
  if (e.type === 'link') return String((e.meta as { title?: string }).title ?? e.body);
  return e.body.replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim();
}

function Composer({ incident: i }: { incident: IncidentDetail }) {
  const [mode, setMode] = useState<'note' | 'link'>('note');
  const [body, setBody] = useState('');
  const [link, setLink] = useState({ url: '', title: '', kind: '' as LinkKind | '' });
  const [star, setStar] = useState(false);
  const [at, setAt] = useState<string | null>(null);
  const add = useAction(incidentsApi.addNote.bind(null, i.key), {
    invalidate: INCIDENT_INVALIDATE,
    success: mode === 'note' ? 'Note added' : 'Link pinned',
    onSuccess: () => {
      setBody('');
      setLink({ url: '', title: '', kind: '' });
      setStar(false);
      setAt(null);
    },
  });
  const when = at ? (fromLocalInput(at) ?? undefined) : undefined;
  const canPost = mode === 'note' ? Boolean(body.trim()) : Boolean(link.url.trim());
  const submit = () => {
    if (!canPost || add.isPending) return;
    if (mode === 'note') add.mutate({ type: 'note', body: body.trim(), starred: star || undefined, at: when });
    else {
      const url = link.url.trim();
      add.mutate({ type: 'link', url, title: link.title.trim() || undefined, kind: link.kind || guessLinkKind(url), starred: star || undefined, at: when });
    }
  };

  const options = (
    <>
      <button
        type="button"
        onClick={() => setStar(!star)}
        aria-pressed={star}
        title={star ? 'Will be starred' : 'Star this entry'}
        className={clsx(
          'inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors',
          star ? 'text-amber-300' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300',
        )}
      >
        <Star className={clsx('size-3.5', star && 'fill-amber-300')} />
        Star
      </button>
      {at === null ? (
        <button
          type="button"
          onClick={() => setAt(toLocalInput(new Date()))}
          title="Record something that happened earlier"
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
        >
          <Clock className="size-3.5" />
          Backdate
        </button>
      ) : (
        <span className="inline-flex items-center gap-1">
          <Input type="datetime-local" inputSize="sm" className="h-6 w-48 py-0 text-[11px]" value={at} max={toLocalInput(new Date())} onChange={(e) => setAt(e.target.value)} aria-label="Happened at" />
          <IconButton label="Use the current time" size="sm" onClick={() => setAt(null)}>
            <X />
          </IconButton>
        </span>
      )}
      <Button size="xs" variant="primary" className="ml-auto" loading={add.isPending} disabled={!canPost} onClick={submit}>
        {mode === 'note' ? 'Add note' : 'Pin link'}
      </Button>
    </>
  );

  return (
    <Card className="flex flex-col gap-2.5 p-3">
      <SegmentedControl
        size="sm"
        className="w-fit"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'note', label: 'Note', icon: <MessageSquare /> },
          { value: 'link', label: 'Link', icon: <Link2 /> },
        ]}
      />
      {mode === 'note' ? (
        <MarkdownEditor value={body} onChange={setBody} rows={3} placeholder="What did you find or try? ⌘/Ctrl + Enter to post." onSubmit={submit} footer={options} />
      ) : (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_150px]">
            <Input inputSize="sm" placeholder="https://… or /dashboards/…" value={link.url} onChange={(e) => setLink({ ...link, url: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && submit()} aria-label="URL" />
            <Input inputSize="sm" placeholder="Title (optional)" value={link.title} onChange={(e) => setLink({ ...link, title: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && submit()} aria-label="Title" />
            <Select
              inputSize="sm"
              aria-label="Kind"
              value={link.kind}
              onChange={(e) => setLink({ ...link, kind: e.target.value as LinkKind | '' })}
              options={[{ value: '', label: link.url.trim() ? `Auto: ${LINK_KIND_LABEL[guessLinkKind(link.url.trim())]}` : 'Auto-detect' }, ...LINK_KINDS.map((k) => ({ value: k, label: LINK_KIND_LABEL[k] }))]}
            />
          </div>
          <div className="flex items-center gap-1">{options}</div>
        </div>
      )}
    </Card>
  );
}

function Entry({ incident: i, entry: e, canEdit, last, flash }: { incident: IncidentDetail; entry: IncidentTimelineEntry; canEdit: boolean; last: boolean; flash: boolean }) {
  const me = useUser();
  const isAdmin = useCan('admin');
  const { icon: Icon, tone } = entryStyle(e);
  const meta = e.meta as Record<string, unknown>;
  const [editing, setEditing] = useState(false);

  const star = useAction((starred: boolean) => incidentsApi.star(i.key, e.id, starred), { invalidate: INCIDENT_INVALIDATE });
  const remove = useAction(() => incidentsApi.deleteNote(i.key, e.id), { invalidate: INCIDENT_INVALIDATE, success: e.type === 'link' ? 'Link removed' : 'Note deleted' });

  const own = Boolean(e.author && e.author.id === me.id);
  const canChange = canEdit && !e.system;
  const menu = canChange && (own || isAdmin);
  const userNote = e.type === 'note' || e.type === 'link';

  return (
    <li
      id={`entry-${e.id}`}
      className={clsx('group relative flex gap-3 rounded-lg py-2 pr-2 transition-colors duration-700', flash && 'bg-accent-500/10')}
    >
      <time dateTime={e.at} title={formatDateTime(e.at, { year: 'numeric', second: '2-digit' })} className="tabular w-14 shrink-0 pt-1.5 text-right text-[11px] whitespace-nowrap text-zinc-500">
        {new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
      </time>
      <div className="relative flex shrink-0 flex-col items-center">
        <span className={clsx('z-[1] inline-flex size-7 items-center justify-center rounded-full ring-1 [&_svg]:size-3.5', TONE[tone])}>
          <Icon />
        </span>
        {!last && <span className="absolute top-8 -bottom-2 w-px bg-zinc-800" />}
      </div>
      <div className="min-w-0 flex-1 pt-1">
        {userNote ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              {e.author && <Avatar name={e.author.name} size="xs" />}
              <span className="font-medium text-zinc-200">{e.author?.name ?? 'Someone'}</span>
              <span className="text-zinc-500">{e.type === 'link' ? 'pinned a link' : 'added a note'}</span>
              {Boolean(meta.editedAt) && <span className="text-zinc-600">(edited)</span>}
            </div>
            {editing ? (
              <EditEntry incident={i} entry={e} onDone={() => setEditing(false)} />
            ) : e.type === 'link' ? (
              <LinkCard entry={e} />
            ) : (
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2">
                <Markdown source={e.body} />
              </div>
            )}
          </div>
        ) : e.type === 'status_update' ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-300">
              <span>
                <span className="font-medium text-zinc-200">{e.author?.name ?? 'Opsvorn'}</span> posted {meta.public ? 'a public update' : 'a status update'}
              </span>
              <IncidentStatusBadge status={meta.status as IncidentStatus} />
            </div>
            <blockquote className="border-l-2 border-sky-500/40 pl-3 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-400">
              {String(meta.message ?? '')}
            </blockquote>
          </div>
        ) : (
          <SystemLine entry={e} />
        )}
      </div>
      <div className={clsx('flex shrink-0 items-start gap-0.5 pt-0.5', !e.starred && 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100')}>
        {canEdit ? (
          <IconButton label={e.starred ? 'Unstar' : 'Star'} size="sm" onClick={() => star.mutate(!e.starred)}>
            <Star className={clsx(e.starred && 'fill-amber-300 text-amber-300')} />
          </IconButton>
        ) : (
          e.starred && <Star className="m-1.5 size-3.5 fill-amber-300 text-amber-300" aria-label="Starred" />
        )}
        {menu && !editing && (
          <Menu
            width="w-40"
            trigger={({ toggle }) => (
              <IconButton label="Entry actions" size="sm" onClick={toggle}>
                <Ellipsis />
              </IconButton>
            )}
            items={[
              ...(own ? [{ label: 'Edit', icon: <Pencil />, onClick: () => setEditing(true) }] : []),
              {
                label: 'Delete',
                icon: <Trash2 />,
                danger: true,
                onClick: async () => {
                  if (
                    await confirmDialog({
                      title: e.type === 'link' ? 'Remove this link?' : 'Delete this note?',
                      message: 'It is removed from the timeline and the resources list.',
                      confirmLabel: 'Delete',
                      danger: true,
                    })
                  )
                    remove.mutate();
                },
              },
            ]}
          />
        )}
      </div>
    </li>
  );
}

function LinkCard({ entry: e }: { entry: IncidentTimelineEntry }) {
  const meta = e.meta as { url?: string; title?: string; kind?: LinkKind };
  const url = meta.url ?? '';
  const internal = url.startsWith('/');
  let host = url;
  try {
    host = internal ? 'Opsvorn' : new URL(url).host;
  } catch {
    /* keep the raw url */
  }
  const inner = (
    <>
      <Link2 className="size-4 shrink-0 text-accent-300" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] text-zinc-100">{meta.title ?? url}</span>
        <span className="block truncate text-[11px] text-zinc-500">
          {LINK_KIND_LABEL[meta.kind ?? 'other']} · {host}
        </span>
      </span>
      {!internal && <ExternalLink className="size-3.5 shrink-0 text-zinc-500" />}
    </>
  );
  const cls = 'flex max-w-xl items-center gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 transition-colors hover:border-zinc-700 hover:bg-zinc-900';
  return (
    <div className="flex flex-col gap-1.5">
      {internal ? (
        <Link to={url} className={cls}>
          {inner}
        </Link>
      ) : (
        <a href={url} target="_blank" rel="noreferrer noopener" className={cls}>
          {inner}
        </a>
      )}
      {e.body && e.body !== meta.title && <p className="text-[13px] text-zinc-400">{e.body}</p>}
    </div>
  );
}

function SystemLine({ entry: e }: { entry: IncidentTimelineEntry }) {
  const meta = e.meta as Record<string, unknown>;
  const alertId = typeof meta.alertId === 'number' ? meta.alertId : null;
  // "Alert #12 triggered…" links the alert in place instead of repeating it underneath.
  const mention = alertId !== null ? new RegExp(`alert #${alertId}(?!\\d)`, 'i').exec(e.body) : null;
  const alertLink = (label: string) => (
    <Link to={`/alerts/${alertId}`} className="hover:text-zinc-300">
      {label}
    </Link>
  );
  return (
    <div className="flex flex-col gap-1">
      <p className={clsx('text-[13px] leading-snug', e.type === 'notified' && meta.ok === false ? 'text-rose-300' : 'text-zinc-300')}>
        {mention ? (
          <>
            {e.body.slice(0, mention.index)}
            <Link to={`/alerts/${alertId}`} className="underline decoration-zinc-600 underline-offset-2 hover:text-zinc-50 hover:decoration-zinc-400">
              {mention[0]}
            </Link>
            {e.body.slice(mention.index + mention[0].length)}
          </>
        ) : (
          e.body
        )}
      </p>
      {((alertId !== null && !mention) || typeof meta.error === 'string') && (
        <div className="flex flex-wrap items-center gap-x-3 text-[11px] text-zinc-500">
          {alertId !== null && !mention && alertLink(`Alert #${alertId}`)}
          {typeof meta.error === 'string' && <span className="text-rose-400/80">{meta.error}</span>}
        </div>
      )}
    </div>
  );
}

function EditEntry({ incident: i, entry: e, onDone }: { incident: IncidentDetail; entry: IncidentTimelineEntry; onDone: () => void }) {
  const meta = e.meta as { url?: string; title?: string; kind?: LinkKind };
  const [body, setBody] = useState(e.body);
  const [link, setLink] = useState({ url: meta.url ?? '', title: meta.title ?? '', kind: meta.kind ?? 'other' });
  const [at, setAt] = useState(toLocalInput(e.at));
  const save = useAction(
    () => {
      const when = at !== toLocalInput(e.at) ? (fromLocalInput(at) ?? undefined) : undefined;
      return e.type === 'link'
        ? incidentsApi.editNote(i.key, e.id, { url: link.url.trim(), title: link.title.trim(), kind: link.kind, at: when })
        : incidentsApi.editNote(i.key, e.id, { body, at: when });
    },
    { invalidate: INCIDENT_INVALIDATE, success: 'Saved', onSuccess: onDone },
  );
  const valid = e.type === 'link' ? Boolean(link.url.trim()) : Boolean(body.trim());
  const footer = (
    <>
      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
        <Clock className="size-3.5" />
        <Input type="datetime-local" inputSize="sm" className="h-6 w-48 py-0 text-[11px]" value={at} max={toLocalInput(new Date())} onChange={(ev) => setAt(ev.target.value)} aria-label="Happened at" />
      </span>
      <div className="ml-auto flex gap-2">
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button size="xs" variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
          Save
        </Button>
      </div>
    </>
  );
  if (e.type === 'link') {
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-2.5">
        <Input inputSize="sm" autoFocus value={link.url} onChange={(ev) => setLink({ ...link, url: ev.target.value })} aria-label="URL" />
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_150px]">
          <Input inputSize="sm" value={link.title} placeholder="Title" onChange={(ev) => setLink({ ...link, title: ev.target.value })} aria-label="Title" />
          <Select inputSize="sm" value={link.kind} onChange={(ev) => setLink({ ...link, kind: ev.target.value as LinkKind })} options={LINK_KINDS.map((k) => ({ value: k, label: LINK_KIND_LABEL[k] }))} aria-label="Kind" />
        </div>
        <div className="flex items-center gap-2">{footer}</div>
      </div>
    );
  }
  return <MarkdownEditor value={body} onChange={setBody} rows={4} autoFocus onSubmit={() => valid && save.mutate()} footer={footer} />;
}
