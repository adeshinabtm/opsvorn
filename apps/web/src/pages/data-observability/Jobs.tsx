import { ChevronLeft, ChevronRight, ListTree, PlugZap, Workflow } from 'lucide-react';
import { useNavigate } from 'react-router';
import type { DataJobRow } from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Select, SearchInput, Toggle } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useDataJobs, type JobsQuery } from './api';
import { BASE, DataNav, fmtMs, fmtRate, integrationLabel, IntegrationIcon, jobPath, Owner, rateTone, RunStrip, StateDot, useParam } from './util';

const PAGE = 100;

export default function Jobs() {
  useDocumentTitle('Data jobs');
  const [q, setQ] = useParam('q');
  const [integration, setIntegration] = useParam('integration');
  const [state, setState] = useParam('state');
  const [sort, setSort] = useParam('sort', 'recent');
  const [tasks, setTasks] = useParam('tasks');
  const [offsetRaw, setOffset] = useParam('offset', '0');
  const offset = Math.max(0, Number(offsetRaw) || 0);
  const qDebounced = useDebounced(q, 250);
  const query: JobsQuery = {
    q: qDebounced || undefined,
    integration: integration || undefined,
    state: (state || undefined) as JobsQuery['state'],
    sort: sort as JobsQuery['sort'],
    topLevel: tasks ? undefined : true,
    limit: PAGE,
    offset,
  };
  const jobs = useDataJobs(query);
  const filtered = Boolean(q || integration || state);
  return (
    <>
      <PageHeader
        icon={<Workflow />}
        title="Jobs"
        description="Airflow DAGs and tasks, dbt invocations and models, Spark applications and every other job that reports OpenLineage events."
        actions={
          <ButtonLink to={`${BASE}/setup`} icon={<PlugZap />} size="sm">
            Connect a pipeline
          </ButtonLink>
        }
      />
      <DataNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput
          value={q}
          onChange={(v) => {
            setQ(v);
            setOffset(0);
          }}
          placeholder="Search jobs, namespaces, owners…"
          className="sm:w-80"
        />
        <Select
          inputSize="sm"
          value={integration}
          onChange={(e) => {
            setIntegration(e.target.value);
            setOffset(0);
          }}
          placeholder="All integrations"
          options={(jobs.data?.integrations ?? []).map((i) => ({ value: i, label: integrationLabel(i) }))}
          className="w-40"
        />
        <Select
          inputSize="sm"
          value={state}
          onChange={(e) => {
            setState(e.target.value);
            setOffset(0);
          }}
          placeholder="Any last state"
          options={[
            { value: 'failed', label: 'Failed' },
            { value: 'success', label: 'Succeeded' },
            { value: 'running', label: 'Running' },
            { value: 'aborted', label: 'Aborted' },
            { value: 'never', label: 'Never ran' },
          ]}
          className="w-36"
        />
        <Select
          inputSize="sm"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          options={[
            { value: 'recent', label: 'Recently run' },
            { value: 'failing', label: 'Failing first' },
            { value: 'name', label: 'Name' },
          ]}
          className="w-36"
        />
        <Toggle
          size="sm"
          checked={Boolean(tasks)}
          onChange={(v) => {
            setTasks(v ? '1' : '');
            setOffset(0);
          }}
          label="Show tasks and models"
          className="ml-1"
        />
      </div>
      <QueryState query={jobs}>
        {(data) =>
          data.jobs.length === 0 ? (
            <Card>
              {filtered ? (
                <EmptyState icon={<Workflow />} title="No matching jobs" description="Try another search or clear the filters." />
              ) : (
                <EmptyState
                  icon={<Workflow />}
                  title="No jobs yet"
                  description="Jobs appear when Airflow, dbt, Spark, Dagster or Flink send their first OpenLineage event, or when you upload dbt artifacts."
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
                <JobTable jobs={data.jobs} />
              </Card>
              <Pager total={data.total} offset={offset} count={data.jobs.length} onOffset={setOffset} />
            </>
          )
        }
      </QueryState>
    </>
  );
}

export function JobTable({ jobs, showParent = true }: { jobs: DataJobRow[]; showParent?: boolean }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Job</TH>
        <TH className="w-[150px]">Recent runs</TH>
        <TH className="text-right">Success</TH>
        <TH className="text-right">p50</TH>
        <TH>Last run</TH>
        <TH>Schedule</TH>
        <TH>Owner</TH>
        <TH className="text-right">Issues</TH>
      </THead>
      <tbody>
        {jobs.map((j) => (
          <TR key={j.id} onClick={() => navigate(jobPath(j.id))}>
            <TD className="max-w-[380px]">
              <div className="flex min-w-0 items-center gap-2.5">
                <IntegrationIcon integration={j.integration} />
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-zinc-100" title={j.name}>
                      {showParent && j.parentName && j.name.startsWith(`${j.parentName}.`) ? (
                        <>
                          <span className="text-zinc-500">{j.parentName}.</span>
                          {j.name.slice(j.parentName.length + 1)}
                        </>
                      ) : (
                        j.name
                      )}
                    </span>
                    {j.childCount > 0 && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-zinc-500" title={pluralize(j.childCount, 'task')}>
                        <ListTree className="size-3" />
                        {j.childCount}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-zinc-500">
                    {j.namespace}
                    {j.jobType && <> · {j.jobType.toLowerCase()}</>}
                  </div>
                </div>
              </div>
            </TD>
            <TD>
              <RunStrip runs={j.recent} slots={20} />
            </TD>
            <TD className={`tabular text-right ${rateTone(j.successRate)}`}>{fmtRate(j.successRate)}</TD>
            <TD className="tabular text-right text-zinc-300">{fmtMs(j.p50DurationMs)}</TD>
            <TD>
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <StateDot state={j.lastState} />
                <RelativeTime value={j.lastRunAt} fallback="never" />
              </div>
            </TD>
            <TD className="font-mono text-[11px] text-zinc-400">{j.schedule ?? <span className="text-zinc-700">—</span>}</TD>
            <TD className="max-w-[160px] truncate text-xs">
              <Owner owner={j.owner} />
            </TD>
            <TD className="text-right">{j.openIssues > 0 ? <Badge tone="rose">{j.openIssues}</Badge> : <span className="text-zinc-700">—</span>}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

export function Pager({ total, offset, count, onOffset }: { total: number; offset: number; count: number; onOffset: (v: number) => void }) {
  if (total <= count && offset === 0) return <div className="mt-2 text-right text-xs text-zinc-500">{formatNumber(total)} total</div>;
  return (
    <div className="mt-3 flex items-center justify-end gap-3 text-xs text-zinc-500">
      <span>
        {formatNumber(offset + 1)}–{formatNumber(offset + count)} of {formatNumber(total)}
      </span>
      <Button size="xs" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - PAGE))}>
        Previous
      </Button>
      <Button size="xs" disabled={offset + count >= total} onClick={() => onOffset(offset + PAGE)}>
        Next <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );
}
