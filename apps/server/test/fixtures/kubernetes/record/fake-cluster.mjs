// A small fake Kubernetes cluster for recording real OpenTelemetry Collector payloads (see record.mjs):
//  * a Kubernetes API server (discovery, list, watch, watch-list) over plain HTTP, enough for
//    client-go's dynamic client (k8s_objects) and typed informers (k8s_cluster, k8s_attributes);
//  * the kubelet Summary API (/stats/summary) for kubelet_stats;
//  * an OTLP/HTTP recorder that stores every export request as received (and can forward it).
//
// The cluster looks like a small EKS cluster with the usual trouble: a crash-looping (OOM-killed)
// pod, an image pull failure, a pod waiting for a GPU, a failed CronJob run, a pending volume claim,
// an autoscaler at its maximum and a cordoned node under memory pressure.
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function buildCluster(t0 = Date.now()) {
  let rv = 41_000;
  const nextRv = () => String(++rv);
  const ts = (ago) => new Date(t0 - ago).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const micro = (ago) => new Date(t0 - ago).toISOString().replace(/Z$/, '000Z');
  const hex = (n) => randomBytes(n).toString('hex');

  const N1 = 'ip-10-0-1-23.ec2.internal';
  const N2 = 'ip-10-0-2-41.ec2.internal';
  const nodeIp = { [N1]: '10.0.1.23', [N2]: '10.0.2.41' };

  const meta = (name, namespace, o = {}) => ({
    name,
    ...(namespace ? { namespace } : {}),
    uid: o.uid ?? randomUUID(),
    resourceVersion: nextRv(),
    ...(o.generation ? { generation: o.generation } : {}),
    creationTimestamp: ts(o.age ?? 30 * DAY),
    ...(o.labels ? { labels: o.labels } : {}),
    ...(o.annotations ? { annotations: o.annotations } : {}),
    ...(o.owner ? { ownerReferences: [{ apiVersion: o.owner.apiVersion, kind: o.owner.kind, name: o.owner.name, uid: o.owner.uid, controller: true, blockOwnerDeletion: true }] } : {}),
  });
  const ownerOf = (obj) => ({ apiVersion: obj.apiVersion, kind: obj.kind, name: obj.metadata.name, uid: obj.metadata.uid });

  // ------------------------------------------------------------------ nodes
  const node = (name, o) => ({
    apiVersion: 'v1',
    kind: 'Node',
    metadata: meta(name, null, {
      age: 9 * DAY,
      labels: {
        'beta.kubernetes.io/arch': 'amd64',
        'beta.kubernetes.io/os': 'linux',
        'eks.amazonaws.com/capacityType': 'ON_DEMAND',
        'eks.amazonaws.com/nodegroup': 'general',
        'kubernetes.io/arch': 'amd64',
        'kubernetes.io/hostname': name,
        'kubernetes.io/os': 'linux',
        'node.kubernetes.io/instance-type': 'm6i.xlarge',
        'topology.kubernetes.io/region': 'us-east-1',
        'topology.kubernetes.io/zone': o.zone,
      },
      annotations: { 'alpha.kubernetes.io/provided-node-ip': nodeIp[name], 'node.alpha.kubernetes.io/ttl': '0', 'volumes.kubernetes.io/controller-managed-attach-detach': 'true' },
    }),
    spec: {
      providerID: `aws:///${o.zone}/${o.instance}`,
      ...(o.cordoned ? { unschedulable: true, taints: [{ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule', timeAdded: ts(25 * MIN) }] } : {}),
    },
    status: {
      capacity: { cpu: '4', 'ephemeral-storage': '83873772Ki', 'hugepages-1Gi': '0', 'hugepages-2Mi': '0', memory: '16069056Ki', pods: '58' },
      allocatable: { cpu: '3920m', 'ephemeral-storage': '76224326324', 'hugepages-1Gi': '0', 'hugepages-2Mi': '0', memory: '15052224Ki', pods: '58' },
      conditions: [
        { type: 'MemoryPressure', status: o.memoryPressure ? 'True' : 'False', lastHeartbeatTime: ts(40_000), lastTransitionTime: ts(o.memoryPressure ? 18 * MIN : 9 * DAY), reason: o.memoryPressure ? 'KubeletHasInsufficientMemory' : 'KubeletHasSufficientMemory', message: o.memoryPressure ? 'kubelet has insufficient memory available' : 'kubelet has sufficient memory available' },
        { type: 'DiskPressure', status: 'False', lastHeartbeatTime: ts(40_000), lastTransitionTime: ts(9 * DAY), reason: 'KubeletHasNoDiskPressure', message: 'kubelet has no disk pressure' },
        { type: 'PIDPressure', status: 'False', lastHeartbeatTime: ts(40_000), lastTransitionTime: ts(9 * DAY), reason: 'KubeletHasSufficientPID', message: 'kubelet has sufficient PID available' },
        { type: 'Ready', status: 'True', lastHeartbeatTime: ts(40_000), lastTransitionTime: ts(9 * DAY), reason: 'KubeletReady', message: 'kubelet is posting ready status' },
      ],
      addresses: [
        { type: 'InternalIP', address: nodeIp[name] },
        { type: 'InternalDNS', address: name },
        { type: 'Hostname', address: name },
      ],
      daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
      nodeInfo: {
        machineID: hex(16),
        systemUUID: randomUUID(),
        bootID: randomUUID(),
        kernelVersion: '6.1.119-129.201.amzn2023.x86_64',
        osImage: 'Amazon Linux 2023.6.20241212',
        containerRuntimeVersion: 'containerd://1.7.23',
        kubeletVersion: 'v1.31.4-eks-2d5f260',
        kubeProxyVersion: 'v1.31.4-eks-2d5f260',
        operatingSystem: 'linux',
        architecture: 'amd64',
      },
    },
  });
  const nodes = [node(N1, { zone: 'us-east-1a', instance: 'i-0a1b2c3d4e5f60123' }), node(N2, { zone: 'us-east-1b', instance: 'i-0f9e8d7c6b5a40456', cordoned: true, memoryPressure: true })];

  const namespaces = ['default', 'kube-system', 'shop'].map((n) => ({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: meta(n, null, { age: 40 * DAY, labels: { 'kubernetes.io/metadata.name': n } }),
    spec: { finalizers: ['kubernetes'] },
    status: { phase: 'Active' },
  }));

  // ------------------------------------------------------------------ workloads
  const appLabels = (service, version) => ({
    'app.kubernetes.io/name': service,
    'app.kubernetes.io/part-of': 'shop',
    'tags.datadoghq.com/env': 'prod',
    'tags.datadoghq.com/service': service,
    'tags.datadoghq.com/version': version,
  });
  const container = (name, image, r = {}) => ({
    name,
    image,
    ports: r.port ? [{ name: 'http', containerPort: r.port, protocol: 'TCP' }] : undefined,
    resources: { ...(r.requests ? { requests: r.requests } : {}), ...(r.limits ? { limits: r.limits } : {}) },
    terminationMessagePath: '/dev/termination-log',
    terminationMessagePolicy: 'File',
    imagePullPolicy: 'IfNotPresent',
  });
  const template = (labels, containers, extra = {}) => ({ metadata: { labels }, spec: { containers, restartPolicy: 'Always', terminationGracePeriodSeconds: 30, dnsPolicy: 'ClusterFirst', serviceAccountName: 'default', schedulerName: 'default-scheduler', ...extra } });
  const lastApplied = (obj) => JSON.stringify({ apiVersion: obj.apiVersion, kind: obj.kind, metadata: { name: obj.metadata.name, namespace: obj.metadata.namespace }, spec: { replicas: obj.spec.replicas } });

  const checkoutImage = '123456789012.dkr.ecr.us-east-1.amazonaws.com/shop/checkout:1.8.2';
  const checkoutContainers = [container('checkout', checkoutImage, { port: 8080, requests: { cpu: '250m', memory: '256Mi' }, limits: { memory: '512Mi' } })];
  const checkoutLabels = appLabels('checkout', '1.8.2');
  const deployment = (name, ns, o) => {
    const d = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: meta(name, ns, { age: o.age ?? 30 * DAY, generation: o.generation ?? 1, labels: o.labels, annotations: { 'deployment.kubernetes.io/revision': String(o.generation ?? 1) } }),
      spec: {
        replicas: o.replicas,
        selector: { matchLabels: { 'app.kubernetes.io/name': o.selector ?? name } },
        template: template({ ...o.labels, 'app.kubernetes.io/name': o.selector ?? name }, o.containers),
        strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' } },
        revisionHistoryLimit: 10,
        progressDeadlineSeconds: 600,
      },
      status: {
        observedGeneration: o.generation ?? 1,
        replicas: o.replicas,
        updatedReplicas: o.replicas,
        readyReplicas: o.available || undefined,
        availableReplicas: o.available || undefined,
        unavailableReplicas: o.replicas - o.available || undefined,
        conditions: o.conditions,
      },
    };
    d.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'] = lastApplied(d);
    return d;
  };
  const cond = (type, status, reason, message, age) => ({ type, status, lastUpdateTime: ts(age), lastTransitionTime: ts(age), reason, message });

  const checkout = deployment('checkout', 'shop', {
    replicas: 3,
    available: 2,
    generation: 7,
    labels: checkoutLabels,
    containers: checkoutContainers,
    conditions: [
      cond('Available', 'True', 'MinimumReplicasAvailable', 'Deployment has minimum availability.', 2 * HOUR),
      cond('Progressing', 'True', 'NewReplicaSetAvailable', 'ReplicaSet "checkout-7d9f8b6c5" has successfully progressed.', 2 * HOUR),
    ],
  });
  const webImage = 'ghcr.io/acme/web:2.0.1';
  const web = deployment('web', 'shop', {
    replicas: 1,
    available: 0,
    generation: 3,
    age: 6 * DAY,
    labels: { 'app.kubernetes.io/name': 'web', 'app.kubernetes.io/version': '2.0.1', 'app.kubernetes.io/part-of': 'shop' },
    containers: [container('web', webImage, { port: 3000, requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '256Mi' } })],
    conditions: [
      cond('Available', 'False', 'MinimumReplicasUnavailable', 'Deployment does not have minimum availability.', 22 * MIN),
      cond('Progressing', 'True', 'ReplicaSetUpdated', 'ReplicaSet "web-5b7c9d8f6" is progressing.', 22 * MIN),
    ],
  });
  const corednsContainers = [container('coredns', '602401143452.dkr.ecr.us-east-1.amazonaws.com/eks/coredns:v1.11.3-eksbuild.2', { port: 53, requests: { cpu: '100m', memory: '70Mi' }, limits: { memory: '170Mi' } })];
  const coredns = deployment('coredns', 'kube-system', {
    replicas: 2,
    available: 2,
    generation: 2,
    selector: 'coredns',
    labels: { 'k8s-app': 'kube-dns', 'eks.amazonaws.com/component': 'coredns' },
    containers: corednsContainers,
    conditions: [cond('Available', 'True', 'MinimumReplicasAvailable', 'Deployment has minimum availability.', 9 * DAY), cond('Progressing', 'True', 'NewReplicaSetAvailable', 'ReplicaSet "coredns-787d4945fb" has successfully progressed.', 9 * DAY)],
  });

  const replicaSet = (dep, hash, o) => ({
    apiVersion: 'apps/v1',
    kind: 'ReplicaSet',
    metadata: meta(`${dep.metadata.name}-${hash}`, dep.metadata.namespace, {
      age: o.age,
      generation: 1,
      labels: { ...dep.spec.template.metadata.labels, 'pod-template-hash': hash },
      annotations: { 'deployment.kubernetes.io/desired-replicas': String(dep.spec.replicas), 'deployment.kubernetes.io/max-replicas': String(dep.spec.replicas + 1), 'deployment.kubernetes.io/revision': String(o.revision) },
      owner: ownerOf(dep),
    }),
    spec: { replicas: o.replicas, selector: { matchLabels: { ...dep.spec.selector.matchLabels, 'pod-template-hash': hash } }, template: { ...dep.spec.template, metadata: { labels: { ...dep.spec.template.metadata.labels, 'pod-template-hash': hash } } } },
    status: { replicas: o.replicas, fullyLabeledReplicas: o.replicas, readyReplicas: o.ready || undefined, availableReplicas: o.ready || undefined, observedGeneration: 1 },
  });
  const rsCheckout = replicaSet(checkout, '7d9f8b6c5', { replicas: 3, ready: 2, revision: 7, age: 2 * HOUR + 5 * MIN });
  const rsCheckoutOld = replicaSet(checkout, '6c8d7f9b4', { replicas: 0, ready: 0, revision: 6, age: 4 * DAY });
  const rsWeb = replicaSet(web, '5b7c9d8f6', { replicas: 1, ready: 0, revision: 3, age: 22 * MIN });
  const rsCoredns = replicaSet(coredns, '787d4945fb', { replicas: 2, ready: 2, revision: 2, age: 9 * DAY });

  const mlLabels = { 'app.kubernetes.io/name': 'ml-train', 'app.kubernetes.io/part-of': 'shop' };
  const mlTrain = {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: meta('ml-train', 'shop', { age: 12 * MIN, generation: 1, labels: mlLabels }),
    spec: {
      replicas: 1,
      serviceName: 'ml-train',
      selector: { matchLabels: { 'app.kubernetes.io/name': 'ml-train' } },
      template: template(mlLabels, [container('trainer', 'ghcr.io/acme/ml-train:0.4.0', { requests: { cpu: '2', memory: '8Gi', 'nvidia.com/gpu': '1' }, limits: { memory: '8Gi', 'nvidia.com/gpu': '1' } })]),
      volumeClaimTemplates: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'gp3-encrypted', resources: { requests: { storage: '100Gi' } } } }],
      podManagementPolicy: 'OrderedReady',
      updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 0 } },
    },
    status: { observedGeneration: 1, replicas: 1, currentReplicas: 1, updatedReplicas: 1, currentRevision: 'ml-train-6f7d8c9b5d', updateRevision: 'ml-train-6f7d8c9b5d', collisionCount: 0, availableReplicas: 0 },
  };
  const kubeProxy = {
    apiVersion: 'apps/v1',
    kind: 'DaemonSet',
    metadata: meta('kube-proxy', 'kube-system', { age: 9 * DAY, generation: 1, labels: { 'k8s-app': 'kube-proxy', 'eks.amazonaws.com/component': 'kube-proxy' } }),
    spec: {
      selector: { matchLabels: { 'k8s-app': 'kube-proxy' } },
      template: template({ 'k8s-app': 'kube-proxy' }, [container('kube-proxy', '602401143452.dkr.ecr.us-east-1.amazonaws.com/eks/kube-proxy:v1.31.3-minimal-eksbuild.2', { requests: { cpu: '100m' } })], { hostNetwork: true, priorityClassName: 'system-node-critical' }),
      updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '10%', maxSurge: 0 } },
    },
    status: { currentNumberScheduled: 2, numberMisscheduled: 0, desiredNumberScheduled: 2, numberReady: 2, observedGeneration: 1, updatedNumberScheduled: 2, numberAvailable: 2 },
  };
  const reportCron = {
    apiVersion: 'batch/v1',
    kind: 'CronJob',
    metadata: meta('report', 'shop', { age: 20 * DAY, generation: 1, labels: { 'app.kubernetes.io/name': 'report' } }),
    spec: {
      schedule: '*/30 * * * *',
      concurrencyPolicy: 'Forbid',
      suspend: false,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 1,
      jobTemplate: { spec: { backoffLimit: 0, template: { metadata: { labels: { 'app.kubernetes.io/name': 'report' } }, spec: { restartPolicy: 'Never', containers: [container('report', 'ghcr.io/acme/report:3.2.0', { requests: { cpu: '200m', memory: '256Mi' } })] } } } },
    },
    status: { lastScheduleTime: ts(9 * MIN), lastSuccessfulTime: ts(39 * MIN) },
  };
  const reportJobName = `report-${Math.floor((t0 - 9 * MIN) / MIN)}`;
  const reportJob = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: meta(reportJobName, 'shop', { age: 9 * MIN, generation: 1, labels: { 'app.kubernetes.io/name': 'report', 'batch.kubernetes.io/job-name': reportJobName, 'job-name': reportJobName }, owner: ownerOf(reportCron) }),
    spec: { parallelism: 1, completions: 1, backoffLimit: 0, completionMode: 'NonIndexed', suspend: false, template: reportCron.spec.jobTemplate.spec.template },
    status: {
      conditions: [
        { type: 'FailureTarget', status: 'True', lastProbeTime: ts(7 * MIN), lastTransitionTime: ts(7 * MIN), reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
        { type: 'Failed', status: 'True', lastProbeTime: ts(7 * MIN), lastTransitionTime: ts(7 * MIN), reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
      ],
      startTime: ts(9 * MIN),
      failed: 1,
      terminating: 0,
      uncountedTerminatedPods: {},
      ready: 0,
    },
  };

  // ------------------------------------------------------------------ pods
  let podIp = 40;
  const pod = (name, ns, o) => {
    const started = o.age ?? 2 * HOUR;
    const statuses = o.containers.map((c, i) => {
      const s = o.statuses?.[i] ?? {};
      return {
        name: c.name,
        state: s.state ?? { running: { startedAt: ts(started - 5_000) } },
        lastState: s.last ? { terminated: s.last } : {},
        ready: s.ready ?? !s.state,
        restartCount: s.restarts ?? 0,
        image: c.image,
        imageID: s.pulled === false ? '' : `${c.image.split(':')[0]}@sha256:${hex(32)}`,
        ...(s.pulled === false ? {} : { containerID: `containerd://${hex(32)}` }),
        started: s.state ? false : true,
      };
    });
    const ready = statuses.every((s) => s.ready);
    const scheduled = o.node !== null;
    const conditions = scheduled
      ? [
          { type: 'PodReadyToStartContainers', status: 'True', lastProbeTime: null, lastTransitionTime: ts(started - 3_000) },
          { type: 'Initialized', status: 'True', lastProbeTime: null, lastTransitionTime: ts(started - 1_000) },
          { type: 'Ready', status: ready ? 'True' : 'False', lastProbeTime: null, lastTransitionTime: ts(o.readyChanged ?? started - 8_000), ...(ready ? {} : { reason: o.phase === 'Failed' ? 'PodFailed' : 'ContainersNotReady', message: `containers with unready status: [${o.containers.map((c) => c.name).join(' ')}]` }) },
          { type: 'ContainersReady', status: ready ? 'True' : 'False', lastProbeTime: null, lastTransitionTime: ts(o.readyChanged ?? started - 8_000), ...(ready ? {} : { reason: o.phase === 'Failed' ? 'PodFailed' : 'ContainersNotReady', message: `containers with unready status: [${o.containers.map((c) => c.name).join(' ')}]` }) },
          { type: 'PodScheduled', status: 'True', lastProbeTime: null, lastTransitionTime: ts(started) },
        ]
      : [{ type: 'PodScheduled', status: 'False', lastProbeTime: null, lastTransitionTime: ts(started), reason: 'Unschedulable', message: o.unschedulable }];
    const ip = o.hostNetwork ? nodeIp[o.node] : `10.0.${o.node === N2 ? 2 : 1}.${podIp++}`;
    return {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: meta(name, ns, { age: started, labels: o.labels, annotations: o.annotations, owner: o.owner }),
      spec: {
        containers: o.containers,
        restartPolicy: o.restartPolicy ?? 'Always',
        terminationGracePeriodSeconds: 30,
        dnsPolicy: 'ClusterFirst',
        serviceAccountName: 'default',
        ...(scheduled ? { nodeName: o.node } : {}),
        ...(o.hostNetwork ? { hostNetwork: true } : {}),
        schedulerName: 'default-scheduler',
        tolerations: [
          { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
          { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
        ],
        priority: 0,
        enableServiceLinks: true,
        preemptionPolicy: 'PreemptLowerPriority',
      },
      status: {
        phase: o.phase ?? 'Running',
        conditions,
        ...(scheduled ? { hostIP: nodeIp[o.node], hostIPs: [{ ip: nodeIp[o.node] }], podIP: ip, podIPs: [{ ip }], startTime: ts(started) } : {}),
        ...(scheduled ? { containerStatuses: statuses } : {}),
        qosClass: o.qos ?? 'Burstable',
      },
    };
  };

  const podOf = (rs, suffix, o) =>
    pod(`${rs.metadata.name}-${suffix}`, rs.metadata.namespace, {
      ...o,
      labels: rs.spec.template.metadata.labels,
      containers: rs.spec.template.spec.containers,
      owner: ownerOf(rs),
    });
  const oomFinished = 3 * MIN;
  const pods = [
    podOf(rsCheckout, 'k2x8p', { node: N1 }),
    podOf(rsCheckout, 'r7m4w', { node: N2 }),
    podOf(rsCheckout, 'zz9qp', {
      node: N1,
      readyChanged: 41 * MIN,
      statuses: [
        {
          state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container=checkout pod=checkout-7d9f8b6c5-zz9qp_shop' } },
          last: { exitCode: 137, reason: 'OOMKilled', startedAt: ts(oomFinished + 95_000), finishedAt: ts(oomFinished), containerID: `containerd://${hex(32)}` },
          ready: false,
          restarts: 7,
        },
      ],
    }),
    podOf(rsWeb, 'q9t2n', {
      node: N1,
      phase: 'Pending',
      age: 22 * MIN,
      statuses: [{ state: { waiting: { reason: 'ImagePullBackOff', message: `Back-off pulling image "${webImage}": ErrImagePull: failed to pull and unpack image "${webImage}": failed to resolve reference "${webImage}": failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token?scope=repository%3Aacme%2Fweb%3Apull&service=ghcr.io: 401 Unauthorized` } }, ready: false, pulled: false }],
    }),
    podOf(rsCoredns, '4xk9s', { node: N1, age: 9 * DAY }),
    podOf(rsCoredns, '8jq2m', { node: N2, age: 9 * DAY }),
    pod('ml-train-0', 'shop', {
      node: null,
      phase: 'Pending',
      age: 12 * MIN,
      labels: { ...mlLabels, 'apps.kubernetes.io/pod-index': '0', 'controller-revision-hash': 'ml-train-6f7d8c9b5d', 'statefulset.kubernetes.io/pod-name': 'ml-train-0' },
      containers: mlTrain.spec.template.spec.containers,
      owner: ownerOf(mlTrain),
      unschedulable: '0/2 nodes are available: 1 Insufficient nvidia.com/gpu, 1 node(s) were unschedulable. preemption: 0/2 nodes are available: 1 No preemption victims found for incoming pod, 1 Preemption is not helpful for scheduling.',
    }),
    pod(`${reportJobName}-x7k2d`, 'shop', {
      node: N1,
      phase: 'Failed',
      age: 9 * MIN,
      restartPolicy: 'Never',
      labels: { 'app.kubernetes.io/name': 'report', 'batch.kubernetes.io/controller-uid': reportJob.metadata.uid, 'batch.kubernetes.io/job-name': reportJobName, 'job-name': reportJobName, 'controller-uid': reportJob.metadata.uid },
      containers: reportJob.spec.template.spec.containers,
      owner: ownerOf(reportJob),
      readyChanged: 7 * MIN,
      statuses: [{ state: { terminated: { exitCode: 1, reason: 'Error', startedAt: ts(9 * MIN - 4_000), finishedAt: ts(7 * MIN), containerID: `containerd://${hex(32)}` } }, ready: false }],
    }),
    ...[N1, N2].map((n, i) =>
      pod(`kube-proxy-${['p4w2c', 'tz8kq'][i]}`, 'kube-system', {
        node: n,
        age: 9 * DAY,
        hostNetwork: true,
        labels: { 'k8s-app': 'kube-proxy', 'controller-revision-hash': '7c4b8f9d6', 'pod-template-generation': '1' },
        containers: kubeProxy.spec.template.spec.containers,
        owner: ownerOf(kubeProxy),
      }),
    ),
  ];

  // ------------------------------------------------------------------ services, storage, autoscaling, ingress
  const service = (name, ns, selector, port, target, clusterIP, labels) => ({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: meta(name, ns, { age: 30 * DAY, labels }),
    spec: { type: 'ClusterIP', clusterIP, clusterIPs: [clusterIP], selector, ports: [{ name: 'http', protocol: 'TCP', port, targetPort: target }], sessionAffinity: 'None', ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', internalTrafficPolicy: 'Cluster' },
    status: { loadBalancer: {} },
  });
  const services = [
    service('checkout', 'shop', { 'app.kubernetes.io/name': 'checkout' }, 80, 8080, '172.20.14.7', checkoutLabels),
    service('web', 'shop', { 'app.kubernetes.io/name': 'web' }, 80, 3000, '172.20.88.19', { 'app.kubernetes.io/name': 'web' }),
    service('kube-dns', 'kube-system', { 'k8s-app': 'kube-dns' }, 53, 53, '172.20.0.10', { 'k8s-app': 'kube-dns', 'kubernetes.io/name': 'CoreDNS' }),
  ];
  const pvcs = [
    {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: meta('data-ml-train-0', 'shop', { age: 12 * MIN, labels: mlLabels, annotations: { 'volume.beta.kubernetes.io/storage-provisioner': 'ebs.csi.aws.com', 'volume.kubernetes.io/storage-provisioner': 'ebs.csi.aws.com' } }),
      spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '100Gi' } }, storageClassName: 'gp3-encrypted', volumeMode: 'Filesystem' },
      status: { phase: 'Pending' },
    },
  ];
  const hpas = [
    {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: meta('checkout', 'shop', { age: 30 * DAY, labels: checkoutLabels }),
      spec: {
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout' },
        minReplicas: 2,
        maxReplicas: 3,
        metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
      },
      status: {
        lastScaleTime: ts(2 * HOUR),
        currentReplicas: 3,
        desiredReplicas: 3,
        currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageValue: '236m', averageUtilization: 94 } } }],
        conditions: [
          { type: 'AbleToScale', status: 'True', lastTransitionTime: ts(30 * DAY), reason: 'ReadyForNewScale', message: 'recommended size matches current size' },
          { type: 'ScalingActive', status: 'True', lastTransitionTime: ts(30 * DAY), reason: 'ValidMetricFound', message: 'the HPA was able to successfully calculate a replica count from cpu resource utilization (percentage of request)' },
          { type: 'ScalingLimited', status: 'True', lastTransitionTime: ts(2 * HOUR), reason: 'TooManyReplicas', message: 'the desired replica count is more than the maximum replica count' },
        ],
      },
    },
  ];
  const ingresses = [
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'Ingress',
      metadata: meta('storefront', 'shop', { age: 30 * DAY, labels: { 'app.kubernetes.io/part-of': 'shop' }, annotations: { 'alb.ingress.kubernetes.io/scheme': 'internet-facing' } }),
      spec: {
        ingressClassName: 'alb',
        rules: [
          {
            host: 'shop.example.com',
            http: {
              paths: [
                { path: '/checkout', pathType: 'Prefix', backend: { service: { name: 'checkout', port: { number: 80 } } } },
                { path: '/', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } },
              ],
            },
          },
        ],
      },
      status: { loadBalancer: { ingress: [{ hostname: 'k8s-shop-storefro-1a2b3c4d5e-1234567890.us-east-1.elb.amazonaws.com' }] } },
    },
  ];

  // ------------------------------------------------------------------ events (events.k8s.io/v1)
  const podByName = (n) => pods.find((p) => p.metadata.name.endsWith(n));
  const regarding = (o, fieldPath) => ({ kind: o.kind, namespace: o.metadata.namespace, name: o.metadata.name, uid: o.metadata.uid, apiVersion: o.apiVersion, resourceVersion: o.metadata.resourceVersion, ...(fieldPath ? { fieldPath } : {}) });
  // Components using the core/v1 event recorder (kubelet, most controllers) show up in
  // events.k8s.io/v1 with deprecated* fields; the scheduler records events.k8s.io/v1 events natively.
  const event = (o, e) => {
    const name = `${o.metadata.name}.${hex(8)}`;
    const base = {
      apiVersion: 'events.k8s.io/v1',
      kind: 'Event',
      metadata: meta(name, o.metadata.namespace ?? 'default', { age: e.first ?? 0 }),
      reason: e.reason,
      regarding: regarding(o, e.fieldPath),
      note: e.note,
      type: e.type,
    };
    if (e.modern)
      return {
        ...base,
        eventTime: micro(e.first ?? 0),
        ...(e.count && e.count > 1 ? { series: { count: e.count, lastObservedTime: micro(0) } } : {}),
        reportingController: e.controller,
        reportingInstance: e.instance,
        action: e.action,
      };
    return {
      ...base,
      eventTime: null,
      reportingController: e.controller,
      reportingInstance: e.host ?? '',
      deprecatedSource: { component: e.controller, ...(e.host ? { host: e.host } : {}) },
      deprecatedFirstTimestamp: ts(e.first ?? 0),
      deprecatedLastTimestamp: ts(0),
      deprecatedCount: e.count ?? 1,
    };
  };
  const crashPod = podByName('zz9qp');
  const webPod = podByName('q9t2n');
  const mlPod = podByName('ml-train-0');
  const events = () => [
    event(crashPod, { reason: 'BackOff', type: 'Warning', controller: 'kubelet', host: N1, fieldPath: 'spec.containers{checkout}', note: `Back-off restarting failed container checkout in pod ${crashPod.metadata.name}_shop(${crashPod.metadata.uid})`, count: 41, first: 40 * MIN }),
    event(crashPod, { reason: 'Killing', type: 'Normal', controller: 'kubelet', host: N1, fieldPath: 'spec.containers{checkout}', note: 'Container checkout failed liveness probe, will be restarted', first: 4 * MIN }),
    event(webPod, { reason: 'Failed', type: 'Warning', controller: 'kubelet', host: N1, fieldPath: 'spec.containers{web}', note: `Failed to pull image "${webImage}": failed to authorize: 401 Unauthorized`, count: 9, first: 22 * MIN }),
    event(mlPod, { reason: 'FailedScheduling', type: 'Warning', controller: 'default-scheduler', instance: 'default-scheduler-ip-10-0-0-12', action: 'Scheduling', note: mlPod.status.conditions[0].message, count: 4, first: 12 * MIN, modern: true }),
    event(checkout, { reason: 'ScalingReplicaSet', type: 'Normal', controller: 'deployment-controller', note: 'Scaled up replica set checkout-7d9f8b6c5 from 2 to 3', first: 2 * HOUR }),
    event(reportJob, { reason: 'BackoffLimitExceeded', type: 'Warning', controller: 'job-controller', note: 'Job has reached the specified backoff limit', first: 7 * MIN }),
    event(nodes[1], { reason: 'NodeNotSchedulable', type: 'Normal', controller: 'kubelet', host: N2, note: `Node ${N2} status is now: NodeNotSchedulable`, first: 25 * MIN }),
  ];

  const kinds = {
    'v1/nodes': { kind: 'Node', items: nodes },
    'v1/namespaces': { kind: 'Namespace', items: namespaces },
    'v1/pods': { kind: 'Pod', items: pods, namespaced: true },
    'v1/services': { kind: 'Service', items: services, namespaced: true },
    'v1/persistentvolumeclaims': { kind: 'PersistentVolumeClaim', items: pvcs, namespaced: true },
    'v1/persistentvolumes': { kind: 'PersistentVolume', items: [] },
    'v1/events': { kind: 'Event', items: [], namespaced: true },
    'v1/endpoints': { kind: 'Endpoints', items: [], namespaced: true },
    'v1/replicationcontrollers': { kind: 'ReplicationController', items: [], namespaced: true },
    'v1/resourcequotas': { kind: 'ResourceQuota', items: [], namespaced: true },
    'apps/v1/deployments': { kind: 'Deployment', items: [checkout, web, coredns], namespaced: true },
    'apps/v1/replicasets': { kind: 'ReplicaSet', items: [rsCheckout, rsCheckoutOld, rsWeb, rsCoredns], namespaced: true },
    'apps/v1/statefulsets': { kind: 'StatefulSet', items: [mlTrain], namespaced: true },
    'apps/v1/daemonsets': { kind: 'DaemonSet', items: [kubeProxy], namespaced: true },
    'batch/v1/jobs': { kind: 'Job', items: [reportJob], namespaced: true },
    'batch/v1/cronjobs': { kind: 'CronJob', items: [reportCron], namespaced: true },
    'autoscaling/v2/horizontalpodautoscalers': { kind: 'HorizontalPodAutoscaler', items: hpas, namespaced: true },
    'networking.k8s.io/v1/ingresses': { kind: 'Ingress', items: ingresses, namespaced: true },
    'networking.k8s.io/v1/ingressclasses': { kind: 'IngressClass', items: [] },
    'events.k8s.io/v1/events': { kind: 'Event', items: [], namespaced: true },
  };
  return { t0, N1, N2, kinds, events, nextRv, ts, micro, pods, crashPod, nodes };
}

