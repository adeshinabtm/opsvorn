import { Database, PlugZap, TriangleAlert } from 'lucide-react';
import { useNavigate } from 'react-router';
import { datasetShortName, type DatasetRow } from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatBytes, formatCompact } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useDatasets, type DatasetsQuery } from './api';
import { Pager } from './Jobs';
import { BASE, DataNav, datasetPath, HealthBadge, Owner, platformLabel, PlatformIcon, useParam } from './util';

const PAGE = 100;

export default function Datasets() {
  useDocumentTitle('Datasets');
  const [q, setQ] = useParam('q');
  const [platform, setPlatform] = useParam('platform');
  const [health, setHealth] = useParam('health');
  const [sort, setSort] = useParam('sort', 'name');
  const [offsetRaw, setOffset] = useParam('offset', '0');
  const offset = Math.max(0, Number(offsetRaw) || 0);
  const qDebounced = useDebounced(q, 250);
  const query: DatasetsQuery = {
    q: qDebounced || undefined,
    platform: platform || undefined,
    health: (health || undefined) as DatasetsQuery['health'],
    sort: sort as DatasetsQuery['sort'],
    limit: PAGE,
    offset,
  };
  const datasets = useDatasets(query);
  const filtered = Boolean(q || platform || health);
  const filter = (set: (v: string) => void) => (v: string) => {
    set(v);
    setOffset(0);
  };
  return (
    <>
      <PageHeader
        icon={<Database />}
        title="Datasets"
        description="Tables, files and topics read or written by your jobs, with freshness, volume, schema history and test results."
      />
      <DataNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={filter(setQ)} placeholder="Search tables, namespaces, owners…" className="sm:w-80" />
        <Select
          inputSize="sm"
          value={platform}
          onChange={(e) => filter(setPlatform)(e.target.value)}
          placeholder="All platforms"
          options={(datasets.data?.platforms ?? []).map((p) => ({ value: p, label: platformLabel(p) }))}
          className="w-40"
        />
        <Select
          inputSize="sm"
          value={health}
          onChange={(e) => filter(setHealth)(e.target.value)}
          placeholder="Any health"
          options={[
            { value: 'failing', label: 'Failing' },
            { value: 'stale', label: 'Stale' },
            { value: 'ok', label: 'Healthy' },
            { value: 'unknown', label: 'Unknown' },
          ]}
          className="w-36"
        />
        <Select
          inputSize="sm"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          options={[
            { value: 'name', label: 'Name' },
            { value: 'updated', label: 'Recently updated' },
            { value: 'stale', label: 'Stalest first' },
          ]}
          className="w-40"
        />
      </div>
      <QueryState query={datasets}>
        {(data) =>
          data.datasets.length === 0 ? (
            <Card>
              {filtered ? (
                <EmptyState icon={<Database />} title="No matching datasets" description="Try another search or clear the filters." />
              ) : (
                <EmptyState
                  icon={<Database />}
                  title="No datasets yet"
                  description="Datasets appear when a job reports its inputs and outputs, when you upload dbt artifacts, or when a warehouse connection takes a schema snapshot."
                  action={
                    <ButtonLink to={`${BASE}/setup`} variant="primary" icon={<PlugZap />}>
                      Set up OpenLineage
                    </ButtonLink>
                  }
                />
              )}
            </Card>
          ) : (
            <>
              <Card className="overflow-hidden">
                <DatasetTable datasets={data.datasets} />
              </Card>
              <Pager total={data.total} offset={offset} count={data.datasets.length} onOffset={setOffset} />
            </>
          )
        }
      </QueryState>
    </>
  );
}

export function DatasetTable({ datasets }: { datasets: DatasetRow[] }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Dataset</TH>
        <TH className="w-24">Health</TH>
        <TH>Last updated</TH>
        <TH className="text-right">Rows</TH>
        <TH className="text-right">Columns</TH>
        <TH className="text-right" title="Jobs writing / reading this dataset">
          Writers / readers
        </TH>
        <TH>Owner</TH>
        <TH className="text-right">Issues</TH>
      </THead>
      <tbody>
        {datasets.map((d) => (
          <TR key={d.id} onClick={() => navigate(datasetPath(d.id))}>
            <TD className="max-w-[380px]">
              <div className="flex min-w-0 items-center gap-2.5">
                <PlatformIcon platform={d.platform} />
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-100" title={d.name}>
                    {datasetShortName(d.name)}
                  </div>
                  <div className="truncate text-[11px] text-zinc-500" title={`${d.namespace}/${d.name}`}>
                    {d.name !== datasetShortName(d.name) ? d.name : d.namespace}
                  </div>
                </div>
              </div>
            </TD>
            <TD>
              <HealthBadge health={d.health} />
            </TD>
            <TD className="text-xs whitespace-nowrap text-zinc-400">
              <RelativeTime value={d.lastUpdatedAt} fallback="never written" />
            </TD>
            <TD className="tabular text-right text-zinc-300" title={d.bytes !== null ? formatBytes(d.bytes) : undefined}>
              {d.rowCount === null ? <span className="text-zinc-700">—</span> : formatCompact(d.rowCount)}
            </TD>
            <TD className="tabular text-right text-zinc-300">
              <span className="inline-flex items-center justify-end gap-1.5">
                {d.lastChangeBreaking && d.lastSchemaChangeAt && (
                  <span title={`Breaking schema change ${new Date(d.lastSchemaChangeAt).toLocaleString()}`}>
                    <TriangleAlert className="size-3.5 text-amber-400" />
                  </span>
                )}
                {d.fieldCount || <span className="text-zinc-700">—</span>}
                {d.schemaVersion > 1 && <span className="text-[11px] text-zinc-600">v{d.schemaVersion}</span>}
              </span>
            </TD>
            <TD className="tabular text-right text-xs text-zinc-400">
              {d.producers} / {d.consumers}
            </TD>
            <TD className="max-w-[160px] truncate text-xs">
              <Owner owner={d.owner} />
            </TD>
            <TD className="text-right">{d.openIssues > 0 ? <Badge tone="rose">{d.openIssues}</Badge> : <span className="text-zinc-700">—</span>}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
