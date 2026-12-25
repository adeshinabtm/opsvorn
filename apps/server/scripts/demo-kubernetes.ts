// The objects of the shop's cluster: nodes, workloads, pods and events, sent through the same intake
// a cluster's collector uses. Names, versions and restarts follow demo-shop, so they match the metrics,
// traces and logs of the same pods.
import { createHash } from 'node:crypto';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import { CLUSTER, createShop, DAY, HOSTS, HOUR, type Host, type Lang, MINUTE, type Pod, REGION, type Service, type Shop } from './demo-shop';

type Json = Record<string, any>;

const SHOP = 'shop';
const SYSTEM = 'kube-system';
const AGENT = 'opsvorn';
const KUBELET = 'v1.34.2-eks-ba24e9c';
/** How long the kubelet waits before it starts an out-of-memory container again. */
const BACKOFF = 40_000;

const SPEC: Record<Lang, { cpu: string; memory: string; limit: string; port: number }> = {
  java: { cpu: '500m', memory: '1Gi', limit: '2Gi', port: 8080 },
  go: { cpu: '250m', memory: '256Mi', limit: '512Mi', port: 8080 },
  python: { cpu: '300m', memory: '512Mi', limit: '768Mi', port: 8000 },
  nodejs: { cpu: '200m', memory: '256Mi', limit: '512Mi', port: 3000 },
};

const digest = (...keys: Array<string | number>) => createHash('sha256').update(keys.join('/')).digest('hex');
const iso = (t: number) => `${new Date(t).toISOString().slice(0, 19)}Z`;

