// Get started guides for Google Cloud workloads (GKE, Cloud Run and Cloud Run functions), plus the
// OpenTelemetry Collector Helm chart helpers that the AKS guide shares.
import { ChevronsRight, Hexagon } from 'lucide-react';
import type { GuideContext, SourceGuide } from '../../guides';
import { lines, sq } from './shell';

/** The opentelemetry-collector Helm chart version the values were rendered and validated with. */
export const COLLECTOR_CHART_VERSION = '0.184.3';

/** The in-cluster OTLP/HTTP address of the collector the Helm values create. */
export const COLLECTOR_SERVICE_URL = 'http://opsvorn-otel.opsvorn.svc.cluster.local:4318';

interface CollectorValuesOptions {
  /** Resource detector preset: gcp on GKE, aks on AKS. */
  detector: 'gcp' | 'aks';
  /** Comment lines and the logsCollection preset (commented out when the platform ships logs). */
  logs: string[];
}

/** Values for the opentelemetry-collector chart: a DaemonSet that exports to Opsvorn. */
export function collectorValues(c: GuideContext, o: CollectorValuesOptions): string {
  return `mode: daemonset
image:
  repository: otel/opentelemetry-collector-k8s
fullnameOverride: opsvorn-otel
nodeSelector:
  kubernetes.io/os: linux

presets:
  kubernetesAttributes:
    enabled: true
  kubeletMetrics:
    enabled: true
  hostMetrics:
    enabled: true
  resourceDetection:
    enabled: true
    ${o.detector}:
      enabled: true
${o.logs.map((l) => `  ${l}`).join('\n')}

# Pods reach the collector through this Service, which keeps their traffic on the node
# (internalTrafficPolicy: Local), so the collector opens no ports on the node itself.
service:
  enabled: true
ports:
  otlp: { hostPort: null }
  otlp-http: { hostPort: null }
  jaeger-compact: { hostPort: null }
  jaeger-thrift: { hostPort: null }
  jaeger-grpc: { hostPort: null }
  zipkin: { hostPort: null }

extraEnvs:
  - name: OPSVORN_INGEST_KEY
    valueFrom:
      secretKeyRef:
        name: opsvorn-ingest-key
        key: key

resources:
  limits:
    memory: 512Mi

config:
  exporters:
    otlphttp/opsvorn:
      endpoint: ${c.base}
      headers:
        Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
      compression: gzip
  service:
    pipelines:
      traces:
        exporters: [otlphttp/opsvorn]
      metrics:
        exporters: [otlphttp/opsvorn]
      logs:
        exporters: [otlphttp/opsvorn]`;
}

export function collectorInstall(c: GuideContext): string {
  return lines(
    'kubectl create namespace opsvorn',
    `kubectl create secret generic opsvorn-ingest-key --namespace opsvorn --from-literal=key=${sq(c.key)}`,
    'helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts',
    'helm repo update open-telemetry',
    'helm upgrade --install opsvorn-otel open-telemetry/opentelemetry-collector \\',
    `  --namespace opsvorn --version ${COLLECTOR_CHART_VERSION} --values opsvorn-otel-values.yaml`,
    'kubectl rollout status daemonset/opsvorn-otel-agent --namespace opsvorn',
  );
}

/** The container env of an instrumented workload sending OTLP to the node's collector. */
export const COLLECTOR_POD_ENV = `# In the Deployment (or StatefulSet, Job…) of each instrumented app:
spec:
  template:
    spec:
      containers:
        - name: checkout
          env:
            - name: OTEL_SERVICE_NAME
              value: checkout
            - name: OTEL_RESOURCE_ATTRIBUTES
              value: deployment.environment.name=production,service.version=1.4.2
            - name: OTEL_EXPORTER_OTLP_ENDPOINT
              value: ${COLLECTOR_SERVICE_URL}
            - name: OTEL_EXPORTER_OTLP_PROTOCOL
              value: http/protobuf`;

const collectorSnippets = (c: GuideContext, values: string) => [
  {
    label: 'opsvorn-otel-values.yaml',
    hint: `Values for the OpenTelemetry Collector Helm chart (version ${COLLECTOR_CHART_VERSION}). Save them as opsvorn-otel-values.yaml.`,
    code: values,
  },
  {
    label: 'Install',
    hint: 'Stores the ingest key in a Kubernetes secret, then installs the chart in the opsvorn namespace.',
    code: collectorInstall(c),
  },
  {
    label: 'Your apps',
    hint: 'OpenTelemetry SDKs read these variables. Pods send OTLP to the collector on their own node, which adds the Kubernetes metadata.',
    code: COLLECTOR_POD_ENV,
  },
];

const otlpEndpoint = (c: GuideContext) => [{ label: 'OTLP (collector exporter)', url: c.base }];

