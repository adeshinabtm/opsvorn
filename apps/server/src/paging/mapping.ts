// Inbound sources: turns any JSON (or email) payload into an alert event through a field mapping.
// Pure functions only; the HTTP and storage side lives in sources.ts and inbound.ts.
import { JSONPath } from 'jsonpath-plus';
import { sha256 } from '../lib/crypto';
import type { MappedEvent, SourceMapping, SourcePreset, SourcePresetInfo } from '../shared/paging';
import type { Severity } from '../shared/types';
import { asText, compileRegex, getPath, renderTemplate } from './conditions';

const SEVERITY_WORDS: Array<[Severity, string[]]> = [
  ['critical', ['critical', 'crit', 'fatal', 'emergency', 'emerg', 'p1', 'sev1', 'disaster', 'page', 'urgent']],
  ['high', ['high', 'error', 'err', 'major', 'p2', 'sev2', 'alert']],
  ['warning', ['warning', 'warn', 'minor', 'average', 'medium', 'p3', 'sev3']],
  ['info', ['info', 'informational', 'information', 'low', 'notice', 'ok', 'p4', 'p5', 'sev4', 'none', 'debug', 'success', 'not classified']],
];

export function toSeverity(v: unknown, fallback: Severity = 'critical'): Severity {
  const s = asText(v).trim().toLowerCase();
  if (!s) return fallback;
  for (const [sev, words] of SEVERITY_WORDS) if (words.includes(s)) return sev;
  return fallback;
}

export function toAction(v: unknown): MappedEvent['action'] | null {
  const s = asText(v).trim().toLowerCase();
  if (!s) return null;
  if (['trigger', 'triggered', 'firing', 'alert', 'alerting', 'open', 'opened', 'problem', 'down', 'created', 'activated', 'critical', 're-triggered', 'retriggered', 'warn'].includes(s)) {
    return 'trigger';
  }
  if (['ack', 'acknowledge', 'acknowledged'].includes(s)) return 'ack';
  if (['resolve', 'resolved', 'close', 'closed', 'ok', 'recovery', 'recovered', 'up', 'success', 'normal'].includes(s)) return 'resolve';
  return null;
}

/** Reads a value from the payload: dot paths (`a.b[0].c`) or JSONPath when the path starts with `$`. */
export function resolvePath(root: unknown, path: string): unknown {
  const p = path.trim();
  if (!p) return undefined;
  if (p.startsWith('$')) {
    try {
      const hits = JSONPath({ path: p, json: root as object, wrap: true, eval: 'safe' }) as unknown[];
      return hits.length <= 1 ? hits[0] : hits;
    } catch {
      return undefined;
    }
  }
  return getPath(root, p);
}

/** The object templates are evaluated against: the JSON body, with query-string parameters as fallbacks. */
export function payloadRoot(body: unknown, query: Record<string, unknown> = {}): Record<string, unknown> {
  if (Array.isArray(body)) return { ...query, items: body };
  if (body && typeof body === 'object') return { ...query, ...(body as Record<string, unknown>) };
  const text = asText(body);
  return { ...query, text, summary: query.summary ?? text.split('\n')[0] ?? '' };
}

const TEMPLATE_RE = /\{\{\s*(.+?)\s*\}\}/g;

