// Cloud Logging monitored resources (`resource: {type, labels}` plus the entry's own labels) →
// Opsvorn service, host, env, version and tags. Types Opsvorn knows get specific fields (a Cloud
// Run revision is a service and version, a GKE container has a namespace, pod and node…);
// anything else keeps its labels as tags.
import { objectOf, str } from '../azure/util';

export interface GcpResourceInfo {
  type: string;
  service: string | null;
  host: string | null;
  env: string | null;
  version: string | null;
  tags: Record<string, string>;
}

const TAG_KEY_RE = /[^a-z0-9_.\-/]+/g;
const tagKey = (k: string) => k.toLowerCase().replace(TAG_KEY_RE, '_').slice(0, 100);
const tagValue = (v: string) => v.slice(0, 200);

/** "us-central1-a" → "us-central1"; regions stay as they are. */
export function regionOf(location: string | null): string | null {
  if (!location) return null;
  const l = location.toLowerCase();
  return /^[a-z]+-[a-z]+\d+-[a-z]$/.test(l) ? l.slice(0, -2) : l;
}

/** String labels of a label map. */
export function labelMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const o = objectOf(raw);
  if (!o) return out;
  for (const [k, v] of Object.entries(o)) {
    const s = str(v);
    if (s !== null) out[k] = s;
  }
  return out;
}

/** A pod label from the entry labels (GKE writes `k8s-pod/<label>` with dots turned into underscores). */
function podLabel(labels: Record<string, string>, ...names: string[]): string | null {
  for (const n of names) {
    const v = labels[`k8s-pod/${n}`] ?? labels[`k8s-pod/${n.replace(/\./g, '_')}`];
    if (v) return v;
  }
  return null;
}

const firstOf = (...v: Array<string | null | undefined>): string | null => {
  for (const s of v) if (s) return s;
  return null;
};

/**
 * Maps a monitored resource. `entryLabels` are the LogEntry's labels (pod labels, the VM name in
 * `compute.googleapis.com/resource_name`, a Cloud Run instance id…).
 */
export function gcpResource(resource: unknown, entryLabels: Record<string, string> = {}): GcpResourceInfo {
  const r = objectOf(resource) ?? {};
  const type = str(r.type) ?? 'global';
  const l = labelMap(r.labels);
  const tags: Record<string, string> = {};
  const tag = (k: string, v: string | null | undefined) => {
    if (v) tags[k] = tagValue(v);
  };
  tag('project_id', l.project_id);
  tag('resource_type', type);
  const info: GcpResourceInfo = { type, service: null, host: null, env: null, version: null, tags };
  const location = firstOf(l.location, l.zone, l.region);
  if (location) {
    tag(l.zone ? 'zone' : 'location', location);
    tag('region', regionOf(location));
  }
  const vmName = entryLabels['compute.googleapis.com/resource_name'] ?? null;

  switch (type) {
    case 'gce_instance':
      info.host = firstOf(vmName, l.instance_id);
      tag('instance_id', l.instance_id);
      break;
    case 'k8s_container':
    case 'k8s_pod': {
      tag('kube_cluster_name', l.cluster_name);
      tag('kube_namespace', l.namespace_name);
      tag('pod_name', l.pod_name);
      tag('kube_container_name', l.container_name);
      info.host = vmName;
      info.service = firstOf(podLabel(entryLabels, 'app.kubernetes.io/name', 'app', 'k8s-app', 'service'), l.container_name);
      info.version = podLabel(entryLabels, 'app.kubernetes.io/version', 'version');
      info.env = podLabel(entryLabels, 'env', 'environment', 'tags.datadoghq.com/env');
      const ddService = podLabel(entryLabels, 'tags.datadoghq.com/service');
      if (ddService) info.service = ddService;
      break;
    }
    case 'k8s_node':
      tag('kube_cluster_name', l.cluster_name);
      info.host = firstOf(l.node_name, vmName);
      break;
    case 'k8s_cluster':
      tag('kube_cluster_name', l.cluster_name);
      break;
    case 'cloud_run_revision':
      info.service = l.service_name ?? null;
      info.version = l.revision_name ?? null;
      tag('configuration_name', l.configuration_name);
      tag('revision_name', l.revision_name);
      break;
    case 'cloud_run_job':
      info.service = l.job_name ?? null;
      info.version = entryLabels['run.googleapis.com/execution_name'] ?? null;
      tag('job_name', l.job_name);
      break;
    case 'cloud_function':
      info.service = l.function_name ?? null;
      tag('function_name', l.function_name);
      break;
    case 'gae_app':
      info.service = l.module_id ?? null;
      info.version = l.version_id ?? null;
      break;
    case 'cloudsql_database': {
      // database_id is "<project>:<instance>".
      const id = l.database_id ?? '';
      info.host = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id || null;
      tag('database_id', id);
      break;
    }
    case 'http_load_balancer':
    case 'l7_lb_rule':
    case 'internal_http_lb_rule':
      info.service = firstOf(l.backend_service_name, l.url_map_name);
      tag('url_map_name', l.url_map_name);
      tag('forwarding_rule_name', l.forwarding_rule_name);
      tag('target_proxy_name', l.target_proxy_name);
      tag('backend_service_name', l.backend_service_name);
      break;
    case 'gcs_bucket':
      info.service = l.bucket_name ?? null;
      tag('bucket_name', l.bucket_name);
      break;
    case 'bigquery_resource':
    case 'bigquery_dataset':
    case 'bigquery_project':
      info.service = 'bigquery';
      tag('dataset_id', l.dataset_id);
      break;
    case 'pubsub_topic':
      info.service = l.topic_id ?? null;
      tag('topic_id', l.topic_id);
      break;
    case 'pubsub_subscription':
      info.service = l.subscription_id ?? null;
      tag('subscription_id', l.subscription_id);
      break;
    case 'global':
    case 'project':
      break;
    default:
      for (const [k, v] of Object.entries(l)) {
        if (k === 'project_id' || Object.keys(tags).length >= 20) continue;
        tag(tagKey(k), v);
      }
  }
  if (!info.env) info.env = entryLabels.env ?? entryLabels.environment ?? null;
  return info;
}
