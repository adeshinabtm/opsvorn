// The "prod-eks" Kubernetes cluster: the storefront, checkout, payments and search workloads plus
// monitoring. Mostly hardened (restricted pod security, default-deny network policies, dedicated service
// accounts), with a privileged log shipper in an unmanaged namespace, a payments API carrying a literal
// API key, an image on :latest and a CI user bound to cluster-admin.

import type { K8sObject } from '../cloudapi';
import { hexId } from '../fake';

export const K8S_FIXTURE_CLUSTER = 'prod-eks';
const ECR = '111122223333.dkr.ecr.us-east-1.amazonaws.com';

type Obj = Record<string, unknown>;

export function k8sFixture(now: number): K8sObject[] {
  const created = (seed: string, days: number) => new Date(now - days * 86_400_000 - (parseInt(hexId(seed, 4), 16) % 3600) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const meta = (name: string, namespace: string | null, labels: Record<string, string> = {}, extra: Obj = {}) => ({
    name,
    ...(namespace ? { namespace } : {}),
    uid: (() => {
      const h = hexId(`k8s:${namespace ?? ''}/${name}`, 32);
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    })(),
    labels,
    creationTimestamp: created(`${namespace}/${name}`, 120),
    ...extra,
  });

  const hardened = { allowPrivilegeEscalation: false, runAsNonRoot: true, runAsUser: 10001, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };
  const container = (name: string, image: string, port: number, extra: Obj = {}) => ({
    name,
    image,
    imagePullPolicy: 'IfNotPresent',
    ports: [{ name: 'http', containerPort: port, protocol: 'TCP' }],
    env: [
      { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://otel-collector.monitoring:4318' },
      { name: 'OTEL_SERVICE_NAME', value: name },
    ],
    resources: { requests: { cpu: '250m', memory: '256Mi' }, limits: { memory: '512Mi' } },
    livenessProbe: { httpGet: { path: '/healthz', port }, periodSeconds: 10 },
    readinessProbe: { httpGet: { path: '/ready', port }, periodSeconds: 5 },
    securityContext: hardened,
    volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
    ...extra,
  });
  const podSpec = (serviceAccountName: string, containers: Obj[], extra: Obj = {}) => ({
    serviceAccountName,
    automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
    containers,
    volumes: [{ name: 'tmp', emptyDir: {} }],
    ...extra,
  });
  const appLabels = (app: string, partOf: string) => ({ 'app.kubernetes.io/name': app, 'app.kubernetes.io/part-of': partOf, 'app.kubernetes.io/managed-by': 'argocd', team: partOf });
  const workload = (kind: string, name: string, namespace: string, partOf: string, pod: Obj, extra: Obj = {}): K8sObject => ({
    apiVersion: kind === 'CronJob' ? 'batch/v1' : 'apps/v1',
    kind,
    metadata: meta(name, namespace, appLabels(name, partOf), { annotations: { 'argocd.argoproj.io/tracking-id': `${namespace}:apps/${kind}:${namespace}/${name}` } }),
    spec:
      kind === 'CronJob'
        ? { schedule: '15 */6 * * *', concurrencyPolicy: 'Forbid', jobTemplate: { spec: { backoffLimit: 2, template: { metadata: { labels: { 'app.kubernetes.io/name': name } }, spec: { restartPolicy: 'OnFailure', ...pod } } } }, ...extra }
        : { ...(kind === 'DaemonSet' ? {} : { replicas: 3 }), selector: { matchLabels: { 'app.kubernetes.io/name': name } }, template: { metadata: { labels: { 'app.kubernetes.io/name': name, 'app.kubernetes.io/part-of': partOf } }, spec: pod }, ...extra },
  });
  const deployment = (name: string, namespace: string, partOf: string, image: string, port: number, containerExtra: Obj = {}, podExtra: Obj = {}) =>
    workload('Deployment', name, namespace, partOf, podSpec(name, [container(name, image, port, containerExtra)], podExtra));
  const serviceAccount = (name: string, namespace: string, automount = false): K8sObject => ({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: meta(name, namespace, name === 'default' ? {} : { 'app.kubernetes.io/name': name }),
    automountServiceAccountToken: automount,
  });
  const service = (name: string, namespace: string, port: number, targetPort: number, extra: Obj = {}): K8sObject => ({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: meta(name, namespace, { 'app.kubernetes.io/name': name }),
    spec: { type: 'ClusterIP', selector: { 'app.kubernetes.io/name': name }, ports: [{ name: 'http', port, targetPort, protocol: 'TCP' }], ...extra },
  });
  const namespace = (name: string, hardenedNs: boolean): K8sObject => ({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: meta(
      name,
      null,
      hardenedNs
        ? { 'kubernetes.io/metadata.name': name, 'pod-security.kubernetes.io/enforce': 'restricted', 'pod-security.kubernetes.io/enforce-version': 'latest', 'pod-security.kubernetes.io/warn': 'restricted' }
        : { 'kubernetes.io/metadata.name': name },
    ),
    spec: { finalizers: ['kubernetes'] },
  });
  const denyAll = (ns: string): K8sObject => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: meta('default-deny', ns),
    spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] },
  });
  const allowFrom = (ns: string, name: string, from: string[], port: number): K8sObject => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: meta(`allow-${name}`, ns),
    spec: {
      podSelector: { matchLabels: { 'app.kubernetes.io/name': name } },
      policyTypes: ['Ingress'],
      ingress: [{ from: from.map((n) => ({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': n } } })), ports: [{ protocol: 'TCP', port }] }],
    },
  });
  const clusterRole = (name: string, rules: Obj[], labels: Record<string, string> = {}): K8sObject => ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta(name, null, labels), rules } as K8sObject);
  const binding = (kind: 'ClusterRoleBinding' | 'RoleBinding', name: string, ns: string | null, roleRef: { kind: string; name: string }, subjects: Obj[], labels: Record<string, string> = {}): K8sObject =>
    ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind, metadata: meta(name, ns, labels), roleRef: { apiGroup: 'rbac.authorization.k8s.io', ...roleRef }, subjects } as K8sObject);
  const bootstrap = { 'kubernetes.io/bootstrapping': 'rbac-defaults' };

  const appNamespaces = ['default', 'payments', 'checkout', 'search', 'monitoring'];
  const workloadSas: Array<[string, string]> = [
    ['payments', 'payments-api'],
    ['payments', 'payments-worker'],
    ['checkout', 'checkout-web'],
    ['checkout', 'checkout-api'],
    ['search', 'search-api'],
    ['search', 'search-index'],
    ['search', 'search-reindex'],
    ['monitoring', 'grafana'],
    ['monitoring', 'prometheus'],
    ['legacy', 'log-shipper'],
  ];

  const paymentsApiRs = 'payments-api-7c9f8b6d4';

  return [
    // ------------------------------------------------------------------ namespaces and policies
    ...appNamespaces.map((n) => namespace(n, true)),
    namespace('legacy', false),
    namespace('kube-system', false),
    ...appNamespaces.map(denyAll),
    allowFrom('checkout', 'checkout-web', ['ingress-nginx'], 8080),
    allowFrom('checkout', 'checkout-api', ['checkout'], 8080),
    allowFrom('payments', 'payments-api', ['checkout'], 8443),
    allowFrom('search', 'search-api', ['checkout'], 8080),
    allowFrom('search', 'search-index', ['search'], 9200),
    allowFrom('monitoring', 'grafana', ['ingress-nginx'], 3000),

    // ------------------------------------------------------------------ service accounts
    ...appNamespaces.map((n) => serviceAccount('default', n)),
    serviceAccount('default', 'legacy', true),
    ...workloadSas.map(([ns, name]) => serviceAccount(name, ns)),

    // ------------------------------------------------------------------ workloads
    // An image tag that moves under you: nobody can tell which build is in production.
    deployment('checkout-web', 'checkout', 'checkout', `${ECR}/checkout-web:latest`, 8080),
    deployment('checkout-api', 'checkout', 'checkout', `${ECR}/checkout-api:3.8.1`, 8080, {}, { volumes: [{ name: 'tmp', emptyDir: {} }, { name: 'db-credentials', secret: { secretName: 'checkout-db' } }] }),
    // The Stripe key was pasted into the manifest during an incident and never moved to a secret.
    deployment('payments-api', 'payments', 'payments', `${ECR}/payments-api:2.14.3`, 8443, {
      env: [
        { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://otel-collector.monitoring:4318' },
        { name: 'OTEL_SERVICE_NAME', value: 'payments-api' },
        { name: 'STRIPE_API_KEY', value: 'stripe-demo-key-not-real' },
        { name: 'PAYMENTS_REGION', value: 'us-east-1' },
      ],
    }),
    {
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: meta(paymentsApiRs, 'payments', appLabels('payments-api', 'payments'), { ownerReferences: [{ kind: 'Deployment', name: 'payments-api', controller: true }] }),
      spec: { replicas: 3, template: { metadata: { labels: { 'app.kubernetes.io/name': 'payments-api' } }, spec: podSpec('payments-api', [container('payments-api', `${ECR}/payments-api:2.14.3`, 8443)]) } },
    },
    ...['x2kqp', 'm8w4z', 'tt7vd'].map(
      (suffix): K8sObject => ({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: meta(`${paymentsApiRs}-${suffix}`, 'payments', { 'app.kubernetes.io/name': 'payments-api' }, { ownerReferences: [{ kind: 'ReplicaSet', name: paymentsApiRs, controller: true }] }),
        spec: podSpec('payments-api', [container('payments-api', `${ECR}/payments-api:2.14.3`, 8443)]),
      }),
    ),
    deployment('payments-worker', 'payments', 'payments', `${ECR}/payments-worker:2.14.3`, 9090, {}, { volumes: [{ name: 'tmp', emptyDir: {} }, { name: 'queue-credentials', secret: { secretName: 'payments-queue' } }] }),
    deployment('search-api', 'search', 'search', `${ECR}/search-api:1.22.0`, 8080),
    workload(
      'StatefulSet',
      'search-index',
      'search',
      'search',
      podSpec('search-index', [
        container('search-index', 'opensearchproject/opensearch:2.13.0', 9200, {
          resources: { requests: { cpu: '2', memory: '8Gi' }, limits: { memory: '8Gi' } },
          livenessProbe: { tcpSocket: { port: 9200 }, periodSeconds: 20 },
          readinessProbe: { httpGet: { path: '/_cluster/health?local=true', port: 9200 }, periodSeconds: 10 },
          securityContext: { ...hardened, runAsUser: 1000 },
          volumeMounts: [
            { name: 'tmp', mountPath: '/tmp' },
            { name: 'data', mountPath: '/usr/share/opensearch/data' },
          ],
        }),
      ]),
      { serviceName: 'search-index', volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'gp3', resources: { requests: { storage: '200Gi' } } } }] },
    ),
    workload('CronJob', 'search-reindex', 'search', 'search', podSpec('search-reindex', [container('search-reindex', `${ECR}/search-api:1.22.0`, 8080, { args: ['reindex', '--incremental'] })])),
    deployment('grafana', 'monitoring', 'monitoring', 'grafana/grafana:10.4.2', 3000, {
      securityContext: { ...hardened, runAsUser: 472 },
      livenessProbe: { httpGet: { path: '/api/health', port: 3000 } },
      readinessProbe: { httpGet: { path: '/api/health', port: 3000 } },
    }),
    workload(
      'StatefulSet',
      'prometheus',
      'monitoring',
      'monitoring',
      podSpec(
        'prometheus',
        [
          container('prometheus', 'quay.io/prometheus/prometheus:v2.51.2', 9090, {
            args: ['--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.retention.time=15d'],
            resources: { requests: { cpu: '1', memory: '4Gi' }, limits: { memory: '6Gi' } },
            livenessProbe: { httpGet: { path: '/-/healthy', port: 9090 } },
            readinessProbe: { httpGet: { path: '/-/ready', port: 9090 } },
            securityContext: { ...hardened, runAsUser: 65534 },
            volumeMounts: [
              { name: 'tmp', mountPath: '/tmp' },
              { name: 'kube-api-access', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true },
            ],
          }),
        ],
        {
          // Prometheus discovers targets through the API with a short-lived projected token.
          volumes: [
            { name: 'tmp', emptyDir: {} },
            { name: 'kube-api-access', projected: { sources: [{ serviceAccountToken: { path: 'token', expirationSeconds: 3600 } }, { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } }] } },
          ],
        },
      ),
      { serviceName: 'prometheus' },
    ),
    // Installed by hand years ago from a blog post; runs privileged to read every node's logs.
    workload(
      'DaemonSet',
      'log-shipper',
      'legacy',
      'logging',
      podSpec(
        'log-shipper',
        [
          container('fluent-bit', 'fluent/fluent-bit:2.2.2', 2020, {
            livenessProbe: { httpGet: { path: '/', port: 2020 } },
            readinessProbe: { httpGet: { path: '/api/v1/health', port: 2020 } },
            securityContext: { privileged: true, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
            volumeMounts: [
              { name: 'tmp', mountPath: '/tmp' },
              { name: 'varlog', mountPath: '/var/log', readOnly: true },
            ],
          }),
        ],
        {
          securityContext: {},
          tolerations: [{ operator: 'Exists' }],
          volumes: [
            { name: 'tmp', emptyDir: {} },
            { name: 'varlog', hostPath: { path: '/var/log', type: 'Directory' } },
          ],
        },
      ),
    ),

    // ------------------------------------------------------------------ services and ingress
    service('checkout-web', 'checkout', 443, 8080, { type: 'LoadBalancer', ports: [{ name: 'https', port: 443, targetPort: 8080, protocol: 'TCP' }] }),
    service('checkout-api', 'checkout', 80, 8080),
    service('payments-api', 'payments', 443, 8443),
    service('search-api', 'search', 80, 8080),
    service('search-index', 'search', 9200, 9200, { clusterIP: 'None' }),
    service('grafana', 'monitoring', 80, 3000),
    service('prometheus', 'monitoring', 9090, 9090),
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'Ingress',
      metadata: meta('storefront', 'checkout', { 'app.kubernetes.io/name': 'storefront' }, { annotations: { 'cert-manager.io/cluster-issuer': 'letsencrypt-prod' } }),
      spec: {
        ingressClassName: 'nginx',
        tls: [{ hosts: ['shop.acme.example'], secretName: 'storefront-tls' }],
        rules: [{ host: 'shop.acme.example', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'checkout-web', port: { number: 443 } } } }] } }],
      },
    },

    // ------------------------------------------------------------------ RBAC
    clusterRole('cluster-admin', [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }, { nonResourceURLs: ['*'], verbs: ['*'] }], bootstrap),
    clusterRole('admin', [{ apiGroups: ['', 'apps', 'batch'], resources: ['pods', 'deployments', 'secrets', 'configmaps', 'services', 'jobs'], verbs: ['*'] }], bootstrap),
    clusterRole('edit', [{ apiGroups: ['', 'apps', 'batch'], resources: ['pods', 'deployments', 'secrets', 'configmaps', 'services', 'jobs'], verbs: ['create', 'delete', 'get', 'list', 'patch', 'update', 'watch'] }], bootstrap),
    clusterRole('view', [{ apiGroups: ['', 'apps', 'batch'], resources: ['pods', 'deployments', 'configmaps', 'services', 'jobs'], verbs: ['get', 'list', 'watch'] }], bootstrap),
    clusterRole('system:node', [{ apiGroups: [''], resources: ['pods', 'secrets', 'configmaps', 'nodes', 'nodes/status'], verbs: ['get', 'list', 'watch', 'patch', 'update'] }], bootstrap),
    binding('ClusterRoleBinding', 'cluster-admin', null, { kind: 'ClusterRole', name: 'cluster-admin' }, [{ kind: 'Group', apiGroup: 'rbac.authorization.k8s.io', name: 'system:masters' }], bootstrap),
    // Granted so the CI pipeline could install a CRD; the scope was never narrowed afterwards.
    binding('ClusterRoleBinding', 'ci-bot-admin', null, { kind: 'ClusterRole', name: 'cluster-admin' }, [{ kind: 'User', apiGroup: 'rbac.authorization.k8s.io', name: 'ci-bot' }]),
    clusterRole('prometheus', [
      { apiGroups: [''], resources: ['nodes', 'nodes/metrics', 'services', 'endpoints', 'pods'], verbs: ['get', 'list', 'watch'] },
      { apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: ['get', 'list', 'watch'] },
      { nonResourceURLs: ['/metrics'], verbs: ['get'] },
    ]),
    binding('ClusterRoleBinding', 'prometheus', null, { kind: 'ClusterRole', name: 'prometheus' }, [{ kind: 'ServiceAccount', name: 'prometheus', namespace: 'monitoring' }]),
    {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'Role',
      metadata: meta('config-reader', 'payments'),
      rules: [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get', 'list', 'watch'] }],
    },
    binding('RoleBinding', 'config-reader', 'payments', { kind: 'Role', name: 'config-reader' }, [{ kind: 'ServiceAccount', name: 'payments-api', namespace: 'payments' }]),
  ];
}
