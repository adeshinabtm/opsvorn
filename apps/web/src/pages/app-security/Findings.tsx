import { useEffect, useMemo, useState } from 'react';
import { Activity, BookmarkCheck, Bug, Inbox, PlayCircle, RotateCcw, UserRound, XCircle } from 'lucide-react';
import { Badge, Button } from '../../components/ui';
import { BulkBar, EmptyState, PageHeader, QueryState, Table, Tabs, TD, TH, THead, TR, RelativeTime } from '../../components/data';
import { Checkbox, SearchInput, Select } from '../../components/form';
import { useCan, useUser } from '../../lib/auth';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { appsecApi, useAppsecOverview, useFindings, type AppsecSeverity, type FindingKind, type FindingList, type FindingUpdate } from './api';
import { FindingDrawer, FindingSubline, StatusModal, type ReasonStatus } from './findings-ui';
import {
  AppsecNav,
  FINDING_STATUS_LABEL,
  FilterChip,
  FindingStatusBadge,
  KIND_ICON,
  KIND_PLURAL,
  Pager,
  SEVERITIES,
  SEVERITY_FILL,
  SeverityBadge,
  useListParam,
  usePage,
  useParam,
  vulnSummary,
} from './util';

const LIMIT = 50;

const STATUS_OPTIONS = [
  { value: 'active', label: 'Active (open + in progress)' },
  { value: 'open', label: 'Open' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'risk_accepted', label: 'Risk accepted' },
  { value: 'false_positive', label: 'False positive' },
  { value: 'fixed', label: 'Fixed' },
  { value: 'all', label: 'All statuses' },
];

const SORT_OPTIONS = [
  { value: 'severity', label: 'Sort: severity' },
  { value: 'score', label: 'Sort: CVSS score' },
  { value: 'first_seen', label: 'Sort: newest' },
  { value: 'last_seen', label: 'Sort: last seen' },
  { value: 'service', label: 'Sort: service' },
];

/** Service names known to the security area (SBOMs, findings, traffic), from the overview. */
export function useAppsecServiceNames(): string[] {
  const o = useAppsecOverview();
  return useMemo(() => (o.data?.services ?? []).map((s) => s.service).sort(), [o.data]);
}