// ---------------------------------------------------------------------- kubelet summary

function kubeletSummary(c, nodeName, now = Date.now()) {
  const time = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sec = Math.floor((now - c.t0) / 1000);
  const cpu = (nanoCores, base) => ({ time, usageNanoCores: nanoCores, usageCoreNanoSeconds: base + nanoCores * sec });
  const mem = (ws, extra = 0, limit = null) => ({ time, ...(limit ? { availableBytes: limit - ws } : {}), usageBytes: ws + extra, workingSetBytes: ws, rssBytes: Math.round(ws * 0.86), pageFaults: 182_311, majorPageFaults: 12 });
  const fs = (used, cap = 85_885_542_400) => ({ time, availableBytes: cap - used, capacityBytes: cap, usedBytes: used, inodesFree: 5_101_123, inodes: 5_242_304, inodesUsed: 141_181 });
  const net = (rx, tx) => ({ time, name: 'eth0', rxBytes: rx + sec * 51_200, rxErrors: 0, txBytes: tx + sec * 30_100, txErrors: 0, interfaces: [{ name: 'eth0', rxBytes: rx + sec * 51_200, rxErrors: 0, txBytes: tx + sec * 30_100, txErrors: 0 }] });
  const MiB = 1024 * 1024;
  const onNode = c.pods.filter((p) => p.spec.nodeName === nodeName && p.status.phase !== 'Failed' && p.status.phase !== 'Succeeded');
  const pods = onNode.map((p, i) => {
    const running = p.status.containerStatuses?.filter((s) => s.state.running) ?? [];
    const limitOf = (name) => {
      const spec = p.spec.containers.find((x) => x.name === name);
      const l = spec?.resources?.limits?.memory;
      return l?.endsWith('Mi') ? Number(l.slice(0, -2)) * MiB : null;
    };
    const ws = (name) => (p.metadata.name.endsWith('k2x8p') ? 493 * MiB : name === 'coredns' ? 24 * MiB : name === 'kube-proxy' ? 31 * MiB : 180 * MiB);
    const containers = running.map((s) => ({
      name: s.name,
      startTime: s.state.running.startedAt,
      cpu: cpu(s.name === 'checkout' ? 212_000_000 : 3_100_000, 9_100_000_000),
      memory: mem(ws(s.name), 4 * MiB, limitOf(s.name)),
      rootfs: { ...fs(118_784), inodesFree: undefined, availableBytes: 70_123_123_712 },
      logs: { ...fs(36_864), availableBytes: 70_123_123_712 },
    }));
    const podWs = containers.reduce((a, x) => a + x.memory.workingSetBytes, 0) + 2 * MiB;
    return {
      podRef: { name: p.metadata.name, namespace: p.metadata.namespace, uid: p.metadata.uid },
      startTime: p.status.startTime,
      containers,
      cpu: cpu(containers.reduce((a, x) => a + x.cpu.usageNanoCores, 0) + 400_000, 9_500_000_000),
      memory: mem(podWs, 6 * MiB),
      ...(p.spec.hostNetwork ? {} : { network: net(4_100_000 * (i + 1), 2_200_000 * (i + 1)) }),
      volume: [{ time, availableBytes: 16_514_879_488, capacityBytes: 16_514_891_776, usedBytes: 12_288, inodesFree: 4_031_946, inodes: 4_031_955, inodesUsed: 9, name: 'kube-api-access-' + p.metadata.uid.slice(0, 5) }],
      'ephemeral-storage': fs(155_648),
      process_stats: { process_count: containers.length * 3 },
    };
  });
  return {
    node: {
      nodeName,
      systemContainers: [
        { name: 'kubelet', startTime: c.ts(9 * DAY), cpu: cpu(41_000_000, 99_000_000_000), memory: mem(88 * MiB) },
        { name: 'pods', startTime: c.ts(9 * DAY), cpu: cpu(240_000_000, 700_000_000_000), memory: mem(1_100 * MiB) },
        { name: 'runtime', startTime: c.ts(9 * DAY), cpu: cpu(18_000_000, 50_000_000_000), memory: mem(160 * MiB) },
      ],
      startTime: c.ts(9 * DAY),
      cpu: cpu(612_000_000, 1_812_000_000_000),
      memory: { ...mem(5_210 * MiB, 3_100 * MiB), availableBytes: 15_413_477_376 - 5_210 * MiB },
      network: net(9_100_000_000, 4_300_000_000),
      fs: fs(21_474_836_480),
      runtime: { imageFs: fs(9_663_676_416), containerFs: fs(9_663_676_416) },
      rlimit: { time, maxpid: 4_194_304, curproc: 512 },
    },
    pods,
  };
}

