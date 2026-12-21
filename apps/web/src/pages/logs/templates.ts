// Starting points for new log pipelines (/logs/pipelines/new?template=<key>).
import type { LogPipelineInput } from '@shared/logs';
import { Braces, FileText, KeyRound, ShieldCheck, Trash2, type LucideIcon } from 'lucide-react';

export interface PipelineTemplate {
  key: string;
  title: string;
  description: string;
  icon: LucideIcon;
  pipeline: LogPipelineInput;
  /** Sample logs for the preview, one per line (see parseSamples). */
  samples: string[];
}

const record = (r: Record<string, unknown>) => JSON.stringify(r);

// Sample timestamps sit a few minutes in the past so the date remappers in the preview produce
// times that would be accepted at intake.
const BASE = Math.floor(Date.now() / 60_000) * 60_000 - 5 * 60_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');
const at = (seconds: number) => new Date(BASE + seconds * 1000);
/** Access-log time, e.g. 10/Oct/2026:13:55:36 +0000. */
const clf = (seconds: number) => {
  const d = at(seconds);
  return `${pad(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
};
const iso = (seconds: number, ms = false) => (ms ? at(seconds).toISOString() : at(seconds).toISOString().replace(/\.\d{3}Z$/, 'Z'));

export const PIPELINE_TEMPLATES: PipelineTemplate[] = [
  {
    key: 'nginx',
    title: 'Nginx & Apache access logs',
    description: 'Parse combined/common access lines into HTTP attributes, URL and user-agent details, and set the status from the response code.',
    icon: FileText,
    pipeline: {
      name: 'Nginx access logs',
      filter: 'source:(nginx OR apache)',
      processors: [
        { type: 'grok', name: 'Parse the access line', rules: ['%{HTTP_ACCESS_COMBINED}', '%{HTTP_ACCESS_COMMON}'] },
        { type: 'date_remapper', name: 'Use the request time', sources: ['date_access'] },
        { type: 'url_parser', name: 'Split the URL' },
        { type: 'user_agent_parser', name: 'Detect browser and OS' },
        {
          type: 'category',
          name: 'Categorize the response code',
          target: 'http.status_category',
          rules: [
            { query: '@http.status_code:>=500', value: 'error' },
            { query: '@http.status_code:[400 TO 499]', value: 'warn' },
            { query: '@http.status_code:[100 TO 399]', value: 'info' },
          ],
        },
        { type: 'status_remapper', name: 'Set the status', sources: ['http.status_category'] },
      ],
    },
    samples: [
      record({
        message:
          `203.0.113.42 - - [${clf(0)}] "GET /api/cart?id=1842&currency=EUR HTTP/1.1" 502 157 "https://shop.example.com/" "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15"`,
        source: 'nginx',
        service: 'nginx',
      }),
      record({ message: `198.51.100.7 - alice [${clf(4)}] "POST /checkout HTTP/2.0" 201 2326 "-" "curl/8.4.0"`, source: 'nginx', service: 'nginx' }),
      record({ message: `192.0.2.15 - - [${clf(26)}] "GET /static/app.js HTTP/1.1" 404 0`, source: 'apache', service: 'web' }),
    ],
  },
  {
    key: 'json',
    title: 'JSON application logs',
    description: 'Parse JSON messages and map level, service, message, timestamp and trace ids to the log’s reserved fields.',
    icon: Braces,
    pipeline: {
      name: 'JSON application logs',
      filter: '',
      processors: [
        { type: 'json', name: 'Parse the JSON message' },
        { type: 'status_remapper', sources: ['level', 'severity', 'lvl', 'log.level'] },
        { type: 'service_remapper', sources: ['service', 'service.name', 'app'] },
        { type: 'message_remapper', sources: ['msg', 'message', 'event'] },
        { type: 'date_remapper', sources: ['timestamp', 'time', 'ts', '@timestamp'], format: 'auto' },
        { type: 'trace_id_remapper', sources: ['trace_id', 'traceId', 'dd.trace_id'], spanSources: ['span_id', 'spanId', 'dd.span_id'] },
      ],
    },
    samples: [
      record({
        message: record({ level: 'error', msg: 'payment declined', service: 'payments', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', span_id: '00f067aa0ba902b7', amount: 4999, ts: iso(0.12, true) }),
        attributes: { container: { name: 'payments-7d9f8' } },
      }),
      record({ message: record({ severity: 'WARNING', event: 'retrying request', app: 'checkout', attempt: 2, time: Math.round(at(3).getTime() / 1000) }), attributes: { container: { name: 'checkout-5c2a1' } } }),
    ],
  },
  {
    key: 'logfmt',
    title: 'logfmt / key=value logs',
    description: 'Parse level=info msg="…" style lines into attributes and remap the standard keys.',
    icon: KeyRound,
    pipeline: {
      name: 'logfmt logs',
      filter: '',
      processors: [
        { type: 'kv', name: 'Parse key=value pairs' },
        { type: 'status_remapper', sources: ['level', 'lvl', 'severity'] },
        { type: 'message_remapper', sources: ['msg', 'message'] },
        { type: 'date_remapper', sources: ['ts', 'time', 'timestamp'], format: 'auto' },
        { type: 'trace_id_remapper', sources: ['trace_id', 'traceID'], spanSources: ['span_id', 'spanID'] },
      ],
    },
    samples: [
      `ts=${iso(0)} level=warn msg="slow query" duration_ms=1834 table=orders trace_id=4bf92f3577b34da6a3ce929d0e0e4736`,
      `ts=${iso(1)} level=info msg="request served" method=GET path=/api/items status=200 duration_ms=12`,
    ],
  },
  {
    key: 'redact',
    title: 'Sensitive data redaction',
    description: 'Mask emails, credit card numbers, bearer tokens, API keys and JWTs in messages and attributes before they are stored.',
    icon: ShieldCheck,
    pipeline: {
      name: 'Redact sensitive data',
      filter: '',
      processors: [{ type: 'redact', name: 'Mask secrets and personal data', presets: ['email', 'credit_card', 'bearer_token', 'api_key', 'jwt'] }],
    },
    samples: [
      'charge failed for jane.doe@example.com card=4111 1111 1111 1111',
      'calling billing API with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXNpZ25hdHVyZQ api_key=sk_live_51Hx9a8b7c6d5e4f3',
    ],
  },
  {
    key: 'drop_debug',
    title: 'Reduce noisy logs',
    description: 'Keep a 10% sample of debug logs and drop health-check requests entirely.',
    icon: Trash2,
    pipeline: {
      name: 'Reduce noise',
      filter: '',
      processors: [
        { type: 'exclusion', name: 'Sample debug logs', query: 'status:debug', rate: 0.1 },
        { type: 'exclusion', name: 'Drop health checks', query: '@http.url_details.path:(/health OR /healthz OR /ready)', rate: 0 },
      ],
    },
    samples: [
      record({ message: 'cache hit key=user:42', status: 'debug', service: 'web' }),
      record({ message: 'GET /healthz 200', service: 'web', attributes: { http: { url_details: { path: '/healthz' } } } }),
      record({ message: 'order 1842 shipped', status: 'info', service: 'worker' }),
    ],
  },
];

export const pipelineTemplate = (key: string | null | undefined) => PIPELINE_TEMPLATES.find((t) => t.key === key);
