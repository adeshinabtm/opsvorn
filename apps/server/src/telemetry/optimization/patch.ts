// Turns a recommendation into something to apply: a strategic-merge patch, kubectl commands, Helm
// values, a VerticalPodAutoscaler, or a pull request editing manifests in a repo snapshot.
import {
  displayCpu,
  displayMemory,
  formatCpu,
  formatMemory,
  type PatchFormat,
  type PullRequestInfo,
  type Resources,
  type ResourceSpec,
  type WorkloadRecommendation,
} from '../../shared/optimization';
import { editManifest, editValues, type ResourceEdit, type ResourceValues } from './yaml';

const RESOURCE_KINDS: Record<string, string> = {
  Deployment: 'deployment',
  StatefulSet: 'statefulset',
  DaemonSet: 'daemonset',
  ReplicaSet: 'replicaset',
  CronJob: 'cronjob',
  Job: 'job',
  Pod: 'pod',
};
const API_VERSIONS: Record<string, string> = { CronJob: 'batch/v1', Job: 'batch/v1', Pod: 'v1' };

const fmt = (k: 'cpu' | 'memory', v: number | null) => (v === null ? null : k === 'cpu' ? formatCpu(v) : formatMemory(v));

/** Only what changes: a quantity sets, null removes. */
function delta(cur: Resources, next: Resources): ResourceValues {
  const out: ResourceValues = {};
  for (const k of ['cpu', 'memory'] as const) {
    const a = fmt(k, cur[k]);
    const b = fmt(k, next[k]);
    if (a !== b) out[k] = b;
  }
  return out;
}

/** The whole target spec (for Helm values, which replace rather than merge). */
function full(spec: Resources): ResourceValues {
  const out: ResourceValues = {};
  for (const k of ['cpu', 'memory'] as const) if (spec[k] !== null) out[k] = fmt(k, spec[k]);
  return out;
}

const isEmpty = (v: ResourceValues) => v.cpu === undefined && v.memory === undefined;

/** Containers whose requests or limits change, with the change to make. */
export function containerEdits(rec: WorkloadRecommendation): Record<string, ResourceEdit> {
  const out: Record<string, ResourceEdit> = {};
  if (rec.action === 'idle') return out;
  for (const c of rec.containers) {
    const requests = delta(c.current.requests, c.recommended.requests);
    const limits = delta(c.current.limits, c.recommended.limits);
    if (isEmpty(requests) && isEmpty(limits)) continue;
    out[c.name] = { requests, limits };
  }
  return out;
}

/** Replica count to set (idle workloads go to zero; HPA-managed ones are left to the HPA). */
export function replicaTarget(rec: WorkloadRecommendation): number | null {
  if (rec.action === 'idle') return 0;
  if (rec.scaling?.hpa) return null;
  return rec.scaling?.recommendedReplicas ?? null;
}

function hpaChange(rec: WorkloadRecommendation) {
  const h = rec.scaling?.hpa;
  if (!h || rec.scaling?.kind !== 'hpa_target') return null;
  if (h.recommendedMin === h.min && h.recommendedMax === h.max && h.recommendedTargetCpu === h.targetCpu) return null;
  return h;
}

const yamlValue = (v: string | null) => (v === null ? 'null' : /^\d+(\.\d+)?$/.test(v) ? `"${v}"` : v);

function resourcesYaml(edit: ResourceEdit, indent: number): string[] {
  const pad = ' '.repeat(indent);
  const out: string[] = [];
  for (const section of ['requests', 'limits'] as const) {
    const vals = edit[section];
    if (isEmpty(vals)) continue;
    out.push(`${pad}${section}:`);
    for (const k of ['cpu', 'memory'] as const) if (vals[k] !== undefined) out.push(`${pad}  ${k}: ${yamlValue(vals[k]!)}`);
  }
  return out;
}

/** `#` comment lines wrapped at `width` columns; continuation lines are indented. Long words are not split. */
export function commentLines(text: string, width = 80): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const lead = out.length ? '#   ' : '# ';
    if (line && lead.length + line.length + 1 + word.length > width) {
      out.push(lead + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line || !out.length) out.push((out.length ? '#   ' : '# ') + line);
  return out;
}