export default function Findings() {
  useDocumentTitle('Security findings');
  const [kind, setKind] = useParam('kind');
  const [status, setStatus] = useParam('status', 'active');
  const [severity, setSeverity] = useListParam('severity');
  const [service, setService] = useParam('service');
  const [assignee, setAssignee] = useParam('assignee');
  const [reachable, setReachable] = useParam('reachable');
  const [sort, setSort] = useParam('sort', 'severity');
  const [qParam, setQ] = useParam('q');
  const [rule] = useParam('rule');
  const [id, setId] = useParam('id');
  const [offset, setOffset] = usePage(LIMIT);
  const [search, setSearch] = useState(qParam);
  const q = useDebounced(search, 300);
  useEffect(() => {
    if (q !== qParam) setQ(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const services = useAppsecServiceNames();
  const query = {
    kind: kind || undefined,
    status: status === 'all' ? undefined : status === 'active' ? 'open,in_progress' : status,
    severity: severity.join(',') || undefined,
    service: service || undefined,
    assignee: assignee || undefined,
    reachable: reachable ? 'true' : undefined,
    rule: rule || undefined,
    q: qParam || undefined,
    sort,
    limit: LIMIT,
    offset,
  };
  const list = useFindings(query);
  const counts = list.data?.counts;
  const kindTotal = counts ? Object.values(counts.kind).reduce((a, b) => a + b, 0) : undefined;

  return (
    <div>
      <PageHeader
        title="Findings"
        icon={<Bug />}
        description="Vulnerable and non-compliant dependencies, infrastructure-as-code misconfigurations and leaked secrets, deduplicated per service."
      />
      <AppsecNav />
      <Tabs<'' | FindingKind>
        className="mb-4"
        value={kind as '' | FindingKind}
        onChange={(v) => setKind(v)}
        tabs={[
          { value: '', label: 'All', count: kindTotal },
          ...(['vulnerability', 'license', 'iac', 'secret'] as const).map((k) => ({ value: k, label: KIND_PLURAL[k], icon: KIND_ICON[k], count: counts?.kind[k] })),
        ]}
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, package, CVE…" className="sm:w-72" />
        <Select inputSize="md" className="w-56" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={STATUS_OPTIONS} />
        <Select
          className="w-44"
          aria-label="Service"
          value={service}
          onChange={(e) => setService(e.target.value)}
          placeholder="All services"
          options={[...new Set([...services, ...(service ? [service] : [])])].map((s) => ({ value: s, label: s }))}
        />
        <Select className="w-40" aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} options={SORT_OPTIONS} />
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        {SEVERITIES.map((s) => (
          <FilterChip
            key={s}
            active={severity.includes(s)}
            dot={SEVERITY_FILL[s]}
            count={counts?.severity[s]}
            onClick={() => setSeverity(severity.includes(s) ? severity.filter((x) => x !== s) : [...severity, s])}
          >
            {s[0]!.toUpperCase() + s.slice(1)}
          </FilterChip>
        ))}
        <span className="mx-1 h-4 w-px bg-zinc-800" />
        <FilterChip active={reachable === '1'} onClick={() => setReachable(reachable ? '' : '1')}>
          <Activity className="size-3.5" />
          Reachable at runtime
        </FilterChip>
        <FilterChip active={assignee === 'me'} onClick={() => setAssignee(assignee ? '' : 'me')}>
          <UserRound className="size-3.5" />
          Assigned to me
        </FilterChip>
        {rule && (
          <Badge tone="accent" className="ml-1">
            Rule: {rule}
          </Badge>
        )}
      </div>
      <QueryState query={list}>
        {(data) => <FindingsTable data={data} offset={offset} onOffset={setOffset} selectedId={id} onOpen={setId} filtered={Boolean(kind || severity.length || service || assignee || reachable || qParam || rule || status !== 'active')} />}
      </QueryState>
      <FindingDrawer id={id || null} onClose={() => setId(null)} onSelect={setId} />
    </div>
  );
}

function FindingsTable({
  data,
  offset,
  onOffset,
  selectedId,
  onOpen,
  filtered,
}: {
  data: FindingList;
  offset: number;
  onOffset: (o: number) => void;
  selectedId: string;
  onOpen: (id: string) => void;
  filtered: boolean;
}) {
  const canWrite = useCan('responder');
  const me = useUser();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [reasonFor, setReasonFor] = useState<ReasonStatus | null>(null);
  const ids = data.findings.map((f) => f.id);
  const visibleSelected = ids.filter((i) => selected.has(i));
  const bulk = useAction((patch: FindingUpdate) => appsecApi.bulkUpdate(visibleSelected, patch), {
    invalidate: ['appsec'],
    success: (r) => `Updated ${pluralize(r.updated, 'finding')}`,
    onSuccess: () => {
      setSelected(new Set());
      setReasonFor(null);
    },
  });

  if (data.findings.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
        <EmptyState
          icon={<Inbox />}
          title={filtered ? 'No findings match these filters' : 'No open findings'}
          description={filtered ? 'Try another status or clear the filters.' : 'Upload an SBOM, lockfile, IaC file or scan for secrets to populate this list.'}
        />
      </div>
    );
  }
  const all = visibleSelected.length === ids.length;
  const toggle = (fid: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(fid)) next.delete(fid);
      else next.add(fid);
      return next;
    });

  return (
    <>
      <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
        <Table>
          <THead>
            {canWrite && (
              <TH className="w-8">
                <Checkbox
                  ariaLabel="Select all"
                  checked={all}
                  indeterminate={visibleSelected.length > 0 && !all}
                  onChange={() => setSelected(all ? new Set() : new Set(ids))}
                />
              </TH>
            )}
            <TH className="w-28">Severity</TH>
            <TH>Finding</TH>
            <TH>Service</TH>
            <TH>Status</TH>
            <TH>Assignee</TH>
            <TH>First seen</TH>
          </THead>
          <tbody>
            {data.findings.map((f) => (
              <TR key={f.id} onClick={() => onOpen(f.id)} selected={f.id === selectedId || selected.has(f.id)}>
                {canWrite && (
                  <TD onClick={(e) => e.stopPropagation()}>
                    <Checkbox ariaLabel={`Select ${f.title}`} checked={selected.has(f.id)} onChange={() => toggle(f.id)} />
                  </TD>
                )}
                <TD>
                  <SeverityBadge severity={f.severity as AppsecSeverity} score={f.score} />
                </TD>
                <TD className="max-w-[34rem]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 text-zinc-500 [&_svg]:size-3.5" title={f.kind}>
                      {KIND_ICON[f.kind]}
                    </span>
                    <span className="truncate text-[13px] text-zinc-100" title={f.title}>
                      {vulnSummary(f.title, f.packageName)}
                    </span>
                    {f.reachable && (
                      <Badge tone="rose" icon={<Activity />} title={f.reachableEvidence ?? 'Loaded at runtime'}>
                        Reachable
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 pl-5">
                    <FindingSubline f={f} />
                  </div>
                </TD>
                <TD className="text-xs text-zinc-300">
                  {f.service ?? <span className="text-zinc-600">—</span>}
                  {f.team && <div className="text-[11px] text-zinc-500">{f.team}</div>}
                </TD>
                <TD>
                  <FindingStatusBadge status={f.status} until={f.statusUntil} />
                </TD>
                <TD className="text-xs text-zinc-400">{f.assignee ? (f.assignee.id === me.id ? 'You' : f.assignee.name) : <span className="text-zinc-600">—</span>}</TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={f.firstSeen} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
        <Pager offset={offset} limit={LIMIT} total={data.total} onOffset={onOffset} />
      </div>
      {canWrite && (
        <BulkBar count={visibleSelected.length} onClear={() => setSelected(new Set())}>
          <Button size="sm" variant="ghost" icon={<PlayCircle />} disabled={bulk.isPending} onClick={() => bulk.mutate({ status: 'in_progress' })}>
            {FINDING_STATUS_LABEL.in_progress}
          </Button>
          <Button size="sm" variant="ghost" icon={<BookmarkCheck />} onClick={() => setReasonFor('risk_accepted')}>
            Accept risk…
          </Button>
          <Button size="sm" variant="ghost" icon={<XCircle />} onClick={() => setReasonFor('false_positive')}>
            False positive…
          </Button>
          <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={bulk.isPending} onClick={() => bulk.mutate({ status: 'open' })}>
            Reopen
          </Button>
          <Button size="sm" variant="ghost" icon={<UserRound />} disabled={bulk.isPending} onClick={() => bulk.mutate({ assigneeId: me.id })}>
            Assign to me
          </Button>
        </BulkBar>
      )}
      <StatusModal status={reasonFor} count={visibleSelected.length} pending={bulk.isPending} onClose={() => setReasonFor(null)} onSubmit={(patch) => bulk.mutate(patch)} />
    </>
  );
}
