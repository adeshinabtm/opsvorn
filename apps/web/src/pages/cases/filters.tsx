import clsx from 'clsx';
import { Bookmark, BookmarkPlus, Globe, LayoutGrid, List as ListIcon, Lock, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import {
  CASE_PRIORITIES,
  CASE_SOURCE_KINDS,
  PRIORITY_META,
  STATUS_CATEGORIES,
  type CaseFilters,
  type CasePriority,
  type CaseSort,
  type CaseSourceKind,
  type CaseView,
  type StatusCategory,
} from '@shared/cases';
import { Field, Input, SearchInput, Select, Toggle } from '../../components/form';
import { Modal, Popover } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDebounced, useUsers } from '../../lib/hooks';
import { casesApi, useCaseFacets, useCaseProjects, useCaseViews } from './api';
import { sourceText } from './common';

export type CaseLayout = 'list' | 'board';
export type Scope = 'open' | 'mine' | 'watching' | 'unassigned' | 'done' | 'all';

const OPEN_CATEGORIES: StatusCategory[] = ['open', 'active'];
const LIST_KEYS = ['project', 'status', 'category', 'priority', 'assignee', 'team', 'label', 'sla', 'source', 'watching', 'sort', 'q'] as const;

export const SORT_OPTIONS: Array<{ value: CaseSort; label: string }> = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'created', label: 'Newest' },
  { value: 'priority', label: 'Priority' },
  { value: 'sla', label: 'SLA due soonest' },
  { value: 'due', label: 'Due date' },
];

const split = (v: string | null) => (v ? v.split(',').filter(Boolean) : undefined);

/**
 * URL parameters → filters. A missing `category` means open work (to do and in progress) on the
 * list; `category=all` lifts it. The board always shows every category as columns.
 */
export function filtersFromParams(p: URLSearchParams, layout: CaseLayout): CaseFilters {
  const cat = p.get('category');
  const categories = layout === 'board' || cat === 'all' ? undefined : cat ? (split(cat) as StatusCategory[]) : OPEN_CATEGORIES;
  const f: CaseFilters = {
    q: p.get('q') || undefined,
    projectId: p.get('project') || undefined,
    statuses: split(p.get('status')),
    categories,
    priorities: split(p.get('priority')) as CasePriority[] | undefined,
    assignees: split(p.get('assignee')),
    teams: split(p.get('team')),
    labels: split(p.get('label')),
    sla: (p.get('sla') as CaseFilters['sla']) || undefined,
    sources: split(p.get('source')) as CaseSourceKind[] | undefined,
    watching: p.get('watching') === '1' || undefined,
    sort: (p.get('sort') as CaseSort) || undefined,
  };
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as CaseFilters;
}

/** Filters → URL parameters (the inverse of filtersFromParams for the list). */
export function paramsFromFilters(f: CaseFilters): URLSearchParams {
  const p = new URLSearchParams();
  const set = (k: string, v: string | undefined) => v && p.set(k, v);
  set('q', f.q);
  set('project', f.projectId);
  set('status', f.statuses?.join(','));
  const cats = f.categories ?? [];
  const isDefault = cats.length === 2 && OPEN_CATEGORIES.every((c) => cats.includes(c));
  if (!cats.length) p.set('category', 'all');
  else if (!isDefault) p.set('category', cats.join(','));
  set('priority', f.priorities?.join(','));
  set('assignee', f.assignees?.join(','));
  set('team', f.teams?.join(','));
  set('label', f.labels?.join(','));
  set('sla', f.sla);
  set('source', f.sources?.join(','));
  if (f.watching) p.set('watching', '1');
  set('sort', f.sort && f.sort !== 'updated' ? f.sort : undefined);
  return p;
}

const SCOPES: Record<Scope, { category?: string; assignee?: string; watching?: string }> = {
  open: {},
  mine: { assignee: 'me' },
  watching: { watching: '1' },
  unassigned: { assignee: 'none' },
  done: { category: 'done' },
  all: { category: 'all' },
};

