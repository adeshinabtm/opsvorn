import { clsx } from 'clsx';
import { Bell, BellOff, ChevronDown, ChevronRight, Download, ShieldCheck, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { FindingState, PostureFindingGroup, PostureSeverity } from '@shared/posture';
import { BulkBar, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, Button, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { FINDING_FILTERS, PAGE_SIZE, pickParams, postureApi, toQueryString, useFindingGroups, useFindings } from './api';
import {
  BASE,
  CspmHeader,
  FacetPanel,
  FileLink,
  FindingsTable,
  MuteModal,
  Pager,
  ProviderBadge,
  providerDot,
  RiskMeter,
  SEVERITY_META,
  SeverityBadge,
  severityDot,
  STATE_META,
  stateDot,
  useUrlFilters,
  useUrlSearch,
  type FacetDef,
  type MuteTarget,
} from './parts';

type GroupBy = 'none' | 'rule' | 'resource';

const GROUP_OPTIONS: Array<{ value: GroupBy; label: string }> = [
  { value: 'none', label: 'Findings' },
  { value: 'rule', label: 'By rule' },
  { value: 'resource', label: 'By resource' },
];

const SORTS = [
  { value: 'risk', label: 'Highest risk' },
  { value: 'severity', label: 'Severity' },
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'resource', label: 'Resource name' },
];

const SINCE = [
  { value: '', label: 'Any time' },
  { value: '24h', label: 'New in 24 hours' },
  { value: '7d', label: 'New in 7 days' },
  { value: '30d', label: 'New in 30 days' },
];

const FACETS: FacetDef[] = [
  { key: 'state', label: 'Status', icon: stateDot, labelOf: (v) => STATE_META[v as FindingState]?.label ?? v, defaults: ['open'] },
  { key: 'severity', label: 'Severity', icon: severityDot, labelOf: (v) => SEVERITY_META[v as PostureSeverity]?.label ?? v },
  { key: 'provider', label: 'Cloud', icon: providerDot },
  { key: 'account', label: 'Account' },
  { key: 'framework', label: 'Framework' },
  { key: 'category', label: 'Category' },
  { key: 'resourceType', label: 'Resource type' },
  { key: 'region', label: 'Region' },
  { key: 'service', label: 'Service' },
  { key: 'owner', label: 'Owner' },
  { key: 'rule', label: 'Rule' },
];

export default function Findings() {
  useDocumentTitle('Findings · Cloud security');
  const f = useUrlFilters();
  const [search, setSearch] = useUrlSearch();
  const canWrite = useCan('responder');
  const rawGroup = f.params.get('groupBy');
  const groupBy: GroupBy = rawGroup === 'rule' || rawGroup === 'resource' ? rawGroup : 'none';
  const sort = f.params.get('sort') ?? 'risk';
  const offset = Math.max(0, Number(f.params.get('offset') ?? 0) || 0);
  const filters = useMemo(() => pickParams(f.params, FINDING_FILTERS), [f.params]);
  const query = useMemo(() => ({ ...filters, sort, limit: String(PAGE_SIZE), offset: String(offset) }), [filters, sort, offset]);
  const groupQuery = useMemo(() => ({ ...query, groupBy }), [query, groupBy]);
  const list = useFindings(query, groupBy === 'none');
  const groups = useFindingGroups(groupQuery, groupBy !== 'none');
  const active = groupBy === 'none' ? list : groups;
  const facets = active.data?.facets;
  const total = active.data?.total ?? 0;

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [muteTarget, setMuteTarget] = useState<MuteTarget | null>(null);
  const queryKey = toQueryString(groupQuery);
  useEffect(() => setSelected(new Set()), [queryKey]);

  const findings = list.data?.findings ?? [];
  const selectedFindings = findings.filter((x) => selected.has(x.id));
  const selectedOpen = selectedFindings.filter((x) => x.state === 'open').map((x) => x.id);
  const selectedMuted = selectedFindings.filter((x) => x.state === 'muted').map((x) => x.id);
  const openMatching = facets?.state?.find((v) => v.value === 'open')?.count ?? 0;
  const narrowed = Object.keys(filters).some((k) => k !== 'state');

  const unmute = useAction((ids: string[]) => postureApi.unmute({ ids }), {
    invalidate: ['posture'],
    success: (r) => `Unmuted ${pluralize(r.count, 'finding')}`,
    onSuccess: () => setSelected(new Set()),
  });

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const csvHref = `/api/v1/posture/findings?${toQueryString({ ...filters, sort, format: 'csv' })}`;

  return (
    <>
      <CspmHeader
        section="findings"
        actions={
          <>
            {canWrite && narrowed && openMatching > 0 && (
              <Button size="sm" icon={<BellOff />} onClick={() => setMuteTarget({ query: filters, count: openMatching })}>
                Mute {pluralize(openMatching, 'open match', 'open matches')}
              </Button>
            )}
            <FileLink href={csvHref} icon={<Download />}>
              Export CSV
            </FileLink>
          </>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[232px_minmax(0,1fr)]">
        <FacetPanel defs={FACETS} facets={facets} className="hidden lg:block" />
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search rules, resource names and IDs…" className="w-full sm:w-80" />
            <Select value={f.params.get('since') ?? ''} onChange={(e) => f.set('since', e.target.value || null)} options={SINCE} className="w-40" aria-label="First seen" />
            {f.params.get('resource') && (
              <Badge tone="accent" className="gap-1">
                One resource
                <button type="button" aria-label="Clear the resource filter" className="cursor-pointer text-accent-200 hover:text-zinc-50" onClick={() => f.set('resource', null)}>
                  <X className="size-3" />
                </button>
              </Badge>
            )}
            {active.isFetching && !active.isLoading && <Spinner className="size-3.5 text-zinc-500" />}
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <SegmentedControl value={groupBy} onChange={(v) => f.set('groupBy', v === 'none' ? null : v)} options={GROUP_OPTIONS} />
              <Select value={sort} onChange={(e) => f.set('sort', e.target.value === 'risk' ? null : e.target.value)} options={SORTS} className="w-40" aria-label="Sort" />
            </div>
          </div>

          {active.isLoading ? (
            <LoadingState />
          ) : active.error ? (
            <ErrorState error={active.error} onRetry={() => void active.refetch()} />
          ) : (
            <>
              <Card className="overflow-hidden">
                {groupBy === 'none' ? (
                  <FindingsTable
                    findings={findings}
                    selected={canWrite ? selected : undefined}
                    onToggle={canWrite ? toggle : undefined}
                    onToggleAll={(on) => setSelected(on ? new Set(findings.map((x) => x.id)) : new Set())}
                    empty={<NoFindings filtered={Object.keys(filters).length > 0} />}
                  />
                ) : (
                  <GroupTable groups={groups.data?.groups ?? []} groupBy={groupBy} filters={filters} sort={sort} onMute={canWrite ? setMuteTarget : undefined} />
                )}
              </Card>
              <Pager total={total} offset={offset} limit={PAGE_SIZE} noun={groupBy === 'none' ? 'finding' : 'group'} onOffset={(o) => f.set('offset', o ? String(o) : null, true)} />
            </>
          )}
        </div>
      </div>

      <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
        {selectedOpen.length > 0 && (
          <Button size="sm" variant="primary" icon={<BellOff />} onClick={() => setMuteTarget({ ids: selectedOpen, count: selectedOpen.length })}>
            Mute {selectedOpen.length}
          </Button>
        )}
        {selectedMuted.length > 0 && (
          <Button size="sm" icon={<Bell />} loading={unmute.isPending} onClick={() => unmute.mutate(selectedMuted)}>
            Unmute {selectedMuted.length}
          </Button>
        )}
      </BulkBar>
      <MuteModal target={muteTarget} onClose={() => setMuteTarget(null)} onDone={() => setSelected(new Set())} />
    </>
  );
}

function NoFindings({ filtered }: { filtered: boolean }) {
  return filtered ? (
    <EmptyState compact icon={<ShieldCheck />} title="No findings match" description="Nothing matches these filters. Clear a filter or widen the status." />
  ) : (
    <EmptyState icon={<ShieldCheck />} title="No open findings" description="Every enabled rule passes on every scanned resource." />
  );
}

function GroupTable({
  groups,
  groupBy,
  filters,
  sort,
  onMute,
}: {
  groups: PostureFindingGroup[];
  groupBy: 'rule' | 'resource';
  filters: Record<string, string>;
  sort: string;
  onMute?: (target: MuteTarget) => void;
}) {
  const f = useUrlFilters();
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  if (!groups.length) return <NoFindings filtered={Object.keys(filters).length > 0} />;
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <Table className="[&>table]:table-fixed [&>table]:min-w-[47rem]">
      <THead>
        <TH className="w-11" />
        <TH className="w-[104px]">Severity</TH>
        <TH>{groupBy === 'rule' ? 'Rule' : 'Resource'}</TH>
        <TH className="w-24 text-right">Findings</TH>
        <TH className="w-28">Max risk</TH>
        <TH className="w-44" />
      </THead>
      <tbody>
        {groups.map((g) => {
          const expanded = open.has(g.key);
          return (
            <Fragment key={g.key}>
              <TR onClick={() => toggle(g.key)} selected={expanded}>
                <TD className="text-zinc-500">{expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TD>
                <TD>
                  <SeverityBadge severity={g.severity} />
                </TD>
                <TD>
                  <div className="truncate text-[13px] font-medium text-zinc-100" title={g.label}>
                    {g.label}
                  </div>
                  <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                    <ProviderBadge provider={g.provider} className="!px-1 !py-0 text-[10px]" />
                    <span className="truncate">{g.sub}</span>
                  </div>
                </TD>
                <TD className="tabular text-right text-[13px] text-zinc-200">{formatNumber(g.count)}</TD>
                <TD>
                  <RiskMeter score={g.riskScore} />
                </TD>
                <TD onClick={(e) => e.stopPropagation()} className="text-right">
                  <div className="flex items-center justify-end gap-1">
                    {groupBy === 'rule' ? (
                      <Button size="xs" variant="ghost" onClick={() => f.update((p) => (p.delete('groupBy'), p.set('rule', g.key)))}>
                        View all
                      </Button>
                    ) : (
                      <Link to={`${BASE}/inventory/${g.key}`} className="rounded px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
                        Resource
                      </Link>
                    )}
                    {onMute && (
                      <Button size="xs" variant="ghost" icon={<BellOff />} onClick={() => onMute({ ids: g.findingIds, count: g.count })}>
                        Mute
                      </Button>
                    )}
                  </div>
                </TD>
              </TR>
              {expanded && (
                <tr>
                  <td colSpan={6} className="border-b border-zinc-800/70 bg-zinc-950/40 px-3 pt-1 pb-3">
                    <GroupFindings filters={{ ...filters, [groupBy]: g.key }} sort={sort} groupBy={groupBy} />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

function GroupFindings({ filters, sort, groupBy }: { filters: Record<string, string>; sort: string; groupBy: 'rule' | 'resource' }) {
  const q = useMemo(() => ({ ...filters, sort, limit: '25' }), [filters, sort]);
  const list = useFindings(q);
  if (list.isLoading) return <LoadingState className="py-6" />;
  if (list.error) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const findings = list.data?.findings ?? [];
  const more = (list.data?.total ?? 0) - findings.length;
  return (
    <div className={clsx('overflow-hidden rounded-lg border border-zinc-800/80 bg-zinc-900/40')}>
      <FindingsTable findings={findings} hideResource={groupBy === 'resource'} hideRule={groupBy === 'rule'} />
      {more > 0 && <div className="border-t border-zinc-800/70 px-3 py-2 text-xs text-zinc-500">and {pluralize(more, 'more finding')}</div>}
    </div>
  );
}
