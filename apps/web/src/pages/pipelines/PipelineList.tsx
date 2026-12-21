// Pipelines tab: the ordered ingest pipelines with toggles, reordering and 24-hour volume.
import type { PipelineInfo, PipelinesOverview } from '@shared/pipelines';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, ChevronDown, Copy, FilePlus2, GripVertical, MoreHorizontal, Pencil, Plus, Trash2, Workflow } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Menu, type MenuItem } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatPct } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEYS, pipelinesApi, usePipelineList, useRecentCounts } from './api';
import { Num, PipelinesHeader, pct, PROCESSOR_ICONS, processorLabel, QueryText, SignalBadge, Switch } from './common';
import { PIPELINE_TEMPLATES } from './templates';

const MAX_CHIPS = 5;

export function PipelinesTab() {
  useDocumentTitle('Pipelines · Data pipelines');
  const admin = useCan('admin');
  const list = usePipelineList();
  const counts = useRecentCounts();
  return (
    <>
      <PipelinesHeader tab="pipelines" actions={admin && <NewPipelineMenu />} />
      <p className="mb-4 max-w-4xl text-[13px] leading-relaxed text-zinc-400">
        Pipelines run at the ingest edge, after the sensitive data scanner and before quotas, indexing and forwarding. Each event goes through the enabled pipelines of its signal from top
        to bottom; a dropped event stops there. Parsing and remapping of log content happens later, in{' '}
        <Link to="/logs/pipelines" className="text-accent-300 hover:underline">
          log processing pipelines
        </Link>
        .
      </p>
      {list.isLoading ? (
        <Card>
          <LoadingState label="Loading pipelines…" />
        </Card>
      ) : list.error ? (
        <Card>
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        </Card>
      ) : list.data?.length ? (
        <PipelineRows list={list.data} counts={counts.data} admin={admin} />
      ) : (
        <NoPipelines admin={admin} />
      )}
    </>
  );
}

function NewPipelineMenu() {
  const items: MenuItem[] = [
    { label: 'Blank pipeline', icon: <FilePlus2 />, href: '/pipelines/new' },
    'divider',
    ...PIPELINE_TEMPLATES.map((t): MenuItem => ({ label: t.title, icon: <t.icon />, href: `/pipelines/new?template=${t.key}` })),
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
            ? 'Every event is indexed as it arrives. Add a pipeline to drop noise, sample, deduplicate, throttle, reshape events or turn them into metrics before you pay to store them. Start from a template:'
            : 'Every event is indexed as it arrives. An admin can add pipelines to drop, sample or reshape events before they are stored.'
        }
      />
      {admin && (
        <div className="grid gap-3 px-6 pb-8 sm:grid-cols-2 xl:grid-cols-3">
          {PIPELINE_TEMPLATES.map((t) => (
            <Link
              key={t.key}
              to={`/pipelines/new?template=${t.key}`}
              className="group flex gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
            >
              <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-accent-300">
                <t.icon className="size-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                  {t.title}
                  <SignalBadge signal={t.pipeline.signal} />
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{t.description}</p>
              </div>
            </Link>
          ))}
          <Link
            to="/pipelines/new"
            className="flex items-center gap-3 rounded-lg border border-dashed border-zinc-700 p-4 text-[13px] text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-200"
          >
            <FilePlus2 className="size-4" /> Start from scratch
          </Link>
        </div>
      )}
    </Card>
  );
}

interface DragState {
  id: string;
  over: string | null;
  after: boolean;
}

