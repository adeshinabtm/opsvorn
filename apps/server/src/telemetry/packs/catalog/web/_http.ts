// Shared HTTP access-log enrichment for web servers and proxies (not a pack).

/** Sets http.status_category from http.status_code, then the log status from it (or from `level`). */
export const httpStatus = (levelAttr = 'level'): Array<Record<string, unknown>> => [
  {
    type: 'category',
    name: 'Status category',
    target: 'http.status_category',
    rules: [
      { query: '@http.status_code:>=500', value: 'error' },
      { query: '@http.status_code:>=400', value: 'warning' },
      { query: '@http.status_code:>=100', value: 'info' },
    ],
  },
  { type: 'status_remapper', name: 'Status', sources: ['http.status_category', levelAttr] },
];

/** URL and user-agent parsing for parsed access logs. */
export const httpDetails: Array<Record<string, unknown>> = [
  { type: 'url_parser', name: 'URL details' },
  { type: 'user_agent_parser', name: 'User-agent details' },
];

/** Envoy's default access-log format (also used by Istio sidecars and gateways). */
export const ENVOY_ACCESS_RULE =
  '\\[%{TIMESTAMP_ISO8601:date}\\] "%{WORD:http.method} %{NOTSPACE:http.url} %{NOTSPACE:http.version}" %{INT:http.status_code:int} %{NOTSPACE:envoy.response_flags} (?:%{NOTSPACE:envoy.response_code_details} %{NOTSPACE:envoy.connection_termination_details} "%{DATA:envoy.upstream_transport_failure_reason}" )?%{INT:network.bytes_read:int} %{INT:network.bytes_written:int} %{INT:duration_ms:int} %{NOTSPACE:envoy.upstream_service_time} "%{DATA:http.x_forwarded_for}" "%{DATA:http.useragent}" "%{DATA:http.request_id}" "%{DATA:http.host}" "%{DATA:envoy.upstream_host}".*';