function uid(...keys: Array<string | number>): string {
  const h = digest(...keys);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface Item {
  /** Plural name, as the collector reports it. */
  resource: string;
  body: Json;
}

function meta(kind: string, ns: string | null, name: string, createdAt: number, extra: Json = {}): Json {
  return { name, ...(ns ? { namespace: ns } : {}), uid: uid(kind, ns ?? '', name), creationTimestamp: iso(createdAt), ...extra };
}

const owner = (kind: string, ns: string, name: string, apiVersion = 'apps/v1') => [
  { apiVersion, kind, name, uid: uid(kind, ns, name), controller: true, blockOwnerDeletion: true },
];

const nodes = HOSTS.filter((h) => h.cluster === CLUSTER);
const instanceId = (h: Host) => `i-0${digest('instance', h.name).slice(0, 16)}`;

function node(h: Host, start: number, t: number): Item {
  const booted = start - h.uptimeHours * HOUR;
  const mem = Math.floor(h.memBytes / 1024);
  const condition = (type: string, status: string, reason: string, message: string) => ({
    type,
    status,
    reason,
    message,
    lastHeartbeatTime: iso(t),
    lastTransitionTime: iso(booted + 30_000),
  });
  return {
    resource: 'nodes',
    body: {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: meta('Node', null, h.name, booted, {
        labels: {
          'kubernetes.io/hostname': h.name,
          'kubernetes.io/arch': 'amd64',
          'kubernetes.io/os': 'linux',
          'node.kubernetes.io/instance-type': h.instanceType,
          'topology.kubernetes.io/region': REGION,
          'topology.kubernetes.io/zone': h.zone,
          'eks.amazonaws.com/nodegroup': 'shop',
          'eks.amazonaws.com/capacityType': 'ON_DEMAND',
        },
      }),
      spec: { providerID: `aws:///${h.zone}/${instanceId(h)}` },
      status: {
        capacity: { cpu: String(h.cores), memory: `${mem}Ki`, pods: '58', 'ephemeral-storage': '104845292Ki' },
        allocatable: { cpu: `${h.cores * 1000 - 90}m`, memory: `${mem - 1_019_904}Ki`, pods: '58', 'ephemeral-storage': '95551679124' },
        conditions: [
          condition('MemoryPressure', 'False', 'KubeletHasSufficientMemory', 'kubelet has sufficient memory available'),
          condition('DiskPressure', 'False', 'KubeletHasNoDiskPressure', 'kubelet has no disk pressure'),
          condition('PIDPressure', 'False', 'KubeletHasSufficientPID', 'kubelet has sufficient PID available'),
          condition('Ready', 'True', 'KubeletReady', 'kubelet is posting ready status'),
        ],
        addresses: [
          { type: 'InternalIP', address: h.ip },
          { type: 'Hostname', address: h.name },
        ],
        nodeInfo: {
          architecture: 'amd64',
          operatingSystem: 'linux',
          kubeletVersion: KUBELET,
          containerRuntimeVersion: 'containerd://2.1.4',
          kernelVersion: '6.12.55-74.119.amzn2023.x86_64',
          osImage: 'Amazon Linux 2023.9.20251117',
        },
      },
    },
  };
}

interface PodPlan {
  ns: string;
  name: string;
  host: Host;
  ip: string;
  labels: Record<string, string>;
  ownerRefs: Json[];
  container: Json;
  createdAt: number;
  /** Out-of-memory kills so far, ascending. */
  kills?: number[];
  serviceAccount?: string;
}

function pod(p: PodPlan, t: number): Item {
  const kills = p.kills ?? [];
  const last = kills.at(-1);
  const waiting = last !== undefined && t < last + BACKOFF;
  const runningSince = last === undefined ? p.createdAt + 6000 : last + BACKOFF;
  const ready = !waiting && t >= runningSince + (last === undefined ? 0 : 8000);
  const changed = iso(waiting ? last : runningSince + 8000);
  const condition = (type: string, ok: boolean, at: string) => ({
    type,
    status: ok ? 'True' : 'False',
    lastTransitionTime: at,
    ...(ok ? {} : { reason: 'ContainersNotReady', message: `containers with unready status: [${p.container.name}]` }),
  });
  return {
    resource: 'pods',
    body: {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: meta('Pod', p.ns, p.name, p.createdAt, { labels: p.labels, ownerReferences: p.ownerRefs }),
      spec: {
        nodeName: p.host.name,
        serviceAccountName: p.serviceAccount ?? 'default',
        restartPolicy: 'Always',
        containers: [p.container],
      },
      status: {
        phase: 'Running',
        qosClass: 'Burstable',
        podIP: p.ip,
        hostIP: p.host.ip,
        startTime: iso(p.createdAt),
        conditions: [
          condition('PodScheduled', true, iso(p.createdAt)),
          condition('Initialized', true, iso(p.createdAt + 1000)),
          condition('ContainersReady', ready, changed),
          condition('Ready', ready, changed),
        ],
        containerStatuses: [
          {
            name: p.container.name,
            image: p.container.image,
            imageID: `${p.container.image.split(':')[0]}@sha256:${digest('image', p.container.image)}`,
            containerID: `containerd://${digest('container', p.name, kills.length)}`,
            ready,
            started: !waiting,
            restartCount: kills.length,
            state: waiting
              ? { waiting: { reason: 'CrashLoopBackOff', message: `back-off 40s restarting failed container=${p.container.name} pod=${p.name}_${p.ns}` } }
              : { running: { startedAt: iso(runningSince) } },
            lastState:
              last === undefined
                ? {}
                : {
                    terminated: {
                      exitCode: 137,
                      reason: 'OOMKilled',
                      startedAt: iso(kills.length > 1 ? kills.at(-2)! + BACKOFF : p.createdAt + 6000),
                      finishedAt: iso(last),
                      containerID: `containerd://${digest('container', p.name, kills.length - 1)}`,
                    },
                  },
          },
        ],
      },
    },
  };
}

interface WorkloadPlan {
  ns: string;
  name: string;
  image: string;
  replicas: number;
  createdAt: number;
  requests: Json;
  limits?: Json;
  port?: number;
  labels?: Record<string, string>;
  serviceAccount?: string;
}

const labelsOf = (w: WorkloadPlan) => ({ 'app.kubernetes.io/name': w.name, ...w.labels });

function containerOf(w: WorkloadPlan, tag?: string): Json {
  return {
    name: w.name,
    image: tag ? `${w.image}:${tag}` : w.image,
    imagePullPolicy: 'IfNotPresent',
    resources: { requests: w.requests, ...(w.limits ? { limits: w.limits } : {}) },
    ...(w.port
      ? {
          ports: [{ name: 'http', containerPort: w.port, protocol: 'TCP' }],
          readinessProbe: { httpGet: { path: '/healthz', port: 'http' }, periodSeconds: 5 },
          livenessProbe: { httpGet: { path: '/healthz', port: 'http' }, periodSeconds: 10, failureThreshold: 3 },
        }
      : {}),
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true, capabilities: { drop: ['ALL'] } },
  };
}