export const GCP_GUIDES: SourceGuide[] = [
  {
    id: 'gke',
    group: 'collectors',
    label: 'Google Kubernetes Engine',
    tagline: 'OpenTelemetry Collector on every node, with Kubernetes metadata and kubelet metrics',
    icon: <Hexagon />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Install the OpenTelemetry Collector as a DaemonSet with its Helm chart. It receives OTLP from your pods, adds the namespace, pod, deployment, node and cluster to everything that passes through, and sends node, pod and container metrics from the kubelet. GKE already writes container logs to Cloud Logging: route them to Opsvorn with the Google Cloud setup (Data sources → Cloud → Google Cloud), or let the collector tail them instead.',
    notes: () => [
      'Logs from Cloud Logging keep the pod’s labels: app.kubernetes.io/name (or app, else the container name) becomes the service and app.kubernetes.io/version the version. Send container logs one way only, or you get them twice.',
      'Resource detection reads the project, the region and the cluster name from the GKE metadata server (cloud.account.id, cloud.region, k8s.cluster.name), so data from several clusters stays apart.',
      'GKE Autopilot only lets pods read /var/log on the node: set hostMetrics to false there and leave logsCollection off. Node metrics then come from Cloud Monitoring through the Google Cloud setup.',
      'Node pools with taints need matching tolerations in the values, or the collector doesn’t run on their nodes.',
    ],
    endpoints: otlpEndpoint,
    snippets: (c) =>
      collectorSnippets(
        c,
        collectorValues(c, {
          detector: 'gcp',
          logs: [
            '# GKE already sends container logs to Cloud Logging: route them with the Google Cloud',
            '# setup, or uncomment these lines to tail them here instead (not both).',
            '# logsCollection:',
            '#   enabled: true',
          ],
        }),
      ),
  },
  {
    id: 'cloud-run',
    group: 'apps',
    label: 'Cloud Run and Cloud Run functions',
    tagline: 'OpenTelemetry from your services, logs through the Cloud Logging sink',
    icon: <ChevronsRight />,
    signals: ['spans', 'metrics', 'logs'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Instrument the service with an OpenTelemetry SDK and configure its exporter with environment variables; the ingest key stays in Secret Manager. Cloud Run already writes stdout and stderr to Cloud Logging, so send logs through the Google Cloud setup (Data sources → Cloud → Google Cloud) rather than exporting them twice. JSON log lines that carry the trace and span ids open on their trace in Opsvorn.',
    notes: () => [
      'Cloud Run services and functions become the service of their logs, and the revision their version.',
      'With request-based billing, Cloud Run throttles the CPU between requests, so spans and metrics exported in the background can wait for the next request. Switch to instance-based billing (gcloud run services update --no-cpu-throttling) when you rely on metrics.',
      'The service runs as its service account (the Compute Engine default account unless you chose one); the commands give that account access to the secret.',
      'Re-running the secret command fails once the secret exists: add a version with gcloud secrets versions add opsvorn-otlp-headers --data-file=- instead.',
    ],
    endpoints: (c) => [{ label: 'OTLP', url: c.base }],
    snippets: (c) => {
      const env = `OTEL_SERVICE_NAME=$SERVICE,OTEL_EXPORTER_OTLP_ENDPOINT=${c.base},OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf,OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production`;
      const defaultSa = `RUN_SA=\${RUN_SA:-$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')-compute@developer.gserviceaccount.com}`;
      const secret = lines(
        '# The OTLP header with the ingest key, readable by the service account:',
        `printf 'x-opsvorn-key=%s' ${sq(c.key)} | gcloud secrets create opsvorn-otlp-headers --project="$PROJECT" \\`,
        '  --replication-policy=automatic --data-file=-',
        'gcloud secrets add-iam-policy-binding opsvorn-otlp-headers --project="$PROJECT" \\',
        '  --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor',
      );
      return [
        {
          label: 'Cloud Run',
          hint: 'Run in Cloud Shell or wherever gcloud is signed in. Updating the service deploys a new revision.',
          code: lines(
            'PROJECT=my-project',
            'REGION=us-central1',
            'SERVICE=checkout',
            `RUN_SA=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" --format='value(spec.template.spec.serviceAccountName)')`,
            defaultSa,
            secret,
            'gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" \\',
            `  --update-env-vars="${env}" \\`,
            '  --update-secrets=OTEL_EXPORTER_OTLP_HEADERS=opsvorn-otlp-headers:latest',
          ),
        },
        {
          label: 'Cloud Run functions',
          hint: 'Redeploys the function in the current directory with the same variables. The function’s code still has to start the OpenTelemetry SDK.',
          code: lines(
            'PROJECT=my-project',
            'REGION=us-central1',
            'SERVICE=resize-image',
            `RUN_SA=$(gcloud functions describe "$SERVICE" --project="$PROJECT" --region="$REGION" --format='value(serviceConfig.serviceAccountEmail)')`,
            defaultSa,
            secret,
            'gcloud functions deploy "$SERVICE" --gen2 --project="$PROJECT" --region="$REGION" \\',
            `  --update-env-vars="${env}" \\`,
            '  --update-secrets=OTEL_EXPORTER_OTLP_HEADERS=opsvorn-otlp-headers:latest',
          ),
        },
        {
          label: 'Log lines',
          hint: 'Write one JSON object per line to stdout. Cloud Logging lifts these fields into the log entry, and Opsvorn links the line to the span that was active.',
          code: `import { trace } from '@opentelemetry/api';

const project = 'my-project';

export function log(severity, message, fields = {}) {
  const span = trace.getActiveSpan()?.spanContext();
  console.log(
    JSON.stringify({
      severity, // DEBUG, INFO, WARNING, ERROR…
      message,
      ...fields,
      ...(span && {
        'logging.googleapis.com/trace': \`projects/\${project}/traces/\${span.traceId}\`,
        'logging.googleapis.com/spanId': span.spanId,
        'logging.googleapis.com/trace_sampled': (span.traceFlags & 1) === 1,
      }),
    }),
  );
}

log('ERROR', 'Payment declined', { order_id: 'A-1042' });`,
        },
      ];
    },
  },
];
