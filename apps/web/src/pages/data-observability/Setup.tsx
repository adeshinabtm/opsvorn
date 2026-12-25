import { clsx } from 'clsx';
import { ArrowRight, CheckCircle2, KeyRound, PlugZap, RefreshCw, Warehouse } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { type DataSetupInfo } from '@shared/dataobs';
import { CodeBlock, ErrorState, LoadingState, PageHeader, RelativeTime, Tabs } from '../../components/data';
import { Button, ButtonLink, Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDataSetup } from './api';
import { BASE, DataNav, IntegrationIcon, integrationLabel, noun } from './util';

type Source = 'airflow' | 'dbt' | 'spark' | 'dagster' | 'flink' | 'http';

const KEY = '<YOUR_INGEST_KEY>';
const mono = (s: string) => <span className="font-mono wrap-anywhere text-zinc-300">{s}</span>;

function snippets(info: DataSetupInfo): Record<Source, { intro: ReactNode; files: Array<{ label: string; code: string }> }> {
  const transport = JSON.stringify({ type: 'http', url: info.baseUrl, endpoint: 'api/v1/lineage', auth: { type: 'api_key', apiKey: KEY } });
  return {
    airflow: {
      intro: (
        <>
          Airflow 2.7+ ships OpenLineage as {mono('apache-airflow-providers-openlineage')}. Every DAG run becomes a job run with one child run per task, and
          operators that know their inputs and outputs (SQL, dbt, Spark, transfers) report lineage automatically.
        </>
      ),
      files: [
        { label: 'Install', code: 'pip install apache-airflow-providers-openlineage' },
        {
          label: 'Environment (scheduler and workers)',
          code: [`AIRFLOW__OPENLINEAGE__TRANSPORT='${transport}'`, 'AIRFLOW__OPENLINEAGE__NAMESPACE=airflow-production'].join('\n'),
        },
      ],
    },
    dbt: {
      intro: (
        <>
          Either wrap dbt with {mono('dbt-ol')}, which emits OpenLineage events with model and test results, or upload the artifacts dbt already writes after
          each invocation. Artifact uploads add model timings, test failures and column descriptions from {mono('catalog.json')}.
        </>
      ),
      files: [
        {
          label: 'dbt-ol',
          code: ['pip install openlineage-dbt', '', `export OPENLINEAGE_URL=${info.baseUrl}`, `export OPENLINEAGE_API_KEY=${KEY}`, 'export OPENLINEAGE_NAMESPACE=dbt-production', '', 'dbt-ol build'].join('\n'),
        },
        {
          label: 'Artifact upload (after dbt build, from CI or a cron)',
          code: [
            'jq -n --slurpfile rr target/run_results.json --slurpfile m target/manifest.json \\',
            "  '{run_results: $rr[0], manifest: $m[0]}' \\",
            '| gzip | curl -sS -X POST \\',
            `  "${info.dbtUploadUrl}?job=analytics&schedule=0%206%20*%20*%20*" \\`,
            `  -H "Authorization: Bearer ${KEY}" \\`,
            '  -H "Content-Type: application/json" -H "Content-Encoding: gzip" \\',
            '  --data-binary @-',
          ].join('\n'),
        },
      ],
    },
    spark: {
      intro: (
        <>
          The {mono('openlineage-spark')} listener reports every application and SQL execution with input and output datasets, column lineage and row counts.
          It works on Databricks, EMR, Dataproc and plain {mono('spark-submit')}.
        </>
      ),
      files: [
        {
          label: 'spark-submit',
          code: [
            'spark-submit \\',
            '  --packages io.openlineage:openlineage-spark_2.12:1.30.0 \\',
            '  --conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener \\',
            '  --conf spark.openlineage.transport.type=http \\',
            `  --conf spark.openlineage.transport.url=${info.baseUrl} \\`,
            '  --conf spark.openlineage.transport.endpoint=/api/v1/lineage \\',
            '  --conf spark.openlineage.transport.auth.type=api_key \\',
            `  --conf spark.openlineage.transport.auth.apiKey=${KEY} \\`,
            '  --conf spark.openlineage.namespace=spark-production \\',
            '  job.py',
          ].join('\n'),
        },
      ],
    },
    dagster: {
      intro: (
        <>
          The {mono('openlineage-dagster')} sensor turns Dagster runs and steps into OpenLineage events. It reads the same environment variables as every other
          OpenLineage client.
        </>
      ),
      files: [
        { label: 'Environment', code: [`OPENLINEAGE_URL=${info.baseUrl}`, `OPENLINEAGE_API_KEY=${KEY}`, 'OPENLINEAGE_NAMESPACE=dagster-production'].join('\n') },
        {
          label: 'definitions.py',
          code: [
            'from dagster import Definitions',
            'from openlineage.dagster.sensor import openlineage_sensor',
            '',
            'defs = Definitions(',
            '    jobs=[...],',
            '    sensors=[openlineage_sensor(minimum_interval_seconds=30)],',
            ')',
          ].join('\n'),
        },
      ],
    },
    flink: {
      intro: (
        <>
          {mono('openlineage-flink')} registers a job listener that reports Flink jobs with their Kafka, Iceberg and JDBC sources and sinks. Configure the
          transport in {mono('openlineage.yml')} next to the job, or with the same environment variables.
        </>
      ),
      files: [
        {
          label: 'openlineage.yml',
          code: ['transport:', '  type: http', `  url: ${info.baseUrl}`, '  endpoint: api/v1/lineage', '  auth:', '    type: api_key', `    apiKey: ${KEY}`].join('\n'),
        },
        {
          label: 'Job',
          code: [
            'JobListener listener = OpenLineageFlinkJobListener.builder()',
            '    .executionEnvironment(env)',
            '    .jobNamespace("flink-production")',
            '    .build();',
            'env.registerJobListener(listener);',
          ].join('\n'),
        },
      ],
    },
    http: {
      intro: (
        <>
          Any tool can POST OpenLineage run events: one event, an array, or {mono('{"events": [...]}')}, optionally gzip-compressed. Send {mono('START')} when a
          run begins and {mono('COMPLETE')} or {mono('FAIL')} when it ends; a run that never ends is reported as late.
        </>
      ),
      files: [
        {
          label: 'curl',
          code: [
            `curl -sS -X POST ${info.lineageUrl} \\`,
            `  -H "Authorization: Bearer ${KEY}" -H "Content-Type: application/json" \\`,
            "  -d '{",
            '    "eventType": "COMPLETE",',
            '    "eventTime": "2026-01-01T06:12:00Z",',
            '    "producer": "https://example.com/nightly-export",',
            '    "schemaURL": "https://openlineage.io/spec/2-0-2/OpenLineage.json#/definitions/RunEvent",',
            '    "run": { "runId": "0190a1b2-0000-7000-8000-000000000001" },',
            '    "job": { "namespace": "cron", "name": "nightly_export" },',
            '    "inputs": [{ "namespace": "postgres://db:5432", "name": "shop.public.orders" }],',
            '    "outputs": [{ "namespace": "s3://exports", "name": "orders/daily" }]',
            "  }'",
          ].join('\n'),
        },
      ],
    },
  };
}

