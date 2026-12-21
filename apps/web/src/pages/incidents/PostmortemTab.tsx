import clsx from 'clsx';
import { Check, Clock, Download, FilePen, FileText, ListChecks, ListTree, RefreshCw, Sparkles, TriangleAlert } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  formatDurationMs,
  POSTMORTEM_STATUSES,
  POSTMORTEM_STATUS_LABEL,
  STATE_META,
  type IncidentDetail,
  type IncidentPostmortem,
  type PostmortemStatus,
} from '@shared/incidents';
import { CopyButton, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Checkbox } from '../../components/form';
import { Button, buttonClass, Card } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, usePostmortem, useTasks } from './api';
import { Markdown, MarkdownEditor } from './markdown';
import { DueChip } from './TasksTab';

type TabName = 'overview' | 'timeline' | 'tasks' | 'responders' | 'postmortem';

const STATUS_HINT: Record<PostmortemStatus, string> = {
  draft: 'Being written',
  in_review: 'Ready for the team to review',
  published: 'Final and shared',
};

export default function PostmortemTab({ incident: i, canEdit, onTab }: { incident: IncidentDetail; canEdit: boolean; onTab: (t: TabName) => void }) {
  const pm = usePostmortem(i.key);
  if (pm.isLoading) return <LoadingState label="Loading postmortem" />;
  if (pm.error || !pm.data) return <ErrorState error={pm.error} onRetry={() => pm.refetch()} />;
  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
      {pm.data.exists ? <Document incident={i} pm={pm.data} canEdit={canEdit} /> : <NoPostmortem incident={i} canEdit={canEdit} />}
      <div className="flex flex-col gap-4">
        <KeyMetrics incident={i} />
        <ActionItems incident={i} canEdit={canEdit} onTab={onTab} />
      </div>
    </div>
  );
}

