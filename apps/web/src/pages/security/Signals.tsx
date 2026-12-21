import { clsx } from 'clsx';
import { Archive, ChevronLeft, ChevronRight, Eye, RotateCcw, ShieldCheck, Siren, UserMinus, UserPlus, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  ARCHIVE_REASONS,
  ARCHIVE_REASON_LABELS,
  ENTITY_TYPES,
  ENTITY_TYPE_LABELS,
  SIEM_SEVERITIES,
  SIGNAL_STATUSES,
  type SiemEntityType,
  type SiemFacetValue,
  type SiemSeverity,
  type SignalStatus,
} from '@shared/siem';
import { BulkBar, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, Select } from '../../components/form';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Avatar, Button, ButtonLink, Card } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { formatCompact, formatDateTime, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useBulkSignals, useSignalFacets, useSignalHistogram, useSignals, useSiemRules, type SignalFilter, type SignalSort } from './api';
import {
  ENTITY_ICONS,
  EntityChip,
  FacetGroup,
  FacetRow,
  MitreTag,
  SecurityHeader,
  SeverityBadge,
  SeverityDot,
  SEVERITIES_DESC,
  SEVERITY_STYLE,
  SignalHistogramChart,
  signalPath,
  SignalStatusBadge,
  tacticName,
  useListParam,
  useParam,
} from './common';

const PAGE = 50;
const FILTER_KEYS = ['q', 'status', 'severity', 'rule', 'tactic', 'entityType', 'assignee', 'source', 'entity'];
const SORTS: { value: SignalSort; label: string }[] = [
  { value: 'lastSeen', label: 'Last seen' },
  { value: 'firstSeen', label: 'First seen' },
  { value: 'severity', label: 'Severity' },
  { value: 'count', label: 'Detections' },
];

type StatusTab = 'all' | 'triage' | SignalStatus;
const STATUS_TABS: { value: StatusTab; label: string; statuses: SignalStatus[] }[] = [
  { value: 'triage', label: 'Needs triage', statuses: ['open', 'under_review'] },
  { value: 'open', label: 'Open', statuses: ['open'] },
  { value: 'under_review', label: 'Under review', statuses: ['under_review'] },
  { value: 'archived', label: 'Archived', statuses: ['archived'] },
  { value: 'all', label: 'All', statuses: [] },
];