/** Renders a template; returns '' when it has placeholders and none of them produced a value. */
function render(template: string | undefined, root: unknown, max: number): string {
  if (!template) return '';
  let filled = false;
  const out = renderTemplate(
    template,
    (p) => {
      const v = resolvePath(root, p);
      if (asText(v) !== '') filled = true;
      return v;
    },
    max,
  );
  const hasPlaceholders = TEMPLATE_RE.test(template);
  TEMPLATE_RE.lastIndex = 0;
  const hasLiteral = /\{\{[^}]*?(['"]).*?\1[^}]*?\}\}/.test(template);
  return hasPlaceholders && !filled && !hasLiteral ? '' : out;
}

function matchesAny(root: unknown, when: { path: string; values: string[] } | undefined): boolean {
  if (!when?.path) return false;
  const v = asText(resolvePath(root, when.path)).trim().toLowerCase();
  return v !== '' && when.values.some((x) => x.trim().toLowerCase() === v);
}

/** Strips reply/forward prefixes and status words so "RESOLVED: Disk full" dedups with "ALERT: Disk full". */
export function normalizeSubject(subject: string): string {
  let s = subject.trim();
  for (let i = 0; i < 5; i++) {
    const next = s
      .replace(/^(re|fw|fwd|aw|tr)\s*:\s*/i, '')
      .replace(/^\[[^\]]{0,40}\]\s*/, '')
      .replace(/^\(?(resolved|recovered|recovery|ok|problem|alert|alerting|firing|triggered|warning|critical|error|info|down|up)\)?\s*[:\-–]\s*/i, '');
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

export interface MapOptions {
  /** Email sources: the subject line drives resolve/severity/dedup through `mapping.email` regexes. */
  subject?: string;
  /** Used to namespace generated dedup keys. */
  preset?: SourcePreset;
}

/** Maps a payload to an event, or explains why it could not. */
export function mapEvent(mapping: SourceMapping, body: unknown, query: Record<string, unknown> = {}, opts: MapOptions = {}): MappedEvent | { error: string } {
  const root = payloadRoot(body, query);
  const summary = render(mapping.summary, root, 500)
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,|–-]+|[\s:;,|–-]+$/g, '')
    .trim();
  const details = render(mapping.details, root, 10_000).trim();
  const rawSeverity = render(mapping.severity, root, 100).trim();
  const severityMap = Object.fromEntries(Object.entries(mapping.severityMap ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
  let severity: Severity = severityMap[rawSeverity.toLowerCase()] ?? toSeverity(rawSeverity);
  let dedupKey: string | null = render(mapping.dedupKey, root, 255).trim() || null;
  if (dedupKey && /[:/-]$/.test(dedupKey)) dedupKey = null;

  let action: MappedEvent['action'] = 'trigger';
  if (matchesAny(root, mapping.resolveWhen)) action = 'resolve';
  else if (matchesAny(root, mapping.ackWhen)) action = 'ack';
  else if (mapping.action) {
    const word = render(mapping.action, root, 100);
    if (word.trim()) action = toAction(word) ?? 'trigger';
  }

  if (opts.subject !== undefined) {
    const subject = opts.subject;
    const resolveRe = mapping.email?.resolveSubject ? compileRegex(mapping.email.resolveSubject) : null;
    if (resolveRe?.test(subject)) action = 'resolve';
    const sevRe = mapping.email?.severitySubject ? compileRegex(mapping.email.severitySubject) : null;
    const sevHit = sevRe?.exec(subject);
    if (sevHit) severity = severityMap[(sevHit[1] ?? sevHit[0]).toLowerCase()] ?? toSeverity(sevHit[1] ?? sevHit[0], severity);
    const dedupRe = mapping.email?.dedupSubject ? compileRegex(mapping.email.dedupSubject) : null;
    const dedupHit = dedupRe?.exec(subject);
    if (!dedupKey) {
      dedupKey = dedupHit
        ? `email:${(dedupHit[1] ?? dedupHit[0]).trim().toLowerCase().slice(0, 200)}`
        : `email:${sha256(normalizeSubject(subject)).slice(0, 24)}`;
    }
  }

  const meta: Record<string, unknown> = {};
  for (const [name, template] of Object.entries(mapping.meta ?? {})) {
    const v = render(template, root, 2000).trim();
    if (v && name.trim()) meta[name.trim().slice(0, 100)] = v;
  }

  if (action === 'trigger' && !summary) return { error: 'The summary template produced an empty value for this payload' };
  if (action !== 'trigger' && !dedupKey) return { error: `Cannot ${action === 'ack' ? 'acknowledge' : 'resolve'}: the dedup key template produced an empty value` };
  return { action, dedupKey, summary: summary || `${action} event`, details, severity, meta };
}

// ------------------------------------------------------------------ presets

const custom: SourceMapping = {
  summary: '{{summary || title || message || subject || name || text}}',
  details: '{{details || description || body || text}}',
  severity: '{{severity || priority || level}}',
  dedupKey: '{{dedup_key || dedupKey || incident_key || id}}',
  action: '{{action || event_action || status || state}}',
};

export const PRESETS: Record<SourcePreset, SourcePresetInfo> = {
  datadog: {
    id: 'datadog',
    label: 'Datadog',
    description: 'Datadog monitors through the Webhooks integration.',
    setup:
      'In Datadog open Integrations → Webhooks, add a webhook with this URL and a payload that includes $ALERT_TRANSITION, $ALERT_TYPE, $AGGREG_KEY, $LINK and $TAGS, then mention @webhook-<name> in your monitors.',
    mapping: {
      summary: '{{title || event_title}}',
      details: '{{body || event_msg}}\n\n{{link}}',
      severity: '{{alert_type || priority}}',
      severityMap: { error: 'critical', warning: 'warning', success: 'info', info: 'info', p1: 'critical', p2: 'high', p3: 'warning', p4: 'info', p5: 'info' },
      dedupKey: 'datadog:{{aggreg_key || alert_id || id}}',
      resolveWhen: { path: 'alert_transition', values: ['Recovered', 'Success'] },
      meta: { tags: '{{tags}}', link: '{{link}}', monitorId: '{{alert_id}}' },
    },
    sample: {
      id: '7135468734621',
      title: '[Triggered] High error rate on checkout-api',
      body: 'Error rate is 7.4% (threshold 5%) over the last 5m on service:checkout-api env:prod',
      alert_id: '48213977',
      alert_transition: 'Triggered',
      alert_type: 'error',
      priority: 'P1',
      aggreg_key: 'c0ffee1234',
      link: 'https://app.datadoghq.com/monitors/48213977',
      tags: 'env:prod,service:checkout-api,team:payments',
      org: { id: '123', name: 'Acme' },
    },
  },
  sentry: {
    id: 'sentry',
    label: 'Sentry',
    description: 'Sentry issue and metric alerts through a webhook or internal integration.',
    setup: 'In Sentry open Settings → Integrations → WebHooks (or an internal integration with alert-rule actions) and add this URL, then add "Send a notification via WebHooks" to your alert rules.',
    mapping: {
      summary: '{{data.issue.title || event.title || message || culprit}}',
      details: '{{culprit}}\n{{url || data.issue.web_url}}',
      severity: '{{level || data.issue.level || event.level}}',
      severityMap: { fatal: 'critical', error: 'high', warning: 'warning', info: 'info', debug: 'info' },
      dedupKey: 'sentry:{{data.issue.id || id || event.issue_id}}',
      resolveWhen: { path: 'action', values: ['resolved'] },
      meta: { project: '{{project_slug || project}}', environment: '{{event.environment}}', release: '{{event.release}}', url: '{{url}}' },
    },
    sample: {
      id: '4210951562',
      project: 'checkout-web',
      project_slug: 'checkout-web',
      level: 'error',
      culprit: 'app/checkout/pay.ts in submitPayment',
      message: "TypeError: Cannot read properties of undefined (reading 'amount')",
      url: 'https://acme.sentry.io/issues/4210951562/',
      triggering_rules: ['New issue in production'],
      event: {
        event_id: '9fd2c3a1b0e84d6f',
        environment: 'production',
        release: 'web@2.14.0',
        title: "TypeError: Cannot read properties of undefined (reading 'amount')",
      },
    },
  },
  newrelic: {
    id: 'newrelic',
    label: 'New Relic',
    description: 'New Relic alert workflows through a webhook destination.',
    setup: 'In New Relic open Alerts → Destinations, add a Webhook destination with this URL, then attach it to a workflow and keep the default payload template.',
    mapping: {
      summary: '{{title}}',
      details: 'Policy: {{alertPolicyNames[0]}}\nCondition: {{alertConditionNames[0]}}\nEntities: {{impactedEntities}}\n{{issueUrl}}',
      severity: '{{priority}}',
      severityMap: { critical: 'critical', high: 'high', medium: 'warning', low: 'info' },
      dedupKey: 'newrelic:{{id}}',
      resolveWhen: { path: 'state', values: ['CLOSED'] },
      ackWhen: { path: 'state', values: ['ACKNOWLEDGED'] },
      meta: { issueUrl: '{{issueUrl}}', policy: '{{alertPolicyNames[0]}}' },
    },
    sample: {
      id: 'a7b2c9d4-5e6f-4a1b-8c2d-3e4f5a6b7c8d',
      issueUrl: 'https://one.newrelic.com/alerts-ai/issues/a7b2c9d4',
      title: 'checkout-api: Apdex below 0.85',
      priority: 'CRITICAL',
      impactedEntities: ['checkout-api'],
      totalIncidents: 1,
      state: 'ACTIVATED',
      trigger: 'STATE_CHANGE',
      alertPolicyNames: ['Checkout golden signals'],
      alertConditionNames: ['Apdex < 0.85'],
    },
  },
  zabbix: {
    id: 'zabbix',
    label: 'Zabbix',
    description: 'Zabbix triggers through a Webhook media type.',
    setup:
      'In Zabbix create a Webhook media type whose script POSTs its parameters as JSON to this URL. Pass event_id={EVENT.ID}, event_value={EVENT.VALUE}, event_name={EVENT.NAME}, event_severity={EVENT.SEVERITY}, host_name={HOST.NAME} and message={ALERT.MESSAGE}.',
    mapping: {
      summary: '{{host_name}}: {{event_name || subject}}',
      details: '{{message}}\n{{url}}',
      severity: '{{event_severity}}',
      severityMap: { disaster: 'critical', high: 'high', average: 'warning', warning: 'warning', information: 'info', 'not classified': 'info' },
      dedupKey: 'zabbix:{{event_id}}',
      resolveWhen: { path: 'event_value', values: ['0'] },
      ackWhen: { path: 'event_ack', values: ['Yes'] },
      meta: { host: '{{host_name}}', triggerId: '{{trigger_id}}' },
    },
    sample: {
      event_id: '28541',
      event_value: '1',
      event_name: 'High CPU utilization (over 90% for 5m)',
      event_severity: 'High',
      host_name: 'db-prod-02',
      trigger_id: '19911',
      event_ack: 'No',
      url: 'https://zabbix.example.internal/tr_events.php?triggerid=19911&eventid=28541',
      message: 'Problem started at 14:02:11 on 2025.06.01\nHost: db-prod-02\nSeverity: High',
    },
  },
  uptimerobot: {
    id: 'uptimerobot',
    label: 'UptimeRobot',
    description: 'UptimeRobot monitors through a Webhook alert contact.',
    setup: 'In UptimeRobot add a Webhook alert contact with this URL, enable "Send as JSON" or keep the default query parameters, and attach it to your monitors.',
    mapping: {
      summary: '{{monitorFriendlyName}} is {{alertTypeFriendlyName}}',
      details: '{{alertDetails}}\nURL: {{monitorURL}}',
      severity: 'critical',
      dedupKey: 'uptimerobot:{{monitorID}}',
      resolveWhen: { path: 'alertType', values: ['2'] },
      meta: { url: '{{monitorURL}}' },
    },
    sample: {
      monitorID: '793412345',
      monitorURL: 'https://shop.example.com/health',
      monitorFriendlyName: 'Shop health',
      alertType: '1',
      alertTypeFriendlyName: 'Down',
      alertDetails: 'Connection Timeout',
      alertDuration: '0',
    },
  },
  email: {
    id: 'email',
    label: 'Email',
    description: 'Any tool that can send email: each message becomes an alert, "RESOLVED" subjects resolve it.',
    setup: 'Send alert emails to the address shown. Mail is received by your inbound mail provider (Mailgun, SendGrid or Postmark) and forwarded to Opsvorn.',
    mapping: {
      summary: '{{subject}}',
      details: '{{text}}',
      severity: 'critical',
      dedupKey: '',
      email: {
        resolveSubject: '^\\s*(re:\\s*)?\\[?(resolved|recovered|recovery|ok)\\b',
        severitySubject: '\\b(critical|high|warning|info)\\b',
      },
      meta: { from: '{{from}}' },
    },
    sample: {
      from: 'alerts@backup.example.com',
      to: ['backups@alerts.example.com'],
      subject: 'ALERT: Nightly backup failed on db-prod-02',
      text: 'The nightly backup job exited with code 2.\nLog: /var/log/backup/2025-06-01.log',
    },
  },
  custom: {
    id: 'custom',
    label: 'Custom webhook',
    description: 'Any JSON payload: map its fields to the alert yourself.',
    setup: 'POST JSON to this URL. Templates read the payload with {{field.path}} or JSONPath ({{$.items[0].name}}); use || for fallbacks.',
    mapping: custom,
    sample: {
      id: 'job-482',
      title: 'Nightly ETL failed',
      description: 'Step load_orders exited with status 1 after 42 minutes.',
      priority: 'high',
      status: 'firing',
      labels: { team: 'data', env: 'prod' },
    },
  },
};

export const PRESET_IDS = new Set<string>(Object.keys(PRESETS));

export function presetMapping(preset: string): SourceMapping {
  return structuredClone((PRESETS[preset as SourcePreset] ?? PRESETS.custom).mapping);
}