function PipelineRows({ list, counts, admin }: { list: PipelineInfo[]; counts: PipelinesOverview | undefined; admin: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [drag, setDrag] = useState<DragState | null>(null);

  const reorder = useMutation({
    mutationFn: (ids: string[]) => pipelinesApi.reorder(ids),
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: KEYS.list, exact: true });
      const previous = qc.getQueryData<PipelineInfo[]>(KEYS.list);
      if (previous) {
        const byId = new Map(previous.map((p) => [p.id, p]));
        qc.setQueryData<PipelineInfo[]>(
          KEYS.list,
          ids.flatMap((id, position) => {
            const p = byId.get(id);
            return p ? [{ ...p, position }] : [];
          }),
        );
      }
      return { previous };
    },
    onError: (err, _ids, context) => {
      if (context?.previous) qc.setQueryData(KEYS.list, context.previous);
      toast.error(errorMessage(err));
    },
    onSuccess: (updated) => qc.setQueryData(KEYS.list, updated),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => pipelinesApi.update(id, { enabled }),
    onMutate: async ({ id, enabled }) => {
      await qc.cancelQueries({ queryKey: KEYS.list, exact: true });
      qc.setQueryData<PipelineInfo[]>(KEYS.list, (old) => old?.map((p) => (p.id === id ? { ...p, enabled } : p)));
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: KEYS.list });
      void qc.invalidateQueries({ queryKey: KEYS.pipeline(id) });
    },
  });

  const duplicate = useMutation({
    mutationFn: (p: PipelineInfo) =>
      pipelinesApi.create({
        name: `${p.name} (copy)`.slice(0, 100),
        description: p.description,
        signal: p.signal,
        filter: p.filter,
        enabled: false,
        processors: p.processors.map((x) => ({ ...x, id: '' })),
      }),
    onSuccess: (created) => {
      void qc.invalidateQueries({ queryKey: KEYS.list });
      toast.success('Pipeline duplicated (disabled)');
      navigate(`/pipelines/${created.id}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: (p: PipelineInfo) => pipelinesApi.remove(p.id),
    onSuccess: (_data, p) => {
      qc.setQueryData<PipelineInfo[]>(KEYS.list, (old) => old?.filter((x) => x.id !== p.id));
      void qc.invalidateQueries({ queryKey: KEYS.list });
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

  const askDelete = async (p: PipelineInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${p.name}”?`,
      message: `Its ${p.processors.length} processor${p.processors.length === 1 ? '' : 's'} stop running right away, and its version history is deleted. Stored events are not changed.`,
      confirmLabel: 'Delete pipeline',
      danger: true,
    });
    if (ok) remove.mutate(p);
  };

  return (
    <Card>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-t-xl border-b border-zinc-800 bg-zinc-900/60 px-4 py-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <span className={clsx(admin ? 'pl-[6.25rem]' : 'pl-[4.5rem]')}>Pipeline</span>
        <span className="flex items-center gap-3">
          <span className="hidden w-[17rem] justify-between md:flex" title="Last 24 hours">
            <span className="w-16 text-right">In · 24h</span>
            <span className="w-16 text-right">Dropped</span>
            <span className="w-20 text-right">Reduction</span>
          </span>
          <span className={admin ? 'w-[4.75rem]' : 'w-6'} />
        </span>
      </div>
      <ol>
        {list.map((p, i) => (
          <PipelineRow
            key={p.id}
            pipeline={p}
            counts={counts?.pipelines[p.id]}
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
  counts,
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
  pipeline: PipelineInfo;
  counts: { in: number; out: number; dropped: number } | undefined;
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
  const href = `/pipelines/${p.id}`;
  const dragging = drag?.id === p.id;
  const target = drag && drag.over === p.id && !dragging;
  const active = p.processors.filter((x) => x.enabled);
  const c = counts ?? { in: 0, out: 0, dropped: 0 };

  const handleDragOver = (e: DragEvent<HTMLLIElement>) => {
    if (!drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    onDragOver(e.clientY > r.top + r.height / 2);
  };

  const items: MenuItem[] = [
    { label: admin ? 'Edit' : 'View', icon: <Pencil />, href },
    ...(admin
      ? ([
          { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
          { label: 'Move up', icon: <ArrowUp />, onClick: () => onMove(index - 1), disabled: index === 0 || busy },
          { label: 'Move down', icon: <ArrowDown />, onClick: () => onMove(index + 1), disabled: index === count - 1 || busy },
          'divider',
          { label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete },
        ] satisfies MenuItem[])
      : []),
  ];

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
        <span className="mt-1 flex shrink-0">
          <Switch checked={p.enabled} onChange={onToggle} disabled={!admin} label={`${p.enabled ? 'Disable' : 'Enable'} ${p.name}`} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <Link to={href} className={clsx('truncate text-[13px] font-medium hover:underline', p.enabled ? 'text-zinc-100' : 'text-zinc-400')}>
              {p.name}
            </Link>
            <SignalBadge signal={p.signal} />
            {!p.enabled && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Disabled</span>}
            <span className="shrink-0 text-[11px] text-zinc-600">v{p.version}</span>
          </div>
          {p.description && <p className="mt-0.5 truncate text-xs text-zinc-500">{p.description}</p>}
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-zinc-500">
              Filter <QueryText query={p.filter} signal={p.signal} />
            </span>
            {p.processors.length === 0 ? (
              <span className="text-zinc-600">No processors</span>
            ) : (
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                {active.slice(0, MAX_CHIPS).map((x) => {
                  const Icon = PROCESSOR_ICONS[x.type];
                  return (
                    <span key={x.id} className="flex items-center gap-1 rounded bg-zinc-800/80 px-1.5 py-px text-[11px] text-zinc-300" title={processorLabel(x)}>
                      <Icon className="size-3 text-zinc-500" />
                      <span className="max-w-40 truncate">{processorLabel(x)}</span>
                    </span>
                  );
                })}
                {active.length > MAX_CHIPS && <span className="text-[11px] text-zinc-500">+{active.length - MAX_CHIPS} more</span>}
                {active.length < p.processors.length && <span className="text-[11px] text-zinc-600">{p.processors.length - active.length} off</span>}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <span className="hidden w-[17rem] items-center justify-between text-[13px] md:flex">
          <Num value={c.in} className="w-16 text-right text-zinc-300" />
          <Num value={c.dropped} className={clsx('w-16 text-right', c.dropped ? 'text-amber-200' : undefined)} />
          <span className="w-20 text-right text-xs text-zinc-400 tabular-nums">{c.in ? formatPct(pct(c.dropped, c.in), 1) : '—'}</span>
        </span>
        <div className={clsx('flex items-center justify-end gap-1', admin ? 'w-[4.75rem]' : 'w-6')}>
          {admin && (
            <Link
              to={href}
              aria-label={`Edit ${p.name}`}
              title="Edit"
              className="focus-ring flex size-7 items-center justify-center rounded-md text-zinc-500 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-zinc-800 hover:text-zinc-200 focus-visible:opacity-100"
            >
              <Pencil className="size-3.5" />
            </Link>
          )}
          <Menu
            width="w-44"
            items={items}
            trigger={({ toggle }) => (
              <IconButton label={`Actions for ${p.name}`} size="sm" onClick={toggle}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      </div>
    </li>
  );
}
