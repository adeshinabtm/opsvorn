// Declarative description of the protocol checks. One spec per type drives the generic editor in the
// web app, its defaults and client-side validation, the server's zod schema, secret masking and the docs.
// Keep this file free of Node-only imports (the web app bundles it).
import type { MonitorType, ProtocolType } from './types';

export type FieldKind = 'host' | 'port' | 'text' | 'secret' | 'number' | 'boolean' | 'select' | 'textarea' | 'keyvalue' | 'assertions' | 'url';

export type ProtocolConfig = Record<string, unknown>;

export interface FieldSpec {
  key: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  default?: string | number | boolean;
  placeholder?: string;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  suffix?: string;
  /** Regex (source) the value must match, with the message shown otherwise. */
  pattern?: { re: string; message: string };
  /** URL schemes accepted by `url` fields. */
  schemes?: string[];
  /** Shown under "Advanced" in the editor. */
  advanced?: boolean;
  /** Grid columns out of 6 (default 3; textarea, keyvalue and assertions take the full row). */
  span?: 2 | 3 | 4 | 6;
  showIf?: (c: ProtocolConfig) => boolean;
}

export const MONITOR_GROUPS = ['Web', 'Synthetics', 'Network', 'Email', 'Data stores', 'Messaging', 'Infrastructure', 'Telemetry'] as const;
export type MonitorGroup = (typeof MONITOR_GROUPS)[number];

