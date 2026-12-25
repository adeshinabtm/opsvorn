// /logs/pipelines: the ordered list of log pipelines with enable toggles, reordering and stats.
import type { LogPipeline } from '@shared/logs';
import { LOG_PROCESSOR_LABELS } from '@shared/logs';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, ChevronDown, Copy, FilePlus2, GripVertical, MoreHorizontal, Pencil, Plus, Trash2, TriangleAlert, Workflow } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { logsApi, usePipelines } from './api';
import { LogsHeader } from './common';
import { PROCESSOR_INFO } from './processors';
import { PIPELINE_TEMPLATES } from './templates';

const KEY = ['logs', 'pipelines'];
const MAX_BADGES = 6;

export default function PipelinesPage() {
  useDocumentTitle('Log pipelines');
  const admin = useCan('admin');
  const pipelines = usePipelines();
  const list = pipelines.data;

  return (
    <>
      <LogsHeader tab="pipelines" actions={admin && <NewPipelineMenu />} />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-400">
          Every incoming log runs through the enabled pipelines from top to bottom. A pipeline applies its processors, in order, to the logs matching its filter — parsing,
          remapping, enriching, redacting or dropping them before they are stored and indexed.
        </p>
        {list && list.length > 0 && <Summary list={list} />}
      </div>
      {pipelines.isLoading ? (
        <Card>
          <LoadingState label="Loading pipelines…" />
        </Card>
      ) : pipelines.error ? (
        <Card>
          <ErrorState error={pipelines.error} onRetry={() => void pipelines.refetch()} />
        </Card>
      ) : list && list.length > 0 ? (
        <PipelineList list={list} admin={admin} />
      ) : (
        <NoPipelines admin={admin} />
      )}
    </>
  );
}

function Summary({ list }: { list: LogPipeline[] }) {
  const enabled = list.filter((p) => p.enabled).length;
  const processed = list.reduce((n, p) => n + p.stats.processed, 0);
  const dropped = list.reduce((n, p) => n + p.stats.dropped, 0);
  const errors = list.reduce((n, p) => n + p.stats.errors, 0);
  return (
    <div className="flex items-center gap-4 text-xs text-zinc-500" title="Counted since the last restart">
      <span>
        <span className="font-medium text-zinc-200 tabular-nums">{enabled}</span>/{list.length} enabled
      </span>
      <span>
        <span className="font-medium text-zinc-200 tabular-nums">{formatCompact(processed)}</span> processed
      </span>
      <span>
        <span className="font-medium text-zinc-200 tabular-nums">{formatCompact(dropped)}</span> dropped
      </span>
      <span className={clsx(errors > 0 && 'text-rose-300')}>
        <span className={clsx('font-medium tabular-nums', errors > 0 ? 'text-rose-200' : 'text-zinc-200')}>{formatCompact(errors)}</span> errors
      </span>
    </div>
  );
}

