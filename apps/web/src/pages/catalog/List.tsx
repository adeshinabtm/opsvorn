import { clsx } from 'clsx';
import { AlertTriangle, Boxes, ChevronLeft, ChevronRight, CircleHelp, Download, FolderGit2, GitMerge, Medal, PackagePlus, Plus, ShieldAlert, Upload } from 'lucide-react';
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  ENTITY_KINDS,
  ENTITY_SOURCE_LABELS,
  entityPath,
  isEntityKind,
  parseCatalogQuery,
  toggleQueryFilter,
  type CatalogListResponse,
  type CatalogListRow,
  type EntityKind,
  type EntitySource,
  type SearchKey,
} from '@shared/catalog';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Popover } from '../../components/overlay';
import { Button, ButtonLink, buttonClass, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact, relativeTime } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { errorRateClass, formatDur, formatErrorRate } from '../apm/util';
import { csvUrl, useCatalogList, useGaps, useScorecards } from './api';
import { EntityEditor } from './EntityEditor';
import { CatalogNav, KindIcon, kindLabel, Label, LevelBadge, pctText, ScoreBar, SourceChips } from './parts';

const PAGE_SIZE = 50;
const TIER_DOT: Record<string, string> = { critical: 'bg-rose-400', high: 'bg-orange-400', medium: 'bg-amber-300', low: 'bg-zinc-500' };

const SORTS = [
  { value: 'name', label: 'Name' },
  { value: 'tier', label: 'Tier' },
  { value: 'owner', label: 'Owner' },
  { value: '-score', label: 'Score (high first)' },
  { value: 'score', label: 'Score (low first)' },
  { value: '-requests', label: 'Most requests' },
  { value: '-errorRate', label: 'Highest error rate' },
  { value: '-p95', label: 'Slowest p95' },
  { value: '-updated', label: 'Recently updated' },
];

type FacetKey = keyof CatalogListResponse['facets'];
const FACETS: { key: FacetKey; search: SearchKey; label: string; format?: (v: string) => string }[] = [
  { key: 'owner', search: 'owner', label: 'Owner' },
  { key: 'tier', search: 'tier', label: 'Tier' },
  { key: 'level', search: 'level', label: 'Scorecard level' },
  { key: 'lifecycle', search: 'lifecycle', label: 'Lifecycle' },
  { key: 'system', search: 'system', label: 'System' },
  { key: 'lang', search: 'lang', label: 'Language' },
  { key: 'source', search: 'source', label: 'Found in', format: (v) => ENTITY_SOURCE_LABELS[v as EntitySource] ?? v },
];