// ---------------------------------------------------------------------- API server

const GROUPS = [
  ['apps', 'v1'],
  ['batch', 'v1'],
  ['autoscaling', 'v2'],
  ['events.k8s.io', 'v1'],
  ['networking.k8s.io', 'v1'],
];

function resourceList(c, groupVersion) {
  const prefix = `${groupVersion}/`;
  const resources = Object.entries(c.kinds)
    .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
    .map(([k, v]) => {
      const name = k.slice(prefix.length);
      return { name, singularName: v.kind.toLowerCase(), namespaced: !!v.namespaced, kind: v.kind, verbs: ['get', 'list', 'watch'] };
    });
  return { kind: 'APIResourceList', apiVersion: 'v1', groupVersion, resources };
}

function parseFieldSelector(s) {
  if (!s) return [];
  return s
    .split(',')
    .filter(Boolean)
    .map((part) => {
      const neg = part.includes('!=');
      const [k, v] = part.split(/!=|==|=/);
      return { k, v, neg };
    });
}
const fieldValue = (o, k) => k.split('.').reduce((a, p) => (a == null ? undefined : a[p]), o);
const matches = (o, ns, sel) => (!ns || o.metadata.namespace === ns) && sel.every(({ k, v, neg }) => (String(fieldValue(o, k) ?? '') === v) !== neg);

