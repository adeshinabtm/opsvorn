import { defineTile } from '../../build';

export default defineTile({
  id: 'zipkin',
  name: 'Zipkin',
  category: 'observability',
  link: '/apm',
  description: 'Send Zipkin spans from Brave, zipkin-js, Sleuth or Micrometer Tracing straight to Opsvorn APM: the Zipkin v2 API is built in.',
  overview: `Opsvorn accepts the Zipkin v2 span API (JSON and proto3), so applications instrumented with Zipkin libraries only need a new reporter URL. Spans join OpenTelemetry traces in APM: service maps, latency and error rates per endpoint, and trace search. The ingest key goes in the URL because Zipkin reporters cannot add headers.`,
  logo: { monogram: 'Zk', color: '#E2524B' },
  keywords: ['zipkin', 'brave', 'sleuth', 'micrometer tracing', 'tracing', 'spans', 'apm'],
  links: [{ label: 'Zipkin v2 API', url: 'https://zipkin.io/zipkin-api/' }],
  sources: [
    {
      kind: 'sdk',
      title: 'Zipkin reporter',
      steps: [
        {
          title: 'Point the reporter at Opsvorn',
          body: 'Use this URL wherever the library takes a Zipkin endpoint. For Spring Boot with Micrometer Tracing:',
          snippet: {
            language: 'yaml',
            code: `management:
  tracing:
    sampling:
      probability: 1.0
  zipkin:
    tracing:
      endpoint: {{baseUrl}}/api/v2/spans?api-key={{ingestKey}}`,
          },
        },
      ],
    },
  ],
});