function workload(kind: 'Deployment' | 'ReplicaSet' | 'DaemonSet', w: WorkloadPlan, extra: { name?: string; meta?: Json; labels?: Json; tag?: string; spec?: Json; status: Json }): Item {
  const labels = { ...labelsOf(w), ...extra.labels };
  return {
    resource: `${kind.toLowerCase()}s`,
    body: {
      apiVersion: 'apps/v1',
      kind,
      metadata: meta(kind, w.ns, extra.name ?? w.name, w.createdAt, { labels, generation: 1, ...extra.meta }),
      spec: {
        selector: { matchLabels: { 'app.kubernetes.io/name': w.name } },
        template: { metadata: { labels }, spec: { serviceAccountName: w.serviceAccount ?? 'default', containers: [containerOf(w, extra.tag)] } },
        ...extra.spec,
      },
      status: extra.status,
    },
  };
}

function deployment(w: WorkloadPlan, o: { ready: number; since: number; revision: number; tag?: string; labels?: Json }): Item {
  const available = o.ready >= Math.ceil(w.replicas * 0.75);
  return workload('Deployment', w, {
    tag: o.tag,
    labels: o.labels,
    meta: { generation: o.revision, annotations: { 'deployment.kubernetes.io/revision': String(o.revision) } },
    spec: { replicas: w.replicas, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } } },
    status: {
      observedGeneration: o.revision,
      replicas: w.replicas,
      updatedReplicas: w.replicas,
      readyReplicas: o.ready,
      availableReplicas: o.ready,
      ...(o.ready < w.replicas ? { unavailableReplicas: w.replicas - o.ready } : {}),
      conditions: [
        {
          type: 'Available',
          status: available ? 'True' : 'False',
          reason: available ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable',
          message: available ? 'Deployment has minimum availability.' : 'Deployment does not have minimum availability.',
          lastTransitionTime: iso(o.since),
          lastUpdateTime: iso(o.since),
        },
        { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable', message: 'ReplicaSet has successfully progressed.', lastTransitionTime: iso(w.createdAt), lastUpdateTime: iso(o.since) },
      ],
    },
  });
}

/** A Deployment of the platform team with its ReplicaSet and pods. */
function platformDeployment(w: WorkloadPlan, firstNode: number, t: number): Item[] {
  const hash = digest('rs', w.ns, w.name).slice(0, 10);
  const rs = `${w.name}-${hash}`;
  const labels = { ...labelsOf(w), 'pod-template-hash': hash };
  return [
    deployment(w, { ready: w.replicas, since: w.createdAt + MINUTE, revision: 1 }),
    workload('ReplicaSet', w, {
      name: rs,
      labels: { 'pod-template-hash': hash },
      meta: { ownerReferences: owner('Deployment', w.ns, w.name) },
      spec: { replicas: w.replicas },
      status: { replicas: w.replicas, readyReplicas: w.replicas, availableReplicas: w.replicas, observedGeneration: 1 },
    }),
    ...Array.from({ length: w.replicas }, (_, i) => {
      const host = nodes[(firstNode + i) % nodes.length]!;
      return pod(
        {
          ns: w.ns,
          name: `${rs}-${digest('pod', rs, i).slice(0, 5)}`,
          host,
          ip: `${host.ip.split('.').slice(0, 3).join('.')}.${150 + firstNode * 7 + i}`,
          labels,
          ownerRefs: owner('ReplicaSet', w.ns, rs),
          container: containerOf(w),
          createdAt: w.createdAt,
          serviceAccount: w.serviceAccount,
        },
        t,
      );
    }),
  ];
}

function daemonSet(w: WorkloadPlan, index: number, start: number, t: number): Item[] {
  return [
    workload('DaemonSet', w, {
      status: {
        desiredNumberScheduled: nodes.length,
        currentNumberScheduled: nodes.length,
        updatedNumberScheduled: nodes.length,
        numberReady: nodes.length,
        numberAvailable: nodes.length,
        numberMisscheduled: 0,
        observedGeneration: 1,
      },
    }),
    ...nodes.map((host) =>
      pod(
        {
          ns: w.ns,
          name: `${w.name}-${digest('ds', w.name, host.name).slice(0, 5)}`,
          host,
          ip: `${host.ip.split('.').slice(0, 3).join('.')}.${100 + index}`,
          labels: { ...labelsOf(w), 'controller-revision-hash': digest('rev', w.name).slice(0, 10) },
          ownerRefs: owner('DaemonSet', w.ns, w.name),
          container: containerOf(w),
          createdAt: Math.max(w.createdAt, start - host.uptimeHours * HOUR + 20_000),
          serviceAccount: w.serviceAccount,
        },
        t,
      ),
    ),
  ];
}