const SOURCES: Array<{ value: Source; label: string }> = [
  { value: 'airflow', label: 'Airflow' },
  { value: 'dbt', label: 'dbt' },
  { value: 'spark', label: 'Spark' },
  { value: 'dagster', label: 'Dagster' },
  { value: 'flink', label: 'Flink' },
  { value: 'http', label: 'Any tool (HTTP)' },
];

function Step({ n, title, done, last, children }: { n: number; title: ReactNode; done?: boolean; last?: boolean; children: ReactNode }) {
  return (
    <li className={clsx('relative flex gap-4', !last && 'pb-8')}>
      {!last && <span className="absolute top-8 bottom-0 left-[15px] w-px bg-zinc-800" aria-hidden />}
      <span
        className={clsx(
          'relative flex size-8 shrink-0 items-center justify-center rounded-full border text-[13px] font-semibold',
          done ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-zinc-700 bg-zinc-900 text-zinc-300',
        )}
      >
        {done ? <CheckCircle2 className="size-4" /> : n}
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
        <div className="mt-2 space-y-3 text-[13px] leading-relaxed text-zinc-400">{children}</div>
      </div>
    </li>
  );
}

function SetupGuide({ info }: { info: DataSetupInfo }) {
  const [source, setSource] = useState<Source>('airflow');
  const setup = useDataSetup(true);
  const live = setup.data ?? info;
  const s = snippets(info)[source];
  const receiving = live.producers.length > 0;
  return (
    <Card className="p-6">
      <ol>
        <Step n={1} title="Create an ingest key" done={live.ingestKeys > 0}>
          <p>
            {live.ingestKeys > 0
              ? `You have ${live.ingestKeys} ${noun(live.ingestKeys, 'ingest key')}. Use one per pipeline platform so you can rotate them independently.`
              : 'Create an ingest key for your pipeline platform. Replace <YOUR_INGEST_KEY> below with it.'}
          </p>
          <ButtonLink to="/data-sources/keys" icon={<KeyRound />} size="sm">
            Ingest keys
          </ButtonLink>
        </Step>
        <Step n={2} title="Send OpenLineage events">
          <Tabs<Source> value={source} onChange={setSource} tabs={SOURCES} />
          <p>{s.intro}</p>
          {s.files.map((f) => (
            <CodeBlock key={f.label} label={f.label} code={f.code} wrap />
          ))}
          <p className="text-xs text-zinc-500">
            Events go to {mono(info.lineageUrl)}, the path the OpenLineage HTTP transport and Marquez use, so existing setups only need a new URL and key. The key
            can also be sent as an {mono('X-Opsvorn-Key')} header. Report datasets with the same namespace your warehouse connection uses (for example{' '}
            {mono('postgres://warehouse:5432')}) and Airflow, dbt, Spark and warehouse snapshots join into one lineage graph.
          </p>
        </Step>
        <Step n={3} title="Verify" done={receiving} last>
          {receiving ? (
            <>
              <p className="text-emerald-300">
                Receiving events: {formatNumber(live.jobs)} {noun(live.jobs, 'job')} so far, the last event <RelativeTime value={live.lastEventAt} />.
              </p>
              <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
                {live.producers.map((p) => (
                  <li key={p.producer} className="flex items-center gap-3 px-3 py-2">
                    <IntegrationIcon integration={p.integration} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] text-zinc-200">{integrationLabel(p.integration)}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-500" title={p.producer}>
                        {p.producer}
                      </div>
                    </div>
                    <div className="text-right text-xs text-zinc-500">
                      <div className="tabular-nums text-zinc-300">
                        {formatNumber(p.events)} {noun(p.events, 'event')}
                      </div>
                      <RelativeTime value={p.lastSeen} />
                    </div>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <ButtonLink to={`${BASE}/jobs`} variant="primary" size="sm">
                  Open jobs <ArrowRight className="size-3.5" />
                </ButtonLink>
                <ButtonLink to={`${BASE}/monitors`} size="sm">
                  Add monitors
                </ButtonLink>
              </div>
            </>
          ) : (
            <>
              <p>Trigger a DAG run, a dbt build or a Spark job. Jobs, runs and lineage show up here within seconds of the first event.</p>
              <Button size="sm" icon={<RefreshCw />} loading={setup.isFetching} onClick={() => void setup.refetch()}>
                Check again
              </Button>
            </>
          )}
        </Step>
      </ol>
    </Card>
  );
}

export default function Setup() {
  useDocumentTitle('Connect a pipeline · Data observability');
  const setup = useDataSetup();
  return (
    <>
      <PageHeader
        icon={<PlugZap />}
        title="Connect a pipeline"
        description="Data jobs, lineage and data quality arrive as OpenLineage events, the open standard Airflow, dbt, Spark, Dagster and Flink already speak."
        actions={
          <ButtonLink to={`${BASE}/warehouses`} icon={<Warehouse />} size="sm">
            Connect a warehouse
          </ButtonLink>
        }
      />
      <DataNav />
      {setup.isLoading ? (
        <LoadingState />
      ) : setup.error ? (
        <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />
      ) : setup.data ? (
        <SetupGuide info={setup.data} />
      ) : null}
    </>
  );
}
