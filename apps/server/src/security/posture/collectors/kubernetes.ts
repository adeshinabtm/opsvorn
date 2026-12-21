// Kubernetes normalizer: raw API objects (`kubectl get -o json` items) in, posture resources out.
// Used for live clusters (objects from the Kubernetes source or posted by an agent) and by the IaC
// scanner for manifests, so both are judged by the same rules.
import type { K8sObject } from '../cloudapi';
import type { CollectedResource } from '../types';
import { SECRET_NAME, isSecretReference, obj, arrOf, strArr } from './common';

export interface K8sNormalizeOptions {
  cluster: string;
}

const POD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob', 'Pod', 'ReplicationController']);
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease', 'gatekeeper-system', 'calico-system', 'tigera-operator']);
const BUILTIN_CLUSTER_ROLES = new Set(['cluster-admin', 'admin', 'edit', 'view']);
const READ_VERBS = ['get', 'list', 'watch', '*'];
const ESCALATION_VERBS = ['bind', 'escalate', 'impersonate'];

export const k8sId = (cluster: string, kind: string, namespace: string | null | undefined, name: string): string =>
  namespace ? `k8s://${cluster}/${kind}/${namespace}/${name}` : `k8s://${cluster}/${kind}/${name}`;

/** The pod spec of a workload object, wherever its kind keeps it. */
export function podSpecOf(o: K8sObject): Record<string, unknown> | null {
  const spec = obj(o.spec);
  switch (o.kind) {
    case 'Pod':
      return spec;
    case 'CronJob':
      return obj(obj(obj(obj(spec.jobTemplate).spec).template).spec);
    default:
      return POD_KINDS.has(o.kind ?? '') ? obj(obj(spec.template).spec) : null;
  }
}

function podLabels(o: K8sObject): Record<string, string> {
  const spec = obj(o.spec);
  const meta = o.kind === 'Pod' ? obj(o.metadata) : o.kind === 'CronJob' ? obj(obj(obj(obj(spec.jobTemplate).spec).template).metadata) : obj(obj(spec.template).metadata);
  return Object.fromEntries(Object.entries(obj(meta.labels)).map(([k, v]) => [k, String(v)]));
}

function imageTag(image: string): { tag: string; latest: boolean } {
  const at = image.indexOf('@');
  if (at >= 0) return { tag: image.slice(at + 1), latest: false };
  const lastSlash = image.lastIndexOf('/');
  const colon = image.indexOf(':', lastSlash + 1);
  if (colon < 0) return { tag: 'latest', latest: true };
  const tag = image.slice(colon + 1);
  return { tag, latest: tag === 'latest' };
}

const legacySeccomp = (v: string | undefined): string | null => {
  if (!v) return null;
  if (v === 'runtime/default' || v === 'docker/default') return 'RuntimeDefault';
  if (v.startsWith('localhost/')) return 'Localhost';
  if (v === 'unconfined') return 'Unconfined';
  return null;
};

function normalizeContainer(c: Record<string, unknown>, pod: Record<string, unknown>, annotations: Record<string, string>, init: boolean) {
  const sc = obj(c.securityContext);
  const psc = obj(pod.securityContext);
  const caps = obj(sc.capabilities);
  const image = String(c.image ?? '');
  const { tag, latest } = imageTag(image);
  const env = arrOf(c.env);
  const privileged = sc.privileged === true;
  const capsAdd = strArr(caps.add).map((x) => x.toUpperCase().replace(/^CAP_/, ''));
  const name = String(c.name ?? '');
  const res = obj(c.resources);
  return {
    name,
    ...(init ? { init: true } : {}),
    image,
    imageTag: tag,
    latestTag: latest,
    privileged,
    // Kubernetes defaults allowPrivilegeEscalation to true unless explicitly disabled.
    allowPrivilegeEscalation: sc.allowPrivilegeEscalation !== false || privileged || capsAdd.includes('SYS_ADMIN'),
    runAsNonRoot: (sc.runAsNonRoot ?? psc.runAsNonRoot) === true,
    runAsUser: typeof (sc.runAsUser ?? psc.runAsUser) === 'number' ? Number(sc.runAsUser ?? psc.runAsUser) : null,
    readOnlyRootFilesystem: sc.readOnlyRootFilesystem === true,
    capabilitiesAdd: capsAdd,
    capabilitiesDrop: strArr(caps.drop).map((x) => x.toUpperCase().replace(/^CAP_/, '')),
    seccompProfile:
      (obj(sc.seccompProfile).type as string | undefined) ??
      legacySeccomp(annotations[`container.seccomp.security.alpha.kubernetes.io/${name}`]) ??
      (obj(psc.seccompProfile).type as string | undefined) ??
      legacySeccomp(annotations['seccomp.security.alpha.kubernetes.io/pod']) ??
      null,
    limits: Object.fromEntries(Object.entries(obj(res.limits)).map(([k, v]) => [k, String(v)])),
    requests: Object.fromEntries(Object.entries(obj(res.requests)).map(([k, v]) => [k, String(v)])),
    hostPorts: arrOf(c.ports)
      .map((p) => Number(p.hostPort ?? 0))
      .filter((p) => p > 0),
    livenessProbe: !!c.livenessProbe,
    readinessProbe: !!c.readinessProbe,
    secretEnv: [
      ...env.filter((e) => !!obj(obj(e.valueFrom).secretKeyRef).name || !!obj(obj(e.valueFrom).secretKeyRef).key).map((e) => String(e.name)),
      ...arrOf(c.envFrom)
        .filter((e) => !!e.secretRef)
        .map((e) => `envFrom:${String(obj(e.secretRef).name ?? '')}`),
    ],
    // Names only: values are never stored.
    plaintextSecrets: env
      .filter((e) => typeof e.value === 'string' && e.value.trim() !== '' && SECRET_NAME.test(String(e.name)) && !isSecretReference(String(e.value)))
      .map((e) => String(e.name)),
  };
}