const replicaSetOf = (p: Pod) => p.name.slice(0, p.name.lastIndexOf('-'));
const isLeaky = (shop: Shop, svc: Service, p: Pod) => svc === shop.services.worker && p === svc.pods[0];

/** When the running version of a service was deployed; services that never changed are 40 days old. */
function deployedAt(svc: Service, t: number, start: number): { at: number; index: number } {
  const index = Math.max(0, svc.versions.filter(([from]) => from <= t).length - 1);
  const from = svc.versions[index]?.[0] ?? 0;
  return { at: from > start - 60 * DAY ? from : start - 40 * DAY, index };
}

function shopObjects(shop: Shop, start: number, t: number): Item[] {
  const out: Item[] = [];
  for (const svc of Object.values(shop.services)) {
    const spec = SPEC[svc.lang];
    const version = shop.versionAt(svc, t);
    const { at, index } = deployedAt(svc, t, start);
    const w: WorkloadPlan = {
      ns: SHOP,
      name: svc.name,
      image: `ghcr.io/acme/${svc.name}`,
      replicas: svc.pods.length,
      createdAt: start - 200 * DAY,
      requests: { cpu: spec.cpu, memory: spec.memory },
      limits: { memory: spec.limit },
      port: spec.port,
      labels: { 'app.kubernetes.io/part-of': 'shop' },
    };
    const labels = { 'app.kubernetes.io/version': version };
    let ready = svc.pods.length;
    let since = at + MINUTE;
    for (const p of svc.pods) {
      const nodeStart = start - p.host.uptimeHours * HOUR + 40_000;
      const kills = isLeaky(shop, svc, p) ? shop.ooms(Math.max(at, nodeStart), t + 1) : [];
      const last = kills.at(-1);
      if (last !== undefined) since = Math.max(since, last + BACKOFF + 8000);
      if (last !== undefined && t < last + BACKOFF + 8000) ready--;
      const rs = replicaSetOf(p);
      out.push(
        pod(
          {
            ns: SHOP,
            name: p.name,
            host: p.host,
            ip: p.ip,
            labels: { ...labelsOf(w), ...labels, 'pod-template-hash': rs.slice(rs.lastIndexOf('-') + 1) },
            ownerRefs: owner('ReplicaSet', SHOP, rs),
            container: containerOf(w, version),
            createdAt: Math.max(at, nodeStart),
            kills,
          },
          t,
        ),
      );
    }
    const current = replicaSetOf(svc.pods[0]!);
    out.push(deployment(w, { ready, since: Math.min(since, t), revision: index + 1, tag: version, labels }));
    // Earlier versions keep their ReplicaSet, scaled to zero, for `kubectl rollout undo`.
    for (const [i, [from, v]] of svc.versions.entries()) {
      if (i > index || i < index - 2) continue;
      const name = i === index ? current : `${svc.name}-${digest('rs', svc.name, v).slice(0, 10)}`;
      const replicas = i === index ? svc.pods.length : 0;
      out.push(
        workload('ReplicaSet', { ...w, createdAt: Math.max(from, start - 40 * DAY) }, {
          name,
          tag: v,
          labels: { 'app.kubernetes.io/version': v, 'pod-template-hash': name.slice(name.lastIndexOf('-') + 1) },
          meta: { ownerReferences: owner('Deployment', SHOP, svc.name), annotations: { 'deployment.kubernetes.io/revision': String(i + 1) } },
          spec: { replicas },
          status: { replicas, ...(replicas ? { readyReplicas: ready, availableReplicas: ready } : {}), observedGeneration: 1 },
        }),
      );
    }
    out.push({
      resource: 'services',
      body: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('Service', SHOP, svc.name, w.createdAt, { labels: labelsOf(w) }),
        spec: {
          type: 'ClusterIP',
          clusterIP: `172.20.${parseInt(digest('ip', svc.name).slice(0, 2), 16)}.${parseInt(digest('ip', svc.name).slice(2, 4), 16)}`,
          selector: { 'app.kubernetes.io/name': svc.name },
          ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }],
        },
        status: { loadBalancer: {} },
      },
    });
  }
  return out;
}

