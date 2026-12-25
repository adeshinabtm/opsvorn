// Converts an Uptime Kuma JSON backup (Settings → Backup → Export) into Opsvorn's monitor import format.
// Pure: no Node-only imports, so the web app can bundle it too. Field names follow Kuma's export.
import { DNS_RECORD_TYPES, type MonitorType } from './types';

type Raw = Record<string, unknown>;

/** One monitor in Opsvorn's import format (the shape of `GET /monitors/export`). */
export interface KumaImportItem {
  name: string;
  type: MonitorType;
  description?: string;
  enabled: boolean;
  intervalSeconds: number;
  timeoutMs?: number;
  retryIntervalSeconds?: number;
  failureThreshold: number;
  renotifyMinutes?: number;
  tags?: string[];
  config: Record<string, unknown>;
  /** Names of the Kuma notifications the monitor sends to (resolved to channels by the importer). */
  channels?: string[];
}

export interface KumaMappedMonitor {
  item: KumaImportItem;
  /** The Kuma monitor type it came from. */
  from: string;
  /** Behaviour that differs from Kuma, worth reading before relying on the monitor. */
  notes: string[];
}

export interface KumaNotification {
  name: string;
  /** Kuma provider, e.g. "slack". */
  from: string;
  /** Opsvorn channel type, or null when there is no equivalent. */
  type: string | null;
  config: Record<string, unknown>;
  reason?: string;
  /** How many imported monitors use it. */
  monitors: number;
}

export interface KumaConversion {
  version: string | null;
  monitors: KumaMappedMonitor[];
  skipped: Array<{ name: string; from: string; reason: string }>;
  notifications: KumaNotification[];
}

/** What the import API reports about a Kuma backup, next to the usual create/update/errors lists. */
export interface KumaImportSummary {
  version: string | null;
  mapped: Array<{ name: string; from: string; to: MonitorType; notes: string[] }>;
  skipped: Array<{ name: string; from: string; reason: string }>;
  channels: Array<{ name: string; from: string; action: 'link' | 'create' | 'skip'; to?: string; reason?: string }>;
}

export function isKumaBackup(doc: unknown): doc is Raw & { monitorList: unknown[] } {
  return Boolean(doc) && typeof doc === 'object' && Array.isArray((doc as Raw).monitorList);
}

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const n = (v: unknown): number | undefined => {
  const x = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined;
};
const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)));
const validPort = (v: unknown) => {
  const p = n(v);
  return p !== undefined && Number.isInteger(p) && p >= 1 && p <= 65_535 ? p : undefined;
};

function json(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

/** `host`, `host:port`, `[v6]:port` or a bare IPv6 address. */
function splitHostPort(text: string): { host: string; port?: number } {
  const t = text.trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(t);
  if (v6) return { host: v6[1]!, port: validPort(v6[2]) };
  const parts = t.split(':');
  if (parts.length === 2) return { host: parts[0]!, port: validPort(parts[1]) };
  return { host: t };
}

interface Dsn {
  scheme: string;
  username: string;
  password: string;
  host: string;
  port?: number;
  path: string;
  params: URLSearchParams;
}

const decode = (v: string) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

/** scheme://user:pass@host1:port,host2/path?query; a password may contain unescaped @ or /. */
function parseDsn(text: string): Dsn | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(text.trim());
  if (!m) return null;
  let rest = m[2]!;
  const query = rest.indexOf('?');
  const params = new URLSearchParams(query >= 0 ? rest.slice(query + 1) : '');
  if (query >= 0) rest = rest.slice(0, query);
  const at = rest.lastIndexOf('@');
  const userinfo = at >= 0 ? rest.slice(0, at) : '';
  const hostPath = at >= 0 ? rest.slice(at + 1) : rest;
  const slash = hostPath.indexOf('/');
  const hosts = slash >= 0 ? hostPath.slice(0, slash) : hostPath;
  const colon = userinfo.indexOf(':');
  const { host, port } = splitHostPort(hosts.split(',')[0] ?? '');
  return {
    scheme: m[1]!.toLowerCase(),
    username: decode(colon >= 0 ? userinfo.slice(0, colon) : userinfo),
    password: decode(colon >= 0 ? userinfo.slice(colon + 1) : ''),
    host,
    port,
    path: decode(slash >= 0 ? hostPath.slice(slash + 1) : ''),
    params,
  };
}

