import clsx from 'clsx';
import { AlarmClock, ArrowRightLeft, Briefcase, ChevronLeft, ChevronRight, CircleDot, Download, Flag, MessageSquare, Plus, Tag, Timer, Trash2, UserRound } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { BUILTIN_STATUS_KEYS, CASE_PRIORITIES, formatSlaDuration, PRIORITY_META, statusDef, ticketStatusLabel, type CaseListItem, type CasePriority, type CaseStatusDef } from '@shared/cases';
import { EmptyState, ErrorState, LoadingState, BulkBar, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Input, Select } from '../../components/form';
import { Menu, Popover, type MenuItem } from '../../components/overlay';
import { Button, buttonClass } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useUsers } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { casesApi, useCaseAnalytics, useCaseProjects, useCases, type BulkPatch } from './api';
import { caseHref, CasesHeader, Person, PriorityChip, SlaBadge, SourceIcon, StatusChip, TicketGlyph } from './common';
import { CaseFilterBar, ScopeTabs, SORT_OPTIONS, useCaseFilterState, ViewsMenu } from './filters';
import { CreateCaseModal } from './CreateCaseModal';

const PAGE = 50;

/**
 * Labels take whatever room the title leaves. A chip that doesn't fit wraps onto a second line,
 * which is clipped, so chips are shown whole or not at all. The zero-width spacer keeps the first
 * chip off the visible line when there's no room for it.
 */
function Labels({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  return (
    <span title={labels.join(', ')} className="hidden h-[18px] min-w-0 flex-1 flex-wrap content-start items-center gap-x-1 gap-y-2 overflow-hidden lg:flex">
      <span aria-hidden className="h-[18px] w-0" />
      {labels.map((l) => (
        <span key={l} className="rounded bg-zinc-800/80 px-1.5 py-px text-[11px] leading-4 whitespace-nowrap text-zinc-400 ring-1 ring-zinc-700/60 ring-inset">
          {l}
        </span>
      ))}
    </span>
  );
}

function CaseRow({ c, selected, onSelect, selectable }: { c: CaseListItem; selected: boolean; onSelect: (on: boolean) => void; selectable: boolean }) {
  const navigate = useNavigate();
  return (
    <TR onClick={() => navigate(caseHref(c))} selected={selected}>
      {selectable && (
        <TD className="w-8 !pr-0" onClick={(e) => e.stopPropagation()}>
          <Checkbox checked={selected} onChange={onSelect} ariaLabel={`Select ${c.key}`} />
        </TD>
      )}
      <TD className="w-12">
        <PriorityChip priority={c.priority} />
      </TD>
      <TD className="w-full max-w-0 sm:min-w-72">
        <div className="flex items-center gap-2">
          <span className="tabular shrink-0 font-mono text-[11.5px] text-zinc-500">{c.key}</span>
          <Link to={caseHref(c)} onClick={(e) => e.stopPropagation()} className="min-w-0 truncate font-medium text-zinc-100 hover:underline">
            {c.title}
          </Link>
          <SourceIcon source={c.source} className="hidden shrink-0 sm:block" />
          <Labels labels={c.labels} />
        </div>
      </TD>
      <TD className="hidden sm:table-cell">
        <StatusChip name={c.statusName} color={c.statusColor} category={c.category} />
      </TD>
      <TD className="hidden md:table-cell">
        <Person user={c.assignee} className="max-w-40" />
      </TD>
      <TD className="hidden md:table-cell">{c.category === 'done' ? <SlaBadge sla={c.sla} compact /> : <SlaBadge sla={c.sla} />}</TD>
      <TD priority={3} className="hidden xl:table-cell">
        <div className="flex items-center gap-2 text-xs text-zinc-500">
          {c.tickets.map((t) => (
            <a
              key={`${t.kind}-${t.key}`}
              href={t.url ?? undefined}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 font-mono text-[11px] whitespace-nowrap text-zinc-400 hover:text-zinc-100"
              title={t.status ? `${t.key}: ${ticketStatusLabel(t.kind, t.status)}` : t.key}
            >
              <TicketGlyph kind={t.kind} className="size-4 text-[8px]" />
              {t.key}
            </a>
          ))}
          <span className={clsx('inline-flex items-center gap-1', !c.comments && 'text-zinc-700')} title={pluralize(c.comments, 'comment')}>
            <MessageSquare className="size-3.5" />
            {c.comments}
          </span>
        </div>
      </TD>
      <TD className="hidden text-xs whitespace-nowrap text-zinc-500 lg:table-cell">
        <RelativeTime value={c.updatedAt} />
      </TD>
    </TR>
  );
}

/** Status choices valid for every selected case: the built-ins everywhere, plus custom ones when all are in one project. */
function bulkStatuses(items: CaseListItem[], projects: Map<string, CaseStatusDef[]>): CaseStatusDef[] {
  const ids = new Set(items.map((c) => c.projectId));
  if (ids.size === 1) return projects.get([...ids][0]!) ?? [];
  const first = projects.get([...ids][0]!) ?? [];
  return BUILTIN_STATUS_KEYS.map((k) => statusDef(first, k));
}

function BulkActions({ selected, clear }: { selected: CaseListItem[]; clear: () => void }) {
  const isAdmin = useCan('admin');
  const me = useUser();
  const users = useUsers();
  const projects = useCaseProjects();
  const [label, setLabel] = useState('');
  const statusMap = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.statuses])), [projects.data]);
  const bulk = useAction((body: { patch?: BulkPatch; delete?: boolean }) => casesApi.bulk({ ids: selected.map((c) => c.id), ...body }), {
    invalidate: ['cases'],
    onSuccess: (r, v) => {
      if (r.failed.length) toast.error(`${pluralize(r.failed.length, 'case')} not ${v.delete ? 'deleted' : 'updated'}`, { description: r.failed[0]?.error });
      if (r.updated) toast.success(`${v.delete ? 'Deleted' : 'Updated'} ${pluralize(r.updated, 'case')}`);
      clear();
    },
  });
  const patch = (p: BulkPatch) => bulk.mutate({ patch: p });
  const statuses = bulkStatuses(selected, statusMap);

  const statusItems: MenuItem[] = statuses.map((s) => ({ label: s.name, icon: <CircleDot />, onClick: () => patch({ status: s.key }) }));
  const priorityItems: MenuItem[] = CASE_PRIORITIES.map((p) => ({ label: `${p} · ${PRIORITY_META[p].label}`, icon: <Flag />, onClick: () => patch({ priority: p as CasePriority }) }));
  const assigneeItems: MenuItem[] = [
    { label: 'Assign to me', icon: <UserRound />, onClick: () => patch({ assigneeId: me.id }) },
    { label: 'Unassign', onClick: () => patch({ assigneeId: null }) },
    'divider',
    ...(users.data ?? []).filter((u) => u.id !== me.id).slice(0, 20).map((u) => ({ label: u.name, onClick: () => patch({ assigneeId: u.id }) })),
  ];
  const trigger =
    (label: string, icon: ReactNode) =>
    ({ toggle }: { toggle: () => void }) => (
      <Button size="sm" variant="ghost" icon={icon} onClick={toggle}>
        {label}
      </Button>
    );

  return (
    <BulkBar count={selected.length} onClear={clear}>
      <Menu align="left" items={statusItems} trigger={trigger('Status', <ArrowRightLeft />)} />
      <Menu align="left" items={priorityItems} trigger={trigger('Priority', <Flag />)} />
      <Menu align="left" items={assigneeItems} trigger={trigger('Assignee', <UserRound />)} />
      <Popover
        align="left"
        width="w-64"
        trigger={({ toggle }) => (
          <Button size="sm" variant="ghost" icon={<Tag />} onClick={toggle}>
            Label
          </Button>
        )}
      >
        {(close) => (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!label.trim()) return;
              patch({ addLabels: [label.trim()] });
              setLabel('');
              close();
            }}
          >
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Add a label" autoFocus inputSize="sm" />
            <Button size="sm" type="submit" disabled={!label.trim()}>
              Add
            </Button>
          </form>
        )}
      </Popover>
      {isAdmin && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash2 />}
          className="text-rose-300"
          onClick={async () => {
            const ok = await confirmDialog({
              title: `Delete ${pluralize(selected.length, 'case')}?`,
              message: 'Comments, links, attachments and history go too. Linked Jira or ServiceNow tickets are left alone.',
              confirmLabel: 'Delete',
              danger: true,
            });
            if (ok) bulk.mutate({ delete: true });
          }}
        >
          Delete
        </Button>
      )}
    </BulkBar>
  );
}