function autoscaler(name: string, min: number, max: number, replicas: number, utilization: number, start: number): Item {
  return {
    resource: 'horizontalpodautoscalers',
    body: {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: meta('HorizontalPodAutoscaler', SHOP, name, start - 190 * DAY),
      spec: {
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name },
        minReplicas: min,
        maxReplicas: max,
        metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
      },
      status: {
        currentReplicas: replicas,
        desiredReplicas: replicas,
        currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: utilization, averageValue: `${utilization * 2}m` } } }],
        conditions: [
          { type: 'AbleToScale', status: 'True', reason: 'ReadyForNewScale', message: 'recommended size matches current size', lastTransitionTime: iso(start - 190 * DAY) },
          { type: 'ScalingActive', status: 'True', reason: 'ValidMetricFound', message: 'the HPA was able to successfully calculate a replica count from cpu resource utilization', lastTransitionTime: iso(start - 190 * DAY) },
          { type: 'ScalingLimited', status: 'False', reason: 'DesiredWithinRange', message: 'the desired count is within the acceptable range', lastTransitionTime: iso(start - 12 * DAY) },
        ],
      },
    },
  };
}

function nightlyExport(start: number, t: number): Item[] {
  const spec = { cpu: '250m', memory: '512Mi' };
  const name = 'order-export';
  const container: Json = { name, image: 'ghcr.io/acme/order-export:2.4.1', resources: { requests: spec, limits: { memory: '1Gi' } } };
  const day = Math.floor(t / DAY) * DAY + 2 * HOUR;
  const runs = [2, 1, 0].map((n) => day - n * DAY).filter((at) => at + 5 * MINUTE < t);
  return [
    {
      resource: 'cronjobs',
      body: {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: meta('CronJob', SHOP, name, start - 150 * DAY),
        spec: { schedule: '0 2 * * *', concurrencyPolicy: 'Forbid', suspend: false, jobTemplate: { spec: { template: { spec: { restartPolicy: 'OnFailure', containers: [container] } } } } },
        status: { lastScheduleTime: iso(runs.at(-1)!), lastSuccessfulTime: iso(runs.at(-1)! + 3 * MINUTE + 12_000) },
      },
    },
    ...runs.map((at) => ({
      resource: 'jobs',
      body: {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: meta('Job', SHOP, `${name}-${Math.floor(at / MINUTE)}`, at, { ownerReferences: owner('CronJob', SHOP, name, 'batch/v1') }),
        spec: { parallelism: 1, completions: 1, backoffLimit: 3, template: { spec: { restartPolicy: 'OnFailure', containers: [container] } } },
        status: {
          startTime: iso(at),
          completionTime: iso(at + 3 * MINUTE + 12_000),
          succeeded: 1,
          conditions: [{ type: 'Complete', status: 'True', reason: 'CompletionsReached', message: 'Reached expected number of succeeded pods', lastTransitionTime: iso(at + 3 * MINUTE + 12_000) }],
        },
      },
    })),
  ];
}

