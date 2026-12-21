// Uploaded snapshots: `kubectl get ... -o json` output (an inventory for clusters without live
// object metrics) and repository files (manifests or Helm values the pull requests edit).
// Manifests keep only the kinds the parser reads, without environment variables, commands,
// arguments, managed fields or last-applied annotations.
import { eq } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { rightsizingSnapshots } from '../../db/schema';
import { badRequest, notFound } from '../../lib/util';
import type { OptSnapshot } from '../../shared/optimization';
import { kubeItems, parseKubernetesSnapshot, snapshotSummary } from './inventory';
import type { RepoFile } from './patch';
import { toSnapshot } from './store';

type Obj = Record<string, unknown>;

const KEEP_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'CronJob', 'Job', 'Pod', 'HorizontalPodAutoscaler', 'Node']);
const SCRUB_CONTAINER_FIELDS = ['env', 'envFrom', 'command', 'args'];
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';
const MAX_REPO_BYTES = 20 * 2 ** 20;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const child = (o: unknown, k: string): Obj | null => (isObj(o) && isObj(o[k]) ? (o[k] as Obj) : null);

function podSpecOf(item: Obj): Obj | null {
  const spec = child(item, 'spec');
  if (item.kind === 'Pod') return spec;
  if (item.kind === 'CronJob') return child(child(child(child(spec, 'jobTemplate'), 'spec'), 'template'), 'spec');
  return child(child(spec, 'template'), 'spec');
}

/** Drops kinds the parser ignores and fields that can carry secrets. */
export function sanitizeManifests(content: unknown): { items: Obj[]; dropped: number } {
  const all = kubeItems(content);
  const items: Obj[] = [];
  for (const raw of all) {
    if (typeof raw.kind !== 'string' || !KEEP_KINDS.has(raw.kind)) continue;
    const item = structuredClone(raw) as Obj;
    const meta = child(item, 'metadata');
    if (meta) {
      delete meta.managedFields;
      const ann = child(meta, 'annotations');
      if (ann) delete ann[LAST_APPLIED];
    }
    const pod = podSpecOf(item);
    for (const key of ['containers', 'initContainers', 'ephemeralContainers']) {
      const list = pod?.[key];
      if (!Array.isArray(list)) continue;
      for (const c of list) if (isObj(c)) for (const f of SCRUB_CONTAINER_FIELDS) delete c[f];
    }
    items.push(item);
  }
  return { items, dropped: all.length - items.length };
}

export interface SnapshotInput {
  kind: 'manifests' | 'repo';
  name?: string | null;
  cluster?: string | null;
  content?: unknown;
  files?: RepoFile[];
}

export interface SnapshotResult {
  snapshot: OptSnapshot;
  summary: { kinds: Record<string, number>; workloads: number; nodes: number; dropped: number; warnings: string[] };
}

export async function createSnapshot(ctx: Ctx, input: SnapshotInput, userId: string | null): Promise<SnapshotResult> {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  if (input.kind === 'manifests') {
    const cluster = input.cluster?.trim();
    if (!cluster) throw badRequest('Name the cluster these objects come from.');
    const { items, dropped } = sanitizeManifests(input.content);
    if (!items.length) throw badRequest('No workloads, pods, HPAs or nodes found. Upload the JSON from: kubectl get deploy,sts,ds,cronjob,job,rs,pod,hpa,node -A -o json');
    const inv = parseKubernetesSnapshot({ items }, cluster, 'snapshot');
    if (!inv.workloads.length && !inv.nodes.length) throw badRequest('The objects hold no workloads with containers and no nodes.');
    const { kinds } = snapshotSummary({ items });
    const [row] = await ctx.db
      .insert(rightsizingSnapshots)
      .values({ kind: 'manifests', name: input.name?.trim() || `${cluster} ${stamp}`, cluster, objects: items.length, files: 0, content: { items }, createdBy: userId })
      .returning();
    return { snapshot: toSnapshot(row!), summary: { kinds, workloads: inv.workloads.length, nodes: inv.nodes.length, dropped, warnings: inv.warnings.slice(0, 20) } };
  }
  const files = (input.files ?? []).map((f) => ({ path: f.path.trim().replace(/^\.?\/+/, ''), content: f.content }));
  if (!files.length) throw badRequest('Add at least one file.');
  const bad = files.find((f) => !f.path || f.path.split('/').some((p) => p === '..' || p === ''));
  if (bad) throw badRequest(`Invalid file path: ${bad.path || '(empty)'}`);
  if (new Set(files.map((f) => f.path)).size !== files.length) throw badRequest('File paths must be unique.');
  const bytes = files.reduce((s, f) => s + Buffer.byteLength(f.content, 'utf8'), 0);
  if (bytes > MAX_REPO_BYTES) throw badRequest('Repository snapshots are limited to 20 MB.');
  const [row] = await ctx.db
    .insert(rightsizingSnapshots)
    .values({ kind: 'repo', name: input.name?.trim() || `Repository ${stamp}`, cluster: input.cluster?.trim() || null, objects: 0, files: files.length, content: { files }, createdBy: userId })
    .returning();
  return { snapshot: toSnapshot(row!), summary: { kinds: {}, workloads: 0, nodes: 0, dropped: 0, warnings: [] } };
}

export async function deleteSnapshot(ctx: Ctx, id: string): Promise<void> {
  const gone = await ctx.db.delete(rightsizingSnapshots).where(eq(rightsizingSnapshots.id, id)).returning({ id: rightsizingSnapshots.id });
  if (!gone.length) throw notFound('Snapshot');
}

/** Paths and sizes of a repository snapshot's files (for the UI). */
export async function snapshotFiles(ctx: Ctx, id: string): Promise<{ snapshot: OptSnapshot; files: Array<{ path: string; bytes: number }> }> {
  const [row] = await ctx.db.select().from(rightsizingSnapshots).where(eq(rightsizingSnapshots.id, id));
  if (!row) throw notFound('Snapshot');
  const content = row.content as { files?: RepoFile[]; items?: Obj[] };
  const files =
    row.kind === 'repo'
      ? (content.files ?? []).map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content ?? '', 'utf8') }))
      : (content.items ?? []).map((it) => ({ path: `${String(it.kind)}/${String(child(it, 'metadata')?.namespace ?? '')}/${String(child(it, 'metadata')?.name ?? '')}`.replace('//', '/'), bytes: 0 }));
  return { snapshot: toSnapshot(row), files: files.slice(0, 1000) };
}
