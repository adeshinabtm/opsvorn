// dbt artifacts (run_results.json + manifest.json, optionally catalog.json) → normalized run events:
// one parent run for the invocation and one child run per model, seed and snapshot, with lineage
// from depends_on, schemas from the catalog (or manifest columns), row counts from the adapter
// response and every test as a data-quality assertion on the dataset it tests.
import { datasetShortName, type DatasetField } from '../../shared/dataobs';
import type { NormAssertion, NormDataset, NormEvent, NormJob, NormRunEvent } from './openlineage';
import { DAY, asNumber, asRecord, asString, toDate, uuidFrom } from './util';

export interface DbtUpload {
  runResults: Record<string, unknown>;
  manifest: Record<string, unknown> | null;
  catalog: Record<string, unknown> | null;
  /** Dataset namespace (`postgres://warehouse:5432`), so tables line up with other producers. */
  namespace?: string | null;
  /** Job namespace and pipeline name (default: `dbt` and the project name). */
  jobNamespace?: string | null;
  job?: string | null;
  schedule?: string | null;
}

export interface DbtConversion {
  events: NormEvent[];
  invocationId: string;
  job: string;
  runs: number;
  tests: number;
  failures: number;
  keyPrefix: string;
}

const PRODUCER = 'https://opsvorn.com/dbt-artifacts';
const RUN_TYPES = new Set(['model', 'seed', 'snapshot']);
const FAILED = new Set(['error', 'runtime error', 'fail']);

/** Reads the upload body: `{run_results, manifest, catalog?}` (camelCase also accepted). */
export function readDbtUpload(body: unknown, query: Record<string, unknown> = {}): DbtUpload | string {
  const b = asRecord(body);
  const runResults = asRecord(b.run_results ?? b.runResults);
  if (!Object.keys(runResults).length) return 'run_results is required (the contents of target/run_results.json)';
  if (!Array.isArray(runResults.results)) return 'run_results.results must be an array';
  if (!asString(asRecord(runResults.metadata).invocation_id)) return 'run_results.metadata.invocation_id is missing';
  const manifest = asRecord(b.manifest);
  const catalog = asRecord(b.catalog);
  const pick = (k: string) => asString(b[k] ?? query[k]).trim() || null;
  return {
    runResults,
    manifest: Object.keys(manifest).length ? manifest : null,
    catalog: Object.keys(catalog).length ? catalog : null,
    namespace: pick('namespace'),
    jobNamespace: pick('jobNamespace') ?? pick('job_namespace'),
    job: pick('job'),
    schedule: pick('schedule'),
  };
}

interface NodeInfo {
  uniqueId: string;
  resourceType: string;
  name: string;
  database: string;
  schema: string;
  alias: string;
  description: string;
  owner: string;
  tags: string[];
  columns: DatasetField[];
  dependsOn: string[];
  sql: string;
  path: string;
  materialized: string;
  testName: string;
  testColumn: string | null;
  attachedNode: string | null;
  severity: string;
  packageName: string;
}

