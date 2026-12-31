import { Database, FileJson, FolderGit2, Trash2, Upload } from 'lucide-react';
import { useMemo, useState, type ChangeEvent } from 'react';
import type { OptRun, OptSnapshot } from '@shared/optimization';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SegmentedControl, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatMs, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { OPT_KEY, optApi, useOptOverview, useRuns, useSnapshot, useSnapshots, type SnapshotInput, type SnapshotResult } from './api';
import { OptNav, perMonth, RunNowButton } from './parts';

export default function DataPage() {
  useDocumentTitle('Data & runs · Optimization');
  return (
    <>
      <PageHeader
        icon={<Database />}
        title="Data & runs"
        description="Where the analysis gets container usage and workload specs, the snapshots you uploaded, and the history of analysis runs."
        actions={<RunNowButton />}
      />
      <OptNav />
      <div className="space-y-5">
        <Sources />
        <Snapshots />
        <Runs />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- sources

function Sources() {
  const origin = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;
  const otel = [
    'receivers:',
    '  kubeletstats:            # usage: container, pod and node CPU and memory',
    '    auth_type: serviceAccount',
    '    metric_groups: [container, pod, node]',
    '  k8s_cluster:             # specs: requests, limits, restarts',
    'processors:',
    '  resource/cluster:',
    '    attributes:',
    '      - key: k8s.cluster.name  # the cluster name shown in Opsvorn',
    '        value: shop-prod',
    '        action: upsert',
    'exporters:',
    '  otlphttp/opsvorn:',
    `    endpoint: ${origin}`,
    '    headers:',
    '      Authorization: Bearer ${env:OPSVORN_INGEST_KEY}',
    'service:',
    '  pipelines:',
    '    metrics:',
    '      receivers: [kubeletstats, k8s_cluster]',
    '      processors: [resource/cluster]',
    '      exporters: [otlphttp/opsvorn]',
  ].join('\n');
  const prom = [
    'global:',
    '  external_labels:',
    '    cluster: shop-prod       # the cluster name shown in Opsvorn',
    'remote_write:',
    `  - url: ${origin}/api/v1/prom/write`,
    '    authorization:',
    '      credentials: <YOUR_INGEST_KEY>',
    '    write_relabel_configs:   # only the series rightsizing reads',
    '      - source_labels: [__name__]',
    '        action: keep',
    '        regex: "container_(cpu_usage_seconds_total|memory_working_set_bytes|cpu_cfs_.*)\\',
    '          |kube_pod_container_(resource_.*|status_restarts_total|status_last_terminated_reason)"',
  ].join('\n');
  const kubectl = 'kubectl get deploy,sts,ds,cronjob,job,rs,pod,hpa,node -A -o json > cluster.json';
  const sources: Record<SourceKey, { body: string; code: string; label: string }> = {
    otel: {
      body: 'The kubeletstats receiver sends container and node usage; k8s_cluster sends requests, limits and restarts. Replica counts come from the pods that report. Neither receiver has CPU throttling or OOM kill reasons: add cAdvisor and kube-state-metrics through Prometheus for those guardrails.',
      code: otel,
      label: 'otel-collector.yaml',
    },
    prom: {
      body: 'cAdvisor gives usage and CFS throttling; kube-state-metrics gives requests, limits, restarts and OOM kills. The workload comes from the pod name and node sizes from the instance type. Compatible agent metrics (kubernetes.cpu.usage.total and friends) sent to the compatible intake work as well.',
      code: prom,
      label: 'prometheus.yml',
    },
    snapshot: {
      body: 'A snapshot adds what metrics lack: HPAs, replica counts, labels and exact node capacity, and specs for clusters without kube-state-metrics. Export the objects with the command below and upload the file under Snapshots. The newest snapshot of each cluster replaces metric-derived specs for that cluster. Environment variables, commands and arguments are stripped on upload.',
      code: kubectl,
      label: 'shell',
    },
  };
  const [source, setSource] = useState<SourceKey>('otel');
  const current = sources[source];
  return (
    <SectionCard
      title="How data gets in"
      description="Usage always comes from metrics. Specs (requests, limits, replicas, HPAs, nodes) come from the same metrics or from an uploaded snapshot."
      actions={
        <ButtonLink to="/data-sources" size="sm" variant="ghost">
          Ingest keys and setup
        </ButtonLink>
      }
    >
      <div className="space-y-3">
        <SegmentedControl<SourceKey>
          value={source}
          onChange={setSource}
          options={[
            { value: 'otel', label: 'OpenTelemetry Collector' },
            { value: 'prom', label: 'Prometheus remote write' },
            { value: 'snapshot', label: 'Manifest snapshot' },
          ]}
        />
        <p className="max-w-4xl text-xs leading-relaxed text-zinc-400">{current.body}</p>
        <CodeBlock code={current.code} label={current.label} className="text-[11px]" />
      </div>
    </SectionCard>
  );
}

type SourceKey = 'otel' | 'prom' | 'snapshot';

// ---------------------------------------------------------------- snapshots

function Snapshots() {
  const admin = useCan('admin');
  const list = useSnapshots();
  const [uploading, setUploading] = useState(false);
  const [viewing, setViewing] = useState<OptSnapshot | null>(null);
  const remove = useAction((s: OptSnapshot) => optApi.deleteSnapshot(s.id), { invalidate: [[...OPT_KEY]], success: 'Snapshot deleted' });
  const askDelete = async (s: OptSnapshot) => {
    const ok = await confirmDialog({
      title: `Delete "${s.name}"?`,
      message:
        s.kind === 'manifests'
          ? 'The next analysis uses an older snapshot of this cluster, or metrics if there is none.'
          : 'Pull requests fall back to the previous repository snapshot, or to a generated patch file.',
      confirmLabel: 'Delete snapshot',
      danger: true,
    });
    if (ok) remove.mutate(s);
  };
  const snapshots = list.data?.snapshots;
  return (
    <SectionCard
      title="Snapshots"
      icon={<Upload />}
      description="Kubernetes objects for clusters without object metrics, and repository files so pull requests edit your real manifests and Helm values."
      bodyClassName="p-0"
      actions={
        admin && (
          <Button size="sm" icon={<Upload />} onClick={() => setUploading(true)}>
            Upload
          </Button>
        )
      }
    >
      {snapshots ? (
        snapshots.length ? (
          <Table>
            <THead>
              <TH>Name</TH>
              <TH>Kind</TH>
              <TH>Cluster</TH>
              <TH>Contents</TH>
              <TH>Uploaded</TH>
              <TH className="w-20" />
            </THead>
            <tbody>
              {snapshots.map((s) => (
                <TR key={s.id} onClick={() => setViewing(s)}>
                  <TD className="font-medium text-zinc-100">{s.name}</TD>
                  <TD>
                    {s.kind === 'manifests' ? (
                      <Badge tone="sky" icon={<FileJson />}>
                        Objects
                      </Badge>
                    ) : (
                      <Badge tone="violet" icon={<FolderGit2 />}>
                        Repository
                      </Badge>
                    )}
                  </TD>
                  <TD className="text-zinc-300">{s.cluster ?? <span className="text-zinc-600">—</span>}</TD>
                  <TD className="tabular text-zinc-300">{s.kind === 'manifests' ? pluralize(s.objects, 'object') : pluralize(s.files, 'file')}</TD>
                  <TD>
                    <RelativeTime value={s.createdAt} />
                  </TD>
                  <TD className="text-right">
                    {admin && (
                      <IconButton
                        label="Delete snapshot"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          void askDelete(s);
                        }}
                      >
                        <Trash2 />
                      </IconButton>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState
            compact
            icon={<Upload />}
            title="No snapshots"
            description={admin ? 'Upload kubectl output for a cluster, or the folder of your deployment repository.' : 'An admin can upload kubectl output or repository files here.'}
          />
        )
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <LoadingState />
      )}
      {uploading && <UploadModal onClose={() => setUploading(false)} />}
      <SnapshotDrawer snapshot={viewing} onClose={() => setViewing(null)} />
    </SectionCard>
  );
}

function SnapshotDrawer({ snapshot, onClose }: { snapshot: OptSnapshot | null; onClose: () => void }) {
  const detail = useSnapshot(snapshot?.id ?? null);
  const files = detail.data?.files;
  return (
    <Drawer
      open={Boolean(snapshot)}
      onClose={onClose}
      title={snapshot?.name ?? 'Snapshot'}
      description={snapshot ? `${snapshot.kind === 'manifests' ? 'Kubernetes objects' : 'Repository files'} · uploaded ${formatDateTime(snapshot.createdAt)}` : undefined}
    >
      {files ? (
        files.length ? (
          <ul className="divide-y divide-zinc-800/70 text-xs">
            {files.map((f) => (
              <li key={f.path} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 truncate font-mono text-zinc-300" title={f.path}>
                  {f.path}
                </span>
                {f.bytes > 0 && <span className="tabular shrink-0 text-zinc-500">{formatBytes(f.bytes)}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-zinc-500">This snapshot is empty.</p>
        )
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : (
        <LoadingState />
      )}
    </Drawer>
  );
}

const REPO_FILE = /\.(ya?ml|json)$/i;
const SKIP_DIR = /(^|\/)(\.git|node_modules|vendor|\.terraform)\//;
const MAX_FILES = 500;

interface PickedFile {
  path: string;
  content: string;
  bytes: number;
}

async function readRepoFiles(list: FileList): Promise<{ files: PickedFile[]; skipped: number }> {
  const all = [...list];
  const files: PickedFile[] = [];
  let skipped = 0;
  for (const f of all) {
    // A folder pick gives "folder/sub/file.yaml": the picked folder stands for the repository root.
    const rel = (f.webkitRelativePath || f.name).split('/');
    const path = (rel.length > 1 ? rel.slice(1) : rel).join('/');
    if (!REPO_FILE.test(path) || SKIP_DIR.test(path) || f.size > 5 * 2 ** 20 || files.length >= MAX_FILES) {
      skipped++;
      continue;
    }
    files.push({ path, content: await f.text(), bytes: f.size });
  }
  return { files, skipped };
}

function UploadModal({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<SnapshotInput['kind']>('manifests');
  const [name, setName] = useState('');
  const [cluster, setCluster] = useState('');
  const [json, setJson] = useState('');
  const [prefix, setPrefix] = useState('');
  const [picked, setPicked] = useState<{ files: PickedFile[]; skipped: number } | null>(null);
  const [result, setResult] = useState<SnapshotResult | null>(null);

  const parsed = useMemo((): { value: unknown; error: string | null } => {
    if (!json.trim()) return { value: null, error: null };
    try {
      return { value: JSON.parse(json), error: null };
    } catch (err) {
      return { value: null, error: `Not valid JSON: ${(err as Error).message}` };
    }
  }, [json]);

  const repoFiles = useMemo(() => {
    const base = prefix.trim().replace(/^\.?\/+|\/+$/g, '');
    return (picked?.files ?? []).map((f) => ({ ...f, path: base ? `${base}/${f.path}` : f.path }));
  }, [picked, prefix]);

  const problem =
    kind === 'manifests'
      ? !cluster.trim()
        ? 'Name the cluster'
        : !json.trim()
          ? 'Choose a file or paste the JSON'
          : parsed.error
      : !repoFiles.length
        ? 'Choose YAML or JSON files'
        : null;

  const upload = useAction(
    () =>
      optApi.createSnapshot(
        kind === 'manifests'
          ? { kind, name: name.trim() || undefined, cluster: cluster.trim(), content: parsed.value }
          : { kind, name: name.trim() || undefined, cluster: cluster.trim() || undefined, files: repoFiles.map(({ path, content }) => ({ path, content })) },
      ),
    { invalidate: [[...OPT_KEY]], success: 'Snapshot uploaded', onSuccess: setResult },
  );

  const onJsonFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setJson(await f.text());
    if (!name.trim()) setName(f.name.replace(/\.json$/i, ''));
  };
  const onRepoFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) setPicked(await readRepoFiles(e.target.files));
  };

  if (result) {
    const s = result.summary;
    return (
      <Modal
        open
        onClose={onClose}
        icon={<Upload />}
        title="Snapshot uploaded"
        footer={
          <>
            <RunNowButton />
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-zinc-300">
          {result.snapshot.kind === 'manifests' ? (
            <>
              <p>
                {pluralize(s.workloads, 'workload')} and {pluralize(s.nodes, 'node')} from {result.snapshot.cluster}. The next analysis uses them for this cluster.
              </p>
              <div className="flex flex-wrap gap-1">
                {Object.entries(s.kinds).map(([k, n]) => (
                  <Badge key={k} tone="neutral">
                    {k} {n}
                  </Badge>
                ))}
              </div>
              {s.dropped > 0 && <p className="text-xs text-zinc-500">{pluralize(s.dropped, 'object')} of other kinds were left out.</p>}
            </>
          ) : (
            <p>{pluralize(result.snapshot.files, 'file')} saved. Pull requests now edit these files.</p>
          )}
          {s.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-xs text-amber-200/90">
              {s.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Upload />}
      title="Upload a snapshot"
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Upload />} loading={upload.isPending} disabled={Boolean(problem)} onClick={() => upload.mutate()}>
            Upload
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <SegmentedControl<SnapshotInput['kind']>
          value={kind}
          onChange={setKind}
          options={[
            { value: 'manifests', label: 'Kubernetes objects', icon: <FileJson /> },
            { value: 'repo', label: 'Repository files', icon: <FolderGit2 /> },
          ]}
        />
        <FormGrid cols={2}>
          <Field label="Cluster" required={kind === 'manifests'} hint={kind === 'repo' ? 'Optional; the cluster these files deploy to.' : undefined}>
            <Input value={cluster} onChange={(e) => setCluster(e.target.value)} placeholder="shop-prod" maxLength={200} />
          </Field>
          <Field label="Name" hint="Optional.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'manifests' ? 'shop-prod objects' : 'deploy repo'} maxLength={200} />
          </Field>
        </FormGrid>
        {kind === 'manifests' ? (
          <>
            <Field label="kubectl output" hint={<code className="font-mono">kubectl get deploy,sts,ds,cronjob,job,rs,pod,hpa,node -A -o json</code>} error={parsed.error}>
              <input type="file" accept=".json,application/json" onChange={(e) => void onJsonFile(e)} className="mb-2 block text-xs text-zinc-400 file:mr-3 file:cursor-pointer file:rounded file:border-0 file:bg-zinc-800 file:px-2.5 file:py-1 file:text-xs file:text-zinc-200 hover:file:bg-zinc-700" />
              <Textarea mono rows={8} value={json.length > 200_000 ? `${json.slice(0, 2_000)}\n… (${formatBytes(json.length)} loaded from file)` : json} readOnly={json.length > 200_000} onChange={(e) => setJson(e.target.value)} placeholder='{"apiVersion": "v1", "kind": "List", "items": [...]}' />
            </Field>
            <p className="text-xs text-zinc-500">Only workloads, pods, HPAs and nodes are kept. Environment variables, commands, arguments and last-applied annotations are removed before saving.</p>
          </>
        ) : (
          <>
            <FormGrid cols={2}>
              <Field label="Repository folder" hint="Pick the repository root; YAML and JSON files are read.">
                <input
                  type="file"
                  multiple
                  ref={(el) => el?.setAttribute('webkitdirectory', '')}
                  onChange={(e) => void onRepoFiles(e)}
                  className="block text-xs text-zinc-400 file:mr-3 file:cursor-pointer file:rounded file:border-0 file:bg-zinc-800 file:px-2.5 file:py-1 file:text-xs file:text-zinc-200 hover:file:bg-zinc-700"
                />
              </Field>
              <Field label="Path prefix" hint="Optional, when the folder you picked is not the repository root.">
                <Input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="deploy/k8s" mono />
              </Field>
            </FormGrid>
            {picked && (
              <div className="rounded-lg border border-zinc-800">
                <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2 text-xs">
                  <span className="text-zinc-300">{pluralize(repoFiles.length, 'file')}</span>
                  {picked.skipped > 0 && <span className="text-zinc-500">{pluralize(picked.skipped, 'file')} skipped (not YAML or JSON, too large, or over {MAX_FILES})</span>}
                </div>
                <ul className="max-h-48 overflow-y-auto px-3 py-1.5 text-xs">
                  {repoFiles.map((f) => (
                    <li key={f.path} className="flex justify-between gap-3 py-0.5">
                      <span className="min-w-0 truncate font-mono text-zinc-300">{f.path}</span>
                      <span className="tabular shrink-0 text-zinc-500">{formatBytes(f.bytes)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- runs

const RUN_TONE: Record<OptRun['status'], 'emerald' | 'rose' | 'sky'> = { ok: 'emerald', failed: 'rose', running: 'sky' };
const TRIGGER_LABEL: Record<OptRun['trigger'], string> = { schedule: 'Scheduled', manual: 'Manual', demo: 'Demo' };

function Runs() {
  const runs = useRuns(30);
  const currency = useOptOverview().data?.currency ?? 'USD';
  const list = runs.data?.runs;
  return (
    <SectionCard title="Analysis runs" description="Each run reads the usage window, recomputes every recommendation and node verdict, and checks changes under verification." bodyClassName="p-0">
      {list ? (
        list.length ? (
          <Table>
            <THead>
              <TH>Started</TH>
              <TH>Trigger</TH>
              <TH>Status</TH>
              <TH className="text-right">Took</TH>
              <TH className="text-right">Workloads</TH>
              <TH className="text-right">Recommendations</TH>
              <TH className="text-right">Nodes</TH>
              <TH className="text-right">Savings</TH>
              <TH>Sources</TH>
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id}>
                  <TD title={formatDateTime(r.startedAt)}>
                    <RelativeTime value={r.startedAt} />
                    <div className="text-[11px] text-zinc-500">{r.windowDays}-day window</div>
                  </TD>
                  <TD className="text-zinc-300">{TRIGGER_LABEL[r.trigger]}</TD>
                  <TD className="max-w-72">
                    <Badge tone={RUN_TONE[r.status]}>{r.status === 'ok' ? 'OK' : r.status === 'failed' ? 'Failed' : 'Running'}</Badge>
                    {r.error && <div className="mt-1 text-[11px] leading-snug text-rose-300">{r.error}</div>}
                    {r.warnings.length > 0 && (
                      <details className="mt-1 text-[11px] text-amber-200/80">
                        <summary className="cursor-pointer">{pluralize(r.warnings.length, 'warning')}</summary>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4">
                          {r.warnings.map((w, i) => (
                            <li key={i}>{w}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </TD>
                  <TD className="tabular text-right text-zinc-400">{r.finishedAt ? formatMs(new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime()) : '—'}</TD>
                  <TD className="tabular text-right text-zinc-300">{r.workloads}</TD>
                  <TD className="tabular text-right text-zinc-300">{r.recommendations}</TD>
                  <TD className="tabular text-right text-zinc-300">{r.nodes}</TD>
                  <TD className="tabular text-right text-emerald-300">{r.status === 'ok' ? perMonth(r.savings, currency) : '—'}</TD>
                  <TD>
                    <div className="flex max-w-64 flex-wrap gap-1">
                      {r.sources.map((s) => (
                        <Badge key={s} tone="neutral">
                          {s}
                        </Badge>
                      ))}
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<Database />} title="No runs yet" description="Runs happen on a schedule (see Settings) or when you start one." action={<RunNowButton variant="primary" />} />
        )
      ) : runs.error ? (
        <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
      ) : (
        <LoadingState />
      )}
    </SectionCard>
  );
}