function NewPipelineMenu() {
  const items: MenuItem[] = [
    { label: 'Blank pipeline', icon: <FilePlus2 />, href: '/logs/pipelines/new' },
    'divider',
    ...PIPELINE_TEMPLATES.map((t): MenuItem => ({ label: t.title, icon: <t.icon />, href: `/logs/pipelines/new?template=${t.key}` })),
  ];
  return (
    <Menu
      width="w-64"
      header={<div className="px-3 pt-2 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Start from</div>}
      items={items}
      trigger={({ toggle }) => (
        <Button variant="primary" size="sm" icon={<Plus />} onClick={toggle}>
          New pipeline <ChevronDown className="-mr-1 size-3.5 opacity-70" />
        </Button>
      )}
    />
  );
}

function NoPipelines({ admin }: { admin: boolean }) {
  return (
    <Card>
      <EmptyState
        icon={<Workflow />}
        title="No pipelines yet"
        description={
          admin
            ? 'Logs are stored as they arrive. Add a pipeline to parse raw lines into attributes, normalize statuses and services, mask secrets or drop noise. Start from a template:'
            : 'Logs are stored as they arrive. An admin can add pipelines to parse, enrich, redact or drop logs.'
        }
      />
      {admin && (
        <div className="grid gap-3 px-6 pb-8 sm:grid-cols-2 xl:grid-cols-3">
          {PIPELINE_TEMPLATES.map((t) => (
            <TemplateCard key={t.key} template={t} />
          ))}
          <Link
            to="/logs/pipelines/new"
            className="flex items-center gap-3 rounded-lg border border-dashed border-zinc-700 p-4 text-[13px] text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-200"
          >
            <FilePlus2 className="size-4" /> Start from scratch
          </Link>
        </div>
      )}
    </Card>
  );
}

function TemplateCard({ template: t }: { template: (typeof PIPELINE_TEMPLATES)[number] }) {
  return (
    <Link
      to={`/logs/pipelines/new?template=${t.key}`}
      className="group flex gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-accent-300">
        <t.icon className="size-4" />
      </div>
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-zinc-100">{t.title}</div>
        <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{t.description}</p>
      </div>
    </Link>
  );
}

interface DragState {
  id: string;
  over: string | null;
  after: boolean;
}

function PipelineList({ list, admin }: { list: LogPipeline[]; admin: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [drag, setDrag] = useState<DragState | null>(null);

  const reorder = useMutation({
    mutationFn: (ids: string[]) => logsApi.reorderPipelines(ids),
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: KEY, exact: true });
      const previous = qc.getQueryData<LogPipeline[]>(KEY);
      if (previous) {
        const byId = new Map(previous.map((p) => [p.id, p]));
        qc.setQueryData<LogPipeline[]>(
          KEY,
          ids.flatMap((id, position) => {
            const p = byId.get(id);
            return p ? [{ ...p, position }] : [];
          }),
        );
      }
      return { previous };
    },
    onError: (err, _ids, context) => {
      if (context?.previous) qc.setQueryData(KEY, context.previous);
      toast.error(errorMessage(err));
    },
    onSuccess: (updated) => qc.setQueryData(KEY, updated),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => logsApi.updatePipeline(id, { enabled }),
    onMutate: async ({ id, enabled }) => {
      await qc.cancelQueries({ queryKey: KEY, exact: true });
      qc.setQueryData<LogPipeline[]>(KEY, (old) => old?.map((p) => (p.id === id ? { ...p, enabled } : p)));
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
  });

  const duplicate = useMutation({
    mutationFn: (p: LogPipeline) => logsApi.createPipeline({ name: `${p.name} (copy)`.slice(0, 200), filter: p.filter, enabled: false, processors: p.processors }),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: KEY });
      toast.success('Pipeline duplicated (disabled)');
      navigate(`/logs/pipelines/${created.id}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: (p: LogPipeline) => logsApi.deletePipeline(p.id),
    onSuccess: (_data, p) => {
      qc.setQueryData<LogPipeline[]>(KEY, (old) => old?.filter((x) => x.id !== p.id));
      void qc.invalidateQueries({ queryKey: KEY });
      toast.success(`Deleted “${p.name}”`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const ids = list.map((p) => p.id);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length || from === to) return;
    const next = [...ids];
    const [id] = next.splice(from, 1);
    next.splice(to, 0, id!);
    reorder.mutate(next);
  };

  const drop = () => {
    if (!drag?.over || drag.over === drag.id) return setDrag(null);
    const rest = ids.filter((id) => id !== drag.id);
    const at = rest.indexOf(drag.over) + (drag.after ? 1 : 0);
    const next = [...rest.slice(0, at), drag.id, ...rest.slice(at)];
    setDrag(null);
    if (next.some((id, i) => id !== ids[i])) reorder.mutate(next);
  };

  const askDelete = async (p: LogPipeline) => {
    const ok = await confirmDialog({
      title: `Delete “${p.name}”?`,
      message: `Its ${p.processors.length} processor${p.processors.length === 1 ? '' : 's'} will stop running immediately. Logs that were already stored are not changed.`,
      confirmLabel: 'Delete pipeline',
      danger: true,
    });
    if (ok) remove.mutate(p);
  };

  return (
    <Card>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-t-xl border-b border-zinc-800 bg-zinc-900/60 px-4 py-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <span className={clsx(admin ? 'pl-[6.5rem]' : 'pl-[4.75rem]')}>Pipeline</span>
        <span className="flex items-center gap-3">
          <span className="hidden w-[15.5rem] justify-between md:flex" title="Counted since the last restart">
            <span className="w-20 text-right">Processed</span>
            <span className="w-16 text-right">Dropped</span>
            <span className="w-16 text-right">Errors</span>
          </span>
          <span className={admin ? 'w-[4.75rem]' : 'w-6'} />
        </span>
      </div>
      <ol>
        {list.map((p, i) => (
          <PipelineRow
            key={p.id}
            pipeline={p}
            index={i}
            count={list.length}
            admin={admin}
            busy={reorder.isPending}
            drag={drag}
            onToggle={(enabled) => toggle.mutate({ id: p.id, enabled })}
            onMove={(to) => move(i, to)}
            onDuplicate={() => duplicate.mutate(p)}
            onDelete={() => void askDelete(p)}
            onDragStart={() => setDrag({ id: p.id, over: null, after: false })}
            onDragOver={(after) => setDrag((d) => (d && (d.over !== p.id || d.after !== after) ? { ...d, over: p.id, after } : d))}
            onDrop={drop}
            onDragEnd={() => setDrag(null)}
          />
        ))}
      </ol>
    </Card>
  );
}

function PipelineRow({
  pipeline: p,
  index,
  count,
  admin,
  busy,
  drag,
  onToggle,
  onMove,
  onDuplicate,
  onDelete,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  pipeline: LogPipeline;
  index: number;
  count: number;
  admin: boolean;
  busy: boolean;
  drag: DragState | null;
  onToggle: (enabled: boolean) => void;
  onMove: (to: number) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onDragStart: () => void;
  onDragOver: (after: boolean) => void;
  onDrop: () => void;
  onDragEnd: () => void;
}) {
  const href = `/logs/pipelines/${p.id}`;
  const dragging = drag?.id === p.id;
  const target = drag && drag.over === p.id && !dragging;
  const stats = p.stats;
  const active = p.processors.filter((x) => x.enabled !== false);

  const handleDragOver = (e: DragEvent<HTMLLIElement>) => {
    if (!drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    onDragOver(e.clientY > r.top + r.height / 2);
  };

  return (
    <li
      data-pipeline-row={p.id}
      onDragOver={handleDragOver}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
      className={clsx(
        'group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b border-zinc-800/70 px-4 py-3 transition-colors last:border-b-0 hover:bg-zinc-900/50',
        dragging && 'opacity-40',
        target && (drag.after ? 'shadow-[inset_0_-2px_0_0_var(--color-accent-500)]' : 'shadow-[inset_0_2px_0_0_var(--color-accent-500)]'),
        !p.enabled && 'bg-zinc-950/40',
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {admin && (
          <span
            draggable={!busy}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', p.id);
              const row = e.currentTarget.closest('li');
              if (row) e.dataTransfer.setDragImage(row, 24, 20);
              onDragStart();
            }}
            onDragEnd={onDragEnd}
            title="Drag to reorder"
            className="mt-0.5 flex h-6 w-4 shrink-0 cursor-grab items-center justify-center text-zinc-600 hover:text-zinc-300 active:cursor-grabbing"
          >
            <GripVertical className="size-4" />
          </span>
        )}
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-[11px] font-medium text-zinc-400 tabular-nums">
          {index + 1}
        </span>
        <span className="mt-1 flex shrink-0" title={p.enabled ? 'Enabled' : 'Disabled'}>
          <Toggle size="sm" checked={p.enabled} onChange={onToggle} disabled={!admin} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <Link to={href} className={clsx('truncate text-[13px] font-medium hover:underline', p.enabled ? 'text-zinc-100' : 'text-zinc-400')}>
              {p.name}
            </Link>
            {!p.enabled && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Disabled</span>}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-zinc-500">
              Filter
              {p.filter.trim() ? (
                <code className="truncate rounded bg-zinc-900 px-1.5 py-px font-mono text-[11px] text-zinc-300" title={p.filter}>
                  {p.filter}
                </code>
              ) : (
                <span className="text-zinc-400">all logs</span>
              )}
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-1">
              {p.processors.length === 0 ? (
                <span className="text-zinc-600">No processors</span>
              ) : (
                <>
                  {p.processors.slice(0, MAX_BADGES).map((x, i) => {
                    const Icon = PROCESSOR_INFO[x.type].icon;
                    return (
                      <span
                        key={i}
                        title={x.name || LOG_PROCESSOR_LABELS[x.type]}
                        className={clsx(
                          'inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900/80 px-1.5 py-px text-[11px]',
                          x.enabled === false ? 'text-zinc-600 line-through' : 'text-zinc-300',
                        )}
                      >
                        <Icon className="size-3 text-zinc-500" />
                        {LOG_PROCESSOR_LABELS[x.type]}
                      </span>
                    );
                  })}
                  {p.processors.length > MAX_BADGES && <span className="text-[11px] text-zinc-500">+{p.processors.length - MAX_BADGES} more</span>}
                  {active.length < p.processors.length && <span className="text-[11px] text-zinc-600">({p.processors.length - active.length} disabled)</span>}
                </>
              )}
            </span>
          </div>
          {stats.errors > 0 && stats.lastError && (
            <div className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11px] text-rose-300/90" title={stats.lastError}>
              <TriangleAlert className="size-3 shrink-0" />
              <span className="truncate">Last error: {stats.lastError}</span>
            </div>
          )}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="hidden w-[15.5rem] justify-between text-xs tabular-nums md:flex">
          <span className="w-20 text-right text-zinc-300" title={`${pluralize(stats.processed, 'log')} matched this pipeline`}>
            {formatCompact(stats.processed)}
          </span>
          <span className={clsx('w-16 text-right', stats.dropped ? 'text-amber-300' : 'text-zinc-600')} title={`${pluralize(stats.dropped, 'log')} dropped`}>
            {formatCompact(stats.dropped)}
          </span>
          <span className={clsx('w-16 text-right', stats.errors ? 'text-rose-300' : 'text-zinc-600')} title={stats.lastError ?? `${formatNumber(stats.errors)} processor errors`}>
            {formatCompact(stats.errors)}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          {admin && (
            <>
              <IconButton
                label="Move up"
                size="sm"
                disabled={index === 0 || busy}
                onClick={() => onMove(index - 1)}
                className={clsx('opacity-0 group-hover:opacity-100 focus-visible:opacity-100', index === 0 && 'invisible')}
              >
                <ArrowUp />
              </IconButton>
              <IconButton
                label="Move down"
                size="sm"
                disabled={index === count - 1 || busy}
                onClick={() => onMove(index + 1)}
                className={clsx('opacity-0 group-hover:opacity-100 focus-visible:opacity-100', index === count - 1 && 'invisible')}
              >
                <ArrowDown />
              </IconButton>
            </>
          )}
          <Menu
            width="w-44"
            items={[
              { label: admin ? 'Edit' : 'View', icon: <Pencil />, href },
              ...(admin
                ? ([
                    { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
                    'divider',
                    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete },
                  ] satisfies MenuItem[])
                : []),
            ]}
            trigger={({ toggle }) => (
              <IconButton label="Pipeline actions" size="sm" onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      </div>
    </li>
  );
}