export default function SignalsPage() {
  useDocumentTitle('Security signals');
  const range = useTimeRange('7d');
  const navigate = useNavigate();
  const user = useUser();
  const canTriage = useCan('responder');
  const [, setParams] = useSearchParams();

  const [q, setQ] = useParam('q');
  const [status, setStatus] = useListParam<SignalStatus>('status', SIGNAL_STATUSES);
  const [severity, setSeverity, toggleSeverity] = useListParam<SiemSeverity>('severity', SIEM_SEVERITIES);
  const [rule, setRule, toggleRule] = useListParam('rule');
  const [tactic, setTactic, toggleTactic] = useListParam('tactic');
  const [entityType, setEntityType, toggleEntityType] = useListParam<SiemEntityType>('entityType', ENTITY_TYPES);
  const [assignee, setAssignee, toggleAssignee] = useListParam('assignee');
  const [source, setSource, toggleSource] = useListParam('source');
  const [entity, setEntity] = useParam('entity');
  const [sortParam, setSort] = useParam('sort', 'lastSeen');
  const sort = (SORTS.some((s) => s.value === sortParam) ? sortParam : 'lastSeen') as SignalSort;

  const [search, setSearch] = useState(q);
  const debounced = useDebounced(search, 300);
  useEffect(() => setSearch(q), [q]);
  useEffect(() => {
    if (debounced !== q) setQ(debounced.trim() || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const base: Omit<SignalFilter, 'from' | 'to'> = { q, severity, rule, tactic, entityType, assignee, source, entity };
  const filter: SignalFilter = { from: range.from, to: range.to, ...base, status };
  const filterKey = JSON.stringify({ base, status, sort, range: range.preset ?? [range.from, range.to] });

  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    setCursors([null]);
    setSelected(new Set());
  }, [filterKey]);
  const page = cursors.length - 1;

  const list = useSignals(filter, { sort, limit: PAGE, cursor: cursors[page] });
  const facets = useSignalFacets(filter);
  const histogram = useSignalHistogram(filter, range.step(80));
  const rules = useSiemRules();
  const bulk = useBulkSignals(() => setSelected(new Set()));

  const statusCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const v of facets.data?.status ?? []) c[v.value] = v.count;
    return c;
  }, [facets.data]);
  const tab: StatusTab =
    status.length === 0
      ? 'all'
      : status.length === 2 && status.includes('open') && status.includes('under_review')
        ? 'triage'
        : status.length === 1
          ? status[0]
          : 'all';

  const filtersActive = Boolean(q || entity) || [severity, rule, tactic, entityType, assignee, source].some((l) => l.length > 0);
  const clearFilters = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const k of FILTER_KEYS) if (k !== 'status') next.delete(k);
        return next;
      },
      { replace: true },
    );

  const signals = list.data?.signals ?? [];
  const allSelected = signals.length > 0 && signals.every((s) => selected.has(s.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(signals.map((s) => s.id)));
  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const ids = [...selected];

  const ruleName = (id: string) => rules.data?.find((r) => r.id === id)?.name ?? id;
  const withSelected = (values: SiemFacetValue[] | undefined, picked: string[], label: (v: string) => string = (v) => v) => {
    const out = [...(values ?? [])];
    for (const v of picked) if (!out.some((x) => x.value === v)) out.push({ value: v, label: label(v), count: 0 });
    return out;
  };

  const total = list.data?.total ?? 0;
  const startIdx = page * PAGE;

  return (
    <div>
      <SecurityHeader tab="signals" actions={<TimeRangePicker value={range} />} />

      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-zinc-800/0">
        {STATUS_TABS.map((t) => {
          const count =
            t.value === 'all'
              ? Object.values(statusCounts).reduce((a, b) => a + b, 0)
              : t.statuses.reduce((n, s) => n + (statusCounts[s] ?? 0), 0);
          const active = tab === t.value;
          return (
            <button
              key={t.value}
              type="button"
              onClick={() => setStatus(t.statuses)}
              className={clsx(
                'focus-ring flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors',
                active ? 'bg-zinc-800 text-zinc-50 ring-1 ring-zinc-700' : 'text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200',
              )}
            >
              {t.label}
              <span className={clsx('tabular rounded px-1 text-[10px]', active ? 'bg-zinc-700 text-zinc-200' : 'bg-zinc-800/80 text-zinc-500')}>
                {facets.data ? formatCompact(count) : '·'}
              </span>
            </button>
          );
        })}
      </div>

      <div className="grid gap-4 lg:grid-cols-[212px_minmax(0,1fr)]">
        <aside>
          <Card className="flex flex-col gap-4 p-2.5 lg:sticky lg:top-4">
            <FacetGroup title="Severity" active={severity.length > 0} onClear={() => setSeverity([])}>
              {SEVERITIES_DESC.map((s) => (
                <FacetRow key={s} checked={severity.includes(s)} onClick={() => toggleSeverity(s)} count={facets.data?.severity.find((v) => v.value === s)?.count ?? 0}>
                  <SeverityDot severity={s} />
                  {SEVERITY_STYLE[s].label}
                </FacetRow>
              ))}
            </FacetGroup>
            <FacetGroup title="Detection rule" active={rule.length > 0} onClear={() => setRule([])}>
              {withSelected(facets.data?.rule, rule, ruleName).map((v) => (
                <FacetRow key={v.value} checked={rule.includes(v.value)} onClick={() => toggleRule(v.value)} count={v.count}>
                  <span className="truncate" title={v.label}>
                    {v.label}
                  </span>
                </FacetRow>
              ))}
            </FacetGroup>
            <FacetGroup title="MITRE tactic" active={tactic.length > 0} onClear={() => setTactic([])}>
              {withSelected(facets.data?.tactic, tactic, tacticName).map((v) => (
                <FacetRow key={v.value} checked={tactic.includes(v.value)} onClick={() => toggleTactic(v.value)} count={v.count}>
                  <span className="truncate" title={`${v.value} ${tacticName(v.value)}`}>
                    {tacticName(v.value) || v.label}
                  </span>
                </FacetRow>
              ))}
            </FacetGroup>
            <FacetGroup title="Entity type" active={entityType.length > 0} onClear={() => setEntityType([])}>
              {ENTITY_TYPES.map((t) => {
                const Icon = ENTITY_ICONS[t];
                return (
                  <FacetRow key={t} checked={entityType.includes(t)} onClick={() => toggleEntityType(t)} count={facets.data?.entityType.find((v) => v.value === t)?.count ?? 0}>
                    <Icon className="size-3.5 shrink-0 text-zinc-500" />
                    {ENTITY_TYPE_LABELS[t]}
                  </FacetRow>
                );
              })}
            </FacetGroup>
            <FacetGroup title="Assignee" active={assignee.length > 0} onClear={() => setAssignee([])}>
              {withSelected(facets.data?.assignee, assignee, (v) => (v === 'none' ? 'Unassigned' : v)).map((v) => (
                <FacetRow key={v.value} checked={assignee.includes(v.value)} onClick={() => toggleAssignee(v.value)} count={v.count}>
                  {v.value === 'none' ? (
                    <span className="text-zinc-500 italic">Unassigned</span>
                  ) : (
                    <>
                      <Avatar name={v.label} size="xs" />
                      <span className="truncate">{v.value === user.id ? `${v.label} (you)` : v.label}</span>
                    </>
                  )}
                </FacetRow>
              ))}
            </FacetGroup>
            <FacetGroup title="Log source" active={source.length > 0} onClear={() => setSource([])}>
              {withSelected(facets.data?.source, source).map((v) => (
                <FacetRow key={v.value} checked={source.includes(v.value)} onClick={() => toggleSource(v.value)} count={v.count}>
                  <span className="truncate font-mono text-xs">{v.label}</span>
                </FacetRow>
              ))}
            </FacetGroup>
          </Card>
        </aside>

        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search titles, rules, users, IP addresses…" className="min-w-[16rem] flex-1" />
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-zinc-500">Sort</span>
              <Select inputSize="sm" value={sort} onChange={(e) => setSort(e.target.value)} options={SORTS} className="w-32" aria-label="Sort signals" />
            </div>
            {filtersActive && (
              <Button size="sm" variant="ghost" icon={<X />} onClick={clearFilters}>
                Clear filters
              </Button>
            )}
          </div>

          {entity && (
            <div className="flex items-center gap-2 text-xs text-zinc-500">
              Signals involving
              {(() => {
                const i = entity.indexOf(':');
                const t = entity.slice(0, i) as SiemEntityType;
                return i > 0 && (ENTITY_TYPES as readonly string[]).includes(t) ? <EntityChip type={t} value={entity.slice(i + 1)} /> : <span className="text-zinc-300">{entity}</span>;
              })()}
              <button type="button" onClick={() => setEntity(null)} className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200" aria-label="Remove entity filter">
                <X className="size-3.5" />
              </button>
            </div>
          )}

          <Card className="px-3 pt-3 pb-1">
            <SignalHistogramChart data={histogram.data} from={range.from} to={range.to} loading={histogram.isLoading} onZoom={range.setAbsolute} height={110} />
          </Card>

          {list.error && !list.data ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : !list.data ? (
            <LoadingState />
          ) : signals.length === 0 ? (
            <Card>
              {filtersActive || status.length ? (
                <EmptyState
                  icon={<Siren />}
                  title="No signals match"
                  description="Try a longer time range or fewer filters."
                  action={
                    <Button size="sm" onClick={() => (filtersActive ? clearFilters() : setStatus([]))}>
                      {filtersActive ? 'Clear filters' : 'Show all statuses'}
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={<ShieldCheck />}
                  title="No signals in this time range"
                  description="Signals open when a detection rule matches your logs. Enable content packs for the sources you send, or write your own rule."
                  action={
                    <div className="flex gap-2">
                      <ButtonLink to="/security/packs" size="sm">
                        Content packs
                      </ButtonLink>
                      <ButtonLink to="/security/rules" size="sm" variant="ghost">
                        Detection rules
                      </ButtonLink>
                    </div>
                  }
                />
              )}
            </Card>
          ) : (
            <>
              <Table>
                <THead>
                  {canTriage && (
                    <TH className="w-8">
                      <Checkbox checked={allSelected} indeterminate={!allSelected && selected.size > 0} onChange={toggleAll} ariaLabel="Select all signals on this page" />
                    </TH>
                  )}
                  <TH className="w-24">Severity</TH>
                  <TH>Signal</TH>
                  <TH className="w-44">Status</TH>
                  <TH className="w-24 text-right">Detections</TH>
                  <TH className="w-32 text-right">Last seen</TH>
                </THead>
                <tbody>
                  {signals.map((s) => (
                    <TR key={s.id} onClick={() => navigate(signalPath(s.id))} selected={selected.has(s.id)}>
                      {canTriage && (
                        <TD onClick={(e) => e.stopPropagation()}>
                          <Checkbox checked={selected.has(s.id)} onChange={() => toggleOne(s.id)} ariaLabel={`Select ${s.title}`} />
                        </TD>
                      )}
                      <TD>
                        <SeverityBadge severity={s.severity} />
                      </TD>
                      <TD className="max-w-0">
                        <Link to={signalPath(s.id)} onClick={(e) => e.stopPropagation()} className="block truncate text-[13px] font-medium text-zinc-100 hover:text-zinc-50" title={s.title}>
                          {s.title}
                        </Link>
                        <div className="mt-1 flex min-w-0 items-center gap-1.5 overflow-hidden">
                          {(s.technique || s.tactic) && (
                            <span className="flex shrink-0">
                              <MitreTag tactic={s.tactic} technique={s.technique} compact />
                            </span>
                          )}
                          {s.entities.slice(0, 2).map((e) => (
                            <span
                              key={`${e.type}:${e.value}`}
                              className={clsx('flex min-w-[5rem] max-w-[13rem]', e.type === 'ip' && e.value.length <= 15 ? 'shrink-0' : 'shrink')}
                            >
                              <EntityChip type={e.type} value={e.value} />
                            </span>
                          ))}
                          {s.entities.length > 2 && <span className="shrink-0 text-[11px] text-zinc-600">+{s.entities.length - 2}</span>}
                        </div>
                      </TD>
                      <TD>
                        <div className="flex flex-col items-start gap-1">
                          <SignalStatusBadge status={s.status} reason={s.status === 'archived' ? s.archiveReason : null} />
                          {s.assignee ? (
                            <span className="flex max-w-full items-center gap-1 truncate text-[11px] text-zinc-400">
                              <Avatar name={s.assignee.name} size="xs" />
                              <span className="truncate">{s.assignee.id === user.id ? 'You' : s.assignee.name}</span>
                            </span>
                          ) : s.alertId ? (
                            <span className="text-[11px] text-rose-300/80">Paged · alert #{s.alertId}</span>
                          ) : null}
                        </div>
                      </TD>
                      <TD className="text-right">
                        <div className="tabular text-[13px] text-zinc-200">{formatCompact(s.count)}</div>
                        <div className="tabular text-[11px] whitespace-nowrap text-zinc-500">
                          {formatCompact(s.matchCount)} {s.matchCount === 1 ? 'log' : 'logs'}
                        </div>
                      </TD>
                      <TD className="text-right">
                        <div className="text-xs whitespace-nowrap text-zinc-300" title={formatDateTime(s.lastSeen)}>
                          <RelativeTime value={s.lastSeen} />
                        </div>
                        <div className="text-[11px] whitespace-nowrap text-zinc-600" title={`First seen ${formatDateTime(s.firstSeen)}`}>
                          since <RelativeTime value={s.firstSeen} />
                        </div>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>

              <div className="flex items-center justify-between gap-3 text-xs text-zinc-500">
                <span className="tabular">
                  {formatNumber(startIdx + 1)}–{formatNumber(startIdx + signals.length)} of {formatNumber(total)} signal{total === 1 ? '' : 's'}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" icon={<ChevronLeft />} disabled={page === 0} onClick={() => setCursors((c) => c.slice(0, -1))}>
                    Newer
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!list.data.nextCursor}
                    onClick={() => list.data?.nextCursor && setCursors((c) => [...c, list.data!.nextCursor])}
                  >
                    Older
                    <ChevronRight className="size-3.5" />
                  </Button>
                </div>
              </div>
            </>
          )}

          {canTriage && (
            <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
              <Button size="sm" icon={<Eye />} loading={bulk.isPending} onClick={() => bulk.mutate({ ids, patch: { status: 'under_review' } })}>
                Under review
              </Button>
              <Menu
                align="left"
                width="w-56"
                trigger={({ toggle }) => (
                  <Button size="sm" icon={<Archive />} onClick={toggle} disabled={bulk.isPending}>
                    Archive…
                  </Button>
                )}
                items={ARCHIVE_REASONS.map((r) => ({ label: ARCHIVE_REASON_LABELS[r], onClick: () => bulk.mutate({ ids, patch: { status: 'archived', archiveReason: r } }) }))}
              />
              <Button size="sm" icon={<RotateCcw />} onClick={() => bulk.mutate({ ids, patch: { status: 'open' } })} disabled={bulk.isPending}>
                Reopen
              </Button>
              <Button size="sm" icon={<UserPlus />} onClick={() => bulk.mutate({ ids, patch: { assigneeId: user.id } })} disabled={bulk.isPending}>
                Assign to me
              </Button>
              <Button size="sm" variant="ghost" icon={<UserMinus />} onClick={() => bulk.mutate({ ids, patch: { assigneeId: null } })} disabled={bulk.isPending}>
                Unassign
              </Button>
            </BulkBar>
          )}
        </div>
      </div>
    </div>
  );
}

