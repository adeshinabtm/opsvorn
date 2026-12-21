// Builders for OpenLineage events shaped like the ones real producers send (Airflow provider, dbt-ol,
// the Spark listener, Dagster). Used by the demo seed and the tests.
import { randomUUID } from 'node:crypto';

export const SCHEMA_URL = 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/RunEvent';
export const PRODUCERS = {
  airflow: 'https://github.com/apache/airflow/tree/providers-openlineage/1.14.0',
  dbt: 'https://github.com/OpenLineage/OpenLineage/tree/1.24.2/integration/dbt',
  spark: 'https://github.com/OpenLineage/OpenLineage/tree/1.24.2/integration/spark',
  dagster: 'https://github.com/OpenLineage/OpenLineage/tree/1.24.2/integration/dagster',
  flink: 'https://github.com/OpenLineage/OpenLineage/tree/1.24.2/integration/flink',
} as const;

const facetBase = (producer: string, facet: string) => ({ _producer: producer, _schemaURL: `https://openlineage.io/spec/facets/1-0-0/${facet}.json` });

export interface SampleColumnInput {
  namespace: string;
  name: string;
  field: string;
  /** `DIRECT/IDENTITY`, `DIRECT/AGGREGATION`, `INDIRECT/FILTER` … */
  transformation?: string;
}

export interface SampleDataset {
  namespace: string;
  name: string;
  /** [name, type] pairs (schema facet). */
  fields?: Array<[string, string]>;
  rows?: number;
  bytes?: number;
  /** Output column → the input columns it is derived from (columnLineage facet). */
  columnLineage?: Record<string, SampleColumnInput[]>;
  columnMetrics?: Record<string, { nullCount?: number; distinctCount?: number; count?: number; min?: number; max?: number }>;
  assertions?: Array<{ assertion: string; success: boolean; column?: string; severity?: string; message?: string; failures?: number }>;
  owner?: string;
  description?: string;
}

export interface SampleRun {
  producer: string;
  namespace: string;
  name: string;
  runId?: string;
  start: number;
  /** End time; omit (or null) for a run that is still running. */
  end?: number | null;
  outcome?: 'COMPLETE' | 'FAIL' | 'ABORT';
  parent?: { runId: string; namespace: string; name: string } | null;
  root?: { runId: string; namespace: string; name: string } | null;
  jobType?: { integration: string; jobType: string; processingType?: string };
  inputs?: SampleDataset[];
  outputs?: SampleDataset[];
  error?: string;
  stackTrace?: string;
  /** Airflow try number. */
  attempt?: number;
  /** Airflow upstream task ids. */
  upstream?: string[];
  /** Marks the run as an Airflow DAG run with this DAG metadata. */
  dag?: { schedule: string; owner?: string; tags?: string[]; description?: string };
  sql?: string;
  owner?: string;
  description?: string;
  nominal?: { start: number; end?: number };
}

function dataset(d: SampleDataset, role: 'input' | 'output', producer: string): Record<string, unknown> {
  const facets: Record<string, unknown> = {};
  if (d.fields) facets.schema = { ...facetBase(producer, 'SchemaDatasetFacet'), fields: d.fields.map(([name, type]) => ({ name, type })) };
  if (d.columnLineage) {
    facets.columnLineage = {
      ...facetBase(producer, 'ColumnLineageDatasetFacet'),
      fields: Object.fromEntries(
        Object.entries(d.columnLineage).map(([field, inputs]) => [
          field,
          {
            inputFields: inputs.map((i) => {
              const [type, subtype] = (i.transformation ?? 'DIRECT/IDENTITY').split('/');
              return { namespace: i.namespace, name: i.name, field: i.field, transformations: [{ type, subtype, description: '', masking: false }] };
            }),
          },
        ]),
      ),
    };
  }
  if (d.owner) facets.ownership = { ...facetBase(producer, 'OwnershipDatasetFacet'), owners: [{ name: d.owner, type: 'team' }] };
  if (d.description) facets.documentation = { ...facetBase(producer, 'DocumentationDatasetFacet'), description: d.description };
  facets.dataSource = { ...facetBase(producer, 'DatasourceDatasetFacet'), name: d.namespace, uri: d.namespace };
  const out: Record<string, unknown> = { namespace: d.namespace, name: d.name, facets };
  if (role === 'output' && (d.rows !== undefined || d.bytes !== undefined)) {
    out.outputFacets = { outputStatistics: { ...facetBase(producer, 'OutputStatisticsOutputDatasetFacet'), rowCount: d.rows, size: d.bytes } };
  }
  if (d.columnMetrics || d.assertions) {
    const io: Record<string, unknown> = {};
    if (d.columnMetrics) io.dataQualityMetrics = { ...facetBase(producer, 'DataQualityMetricsInputDatasetFacet'), rowCount: d.rows, columnMetrics: d.columnMetrics };
    if (d.assertions) io.dataQualityAssertions = { ...facetBase(producer, 'DataQualityAssertionsDatasetFacet'), assertions: d.assertions };
    if (role === 'input') out.inputFacets = io;
    else out.outputFacets = { ...((out.outputFacets as Record<string, unknown>) ?? {}), ...io };
  }
  return out;
}