export default function CaseList() {
  useDocumentTitle('Cases');
  const canAct = useCan('responder');
  const isAdmin = useCan('admin');
  const state = useCaseFilterState('list');
  const { filters } = state;
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
  }, [filterKey]);

  const list = useCases(filters, { limit: PAGE, offset });
  const projects = useCaseProjects();
  const analytics = useCaseAnalytics({ days: 30 });
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const noProjects = projects.isSuccess && !projects.data.some((p) => !p.archived);

  const sums = (projects.data ?? []).reduce((acc, p) => ({ open: acc.open + p.counts.open, active: acc.active + p.counts.active, breached: acc.breached + p.counts.breached }), {
    open: 0,
    active: 0,
    breached: 0,
  });
  const mttr = analytics.data?.mttr.overallMs;
  const selectedItems = items.filter((c) => selected.has(c.id));
  const allSelected = items.length > 0 && items.every((c) => selected.has(c.id));
  const toggleAll = (on: boolean) => setSelected(on ? new Set(items.map((c) => c.id)) : new Set());

  return (
    <>
      <CasesHeader
        description="Investigations, fixes and follow-ups with owners, SLAs and two-way Jira and ServiceNow sync."
        actions={
          <a href={casesApi.exportUrl(filters)} download className={buttonClass('ghost', 'md')} title="Download the filtered cases as CSV">
            <Download className="size-4" /> Export
          </a>
        }
      />

      {noProjects ? (
        <EmptyState
          icon={<Briefcase />}
          title="Set up your first project"
          description="Cases live in projects like OPS or SEC. Each has its own statuses, SLA targets, automation rules and ticket sync."
          action={
            isAdmin ? (
              <Link to="/cases/settings" className={buttonClass('primary')}>
                <Plus className="size-4" /> Create a project
              </Link>
            ) : (
              <span className="text-xs text-zinc-500">Ask an admin to create one.</span>
            )
          }
        />
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="To do" value={projects.data ? sums.open : '—'} icon={<CircleDot />} tone={sums.open ? 'sky' : 'neutral'} sub="waiting for a first response" />
            <Stat label="In progress" value={projects.data ? sums.active : '—'} icon={<Timer />} tone={sums.active ? 'accent' : 'neutral'} sub="being worked on" />
            <Stat
              label="SLA breached"
              value={projects.data ? sums.breached : '—'}
              icon={<AlarmClock />}
              tone={sums.breached ? 'rose' : 'emerald'}
              sub={sums.breached ? 'open cases past a target' : 'every open case on time'}
              to={sums.breached ? '/cases?sla=breached' : undefined}
            />
            <Stat
              label="MTTR · 30d"
              value={mttr != null ? formatSlaDuration(mttr) : '—'}
              icon={<Briefcase />}
              sub={analytics.data ? `median, ${pluralize(analytics.data.totals.closed, 'case')} closed` : 'median time to close'}
              to="/cases/analytics"
            />
          </div>

          <ScopeTabs state={state} layout="list" />
          <CaseFilterBar
            state={state}
            layout="list"
            right={
              <>
                <span className="text-xs text-zinc-500">{list.data ? pluralize(total, 'case') : ''}</span>
                <ViewsMenu filters={filters} layout="list" />
                <Select
                  value={filters.sort ?? 'updated'}
                  onChange={(e) => state.setParam('sort', e.target.value === 'updated' ? undefined : e.target.value)}
                  options={SORT_OPTIONS}
                  className="w-40"
                  inputSize="sm"
                  aria-label="Sort"
                />
              </>
            }
          />

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 shadow-sm shadow-black/20">
            {list.isLoading ? (
              <LoadingState />
            ) : list.error && !list.data ? (
              <ErrorState error={list.error} onRetry={() => void list.refetch()} />
            ) : items.length === 0 ? (
              state.active ? (
                <EmptyState compact title="No cases match your filters" description="Try a different search, project, priority or assignee." />
              ) : state.scope === 'mine' ? (
                <EmptyState compact icon={<UserRound />} title="Nothing assigned to you" description="Cases you own show up here until they're done." />
              ) : state.scope === 'watching' ? (
                <EmptyState compact title="You're not watching any open cases" description="You watch cases you open, are assigned or are mentioned in." />
              ) : (
                <EmptyState
                  icon={<Briefcase />}
                  title={state.scope === 'open' ? 'No open cases' : 'Nothing here'}
                  description="Open a case for work that outlives an alert, or let a project rule open them from alerts automatically."
                  action={
                    canAct && (
                      <Button icon={<Plus />} onClick={() => setCreating(true)}>
                        New case
                      </Button>
                    )
                  }
                />
              )
            ) : (
              <div className={clsx('transition-opacity', list.isFetching && list.isPlaceholderData && 'opacity-60')}>
                <Table>
                  <THead>
                    {canAct && (
                      <TH className="w-8 !pr-0">
                        <Checkbox checked={allSelected} indeterminate={!allSelected && selected.size > 0} onChange={toggleAll} ariaLabel="Select all" />
                      </TH>
                    )}
                    <TH>Pri</TH>
                    <TH>Case</TH>
                    <TH className="hidden sm:table-cell">Status</TH>
                    <TH className="hidden md:table-cell">Assignee</TH>
                    <TH className="hidden md:table-cell">SLA</TH>
                    <TH priority={3} className="hidden xl:table-cell">Sync</TH>
                    <TH className="hidden lg:table-cell">Updated</TH>
                  </THead>
                  <tbody>
                    {items.map((c) => (
                      <CaseRow
                        key={c.id}
                        c={c}
                        selectable={canAct}
                        selected={selected.has(c.id)}
                        onSelect={(on) =>
                          setSelected((cur) => {
                            const next = new Set(cur);
                            if (on) next.add(c.id);
                            else next.delete(c.id);
                            return next;
                          })
                        }
                      />
                    ))}
                  </tbody>
                </Table>
                {total > PAGE && (
                  <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
                    <span className="tabular">
                      {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
                    </span>
                    <div className="flex gap-1">
                      <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE))}>
                        Previous
                      </Button>
                      <Button size="xs" variant="ghost" disabled={offset + PAGE >= total} onClick={() => setOffset((o) => o + PAGE)}>
                        Next <ChevronRight className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          {canAct && <BulkActions selected={selectedItems} clear={() => setSelected(new Set())} />}
        </>
      )}
      <CreateCaseModal open={creating} onClose={() => setCreating(false)} defaultProjectId={filters.projectId} />
    </>
  );
}
