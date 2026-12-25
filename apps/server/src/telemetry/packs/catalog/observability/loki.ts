import { defineTile } from '../../build';

export default defineTile({
  id: 'loki',
  name: 'Loki push API',
  category: 'observability',
  link: '/logs',
  description: 'Send logs from Promtail, Grafana Alloy or any Loki client to Opsvorn: the Loki push API is built in, with labels kept as tags.',
  overview: `Opsvorn accepts the Loki push API (JSON or snappy-compressed protobuf), so existing Promtail, Grafana Alloy, Docker loki driver or Fluent Bit loki outputs only need a new URL. The service, host, level, env and source labels map to Opsvorn's log fields, other labels become tags and structured metadata becomes attributes; a source label runs the matching pack's log pipeline on the lines.`,
  logo: { monogram: 'Lk', color: '#F2CC0C', fg: '#1F1F1F' },
  keywords: ['loki', 'promtail', 'grafana alloy', 'alloy', 'logs', 'log shipping', 'logql'],
  links: [{ label: 'Loki push API', url: 'https://grafana.com/docs/loki/latest/reference/loki-http-api/#ingest-logs' }],
  sources: [
    {
      kind: 'logs',
      title: 'Promtail',
      steps: [
        {
          title: 'Point the Promtail client at Opsvorn',
          snippet: {
            language: 'yaml',
            code: `clients:
  - url: {{baseUrl}}/loki/api/v1/push
    bearer_token: {{ingestKey}}

scrape_configs:
  - job_name: nginx
    static_configs:
      - targets: [localhost]
        labels:
          source: nginx
          service: web
          __path__: /var/log/nginx/*.log`,
          },
        },
      ],
    },
    {
      kind: 'logs',
      title: 'Grafana Alloy',
      steps: [
        {
          title: 'Write to Opsvorn with loki.write',
          snippet: {
            language: 'hcl',
            code: `loki.write "opsvorn" {
  endpoint {
    url          = "{{baseUrl}}/loki/api/v1/push"
    bearer_token = "{{ingestKey}}"
  }
}

local.file_match "nginx" {
  path_targets = [{"__path__" = "/var/log/nginx/*.log", "source" = "nginx", "service" = "web"}]
}

loki.source.file "nginx" {
  targets    = local.file_match.nginx.targets
  forward_to = [loki.write.opsvorn.receiver]
}`,
          },
        },
      ],
    },
  ],
});