/** The START and (unless still running) COMPLETE/FAIL/ABORT events of one run. */
export function sampleRunEvents(r: SampleRun): Array<Record<string, unknown>> {
  const runId = r.runId ?? randomUUID();
  const jobFacets: Record<string, unknown> = {};
  if (r.jobType) jobFacets.jobType = { ...facetBase(r.producer, 'JobTypeJobFacet'), processingType: 'BATCH', ...r.jobType };
  if (r.sql) jobFacets.sql = { ...facetBase(r.producer, 'SQLJobFacet'), query: r.sql };
  if (r.owner) jobFacets.ownership = { ...facetBase(r.producer, 'OwnershipJobFacet'), owners: [{ name: r.owner }] };
  if (r.description) jobFacets.documentation = { ...facetBase(r.producer, 'DocumentationJobFacet'), description: r.description };
  const runFacets: Record<string, unknown> = {};
  if (r.parent) {
    runFacets.parent = {
      ...facetBase(r.producer, 'ParentRunFacet'),
      run: { runId: r.parent.runId },
      job: { namespace: r.parent.namespace, name: r.parent.name },
      ...(r.root ? { root: { run: { runId: r.root.runId }, job: { namespace: r.root.namespace, name: r.root.name } } } : {}),
    };
  }
  if (r.nominal) runFacets.nominalTime = { ...facetBase(r.producer, 'NominalTimeRunFacet'), nominalStartTime: new Date(r.nominal.start).toISOString(), ...(r.nominal.end ? { nominalEndTime: new Date(r.nominal.end).toISOString() } : {}) };
  if (r.dag) {
    runFacets.airflowDagRun = {
      ...facetBase(r.producer, 'AirflowDagRunFacet'),
      dag: { dag_id: r.name, schedule_interval: r.dag.schedule, owner: r.dag.owner ?? 'airflow', tags: JSON.stringify(r.dag.tags ?? []), description: r.dag.description ?? '' },
      dagRun: { run_id: `scheduled__${new Date(r.nominal?.start ?? r.start).toISOString()}`, run_type: 'scheduled' },
    };
  } else if (r.attempt !== undefined || r.upstream) {
    runFacets.airflow = {
      ...facetBase(r.producer, 'AirflowRunFacet'),
      taskInstance: { try_number: r.attempt ?? 1 },
      task: { upstream_task_ids: `[${(r.upstream ?? []).map((u) => `'${u}'`).join(', ')}]`, operator_class: 'PythonOperator' },
    };
  }
  const base = (eventType: string, eventTime: number, extraRun: Record<string, unknown> = {}) => ({
    eventType,
    eventTime: new Date(eventTime).toISOString(),
    producer: r.producer,
    schemaURL: SCHEMA_URL,
    run: { runId, facets: { ...runFacets, ...extraRun } },
    job: { namespace: r.namespace, name: r.name, facets: jobFacets },
    inputs: (r.inputs ?? []).map((d) => dataset(d, 'input', r.producer)),
    outputs: (r.outputs ?? []).map((d) => dataset(d, 'output', r.producer)),
  });
  const events = [base('START', r.start)];
  if (r.end !== undefined && r.end !== null) {
    const outcome = r.outcome ?? (r.error ? 'FAIL' : 'COMPLETE');
    const err = r.error ? { errorMessage: { ...facetBase(r.producer, 'ErrorMessageRunFacet'), message: r.error, programmingLanguage: 'python', ...(r.stackTrace ? { stackTrace: r.stackTrace } : {}) } } : {};
    events.push(base(outcome, r.end, err));
  }
  return events;
}
