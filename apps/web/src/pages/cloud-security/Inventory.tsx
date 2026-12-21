import { clsx } from 'clsx';
import { Boxes, Globe } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import { resourceTypeLabel, type PostureResource, type PostureSeverity } from '@shared/posture';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select, Toggle } from '../../components/form';
import { Badge, Card, Spinner } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { PAGE_SIZE, pickParams, RESOURCE_FILTERS, useResources } from './api';
import { BASE, CspmHeader, FacetPanel, Pager, ProviderBadge, providerDot, RiskMeter, SEVERITY_META, SeverityBadge, severityDot, useUrlFilters, useUrlSearch, type FacetDef } from './parts';

const SORTS = [
  { value: 'risk', label: 'Highest risk' },
  { value: 'name', label: 'Name' },
  { value: 'type', label: 'Type' },
  { value: 'changed', label: 'Recently changed' },
  { value: 'newest', label: 'Recently discovered' },
];

const FACETS: FacetDef[] = [
  { key: 'provider', label: 'Cloud', icon: providerDot },
  { key: 'account', label: 'Account' },
  { key: 'type', label: 'Resource type' },
  { key: 'severity', label: 'Worst open finding', icon: severityDot, labelOf: (v) => (v === 'none' ? 'No open findings' : (SEVERITY_META[v as PostureSeverity]?.label ?? v)) },
  { key: 'region', label: 'Region' },
  { key: 'service', label: 'Service' },
  { key: 'owner', label: 'Owner' },
];

const isOn = (v: string | null) => v === '1' || v === 'true';

export default function Inventory() {
  useDocumentTitle('Inventory · Cloud security');
  const f = useUrlFilters();
  const [search, setSearch] = useUrlSearch();
  const sort = f.params.get('sort') ?? 'risk';
  const offset = Math.max(0, Number(f.params.get('offset') ?? 0) || 0);
  const filters = useMemo(() => pickParams(f.params, RESOURCE_FILTERS), [f.params]);
  const query = useMemo(() => ({ ...filters, sort, limit: String(PAGE_SIZE), offset: String(offset) }), [filters, sort, offset]);
  const resources = useResources(query);
  const data = resources.data;
  const flag = (key: string, label: string) => (
    <Toggle size="sm" checked={isOn(f.params.get(key))} onChange={(on) => f.set(key, on ? '1' : null)} label={<span className="text-xs text-zinc-400">{label}</span>} />
  );

  return (
    <>
      <CspmHeader section="inventory" />
      <div className="grid gap-4 lg:grid-cols-[232px_minmax(0,1fr)]">
        <FacetPanel defs={FACETS} facets={data?.facets} className="hidden lg:block" />
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search names, IDs and ARNs…" className="w-full sm:w-80" />
            {flag('exposed', 'Internet-exposed')}
            {flag('open', 'With open findings')}
            {flag('deleted', 'Include deleted')}
            {resources.isFetching && !resources.isLoading && <Spinner className="size-3.5 text-zinc-500" />}
            <Select value={sort} onChange={(e) => f.set('sort', e.target.value === 'risk' ? null : e.target.value)} options={SORTS} className="ml-auto w-44" aria-label="Sort" />
          </div>
          {resources.isLoading ? (
            <LoadingState />
          ) : resources.error ? (
            <ErrorState error={resources.error} onRetry={() => void resources.refetch()} />
          ) : (
            <>
              <Card className="overflow-hidden">
                <ResourceTable resources={data?.resources ?? []} filtered={Object.keys(filters).length > 0} />
              </Card>
              <Pager total={data?.total ?? 0} offset={offset} limit={PAGE_SIZE} noun="resource" onOffset={(o) => f.set('offset', o ? String(o) : null, true)} />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ResourceTable({ resources, filtered }: { resources: PostureResource[]; filtered: boolean }) {
  const navigate = useNavigate();
  if (!resources.length)
    return filtered ? (
      <EmptyState compact icon={<Boxes />} title="No resources match" description="Nothing matches these filters." />
    ) : (
      <EmptyState icon={<Boxes />} title="No resources yet" description="Resources appear after the first scan of an enabled account." />
    );
  return (
    <Table className="[&>table]:table-fixed [&>table]:min-w-[52rem]">
      <THead>
        <TH>Resource</TH>
        <TH className="w-[21%]">Type</TH>
        <TH className="w-[15%]">Account</TH>
        <TH className="w-32">Open findings</TH>
        <TH className="w-24">Risk</TH>
        <TH className="w-28">Changed</TH>
      </THead>
      <tbody>
        {resources.map((r) => (
          <TR key={r.id} onClick={() => navigate(`${BASE}/inventory/${r.id}`)}>
            <TD>
              <div className="flex min-w-0 items-center gap-1.5">
                <span className={clsx('truncate text-[13px] font-medium', r.deletedAt ? 'text-zinc-500 line-through' : 'text-zinc-100')} title={r.name}>
                  {r.name}
                </span>
                {r.internetExposed && (
                  <span title="Reachable from the internet" className="shrink-0 text-rose-400">
                    <Globe className="size-3.5" />
                  </span>
                )}
                {r.deletedAt && <Badge tone="slate">Deleted</Badge>}
              </div>
              <div className="truncate font-mono text-[11px] text-zinc-500" title={r.resourceId}>
                {r.resourceId}
              </div>
            </TD>
            <TD>
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-zinc-300">
                <ProviderBadge provider={r.provider} className="shrink-0 !px-1 !py-0 text-[10px]" />
                <span className="truncate" title={r.type}>
                  {resourceTypeLabel(r.type)}
                </span>
              </div>
            </TD>
            <TD className="text-xs">
              <div className="truncate text-zinc-300">{r.accountName}</div>
              <div className="truncate text-[11px] text-zinc-500">{r.region ?? 'global'}</div>
            </TD>
            <TD>
              {r.open > 0 && r.worst ? (
                <div className="flex items-center gap-2">
                  <SeverityBadge severity={r.worst} />
                  <span className="tabular text-xs text-zinc-400">{r.open}</span>
                </div>
              ) : (
                <span className="text-xs text-emerald-400/80">Passing</span>
              )}
            </TD>
            <TD>{r.open > 0 ? <RiskMeter score={r.riskScore} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
            <TD className="text-xs text-zinc-400">
              <RelativeTime value={r.changedAt ?? r.firstSeenAt} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