/** Parses /api/v1[/namespaces/ns]/resource[/name] and /apis/group/version[/namespaces/ns]/resource[/name]. */
function parsePath(path) {
  const parts = path.split('/').filter(Boolean);
  let gv;
  let rest;
  if (parts[0] === 'api' && parts[1] === 'v1') {
    gv = 'v1';
    rest = parts.slice(2);
  } else if (parts[0] === 'apis' && parts.length >= 3) {
    gv = `${parts[1]}/${parts[2]}`;
    rest = parts.slice(3);
  } else return null;
  if (!rest.length) return { gv };
  let ns = null;
  if (rest[0] === 'namespaces' && rest.length >= 3) {
    ns = rest[1];
    rest = rest.slice(2);
  }
  return { gv, ns, resource: rest[0], name: rest[1] ?? null };
}

export function startFakeK8s({ port = 14321, cluster, log = () => {} }) {
  const c = cluster;
  const history = []; // {rv, key, type, object}
  const watchers = new Set();
  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const status = (res, code, reason, message) => send(res, code, { kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code });
  const strip = (o) => {
    const { apiVersion, kind, ...rest } = o;
    return rest;
  };

  /** Applies a change (ADDED, MODIFIED, DELETED) to a kind and notifies watchers. */
  function emit(key, type, object) {
    const k = c.kinds[key];
    object.metadata.resourceVersion = c.nextRv();
    const idx = k.items.findIndex((x) => x.metadata.uid === object.metadata.uid);
    if (type === 'DELETED') {
      if (idx >= 0) k.items.splice(idx, 1);
    } else if (idx >= 0) k.items[idx] = object;
    else k.items.push(object);
    const ev = { rv: Number(object.metadata.resourceVersion), key, type, object: structuredClone(object) };
    history.push(ev);
    for (const w of watchers) w.push(ev);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const q = url.searchParams;
    log(`${req.method} ${req.url}`);
    if (req.method !== 'GET') return status(res, 405, 'MethodNotAllowed', 'read-only fake');
    if (path === '/stats/summary') return send(res, 200, kubeletSummary(c, c.N1));
    if (path === '/healthz' || path === '/readyz' || path === '/livez') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('ok');
    }
    if (path === '/version') return send(res, 200, { major: '1', minor: '31', gitVersion: 'v1.31.4-eks-2d5f260', gitCommit: hex40(), gitTreeState: 'clean', buildDate: '2024-12-10T19:24:10Z', goVersion: 'go1.22.9', compiler: 'gc', platform: 'linux/amd64' });
    if (path === '/api') return send(res, 200, { kind: 'APIVersions', versions: ['v1'], serverAddressByClientCIDRs: [{ clientCIDR: '0.0.0.0/0', serverAddress: `127.0.0.1:${port}` }] });
    if (path === '/apis')
      return send(res, 200, {
        kind: 'APIGroupList',
        apiVersion: 'v1',
        groups: GROUPS.map(([g, v]) => ({ name: g, versions: [{ groupVersion: `${g}/${v}`, version: v }], preferredVersion: { groupVersion: `${g}/${v}`, version: v } })),
      });
    const p = parsePath(path);
    if (!p) return status(res, 404, 'NotFound', `the server could not find the requested resource (${path})`);
    if (!p.resource) {
      if (p.gv !== 'v1' && !GROUPS.some(([g, v]) => `${g}/${v}` === p.gv)) return status(res, 404, 'NotFound', 'the server could not find the requested resource');
      return send(res, 200, resourceList(c, p.gv));
    }
    const key = `${p.gv}/${p.resource}`;
    const k = c.kinds[key];
    if (!k) return status(res, 404, 'NotFound', `the server could not find the requested resource (get ${p.resource})`);
    const apiVersion = p.gv;
    const sel = parseFieldSelector(q.get('fieldSelector'));
    if (p.name) {
      const o = k.items.find((x) => x.metadata.name === p.name && (!p.ns || x.metadata.namespace === p.ns));
      return o ? send(res, 200, o) : status(res, 404, 'NotFound', `${p.resource} "${p.name}" not found`);
    }
    const watch = q.get('watch') === 'true' || q.get('watch') === '1';
    if (!watch) {
      const items = k.items.filter((o) => matches(o, p.ns, sel)).map(strip);
      return send(res, 200, { kind: `${k.kind}List`, apiVersion, metadata: { resourceVersion: String(currentRv()) }, items });
    }
    // Watch: a JSON stream of {type, object}. With sendInitialEvents (watch-list) the current state
    // comes first as ADDED events, closed by a bookmark carrying the k8s.io/initial-events-end annotation.
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache, private' });
    const write = (type, object) => res.write(`${JSON.stringify({ type, object })}\n`);
    let since = Number(q.get('resourceVersion') || 0);
    if (q.get('sendInitialEvents') === 'true') {
      for (const o of k.items.filter((x) => matches(x, p.ns, sel))) write('ADDED', o);
      write('BOOKMARK', { kind: k.kind, apiVersion, metadata: { resourceVersion: String(currentRv()), annotations: { 'k8s.io/initial-events-end': 'true' } } });
      since = currentRv();
    } else {
      for (const ev of history) if (ev.key === key && ev.rv > since && matches(ev.object, p.ns, sel)) write(ev.type, ev.object);
    }
    const w = {
      push(ev) {
        if (ev.key === key && matches(ev.object, p.ns, sel)) write(ev.type, ev.object);
      },
    };
    watchers.add(w);
    const bookmarks = q.get('allowWatchBookmarks') === 'true' ? setInterval(() => write('BOOKMARK', { kind: k.kind, apiVersion, metadata: { resourceVersion: String(currentRv()) } }), 20_000) : null;
    const timeout = Number(q.get('timeoutSeconds') || 0);
    const timer = timeout > 0 ? setTimeout(() => res.end(), timeout * 1000) : null;
    const done = () => {
      watchers.delete(w);
      if (bookmarks) clearInterval(bookmarks);
      if (timer) clearTimeout(timer);
    };
    res.on('close', done);
    req.on('close', done);
  });
  const currentRv = () => {
    let max = 0;
    for (const k of Object.values(c.kinds)) for (const o of k.items) max = Math.max(max, Number(o.metadata.resourceVersion));
    for (const ev of history) max = Math.max(max, ev.rv);
    return max;
  };
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 60_000;
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, emit, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) })));
}
const hex40 = () => randomBytes(20).toString('hex');