export function useCaseFilterState(layout: CaseLayout) {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDebounced(search.trim(), 300);

  useEffect(() => {
    if ((params.get('q') ?? '') === q) return;
    const next = new URLSearchParams(params);
    if (q) next.set('q', q);
    else next.delete('q');
    setParams(next, { replace: true });
  }, [q]);

  const setMany = (values: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(values)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };
  const setParam = (key: string, value: string | undefined) => setMany({ [key]: value });

  const filters = useMemo(() => filtersFromParams(params, layout), [params, layout]);
  const scope = (Object.keys(SCOPES) as Scope[]).find((s) => {
    const want = SCOPES[s];
    if (layout === 'board' && (s === 'done' || s === 'all')) return false;
    return (
      (layout === 'board' || (params.get('category') ?? undefined) === want.category) &&
      (params.get('assignee') ?? undefined) === want.assignee &&
      (params.get('watching') ?? undefined) === want.watching
    );
  });
  const setScope = (s: Scope) => setMany({ category: undefined, assignee: undefined, watching: undefined, ...SCOPES[s] });

  const active = LIST_KEYS.some((k) => k !== 'sort' && k !== 'category' && k !== 'assignee' && k !== 'watching' && params.get(k));
  const clear = () => {
    setSearch('');
    const next = new URLSearchParams();
    for (const k of ['category', 'assignee', 'watching', 'sort']) {
      const v = params.get(k);
      if (v) next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  return { params, filters, search, setSearch, setParam, setMany, scope, setScope, active, clear };
}

export type CaseFilterState = ReturnType<typeof useCaseFilterState>;

function FilterChip({ children, onClear }: { children: ReactNode; onClear: () => void }) {
  return (
    <Badge tone="accent" className="gap-1.5">
      {children}
      <button type="button" className="cursor-pointer text-accent-200 hover:text-zinc-50" onClick={onClear} aria-label="Clear filter">
        <X className="size-3" />
      </button>
    </Badge>
  );
}

/** Search and the filter selects shared by the list and the board. */
export function CaseFilterBar({ state, layout, right }: { state: CaseFilterState; layout: CaseLayout; right?: ReactNode }) {
  const { params, setParam, setMany, search, setSearch, active, clear, scope } = state;
  const projects = useCaseProjects();
  const users = useUsers();
  const facets = useCaseFacets();
  const project = params.get('project') ?? '';
  const status = params.get('status') ?? '';
  const priority = params.get('priority') ?? '';
  const assignee = params.get('assignee') ?? '';
  const label = params.get('label') ?? '';
  const team = params.get('team') ?? '';
  const sla = params.get('sla') ?? '';
  const source = params.get('source') ?? '';
  const category = params.get('category') ?? '';
  const selected = (projects.data ?? []).find((p) => p.key === project.toUpperCase() || p.id === project);
  const teams = facets.data?.teams ?? [];
  const labels = facets.data?.labels ?? [];

  const withCurrent = (opts: Array<{ value: string; label: string }>, v: string, text: (v: string) => string) =>
    v && !opts.some((o) => o.value === v) ? [...opts, { value: v, label: text(v) }] : opts;

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <SearchInput value={search} onChange={setSearch} placeholder="Search title, description or OPS-12" className="w-full sm:w-64" />
      <Select
        value={project}
        onChange={(e) => setMany({ project: e.target.value, status: undefined })}
        placeholder="All projects"
        options={withCurrent(
          (projects.data ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` })),
          project,
          (v) => v,
        )}
        className="w-44"
        aria-label="Project"
      />
      {selected && layout === 'list' && (
        <Select
          value={status}
          onChange={(e) => setParam('status', e.target.value)}
          placeholder="Any status"
          options={withCurrent(
            selected.statuses.map((s) => ({ value: s.key, label: s.name })),
            status,
            (v) => v.split(',').join(', '),
          )}
          className="w-36"
          aria-label="Status"
        />
      )}
      <Select
        value={priority}
        onChange={(e) => setParam('priority', e.target.value)}
        placeholder="Any priority"
        options={withCurrent(
          [
            { value: 'P1,P2', label: 'P1 and P2' },
            ...CASE_PRIORITIES.map((p) => ({ value: p, label: `${p} · ${PRIORITY_META[p].label}` })),
          ],
          priority,
          (v) => v.split(',').join(', '),
        )}
        className="w-36"
        aria-label="Priority"
      />
      {scope !== 'mine' && scope !== 'unassigned' && (
        <Select
          value={assignee}
          onChange={(e) => setParam('assignee', e.target.value)}
          placeholder="Any assignee"
          options={withCurrent(
            [{ value: 'me', label: 'Assigned to me' }, { value: 'none', label: 'Unassigned' }, ...(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))],
            assignee,
            () => 'Several people',
          )}
          className="w-40"
          aria-label="Assignee"
        />
      )}
      <Select
        value={sla}
        onChange={(e) => setParam('sla', e.target.value)}
        placeholder="Any SLA"
        options={[
          { value: 'breached', label: 'SLA breached' },
          { value: 'at_risk', label: 'SLA at risk' },
        ]}
        className="w-32"
        aria-label="SLA"
      />
      {(labels.length > 0 || label) && (
        <Select
          value={label}
          onChange={(e) => setParam('label', e.target.value)}
          placeholder="Any label"
          options={withCurrent(
            labels.map((l) => ({ value: l.label, label: `${l.label} (${l.count})` })),
            label,
            (v) => v.split(',').join(', '),
          )}
          className="w-40"
          aria-label="Label"
        />
      )}
      {(teams.length > 0 || team) && (
        <Select
          value={team}
          onChange={(e) => setParam('team', e.target.value)}
          placeholder="Any team"
          options={withCurrent(
            teams.map((t) => ({ value: t, label: t })),
            team,
            (v) => v.split(',').join(', '),
          )}
          className="w-36"
          aria-label="Team"
        />
      )}
      {source && (
        <FilterChip onClear={() => setParam('source', undefined)}>
          Source: {source.split(',').map((s) => (CASE_SOURCE_KINDS.includes(s as CaseSourceKind) ? sourceText({ kind: s as CaseSourceKind }) : s)).join(', ')}
        </FilterChip>
      )}
      {layout === 'list' && category && category !== 'all' && category !== 'done' && (
        <FilterChip onClear={() => setParam('category', undefined)}>
          Category: {category.split(',').filter((c) => (STATUS_CATEGORIES as readonly string[]).includes(c)).join(', ')}
        </FilterChip>
      )}
      {active && (
        <Button size="sm" variant="ghost" onClick={clear}>
          Clear filters
        </Button>
      )}
      {right && <div className="ml-auto flex items-center gap-2">{right}</div>}
    </div>
  );
}

/** Saved views: apply, save the current filters, delete your own. */
export function ViewsMenu({ filters, layout }: { filters: CaseFilters; layout: CaseLayout }) {
  const navigate = useNavigate();
  const me = useUser();
  const isAdmin = useCan('admin');
  const views = useCaseViews();
  const [saving, setSaving] = useState(false);
  const remove = useAction((id: string) => casesApi.deleteView(id), { invalidate: [['cases', 'views']], success: 'View deleted' });

  const apply = (v: CaseView) => {
    const p = paramsFromFilters(v.filters);
    const qs = p.toString();
    void navigate(`${v.layout === 'board' ? '/cases/board' : '/cases'}${qs ? `?${qs}` : ''}`);
  };
  const mine = (views.data ?? []).filter((v) => v.ownerId === me.id);
  const shared = (views.data ?? []).filter((v) => v.ownerId !== me.id);

  const row = (v: CaseView, close: () => void) => (
    <div key={v.id} className="group flex items-center gap-1 rounded-md hover:bg-zinc-800">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-[13px] text-zinc-300 hover:text-zinc-100"
        onClick={() => {
          close();
          apply(v);
        }}
      >
        {v.layout === 'board' ? <LayoutGrid className="size-3.5 shrink-0 text-zinc-500" /> : <ListIcon className="size-3.5 shrink-0 text-zinc-500" />}
        <span className="truncate">{v.name}</span>
        {v.shared && v.ownerId === me.id && <Globe className="size-3 shrink-0 text-zinc-500" aria-label="Shared" />}
        {v.ownerId !== me.id && <span className="ml-auto shrink-0 text-[11px] text-zinc-500">{v.ownerName}</span>}
      </button>
      {(v.ownerId === me.id || isAdmin) && (
        <button
          type="button"
          aria-label={`Delete ${v.name}`}
          className="mr-1 hidden cursor-pointer rounded p-1 text-zinc-500 group-hover:block hover:text-rose-300"
          onClick={async () => {
            if (await confirmDialog({ title: `Delete "${v.name}"?`, message: v.shared ? 'It is shared, so it disappears for everyone.' : 'Only the saved filters are removed.', confirmLabel: 'Delete view', danger: true }))
              remove.mutate(v.id);
          }}
        >
          <Trash2 className="size-3.5" />
        </button>
      )}
    </div>
  );

  return (
    <>
      <Popover
        align="right"
        width="w-72"
        className="p-1"
        trigger={({ toggle, open }) => (
          <Button size="sm" variant={open ? 'secondary' : 'ghost'} icon={<Bookmark />} onClick={toggle} aria-expanded={open}>
            Views
          </Button>
        )}
      >
        {(close) => (
          <div className="flex max-h-96 flex-col overflow-y-auto">
            {!views.data?.length && <div className="px-2 py-2 text-xs text-zinc-500">No saved views yet. Save the current filters to get back to them in one click.</div>}
            {mine.length > 0 && <div className="px-2 pt-1.5 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-500 uppercase">Yours</div>}
            {mine.map((v) => row(v, close))}
            {shared.length > 0 && <div className="px-2 pt-2 pb-1 text-[10.5px] font-semibold tracking-wide text-zinc-500 uppercase">Shared with everyone</div>}
            {shared.map((v) => row(v, close))}
            <div className="my-1 h-px bg-zinc-800" />
            <button
              type="button"
              className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
              onClick={() => {
                close();
                setSaving(true);
              }}
            >
              <BookmarkPlus className="size-3.5" /> Save current view…
            </button>
          </div>
        )}
      </Popover>
      <SaveViewModal open={saving} onClose={() => setSaving(false)} filters={filters} layout={layout} />
    </>
  );
}

function SaveViewModal({ open, onClose, filters, layout }: { open: boolean; onClose: () => void; filters: CaseFilters; layout: CaseLayout }) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  useEffect(() => {
    if (open) {
      setName('');
      setShared(false);
    }
  }, [open]);
  const save = useAction(() => casesApi.createView({ name: name.trim(), shared, layout, filters }), {
    invalidate: [['cases', 'views']],
    success: (v) => `Saved "${v.name}"`,
    onSuccess: onClose,
  });
  const summary = describeFilters(filters);
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      icon={<BookmarkPlus />}
      title="Save view"
      description={summary || 'No filters: every open case.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim()}>
            Save view
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Field label="Name" htmlFor="view-name">
          <Input id="view-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="P1s without an owner" />
        </Field>
        <Toggle
          checked={shared}
          onChange={setShared}
          label={
            <span className="inline-flex items-center gap-1.5">
              {shared ? <Globe className="size-3.5 text-zinc-500" /> : <Lock className="size-3.5 text-zinc-500" />} Share with everyone
            </span>
          }
          description="Shared views show up for the whole team. Only you (and admins) can delete them."
        />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** "P1, P2 · Assigned to me · label payments" */
export function describeFilters(f: CaseFilters): string {
  const parts: string[] = [];
  if (f.projectId) parts.push(f.projectId);
  if (f.categories?.length && !(f.categories.length === 2 && OPEN_CATEGORIES.every((c) => f.categories!.includes(c)))) parts.push(f.categories.join(', '));
  if (!f.categories?.length) parts.push('all categories');
  if (f.statuses?.length) parts.push(`status ${f.statuses.join(', ')}`);
  if (f.priorities?.length) parts.push(f.priorities.join(', '));
  if (f.assignees?.length) parts.push(f.assignees.map((a) => (a === 'me' ? 'assigned to me' : a === 'none' ? 'unassigned' : 'assigned')).join(', '));
  if (f.teams?.length) parts.push(`team ${f.teams.join(', ')}`);
  if (f.labels?.length) parts.push(`label ${f.labels.join(', ')}`);
  if (f.sla) parts.push(f.sla === 'breached' ? 'SLA breached' : 'SLA at risk');
  if (f.watching) parts.push('watching');
  if (f.q) parts.push(`“${f.q}”`);
  return parts.join(' · ');
}

export function ScopeTabs({ state, layout, counts }: { state: CaseFilterState; layout: CaseLayout; counts?: Partial<Record<Scope, number | undefined>> }) {
  const scopes: Array<{ value: Scope; label: string }> =
    layout === 'board'
      ? [
          { value: 'open', label: 'All cases' },
          { value: 'mine', label: 'Assigned to me' },
          { value: 'watching', label: 'Watching' },
          { value: 'unassigned', label: 'Unassigned' },
        ]
      : [
          { value: 'open', label: 'Open' },
          { value: 'mine', label: 'Assigned to me' },
          { value: 'watching', label: 'Watching' },
          { value: 'unassigned', label: 'Unassigned' },
          { value: 'done', label: 'Done' },
          { value: 'all', label: 'All' },
        ];
  return (
    <div className="mb-3 flex flex-wrap items-center gap-1" role="tablist" aria-label="Scope">
      {scopes.map((s) => (
        <button
          key={s.value}
          type="button"
          role="tab"
          aria-selected={state.scope === s.value}
          onClick={() => state.setScope(s.value)}
          className={clsx(
            'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12.5px] font-medium transition-colors',
            state.scope === s.value ? 'bg-zinc-800 text-zinc-50 ring-1 ring-zinc-700' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
          )}
        >
          {s.label}
          {counts?.[s.value] !== undefined && <span className="tabular text-[11px] text-zinc-500">{counts[s.value]}</span>}
        </button>
      ))}
    </div>
  );
}