function rbacFacts(rules: Array<Record<string, unknown>>) {
  const norm = rules.map((r) => ({
    apiGroups: strArr(r.apiGroups),
    resources: strArr(r.resources),
    verbs: strArr(r.verbs).map((v) => v.toLowerCase()),
    ...(strArr(r.resourceNames).length ? { resourceNames: strArr(r.resourceNames) } : {}),
    ...(strArr(r.nonResourceURLs).length ? { nonResourceURLs: strArr(r.nonResourceURLs) } : {}),
  }));
  const grants = (resources: string[], verbs: string[]) =>
    norm.some((r) => !r.resourceNames && r.resources.some((x) => x === '*' || resources.includes(x)) && r.verbs.some((v) => v === '*' || verbs.includes(v)));
  return {
    rules: norm,
    wildcard: norm.some((r) => r.verbs.includes('*') && (r.resources.includes('*') || r.apiGroups.includes('*'))),
    secretsRead: grants(['secrets'], READ_VERBS),
    escalationVerbs: [...new Set(norm.flatMap((r) => (r.verbs.includes('*') ? ESCALATION_VERBS : r.verbs.filter((v) => ESCALATION_VERBS.includes(v)))))],
    podCreate: grants(['pods'], ['create']),
    podExec: grants(['pods/exec', 'pods/attach'], ['create', 'get']),
  };
}

const isBuiltIn = (o: K8sObject) => {
  const name = o.metadata?.name ?? '';
  return name.startsWith('system:') || o.metadata?.labels?.['kubernetes.io/bootstrapping'] === 'rbac-defaults' || (o.kind === 'ClusterRole' && BUILTIN_CLUSTER_ROLES.has(name) && !o.metadata?.namespace);
};

const labelsOf = (o: K8sObject): Record<string, string> => Object.fromEntries(Object.entries(o.metadata?.labels ?? {}).map(([k, v]) => [k, String(v)]));

const selects = (selector: Record<string, unknown>, labels: Record<string, string>) => {
  const entries = Object.entries(selector);
  return entries.length > 0 && entries.every(([k, v]) => labels[k] === String(v));
};