// ---------------------------------------------------------------------- OTLP recorder

/** Stores every request (body as received, plus a .meta.json) and answers like Opsvorn, or forwards it. */
export function startRecorder({ port = 14320, dir, forward = '', forwardKey = '', log = () => {} }) {
  mkdirSync(dir, { recursive: true });
  let seq = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const n = String(++seq).padStart(4, '0');
      const ct = String(req.headers['content-type'] ?? '');
      const proto = ct.includes('protobuf');
      const gz = String(req.headers['content-encoding'] ?? '').includes('gzip');
      const slug = req.url.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '_');
      const file = `${n}-${slug}.${proto ? 'pb' : 'json'}${gz ? '.gz' : ''}`;
      writeFileSync(`${dir}/${file}`, body);
      let size = body.length;
      try {
        size = gz ? gunzipSync(body).length : body.length;
      } catch {}
      writeFileSync(`${dir}/${file}.meta.json`, JSON.stringify({ at: new Date().toISOString(), method: req.method, url: req.url, headers: req.headers, bytes: body.length, decompressed: size }, null, 2));
      log(`recorded ${file} (${body.length} B, ${size} B decompressed)`);
      if (forward && !req.url.startsWith('/json/')) {
        try {
          const headers = { 'content-type': ct };
          if (gz) headers['content-encoding'] = 'gzip';
          headers.authorization = forwardKey ? `Bearer ${forwardKey}` : String(req.headers.authorization ?? '');
          const up = await fetch(`${forward}${req.url}`, { method: 'POST', headers, body });
          const text = Buffer.from(await up.arrayBuffer());
          log(`forwarded ${req.url} -> ${up.status} ${text.length ? text.toString('utf8').slice(0, 200).replace(/[^\x20-\x7e]/g, '.') : ''}`);
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? ct });
          return res.end(text);
        } catch (err) {
          log(`forward failed: ${err}`);
          res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' });
          return res.end('{}');
        }
      }
      res.writeHead(200, { 'content-type': proto ? 'application/x-protobuf' : 'application/json' });
      res.end(proto ? '' : '{}');
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) })));
}