const unquote = (s: string) => s.replace(/["`[\]]/g, '');

function nodeInfo(uniqueId: string, raw: unknown, relationName?: string): NodeInfo {
  const n = asRecord(raw);
  const config = asRecord(n.config);
  const meta = { ...asRecord(config.meta), ...asRecord(n.meta) };
  const owner = asString(meta.owner) || (Array.isArray(meta.owners) ? meta.owners.map(asString).filter(Boolean).join(', ') : '') || asString(asRecord(n.group).owner);
  const columns = Object.values(asRecord(n.columns))
    .map((c) => asRecord(c))
    .filter((c) => asString(c.name))
    .map((c) => ({ name: asString(c.name), type: asString(c.data_type).toUpperCase() || 'UNKNOWN', ...(asString(c.description) ? { description: asString(c.description).slice(0, 500) } : {}) }));
  const resourceType = asString(n.resource_type) || uniqueId.split('.')[0] || 'model';
  let database = asString(n.database);
  let schema = asString(n.schema);
  let alias = asString(n.alias) || asString(n.identifier) || asString(n.name);
  if ((!schema || !alias) && relationName) {
    const parts = unquote(relationName).split('.');
    alias = parts.pop() ?? alias;
    schema = parts.pop() ?? schema;
    database = parts.pop() ?? database;
  }
  const testMeta = asRecord(n.test_metadata);
  const deps = asRecord(n.depends_on);
  return {
    uniqueId,
    resourceType,
    name: asString(n.name) || uniqueId.split('.').slice(2).join('.') || uniqueId,
    database,
    schema,
    alias,
    description: asString(n.description).slice(0, 2000),
    owner: owner.slice(0, 200),
    tags: (Array.isArray(n.tags) ? n.tags : []).map(asString).filter(Boolean).slice(0, 30),
    columns,
    dependsOn: (Array.isArray(deps.nodes) ? deps.nodes : []).map(asString).filter(Boolean),
    sql: (asString(n.compiled_code) || asString(n.compiled_sql) || asString(n.raw_code) || asString(n.raw_sql)).slice(0, 64 * 1024),
    path: asString(n.original_file_path),
    materialized: asString(config.materialized),
    testName: asString(testMeta.name),
    testColumn: asString(n.column_name) || asString(asRecord(testMeta.kwargs).column_name) || null,
    attachedNode: asString(n.attached_node) || null,
    severity: asString(config.severity).toLowerCase() || 'error',
    packageName: asString(n.package_name),
  };
}

function catalogFields(catalog: Record<string, unknown> | null, uniqueId: string): DatasetField[] | null {
  if (!catalog) return null;
  const entry = asRecord(asRecord(catalog.nodes)[uniqueId] ?? asRecord(catalog.sources)[uniqueId]);
  const cols = Object.values(asRecord(entry.columns)).map((c) => asRecord(c));
  if (!cols.length) return null;
  return cols
    .sort((a, b) => (asNumber(a.index) ?? 0) - (asNumber(b.index) ?? 0))
    .map((c) => ({ name: asString(c.name), type: asString(c.type).toUpperCase() || 'UNKNOWN', ...(asString(c.comment) ? { description: asString(c.comment).slice(0, 500) } : {}) }))
    .filter((f) => f.name);
}

function catalogStats(catalog: Record<string, unknown> | null, uniqueId: string): { rows: number | null; bytes: number | null } {
  const stats = asRecord(asRecord(asRecord(catalog?.nodes)[uniqueId]).stats);
  return { rows: asNumber(asRecord(stats.row_count).value), bytes: asNumber(asRecord(stats.num_bytes).value) };
}

function timing(result: Record<string, unknown>): { start: Date | null; end: Date | null } {
  const list = (Array.isArray(result.timing) ? result.timing : []).map((t) => asRecord(t));
  const exec = list.find((t) => t.name === 'execute') ?? list[list.length - 1];
  const first = list[0];
  return { start: toDate(first?.started_at) ?? toDate(exec?.started_at), end: toDate(exec?.completed_at) };
}

function emptyDataset(namespace: string, name: string): NormDataset {
  return {
    namespace,
    name,
    fields: null,
    description: '',
    owner: '',
    dataSource: '',
    version: null,
    lifecycle: null,
    rowCount: null,
    bytes: null,
    columnMetrics: {},
    assertions: [],
    columnLineage: [],
    facets: {},
    tags: [],
  };
}

/** Converts one dbt invocation; returns an error message for unusable artifacts. */
export function convertDbt(upload: DbtUpload, now = Date.now()): DbtConversion | string {
  const rr = upload.runResults;
  const meta = asRecord(rr.metadata);
  const manifest = upload.manifest;
  const mMeta = asRecord(manifest?.metadata);
  const invocationId = asString(meta.invocation_id);
  const generatedAt = toDate(meta.generated_at) ?? new Date(now);
  if (generatedAt.getTime() < now - 30 * DAY) return 'run_results.json is older than 30 days';
  if (generatedAt.getTime() > now + 10 * 60_000) return 'run_results.json is from the future (check the clock of the machine running dbt)';
  const adapter = asString(mMeta.adapter_type) || 'postgres';
  const project = asString(mMeta.project_name) || asString(asRecord(meta.env).DBT_PROJECT) || 'dbt_project';
  const dbtVersion = asString(meta.dbt_version) || asString(mMeta.dbt_version);
  const command = asString(asRecord(rr.args).which) || asString(asRecord(rr.args).rpc_method) || 'run';
  const datasetNs = (upload.namespace || `${adapter}://dbt`).slice(0, 500);
  const jobNs = (upload.jobNamespace || 'dbt').slice(0, 500);
  const pipeline = (upload.job || project).slice(0, 500);
  const nodes = asRecord(manifest?.nodes);
  const sources = asRecord(manifest?.sources);
  const results = (rr.results as unknown[]).map((r) => asRecord(r)).filter((r) => asString(r.unique_id));
  const infoCache = new Map<string, NodeInfo>();
  const info = (id: string, relation?: string): NodeInfo => {
    let i = infoCache.get(id);
    if (!i) {
      i = nodeInfo(id, nodes[id] ?? sources[id], relation);
      infoCache.set(id, i);
    }
    return i;
  };
  const relationOf = new Map(results.map((r) => [asString(r.unique_id), asString(r.relation_name)]));
  const datasetName = (i: NodeInfo) => [i.database, i.schema, i.alias].filter(Boolean).join('.') || i.name;
  const dataset = (id: string): NormDataset => {
    const i = info(id, relationOf.get(id));
    const d = emptyDataset(datasetNs, datasetName(i));
    d.description = i.description;
    d.owner = i.owner;
    d.tags = i.tags;
    return d;
  };
  const processingEngine: Record<string, string> = { name: 'dbt', version: dbtVersion, adapter };
  const parentRef = { runId: invocationId, namespace: jobNs, name: pipeline };
  const parentJob: NormJob = {
    namespace: jobNs,
    name: pipeline,
    integration: 'dbt',
    jobType: 'JOB',
    processingType: 'BATCH',
    description: `dbt ${command} of ${project}`,
    owner: '',
    sql: '',
    sourceCode: {},
    schedule: upload.schedule ?? null,
    tags: [command],
    facets: { dbt: { project, command, dbt_version: dbtVersion, adapter } },
  };

  const events: NormEvent[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const failedNodes: string[] = [];
  const failedTests: string[] = [];
  let runs = 0;
  let tests = 0;
  // Tests become assertions on the datasets they test, reported with the invocation.
  const assertionsByNode = new Map<string, NormAssertion[]>();
  for (const r of results) {
    const id = asString(r.unique_id);
    const i = info(id, asString(r.relation_name));
    const status = asString(r.status).toLowerCase();
    const { start, end } = timing(r);
    const execSecs = asNumber(r.execution_time) ?? 0;
    const endAt = end ?? generatedAt;
    const startAt = start ?? new Date(endAt.getTime() - execSecs * 1000);
    if (status !== 'skipped') {
      starts.push(startAt.getTime());
      ends.push(endAt.getTime());
    }
    if (i.resourceType === 'test' || id.startsWith('test.')) {
      tests++;
      const st = status === 'pass' || status === 'success' ? 'pass' : status === 'warn' ? 'warn' : status === 'skipped' ? 'skipped' : status === 'fail' ? 'fail' : 'error';
      if (st === 'fail' || st === 'error') failedTests.push(i.name);
      const target = i.attachedNode ?? i.dependsOn.find((d) => !d.startsWith('macro.')) ?? null;
      if (!target) continue;
      const failures = asNumber(r.failures);
      const list = assertionsByNode.get(target) ?? [];
      list.push({
        name: i.testName ? `${i.testName}${i.testColumn ? `(${i.testColumn})` : ''}` : i.name,
        success: st === 'pass' || st === 'warn' || st === 'skipped',
        status: st,
        column: i.testColumn,
        severity: i.severity,
        message: asString(r.message).slice(0, 1000),
        failures,
      });
      assertionsByNode.set(target, list);
      continue;
    }
    if (!RUN_TYPES.has(i.resourceType)) continue;
    runs++;
    const failed = FAILED.has(status);
    if (failed) failedNodes.push(i.name);
    const out = dataset(id);
    out.fields = catalogFields(upload.catalog, id) ?? (i.columns.length ? i.columns : null);
    const adapterResponse = asRecord(r.adapter_response);
    const affected = asNumber(adapterResponse.rows_affected);
    const stats = catalogStats(upload.catalog, id);
    out.rowCount = affected !== null && affected >= 0 && i.materialized !== 'view' ? affected : stats.rows;
    out.bytes = stats.bytes;
    out.facets = { dbt: { unique_id: id, materialized: i.materialized, resource_type: i.resourceType } };
    const job: NormJob = {
      namespace: jobNs,
      name: `${project}.${i.name}`,
      integration: 'dbt',
      jobType: i.resourceType.toUpperCase(),
      processingType: 'BATCH',
      description: i.description,
      owner: i.owner,
      sql: i.sql,
      sourceCode: i.path ? { language: 'sql', path: i.path } : {},
      schedule: null,
      tags: i.tags,
      facets: { dbt: { unique_id: id, materialized: i.materialized, package: i.packageName, path: i.path } },
    };
    const inputs = i.dependsOn.filter((d) => /^(model|seed|snapshot|source)\./.test(d)).map((d) => dataset(d));
    const base = {
      kind: 'run' as const,
      producer: PRODUCER,
      runId: uuidFrom(`${invocationId}:${id}`),
      job,
      parent: parentRef,
      root: null,
      nominalStart: null,
      nominalEnd: null,
      attempt: 1,
      upstream: i.dependsOn.filter((d) => /^(model|seed|snapshot)\./.test(d)).map((d) => `${project}.${info(d).name}`),
      runFacets: { dbt_node: { unique_id: id, status, thread_id: asString(r.thread_id), execution_time: execSecs, adapter_response: adapterResponse } },
      processingEngine,
    };
    const run: NormRunEvent = {
      ...base,
      eventType: failed ? 'FAIL' : status === 'skipped' ? 'ABORT' : 'COMPLETE',
      eventTime: status === 'skipped' ? generatedAt : endAt,
      startTime: status === 'skipped' ? generatedAt : startAt,
      error: failed ? { message: asString(r.message).slice(0, 4000) || `${i.name} failed`, stack: null } : status === 'skipped' ? { message: 'Skipped because an upstream node failed', stack: null } : null,
      inputs,
      outputs: [out],
    };
    events.push(run);
  }

  const startAt = new Date(starts.length ? Math.min(...starts) : generatedAt.getTime() - (asNumber(rr.elapsed_time) ?? 0) * 1000);
  const endAt = new Date(Math.max(generatedAt.getTime(), ...ends));
  const failed = failedNodes.length > 0 || failedTests.length > 0;
  const tested: NormDataset[] = [];
  for (const [nodeId, list] of assertionsByNode) {
    const d = dataset(nodeId);
    d.assertions = list;
    tested.push(d);
  }
  const reasons = [
    failedNodes.length ? `${failedNodes.length} node${failedNodes.length === 1 ? '' : 's'} failed: ${failedNodes.slice(0, 10).join(', ')}` : '',
    failedTests.length ? `${failedTests.length} test${failedTests.length === 1 ? '' : 's'} failed: ${failedTests.slice(0, 10).join(', ')}` : '',
  ].filter(Boolean);
  const parentBase = {
    kind: 'run' as const,
    producer: PRODUCER,
    runId: invocationId,
    job: parentJob,
    parent: null,
    root: null,
    nominalStart: null,
    nominalEnd: null,
    attempt: 1,
    upstream: [],
    processingEngine,
    outputs: [],
  };
  events.unshift({
    ...parentBase,
    eventType: 'START',
    eventTime: startAt,
    startTime: startAt,
    error: null,
    runFacets: { dbt_invocation: { invocation_id: invocationId, command, project, dbt_version: dbtVersion } },
    inputs: [],
  });
  events.push({
    ...parentBase,
    eventType: failed ? 'FAIL' : 'COMPLETE',
    // Strictly after every child so it is applied last.
    eventTime: new Date(endAt.getTime() + 1),
    startTime: startAt,
    error: failed ? { message: reasons.join('; '), stack: null } : null,
    runFacets: { dbt_invocation: { invocation_id: invocationId, command, project, dbt_version: dbtVersion, elapsed_time: asNumber(rr.elapsed_time), results: results.length } },
    inputs: [],
    checks: tested,
  });
  return {
    events,
    invocationId,
    job: pipeline,
    runs,
    tests,
    failures: failedNodes.length + failedTests.length,
    keyPrefix: `dbt:${invocationId}:${generatedAt.toISOString()}`,
  };
}

/** For the setup page: a short human description of a dbt node id. */
export const dbtNodeLabel = (uniqueId: string) => datasetShortName(uniqueId.split('.').slice(1).join('.'));
