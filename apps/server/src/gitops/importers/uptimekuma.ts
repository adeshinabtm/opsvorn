// Converts an Uptime Kuma JSON backup ("Settings → Backup → Export", format 1.x/2.x) into Opsvorn
// documents. Monitors map onto Opsvorn check types where the semantics match; everything else is
// either approximated with a `opsvorn.com/todo` annotation or skipped with a note. Notification
// credentials become `secretRef`s so the generated YAML never contains them.
import { DateTime, IANAZone } from 'luxon';
import { DNS_RECORD_TYPES } from '../../shared/types';
import { clamp, cleanTags, ImportBuilder, num, specProblem, str, type ImportResult } from './common';

type Json = Record<string, any>;

export interface UptimeKumaOptions {
  /** Name of the Opsvorn secret that will hold notification and monitor credentials. */
  secretName?: string;
}

const SECRET_HEADER_RE = /authorization|token|secret|api[-_]?key|cookie|password|signature/i;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const STATUS_RE = /^\s*\d{3}(\s*-\s*\d{3})?\s*$/;
const SIMPLE_JSON_PATH = /^\$?[\w$.[\]'"*\- ]+$/;
const JSON_OPERATORS: Record<string, string> = { '==': 'eq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte', contains: 'contains' };
const DB_DEFAULT_PORTS: Record<string, number> = { postgres: 5432, mysql: 3306, mongodb: 27017, redis: 6379, sqlserver: 1433, mqtt: 1883 };

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';

function parseJsonField(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  if (!v.trim()) return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

/** host and port from a URL-like connection string or an ADO.NET "Server=host,port" string. */
function hostPort(conn: string, fallbackPort: number): { host: string; port: number } | null {
  const ado = /(?:server|data source|host)\s*=\s*(?:tcp:)?([^;,]+)(?:,(\d+))?/i.exec(conn);
  if (ado && !conn.includes('://')) return { host: ado[1]!.trim(), port: Number(ado[2] ?? fallbackPort) };
  try {
    const u = new URL(conn.includes('://') ? conn : `tcp://${conn}`);
    if (!u.hostname) return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : fallbackPort };
  } catch {
    return null;
  }
}

interface ChannelResult {
  name: string;
}

function mapNotification(b: ImportBuilder, n: Json): ChannelResult | null {
  const cfg = (parseJsonField(n.config) ?? {}) as Json;
  const display = str(n.name || cfg.name) || `notification-${n.id}`;
  const kumaType = str(cfg.type);
  const name = b.name('NotificationChannel', display);
  const s = (field: string, value: unknown) => (str(value) ? b.secret(`${name}.${field}`, str(value)) : undefined);
  const todos: string[] = [];
  let type: string;
  let config: Json;
  switch (kumaType.toLowerCase()) {
    case 'slack':
      type = 'slack';
      config = { webhookUrl: s('webhookUrl', cfg.slackwebhookURL) };
      break;
    case 'discord':
      type = 'discord';
      config = { webhookUrl: s('webhookUrl', cfg.discordWebhookUrl) };
      break;
    case 'teams':
      type = 'teams';
      config = { webhookUrl: s('webhookUrl', cfg.webhookUrl) };
      break;
    case 'mattermost':
      type = 'mattermost';
      config = { webhookUrl: s('webhookUrl', cfg.mattermostWebhookUrl) };
      break;
    case 'googlechat':
      type = 'google_chat';
      config = { webhookUrl: s('webhookUrl', cfg.googleChatWebhookURL) };
      break;
    case 'webhook': {
      type = 'webhook';
      const headers = parseJsonField(cfg.webhookAdditionalHeaders);
      config = { url: str(cfg.webhookURL), ...(headers && typeof headers === 'object' ? { headers: JSON.stringify(headers) } : {}) };
      if (cfg.webhookContentType && cfg.webhookContentType !== 'json') todos.push(`The webhook used the "${cfg.webhookContentType}" body format; Opsvorn sends JSON`);
      break;
    }
    case 'telegram':
      type = 'telegram';
      config = { botToken: s('botToken', cfg.telegramBotToken), chatId: str(cfg.telegramChatID) };
      break;
    case 'smtp':
      type = 'email';
      config = { to: [cfg.smtpTo, cfg.smtpCC, cfg.smtpBCC].map(str).filter(Boolean).join(', ') };
      todos.push('SMTP server settings are global in Opsvorn (OPSVORN_SMTP_*): the server and credentials from Uptime Kuma were not imported');
      break;
    case 'pagerduty':
      type = 'pagerduty';
      config = { routingKey: s('routingKey', cfg.pagerdutyIntegrationKey) };
      break;
    case 'opsgenie':
      type = 'opsgenie';
      config = { apiKey: s('apiKey', cfg.opsgenieApiKey), region: str(cfg.opsgenieRegion).toLowerCase() === 'eu' ? 'eu' : 'us' };
      break;
    case 'ntfy':
      type = 'ntfy';
      config = { server: str(cfg.ntfyserverurl) || 'https://ntfy.sh', topic: str(cfg.ntfytopic), token: s('token', cfg.ntfyaccesstoken) };
      if (cfg.ntfyusername && !cfg.ntfyaccesstoken) todos.push('ntfy username/password authentication is not supported: create an access token');
      break;
    case 'gotify':
      type = 'gotify';
      config = { server: str(cfg.gotifyserverurl), appToken: s('appToken', cfg.gotifyapplicationToken) };
      break;
    case 'pushover':
      type = 'pushover';
      config = { userKey: s('userKey', cfg.pushoveruserkey), appToken: s('appToken', cfg.pushoverapptoken) };
      break;
    case 'twilio':
      type = 'twilio_sms';
      config = { phone: str(cfg.twilioToNumber) };
      todos.push('Twilio account credentials are global in Opsvorn (OPSVORN_TWILIO_*)');
      break;
    default:
      b.skip(`Notification "${display}" uses the "${kumaType || 'unknown'}" provider, which Opsvorn does not support`, display, 'NotificationChannel');
      return null;
  }
  const spec = { name: display, type, enabled: n.active === undefined ? undefined : truthy(n.active), config };
  const problem = specProblem('NotificationChannel', spec);
  if (problem) {
    b.skip(`Notification "${display}" could not be converted: ${problem}`, name, 'NotificationChannel');
    return null;
  }
  b.add('NotificationChannel', name, spec, { todos, from: `uptime-kuma:notification:${n.id}` });
  return { name };
}

function httpConfig(m: Json, name: string, b: ImportBuilder, todos: string[]): Json {
  const method = str(m.method || 'GET').toUpperCase();
  if (!METHODS.has(method)) todos.push(`Unsupported HTTP method ${method}; using GET`);
  const headers = parseJsonField(m.headers);
  const outHeaders: Json = {};
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers as Json)) outHeaders[k] = SECRET_HEADER_RE.test(k) ? b.secret(`${name}.header.${k}`, str(v)) : str(v);
  } else if (str(m.headers).trim()) {
    todos.push('The request headers were not valid JSON and were dropped');
  }
  const codes = (Array.isArray(m.accepted_statuscodes) ? m.accepted_statuscodes : parseJsonField(m.accepted_statuscodes_json) ?? ['200-299']) as unknown[];
  const valid = codes.map(str).filter((c) => STATUS_RE.test(c));
  if (valid.length !== codes.length) todos.push(`Some accepted status codes could not be converted: ${codes.map(str).join(', ')}`);
  const config: Json = {
    url: str(m.url),
    method: METHODS.has(method) ? method : 'GET',
    ...(Object.keys(outHeaders).length ? { headers: outHeaders } : {}),
    ...(str(m.body) ? { body: str(m.body) } : {}),
    followRedirects: m.maxredirects === undefined ? undefined : num(m.maxredirects)! > 0,
    ignoreTls: m.ignoreTls === undefined ? undefined : truthy(m.ignoreTls),
    expectedStatus: valid.length ? valid.map((c) => c.replace(/\s+/g, '')).join(',') : '200-299',
  };
  if (m.authMethod === 'basic' || (m.basic_auth_user && !m.authMethod)) {
    if (m.basic_auth_user) config.basicAuth = { username: str(m.basic_auth_user), password: b.secret(`${name}.password`, str(m.basic_auth_pass)) };
  } else if (m.authMethod && m.authMethod !== 'none' && m.authMethod !== null) {
    todos.push(`The "${m.authMethod}" authentication method is not supported: add an Authorization header`);
  }
  return config;
}

