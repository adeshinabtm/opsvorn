// Rehydration tab: load archived logs back into the log store for a limited time.
import { PIPELINE_LIMITS, type DestinationInfo, type RehydrationInfo, type RehydrationStatus } from '@shared/pipelines';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArchiveRestore, Ban, FileArchive, Loader2, MoreHorizontal, Plus, RotateCcw, ScrollText, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select, Toggle } from '../../components/form';
import { Drawer, Menu, Modal, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton, type BadgeTone } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, formatDateTime, formatDuration, formatMs, formatNumber, formatTime, fromLocalInput, pluralize, toLocalInput, countOf } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEYS, pipelinesApi, useDestinations, useRehydrations } from './api';
import { Meter, pct, PipelinesHeader, QueryInput, queryProblem, QueryText, useTabHref } from './common';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EXPIRY_CHOICES = [1, 3, 7, 14, 30].filter((d) => d <= PIPELINE_LIMITS.maxRehydrationExpiryDays);

const STATUS: Record<RehydrationStatus, { label: string; tone: BadgeTone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Loading', tone: 'sky' },
  done: { label: 'Ready', tone: 'emerald' },
  failed: { label: 'Failed', tone: 'rose' },
  cancelled: { label: 'Cancelled', tone: 'slate' },
  expired: { label: 'Expired', tone: 'slate' },
};

const isActive = (r: RehydrationInfo) => r.status === 'queued' || r.status === 'running';
/** The logs it loaded are still in the log store; they go when the job expires or is deleted. */
const isAvailable = (r: RehydrationInfo) => r.loaded > 0 && !r.purgedAt && r.status !== 'expired';
/** Deleted while its logs are still being removed in the background. */
const isPurging = (r: RehydrationInfo) => r.status === 'expired' && !r.purgedAt;

