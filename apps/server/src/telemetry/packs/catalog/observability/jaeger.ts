import { defineTile, OTLP_EXPORTER } from '../../build';

export default defineTile({
  id: 'jaeger',
  name: 'Jaeger',
  category: 'observability',
  link: '/apm',
  description: 'Move Jaeger-instrumented services to Opsvorn APM: OpenTelemetry SDKs export OTLP directly, and the Collector translates legacy Jaeger clients.',
  overview: `Jaeger's own clients are retired in favour of OpenTelemetry, which exports OTLP to Opsvorn directly. Services still on Jaeger clients can keep them: an OpenTelemetry Collector receives Jaeger Thrift or gRPC and forwards OTLP, so all services land in the same traces, service map and latency views in APM.`,
  logo: { monogram: 'Jg', color: '#60D0E4', fg: '#0B1F2A' },
  keywords: ['jaeger', 'tracing', 'spans', 'apm', 'opentelemetry', 'thrift'],
  links: [{ label: 'Migrating from Jaeger clients', url: 'https://www.jaegertracing.io/docs/latest/client-libraries/' }],
  sources: [
    {
      kind: 'sdk',
      title: 'OpenTelemetry SDK',
      steps: [
        {
          title: 'Export OTLP to Opsvorn',
          body: 'Every OpenTelemetry SDK reads these variables; no Jaeger exporter is needed.',
          snippet: {
            language: 'bash',
            code: `OTEL_EXPORTER_OTLP_ENDPOINT={{baseUrl}}
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer {{ingestKey}}"
OTEL_SERVICE_NAME=checkout`,
          },
        },
      ],
    },
    {
      kind: 'otel-collector',
      title: 'OpenTelemetry Collector (Jaeger clients)',
      steps: [
        {
          title: 'Receive Jaeger, export OTLP',
          body: 'Point the Jaeger clients or agents at the Collector instead of the Jaeger collector; the ports are the usual Jaeger ones.',
          snippet: {
            language: 'yaml',
            code: `receivers:
  jaeger:
    protocols:
      grpc:
        endpoint: 0.0.0.0:14250
      thrift_http:
        endpoint: 0.0.0.0:14268
      thrift_compact:
        endpoint: 0.0.0.0:6831

${OTLP_EXPORTER}

service:
  pipelines:
    traces:
      receivers: [jaeger]
      exporters: [otlphttp/opsvorn]`,
          },
        },
      ],
    },
  ],
});
