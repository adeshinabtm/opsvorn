import { clsx } from 'clsx';
import { ArrowRight, BarChart3, ChevronRight, Database, FlaskConical, GitFork, Pencil, Radar, RotateCcw, TableProperties } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { datasetShortName, type DatasetDetail as Detail, type TestSummary } from '@shared/dataobs';
import { CodeBlock, CopyButton, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatBytes, formatCompact, formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { DATA_KEY, dataApi, useDataset, type DatasetPatch } from './api';
import { VolumeChart } from './charts';
import { IssueTable } from './Issues';
import { SchemaChangeItem } from './Overview';
import { DatasetRefList, EntityMonitors, JobRefList, json } from './parts';
import { ASSERTION_FILL, AssertionBadge, BASE, DataNav, datasetPath, HealthBadge, lineagePath, noun, Owner, platformLabel, PlatformIcon, Tags, useParam } from './util';

type Tab = 'overview' | 'schema' | 'quality' | 'columns' | 'monitors';

export default function DatasetDetail() {
  const { id = '' } = useParams();
  const ds = useDataset(id);
  useDocumentTitle(ds.data ? datasetShortName(ds.data.dataset.name) : 'Dataset');
  return (
    <QueryState
      query={ds}
      loading={
        <>
          <PageHeader title="Dataset" back={{ to: `${BASE}/datasets`, label: 'Datasets' }} />
          <DataNav />
        </>
      }
    >
      {(d) => <DatasetBody d={d} />}
    </QueryState>
  );
}

function DatasetBody({ d }: { d: Detail }) {
  const { dataset } = d;
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState(false);
  const [tabRaw, setTab] = useParam('tab', 'overview');
  const tab = (['overview', 'schema', 'quality', 'columns', 'monitors'].includes(tabRaw) ? tabRaw : 'overview') as Tab;
  const counted = d.versions.filter((v) => v.rowCount !== null);
  const last = counted.at(-1);
  const prev = counted.at(-2);
  const delta = last && prev && prev.rowCount ? ((last.rowCount! - prev.rowCount) / prev.rowCount) * 100 : null;
  const lastWriter = d.versions.at(-1)?.jobName;
  const failingTests = d.tests.filter((t) => t.latestStatus === 'fail' || t.latestStatus === 'error').length;
  const failingChecks = d.checks.filter((c) => c.lastStatus === 'fail' || c.lastStatus === 'error').length;
  const qualityCount = d.tests.length + d.checks.length;
  const openIssues = d.issues.filter((i) => i.status === 'open').length;
  const tabs: Array<{ value: Tab; label: string; count?: number | null }> = [
    { value: 'overview', label: 'Overview' },
    { value: 'schema', label: 'Schema', count: d.fields.length },
    { value: 'quality', label: 'Quality', count: qualityCount + d.columns.length || null },
    { value: 'columns', label: 'Column lineage', count: d.columnLineage.length || null },
    { value: 'monitors', label: 'Monitors', count: d.monitors.length },
  ];
  return (
    <>
      <PageHeader
        icon={<PlatformIcon platform={dataset.platform} />}
        back={{ to: `${BASE}/datasets`, label: 'Datasets' }}
        title={datasetShortName(dataset.name)}
        description={dataset.description || undefined}
        meta={
          <>
            <HealthBadge health={dataset.health} />
            <Badge tone="slate">{platformLabel(dataset.platform)}</Badge>
            <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-zinc-500">
              <span className="truncate">
                {dataset.namespace}/{dataset.name}
              </span>
              <CopyButton text={dataset.name} size="xs" />
            </span>
            <span className="text-xs">
              <Owner owner={dataset.owner} />
            </span>
            <Tags tags={dataset.tags} />
          </>
        }
        actions={
          <>
            <ButtonLink to={lineagePath(`dataset:${dataset.id}`)} size="sm" icon={<GitFork />}>
              Lineage
            </ButtonLink>
            <ButtonLink to={`${BASE}/monitors?new=freshness&entity=${dataset.id}`} size="sm" icon={<Radar />}>
              Monitor
            </ButtonLink>
            {canEdit && (
              <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
          </>
        }
      />
      <DataNav />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <Stat
            label="Last updated"
            value={<RelativeTime value={dataset.lastUpdatedAt} fallback="never" />}
            sub={lastWriter ? `by ${lastWriter}` : undefined}
            tone={dataset.health === 'stale' ? 'amber' : 'neutral'}
          />
          <Stat
            label="Rows"
            value={dataset.rowCount === null ? '—' : formatCompact(dataset.rowCount)}
            sub={delta === null ? (dataset.bytes !== null ? formatBytes(dataset.bytes) : undefined) : `${delta >= 0 ? '+' : ''}${delta.toFixed(Math.abs(delta) < 10 ? 1 : 0)}% vs previous write`}
          />
          <Stat
            label="Columns"
            value={formatNumber(dataset.fieldCount)}
            sub={dataset.lastSchemaChangeAt ? `v${dataset.schemaVersion}, changed ${formatDateTime(dataset.lastSchemaChangeAt, { hour: undefined, minute: undefined })}` : `v${dataset.schemaVersion}`}
            tone={dataset.lastChangeBreaking ? 'amber' : 'neutral'}
          />
          <Stat
            label="Quality"
            value={qualityCount ? `${qualityCount - failingTests - failingChecks} / ${qualityCount}` : '—'}
            sub={qualityCount ? `${failingTests + failingChecks} failing` : 'No tests or checks'}
            tone={failingTests + failingChecks ? 'rose' : qualityCount ? 'emerald' : 'neutral'}
          />
          <Stat label="Open issues" value={formatNumber(openIssues)} sub={`${d.monitors.length} ${noun(d.monitors.length, 'monitor')}`} tone={openIssues ? 'rose' : 'emerald'} />
        </div>

        <div>
          <Tabs<Tab> tabs={tabs} value={tab} onChange={setTab} className="mb-4" />
          {tab === 'overview' && <OverviewTab d={d} />}
          {tab === 'schema' && <SchemaTab d={d} />}
          {tab === 'quality' && <QualityTab d={d} />}
          {tab === 'columns' && <ColumnLineage d={d} />}
          {tab === 'monitors' && (
            <div className="space-y-5">
              <SectionCard title="Monitors" icon={<Radar />} bodyClassName="p-0">
                <EntityMonitors
                  monitors={d.monitors}
                  create={[
                    { template: 'freshness', label: 'Freshness', entity: dataset.id },
                    { template: 'volume', label: 'Row count anomaly', entity: dataset.id },
                    { template: 'schema-breaking', label: 'Breaking schema change', entity: dataset.id },
                    { template: 'dbt-tests', label: 'Test failures', entity: dataset.id },
                    { template: 'null-rate', label: 'Null rate', entity: dataset.id },
                  ]}
                />
              </SectionCard>
              {d.issues.length > 0 && (
                <SectionCard title="Issues" bodyClassName="p-0">
                  <IssueTable issues={d.issues} showEntity={false} />
                </SectionCard>
              )}
            </div>
          )}
        </div>
      </div>
      {editing && <EditDataset d={d} onClose={() => setEditing(false)} />}
    </>
  );
}

function OverviewTab({ d }: { d: Detail }) {
  const { dataset } = d;
  const [facets, setFacets] = useState(false);
  return (
    <div className="space-y-5">
      <SectionCard title="Volume" icon={<BarChart3 />} description="Rows after each write. Violet marks writes that changed the schema; click a bar to open the run.">
        {d.versions.filter((v) => v.rowCount !== null).length >= 2 ? (
          <VolumeChart versions={d.versions} />
        ) : (
          <div className="py-10 text-center text-xs text-zinc-500">Row counts appear once producers report output statistics (OpenLineage outputStatistics or dbt adapter responses).</div>
        )}
      </SectionCard>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <SectionCard title="Upstream" description="Datasets this one is built from." bodyClassName="p-0">
          <DatasetRefList items={d.upstream} empty="No upstream datasets." />
        </SectionCard>
        <SectionCard title="Downstream" description="Datasets built from this one." bodyClassName="p-0">
          <DatasetRefList items={d.downstream} empty="Nothing downstream." />
        </SectionCard>
        <SectionCard title="Written by" bodyClassName="p-0">
          <JobRefList items={d.producers} empty="No job writes this dataset." />
        </SectionCard>
        <SectionCard title="Read by" bodyClassName="p-0">
          <JobRefList items={d.consumers} empty="No job reads this dataset." />
        </SectionCard>
      </div>
      <SectionCard
        title="Details"
        icon={<Database />}
        actions={
          Object.keys(dataset.facets).length > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => setFacets((v) => !v)}>
              {facets ? 'Hide facets' : 'Show facets'}
            </Button>
          ) : undefined
        }
      >
        <DescriptionList
          items={[
            ['Namespace', <span className="font-mono text-xs break-all">{dataset.namespace}</span>],
            ['Name', <span className="font-mono text-xs break-all">{dataset.name}</span>],
            ['Platform', platformLabel(dataset.platform)],
            dataset.dataSource ? ['Data source', <span className="font-mono text-xs break-all">{dataset.dataSource}</span>] : null,
            dataset.bytes !== null ? ['Size', formatBytes(dataset.bytes)] : null,
            ['Schema version', `v${dataset.schemaVersion}`],
          ]}
        />
        {facets && <CodeBlock code={json(dataset.facets)} label="json" className="mt-4" />}
      </SectionCard>
    </div>
  );
}

function SchemaTab({ d }: { d: Detail }) {
  const latest = d.schemaHistory[0];
  const added = new Set(latest?.added.map((f) => f.name) ?? []);
  const retyped = new Map(latest?.retyped.map((f) => [f.name, f.from]) ?? []);
  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <SectionCard title="Columns" icon={<TableProperties />} bodyClassName="p-0">
        {d.fields.length ? (
          <Table>
            <THead>
              <TH>Column</TH>
              <TH>Type</TH>
              <TH>Description</TH>
            </THead>
            <tbody>
              {d.fields.map((f) => (
                <TR key={f.name}>
                  <TD className="font-mono text-[12px] text-zinc-100">
                    {f.name}
                    {added.has(f.name) && (
                      <Badge tone="emerald" className="ml-2">
                        new
                      </Badge>
                    )}
                  </TD>
                  <TD className="font-mono text-[12px] text-zinc-400">
                    {retyped.has(f.name) && <span className="mr-1 text-amber-300/80 line-through">{retyped.get(f.name)}</span>}
                    {f.type || '—'}
                  </TD>
                  <TD className="max-w-[360px] truncate text-xs text-zinc-500" title={f.description}>
                    {f.description || '—'}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact title="No schema reported" description="Producers send the schema facet with their inputs and outputs; dbt reports it from catalog.json." />
        )}
      </SectionCard>
      <SectionCard title="Schema history" description="Every change Opsvorn observed, newest first." bodyClassName="p-0">
        {d.schemaHistory.length ? (
          <ul className="divide-y divide-zinc-800/60">
            {d.schemaHistory.map((s) => (
              <SchemaChangeItem key={s.id} change={s} showDataset={false} />
            ))}
          </ul>
        ) : (
          <div className="px-4 py-8 text-center text-xs text-zinc-500">No changes since Opsvorn first saw this dataset.</div>
        )}
      </SectionCard>
    </div>
  );
}

function TestHistory({ t }: { t: TestSummary }) {
  return (
    <div className="flex items-center gap-[3px]" title={`${t.passes} passed, ${t.failures} failed`}>
      {Array.from({ length: Math.max(0, 20 - t.history.length) }).map((_, i) => (
        <span key={`e${i}`} className="h-3.5 w-[5px] rounded-[1px] bg-zinc-800/80" />
      ))}
      {t.history.map((s, i) => (
        <span key={i} className="h-3.5 w-[5px] rounded-[1px]" style={{ background: ASSERTION_FILL[s] }} />
      ))}
    </div>
  );
}

function QualityTab({ d }: { d: Detail }) {
  const tests = [...d.tests].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return (
    <div className="space-y-5">
      <SectionCard
        title="Tests and assertions"
        icon={<FlaskConical />}
        description="dbt tests and OpenLineage data-quality assertions, with the last 20 results. Tests that flip between pass and fail are marked flaky."
        bodyClassName="p-0"
      >
        {tests.length ? (
          <Table>
            <THead>
              <TH className="w-24">Latest</TH>
              <TH>Test</TH>
              <TH>Column</TH>
              <TH>History</TH>
              <TH>Last run</TH>
              <TH>Message</TH>
            </THead>
            <tbody>
              {tests.map((t) => (
                <TR key={`${t.name}-${t.column ?? ''}`}>
                  <TD>
                    <AssertionBadge status={t.latestStatus} />
                  </TD>
                  <TD className="max-w-[300px]">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-[12px] text-zinc-100" title={t.name}>
                        {t.name}
                      </span>
                      {t.flaky && (
                        <Badge tone="violet" title="Alternated between pass and fail in recent runs.">
                          flaky
                        </Badge>
                      )}
                    </div>
                  </TD>
                  <TD className="font-mono text-[12px] text-zinc-400">{t.column ?? '—'}</TD>
                  <TD>
                    <TestHistory t={t} />
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-400">
                    <RelativeTime value={t.lastRunAt} />
                  </TD>
                  <TD className="max-w-[320px] truncate text-xs text-zinc-500" title={t.message}>
                    {t.message || '—'}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<FlaskConical />} title="No tests yet" description="Run dbt tests with dbt-ol, or upload run_results.json, to see results here." />
        )}
      </SectionCard>

      {d.columns.length > 0 && (
        <SectionCard title="Column profile" description="Latest column statistics reported by producers (OpenLineage column metrics) or warehouse checks." bodyClassName="p-0">
          <Table>
            <THead>
              <TH>Column</TH>
              <TH className="text-right">Rows</TH>
              <TH className="text-right">Nulls</TH>
              <TH className="text-right">Null rate</TH>
              <TH className="text-right">Distinct</TH>
              <TH className="text-right">Min</TH>
              <TH className="text-right">Max</TH>
              <TH>Measured</TH>
            </THead>
            <tbody>
              {d.columns.map((c) => (
                <TR key={c.column}>
                  <TD className="font-mono text-[12px] text-zinc-100">{c.column}</TD>
                  <TD className="tabular text-right text-zinc-300">{num(c.count)}</TD>
                  <TD className="tabular text-right text-zinc-300">{num(c.nullCount)}</TD>
                  <TD className={clsx('tabular text-right', c.nullRate !== null && c.nullRate > 5 ? 'text-amber-300' : 'text-zinc-300')}>
                    {c.nullRate === null ? '—' : `${c.nullRate < 1 && c.nullRate > 0 ? c.nullRate.toFixed(2) : Math.round(c.nullRate * 10) / 10}%`}
                  </TD>
                  <TD className="tabular text-right text-zinc-300">{num(c.distinctCount)}</TD>
                  <TD className="tabular text-right text-zinc-300">{num(c.min)}</TD>
                  <TD className="tabular text-right text-zinc-300">{num(c.max)}</TD>
                  <TD className="text-xs text-zinc-500">
                    <RelativeTime value={c.at} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </SectionCard>
      )}

      <SectionCard
        title="Warehouse checks"
        description="SQL checks Opsvorn runs against the warehouse on a schedule."
        bodyClassName="p-0"
        actions={
          <ButtonLink to={`${BASE}/warehouses`} size="xs">
            Warehouses
          </ButtonLink>
        }
      >
        {d.checks.length ? (
          <ul className="divide-y divide-zinc-800/60">
            {d.checks.map((c) => (
              <li key={c.id}>
                <Link to={`${BASE}/warehouses/${c.connectionId}?check=${c.id}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/30">
                  {c.lastStatus ? <AssertionBadge status={c.lastStatus} /> : <Badge>pending</Badge>}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-zinc-100">{c.name}</div>
                    <div className="truncate text-xs text-zinc-500">{c.lastMessage || `${c.type} on ${c.table}`}</div>
                  </div>
                  <RelativeTime value={c.lastRunAt} fallback="not run yet" className="shrink-0 text-xs text-zinc-500" />
                  <ChevronRight className="size-4 text-zinc-600" />
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <div className="px-4 py-6 text-center text-xs text-zinc-500">
            No checks. Connect the warehouse under <Link to={`${BASE}/warehouses`} className="text-accent-300 hover:text-accent-200">Warehouses</Link> to add freshness, row count and null checks.
          </div>
        )}
      </SectionCard>
    </div>
  );
}

const rank = (t: TestSummary) => (t.latestStatus === 'fail' || t.latestStatus === 'error' ? 0 : t.flaky ? 1 : t.latestStatus === 'warn' ? 2 : 3);
const num = (v: number | null) => (v === null ? '—' : Number.isInteger(v) ? formatNumber(v) : formatNumber(Math.round(v * 100) / 100));

function ColumnLineage({ d }: { d: Detail }) {
  const self = `dataset:${d.dataset.id}`;
  const names = useMemo(() => {
    const m = new Map<string, { id: string; name: string }>();
    for (const x of [...d.upstream, ...d.downstream]) m.set(`dataset:${x.id}`, { id: x.id, name: x.name });
    m.set(self, { id: d.dataset.id, name: d.dataset.name });
    return m;
  }, [d, self]);
  const inbound = d.columnLineage.filter((e) => e.toDataset === self);
  const outbound = d.columnLineage.filter((e) => e.fromDataset === self && e.toDataset !== self);
  const ref = (node: string, field: string) => {
    const x = names.get(node);
    return (
      <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[12px]">
        {x ? (
          <Link to={datasetPath(x.id)} className="truncate text-zinc-400 hover:text-accent-200" title={x.name}>
            {datasetShortName(x.name)}
          </Link>
        ) : (
          <span className="truncate text-zinc-500">{node.replace(/^dataset:/, '')}</span>
        )}
        <span className="text-zinc-600">.</span>
        <span className="text-zinc-100">{field}</span>
      </span>
    );
  };
  if (!d.columnLineage.length)
    return (
      <Card>
        <EmptyState
          compact
          icon={<GitFork />}
          title="No column lineage"
          description="Column lineage comes from the OpenLineage columnLineage facet (Spark, dbt-ol, Airflow SQL operators) and from dbt column descriptions."
        />
      </Card>
    );
  const table = (title: string, edges: typeof inbound, description: string) => (
    <SectionCard
      title={title}
      description={description}
      bodyClassName="p-0"
      actions={
        <ButtonLink to={`${lineagePath(self)}&sel=${encodeURIComponent(self)}`} size="xs" icon={<GitFork />}>
          Show in graph
        </ButtonLink>
      }
    >
      <Table>
        <THead>
          <TH>From</TH>
          <TH className="w-8" />
          <TH>To</TH>
          <TH>Transformation</TH>
        </THead>
        <tbody>
          {edges.map((e, i) => (
            <TR key={i}>
              <TD className="max-w-[320px]">{ref(e.fromDataset, e.fromField)}</TD>
              <TD>
                <ArrowRight className="size-3.5 text-zinc-600" />
              </TD>
              <TD className="max-w-[320px]">{ref(e.toDataset, e.toField)}</TD>
              <TD className="text-xs text-zinc-500">{e.transformation || '—'}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
  return (
    <div className="space-y-5">
      {inbound.length > 0 && table('Where these columns come from', inbound, 'Upstream columns each column of this dataset is derived from.')}
      {outbound.length > 0 && table('Where these columns go', outbound, 'Downstream columns derived from this dataset.')}
    </div>
  );
}

type ManualField = 'description' | 'owner' | 'tags';

function EditDataset({ d, onClose }: { d: Detail; onClose: () => void }) {
  const { dataset } = d;
  const [owner, setOwner] = useState(dataset.owner);
  const [tags, setTags] = useState(dataset.tags);
  const [description, setDescription] = useState(dataset.description);
  const [reset, setReset] = useState<ManualField[]>([]);
  const save = useAction((patch: DatasetPatch) => dataApi.updateDataset(dataset.id, patch), { invalidate: [DATA_KEY], success: 'Dataset updated', onSuccess: onClose });
  const fromSource = (f: ManualField) => reset.includes(f);
  const resetAside = (f: ManualField): ReactNode =>
    dataset.manual.includes(f) ? (
      <button
        type="button"
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-200"
        onClick={() => setReset((r) => (r.includes(f) ? r.filter((x) => x !== f) : [...r, f]))}
        title="Edited in Opsvorn. Reset to let producers (dbt, OpenLineage) set this again."
      >
        <RotateCcw className="size-3" />
        {fromSource(f) ? 'Keep my value' : 'Use the reported value'}
      </button>
    ) : undefined;
  const submit = () => {
    const patch: DatasetPatch = {};
    if (reset.length) patch.reset = reset;
    if (!fromSource('owner') && owner !== dataset.owner) patch.owner = owner.trim();
    if (!fromSource('tags') && tags.join('\n') !== dataset.tags.join('\n')) patch.tags = tags;
    if (!fromSource('description') && description !== dataset.description) patch.description = description;
    if (!Object.keys(patch).length) return onClose();
    save.mutate(patch);
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit ${datasetShortName(dataset.name)}`}
      description="Values set here win over what producers report, until you reset them."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Owner" hint="Shown on issues and used in impact analysis." aside={resetAside('owner')}>
          <Input value={fromSource('owner') ? '' : owner} placeholder={fromSource('owner') ? 'Reported value' : 'analytics'} disabled={fromSource('owner')} onChange={(e) => setOwner(e.target.value)} />
        </Field>
        <Field label="Tags" aside={resetAside('tags')}>
          {fromSource('tags') ? <Input disabled placeholder="Reported value" /> : <TagInput value={tags} onChange={setTags} />}
        </Field>
        <Field label="Description" aside={resetAside('description')}>
          <Textarea
            rows={3}
            value={fromSource('description') ? '' : description}
            placeholder={fromSource('description') ? 'Reported value' : 'What this table holds'}
            disabled={fromSource('description')}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
      </div>
    </Modal>
  );
}