export interface ProtocolSpec {
  type: ProtocolType;
  label: string;
  group: MonitorGroup;
  /** One line for the type picker. */
  description: string;
  /** What the check does, step by step, and when it fails. */
  help: string;
  /** Port used when the config has none (may depend on the config, e.g. implicit TLS). */
  defaultPort?: (c: ProtocolConfig) => number;
  fields: FieldSpec[];
  /** Keys of the result document, usable as `$.key` in JSON assertions. */
  resultKeys: string[];
  /** Uptime Kuma monitor types imported as this one. */
  kumaTypes?: string[];
  target: (c: ProtocolConfig) => string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function portOf(spec: ProtocolSpec, c: ProtocolConfig): number | undefined {
  return num(c.port) ?? spec.defaultPort?.(c);
}

function hostPort(spec: () => ProtocolSpec, scheme?: string) {
  return (c: ProtocolConfig) => {
    const host = str(c.host);
    if (!host) return '';
    const p = portOf(spec(), c);
    const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return `${scheme ? `${scheme}://` : ''}${h}${p ? `:${p}` : ''}`;
  };
}

const HOST_PATTERN = { re: '^[a-zA-Z0-9\\[][a-zA-Z0-9.:_\\-\\]]*$', message: 'Use a hostname or IP address (no scheme or path)' };

const host = (placeholder: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({
  key: 'host',
  label: 'Host',
  kind: 'host',
  required: true,
  placeholder,
  pattern: HOST_PATTERN,
  span: 4,
  ...extra,
});
const port = (placeholder: number | string, hint?: string): FieldSpec => ({
  key: 'port',
  label: 'Port',
  kind: 'port',
  placeholder: String(placeholder),
  min: 1,
  max: 65535,
  span: 2,
  hint,
});
const username = (extra: Partial<FieldSpec> = {}): FieldSpec => ({ key: 'username', label: 'Username', kind: 'text', placeholder: 'optional', ...extra });
const password = (extra: Partial<FieldSpec> = {}): FieldSpec => ({ key: 'password', label: 'Password', kind: 'secret', placeholder: 'optional', ...extra });
const tlsToggle = (label = 'Use TLS', extra: Partial<FieldSpec> = {}): FieldSpec => ({ key: 'tls', label, kind: 'boolean', ...extra });
const ignoreTls: FieldSpec = {
  key: 'ignoreTls',
  label: 'Accept invalid certificates',
  kind: 'boolean',
  advanced: true,
  hint: 'Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported.',
};
const minDays: FieldSpec = {
  key: 'minDaysRemaining',
  label: 'Fail when certificate expires within',
  kind: 'number',
  min: 0,
  max: 3650,
  suffix: 'days',
  advanced: true,
  placeholder: 'report only',
  hint: 'Only applies when the connection uses TLS.',
};
const assertions = (hint: string): FieldSpec => ({ key: 'assertions', label: 'Assertions', kind: 'assertions', advanced: true, hint, span: 6 });
const CONDITIONS = [
  { value: 'exists', label: 'returns a value' },
  { value: 'eq', label: 'equals' },
  { value: 'neq', label: 'does not equal' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'does not contain' },
  { value: 'matches', label: 'matches regex' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '≥' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '≤' },
];
const valueCheck = (what: string): FieldSpec[] => [
  { key: 'condition', label: `Expect ${what}`, kind: 'select', options: CONDITIONS, default: 'exists', span: 3 },
  {
    key: 'expected',
    label: 'Expected value',
    kind: 'text',
    placeholder: 'e.g. 1',
    span: 3,
    showIf: (c) => Boolean(c.condition) && c.condition !== 'exists',
  },
];
const security = (opts: Array<{ value: string; label: string }>, def: string, hint: string): FieldSpec => ({
  key: 'security',
  label: 'Security',
  kind: 'select',
  options: opts,
  default: def,
  hint,
  span: 3,
});
const MAIL_SECURITY = [
  { value: 'tls', label: 'Implicit TLS' },
  { value: 'starttls', label: 'STARTTLS (required)' },
  { value: 'none', label: 'Plain text' },
];
const SQL_SSL = [
  { value: 'disable', label: 'Disabled' },
  { value: 'require', label: 'Required (no verification)' },
  { value: 'verify', label: 'Required and verified' },
];

const spec = (s: ProtocolSpec) => s;

export const PROTOCOL_SPECS: Record<ProtocolType, ProtocolSpec> = {
  grpc: spec({
    type: 'grpc',
    label: 'gRPC health',
    group: 'Web',
    description: 'Standard grpc.health.v1 health check over HTTP/2',
    help: 'Calls grpc.health.v1.Health/Check over HTTP/2 (h2c, or h2 with TLS) for the given service and expects SERVING. Leave the service empty to ask about the whole server. Fails on connection errors, a non-zero grpc-status (for example UNIMPLEMENTED when the server has no health service) or any other serving status.',
    defaultPort: (c) => (c.tls ? 443 : 50051),
    fields: [
      host('api.internal'),
      port('50051 / 443'),
      { key: 'service', label: 'Service', kind: 'text', placeholder: 'empty = whole server', hint: 'e.g. payments.v1.Payments', span: 4 },
      tlsToggle('Use TLS', { span: 2 }),
      { key: 'authority', label: ':authority override', kind: 'text', advanced: true, placeholder: 'host:port' },
      { key: 'metadata', label: 'Metadata', kind: 'keyvalue', advanced: true, hint: 'Sent as request headers, e.g. authorization: Bearer …', span: 6 },
      ignoreTls,
      minDays,
      assertions('Paths: $.status, $.grpcStatus, $.grpcMessage, $.alpn'),
    ],
    resultKeys: ['status', 'grpcStatus', 'grpcMessage', 'alpn'],
    kumaTypes: ['grpc-keyword'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.grpc, c.tls ? 'grpcs' : 'grpc')(c)}${c.service ? `/${str(c.service)}` : ''}`,
  }),
  websocket: spec({
    type: 'websocket',
    label: 'WebSocket',
    group: 'Web',
    description: 'Upgrade handshake, optional message round trip',
    help: 'Opens the URL with an HTTP Upgrade and verifies the 101 response and Sec-WebSocket-Accept. If a message is set it is sent once the socket is open; if an expected text is set, a frame containing it must arrive before the timeout. The socket is closed cleanly afterwards.',
    fields: [
      { key: 'url', label: 'URL', kind: 'url', required: true, schemes: ['ws', 'wss'], placeholder: 'wss://stream.example.com/socket', span: 6 },
      { key: 'send', label: 'Send after connect', kind: 'textarea', placeholder: '{"op":"ping"}', hint: 'Optional text frame' },
      { key: 'expect', label: 'Expect a message containing', kind: 'text', placeholder: 'pong', span: 6 },
      { key: 'subprotocol', label: 'Subprotocol', kind: 'text', advanced: true, placeholder: 'graphql-transport-ws' },
      { key: 'headers', label: 'Headers', kind: 'keyvalue', advanced: true, span: 6 },
      ignoreTls,
      minDays,
      assertions('Paths: $.messages, $.firstMessage, $.subprotocol, $.closeCode'),
    ],
    resultKeys: ['messages', 'firstMessage', 'subprotocol', 'closeCode'],
    kumaTypes: ['websocket-upgrade'],
    target: (c) => str(c.url),
  }),
  udp: spec({
    type: 'udp',
    label: 'UDP',
    group: 'Network',
    description: 'Send a datagram and check the reply',
    help: 'Sends the payload (text, or hex bytes) to the port and waits for a reply. With "Expect a reply" off, the check passes unless the host answers with ICMP port unreachable before the timeout. An expected value must appear in the reply (as text, or as hex when the payload format is hex).',
    fields: [
      host('ntp.example.com'),
      { ...port('—'), required: true },
      { key: 'payload', label: 'Payload', kind: 'textarea', placeholder: 'ping' },
      { key: 'payloadFormat', label: 'Payload format', kind: 'select', options: [{ value: 'text', label: 'Text' }, { value: 'hex', label: 'Hex bytes' }], default: 'text', span: 2 },
      { key: 'expectReply', label: 'Expect a reply', kind: 'boolean', default: true, span: 2 },
      { key: 'expect', label: 'Reply contains', kind: 'text', placeholder: 'pong', span: 2, showIf: (c) => c.expectReply !== false },
      assertions('Paths: $.reply, $.replyHex, $.bytes'),
    ],
    resultKeys: ['reply', 'replyHex', 'bytes'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.udp, 'udp')(c),
  }),
  ntp: spec({
    type: 'ntp',
    label: 'NTP',
    group: 'Network',
    description: 'Clock offset and stratum of a time server',
    help: 'Sends an SNTPv4 client request and computes the clock offset and round-trip delay from the four timestamps. Fails on a kiss-of-death reply, an unsynchronised server (leap indicator 3), a stratum above the limit or an offset beyond the threshold.',
    defaultPort: () => 123,
    fields: [
      host('time.cloudflare.com'),
      port(123),
      { key: 'maxOffsetMs', label: 'Max clock offset', kind: 'number', min: 1, max: 3_600_000, suffix: 'ms', default: 500 },
      { key: 'maxStratum', label: 'Max stratum', kind: 'number', min: 1, max: 15, default: 15, advanced: true },
      assertions('Paths: $.offsetMs, $.delayMs, $.stratum, $.refId, $.leap'),
    ],
    resultKeys: ['offsetMs', 'delayMs', 'stratum', 'refId', 'leap', 'version'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.ntp, 'ntp')(c),
  }),
  smtp: spec({
    type: 'smtp',
    label: 'SMTP',
    group: 'Email',
    description: 'Banner, EHLO, STARTTLS and optional AUTH',
    help: 'Reads the 220 banner, sends EHLO and lists the extensions. With STARTTLS the upgrade is mandatory; implicit TLS connects with TLS first (port 465). With credentials, AUTH PLAIN (or LOGIN) must succeed. The session ends with QUIT; no mail is sent.',
    defaultPort: (c) => (c.security === 'tls' ? 465 : c.security === 'starttls' ? 587 : 25),
    fields: [
      host('smtp.example.com'),
      port('465 / 587 / 25'),
      security(MAIL_SECURITY, 'starttls', 'Ports: 465 implicit TLS, 587 or 25 STARTTLS'),
      { key: 'ehloName', label: 'EHLO name', kind: 'text', placeholder: 'opsvorn.com', advanced: true },
      username({ advanced: true }),
      password({ advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.banner, $.extensions, $.auth, $.tlsProtocol'),
    ],
    resultKeys: ['banner', 'extensions', 'auth', 'tlsProtocol', 'cipher'],
    kumaTypes: ['smtp'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.smtp, 'smtp')(c),
  }),
  imap: spec({
    type: 'imap',
    label: 'IMAP',
    group: 'Email',
    description: 'Greeting, capabilities, STARTTLS and LOGIN',
    help: 'Reads the greeting and CAPABILITY list, upgrades with STARTTLS when asked (implicit TLS uses port 993) and, with credentials, logs in and optionally examines a mailbox to report its message count. Ends with LOGOUT.',
    defaultPort: (c) => (c.security === 'tls' || c.security === undefined ? 993 : 143),
    fields: [
      host('imap.example.com'),
      port('993 / 143'),
      security(MAIL_SECURITY, 'tls', 'Ports: 993 implicit TLS, 143 STARTTLS'),
      username({ advanced: true }),
      password({ advanced: true }),
      { key: 'mailbox', label: 'Mailbox to examine', kind: 'text', placeholder: 'INBOX', advanced: true, showIf: (c) => Boolean(c.username) },
      ignoreTls,
      minDays,
      assertions('Paths: $.greeting, $.capabilities, $.messages, $.tlsProtocol'),
    ],
    resultKeys: ['greeting', 'capabilities', 'messages', 'tlsProtocol'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.imap, 'imap')(c),
  }),
  pop3: spec({
    type: 'pop3',
    label: 'POP3',
    group: 'Email',
    description: 'Greeting, STLS and USER/PASS login',
    help: 'Reads the +OK greeting and CAPA list, upgrades with STLS when asked (implicit TLS uses port 995) and, with credentials, logs in and reports STAT (message count and size). Ends with QUIT.',
    defaultPort: (c) => (c.security === 'tls' || c.security === undefined ? 995 : 110),
    fields: [
      host('pop.example.com'),
      port('995 / 110'),
      security(MAIL_SECURITY, 'tls', 'Ports: 995 implicit TLS, 110 STLS'),
      username({ advanced: true }),
      password({ advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.greeting, $.capabilities, $.messages, $.sizeBytes'),
    ],
    resultKeys: ['greeting', 'capabilities', 'messages', 'sizeBytes', 'tlsProtocol'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.pop3, 'pop3')(c),
  }),
  ssh: spec({
    type: 'ssh',
    label: 'SSH',
    group: 'Infrastructure',
    description: 'Version banner and pinned host key',
    help: 'Reads the SSH identification banner and runs a key exchange (curve25519) to obtain the host key, verifying the server signature over the exchange hash. Optionally the banner must contain a text and the host key must match a pinned SHA256 fingerprint (as printed by ssh-keygen -lf). No login is attempted.',
    defaultPort: () => 22,
    fields: [
      host('bastion.example.com'),
      port(22),
      { key: 'expectBanner', label: 'Banner contains', kind: 'text', placeholder: 'OpenSSH', span: 2 },
      { key: 'fingerprint', label: 'Pinned host key', kind: 'text', placeholder: 'SHA256:…', span: 4, pattern: { re: '^SHA256:[A-Za-z0-9+/]{43}=?$', message: 'Use the SHA256:… fingerprint from ssh-keygen -lf' } },
      assertions('Paths: $.banner, $.software, $.hostKeyType, $.fingerprint, $.kex'),
    ],
    resultKeys: ['banner', 'software', 'hostKeyType', 'fingerprint', 'kex'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.ssh, 'ssh')(c),
  }),
  ftp: spec({
    type: 'ftp',
    label: 'FTP',
    group: 'Infrastructure',
    description: 'Banner, FEAT, explicit/implicit TLS and login',
    help: 'Reads the 220 banner and FEAT list, optionally upgrades with AUTH TLS (explicit) or connects with TLS (implicit, port 990), and with credentials logs in and reports SYST and the working directory. Ends with QUIT; no data connection is opened.',
    defaultPort: (c) => (c.security === 'implicit' ? 990 : 21),
    fields: [
      host('ftp.example.com'),
      port('21 / 990'),
      security(
        [
          { value: 'none', label: 'Plain text' },
          { value: 'explicit', label: 'Explicit TLS (AUTH TLS)' },
          { value: 'implicit', label: 'Implicit TLS' },
        ],
        'none',
        'Explicit TLS fails if the server does not support AUTH TLS',
      ),
      username({ placeholder: 'anonymous', advanced: true }),
      password({ advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.banner, $.features, $.system, $.cwd'),
    ],
    resultKeys: ['banner', 'features', 'system', 'cwd', 'tlsProtocol'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.ftp, c.security === 'implicit' ? 'ftps' : 'ftp')(c),
  }),
  ldap: spec({
    type: 'ldap',
    label: 'LDAP',
    group: 'Infrastructure',
    description: 'Bind (anonymous or simple) and read the root DSE',
    help: 'Connects over LDAP, StartTLS or LDAPS, performs a simple bind (anonymous when no DN is set) and reads the root DSE for the vendor, version and naming contexts. Fails on any non-success result code, e.g. invalidCredentials (49).',
    defaultPort: (c) => (c.security === 'ldaps' ? 636 : 389),
    fields: [
      host('ldap.example.com'),
      port('389 / 636'),
      security(
        [
          { value: 'none', label: 'Plain LDAP' },
          { value: 'starttls', label: 'StartTLS' },
          { value: 'ldaps', label: 'LDAPS' },
        ],
        'none',
        'Ports: 389 plain or StartTLS, 636 LDAPS',
      ),
      { key: 'bindDn', label: 'Bind DN', kind: 'text', placeholder: 'empty = anonymous', span: 3 },
      password({ placeholder: 'bind password' }),
      { key: 'baseDn', label: 'Entry that must exist', kind: 'text', placeholder: 'dc=example,dc=com', advanced: true, span: 6 },
      ignoreTls,
      minDays,
      assertions('Paths: $.vendor, $.version, $.namingContexts, $.boundAs'),
    ],
    resultKeys: ['vendor', 'version', 'namingContexts', 'boundAs', 'resultCode'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.ldap, c.security === 'ldaps' ? 'ldaps' : 'ldap')(c),
  }),
  snmp: spec({
    type: 'snmp',
    label: 'SNMP',
    group: 'Infrastructure',
    description: 'GET an OID (v1/v2c) and compare the value',
    help: 'Sends an SNMP GET for one OID with the community string and compares the returned value. Fails on timeouts (wrong community strings are usually silently dropped), error-status replies and noSuchObject/noSuchInstance.',
    defaultPort: () => 161,
    fields: [
      host('switch-01.example.com'),
      port(161),
      { key: 'oid', label: 'OID', kind: 'text', required: true, default: '1.3.6.1.2.1.1.3.0', placeholder: '1.3.6.1.2.1.1.3.0', hint: '1.3.6.1.2.1.1.3.0 is sysUpTime', pattern: { re: '^\\.?\\d+(\\.\\d+)+$', message: 'Use dotted numbers, e.g. 1.3.6.1.2.1.1.3.0' }, span: 4 },
      { key: 'version', label: 'Version', kind: 'select', options: [{ value: '2c', label: 'v2c' }, { value: '1', label: 'v1' }], default: '2c', span: 2 },
      { key: 'community', label: 'Community', kind: 'secret', default: 'public', span: 3 },
      ...valueCheck('the value to'),
    ],
    resultKeys: ['oid', 'type', 'value'],
    kumaTypes: ['snmp'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.snmp, 'snmp')(c)}${c.oid ? ` ${str(c.oid)}` : ''}`,
  }),
  radius: spec({
    type: 'radius',
    label: 'RADIUS',
    group: 'Infrastructure',
    description: 'Access-Request with PAP and a shared secret',
    help: 'Sends an Access-Request (PAP, with Message-Authenticator) and expects Access-Accept. The reply authenticator is verified with the shared secret, so a wrong secret fails even when the server answers. Access-Reject fails the check.',
    defaultPort: () => 1812,
    fields: [
      host('radius.example.com'),
      port(1812),
      { key: 'secret', label: 'Shared secret', kind: 'secret', required: true, span: 6 },
      username({ required: true, placeholder: 'probe-user' }),
      password({ required: true, placeholder: '' }),
      { key: 'nasIdentifier', label: 'NAS-Identifier', kind: 'text', placeholder: 'opsvorn', advanced: true },
      { key: 'calledStationId', label: 'Called-Station-Id', kind: 'text', advanced: true },
      { key: 'callingStationId', label: 'Calling-Station-Id', kind: 'text', advanced: true },
    ],
    resultKeys: ['code', 'replyMessage'],
    kumaTypes: ['radius'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.radius, 'radius')(c),
  }),
  docker: spec({
    type: 'docker',
    label: 'Docker container',
    group: 'Infrastructure',
    description: 'Container running (and healthy) via the Engine API',
    help: 'Inspects the container through the Docker Engine API (a unix socket or http(s)://host:2375) and passes when it is running, not restarting or paused, and healthy when it has a health check.',
    fields: [
      { key: 'container', label: 'Container', kind: 'text', required: true, placeholder: 'name or id', span: 3 },
      { key: 'endpoint', label: 'Docker endpoint', kind: 'text', placeholder: 'unix:///var/run/docker.sock', default: 'unix:///var/run/docker.sock', span: 3, pattern: { re: '^(unix://)?/.+|^https?://.+', message: 'Use unix:///path/docker.sock or http(s)://host:port' } },
      { key: 'requireHealthy', label: 'Require a healthy health check', kind: 'boolean', default: true },
      ignoreTls,
      assertions('Paths: $.state, $.health, $.image, $.restartCount, $.startedAt'),
    ],
    resultKeys: ['state', 'health', 'image', 'restartCount', 'startedAt', 'exitCode'],
    kumaTypes: ['docker'],
    target: (c) => `${str(c.container)}${c.endpoint && !String(c.endpoint).includes('docker.sock') ? ` @ ${str(c.endpoint)}` : ''}`,
  }),
  postgres: spec({
    type: 'postgres',
    label: 'PostgreSQL',
    group: 'Data stores',
    description: 'Connect, authenticate and run a query',
    help: 'Connects with the PostgreSQL protocol (optional TLS), authenticates (password, MD5 or SCRAM), runs the query and compares the first column of the first row. Use a read-only role; the query runs with a statement timeout equal to the check timeout.',
    defaultPort: () => 5432,
    fields: [
      host('db.internal'),
      port(5432),
      { key: 'database', label: 'Database', kind: 'text', placeholder: 'postgres', span: 2 },
      username({ placeholder: 'postgres', span: 2 }),
      password({ span: 2 }),
      { key: 'query', label: 'Query', kind: 'textarea', default: 'SELECT 1', placeholder: 'SELECT 1' },
      ...valueCheck('the first value to'),
      { key: 'ssl', label: 'TLS', kind: 'select', options: SQL_SSL, default: 'disable', advanced: true },
      minDays,
      assertions('Paths: $.value, $.rows, $.version'),
    ],
    resultKeys: ['value', 'rows', 'version'],
    kumaTypes: ['postgres'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.postgres, 'postgres')(c)}${c.database ? `/${str(c.database)}` : ''}`,
  }),
  mysql: spec({
    type: 'mysql',
    label: 'MySQL / MariaDB',
    group: 'Data stores',
    description: 'Handshake, login and a query',
    help: 'Reads the server handshake (version), logs in with mysql_native_password or caching_sha2_password (optional TLS), runs the query and compares the first column of the first row. Ends with COM_QUIT.',
    defaultPort: () => 3306,
    fields: [
      host('mysql.internal'),
      port(3306),
      { key: 'database', label: 'Database', kind: 'text', placeholder: 'optional', span: 2 },
      username({ placeholder: 'root', span: 2 }),
      password({ span: 2 }),
      { key: 'query', label: 'Query', kind: 'textarea', default: 'SELECT 1', placeholder: 'SELECT 1' },
      ...valueCheck('the first value to'),
      tlsToggle('Use TLS', { advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.value, $.rows, $.version, $.authPlugin'),
    ],
    resultKeys: ['value', 'rows', 'version', 'authPlugin', 'connectionId'],
    kumaTypes: ['mysql'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.mysql, 'mysql')(c)}${c.database ? `/${str(c.database)}` : ''}`,
  }),
  mssql: spec({
    type: 'mssql',
    label: 'SQL Server',
    group: 'Data stores',
    description: 'TDS pre-login: version and encryption',
    help: 'Sends a TDS PRELOGIN and reads the server version and encryption mode. Optionally requires the server to support encryption. Authentication and queries are not attempted.',
    defaultPort: () => 1433,
    fields: [
      host('sql.internal'),
      port(1433),
      { key: 'requireEncryption', label: 'Require encryption support', kind: 'boolean', default: false },
      assertions('Paths: $.version, $.encryption'),
    ],
    resultKeys: ['version', 'encryption'],
    kumaTypes: ['sqlserver'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.mssql, 'mssql')(c),
  }),
  mongodb: spec({
    type: 'mongodb',
    label: 'MongoDB',
    group: 'Data stores',
    description: 'hello, ping and optional SCRAM login',
    help: 'Sends hello and buildInfo over OP_MSG (optional TLS), authenticates with SCRAM-SHA-256 when credentials are set, then runs ping. Fails on errors, or when "Require primary" is on and the node is not a writable primary.',
    defaultPort: () => 27017,
    fields: [
      host('mongo.internal'),
      port(27017),
      username({ span: 2 }),
      password({ span: 2 }),
      { key: 'authSource', label: 'Auth database', kind: 'text', placeholder: 'admin', span: 2 },
      { key: 'requirePrimary', label: 'Require writable primary', kind: 'boolean' },
      tlsToggle('Use TLS', { advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.version, $.primary, $.setName, $.maxWireVersion'),
    ],
    resultKeys: ['version', 'primary', 'secondary', 'setName', 'maxWireVersion'],
    kumaTypes: ['mongodb'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.mongodb, 'mongodb')(c),
  }),
  redis: spec({
    type: 'redis',
    label: 'Redis',
    group: 'Data stores',
    description: 'AUTH, PING, INFO and an optional key',
    help: 'Authenticates when a password is set (ACL user optional), expects PONG, reads INFO (version, role, clients, memory) and optionally reads a key and compares its value. Works with Redis, Valkey, KeyDB and Dragonfly.',
    defaultPort: () => 6379,
    fields: [
      host('cache.internal'),
      port(6379),
      username({ placeholder: 'default', span: 2 }),
      password({ span: 2 }),
      { key: 'database', label: 'DB index', kind: 'number', min: 0, max: 255, placeholder: '0', span: 2 },
      { key: 'key', label: 'Key to read', kind: 'text', placeholder: 'optional', span: 2 },
      ...valueCheck('the key to'),
      tlsToggle('Use TLS', { advanced: true }),
      ignoreTls,
      assertions('Paths: $.version, $.role, $.connectedClients, $.usedMemory, $.value'),
    ],
    resultKeys: ['version', 'role', 'connectedClients', 'usedMemory', 'uptimeSeconds', 'value'],
    kumaTypes: ['redis'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.redis, c.tls ? 'rediss' : 'redis')(c),
  }),
  kafka: spec({
    type: 'kafka',
    label: 'Kafka',
    group: 'Messaging',
    description: 'ApiVersions, metadata and a topic check',
    help: 'Connects to the first reachable bootstrap broker, negotiates ApiVersions, authenticates with SASL when configured and fetches cluster metadata. With a topic, it must exist and every partition must have a leader.',
    fields: [
      { key: 'brokers', label: 'Bootstrap brokers', kind: 'text', required: true, placeholder: 'kafka-1:9092,kafka-2:9092', span: 6, pattern: { re: '^\\s*[^\\s,:]+:\\d+(\\s*,\\s*[^\\s,:]+:\\d+)*\\s*$', message: 'Use host:port, comma-separated' } },
      { key: 'topic', label: 'Topic that must be healthy', kind: 'text', placeholder: 'orders', span: 3 },
      tlsToggle('Use TLS', { span: 3 }),
      {
        key: 'sasl',
        label: 'SASL',
        kind: 'select',
        options: [
          { value: 'none', label: 'None' },
          { value: 'plain', label: 'PLAIN' },
          { value: 'scram-sha-256', label: 'SCRAM-SHA-256' },
          { value: 'scram-sha-512', label: 'SCRAM-SHA-512' },
        ],
        default: 'none',
        advanced: true,
        span: 2,
      },
      username({ advanced: true, span: 2, showIf: (c) => Boolean(c.sasl) && c.sasl !== 'none' }),
      password({ advanced: true, span: 2, showIf: (c) => Boolean(c.sasl) && c.sasl !== 'none' }),
      ignoreTls,
      assertions('Paths: $.brokers, $.controllerId, $.topics, $.partitions'),
    ],
    resultKeys: ['brokers', 'controllerId', 'topics', 'partitions', 'apiVersions'],
    kumaTypes: ['kafka-producer'],
    target: (c) => `kafka://${str(c.brokers).split(',')[0]?.trim() ?? ''}${c.topic ? `/${str(c.topic)}` : ''}`,
  }),
  rabbitmq: spec({
    type: 'rabbitmq',
    label: 'RabbitMQ (AMQP)',
    group: 'Messaging',
    description: 'AMQP 0-9-1 login, vhost and queue depth',
    help: 'Performs the AMQP 0-9-1 handshake (PLAIN login, tune, open the virtual host) and closes cleanly. With a queue, it is declared passively to read its depth and consumer count; set a maximum depth to fail on a backlog.',
    defaultPort: (c) => (c.tls ? 5671 : 5672),
    fields: [
      host('rabbit.internal'),
      port('5672 / 5671'),
      username({ placeholder: 'guest', span: 2 }),
      password({ placeholder: 'guest', span: 2 }),
      { key: 'vhost', label: 'Virtual host', kind: 'text', placeholder: '/', span: 2 },
      { key: 'queue', label: 'Queue', kind: 'text', placeholder: 'optional', span: 3 },
      { key: 'maxMessages', label: 'Max ready messages', kind: 'number', min: 0, span: 3, placeholder: 'no limit', showIf: (c) => Boolean(c.queue) },
      tlsToggle('Use TLS', { advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.product, $.version, $.messages, $.consumers'),
    ],
    resultKeys: ['product', 'version', 'clusterName', 'messages', 'consumers'],
    kumaTypes: ['rabbitmq'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.rabbitmq, c.tls ? 'amqps' : 'amqp')(c)}${c.vhost && c.vhost !== '/' ? `/${str(c.vhost)}` : ''}`,
  }),
  mqtt: spec({
    type: 'mqtt',
    label: 'MQTT',
    group: 'Messaging',
    description: 'CONNECT, subscribe and expect a message',
    help: 'Connects with MQTT 3.1.1 and expects CONNACK accepted. With a topic it subscribes; when a payload is set it is published to the topic (a broker round trip), and when an expected text is set, a message containing it must arrive before the timeout (retained messages count).',
    defaultPort: (c) => (c.tls ? 8883 : 1883),
    fields: [
      host('broker.internal'),
      port('1883 / 8883'),
      username({ span: 3 }),
      password({ span: 3 }),
      { key: 'topic', label: 'Topic', kind: 'text', placeholder: 'devices/+/status', span: 3 },
      { key: 'expect', label: 'Expect a message containing', kind: 'text', placeholder: 'online', span: 3, showIf: (c) => Boolean(c.topic) },
      { key: 'publish', label: 'Publish to the topic first', kind: 'text', placeholder: 'optional payload', span: 6, showIf: (c) => Boolean(c.topic), hint: 'Only for topics without wildcards' },
      { key: 'clientId', label: 'Client ID', kind: 'text', placeholder: 'opsvorn-<random>', advanced: true },
      tlsToggle('Use TLS', { advanced: true }),
      ignoreTls,
      minDays,
      assertions('Paths: $.messages, $.lastMessage, $.lastTopic'),
    ],
    resultKeys: ['messages', 'lastMessage', 'lastTopic', 'sessionPresent'],
    kumaTypes: ['mqtt'],
    target: (c) => `${hostPort(() => PROTOCOL_SPECS.mqtt, c.tls ? 'mqtts' : 'mqtt')(c)}${c.topic ? `/${str(c.topic)}` : ''}`,
  }),
  steam: spec({
    type: 'steam',
    label: 'Steam game server',
    group: 'Infrastructure',
    description: 'A2S_INFO query: map, players, version',
    help: 'Sends the Source engine A2S_INFO query (answering the challenge when asked) and reports the server name, map, game, player counts and version. Fails without a reply or when fewer players than the minimum are online.',
    defaultPort: () => 27015,
    fields: [host('game.example.com'), port(27015), { key: 'minPlayers', label: 'Min players', kind: 'number', min: 0, placeholder: '0', advanced: true }, assertions('Paths: $.name, $.map, $.players, $.maxPlayers, $.version')],
    resultKeys: ['name', 'map', 'game', 'players', 'maxPlayers', 'bots', 'version', 'vac'],
    kumaTypes: ['steam'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.steam, 'steam')(c),
  }),
  minecraft: spec({
    type: 'minecraft',
    label: 'Minecraft server',
    group: 'Infrastructure',
    description: 'Java status ping or Bedrock unconnected ping',
    help: 'Java edition: the server list ping over TCP (handshake, status, ping/pong). Bedrock edition: a RakNet unconnected ping over UDP. Reports version, players and the MOTD; fails without a valid reply or below the minimum player count.',
    defaultPort: (c) => (c.edition === 'bedrock' ? 19132 : 25565),
    fields: [
      host('mc.example.com'),
      port('25565 / 19132'),
      { key: 'edition', label: 'Edition', kind: 'select', options: [{ value: 'java', label: 'Java' }, { value: 'bedrock', label: 'Bedrock' }], default: 'java', span: 2 },
      { key: 'minPlayers', label: 'Min players', kind: 'number', min: 0, placeholder: '0', advanced: true },
      assertions('Paths: $.version, $.protocol, $.players, $.maxPlayers, $.motd'),
    ],
    resultKeys: ['version', 'protocol', 'players', 'maxPlayers', 'motd'],
    kumaTypes: ['gamedig'],
    target: (c) => hostPort(() => PROTOCOL_SPECS.minecraft, 'minecraft')(c),
  }),
};

export function isProtocolType(type: string): type is ProtocolType {
  return Object.hasOwn(PROTOCOL_SPECS, type);
}

/** The protocol's default config (fields with defaults). */
export function protocolDefaults(type: ProtocolType): ProtocolConfig {
  const out: ProtocolConfig = {};
  for (const f of PROTOCOL_SPECS[type].fields) if (f.default !== undefined) out[f.key] = f.default;
  return out;
}

/** Human target of a protocol monitor ("" for other types). */
export function protocolTarget(type: MonitorType | string, config: ProtocolConfig | null | undefined): string {
  if (!isProtocolType(type) || !config) return '';
  try {
    return PROTOCOL_SPECS[type].target(config);
  } catch {
    return '';
  }
}

export function fieldVisible(f: FieldSpec, c: ProtocolConfig): boolean {
  return !f.showIf || f.showIf(c);
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** First problem with a protocol config, or null (the server's zod schema enforces the same rules). */
export function validateProtocolConfig(type: ProtocolType, c: ProtocolConfig): string | null {
  for (const f of PROTOCOL_SPECS[type].fields) {
    if (!fieldVisible(f, c)) continue;
    const v = c[f.key];
    if (empty(v)) {
      if (f.required) return `${f.label} is required`;
      continue;
    }
    if (f.kind === 'number' || f.kind === 'port') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${f.label} must be a number`;
      if (f.kind === 'port' && !Number.isInteger(v)) return `${f.label} must be a whole number`;
      if (f.min !== undefined && v < f.min) return `${f.label} must be at least ${f.min}`;
      if (f.max !== undefined && v > f.max) return `${f.label} must be at most ${f.max}`;
    }
    if (typeof v === 'string') {
      if (f.pattern && !new RegExp(f.pattern.re).test(v.trim())) return `${f.label}: ${f.pattern.message}`;
      if (f.kind === 'url') {
        let ok = false;
        try {
          ok = (f.schemes ?? ['http', 'https']).includes(new URL(v).protocol.replace(/:$/, ''));
        } catch {
          ok = false;
        }
        if (!ok) return `${f.label} must be a ${(f.schemes ?? ['http', 'https']).join(':// or ')}:// URL`;
      }
    }
  }
  return null;
}

/** Nested secrets of HTTP monitors (beyond basicAuth and headers, which the API already masks). */
export const HTTP_SECRET_PATHS: Array<[string, string]> = [
  ['mtls', 'key'],
  ['mtls', 'passphrase'],
  ['proxy', 'password'],
  ['oauth2', 'clientSecret'],
];