const header = (rec: WorkloadRecommendation) => commentLines(`Rightsizing for ${rec.kind} ${rec.namespace}/${rec.name} (cluster ${rec.cluster}): ${rec.summary}`);

/** Strategic-merge patch (YAML). Null values remove a key. */
export function strategicPatch(rec: WorkloadRecommendation): string {
  const edits = containerEdits(rec);
  const replicas = replicaTarget(rec);
  const kind = RESOURCE_KINDS[rec.kind] ?? rec.kind.toLowerCase();
  const lines = [...header(rec), `# kubectl -n ${rec.namespace} patch ${kind} ${rec.name} --patch-file ${rec.name}-rightsizing.yaml`];
  const names = Object.keys(edits);
  if (!names.length && replicas === null) {
    lines.push('# Nothing to change.', '{}');
    return `${lines.join('\n')}\n`;
  }
  lines.push('spec:');
  if (replicas !== null && rec.kind !== 'CronJob') lines.push(`  replicas: ${replicas}`);
  if (names.length) {
    const path = rec.kind === 'CronJob' ? ['jobTemplate', 'spec', 'template', 'spec'] : rec.kind === 'Pod' ? [] : ['template', 'spec'];
    let indent = 2;
    for (const p of path) {
      lines.push(`${' '.repeat(indent)}${p}:`);
      indent += 2;
    }
    lines.push(`${' '.repeat(indent)}containers:`);
    for (const name of names) {
      lines.push(`${' '.repeat(indent + 2)}- name: ${name}`);
      lines.push(`${' '.repeat(indent + 4)}resources:`);
      lines.push(...resourcesYaml(edits[name]!, indent + 6));
    }
  }
  return `${lines.join('\n')}\n`;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** kubectl commands: set resources, patch for removed limits, scale, and HPA patches. */
export function kubectlCommands(rec: WorkloadRecommendation): string {
  const kind = RESOURCE_KINDS[rec.kind] ?? rec.kind.toLowerCase();
  const ns = rec.namespace;
  const head = header(rec);
  const lines = [...head];
  const edits = containerEdits(rec);
  const removals: Array<{ name: string; section: 'requests' | 'limits'; key: 'cpu' | 'memory' }> = [];
  for (const [name, edit] of Object.entries(edits)) {
    const args: string[] = [];
    for (const section of ['requests', 'limits'] as const) {
      const pairs = (['cpu', 'memory'] as const)
        .filter((k) => typeof edit[section][k] === 'string')
        .map((k) => `${k}=${edit[section][k]}`);
      for (const k of ['cpu', 'memory'] as const) if (edit[section][k] === null) removals.push({ name, section, key: k });
      if (pairs.length) args.push(`--${section}=${pairs.join(',')}`);
    }
    if (!args.length) continue;
    if (rec.kind === 'CronJob') {
      const patch = { spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name, resources: patchResources(edit) }] } } } } } };
      lines.push(`kubectl -n ${ns} patch cronjob ${rec.name} -p ${shellQuote(JSON.stringify(patch))}`);
      continue;
    }
    lines.push(`kubectl -n ${ns} set resources ${kind}/${rec.name} -c ${name} ${args.join(' ')}`);
  }
  if (removals.length && rec.kind !== 'CronJob') {
    const byContainer = new Map<string, Record<string, Record<string, null>>>();
    for (const r of removals) {
      const res = byContainer.get(r.name) ?? {};
      res[r.section] = { ...(res[r.section] ?? {}), [r.key]: null };
      byContainer.set(r.name, res);
    }
    const containers = [...byContainer.entries()].map(([name, resources]) => ({ name, resources }));
    const patch = rec.kind === 'Pod' ? { spec: { containers } } : { spec: { template: { spec: { containers } } } };
    lines.push(`# Remove limits (kubectl set resources cannot unset them):`);
    lines.push(`kubectl -n ${ns} patch ${kind} ${rec.name} -p ${shellQuote(JSON.stringify(patch))}`);
  }
  const replicas = replicaTarget(rec);
  if (replicas !== null && rec.kind !== 'CronJob' && rec.kind !== 'DaemonSet') lines.push(`kubectl -n ${ns} scale ${kind}/${rec.name} --replicas=${replicas}`);
  const hpa = hpaChange(rec);
  if (hpa) {
    const spec: Record<string, unknown> = {};
    if (hpa.recommendedMin !== hpa.min && hpa.recommendedMin !== null) spec.minReplicas = hpa.recommendedMin;
    if (hpa.recommendedMax !== hpa.max && hpa.recommendedMax !== null) spec.maxReplicas = hpa.recommendedMax;
    if (hpa.recommendedTargetCpu !== hpa.targetCpu && hpa.recommendedTargetCpu !== null) {
      spec.metrics = [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: hpa.recommendedTargetCpu } } }];
      lines.push('# Replaces the HPA metrics list with the CPU target:');
    }
    lines.push(`kubectl -n ${ns} patch hpa ${hpa.name} --type=merge -p ${shellQuote(JSON.stringify({ spec }))}`);
  }
  if (lines.length === head.length) lines.push('# Nothing to change.');
  return `${lines.join('\n')}\n`;
}