function objects(shop: Shop, start: number, t: number): Item[] {
  const old = start - 210 * DAY;
  const platform = (ns: string, name: string, image: string, cpu: string, memory: string, replicas: number, extra: Partial<WorkloadPlan> = {}): WorkloadPlan => ({
    ns,
    name,
    image,
    replicas,
    createdAt: ns === AGENT ? start - 65 * DAY : start - 95 * DAY,
    requests: { cpu, memory },
    limits: { memory: `${parseInt(memory, 10) * 2}Mi` },
    serviceAccount: name,
    ...extra,
  });
  const s = shop.services;
  return [
    ...['default', 'kube-system', 'kube-public', 'kube-node-lease', SHOP, AGENT].map((name) => ({
      resource: 'namespaces',
      body: {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: meta('Namespace', null, name, name === AGENT ? start - 65 * DAY : old, { labels: { 'kubernetes.io/metadata.name': name } }),
        status: { phase: 'Active' },
      },
    })),
    ...nodes.map((h) => node(h, start, t)),
    ...shopObjects(shop, start, t),
    autoscaler(s.frontend.name, 2, 8, s.frontend.pods.length, 41, start),
    autoscaler(s.checkout.name, 2, 6, s.checkout.pods.length, 38, start),
    {
      resource: 'ingresses',
      body: {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'Ingress',
        metadata: meta('Ingress', SHOP, 'shop', start - 200 * DAY),
        spec: {
          ingressClassName: 'alb',
          tls: [{ hosts: ['shop.acme.example'], secretName: 'shop-tls' }],
          rules: [{ host: 'shop.acme.example', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: s.frontend.name, port: { name: 'http' } } } }] } }],
        },
        status: { loadBalancer: { ingress: [{ hostname: 'shop-prod-1904417.us-east-1.elb.amazonaws.com' }] } },
      },
    },
    ...nightlyExport(start, t),
    ...platformDeployment(platform(SYSTEM, 'coredns', 'registry.k8s.io/coredns/coredns:v1.12.4', '100m', '70Mi', 2), 0, t),
    ...platformDeployment(platform(SYSTEM, 'metrics-server', 'registry.k8s.io/metrics-server/metrics-server:v0.8.0', '100m', '200Mi', 1), 2, t),
    ...platformDeployment(platform(SYSTEM, 'cluster-autoscaler', 'registry.k8s.io/autoscaling/cluster-autoscaler:v1.34.1', '100m', '300Mi', 1), 3, t),
    ...platformDeployment(platform(SYSTEM, 'aws-load-balancer-controller', 'public.ecr.aws/eks/aws-load-balancer-controller:v2.14.1', '100m', '128Mi', 2), 1, t),
    ...platformDeployment(platform(AGENT, 'opsvorn-k8s-cluster', 'otel/opentelemetry-collector-k8s:0.140.0', '100m', '256Mi', 1), 4, t),
    ...daemonSet(platform(SYSTEM, 'aws-node', 'public.ecr.aws/eks/aws-vpc-cni:v1.20.4', '50m', '64Mi', 0), 1, start, t),
    ...daemonSet(platform(SYSTEM, 'kube-proxy', 'public.ecr.aws/eks/kube-proxy:v1.34.1', '100m', '64Mi', 0), 2, start, t),
    ...daemonSet(platform(AGENT, 'opsvorn-k8s-node', 'otel/opentelemetry-collector-k8s:0.140.0', '200m', '512Mi', 0), 3, start, t),
  ];
}

interface ClusterEvent {
  at: number;
  kind: string;
  apiVersion: string;
  ns: string | null;
  name: string;
  reason: string;
  message: string;
  type: 'Normal' | 'Warning';
  component: string;
  host?: string;
}

/** What `kubectl get events` would have shown in (from, to]: restarts of the leaking worker and rollouts. */
function events(shop: Shop, start: number, from: number, to: number): ClusterEvent[] {
  const out: ClusterEvent[] = [];
  const worker = shop.services.worker;
  const leaky = worker.pods[0]!;
  const podEvent = (p: Pod, at: number, reason: string, message: string, type: ClusterEvent['type'] = 'Normal') =>
    out.push({ at, kind: 'Pod', apiVersion: 'v1', ns: SHOP, name: p.name, reason, message, type, component: 'kubelet', host: p.host.name });
  for (const at of shop.ooms(from - HOUR, to + 1)) {
    out.push({
      at,
      kind: 'Node',
      apiVersion: 'v1',
      ns: null,
      name: leaky.host.name,
      reason: 'OOMKilling',
      message: `Memory cgroup out of memory: Killed process ${21_000 + (at % 9000)} (java) total-vm:4183612kB, anon-rss:2064480kB, file-rss:0kB, shmem-rss:0kB, UID:1000 pgtables:4660kB oom_score_adj:969`,
      type: 'Warning',
      component: 'kernel-monitor',
      host: leaky.host.name,
    });
    podEvent(leaky, at + 1000, 'BackOff', `Back-off restarting failed container ${worker.name} in pod ${leaky.name}_${SHOP}(${uid('Pod', SHOP, leaky.name)})`, 'Warning');
    podEvent(leaky, at + BACKOFF - 1000, 'Pulled', `Container image "ghcr.io/acme/${worker.name}:${shop.versionAt(worker, at)}" already present on machine`);
    podEvent(leaky, at + BACKOFF, 'Started', `Started container ${worker.name}`);
  }
  for (const svc of Object.values(shop.services)) {
    for (const [i, [at, version]] of svc.versions.entries()) {
      if (i === 0 || at <= from - HOUR || at > to) continue;
      const rs = shop.versionAt(svc, start) === version ? replicaSetOf(svc.pods[0]!) : `${svc.name}-${digest('rs', svc.name, version).slice(0, 10)}`;
      out.push({
        at,
        kind: 'Deployment',
        apiVersion: 'apps/v1',
        ns: SHOP,
        name: svc.name,
        reason: 'ScalingReplicaSet',
        message: `Scaled up replica set ${rs} from 0 to 1`,
        type: 'Normal',
        component: 'deployment-controller',
      });
      svc.pods.forEach((p, n) => podEvent(p, at + 4000 + n * 9000, 'Pulled', `Successfully pulled image "ghcr.io/acme/${svc.name}:${version}" in 3.${n}18s`));
    }
  }
  return out.filter((e) => e.at > from && e.at <= to).sort((a, b) => a.at - b.at);
}