/** Normalizes one cluster's objects. Objects of other kinds are ignored. */
export function normalizeKubernetes(objects: K8sObject[], opts: K8sNormalizeOptions): CollectedResource[] {
  const { cluster } = opts;
  const out: CollectedResource[] = [];
  const ns = (o: K8sObject) => o.metadata?.namespace || 'default';
  const byKind = (kind: string) => objects.filter((o) => o.kind === kind && o.metadata?.name);

  // Bare pods and controller-owned objects: only top-level workloads are reported.
  const workloads = objects.filter((o) => {
    if (!o.metadata?.name || !POD_KINDS.has(o.kind ?? '')) return false;
    const owners = o.metadata.ownerReferences ?? [];
    return !owners.some((r) => r.controller !== false && ['ReplicaSet', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'ReplicationController'].includes(r.kind ?? ''));
  });

  const serviceAccounts = byKind('ServiceAccount');
  const saAutomount = new Map(serviceAccounts.map((s) => [`${ns(s)}/${s.metadata!.name}`, (s as Record<string, unknown>).automountServiceAccountToken !== false]));
  const bindings = [...byKind('RoleBinding'), ...byKind('ClusterRoleBinding')];
  const services = byKind('Service');
  const ingresses = byKind('Ingress');
  const policies = byKind('NetworkPolicy');

  // Which service accounts are bound to cluster-admin.
  const clusterAdminSas = new Set<string>();
  for (const b of bindings) {
    const ref = obj((b as Record<string, unknown>).roleRef);
    if (ref.name !== 'cluster-admin') continue;
    for (const s of arrOf((b as Record<string, unknown>).subjects))
      if (s.kind === 'ServiceAccount') clusterAdminSas.add(`${String(s.namespace ?? b.metadata?.namespace ?? 'default')}/${String(s.name)}`);
  }

  // Services exposed outside the cluster, and the ingress → service links.
  const ingressServices = new Map<string, string[]>();
  for (const ing of ingresses) {
    const spec = obj(ing.spec);
    const backends = [
      obj(obj(spec.defaultBackend).service).name ?? obj(spec.backend).serviceName,
      ...arrOf(spec.rules).flatMap((r) => arrOf(obj(r.http).paths).map((p) => obj(obj(p.backend).service).name ?? obj(p.backend).serviceName)),
    ].filter(Boolean) as string[];
    for (const b of backends) ingressServices.set(`${ns(ing)}/${b}`, [...(ingressServices.get(`${ns(ing)}/${b}`) ?? []), ing.metadata!.name!]);
  }

  const workloadCount = new Map<string, number>();
  const saUse = new Map<string, number>();

  for (const w of workloads) {
    const pod = podSpecOf(w) ?? {};
    const namespace = ns(w);
    const name = w.metadata!.name!;
    const annotations = { ...(w.metadata?.annotations ?? {}), ...((w.kind === 'Pod' ? {} : obj(obj(obj(w.spec).template).metadata).annotations) as Record<string, string>) };
    const saName = String(pod.serviceAccountName ?? pod.serviceAccount ?? 'default');
    const saKey = `${namespace}/${saName}`;
    const automount = typeof pod.automountServiceAccountToken === 'boolean' ? pod.automountServiceAccountToken : (saAutomount.get(saKey) ?? true);
    const labels = podLabels(w);
    const exposedBy = services
      .filter((s) => ns(s) === namespace && selects(obj(obj(s.spec).selector), labels))
      .flatMap((s) => {
        const type = String(obj(s.spec).type ?? 'ClusterIP');
        const via = ingressServices.get(`${namespace}/${s.metadata!.name}`) ?? [];
        return [...(type === 'LoadBalancer' || type === 'NodePort' ? [`service/${s.metadata!.name} (${type})`] : []), ...via.map((i) => `ingress/${i}`)];
      });
    const containers = [
      ...arrOf(pod.initContainers).map((c) => normalizeContainer(c, pod, annotations, true)),
      ...arrOf(pod.containers).map((c) => normalizeContainer(c, pod, annotations, false)),
    ];
    workloadCount.set(namespace, (workloadCount.get(namespace) ?? 0) + 1);
    saUse.set(saKey, (saUse.get(saKey) ?? 0) + 1);
    const spec = obj(w.spec);
    out.push({
      resourceId: k8sId(cluster, w.kind!, namespace, name),
      type: 'k8s.workload',
      name: `${namespace}/${name}`,
      region: null,
      tags: labelsOf(w),
      relationships: [{ type: 'runs-as', target: k8sId(cluster, 'ServiceAccount', namespace, saName) }],
      config: {
        cluster,
        namespace,
        kind: w.kind,
        replicas: w.kind === 'Pod' ? 1 : w.kind === 'DaemonSet' || w.kind === 'CronJob' ? null : typeof spec.replicas === 'number' ? spec.replicas : 1,
        serviceAccountName: saName,
        automountServiceAccountToken: automount,
        hostNetwork: pod.hostNetwork === true,
        hostPID: pod.hostPID === true,
        hostIPC: pod.hostIPC === true,
        hostPathVolumes: arrOf(pod.volumes)
          .filter((v) => v.hostPath)
          .map((v) => String(obj(v.hostPath).path ?? '')),
        containers,
        exposedBy: [...new Set(exposedBy)],
        clusterAdmin: clusterAdminSas.has(saKey),
      },
    });
  }

  for (const n of byKind('Namespace')) {
    const name = n.metadata!.name!;
    out.push({
      resourceId: k8sId(cluster, 'Namespace', null, name),
      type: 'k8s.namespace',
      name,
      region: null,
      tags: labelsOf(n),
      relationships: [],
      config: {
        cluster,
        networkPolicies: policies.filter((p) => ns(p) === name).length,
        psaEnforce: n.metadata?.labels?.['pod-security.kubernetes.io/enforce'] ?? null,
        system: SYSTEM_NAMESPACES.has(name),
        workloads: workloadCount.get(name) ?? 0,
      },
    });
  }

  for (const r of [...byKind('Role'), ...byKind('ClusterRole')]) {
    const namespace = r.kind === 'Role' ? ns(r) : null;
    out.push({
      resourceId: k8sId(cluster, r.kind!, namespace, r.metadata!.name!),
      type: 'k8s.rbac.role',
      name: namespace ? `${namespace}/${r.metadata!.name}` : r.metadata!.name!,
      region: null,
      tags: labelsOf(r),
      relationships: [],
      config: { cluster, kind: r.kind, namespace, builtIn: isBuiltIn(r), ...rbacFacts(arrOf((r as Record<string, unknown>).rules)) },
    });
  }

  for (const b of bindings) {
    const namespace = b.kind === 'RoleBinding' ? ns(b) : null;
    const ref = obj((b as Record<string, unknown>).roleRef);
    const subjects = arrOf((b as Record<string, unknown>).subjects).map((s) => ({
      kind: String(s.kind ?? ''),
      name: String(s.name ?? ''),
      ...(s.kind === 'ServiceAccount' ? { namespace: String(s.namespace ?? namespace ?? 'default') } : {}),
    }));
    const refKind = String(ref.kind ?? 'ClusterRole');
    const refName = String(ref.name ?? '');
    out.push({
      resourceId: k8sId(cluster, b.kind!, namespace, b.metadata!.name!),
      type: 'k8s.rbac.binding',
      name: namespace ? `${namespace}/${b.metadata!.name}` : b.metadata!.name!,
      region: null,
      tags: labelsOf(b),
      relationships: [
        { type: 'grants-role', target: k8sId(cluster, refKind, refKind === 'Role' ? namespace : null, refName) },
        ...subjects.filter((s) => s.kind === 'ServiceAccount').map((s) => ({ type: 'binds', target: k8sId(cluster, 'ServiceAccount', s.namespace ?? null, s.name) })),
      ],
      config: {
        cluster,
        kind: b.kind,
        namespace,
        builtIn: isBuiltIn(b),
        roleRef: { kind: refKind, name: refName },
        subjects,
        clusterAdmin: refName === 'cluster-admin',
        anonymous: subjects.some((s) => (s.kind === 'User' && s.name === 'system:anonymous') || (s.kind === 'Group' && s.name === 'system:unauthenticated')),
        systemMasters: subjects.some((s) => s.kind === 'Group' && s.name === 'system:masters'),
      },
    });
  }

  for (const s of serviceAccounts) {
    const namespace = ns(s);
    const name = s.metadata!.name!;
    out.push({
      resourceId: k8sId(cluster, 'ServiceAccount', namespace, name),
      type: 'k8s.service-account',
      name: `${namespace}/${name}`,
      region: null,
      tags: labelsOf(s),
      relationships: [],
      config: {
        cluster,
        namespace,
        default: name === 'default',
        automount: saAutomount.get(`${namespace}/${name}`) ?? true,
        clusterAdmin: clusterAdminSas.has(`${namespace}/${name}`),
        usedBy: saUse.get(`${namespace}/${name}`) ?? 0,
      },
    });
  }

  for (const s of services) {
    const spec = obj(s.spec);
    const namespace = ns(s);
    out.push({
      resourceId: k8sId(cluster, 'Service', namespace, s.metadata!.name!),
      type: 'k8s.service',
      name: `${namespace}/${s.metadata!.name}`,
      region: null,
      tags: labelsOf(s),
      relationships: [],
      config: {
        cluster,
        namespace,
        serviceType: String(spec.type ?? 'ClusterIP'),
        ports: arrOf(spec.ports).map((p) => Number(p.port ?? 0)),
        loadBalancerSourceRanges: strArr(spec.loadBalancerSourceRanges),
        externalIPs: strArr(spec.externalIPs),
      },
    });
  }

  for (const i of ingresses) {
    const spec = obj(i.spec);
    const namespace = ns(i);
    out.push({
      resourceId: k8sId(cluster, 'Ingress', namespace, i.metadata!.name!),
      type: 'k8s.ingress',
      name: `${namespace}/${i.metadata!.name}`,
      region: null,
      tags: labelsOf(i),
      relationships: [],
      config: {
        cluster,
        namespace,
        tls: arrOf(spec.tls).length > 0,
        hosts: [...new Set(arrOf(spec.rules).map((r) => String(r.host ?? '*')))],
        ingressClass: (spec.ingressClassName as string | undefined) ?? i.metadata?.annotations?.['kubernetes.io/ingress.class'] ?? null,
      },
    });
  }

  return out;
}