function NoPostmortem({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const generate = useAction(() => incidentsApi.generatePostmortem(i.key), { invalidate: INCIDENT_INVALIDATE, success: 'Postmortem draft generated' });
  const blank = useAction(() => incidentsApi.savePostmortem(i.key, { content: `# ${i.key} postmortem: ${i.title}\n\n## Summary\n\n` }), {
    invalidate: INCIDENT_INVALIDATE,
    success: 'Postmortem started',
  });
  return (
    <Card>
      <EmptyState
        icon={<FileText />}
        title="No postmortem yet"
        description={
          canEdit ? (
            <>
              Generate a draft from everything recorded on the incident: the summary, customer impact, key metrics, starred timeline moments, root cause and follow-up
              tasks. Then fill in the lessons learned and take it through review.
              {i.state !== 'resolved' && (
                <span className="mt-2 block text-amber-300/80">
                  This incident is still {STATE_META[i.state].label.toLowerCase()}. You can start now and regenerate the draft once it's resolved.
                </span>
              )}
            </>
          ) : (
            'Nobody has written a postmortem for this incident yet.'
          )
        }
        action={
          canEdit && (
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="primary" icon={<Sparkles />} loading={generate.isPending} onClick={() => generate.mutate()}>
                Generate draft
              </Button>
              <Button variant="secondary" icon={<FilePen />} loading={blank.isPending} onClick={() => blank.mutate()}>
                Start blank
              </Button>
            </div>
          )
        }
      />
    </Card>
  );
}

function Document({ incident: i, pm, canEdit }: { incident: IncidentDetail; pm: IncidentPostmortem; canEdit: boolean }) {
  const me = useUser();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [base, setBase] = useState<string | null>(null);
  const dirty = editing && draft !== pm.content;
  const changedUnderneath = editing && base !== pm.updatedAt;

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = useAction((content: string) => incidentsApi.savePostmortem(i.key, { content }), {
    invalidate: INCIDENT_INVALIDATE,
    success: 'Postmortem saved',
    onSuccess: () => setEditing(false),
  });
  const setStatus = useAction((status: PostmortemStatus) => incidentsApi.savePostmortem(i.key, { status }), {
    invalidate: INCIDENT_INVALIDATE,
    success: (_, status) => (status === 'published' ? 'Postmortem published' : `Postmortem marked ${POSTMORTEM_STATUS_LABEL[status].toLowerCase()}`),
    // Our own status change bumps updatedAt; it isn't someone else's edit.
    onSuccess: (res) => setBase((b) => (b === null ? b : res.updatedAt)),
  });
  const regenerate = useAction(() => incidentsApi.generatePostmortem(i.key, true), { invalidate: INCIDENT_INVALIDATE, success: 'Postmortem regenerated' });

  const startEdit = () => {
    setDraft(pm.content);
    setBase(pm.updatedAt);
    setEditing(true);
  };
  const cancel = async () => {
    if (dirty && !(await confirmDialog({ title: 'Discard your changes?', message: 'Your edits to the postmortem will be lost.', confirmLabel: 'Discard', danger: true }))) return;
    setEditing(false);
    setBase(null);
  };
  const onRegenerate = async () => {
    const ok = await confirmDialog({
      title: 'Regenerate the postmortem?',
      message: 'Replaces the current content with a fresh draft built from the incident, and moves it back to draft. Anything written by hand is lost.',
      confirmLabel: 'Regenerate',
      danger: true,
    });
    if (ok) regenerate.mutate();
  };

  const docRef = useRef<HTMLDivElement>(null);
  const [toc, setToc] = useState<Array<{ level: number; text: string; el: HTMLElement }>>([]);
  useLayoutEffect(() => {
    if (editing || !docRef.current) return setToc([]);
    const headings = [...docRef.current.querySelectorAll<HTMLElement>('h2, h3')];
    for (const h of headings) h.style.scrollMarginTop = '72px';
    setToc(headings.map((el) => ({ level: Number(el.tagName[1]), text: el.textContent ?? '', el })));
  }, [pm.content, editing]);

  const statusIndex = POSTMORTEM_STATUSES.indexOf(pm.status);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
        <ol className="flex items-center gap-1" aria-label="Postmortem status">
          {POSTMORTEM_STATUSES.map((s, idx) => {
            const done = idx < statusIndex;
            const current = idx === statusIndex;
            return (
              <li key={s} className="flex items-center gap-1">
                {idx > 0 && <span className={clsx('h-px w-5 sm:w-8', idx <= statusIndex ? 'bg-accent-500/60' : 'bg-zinc-800')} />}
                <button
                  type="button"
                  disabled={!canEdit || current || setStatus.isPending}
                  title={STATUS_HINT[s]}
                  aria-current={current ? 'step' : undefined}
                  onClick={() => setStatus.mutate(s)}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                    current && 'bg-accent-500/15 text-accent-200 ring-1 ring-accent-500/40',
                    done && 'text-zinc-300',
                    !current && !done && 'text-zinc-500',
                    canEdit && !current && 'cursor-pointer hover:bg-zinc-800/80 hover:text-zinc-100',
                  )}
                >
                  <span
                    className={clsx(
                      'inline-flex size-4 items-center justify-center rounded-full text-[10px]',
                      current ? 'bg-accent-500 text-white' : done ? 'bg-accent-500/30 text-accent-100' : 'bg-zinc-800 text-zinc-500',
                    )}
                  >
                    {done ? <Check className="size-2.5" /> : idx + 1}
                  </span>
                  {POSTMORTEM_STATUS_LABEL[s]}
                </button>
              </li>
            );
          })}
        </ol>
        <p className="order-last basis-full text-xs text-zinc-500">
          {pm.updatedBy ? `Edited by ${pm.updatedBy.name}` : pm.generatedAt ? 'Generated' : 'Updated'} {pm.updatedAt && <RelativeTime value={pm.updatedAt} />}
          {pm.generatedAt && pm.updatedBy && pm.generatedAt !== pm.updatedAt && (
            <span className="text-zinc-600">
              {' '}
              · draft generated {formatDateTime(pm.generatedAt)}
            </span>
          )}
        </p>
        {editing ? (
          <div className="ml-auto flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={cancel}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(draft)}>
              Save postmortem
            </Button>
          </div>
        ) : (
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <CopyButton text={pm.content} label="Copy" />
            <a href={incidentsApi.exportUrl(i.key)} download className={buttonClass('ghost', 'sm')}>
              <Download className="size-3.5" />
              Export
            </a>
            {canEdit && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RefreshCw />}
                  loading={regenerate.isPending}
                  onClick={onRegenerate}
                  title="Rebuild the draft from the incident"
                  aria-label="Regenerate"
                >
                  <span className="hidden sm:inline">Regenerate</span>
                </Button>
                <Button size="sm" variant="primary" icon={<FilePen />} onClick={startEdit}>
                  Edit
                </Button>
              </>
            )}
          </div>
        )}
      </Card>

      {editing ? (
        <div className="flex flex-col gap-2">
          {changedUnderneath && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              <TriangleAlert className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                {pm.updatedBy && pm.updatedBy.id !== me.id ? pm.updatedBy.name : 'Someone'} saved the postmortem while you were editing. Saving replaces their version.
              </span>
              <Button
                size="xs"
                variant="secondary"
                onClick={async () => {
                  if (
                    !dirty ||
                    (await confirmDialog({ title: 'Load their version?', message: 'Your unsaved edits will be replaced.', confirmLabel: 'Load their version', danger: true }))
                  ) {
                    setDraft(pm.content);
                    setBase(pm.updatedAt);
                  }
                }}
              >
                Load their version
              </Button>
            </div>
          )}
          <MarkdownEditor
            value={draft}
            onChange={setDraft}
            mono
            autoFocus
            minHeight={560}
            rows={24}
            onSubmit={() => dirty && save.mutate(draft)}
            footer={
              <>
                <span className={clsx('px-1 text-[11px]', dirty ? 'text-amber-300/90' : 'text-zinc-600')}>{dirty ? 'Unsaved changes' : 'No changes'}</span>
                <span className="ml-auto hidden px-1 text-[11px] text-zinc-600 sm:inline">⌘/Ctrl + Enter to save</span>
              </>
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_200px]">
          <Card className="min-w-0 px-5 py-5 sm:px-7 sm:py-6">
            {pm.content.trim() ? (
              <div ref={docRef}>
                <Markdown source={pm.content} className="text-[13.5px]" />
              </div>
            ) : (
              <p className="text-sm text-zinc-500">The postmortem is empty.{canEdit && ' Edit it to start writing.'}</p>
            )}
          </Card>
          {toc.length > 2 && (
            <nav className="sticky top-4 hidden lg:block" aria-label="Postmortem contents">
              <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
                <ListTree className="size-3.5" />
                Contents
              </p>
              <ul className="flex flex-col border-l border-zinc-800">
                {toc.map((h, idx) => (
                  <li key={idx}>
                    <button
                      type="button"
                      onClick={() => h.el.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                      className={clsx(
                        '-ml-px block w-full cursor-pointer truncate border-l border-transparent py-1 text-left text-xs text-zinc-400 hover:border-zinc-500 hover:text-zinc-100',
                        h.level === 2 ? 'pl-3' : 'pl-6 text-zinc-500',
                      )}
                    >
                      {h.text}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
      )}
    </div>
  );
}

function KeyMetrics({ incident: i }: { incident: IncidentDetail }) {
  const span = (from: string | null, to: string | null) => (from && to ? formatDurationMs(Math.max(0, new Date(to).getTime() - new Date(from).getTime())) : null);
  const rows: Array<[string, string | null, string]> = [
    ['Time to declare', span(i.detectedAt, i.declaredAt), 'Detected → declared'],
    ['Time to acknowledge', span(i.detectedAt ?? i.declaredAt, i.acknowledgedAt), 'Detected → first acknowledgement'],
    ['Time to stabilize', span(i.declaredAt, i.stabilizedAt), 'Declared → stable'],
    ['Time to resolve', span(i.declaredAt, i.resolvedAt), 'Declared → resolved'],
    ['Customer impact', i.customerImpact ? (span(i.impactStartedAt, i.impactEndedAt) ?? (i.impactStartedAt ? 'Ongoing' : 'Recorded')) : 'None', 'Impact window'],
  ];
  return (
    <SectionCard title="Key metrics" icon={<Clock />} bodyClassName="px-4 py-2">
      <dl className="divide-y divide-zinc-800/60">
        {rows.map(([label, value, hint]) => (
          <div key={label} className="flex items-center justify-between gap-3 py-2" title={hint}>
            <dt className="text-xs text-zinc-500">{label}</dt>
            <dd className={clsx('tabular text-[13px] font-medium', value ? 'text-zinc-100' : 'text-zinc-600')}>{value ?? 'n/a'}</dd>
          </div>
        ))}
      </dl>
    </SectionCard>
  );
}

function ActionItems({ incident: i, canEdit, onTab }: { incident: IncidentDetail; canEdit: boolean; onTab: (t: TabName) => void }) {
  const tasks = useTasks(i.key);
  const followUps = (tasks.data ?? []).filter((t) => t.followUp);
  const done = followUps.filter((t) => t.done).length;
  const update = useAction((v: { id: string; done: boolean }) => incidentsApi.updateTask(i.key, v.id, { done: v.done }), { invalidate: INCIDENT_INVALIDATE, silent: true });
  return (
    <SectionCard
      title="Action items"
      icon={<ListChecks />}
      description={followUps.length ? `${done} of ${followUps.length} done` : undefined}
      actions={
        <Button size="xs" variant="ghost" onClick={() => onTab('tasks')}>
          Manage
        </Button>
      }
      bodyClassName="px-2 py-2"
    >
      {tasks.isLoading ? (
        <p className="px-2 py-2 text-xs text-zinc-500">Loading…</p>
      ) : followUps.length ? (
        <ul className="flex flex-col">
          {followUps.map((t) => {
            const checked = update.isPending && update.variables?.id === t.id ? update.variables.done : t.done;
            return (
              <li key={t.id} className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-800/40">
                <Checkbox
                  checked={checked}
                  disabled={!canEdit}
                  ariaLabel={checked ? `Reopen ${t.title}` : `Complete ${t.title}`}
                  onChange={(v) => update.mutate({ id: t.id, done: v })}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <p className={clsx('text-[13px] leading-snug break-words', checked ? 'text-zinc-500 line-through' : 'text-zinc-200')}>{t.title}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                    {t.assignee && <span>{t.assignee.name}</span>}
                    {!checked && <DueChip task={t} />}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-2 py-2 text-xs leading-relaxed text-zinc-500">
          No follow-ups yet. Add follow-up tasks for the fixes that prevent this from happening again; they're listed in the postmortem.
        </p>
      )}
    </SectionCard>
  );
}