export function RehydrationTab() {
  useDocumentTitle('Rehydration · Data pipelines');
  const canRun = useCan('responder');
  const jobs = useRehydrations();
  const destinations = useDestinations();
  const href = useTabHref();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState<Partial<Draft> | null>(null);
  const archives = useMemo(() => destinations.data?.filter((d) => d.kind === 'archive') ?? [], [destinations.data]);
  const selectedId = params.get('rehydration');
  const selected = jobs.data?.find((r) => r.id === selectedId) ?? null;
  const archiveParam = params.get('archive');

  const updateParams = (change: (p: URLSearchParams) => void) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        change(next);
        return next;
      },
      { replace: true },
    );
  const select = (id: string | null) => updateParams((p) => (id ? p.set('rehydration', id) : p.delete('rehydration')));

  // ?archive=<id> (from an archive's drawer) opens the form with that archive.
  useEffect(() => {
    if (!archiveParam || !destinations.data) return;
    if (canRun) setCreating({ destinationId: archiveParam });
    updateParams((p) => p.delete('archive'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archiveParam, destinations.data, canRun]);

  // A deleted job's link: drop the stale selection.
  useEffect(() => {
    if (selectedId && jobs.data && !selected) select(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, jobs.data, selected]);

  const list = jobs.data ?? [];
  const totals = useMemo(() => {
    const a = archives.reduce(
      (acc, d) => {
        acc.events += d.archive?.events ?? 0;
        acc.files += d.archive?.files ?? 0;
        acc.bytes += d.archive?.bytes ?? 0;
        const oldest = d.archive?.oldest ? Date.parse(d.archive.oldest) : null;
        if (oldest !== null && (acc.oldest === null || oldest < acc.oldest)) acc.oldest = oldest;
        return acc;
      },
      { events: 0, files: 0, bytes: 0, oldest: null as number | null },
    );
    const live = list.filter(isAvailable);
    return {
      ...a,
      loaded: live.reduce((s, r) => s + r.loaded, 0),
      liveJobs: live.length,
      active: list.filter(isActive).length,
      nextExpiry: live.map((r) => r.expiresAt).sort()[0] ?? null,
    };
  }, [archives, list]);

  const loading = jobs.isLoading || destinations.isLoading;
  const error = jobs.error ?? destinations.error;

  return (
    <>
      <PipelinesHeader
        tab="rehydration"
        actions={
          canRun &&
          archives.length > 0 && (
            <Button variant="primary" size="sm" icon={<ArchiveRestore />} onClick={() => setCreating({})}>
              Rehydrate logs
            </Button>
          )
        }
      />
      <p className="mb-4 max-w-4xl text-[13px] leading-relaxed text-zinc-400">
        Rehydration reads an archive and loads the matching logs back into the log explorer, where you can search, chart and alert on them like any other logs. They are
        tagged <code className="rounded bg-zinc-800/70 px-1 font-mono text-[12px] text-zinc-300">rehydrated:&lt;id&gt;</code> and removed when the rehydration expires, so
        you only pay to index old logs while you need them.
      </p>
      {loading ? (
        <Card>
          <LoadingState label="Loading rehydrations…" />
        </Card>
      ) : error ? (
        <Card>
          <ErrorState
            error={error}
            onRetry={() => {
              void jobs.refetch();
              void destinations.refetch();
            }}
          />
        </Card>
      ) : archives.length === 0 && list.length === 0 ? (
        <Card>
          <EmptyState
            icon={<FileArchive />}
            title="No archives yet"
            description="Rehydration loads logs back from an archive. Add one first: it keeps compressed copies of your logs, including the ones pipelines drop, in storage you own."
            action={
              <ButtonLink to={href('destinations')} variant="primary" size="sm" icon={<Plus />}>
                Set up an archive
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Archived"
              icon={<FileArchive />}
              value={formatCompact(totals.events)}
              sub={`${pluralize(totals.files, 'file')} · ${formatBytes(totals.bytes)} in ${pluralize(archives.length, 'archive')}`}
            />
            <Stat
              label="Oldest archived log"
              value={totals.oldest === null ? '—' : formatDateTime(totals.oldest, { hour: undefined, minute: undefined, year: 'numeric' })}
              sub={totals.oldest === null ? 'Nothing archived yet' : <RelativeTime value={new Date(totals.oldest).toISOString()} />}
            />
            <Stat
              label="Rehydrated logs"
              icon={<ScrollText />}
              value={formatCompact(totals.loaded)}
              tone={totals.loaded > 0 ? 'accent' : undefined}
              sub={
                totals.liveJobs > 0 ? (
                  <>
                    in {pluralize(totals.liveJobs, 'rehydration')}, next removed <RelativeTime value={totals.nextExpiry} />
                  </>
                ) : (
                  'None loaded right now'
                )
              }
            />
            <Stat label="Loading" value={totals.active} tone={totals.active > 0 ? 'sky' : undefined} sub={totals.active > 0 ? 'Progress updates every 2 seconds' : 'No jobs running'} />
          </div>
          <Card className="overflow-hidden">
            {list.length === 0 ? (
              <EmptyState
                icon={<ArchiveRestore />}
                title="Nothing rehydrated yet"
                description="Pick an archive and a time range to load logs back into the explorer for a few days: for an investigation, an audit or a postmortem."
                action={
                  canRun && (
                    <Button variant="primary" size="sm" icon={<ArchiveRestore />} onClick={() => setCreating({})}>
                      Rehydrate logs
                    </Button>
                  )
                }
              />
            ) : (
              <JobTable jobs={list} selectedId={selectedId} onSelect={select} canRun={canRun} onRerun={(r) => setCreating(rerunDraft(r))} />
            )}
          </Card>
        </div>
      )}
      {selected && <JobDrawer r={selected} canRun={canRun} onClose={() => select(null)} onRerun={() => setCreating(rerunDraft(selected))} />}
      {creating && (
        <RehydrateModal
          archives={archives}
          initial={creating}
          onClose={() => setCreating(null)}
          onCreated={(job) => {
            setCreating(null);
            select(job.id);
          }}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- list

function StatusBadge({ r }: { r: RehydrationInfo }) {
  if (isPurging(r))
    return (
      <Badge tone="amber" icon={<Loader2 className="animate-spin" />}>
        Removing
      </Badge>
    );
  const s = STATUS[r.status];
  return (
    <Badge tone={s.tone} title={r.error ?? undefined} icon={r.status === 'running' ? <Loader2 className="animate-spin" /> : undefined}>
      {s.label}
    </Badge>
  );
}

function RangeCell({ from, to }: { from: string; to: string }) {
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return (
    <div className="text-xs whitespace-nowrap">
      <div className="text-zinc-200">
        {formatDateTime(from)} → {sameDay ? formatTime(to) : formatDateTime(to)}
      </div>
      <div className="text-zinc-500">{formatDuration((Date.parse(to) - Date.parse(from)) / 1000)}</div>
    </div>
  );
}

function QueryCell({ r }: { r: RehydrationInfo }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      {r.query ? <QueryText query={r.query} signal="logs" /> : <span className="text-xs text-zinc-500">All logs</span>}
      {r.onlyDropped && <Badge tone="violet">Dropped only</Badge>}
    </div>
  );
}

function ProgressCell({ r }: { r: RehydrationInfo }) {
  if (r.status === 'queued') return <span className="text-xs text-zinc-500">Waiting to start…</span>;
  const files = r.filesTotal > 0 ? `${formatNumber(r.filesDone)} / ${pluralize(r.filesTotal, 'file')}` : 'no files in range';
  return (
    <div className="flex min-w-[10rem] flex-col gap-1">
      {r.status === 'running' && <Meter percent={pct(r.filesDone, r.filesTotal)} />}
      <div className="text-xs whitespace-nowrap text-zinc-400">
        <span className={clsx('font-medium tabular-nums', r.purgedAt ? 'text-zinc-400' : 'text-zinc-100')} title={formatNumber(r.loaded)}>
          {formatCompact(r.loaded)}
        </span>{' '}
        loaded · {files}
      </div>
      {r.capped && <div className="text-[11px] text-amber-300">Stopped at the {formatCompact(r.maxEvents)} event limit</div>}
      {r.status === 'failed' && r.error && (
        <div className="max-w-[16rem] truncate text-[11px] text-rose-300" title={r.error}>
          {r.error}
        </div>
      )}
    </div>
  );
}

function ExpiryCell({ r }: { r: RehydrationInfo }) {
  if (r.purgedAt)
    return (
      <span className="text-xs whitespace-nowrap text-zinc-500">
        Removed <RelativeTime value={r.purgedAt} />
      </span>
    );
  if (isPurging(r)) return <span className="text-xs text-amber-300">Removing logs…</span>;
  return <RelativeTime value={r.expiresAt} className="text-xs text-zinc-400" />;
}

function useJobActions() {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: KEYS.rehydrations });
  const cancel = useMutation({
    mutationFn: (r: RehydrationInfo) => pipelinesApi.cancelRehydration(r.id),
    onSuccess: (_res, r) => toast.success(`Cancelled “${r.name}”`, { description: 'Logs it already loaded stay until it expires.' }),
    onError: (err) => toast.error('Could not cancel the rehydration', { description: errorMessage(err) }),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (r: RehydrationInfo) => pipelinesApi.deleteRehydration(r.id),
    onSuccess: (res, r) =>
      res?.status === 'purging'
        ? toast.success(`Removing “${r.name}”`, { description: 'Its logs are being deleted in the background; it disappears when done.' })
        : toast.success(`Deleted “${r.name}”`),
    onError: (err) => toast.error('Could not delete the rehydration', { description: errorMessage(err) }),
    onSettled: refresh,
  });
  const confirmDelete = async (r: RehydrationInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${r.name}”?`,
      message: isAvailable(r)
        ? `This removes the ${pluralize(r.loaded, 'log')} it loaded from the log explorer now, instead of when it expires. The archive is not changed.`
        : 'This removes it from the list. The archive is not changed.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (ok) remove.mutate(r);
  };
  return { cancel, remove, confirmDelete };
}

function jobMenu(r: RehydrationInfo, actions: ReturnType<typeof useJobActions>, onRerun: () => void): MenuItem[] {
  const items: MenuItem[] = [];
  if (isAvailable(r)) items.push({ label: 'Open in logs', icon: <ScrollText />, href: r.logsUrl });
  if (r.destinationId) items.push({ label: 'Run again…', icon: <RotateCcw />, onClick: onRerun });
  if (isActive(r)) items.push({ label: 'Cancel', icon: <Ban />, onClick: () => actions.cancel.mutate(r) });
  if (items.length) items.push('divider');
  items.push({ label: 'Delete', icon: <Trash2 />, danger: true, disabled: isPurging(r), onClick: () => void actions.confirmDelete(r) });
  return items;
}

function JobTable({
  jobs,
  selectedId,
  onSelect,
  canRun,
  onRerun,
}: {
  jobs: RehydrationInfo[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  canRun: boolean;
  onRerun: (r: RehydrationInfo) => void;
}) {
  const actions = useJobActions();
  return (
    <Table>
      <THead>
        <TH className="w-[26%]">Rehydration</TH>
        <TH>Time range</TH>
        <TH>Query</TH>
        <TH>Status</TH>
        <TH>Progress</TH>
        <TH>Expires</TH>
        <TH className="w-24" />
      </THead>
      <tbody>
        {jobs.map((r) => (
          <TR key={r.id} onClick={() => onSelect(r.id)} selected={r.id === selectedId} className={clsx((r.purgedAt || isPurging(r)) && 'opacity-60')}>
            <TD className="max-w-[20rem]">
              <div className="truncate font-medium text-zinc-100">{r.name}</div>
              <div className="flex min-w-0 items-center gap-1 text-xs text-zinc-500">
                <FileArchive className="size-3 shrink-0" />
                <span className="truncate">
                  {r.archiveName}
                  {!r.destinationId && ' (deleted)'} · {r.createdByName ?? 'API'} · <RelativeTime value={r.createdAt} />
                </span>
              </div>
            </TD>
            <TD>
              <RangeCell from={r.from} to={r.to} />
            </TD>
            <TD className="max-w-[16rem]">
              <QueryCell r={r} />
            </TD>
            <TD>
              <StatusBadge r={r} />
            </TD>
            <TD>
              <ProgressCell r={r} />
            </TD>
            <TD>
              <ExpiryCell r={r} />
            </TD>
            <TD onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-end gap-1">
                {isAvailable(r) && (
                  <ButtonLink to={r.logsUrl} variant="ghost" size="xs" icon={<ScrollText />}>
                    Logs
                  </ButtonLink>
                )}
                {canRun && (
                  <Menu
                    width="w-44"
                    items={jobMenu(r, actions, () => onRerun(r))}
                    trigger={({ toggle }) => (
                      <IconButton label={`Actions for ${r.name}`} size="sm" onClick={toggle}>
                        <MoreHorizontal />
                      </IconButton>
                    )}
                  />
                )}
              </div>
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

// ---------------------------------------------------------------- details

function Note({ tone, children }: { tone: 'rose' | 'amber' | 'sky' | 'neutral'; children: ReactNode }) {
  const tones = {
    rose: 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200',
    amber: 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200',
    sky: 'border-sky-500/30 bg-sky-500/[0.07] text-sky-200',
    neutral: 'border-zinc-700/70 bg-zinc-800/40 text-zinc-300',
  };
  return <div className={clsx('rounded-lg border px-3 py-2 text-[13px] leading-relaxed', tones[tone])}>{children}</div>;
}

function JobDrawer({ r, canRun, onClose, onRerun }: { r: RehydrationInfo; canRun: boolean; onClose: () => void; onRerun: () => void }) {
  const actions = useJobActions();
  const href = useTabHref();
  const took = r.startedAt ? ((r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000 : null;
  const notLoaded = r.skipped + r.tooOld;
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{r.name}</span>
          <StatusBadge r={r} />
        </span>
      }
      description={
        <>
          From the <span className="text-zinc-300">{r.archiveName}</span> archive{!r.destinationId && ' (since deleted)'}, requested by {r.createdByName ?? 'an API key'}{' '}
          <RelativeTime value={r.createdAt} />.
        </>
      }
      footer={
        <>
          {canRun && (
            <Button variant="ghost" size="sm" icon={<Trash2 />} className="mr-auto text-rose-300 hover:text-rose-200" disabled={isPurging(r)} onClick={() => void actions.confirmDelete(r)}>
              Delete
            </Button>
          )}
          {canRun && isActive(r) && (
            <Button size="sm" icon={<Ban />} loading={actions.cancel.isPending} onClick={() => actions.cancel.mutate(r)}>
              Cancel
            </Button>
          )}
          {canRun && r.destinationId && (
            <Button size="sm" icon={<RotateCcw />} onClick={onRerun}>
              Run again
            </Button>
          )}
          {isAvailable(r) && (
            <ButtonLink to={r.logsUrl} variant="primary" size="sm" icon={<ScrollText />}>
              Open in logs
            </ButtonLink>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {r.status === 'queued' && <Note tone="neutral">Waiting to start. Rehydrations run one at a time, oldest first; this one starts when the ones before it finish.</Note>}
        {r.status === 'running' && (
          <Note tone="sky">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span>
                Reading file {formatNumber(Math.min(r.filesDone + 1, r.filesTotal))} of {formatNumber(r.filesTotal)}. Logs show up in the explorer as each file is loaded.
              </span>
              <span className="tabular-nums">{Math.round(pct(r.filesDone, r.filesTotal))}%</span>
            </div>
            <Meter percent={pct(r.filesDone, r.filesTotal)} />
          </Note>
        )}
        {r.status === 'failed' && <Note tone="rose">{r.error ?? 'The rehydration failed.'}</Note>}
        {r.status === 'cancelled' && (
          <Note tone="neutral">
            {r.error ?? 'Cancelled'} after {formatNumber(r.filesDone)} of {pluralize(r.filesTotal, 'file')}.{' '}
            {isAvailable(r) ? 'The logs it loaded stay until it expires.' : ''}
          </Note>
        )}
        {isPurging(r) && <Note tone="amber">Its logs are being removed from the log store. It disappears from the list when that is done.</Note>}
        {r.capped && (
          <Note tone="amber">
            Stopped at the limit of {pluralize(r.maxEvents, 'event')}. Narrow the time range or the query, or run it again with a higher limit.
          </Note>
        )}
        {r.tooOld > 0 && (
          <Note tone="neutral">
            {formatNumber(r.tooOld)} matching {r.tooOld === 1 ? 'log was' : 'logs were'} older than the log retention and would have been deleted right away, so{' '}
            {r.tooOld === 1 ? 'it was' : 'they were'} not loaded.
          </Note>
        )}
        <div className="grid grid-cols-3 gap-3">
          <Stat
            label="Loaded"
            value={<span title={formatNumber(r.loaded)}>{formatCompact(r.loaded)}</span>}
            tone={isAvailable(r) ? 'accent' : undefined}
            sub={r.purgedAt ? 'Removed from the log store' : isAvailable(r) ? 'In the log explorer' : 'Nothing loaded'}
          />
          <Stat
            label="Read"
            value={<span title={formatNumber(r.scanned)}>{formatCompact(r.scanned)}</span>}
            sub={`${formatBytes(r.bytesRead)} from ${formatNumber(r.filesDone)} / ${pluralize(r.filesTotal, 'file')}`}
          />
          <Stat
            label="Matched, not loaded"
            value={<span title={formatNumber(notLoaded)}>{formatCompact(notLoaded)}</span>}
            sub={r.tooOld > 0 ? `${formatCompact(r.tooOld)} past retention` : 'Invalid, or dropped by log pipelines'}
          />
        </div>
        <DescriptionList
          items={[
            [
              'Archive',
              r.destinationId ? (
                <Link to={href('destinations', { destination: r.destinationId })} className="text-accent-300 hover:underline">
                  {r.archiveName}
                </Link>
              ) : (
                `${r.archiveName} (deleted)`
              ),
            ],
            ['Time range', `${formatDateTime(r.from, { year: 'numeric' })} → ${formatDateTime(r.to, { year: 'numeric' })} (${formatDuration((Date.parse(r.to) - Date.parse(r.from)) / 1000)})`],
            ['Query', r.query ? <QueryText query={r.query} signal="logs" /> : <span className="text-zinc-500">All logs</span>],
            ['Events', r.onlyDropped ? 'Only events that pipelines or quotas dropped before storage' : 'All archived events'],
            ['Event limit', formatNumber(r.maxEvents)],
            ['Started', r.startedAt ? <RelativeTime value={r.startedAt} /> : <span className="text-zinc-500">Not yet</span>],
            took !== null && [r.finishedAt ? 'Took' : 'Running for', took < 1 ? formatMs(took * 1000) : formatDuration(took)],
            r.purgedAt ? ['Removed', <RelativeTime value={r.purgedAt} />] : ['Expires', <RelativeTime value={r.expiresAt} />],
            ['Find these logs', <CopyField value={`rehydrated:${r.id}`} />],
          ]}
        />
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------- new rehydration

interface Draft {
  destinationId: string;
  /** datetime-local values. */
  from: string;
  to: string;
  query: string;
  onlyDropped: boolean;
  maxEvents: number;
  expiresInDays: number;
  name: string;
}

function rerunDraft(r: RehydrationInfo): Partial<Draft> {
  return {
    destinationId: r.destinationId ?? undefined,
    from: toLocalInput(r.from),
    to: toLocalInput(new Date(Math.ceil(Date.parse(r.to) / MINUTE) * MINUTE)),
    query: r.query,
    onlyDropped: r.onlyDropped,
    maxEvents: r.maxEvents,
  };
}

/** The last 24 hours of what the archive holds. */
function defaultRange(archive: DestinationInfo | undefined): Pick<Draft, 'from' | 'to'> {
  const now = Date.now();
  const newest = archive?.archive?.newest ? Date.parse(archive.archive.newest) : now;
  const to = Math.min(Math.ceil(now / MINUTE) * MINUTE, Math.ceil(newest / MINUTE) * MINUTE);
  const oldest = archive?.archive?.oldest ? Math.floor(Date.parse(archive.archive.oldest) / MINUTE) * MINUTE : 0;
  const from = Math.max(to - DAY, oldest);
  return { from: toLocalInput(new Date(from)), to: toLocalInput(new Date(to)) };
}

function RehydrateModal({
  archives,
  initial,
  onClose,
  onCreated,
}: {
  archives: DestinationInfo[];
  initial: Partial<Draft>;
  onClose: () => void;
  onCreated: (job: RehydrationInfo) => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => {
    const archive = archives.find((a) => a.id === initial.destinationId) ?? archives.find((a) => a.enabled) ?? archives[0];
    return {
      destinationId: archive?.id ?? '',
      ...defaultRange(archive),
      query: '',
      onlyDropped: false,
      maxEvents: PIPELINE_LIMITS.defaultRehydrationEvents,
      expiresInDays: PIPELINE_LIMITS.defaultRehydrationExpiryDays,
      name: '',
      ...initial,
    };
  });
  const [rangeTouched, setRangeTouched] = useState(Boolean(initial.from));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const archive = archives.find((a) => a.id === draft.destinationId);

  const fromIso = fromLocalInput(draft.from);
  const toIso = fromLocalInput(draft.to);
  const fromMs = fromIso ? Date.parse(fromIso) : NaN;
  const toMs = toIso ? Date.parse(toIso) : NaN;
  const now = Date.now();

  const problems: string[] = [];
  if (!archive) problems.push('Choose an archive');
  if (!fromIso || !toIso) problems.push('Choose when the range starts and ends');
  else if (toMs <= fromMs) problems.push('The end must be after the start');
  else if (fromMs >= now) problems.push('The range starts in the future');
  else if (Math.min(toMs, now) - fromMs > PIPELINE_LIMITS.maxRehydrationDays * DAY) problems.push(`A rehydration covers at most ${PIPELINE_LIMITS.maxRehydrationDays} days`);
  const queryError = queryProblem(draft.query);
  if (queryError) problems.push(`Query: ${queryError}`);
  const rangeValid = Boolean(archive && fromIso && toIso && toMs > fromMs && fromMs < now && Math.min(toMs, now) - fromMs <= PIPELINE_LIMITS.maxRehydrationDays * DAY);

  const estimateKey = useDebounced(rangeValid ? `${draft.destinationId}|${fromMs}|${toMs}` : '', 350);
  const estimate = useQuery({
    queryKey: ['pipelines', 'rehydration-estimate', estimateKey],
    queryFn: () => {
      const [destinationId, from, to] = estimateKey.split('|');
      return pipelinesApi.estimate({ destinationId: destinationId!, from: Number(from), to: Number(to) });
    },
    enabled: estimateKey !== '',
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });
  const estimateCurrent = rangeValid && estimateKey === `${draft.destinationId}|${fromMs}|${toMs}`;
  const estimateError = estimateCurrent && estimate.error && !estimate.isFetching ? errorMessage(estimate.error) : null;

  const create = useMutation({
    mutationFn: () =>
      pipelinesApi.createRehydration({
        name: draft.name.trim() || undefined,
        destinationId: draft.destinationId,
        from: fromMs,
        to: toMs,
        query: draft.query.trim() || undefined,
        onlyDropped: draft.onlyDropped || undefined,
        maxEvents: draft.maxEvents,
        expiresInDays: draft.expiresInDays,
      }),
    onSuccess: (job) => {
      void qc.invalidateQueries({ queryKey: KEYS.rehydrations });
      toast.success(`Rehydrating “${job.name}”`, { description: 'Logs appear in the explorer as archive files are read.' });
      onCreated(job);
    },
  });

  const pickArchive = (id: string) => {
    const next = archives.find((a) => a.id === id);
    setDraft((d) => ({
      ...d,
      destinationId: id,
      ...(rangeTouched ? {} : defaultRange(next)),
      onlyDropped: next?.includeDropped ? d.onlyDropped : false,
    }));
  };
  const setRange = (from: number, to: number) => {
    setRangeTouched(true);
    setDraft((d) => ({ ...d, from: toLocalInput(new Date(from)), to: toLocalInput(new Date(to)) }));
  };
  const endNow = Math.ceil(now / MINUTE) * MINUTE;
  const coverage = archive?.archive;
  const presets: Array<{ label: string; from: number; to: number } | null> = [
    { label: 'Last hour', from: endNow - HOUR, to: endNow },
    { label: 'Last 24 hours', from: endNow - DAY, to: endNow },
    { label: 'Last 7 days', from: endNow - 7 * DAY, to: endNow },
    coverage?.oldest && coverage.newest
      ? (() => {
          const to = Math.ceil(Date.parse(coverage.newest) / MINUTE) * MINUTE;
          const from = Math.max(Math.floor(Date.parse(coverage.oldest) / MINUTE) * MINUTE, to - PIPELINE_LIMITS.maxRehydrationDays * DAY);
          return { label: 'Everything archived', from, to };
        })()
      : null,
  ];

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<ArchiveRestore />}
      title="Rehydrate logs"
      description="Load logs from an archive back into the log explorer. They are removed automatically when the rehydration expires."
      footer={
        <>
          {create.error && <p className="mr-auto max-w-md text-xs text-rose-300">{errorMessage(create.error)}</p>}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<ArchiveRestore />}
            loading={create.isPending}
            disabled={problems.length > 0 || Boolean(estimateError)}
            title={problems[0]}
            onClick={() => create.mutate()}
          >
            Rehydrate
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label="Archive"
          htmlFor="rh-archive"
          hint={
            coverage ? (
              coverage.files > 0 ? (
                <>
                  Holds {pluralize(coverage.files, 'file')} ({countOf(coverage.events, 'event')}, {formatBytes(coverage.bytes)}) from {formatDateTime(coverage.oldest)} to{' '}
                  {formatDateTime(coverage.newest)}.
                </>
              ) : (
                'Nothing archived yet: files are written every few minutes.'
              )
            ) : undefined
          }
        >
          <Select id="rh-archive" value={draft.destinationId} onChange={(e) => pickArchive(e.target.value)}>
            {archives.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.archive ? ` · ${a.archive.location}` : ''}
                {a.enabled ? '' : ' (disabled)'}
              </option>
            ))}
          </Select>
        </Field>

        <div className="flex flex-col gap-2">
          <FormGrid cols={2}>
            <Field label="From" htmlFor="rh-from" required>
              <Input
                id="rh-from"
                type="datetime-local"
                value={draft.from}
                max={toLocalInput(new Date(endNow))}
                onChange={(e) => {
                  setRangeTouched(true);
                  set('from', e.target.value);
                }}
              />
            </Field>
            <Field label="To" htmlFor="rh-to" required>
              <Input
                id="rh-to"
                type="datetime-local"
                value={draft.to}
                max={toLocalInput(new Date(endNow))}
                onChange={(e) => {
                  setRangeTouched(true);
                  set('to', e.target.value);
                }}
              />
            </Field>
          </FormGrid>
          <div className="flex flex-wrap items-center gap-1">
            {presets.map(
              (p) =>
                p && (
                  <Button key={p.label} size="xs" variant="subtle" onClick={() => setRange(p.from, p.to)}>
                    {p.label}
                  </Button>
                ),
            )}
            <span className="ml-auto text-[11px] text-zinc-500">Your local time · at most {PIPELINE_LIMITS.maxRehydrationDays} days</span>
          </div>
        </div>

        <Field label="Query" hint="Only matching logs are loaded. Leave empty to load everything in the range.">
          <QueryInput value={draft.query} onChange={(v) => set('query', v)} placeholder="service:checkout status:error" inputSize="md" />
        </Field>

        <Toggle
          checked={draft.onlyDropped}
          onChange={(v) => set('onlyDropped', v)}
          disabled={!archive?.includeDropped}
          label="Only events that were dropped"
          description={
            archive?.includeDropped
              ? 'Load just the events that exclusion filters, sampling or quotas dropped before storage, for example to look at what a filter threw away.'
              : 'This archive only keeps the events that were stored. Turn on “include dropped” on the archive to keep dropped ones too.'
          }
        />

        <FormGrid cols={3}>
          <Field label="Load at most" hint="Matching events; the job stops at the limit.">
            <NumberInput
              value={draft.maxEvents}
              onChange={(v) => set('maxEvents', Math.min(PIPELINE_LIMITS.maxRehydrationEvents, Math.max(1, v ?? PIPELINE_LIMITS.defaultRehydrationEvents)))}
              min={1}
              max={PIPELINE_LIMITS.maxRehydrationEvents}
              step={10_000}
              suffix="events"
            />
          </Field>
          <Field label="Keep for" htmlFor="rh-expiry" hint="Then the loaded logs are deleted.">
            <Select id="rh-expiry" value={String(draft.expiresInDays)} onChange={(e) => set('expiresInDays', Number(e.target.value))}>
              {EXPIRY_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {pluralize(d, 'day')}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Name" htmlFor="rh-name" hint="Optional.">
            <Input id="rh-name" value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder={archive ? `${archive.name}: ${draft.from.replace('T', ' ')}` : ''} maxLength={100} />
          </Field>
        </FormGrid>

        <EstimatePanel
          problems={problems}
          loading={estimateKey === '' || (!estimate.data && estimate.isFetching) || !estimateCurrent}
          error={estimateError}
          estimate={estimateCurrent && !estimate.error ? (estimate.data ?? null) : null}
          maxEvents={draft.maxEvents}
        />
      </div>
    </Modal>
  );
}

function EstimatePanel({
  problems,
  loading,
  error,
  estimate,
  maxEvents,
}: {
  problems: string[];
  loading: boolean;
  error: string | null;
  estimate: Awaited<ReturnType<typeof pipelinesApi.estimate>> | null;
  maxEvents: number;
}) {
  let body: ReactNode;
  if (problems.length) body = <p className="text-amber-200">{problems[0]}</p>;
  else if (error) body = <p className="text-rose-300">{error}</p>;
  else if (loading || !estimate)
    body = (
      <p className="flex items-center gap-2 text-zinc-400">
        <Loader2 className="size-3.5 animate-spin" /> Checking the archive…
      </p>
    );
  else
    body = (
      <div className="flex flex-col gap-1.5">
        {estimate.files === 0 ? (
          <p className="text-amber-200">No archive files cover this range, so nothing would be loaded.</p>
        ) : (
          <p className="text-zinc-300">
            Reads <span className="font-medium text-zinc-100">{pluralize(estimate.files, 'file')}</span> holding{' '}
            <span className="font-medium text-zinc-100">{pluralize(estimate.events, 'event')}</span> ({formatBytes(estimate.bytes)} compressed). Only those matching the query
            and the time range are loaded.
          </p>
        )}
        {estimate.clamped && (
          <p className="text-amber-200">
            Starts at {formatDateTime(estimate.from, { year: 'numeric' })}: logs are kept for {pluralize(estimate.retentionDays, 'day')}, so older ones would be deleted as soon as
            they were loaded.
          </p>
        )}
        {estimate.events > maxEvents && (
          <p className="text-zinc-400">If more than {pluralize(maxEvents, 'event')} match, it stops at that limit.</p>
        )}
      </div>
    );
  return <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2.5 text-[13px] leading-relaxed">{body}</div>;
}