/** `Server=tcp:sql.internal,1433;Database=app;User Id=sa;…` (keys are case-insensitive). */
function parseAdoString(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  return out;
}

/** A JSONata path such as `data.items[0].status` as a JSONPath, or null when it is an expression. */
export function kumaJsonPath(expr: string): string | null {
  const e = expr.trim();
  if (!e) return null;
  if (/^\$(\.[A-Za-z_][\w-]*|\[\d+\])*$/.test(e)) return e;
  if (/^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*|\[\d+\])*$/.test(e)) return `$.${e}`;
  return null;
}

const JSON_OPERATORS: Record<string, string> = {
  '==': 'eq',
  '=': 'eq',
  '!=': 'neq',
  '<': 'lt',
  '<=': 'lte',
  '>': 'gt',
  '>=': 'gte',
  contains: 'contains',
  'not contains': 'not_contains',
};

const PROXY_SCHEMES: Record<string, string> = { http: 'http', https: 'https', socks: 'socks5', socks5: 'socks5', socks5h: 'socks5h' };

class Converter {
  readonly notes: string[] = [];

  constructor(
    readonly m: Raw,
    readonly proxies: Map<number, Raw>,
  ) {}

  note(text: string) {
    this.notes.push(text);
  }

  host(): string {
    return s(this.m.hostname);
  }

  port(): number | undefined {
    return validPort(this.m.port);
  }

  http(): Record<string, unknown> {
    const m = this.m;
    const c: Record<string, unknown> = { url: s(m.url) };
    const method = s(m.method).toUpperCase();
    if (method && method !== 'GET') c.method = method;
    const headers = json(m.headers);
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
      const h = Object.fromEntries(Object.entries(headers as Raw).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
      if (Object.keys(h).length) c.headers = h;
    } else if (s(m.headers)) this.note('Headers were not valid JSON and were left out');
    const body = typeof m.body === 'string' ? m.body : '';
    if (body.trim() && method !== 'GET' && method !== 'HEAD') {
      c.body = body;
      const enc = s(m.httpBodyEncoding).toLowerCase();
      if (enc === 'form' || enc === 'xml' || enc === 'json') c.bodyEncoding = enc;
    }
    const statuses = Array.isArray(m.accepted_statuscodes) ? m.accepted_statuscodes.map(s).filter(Boolean) : [];
    const spec = statuses.join(',').replace(/\s+/g, '');
    if (spec && spec !== '200-299' && /^\d{3}(-\d{3})?(,\d{3}(-\d{3})?)*$/.test(spec)) c.expectedStatus = spec;
    const maxRedirects = n(m.maxredirects);
    if (maxRedirects === 0) c.followRedirects = false;
    else if (maxRedirects !== undefined && maxRedirects !== 10) c.maxRedirects = clamp(maxRedirects, 0, 20);
    if (bool(m.ignoreTls)) c.ignoreTls = true;

    const auth = s(m.authMethod).toLowerCase();
    if (auth === 'mtls') {
      c.mtls = { cert: s(m.tlsCert), key: s(m.tlsKey), ...(s(m.tlsCa) ? { ca: s(m.tlsCa) } : {}) };
    } else if (auth === 'oauth2-cc') {
      c.oauth2 = {
        tokenUrl: s(m.oauth_token_url),
        clientId: s(m.oauth_client_id),
        clientSecret: s(m.oauth_client_secret),
        ...(s(m.oauth_scopes) ? { scope: s(m.oauth_scopes) } : {}),
        authStyle: s(m.oauth_auth_method) === 'client_secret_post' ? 'body' : 'basic',
      };
    } else if (auth === 'ntlm') {
      this.note('NTLM authentication is not supported: imported without credentials');
    } else if (s(m.basic_auth_user) && (auth === 'basic' || !auth)) {
      c.basicAuth = { username: s(m.basic_auth_user), password: typeof m.basic_auth_pass === 'string' ? m.basic_auth_pass : '' };
    }

    const proxyId = n(m.proxyId);
    if (proxyId !== undefined) {
      const p = this.proxies.get(proxyId);
      const scheme = p ? PROXY_SCHEMES[s(p.protocol).toLowerCase()] : undefined;
      if (p && scheme && s(p.host)) {
        const port = validPort(p.port);
        c.proxy = {
          url: `${scheme}://${s(p.host)}${port ? `:${port}` : ''}`,
          ...(bool(p.auth) && s(p.username) ? { username: s(p.username), password: typeof p.password === 'string' ? p.password : '' } : {}),
        };
      } else this.note(p ? `Proxy protocol "${s(p.protocol)}" is not supported: imported without the proxy` : 'The proxy is not in the backup: imported without it');
    }
    return c;
  }