const eventBody = (e: ClusterEvent): Json => ({
  type: 'ADDED',
  object: {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { ...meta('Event', e.ns ?? 'default', `${e.name}.${digest(e.name, e.reason, e.at).slice(0, 16)}`, e.at), resourceVersion: String(Math.floor(e.at / 1000)) },
    involvedObject: { kind: e.kind, apiVersion: e.apiVersion, name: e.name, ...(e.ns ? { namespace: e.ns } : {}), uid: uid(e.kind, e.ns ?? '', e.name) },
    reason: e.reason,
    message: e.message,
    type: e.type,
    count: 1,
    firstTimestamp: iso(e.at),
    lastTimestamp: iso(e.at),
    source: { component: e.component, ...(e.host ? { host: e.host } : {}) },
  },
});

function anyValue(v: unknown): Json {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(anyValue) } };
  return { kvlistValue: { values: Object.entries((v ?? {}) as Json).map(([key, value]) => ({ key, value: anyValue(value) })) } };
}

function payload(records: Array<{ resource: string; at: number; body: Json }>): Json {
  return {
    resourceLogs: [
      {
        resource: { attributes: [{ key: 'k8s.cluster.name', value: { stringValue: CLUSTER } }] },
        scopeLogs: [
          {
            scope: { name: 'github.com/open-telemetry/opentelemetry-collector-contrib/receiver/k8sobjectsreceiver', version: '0.140.0' },
            logRecords: records.map((r) => ({
              observedTimeUnixNano: `${r.at}000000`,
              body: anyValue(r.body),
              attributes: [{ key: 'k8s.resource.name', value: { stringValue: r.resource } }],
            })),
          },
        ],
      },
    ],
  };
}

export const seed: DemoSeed = async (kit: DemoKit): Promise<DemoPillar | undefined> => {
  if (!kit.app) return undefined;
  const { app } = kit;
  const shop = createShop(kit.start, 7);
  const token = await kit.ingestKey('Cluster collector (shop-prod)');
  const send = async (records: Array<{ resource: string; at: number; body: Json }>) => {
    if (!records.length) return;
    const res = await app.inject({
      method: 'POST',
      url: '/k8s/otlp/v1/logs',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      payload: JSON.stringify(payload(records)),
    });
    if (res.statusCode !== 200 || res.body !== '{}') kit.log(`Kubernetes demo objects: HTTP ${res.statusCode} ${res.body.slice(0, 200)}`);
  };
  const pull = (t: number) => send(objects(shop, kit.start, t).map((o) => ({ resource: o.resource, at: t, body: o.body })));
  const watch = (from: number, to: number) => send(events(shop, kit.start, from, to).map((e) => ({ resource: 'events', at: e.at, body: eventBody(e) })));

  let seen = Date.now();
  await pull(seen);
  await watch(seen - 6 * HOUR, seen);

  let timer: NodeJS.Timeout | undefined;
  let busy: Promise<void> = Promise.resolve();
  return {
    lines: [`Kubernetes:  ${CLUSTER}, ${nodes.length} nodes; order-worker is killed for using too much memory (/infrastructure/kubernetes)`],
    start() {
      timer = setInterval(() => {
        const t = Date.now();
        const from = seen;
        seen = t;
        busy = busy.then(() => pull(t)).then(() => watch(from, t)).catch((err) => kit.log(`Kubernetes demo objects: ${String(err)}`));
      }, MINUTE);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      await busy;
    },
  };
};