function patchResources(edit: ResourceEdit) {
  const out: Record<string, Record<string, string | null>> = {};
  for (const section of ['requests', 'limits'] as const) {
    const vals = edit[section];
    if (isEmpty(vals)) continue;
    out[section] = {};
    for (const k of ['cpu', 'memory'] as const) if (vals[k] !== undefined) out[section][k] = vals[k]!;
  }
  return out;
}

/** Helm values: full `resources` blocks (values replace), plus replicaCount and autoscaling when they change. */
export function helmValues(rec: WorkloadRecommendation): string {
  const head = [...header(rec), '# Helm values (common chart layout); merge into your values file.'];
  const lines = [...head];
  const changed = rec.containers.filter((c) => containerEdits(rec)[c.name]);
  const block = (spec: ResourceSpec, indent: number) => {
    const pad = ' '.repeat(indent);
    const out = [`${pad}resources:`];
    const rq = full(spec.requests);
    const lm = full(spec.limits);
    if (!isEmpty(rq)) out.push(...resourcesYaml({ requests: rq, limits: {} }, indent + 2));
    if (!isEmpty(lm)) out.push(...resourcesYaml({ requests: {}, limits: lm }, indent + 2));
    if (out.length === 1) out[0] += ' {}';
    return out;
  };
  if (rec.containers.length === 1 && changed.length === 1) lines.push(...block(changed[0]!.recommended, 0));
  else for (const c of changed) lines.push(`${c.name}:`, ...block(c.recommended, 2));
  const replicas = replicaTarget(rec);
  if (replicas !== null && rec.kind !== 'DaemonSet' && rec.kind !== 'CronJob') lines.push(`replicaCount: ${replicas}`);
  const hpa = hpaChange(rec);
  if (hpa) {
    lines.push('autoscaling:', '  enabled: true');
    if (hpa.recommendedMin !== null) lines.push(`  minReplicas: ${hpa.recommendedMin}`);
    if (hpa.recommendedMax !== null) lines.push(`  maxReplicas: ${hpa.recommendedMax}`);
    if (hpa.recommendedTargetCpu !== null) lines.push(`  targetCPUUtilizationPercentage: ${hpa.recommendedTargetCpu}`);
  }
  if (lines.length === head.length) lines.push('# Nothing to change.');
  return `${lines.join('\n')}\n`;
}