  dsn(): Dsn | null {
    const dsn = parseDsn(s(this.m.databaseConnectionString));
    return dsn?.host ? dsn : null;
  }

  query(): Record<string, unknown> {
    const q = typeof this.m.databaseQuery === 'string' ? this.m.databaseQuery.trim() : '';
    return { query: q || 'SELECT 1' };
  }
}

type Mapping = { type: MonitorType; config: Record<string, unknown> } | { skip: string };

function mapMonitor(kind: string, cv: Converter): Mapping {
  const m = cv.m;
  switch (kind) {
    case 'http':
      return { type: 'http', config: cv.http() };
    case 'keyword': {
      const keyword = typeof m.keyword === 'string' ? m.keyword : '';
      return { type: 'http', config: { ...cv.http(), ...(keyword ? { keyword } : {}), ...(bool(m.invertKeyword) ? { keywordInvert: true } : {}) } };
    }
    case 'json-query': {
      const config = cv.http();
      const expr = s(m.jsonPath);
      const path = kumaJsonPath(expr);
      if (!path) {
        if (expr) cv.note(`The JSONata expression "${expr}" has no JSONPath equivalent: imported without the assertion`);
        return { type: 'http', config };
      }
      const rawOp = s(m.jsonPathOperator) || '==';
      const operator = JSON_OPERATORS[rawOp];
      if (!operator) cv.note(`Operator "${rawOp}" is not supported: compared for equality`);
      config.assertions = [{ source: 'json', property: path, operator: operator ?? 'eq', target: typeof m.expectedValue === 'string' ? m.expectedValue : s(m.expectedValue) }];
      return { type: 'http', config };
    }
    case 'port':
      return { type: 'tcp', config: { host: cv.host(), port: cv.port() } };
    case 'ping':
    case 'tailscale-ping': {
      if (kind === 'tailscale-ping') cv.note('Pinged directly, not through Tailscale');
      const count = n(m.ping_count);
      return { type: 'ping', config: { host: cv.host(), ...(count ? { count: clamp(count, 1, 10) } : {}) } };
    }
    case 'dns': {
      const type = s(m.dns_resolve_type).toUpperCase() || 'A';
      if (!(DNS_RECORD_TYPES as readonly string[]).includes(type)) return { skip: `DNS record type ${type} is not supported` };
      const resolver = s(m.dns_resolve_server).split(',')[0]?.trim() ?? '';
      const port = cv.port();
      return { type: 'dns', config: { hostname: cv.host(), recordType: type, ...(resolver ? { resolver } : {}), ...(port && port !== 53 ? { port } : {}) } };
    }
    case 'push':
      cv.note('Point the job at this monitor’s heartbeat URL: Kuma push tokens are not reused');
      return { type: 'heartbeat', config: {} };
    case 'docker':
      cv.note('Docker hosts are not in Kuma backups: check the endpoint');
      return { type: 'docker', config: { container: s(m.docker_container), endpoint: 'unix:///var/run/docker.sock', requireHealthy: false } };
    case 'grpc-keyword': {
      const { host, port } = splitHostPort(s(m.grpcUrl).replace(/^[a-z]+:\/\//i, ''));
      const method = [s(m.grpcServiceName), s(m.grpcMethod)].filter(Boolean).join('/');
      cv.note(`Runs the standard gRPC health check${method ? ` instead of calling ${method}` : ''}${s(m.keyword) ? ' and matching a keyword' : ''}`);
      return { type: 'grpc', config: { host, ...(port ? { port } : {}), tls: bool(m.grpcEnableTls) } };
    }
    case 'mqtt': {
      const raw = cv.host();
      const scheme = /^([a-z]+):\/\//i.exec(raw)?.[1]?.toLowerCase();
      if (scheme === 'ws' || scheme === 'wss') return { skip: 'MQTT over WebSocket is not supported' };
      const topic = s(m.mqttTopic);
      if (topic && s(m.mqttCheckType) === 'json-query') cv.note('JSON queries on MQTT messages are not supported: the message only has to arrive');
      const expect = s(m.mqttCheckType) === 'json-query' ? '' : s(m.mqttSuccessMessage);
      return {
        type: 'mqtt',
        config: {
          host: raw.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''),
          ...(cv.port() ? { port: cv.port() } : {}),
          ...(scheme === 'mqtts' ? { tls: true } : {}),
          ...(s(m.mqttUsername) ? { username: s(m.mqttUsername), password: typeof m.mqttPassword === 'string' ? m.mqttPassword : '' } : {}),
          ...(topic ? { topic } : {}),
          ...(topic && expect ? { expect } : {}),
        },
      };
    }
    case 'sqlserver': {
      const ado = parseAdoString(s(m.databaseConnectionString));
      const server = (ado.get('server') ?? ado.get('data source') ?? ado.get('address') ?? '').replace(/^tcp:/i, '');
      const [hostPart, portPart] = server.split(',');
      const host = (hostPart ?? '').split('\\')[0]!.trim();
      if (!host) return { skip: 'The connection string has no server' };
      cv.note('Checks the TDS pre-login (version and encryption) only: no login or query');
      return { type: 'mssql', config: { host, ...(validPort(portPart?.trim()) ? { port: validPort(portPart?.trim()) } : {}), ...(/^(true|yes|strict|mandatory)$/i.test(ado.get('encrypt') ?? '') ? { requireEncryption: true } : {}) } };
    }
    case 'postgres': {
      const d = cv.dsn();
      if (!d) return { skip: 'The connection string could not be read' };
      const mode = d.params.get('sslmode') ?? '';
      const ssl = /^verify/.test(mode) ? 'verify' : /^(require|prefer)$/.test(mode) || d.params.get('ssl') === 'true' ? 'require' : undefined;
      return {
        type: 'postgres',
        config: { host: d.host, ...(d.port ? { port: d.port } : {}), ...(d.path ? { database: d.path } : {}), ...(d.username ? { username: d.username } : {}), ...(d.password ? { password: d.password } : {}), ...cv.query(), ...(ssl ? { ssl } : {}) },
      };
    }
    case 'mysql': {
      const d = cv.dsn();
      if (!d) return { skip: 'The connection string could not be read' };
      return {
        type: 'mysql',
        config: { host: d.host, ...(d.port ? { port: d.port } : {}), ...(d.path ? { database: d.path } : {}), ...(d.username ? { username: d.username } : {}), ...(d.password ? { password: d.password } : {}), ...cv.query() },
      };
    }
    case 'mongodb': {
      if (/^mongodb\+srv:/i.test(s(m.databaseConnectionString))) return { skip: 'mongodb+srv:// connection strings are not supported (use a host:port)' };
      const d = cv.dsn();
      if (!d) return { skip: 'The connection string could not be read' };
      const tls = d.params.get('tls') === 'true' || d.params.get('ssl') === 'true';
      const authSource = d.params.get('authSource') ?? (d.username && d.path ? d.path : '');
      return {
        type: 'mongodb',
        config: { host: d.host, ...(d.port ? { port: d.port } : {}), ...(d.username ? { username: d.username, password: d.password } : {}), ...(authSource ? { authSource } : {}), ...(tls ? { tls: true } : {}) },
      };
    }
    case 'redis': {
      const d = cv.dsn();
      if (!d) return { skip: 'The connection string could not be read' };
      const db = n(d.path);
      return {
        type: 'redis',
        config: {
          host: d.host,
          ...(d.port ? { port: d.port } : {}),
          ...(d.username && d.username !== 'default' ? { username: d.username } : {}),
          ...(d.password ? { password: d.password } : {}),
          ...(db !== undefined && Number.isInteger(db) && db > 0 ? { database: db } : {}),
          ...(d.scheme === 'rediss' ? { tls: true } : {}),
          ...(d.scheme === 'rediss' && bool(m.ignoreTls) ? { ignoreTls: true } : {}),
        },
      };
    }
    case 'radius':
      return {
        type: 'radius',
        config: {
          host: cv.host(),
          ...(cv.port() ? { port: cv.port() } : {}),
          secret: s(m.radiusSecret),
          username: s(m.radiusUsername),
          password: typeof m.radiusPassword === 'string' ? m.radiusPassword : '',
          ...(s(m.radiusCalledStationId) ? { calledStationId: s(m.radiusCalledStationId) } : {}),
          ...(s(m.radiusCallingStationId) ? { callingStationId: s(m.radiusCallingStationId) } : {}),
        },
      };
    case 'snmp': {
      const version = s(m.snmpVersion) || '2c';
      if (version !== '1' && version !== '2c') return { skip: `SNMP v${version} is not supported (v1 and v2c only)` };
      const operator = JSON_OPERATORS[s(m.jsonPathOperator)];
      const expected = s(m.expectedValue);
      return {
        type: 'snmp',
        config: {
          host: cv.host(),
          ...(cv.port() ? { port: cv.port() } : {}),
          oid: s(m.snmpOid).replace(/^\./, '') || '1.3.6.1.2.1.1.3.0',
          version,
          // Kuma keeps the community string in its RADIUS password column.
          community: s(m.radiusPassword) || 'public',
          ...(operator && expected ? { condition: operator, expected } : {}),
        },
      };
    }
    case 'smtp': {
      const sec = s(m.smtpSecurity).toLowerCase();
      const security = sec === 'secure' || sec === 'tls' ? 'tls' : sec === 'nostarttls' || sec === 'none' ? 'none' : 'starttls';
      return { type: 'smtp', config: { host: cv.host(), ...(cv.port() ? { port: cv.port() } : {}), security, ...(bool(m.ignoreTls) ? { ignoreTls: true } : {}) } };
    }
    case 'websocket-upgrade':
      return { type: 'websocket', config: { url: s(m.url), ...(s(m.wsSubprotocol) ? { subprotocol: s(m.wsSubprotocol) } : {}), ...(bool(m.ignoreTls) ? { ignoreTls: true } : {}) } };
    case 'rabbitmq': {
      const nodes = json(m.rabbitmqNodes);
      const first = Array.isArray(nodes) ? s(nodes[0]) : '';
      const d = parseDsn(first);
      if (!d?.host) return { skip: 'No RabbitMQ node URL in the backup' };
      cv.note('Kuma checked the management API; Opsvorn logs in over AMQP (port 5672)');
      return {
        type: 'rabbitmq',
        config: { host: d.host, ...(s(m.rabbitmqUsername) ? { username: s(m.rabbitmqUsername) } : {}), ...(typeof m.rabbitmqPassword === 'string' && m.rabbitmqPassword ? { password: m.rabbitmqPassword } : {}) },
      };
    }
    case 'kafka-producer': {
      const brokers = json(m.kafkaProducerBrokers);
      const list = (Array.isArray(brokers) ? brokers : s(m.kafkaProducerBrokers).split(',')).map(s).filter(Boolean);
      if (!list.length) return { skip: 'No Kafka brokers in the backup' };
      const sasl = (json(m.kafkaProducerSaslOptions) ?? {}) as Raw;
      const mechanism = s(sasl.mechanism).toLowerCase();
      const supported = ['plain', 'scram-sha-256', 'scram-sha-512'].includes(mechanism);
      if (mechanism && mechanism !== 'none' && !supported) cv.note(`SASL mechanism "${s(sasl.mechanism)}" is not supported: imported without SASL`);
      cv.note('Checks broker metadata and the topic’s partitions instead of producing a message');
      return {
        type: 'kafka',
        config: {
          brokers: list.join(','),
          ...(s(m.kafkaProducerTopic) ? { topic: s(m.kafkaProducerTopic) } : {}),
          ...(bool(m.kafkaProducerSsl) ? { tls: true } : {}),
          ...(supported ? { sasl: mechanism, username: s(sasl.username), password: typeof sasl.password === 'string' ? sasl.password : '' } : {}),
        },
      };
    }
    case 'steam':
      return { type: 'steam', config: { host: cv.host(), ...(cv.port() ? { port: cv.port() } : {}) } };
    case 'gamedig': {
      const game = s(m.game).toLowerCase();
      const edition = game === 'minecraft' ? 'java' : ['mbe', 'minecraftbe', 'minecraftpe'].includes(game) ? 'bedrock' : null;
      if (!edition) return { skip: `GameDig game "${s(m.game) || 'unknown'}" is not supported (Minecraft only; Source servers can use the Steam type)` };
      return { type: 'minecraft', config: { host: cv.host(), ...(cv.port() ? { port: cv.port() } : {}), edition } };
    }
    case 'real-browser':
      cv.note('Imported as a one-step browser check that opens the page');
      return { type: 'browser', config: { steps: [{ action: 'goto', value: s(m.url), name: 'Open the page' }], screenshot: 'on_failure' } };
    case 'manual':
      return { skip: 'Manual monitors have no check to run' };
    default:
      return { skip: `Uptime Kuma type "${kind || 'unknown'}" is not supported` };
  }
}

const NOTIFICATIONS: Record<string, { type: string; config: (c: Raw) => Record<string, unknown>; note?: string }> = {
  webhook: { type: 'webhook', config: (c) => ({ url: s(c.webhookURL), ...(s(c.webhookAdditionalHeaders) ? { headers: s(c.webhookAdditionalHeaders) } : {}) }) },
  slack: { type: 'slack', config: (c) => ({ webhookUrl: s(c.slackwebhookURL) }) },
  discord: { type: 'discord', config: (c) => ({ webhookUrl: s(c.discordWebhookUrl) }) },
  teams: { type: 'teams', config: (c) => ({ webhookUrl: s(c.webhookUrl) }) },
  mattermost: { type: 'mattermost', config: (c) => ({ webhookUrl: s(c.mattermostWebhookUrl) }) },
  googlechat: { type: 'google_chat', config: (c) => ({ webhookUrl: s(c.googleChatWebhookURL) }) },
  telegram: { type: 'telegram', config: (c) => ({ botToken: s(c.telegramBotToken), chatId: s(c.telegramChatID) }) },
  smtp: { type: 'email', config: (c) => ({ to: [s(c.smtpTo), s(c.smtpCC)].filter(Boolean).join(', ') }) },
  ntfy: { type: 'ntfy', config: (c) => ({ ...(s(c.ntfyserverurl) ? { server: s(c.ntfyserverurl) } : {}), topic: s(c.ntfytopic), ...(s(c.ntfyaccesstoken) ? { token: s(c.ntfyaccesstoken) } : {}) }) },
  pushover: { type: 'pushover', config: (c) => ({ userKey: s(c.pushoveruserkey), appToken: s(c.pushoverapptoken) }) },
  gotify: { type: 'gotify', config: (c) => ({ server: s(c.gotifyserverurl), appToken: s(c.gotifyapplicationToken) }) },
  pagerduty: { type: 'pagerduty', config: (c) => ({ routingKey: s(c.pagerdutyIntegrationKey) }) },
  opsgenie: { type: 'opsgenie', config: (c) => ({ apiKey: s(c.opsgenieApiKey), ...(s(c.opsgenieRegion) === 'eu' ? { region: 'eu' } : {}) }) },
};

function uniqueName(base: string, taken: Set<string>): string {
  const name = (base || 'Unnamed').slice(0, 190);
  let out = name;
  for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${name} (${i})`;
  taken.add(out.toLowerCase());
  return out;
}

const tagOf = (t: string) => t.trim().slice(0, 50);

export function convertKumaBackup(doc: Raw & { monitorList: unknown[] }): KumaConversion {
  const version = s(doc.version) || null;
  const proxies = new Map<number, Raw>();
  for (const p of Array.isArray(doc.proxyList) ? doc.proxyList : []) {
    const id = n((p as Raw)?.id);
    if (id !== undefined) proxies.set(id, p as Raw);
  }

  // Notifications: id → converted channel (names made unique, as Opsvorn channels are referenced by name).
  const notifications = new Map<string, KumaNotification>();
  const channelNames = new Set<string>();
  for (const raw of Array.isArray(doc.notificationList) ? doc.notificationList : []) {
    const entry = (raw ?? {}) as Raw;
    const config = (json(entry.config) ?? {}) as Raw;
    const from = s(config.type) || 'unknown';
    const name = uniqueName(s(entry.name) || s(config.name) || `${from} notification`, channelNames);
    const known = NOTIFICATIONS[from.toLowerCase()];
    notifications.set(s(entry.id), {
      name,
      from,
      type: known ? known.type : null,
      config: known ? known.config(config) : {},
      ...(known ? {} : { reason: `Kuma "${from}" notifications have no Opsvorn channel equivalent` }),
      monitors: 0,
    });
  }

  const list = doc.monitorList.filter((m): m is Raw => Boolean(m) && typeof m === 'object');
  const groups = new Map<string, string>();
  for (const m of list) if (s(m.type) === 'group') groups.set(s(m.id), s(m.name));

  const monitors: KumaMappedMonitor[] = [];
  const skipped: KumaConversion['skipped'] = [];
  const names = new Set<string>();
  for (const m of list) {
    const from = s(m.type);
    const original = s(m.name) || 'Unnamed';
    if (from === 'group') {
      skipped.push({ name: original, from, reason: 'Groups are not monitors: their monitors are tagged with the group name' });
      continue;
    }
    const cv = new Converter(m, proxies);
    const mapped = mapMonitor(from, cv);
    if ('skip' in mapped) {
      skipped.push({ name: original, from, reason: mapped.skip });
      continue;
    }
    const name = uniqueName(original, names);
    if (name !== original) cv.note(`Renamed from "${original}" (the name is used twice)`);

    const interval = clamp(n(m.interval) ?? 60, 1, 86_400);
    const retry = n(m.retryInterval);
    const timeout = n(m.timeout);
    const resend = n(m.resendInterval) ?? 0;
    const tags = new Set<string>();
    for (const t of Array.isArray(m.tags) ? m.tags : []) {
      const tag = (t ?? {}) as Raw;
      const label = tagOf(s(tag.value) ? `${s(tag.name)}:${s(tag.value)}` : s(tag.name));
      if (label) tags.add(label);
    }
    const group = groups.get(s(m.parent));
    if (group && tagOf(group)) tags.add(tagOf(group));

    let enabled = m.active === undefined ? true : bool(m.active);
    if (bool(m.upsideDown)) {
      cv.note('Upside-down mode has no equivalent: imported paused');
      enabled = false;
    }

    const channels: string[] = [];
    const ids = m.notificationIDList;
    const notificationIds = Array.isArray(ids) ? ids.map(s) : ids && typeof ids === 'object' ? Object.entries(ids as Raw).filter(([, on]) => on === true || on === 1 || on === 'true').map(([id]) => id) : [];
    for (const id of notificationIds) {
      const nf = notifications.get(id);
      if (nf && !channels.includes(nf.name)) {
        channels.push(nf.name);
        nf.monitors++;
      }
    }

    const item: KumaImportItem = {
      name,
      type: mapped.type,
      ...(s(m.description) ? { description: s(m.description).slice(0, 2000) } : {}),
      enabled,
      intervalSeconds: interval,
      ...(mapped.type !== 'heartbeat' && timeout && timeout > 0 ? { timeoutMs: clamp(timeout * 1000, 500, 300_000) } : {}),
      ...(retry && retry > 0 && Math.round(retry) !== interval ? { retryIntervalSeconds: clamp(retry, 1, 86_400) } : {}),
      failureThreshold: clamp((n(m.maxretries) ?? 0) + 1, 1, 100),
      ...(resend > 0 ? { renotifyMinutes: clamp(Math.ceil((resend * interval) / 60), 1, 10_080) } : {}),
      ...(tags.size ? { tags: [...tags].slice(0, 30) } : {}),
      config: mapped.config,
      ...(channels.length ? { channels } : {}),
    };
    monitors.push({ item, from, notes: cv.notes });
  }
  return { version, monitors, skipped, notifications: [...notifications.values()] };
}