/** The software catalog: every entity with owner, on-call, scorecard level and health; faceted search. */
export default function CatalogList() {
  useDocumentTitle('Service catalog');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const kindParam = params.get('kind') ?? '';
  const kind = isEntityKind(kindParam) ? kindParam : null;
  const sort = params.get('sort') || 'name';
  const page = Math.max(0, Number(params.get('page')) || 0);
  const [text, setText] = useState(q);
  const debounced = useDebounced(text, 300);
  const [adding, setAdding] = useState(false);

  const update = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace: true },
    );

  useEffect(() => {
    if (debounced !== q) update({ q: debounced.trim() ? debounced : null, page: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  useEffect(() => setText(q), [q]);

  const list = useCatalogList({ q, kind, sort, limit: PAGE_SIZE, offset: page * PAGE_SIZE });
  // The stat cards describe the whole catalog, whatever the search.
  const everything = useCatalogList({ limit: 1 });
  const scorecards = useScorecards();
  const gaps = useGaps();
  const data = list.data;
  const allKinds = data ? ENTITY_KINDS.reduce((a, k) => a + data.kinds[k], 0) : 0;
  const totals = (q ? everything.data : data)?.kinds;
  const totalCount = totals ? ENTITY_KINDS.reduce((a, k) => a + totals[k], 0) : null;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

  const active = useMemo(() => {
    const set = new Set<string>();
    for (const f of parseCatalogQuery(text).filters) if (!f.negate) set.add(`${f.key === 'language' ? 'lang' : f.key === 'team' ? 'owner' : f.key}:${f.value.toLowerCase()}`);
    return set;
  }, [text]);

  const toggle = (key: SearchKey, value: string) => {
    const next = toggleQueryFilter(text, key, value);
    setText(next);
    update({ q: next || null, page: null });
  };

  const empty = data && !allKinds && !q;
  const gapCount = gaps.data ? gaps.data.unowned.length + gaps.data.noOncall.length : null;
  const driftCount = gaps.data ? gaps.data.drift.length + gaps.data.conflicts.length : null;
  const sc = scorecards.data;

  return (
    <>
      <PageHeader
        icon={<Boxes />}
        title="Service catalog"
        description="Every service, system, API, datastore, queue and team: who owns it, who gets paged, how healthy it is and how it scores."
        actions={
          <>
            <a href={csvUrl({ q, kind })} download className={buttonClass('ghost', 'md')}>
              <Download className="size-4" />
              Export CSV
            </a>
            {canEdit && (
              <Button icon={<Plus />} onClick={() => setAdding(true)}>
                Add entity
              </Button>
            )}
            {canEdit && (
              <ButtonLink to="/catalog/new" variant="primary" icon={<PackagePlus />}>
                Create service
              </ButtonLink>
            )}
          </>
        }
      />
      <CatalogNav />

      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : empty ? (
        <Card>
          <EmptyState
            icon={<Boxes />}
            title="The catalog is empty"
            description="Services appear here as soon as they send traces, logs or RUM data, or when you define them. Create a service with on-call and monitors in one step, paste Backstage or Datadog definitions, or sync them from a git repository."
            action={
              canEdit && (
                <div className="flex flex-wrap justify-center gap-2">
                  <ButtonLink to="/catalog/new" variant="primary" icon={<PackagePlus />}>
                    Create service
                  </ButtonLink>
                  <ButtonLink to="/catalog/import" icon={<Upload />}>
                    Import definitions
                  </ButtonLink>
                  <ButtonLink to="/catalog/git" icon={<FolderGit2 />}>
                    Connect a repository
                  </ButtonLink>
                </div>
              )
            }
          />
        </Card>
      ) : data ? (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Entities"
              value={totalCount === null ? '—' : formatCompact(totalCount)}
              sub={totals ? `${plural(totals.service, 'service', 'services')} · ${plural(totals.team, 'team', 'teams')} · ${plural(totals.system, 'system', 'systems')}` : 'Counting…'}
              icon={<Boxes />}
            />
            <Stat
              label="Average score"
              value={sc ? pctText(sc.avgScore) : '—'}
              sub={sc ? `${sc.levels[3]} gold · ${sc.levels[2]} silver · ${sc.levels[1]} bronze` : 'Not evaluated yet'}
              icon={<Medal />}
              to="/catalog/scorecards"
            />
            <Stat
              label="Ownership gaps"
              value={gapCount ?? '—'}
              tone={gapCount ? 'amber' : 'neutral'}
              sub={gaps.data ? `${gaps.data.unowned.length} unowned · ${gaps.data.noOncall.length} not paged` : 'Checking…'}
              icon={<ShieldAlert />}
              to="/catalog/gaps"
            />
            <Stat
              label="Drift & conflicts"
              value={driftCount ?? '—'}
              tone={driftCount ? 'rose' : 'neutral'}
              sub={gaps.data ? `${gaps.data.drift.length} dependency drift · ${gaps.data.conflicts.length} git conflicts` : 'Checking…'}
              icon={<GitMerge />}
              to="/catalog/gaps"
            />
          </div>

          <div className="grid gap-5 lg:grid-cols-[224px_minmax(0,1fr)]">
            <FacetPanel data={data} active={active} onToggle={toggle} />

            <Card className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
                <SearchInput value={text} onChange={setText} placeholder="Search… try owner:payments tier:critical missing:oncall" className="min-w-0 flex-1 sm:w-auto" />
                <SearchHelp />
                <Select inputSize="sm" className="w-44" value={sort} onChange={(e) => update({ sort: e.target.value === 'name' ? null : e.target.value, page: null })} options={SORTS} aria-label="Sort" />
                {list.isFetching && <Spinner className="size-3.5 text-zinc-500" />}
              </div>
              <KindTabs kinds={data.kinds} all={allKinds} value={kind} onChange={(k) => update({ kind: k, page: null })} />
              {!data.entities.length ? (
                <EmptyState compact icon={<Boxes />} title="Nothing matches" description="Try removing a filter, or search by name, owner, tag or language." />
              ) : (
                <>
                  <Table>
                    <THead>
                      <TH>Name</TH>
                      <TH>Owner</TH>
                      <TH priority={2}>On call</TH>
                      <TH>Scorecard</TH>
                      <TH className="text-right" title="Requests in the last 24 hours">
                        Requests
                      </TH>
                      <TH className="text-right">Errors</TH>
                      <TH priority={3} className="text-right">p95</TH>
                      <TH className="hidden 2xl:table-cell">Found in</TH>
                    </THead>
                    <tbody>
                      {data.entities.map((e) => (
                        <EntityRow key={e.ref} e={e} onOpen={() => navigate(entityPath(e.kind, e.name))} onOwner={(o) => toggle('owner', o)} />
                      ))}
                    </tbody>
                  </Table>
                  <Pager page={page} total={data.total} shown={data.entities.length} onPage={(p) => update({ page: p ? String(p) : null })} evaluatedAt={data.evaluatedAt} />
                </>
              )}
            </Card>
          </div>
        </>
      ) : null}
      <EntityEditor open={adding} onClose={() => setAdding(false)} entity={null} onSaved={(e) => navigate(entityPath(e.kind, e.name))} />
    </>
  );
}

function KindTabs({ kinds, all, value, onChange }: { kinds: Record<EntityKind, number>; all: number; value: EntityKind | null; onChange: (k: EntityKind | null) => void }) {
  const tabs: { value: EntityKind | null; label: string; count: number }[] = [{ value: null, label: 'All', count: all }, ...ENTITY_KINDS.map((k) => ({ value: k, label: kindLabel(k, 2), count: kinds[k] }))];
  return (
    <div className="flex items-center gap-1 overflow-x-auto border-b border-zinc-800/80 px-3" role="tablist" aria-label="Entity kind">
      {tabs.map((t) => {
        const on = t.value === value;
        return (
          <button
            key={t.value ?? 'all'}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(t.value)}
            className={clsx(
              '-mb-px inline-flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors',
              on ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              !t.count && !on && 'opacity-50',
            )}
          >
            {t.value && <KindIcon kind={t.value} size="sm" className="!size-4 !rounded [&_svg]:!size-2.5" />}
            {t.label}
            <span className={clsx('tabular rounded px-1 text-[10px]', on ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-400')}>{t.count}</span>
          </button>
        );
      })}
    </div>
  );
}

function EntityRow({ e, onOpen, onOwner }: { e: CatalogListRow; onOpen: () => void; onOwner: (owner: string) => void }) {
  const stop = (ev: MouseEvent) => ev.stopPropagation();
  const subtitle = [e.title && e.title !== e.name ? e.name : null, e.description || null].filter(Boolean).join(' · ');
  const pagedKind = e.kind === 'service' || e.kind === 'datastore' || e.kind === 'queue';
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-64 2xl:max-w-96">
        <div className="flex min-w-0 items-center gap-2.5">
          <KindIcon kind={e.kind} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-zinc-100">{e.title || e.name}</span>
              {e.conflicts.length > 0 && (
                <span title={`${e.conflicts.length} field(s) changed both here and in git`}>
                  <AlertTriangle className="size-3.5 text-amber-400" />
                </span>
              )}
              {e.lifecycle && e.lifecycle !== 'production' && <span className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">{e.lifecycle}</span>}
            </div>
            <div className="truncate text-[11px] text-zinc-500">{subtitle || kindLabel(e.kind)}</div>
          </div>
        </div>
      </TD>
      <TD className="max-w-44">
        {e.owner || e.tier ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
            {e.owner ? (
              <button
                type="button"
                className="cursor-pointer truncate text-zinc-300 hover:text-accent-300"
                title={`Show everything owned by ${e.owner}`}
                onClick={(ev) => {
                  stop(ev);
                  onOwner(e.owner!);
                }}
              >
                {e.owner}
              </button>
            ) : (
              <span className="text-amber-300/80">Unowned</span>
            )}
            {e.tier && <span className={clsx('size-1.5 shrink-0 rounded-full', TIER_DOT[e.tier])} title={`Tier ${e.tier}`} />}
          </span>
        ) : e.kind === 'team' ? (
          <span className="text-xs text-zinc-600">—</span>
        ) : (
          <span className="text-xs text-amber-300/80">Unowned</span>
        )}
      </TD>
      <TD priority={2} className="max-w-44 text-xs">
        {e.oncallServiceId ? (
          <Link to={`/services/${e.oncallServiceId}`} onClick={stop} className="truncate text-zinc-300 hover:text-accent-300" title={e.oncallInferred ? 'Matched by name' : undefined}>
            {e.oncallServiceName ?? 'On-call service'}
            {e.oncallInferred && <span className="ml-1 text-zinc-600">≈</span>}
          </Link>
        ) : pagedKind && e.owner ? (
          <span className="whitespace-nowrap text-rose-300/80">Nobody paged</span>
        ) : (
          <span className="text-zinc-600">—</span>
        )}
      </TD>
      <TD>
        <div className="flex items-center gap-2.5">
          <LevelBadge level={e.score?.level} compact />
          {e.score && <ScoreBar score={e.score} width="w-12" />}
        </div>
      </TD>
      <TD className="tabular text-right text-zinc-300">{e.health ? formatCompact(e.health.requests) : <span className="text-zinc-600">—</span>}</TD>
      <TD className={clsx('tabular text-right', e.health ? errorRateClass(e.health.errorRate) : 'text-zinc-600')}>{e.health ? formatErrorRate(e.health.errorRate) : '—'}</TD>
      <TD priority={3} className="tabular text-right text-zinc-300">{e.health?.p95 != null ? formatDur(e.health.p95) : <span className="text-zinc-600">—</span>}</TD>
      <TD className="hidden 2xl:table-cell">
        <SourceChips sources={e.sources} />
      </TD>
    </TR>
  );
}

function Pager({ page, total, shown, onPage, evaluatedAt }: { page: number; total: number; shown: number; onPage: (p: number) => void; evaluatedAt: number | null }) {
  const from = page * PAGE_SIZE + 1;
  const pages = Math.ceil(total / PAGE_SIZE);
  return (
    <div className="flex items-center gap-3 border-t border-zinc-800/80 px-4 py-2.5 text-xs text-zinc-500">
      <span>
        {total > shown ? `${from}–${from + shown - 1} of ${total}` : `${total} ${total === 1 ? 'entity' : 'entities'}`}
        {evaluatedAt ? ` · scored ${relativeTime(evaluatedAt)}` : ''}
      </span>
      {pages > 1 && (
        <div className="ml-auto flex items-center gap-1">
          <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={page === 0} onClick={() => onPage(page - 1)}>
            Previous
          </Button>
          <Button size="xs" variant="ghost" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>
            Next
            <ChevronRight className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

function FacetPanel({ data, active, onToggle }: { data: CatalogListResponse; active: Set<string>; onToggle: (key: SearchKey, value: string) => void }) {
  return (
    <aside className="flex flex-col gap-4 lg:sticky lg:top-4 lg:self-start" aria-label="Filters">
      {FACETS.map((f) => (
        <FacetGroup key={f.key} label={f.label}>
          {data.facets[f.key].length ? (
            data.facets[f.key].slice(0, 8).map((v) => {
              const token = `${f.search}:${v.value.toLowerCase()}`;
              const on = active.has(token);
              return (
                <button
                  key={v.value}
                  type="button"
                  onClick={() => onToggle(f.search, f.key === 'level' ? v.value.toLowerCase() : v.value)}
                  className={clsx(
                    'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors',
                    on ? 'bg-accent-500/15 text-accent-100' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200',
                  )}
                  aria-pressed={on}
                >
                  {f.key === 'tier' && <span className={clsx('size-1.5 shrink-0 rounded-full', TIER_DOT[v.value] ?? 'bg-zinc-600')} />}
                  <span className="min-w-0 flex-1 truncate">{f.format ? f.format(v.value) : v.value}</span>
                  <span className="tabular text-[10px] text-zinc-500">{v.count}</span>
                </button>
              );
            })
          ) : (
            <span className="px-2 text-[11px] text-zinc-600">None</span>
          )}
        </FacetGroup>
      ))}
    </aside>
  );
}

function FacetGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <Label className="mb-1 px-2">{label}</Label>
      <div className="flex flex-col">{children}</div>
    </div>
  );
}

const SYNTAX: [string, string][] = [
  ['owner:payments', 'Owned by a team (owner:none for unowned)'],
  ['tier:critical', 'critical, high, medium or low'],
  ['lang:go  lifecycle:beta  system:commerce', 'Language, lifecycle, system'],
  ['tag:env:prod  tag:pci', 'Tags, with or without a value'],
  ['level:gold  level:none', 'Scorecard level'],
  ['has:oncall  missing:runbook', 'oncall, runbook, repo, docs, slo, monitors, paging, traces, logs, git, conflicts…'],
  ['managed:git  source:apm', 'Defined in git; seen in APM, logs, RUM or on-call'],
  ['-tier:low  "two words"', 'Negate with -, quote phrases, * wildcards'],
];

function SearchHelp() {
  return (
    <Popover
      width="w-[26rem]"
      trigger={({ toggle }) => (
        <button type="button" onClick={toggle} aria-label="Search syntax" title="Search syntax" className="cursor-pointer text-zinc-500 hover:text-zinc-200">
          <CircleHelp className="size-4" />
        </button>
      )}
    >
      <div className="mb-2 text-xs font-medium text-zinc-200">Search syntax</div>
      <dl className="flex flex-col gap-1.5">
        {SYNTAX.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-2 text-[11px]">
            <dt className="font-mono text-accent-200">{k}</dt>
            <dd className="text-zinc-400">{v}</dd>
          </div>
        ))}
      </dl>
    </Popover>
  );
}