/** A VerticalPodAutoscaler in recommendation mode, bounded around the recommendation. */
export function vpaObject(rec: WorkloadRecommendation): string {
  const api = API_VERSIONS[rec.kind] ?? 'apps/v1';
  const lines = [
    ...header(rec),
    ...(rec.scaling?.hpa ? ['# This workload has a CPU HPA: let the VPA control memory only (controlledResources below).'] : []),
    'apiVersion: autoscaling.k8s.io/v1',
    'kind: VerticalPodAutoscaler',
    'metadata:',
    `  name: ${rec.name}-rightsizing`,
    `  namespace: ${rec.namespace}`,
    'spec:',
    '  targetRef:',
    `    apiVersion: ${api}`,
    `    kind: ${rec.kind}`,
    `    name: ${rec.name}`,
    '  updatePolicy:',
    '    updateMode: "Off" # recommendations only; "Initial" applies them when pods are created',
    '  resourcePolicy:',
    '    containerPolicies:',
  ];
  for (const c of rec.containers) {
    const r = c.recommended.requests;
    lines.push(`      - containerName: ${c.name}`);
    if (r.cpu !== null || r.memory !== null) {
      lines.push('        minAllowed:');
      if (r.cpu !== null && !rec.scaling?.hpa) lines.push(`          cpu: ${yamlValue(formatCpu(r.cpu))}`);
      if (r.memory !== null) lines.push(`          memory: ${formatMemory(r.memory)}`);
      lines.push('        maxAllowed:');
      if (r.cpu !== null && !rec.scaling?.hpa) lines.push(`          cpu: ${yamlValue(formatCpu(Math.max(r.cpu * 2, c.recommended.limits.cpu ?? 0)))}`);
      if (r.memory !== null) lines.push(`          memory: ${formatMemory(Math.max(r.memory * 2, c.recommended.limits.memory ?? 0))}`);
    }
    lines.push(`        controlledResources: [${rec.scaling?.hpa ? '"memory"' : '"cpu", "memory"'}]`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderPatch(rec: WorkloadRecommendation, format: PatchFormat): string {
  if (format === 'kubectl') return kubectlCommands(rec);
  if (format === 'helm') return helmValues(rec);
  if (format === 'vpa') return vpaObject(rec);
  return strategicPatch(rec);
}

// ---------------------------------------------------------------- pull requests

export interface RepoFile {
  path: string;
  content: string;
}

const YAML_FILE = /\.ya?ml$/i;
const VALUES_FILE = /(^|\/)values[^/]*\.ya?ml$/i;
const money = (v: number) => `$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;

export function prTitle(rec: WorkloadRecommendation): string {
  const verb =
    rec.action === 'idle' ? 'scale idle' : rec.action === 'upsize' ? 'raise' : rec.action === 'resize' ? 'resize' : 'right-size';
  const cost = rec.cost.savings > 0.5 ? ` (saves ${money(rec.cost.savings)}/mo)` : rec.cost.savings < -0.5 ? ` (+${money(rec.cost.savings)}/mo)` : '';
  return `rightsizing: ${verb} ${rec.namespace}/${rec.name}${cost}`;
}

export function prBody(rec: WorkloadRecommendation, link: string | null): string {
  const rows = rec.containers
    .filter((c) => containerEdits(rec)[c.name])
    .map(
      (c) =>
        `| \`${c.name}\` | ${displayCpu(c.current.requests.cpu)} → **${displayCpu(c.recommended.requests.cpu)}** | ${displayCpu(c.current.limits.cpu)} → **${displayCpu(c.recommended.limits.cpu)}** | ${displayMemory(c.current.requests.memory)} → **${displayMemory(c.recommended.requests.memory)}** | ${displayMemory(c.current.limits.memory)} → **${displayMemory(c.recommended.limits.memory)}** | ${displayCpu(c.usage.cpu.p95)} / ${displayMemory(c.usage.memory.max)} |`,
    );
  const guardrails = rec.containers.flatMap((c) => c.guardrails.map((g) => `- \`${c.name}\`: ${g.message}`));
  const out = [
    rec.summary,
    '',
    `**${rec.kind} ${rec.namespace}/${rec.name}** in cluster \`${rec.cluster}\` · ${rec.mode} mode · ${rec.dataDays} days of data · confidence ${Math.round(rec.confidence * 100)}% · risk **${rec.risk}**`,
    '',
  ];
  if (rows.length) {
    out.push('| Container | CPU request | CPU limit | Memory request | Memory limit | Usage p95 CPU / peak memory |', '|---|---|---|---|---|---|', ...rows, '');
  }
  if (rec.scaling?.message) out.push(`**Scaling:** ${rec.scaling.message}`, '');
  if (rec.idle) out.push(`**Idle:** ${rec.idle.message}`, '');
  out.push(`Monthly cost: ${money(rec.cost.current)} → ${money(rec.cost.recommended)}.`);
  if (rec.riskReasons.length) out.push('', '**Risk factors**', ...rec.riskReasons.map((r) => `- ${r}`));
  if (guardrails.length) out.push('', '**Guardrails applied**', ...guardrails);
  out.push('', 'After this merges and rolls out, Opsvorn compares OOM kills, throttling, restarts, latency and error rate with the period before and alerts on a regression.');
  if (link) out.push('', `[Open in Opsvorn](${link})`);
  return out.join('\n');
}

/** Builds the pull request: edits the workload's manifest or Helm values, or adds a patch file. */
export function buildPullRequest(
  rec: WorkloadRecommendation,
  files: RepoFile[],
  opts: { base: string; branch?: string; link: string | null },
): PullRequestInfo {
  const branch = opts.branch ?? `rightsizing/${rec.namespace}-${rec.name}`.toLowerCase().replace(/[^a-z0-9/_.-]+/g, '-');
  const edits = containerEdits(rec);
  const replicas = replicaTarget(rec);
  const warnings: string[] = [];
  const changed: PullRequestInfo['files'] = [];
  const target = { kind: rec.kind, name: rec.name, namespace: rec.namespace, containers: edits, replicas };
  for (const f of files) {
    if (!YAML_FILE.test(f.path)) continue;
    const res = editManifest(f.content, target);
    if (!res) continue;
    const missing = Object.keys(edits).filter((n) => !res.edited.includes(n));
    if (missing.length) warnings.push(`${f.path}: no container named ${missing.join(', ')}.`);
    if (replicas !== null && !res.replicas) warnings.push(`${f.path}: no spec.replicas to set; scale to ${replicas} by hand.`);
    if (res.text !== f.content) changed.push({ path: f.path, before: f.content, after: res.text });
  }
  if (!changed.length) {
    // Helm values: a key named after the workload or its container, or the top level of a chart named after it.
    const keys = [rec.name, ...Object.keys(edits)];
    for (const f of files) {
      if (!VALUES_FILE.test(f.path)) continue;
      const own = f.path.toLowerCase().includes(rec.name.toLowerCase());
      const containers = rec.containers.filter((c) => edits[c.name]);
      if (!containers.length) break;
      const c = containers[0]!;
      const edit: ResourceEdit = { requests: full(c.recommended.requests), limits: full(c.recommended.limits) };
      for (const k of ['cpu', 'memory'] as const) {
        if (c.recommended.limits[k] === null && c.current.limits[k] !== null) edit.limits[k] = null;
      }
      const res = editValues(f.content, keys, edit, { topLevel: own, replicas });
      if (!res) continue;
      if (containers.length > 1) warnings.push(`${f.path}: only ${c.name} has a values block; set the others by hand.`);
      if (res.text !== f.content) changed.push({ path: f.path, before: f.content, after: res.text });
      break;
    }
  }
  if (!changed.length) {
    const path = `rightsizing/${rec.cluster}/${rec.namespace}/${rec.kind.toLowerCase()}-${rec.name}.patch.yaml`;
    warnings.push(`No manifest or values file for ${rec.kind} ${rec.namespace}/${rec.name} in the snapshot: added ${path} instead.`);
    changed.push({ path, before: '', after: strategicPatch(rec) });
  }
  return {
    provider: 'draft',
    url: null,
    number: null,
    branch,
    base: opts.base,
    title: prTitle(rec),
    body: prBody(rec, opts.link),
    files: changed,
    warnings,
  };
}
