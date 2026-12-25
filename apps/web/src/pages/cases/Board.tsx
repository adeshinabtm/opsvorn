import clsx from 'clsx';
import { Check, GripVertical, MessageSquare, MoreHorizontal } from 'lucide-react';
import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import { CATEGORY_META, firstStatusOf, STATUS_CATEGORIES, ticketStatusLabel, type CaseListItem, type CaseStatusDef, type StatusCategory, type StatusColor } from '@shared/cases';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Menu, type MenuItem } from '../../components/overlay';
import { Avatar } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { casesApi, useCaseProjects, useCases } from './api';
import { caseHref, CasesHeader, PriorityChip, SlaBadge, STATUS_DOT, TicketGlyph } from './common';
import { CaseFilterBar, ScopeTabs, useCaseFilterState, ViewsMenu } from './filters';

const DONE_LIMIT = 20;
const CATEGORY_COLOR: Record<StatusCategory, StatusColor> = { open: 'slate', active: 'sky', done: 'emerald' };

interface Column {
  key: string;
  name: string;
  color: StatusColor;
  category: StatusCategory;
}

function CaseCard({ c, moves, onMove, draggable }: { c: CaseListItem; moves: Column[]; onMove: (col: Column) => void; draggable: boolean }) {
  const items: MenuItem[] = moves.map((m) => ({
    label: m.name,
    icon: m.key === c.status || (m.key === c.category && !moves.some((x) => x.key === c.status)) ? <Check /> : <span className={clsx('ml-1 size-1.5 rounded-full', STATUS_DOT[m.color])} />,
    onClick: () => onMove(m),
  }));
  return (
    <div
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/x-opsvorn-case', c.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      className={clsx(
        'group relative flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900 p-3 shadow-sm shadow-black/30 transition-colors hover:border-zinc-700',
        draggable && 'cursor-grab active:cursor-grabbing',
        c.sla.overall === 'breached' && 'border-l-2 border-l-rose-500/70',
      )}
    >
      <div className="flex items-center gap-2">
        {draggable && <GripVertical className="-ml-1 size-3.5 shrink-0 text-zinc-700 group-hover:text-zinc-500" aria-hidden />}
        <span className="tabular font-mono text-[11px] text-zinc-500">{c.key}</span>
        <PriorityChip priority={c.priority} className="ml-auto" />
        {draggable && moves.length > 1 && (
          <Menu
            align="right"
            width="w-48"
            header={<div className="px-2 pt-1 pb-1.5 text-[11px] font-medium text-zinc-500">Move to</div>}
            items={items}
            trigger={({ toggle }) => (
              <button type="button" aria-label={`Move ${c.key}`} onClick={toggle} className="-mr-1 cursor-pointer rounded p-0.5 text-zinc-600 hover:bg-zinc-800 hover:text-zinc-200">
                <MoreHorizontal className="size-4" />
              </button>
            )}
          />
        )}
      </div>
      <Link to={caseHref(c)} className="line-clamp-2 text-[13px] leading-snug font-medium text-zinc-100 hover:underline" draggable={false}>
        {c.title}
      </Link>
      {c.labels.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {c.labels.slice(0, 3).map((l) => (
            <span key={l} className="rounded bg-zinc-800/80 px-1.5 py-px text-[10.5px] text-zinc-400">
              {l}
            </span>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 text-[11px] text-zinc-500">
        {c.assignee ? <Avatar name={c.assignee.name} size="xs" /> : <span className="inline-flex size-5 items-center justify-center rounded-full border border-dashed border-zinc-700" title="Unassigned" />}
        {c.category !== 'done' && <SlaBadge sla={c.sla} compact />}
        <span className="ml-auto inline-flex items-center gap-2">
          {c.tickets.map((t) => (
            <span key={`${t.kind}-${t.key}`} className="inline-flex items-center gap-1 font-mono" title={t.status ? `${t.key}: ${ticketStatusLabel(t.kind, t.status)}` : t.key}>
              <TicketGlyph kind={t.kind} className="size-4 text-[8px]" />
            </span>
          ))}
          {c.comments > 0 && (
            <span className="inline-flex items-center gap-0.5" title={pluralize(c.comments, 'comment')}>
              <MessageSquare className="size-3" />
              {c.comments}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

export default function CaseBoard() {
  useDocumentTitle('Case board');
  const canAct = useCan('responder');
  const state = useCaseFilterState('board');
  const { filters } = state;
  const projects = useCaseProjects();
  const project = (projects.data ?? []).find((p) => filters.projectId && (p.key === filters.projectId.toUpperCase() || p.id === filters.projectId));

  const openQuery = useCases({ ...filters, categories: ['open', 'active'], sort: filters.sort ?? 'priority' }, { limit: 500, offset: 0 });
  const doneQuery = useCases({ ...filters, categories: ['done'], sort: 'updated' }, { limit: DONE_LIMIT, offset: 0 });
  const [pending, setPending] = useState<Record<string, string>>({});
  const [over, setOver] = useState<string | null>(null);

  // Optimistic moves last until fresh data arrives.
  useEffect(() => setPending({}), [openQuery.data, doneQuery.data]);

  const statusesOf = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.statuses])), [projects.data]);
  const columns: Column[] = project
    ? project.statuses.map((s) => ({ key: s.key, name: s.name, color: s.color, category: s.category }))
    : STATUS_CATEGORIES.map((c) => ({ key: c, name: CATEGORY_META[c].label, color: CATEGORY_COLOR[c], category: c }));

  const move = useAction((v: { c: CaseListItem; status: string }) => casesApi.update(v.c.id, { status: v.status }), {
    invalidate: ['cases'],
    success: (d) => `${d.key} moved to ${d.statusName}`,
    onError: () => setPending({}),
  });

  const columnOf = (c: CaseListItem) => {
    const status = pending[c.id] ?? c.status;
    if (project) return status;
    const def = (statusesOf.get(c.projectId) ?? []).find((s: CaseStatusDef) => s.key === status);
    return def?.category ?? c.category;
  };

  const doMove = (c: CaseListItem, col: Column) => {
    const statuses = statusesOf.get(c.projectId) ?? [];
    const target = project ? col.key : c.category === col.category ? null : firstStatusOf(statuses, col.category).key;
    if (!target || target === c.status) return;
    setPending((p) => ({ ...p, [c.id]: target }));
    move.mutate({ c, status: target });
  };

  const all = [...(openQuery.data?.items ?? []), ...(doneQuery.data?.items ?? [])];
  const byColumn = new Map<string, CaseListItem[]>(columns.map((col) => [col.key, []]));
  for (const c of all) byColumn.get(columnOf(c))?.push(c);

  const onDrop = (e: DragEvent, col: Column) => {
    e.preventDefault();
    setOver(null);
    const id = e.dataTransfer.getData('text/x-opsvorn-case');
    const c = all.find((x) => x.id === id);
    if (c) doMove(c, col);
  };

  const loading = openQuery.isLoading || doneQuery.isLoading;
  const error = (openQuery.error && !openQuery.data) || (doneQuery.error && !doneQuery.data);
  const doneTotal = doneQuery.data?.total ?? 0;
  const lastDone = [...columns].reverse().find((c) => c.category === 'done')?.key;

  return (
    <>
      <CasesHeader
        description={project ? `${project.name}: drag a card to change its status.` : 'Every project by category. Pick a project to see its own statuses as columns.'}
        defaultProjectId={project?.id}
      />
      <ScopeTabs state={state} layout="board" />
      <CaseFilterBar
        state={state}
        layout="board"
        right={
          <>
            <span className="text-xs text-zinc-500">{openQuery.data ? `${pluralize(openQuery.data.total, 'open case')}` : ''}</span>
            <ViewsMenu filters={filters} layout="board" />
          </>
        }
      />
      {loading ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={openQuery.error ?? doneQuery.error} onRetry={() => void Promise.all([openQuery.refetch(), doneQuery.refetch()])} />
      ) : !all.length && !state.active && state.scope === 'open' ? (
        <EmptyState title="The board is empty" description="New cases land in the first column. Open one with “New case”, or let a project rule open them from alerts." />
      ) : (
        <div className="-mx-1 flex gap-3 overflow-x-auto px-1 pb-4">
          {columns.map((col) => {
            const cards = byColumn.get(col.key) ?? [];
            const isDone = col.category === 'done';
            return (
              <section
                key={col.key}
                aria-label={col.name}
                onDragOver={(e) => {
                  if (!canAct) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (over !== col.key) setOver(col.key);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null);
                }}
                onDrop={(e) => onDrop(e, col)}
                className={clsx(
                  'flex max-w-96 min-w-64 flex-1 flex-col rounded-xl border bg-zinc-950/40 transition-colors',
                  over === col.key ? 'border-accent-500/60 bg-accent-500/5' : 'border-zinc-800/80',
                )}
              >
                <header className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2.5">
                  <span className={clsx('size-2 rounded-full', STATUS_DOT[col.color])} />
                  <h2 className="text-[13px] font-semibold text-zinc-200">{col.name}</h2>
                  <span className="tabular rounded-full bg-zinc-800 px-1.5 py-px text-[10.5px] text-zinc-400">
                    {isDone && !project ? doneTotal : cards.length}
                  </span>
                  {project && <span className="ml-auto text-[10.5px] tracking-wide text-zinc-600 uppercase">{CATEGORY_META[col.category].label}</span>}
                </header>
                <div className="flex min-h-32 flex-col gap-2 p-2">
                  {cards.map((c) => (
                    <CaseCard key={c.id} c={c} moves={columns} onMove={(m) => doMove(c, m)} draggable={canAct} />
                  ))}
                  {!cards.length && <div className="flex flex-1 items-center justify-center py-6 text-xs text-zinc-600">{canAct ? 'Drop a case here' : 'Empty'}</div>}
                  {col.key === lastDone && doneTotal > DONE_LIMIT && (
                    <Link to={`/cases?${new URLSearchParams({ ...(filters.projectId ? { project: filters.projectId } : {}), category: 'done' }).toString()}`} className="px-1 py-1 text-center text-[11.5px] text-zinc-500 hover:text-zinc-300">
                      Showing the {DONE_LIMIT} most recent of {doneTotal} done
                    </Link>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