function mapMonitor(
  b: ImportBuilder,
  m: Json,
  ctx: { channels: Map<string, string>; groups: Map<string, string>; names: Map<string, string> },
): Array<{ name: string; spec: Json; todos: string[] }> {
  const display = str(m.name) || `monitor-${m.id}`;
  const name = ctx.names.get(String(m.id))!;
  const todos: string[] = [];
  const kumaType = str(m.type || 'http');
  let type: string;
  let config: Json;
  const host = str(m.hostname);
  switch (kumaType) {
    case 'http':
      type = 'http';
      config = httpConfig(m, name, b, todos);
      break;
    case 'keyword':
      type = 'http';
      config = { ...httpConfig(m, name, b, todos), keyword: str(m.keyword), keywordInvert: truthy(m.invertKeyword) || undefined };
      break;
    case 'json-query': {
      type = 'http';
      const path = str(m.jsonPath);
      const operator = JSON_OPERATORS[str(m.jsonPathOperator || '==')] ?? 'eq';
      if (!SIMPLE_JSON_PATH.test(path)) todos.push(`Uptime Kuma evaluated the JSONata expression "${path}"; Opsvorn assertions use JSONPath, so check the converted path`);
      config = { ...httpConfig(m, name, b, todos), assertions: [{ source: 'json', property: path.startsWith('$') ? path : `$.${path}`, operator, target: str(m.expectedValue) }] };
      break;
    }
    case 'port':
      type = 'tcp';
      config = { host, port: clamp(num(m.port) ?? 80, 1, 65535) };
      break;
    case 'ping':
    case 'tailscale-ping':
      type = 'ping';
      config = { host, count: num(m.ping_count) !== undefined ? clamp(num(m.ping_count)!, 1, 10) : undefined };
      if (kumaType === 'tailscale-ping') todos.push('Tailscale ping became an ICMP ping: the Opsvorn runner must be on the tailnet');
      break;
    case 'dns': {
      type = 'dns';
      const record = str(m.dns_resolve_type || 'A').toUpperCase();
      if (!(DNS_RECORD_TYPES as readonly string[]).includes(record)) {
        b.skip(`DNS monitor "${display}" checks ${record} records, which Opsvorn does not support`, name, 'Monitor');
        return [];
      }
      config = { hostname: host, recordType: record, resolver: str(m.dns_resolve_server) || undefined };
      break;
    }
    case 'push':
      type = 'heartbeat';
      config = {};
      todos.push('Push monitors become heartbeats with a new URL: point the client at the heartbeat URL shown in Opsvorn');
      break;
    case 'real-browser':
      type = 'browser';
      config = { steps: [{ action: 'goto', value: str(m.url) }, ...(m.keyword ? [{ action: 'assert_text', value: str(m.keyword) }] : [])], screenshot: 'on_failure' };
      break;
    case 'postgres':
    case 'mysql':
    case 'mongodb':
    case 'redis':
    case 'sqlserver': {
      const target = hostPort(str(m.databaseConnectionString), DB_DEFAULT_PORTS[kumaType]!);
      if (!target) {
        b.skip(`Database monitor "${display}" has no usable connection string`, name, 'Monitor');
        return [];
      }
      type = 'tcp';
      config = target;
      todos.push(`Uptime Kuma ran a ${kumaType} query; Opsvorn checks that the TCP port accepts connections`);
      break;
    }
    case 'mqtt':
      type = 'tcp';
      config = { host, port: clamp(num(m.port) ?? 1883, 1, 65535) };
      todos.push('MQTT topic checks became a TCP port check');
      break;
    case 'grpc-keyword': {
      const target = hostPort(str(m.grpcUrl), 443);
      if (!target) {
        b.skip(`gRPC monitor "${display}" has no usable URL`, name, 'Monitor');
        return [];
      }
      type = 'tcp';
      config = { ...target, tls: truthy(m.grpcEnableTls) || undefined };
      todos.push('gRPC keyword checks became a TCP port check: use an API test for the response body');
      break;
    }
    case 'group':
      return [];
    default:
      b.skip(`Monitor "${display}" uses the "${kumaType}" type, which Opsvorn does not support`, name, 'Monitor');
      return [];
  }

  const interval = clamp(Math.round(num(m.interval) ?? 60), 1, 86_400);
  const timeout = num(m.timeout);
  const retryInterval = num(m.retryInterval);
  const resend = num(m.resendInterval) ?? 0;
  const tags = cleanTags([
    ...(Array.isArray(m.tags) ? m.tags.map((t: Json) => (str(t.value) ? `${str(t.name)}:${str(t.value)}` : str(t.name))) : []),
    ...(m.parent !== null && m.parent !== undefined && ctx.groups.has(String(m.parent)) ? [`group:${ctx.groups.get(String(m.parent))}`] : []),
    'source:uptime-kuma',
  ]);
  const channels = Object.entries((parseJsonField(m.notificationIDList) ?? {}) as Json)
    .filter(([, on]) => truthy(on))
    .map(([id]) => ctx.channels.get(id))
    .filter((c): c is string => Boolean(c));
  if (truthy(m.upsideDown)) todos.push('Upside-down mode (alert when the target is reachable) is not supported');
  const spec: Json = {
    name: display,
    type,
    enabled: m.active === undefined ? undefined : truthy(m.active),
    description: str(m.description) || undefined,
    intervalSeconds: type === 'browser' ? Math.max(interval, 60) : interval,
    timeoutMs: timeout ? clamp(Math.round(timeout * 1000), 500, 300_000) : undefined,
    failureThreshold: clamp(Math.round(num(m.maxretries) ?? 0) + 1, 1, 100),
    retryIntervalSeconds: retryInterval && retryInterval !== interval ? clamp(Math.round(retryInterval), 1, 86_400) : undefined,
    renotifyMinutes: resend > 0 ? clamp(Math.round((resend * interval) / 60), 1, 10_080) : undefined,
    tags,
    channels: channels.length ? channels : undefined,
    config,
  };
  const out = [{ name, spec, todos }];

  // Uptime Kuma's "certificate expiry notification" becomes a TLS certificate monitor.
  if (type === 'http' && truthy(m.expiryNotification) && /^https:/i.test(str(m.url))) {
    try {
      const u = new URL(str(m.url));
      out.push({
        name: b.name('Monitor', `${name}-certificate`),
        spec: {
          name: `${display} certificate`,
          type: 'tls',
          intervalSeconds: 3600,
          tags,
          channels: spec.channels,
          config: { host: u.hostname, port: u.port ? Number(u.port) : 443, minDaysRemaining: 14 },
        },
        todos: [],
      });
    } catch {
      /* invalid URL: the http monitor reports it */
    }
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Uptime Kuma stores maintenance dates as wall-clock times ("2026-03-01 02:00:00") in the window's timezone. */
function kumaDate(text: string, zone: string): string | null {
  const local = DateTime.fromSQL(text, { zone });
  const d = local.isValid ? local : DateTime.fromISO(text, { zone });
  return d.isValid ? d.toUTC().toISO() : null;
}

function mapMaintenance(b: ImportBuilder, w: Json, monitorNames: Map<string, string>) {
  const title = str(w.title) || `maintenance-${w.id}`;
  const name = b.name('MaintenanceWindow', title);
  const todos: string[] = [];
  const range = (Array.isArray(w.dateRange) ? w.dateRange : []).map(str).filter(Boolean);
  const times = Array.isArray(w.timeRange) ? w.timeRange : [];
  const minutesOf = (t: Json | undefined) => (t ? (num(t.hours) ?? 0) * 60 + (num(t.minutes) ?? 0) : 0);
  const zone = str(w.timezone) && w.timezone !== 'SAME_AS_SERVER' && IANAZone.isValidZone(str(w.timezone)) ? str(w.timezone) : 'UTC';
  const spec: Json = {
    title,
    description: str(w.description) || undefined,
    active: w.active === undefined ? undefined : truthy(w.active),
    timezone: zone,
    monitors: (Array.isArray(w.monitorList) ? w.monitorList : [])
      .map((m: Json) => monitorNames.get(String(m?.id ?? m)))
      .filter(Boolean),
  };
  switch (str(w.strategy)) {
    case 'manual':
      spec.strategy = 'manual';
      break;
    case 'single':
      if (range.length < 2) {
        b.skip(`Maintenance "${title}" has no date range`, name, 'MaintenanceWindow');
        return;
      }
      spec.strategy = 'once';
      spec.startsAt = kumaDate(range[0]!, zone);
      spec.endsAt = kumaDate(range[1]!, zone);
      if (!spec.startsAt || !spec.endsAt) {
        b.skip(`Maintenance "${title}" has an unreadable date range`, name, 'MaintenanceWindow');
        return;
      }
      break;
    case 'cron':
      spec.strategy = 'recurring';
      spec.cron = str(w.cron);
      spec.durationMinutes = clamp(num(w.duration) ?? 60, 1, 60 * 24 * 7);
      break;
    case 'recurring-weekday':
    case 'recurring-day-of-month': {
      const start = times[0] as Json | undefined;
      const end = times[1] as Json | undefined;
      const duration = (minutesOf(end) - minutesOf(start) + 24 * 60) % (24 * 60) || 24 * 60;
      const days = (Array.isArray(w.weekdays) ? w.weekdays : Array.isArray(w.daysOfMonth) ? w.daysOfMonth : []).map((d: unknown) => num(d)).filter((d: number | undefined) => d !== undefined);
      if (!days.length) {
        b.skip(`Maintenance "${title}" has no days selected`, name, 'MaintenanceWindow');
        return;
      }
      spec.strategy = 'recurring';
      spec.cron =
        str(w.strategy) === 'recurring-weekday'
          ? `${num(start?.minutes) ?? 0} ${num(start?.hours) ?? 0} * * ${days.join(',')}`
          : `${num(start?.minutes) ?? 0} ${num(start?.hours) ?? 0} ${days.join(',')} * *`;
      spec.durationMinutes = duration;
      todos.push(`Converted to the cron schedule "${spec.cron}" starting at ${pad(num(start?.hours) ?? 0)}:${pad(num(start?.minutes) ?? 0)}`);
      break;
    }
    default:
      b.skip(`Maintenance "${title}" uses the "${str(w.strategy)}" strategy, which was not converted`, name, 'MaintenanceWindow');
      return;
  }
  b.add('MaintenanceWindow', name, spec, { todos, from: `uptime-kuma:maintenance:${w.id}` });
}

export function importUptimeKuma(input: unknown, opts: UptimeKumaOptions = {}): ImportResult {
  const data = (typeof input === 'string' ? JSON.parse(input) : input) as Json;
  if (!data || typeof data !== 'object' || (!Array.isArray(data.monitorList) && !Array.isArray(data.notificationList))) {
    throw new Error('This is not an Uptime Kuma backup: expected "monitorList" and "notificationList"');
  }
  const b = new ImportBuilder('uptime-kuma', opts.secretName ?? 'uptime-kuma-import');

  const channels = new Map<string, string>();
  for (const n of (data.notificationList ?? []) as Json[]) {
    const mapped = mapNotification(b, n);
    if (mapped) channels.set(String(n.id), mapped.name);
  }

  const monitors = (data.monitorList ?? []) as Json[];
  const groups = new Map<string, string>();
  for (const m of monitors) if (m.type === 'group') groups.set(String(m.id), str(m.name));
  const names = new Map<string, string>();
  for (const m of monitors) if (m.type !== 'group') names.set(String(m.id), b.name('Monitor', str(m.name) || `monitor-${m.id}`));
  if (groups.size) b.skip(`${groups.size} monitor group(s) became "group:<name>" tags on their monitors`);

  const added = new Map<string, string>();
  for (const m of monitors) {
    for (const out of mapMonitor(b, m, { channels, groups, names })) {
      const problem = specProblem('Monitor', out.spec);
      if (problem) {
        b.skip(`Monitor "${out.spec.name}" could not be converted: ${problem}`, out.name, 'Monitor');
        continue;
      }
      b.add('Monitor', out.name, out.spec, { todos: out.todos, from: `uptime-kuma:monitor:${m.id}` });
      if (out.name === names.get(String(m.id))) added.set(String(m.id), out.name);
    }
  }
  for (const w of (data.maintenanceList ?? []) as Json[]) mapMaintenance(b, w, added);
  if (Array.isArray(data.proxyList) && data.proxyList.length) b.skip(`${data.proxyList.length} proxy setting(s) were not imported: Opsvorn runners use their own network settings`);
  return b.result();
}
