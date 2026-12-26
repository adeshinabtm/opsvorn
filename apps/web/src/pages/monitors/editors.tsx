import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, Eye, EyeOff, Info, Lock, Plus, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { isTelemetryMonitorType } from '@shared/monitorquery';
import { fieldVisible, isProtocolType, PROTOCOL_SPECS, protocolDefaults, validateProtocolConfig, type FieldSpec, type ProtocolSpec } from '@shared/protocols';
import { DNS_RECORD_TYPES, PROTOCOL_TYPES, type ProtocolType } from '@shared/types';
import type { Assertion, AssertionOperator, AssertionSource, MonitorType } from '../../lib/types';
import { Field, FormGrid, Input, inputClass, KeyValueEditor, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Button } from '../../components/ui';
import { buildTelemetryConfig, draftFromConfig, telemetryIssues } from './query/model';
import { buildApiConfig, validateApiConfig } from './editors-api';
import { buildBrowserConfig, validateBrowserConfig } from './editors-browser';
import { buildMobileConfig, validateMobileConfig } from './editors-mobile';

export type Cfg = Record<string, unknown>;

export const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
export const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export const DEFAULT_CONFIGS: Record<MonitorType, Cfg> = {
  http: { url: '', method: 'GET', expectedStatus: '200-299', followRedirects: true },
  tcp: { host: '', port: 443 },
  dns: { hostname: '', recordType: 'A' },
  ping: { host: '', count: 3, maxPacketLossPercent: 0 },
  tls: { host: '', port: 443, minDaysRemaining: 14 },
  heartbeat: { graceSeconds: 60 },
  api: {
    variables: {},
    steps: [{ name: 'Request 1', method: 'GET', url: '', assertions: [{ source: 'status', operator: 'eq', target: '200' }] }],
  },
  browser: {
    steps: [
      { action: 'goto', value: '' },
      { action: 'assert_visible', selector: 'body' },
    ],
    screenshot: 'on_failure',
  },
  mobile: { platform: 'android', server: { url: '' }, steps: [], screenshot: 'on_failure', stepScreenshots: true },
  ...(Object.fromEntries(PROTOCOL_TYPES.map((t) => [t, protocolDefaults(t)])) as Record<ProtocolType, Cfg>),
  metric: draftFromConfig('metric'),
  log: draftFromConfig('log'),
  apm: draftFromConfig('apm'),
  event: draftFromConfig('event'),
  error_tracking: draftFromConfig('error_tracking'),
  composite: draftFromConfig('composite'),
  plugin: { pluginId: '', checkType: '' },
};

// ------------------------------------------------------------------ helpers

export function IconBtn({ label, onClick, disabled, children, danger }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode; danger?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors disabled:cursor-not-allowed disabled:opacity-30 [&_svg]:size-3.5',
        danger ? 'hover:bg-rose-500/10 hover:text-rose-300' : 'hover:bg-zinc-800 hover:text-zinc-200',
      )}
    >
      {children}
    </button>
  );
}

export function AddButton({ onClick, children, disabled }: { onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="inline-flex w-fit cursor-pointer items-center gap-1 rounded px-1 text-xs font-medium text-accent-300 hover:text-accent-200 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <Plus className="size-3.5" />
      {children}
    </button>
  );
}

export function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

// ------------------------------------------------------------------ assertions

const SOURCES: Array<{ value: AssertionSource; label: string }> = [
  { value: 'status', label: 'Status code' },
  { value: 'latency', label: 'Response time' },
  { value: 'header', label: 'Header' },
  { value: 'body', label: 'Body' },
  { value: 'json', label: 'JSON body' },
];

const OPERATORS: Array<{ value: AssertionOperator; label: string }> = [
  { value: 'eq', label: 'equals' },
  { value: 'neq', label: 'not equals' },
  { value: 'lt', label: 'less than' },
  { value: 'lte', label: 'at most' },
  { value: 'gt', label: 'greater than' },
  { value: 'gte', label: 'at least' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'does not contain' },
  { value: 'matches', label: 'matches regex' },
  { value: 'exists', label: 'exists' },
  { value: 'not_exists', label: 'does not exist' },
];

const NUMERIC_OPS: AssertionOperator[] = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'];

function defaultAssertion(source: AssertionSource): Assertion {
  switch (source) {
    case 'status':
      return { source, operator: 'eq', target: '200' };
    case 'latency':
      return { source, operator: 'lt', target: '1000' };
    case 'header':
      return { source, property: 'content-type', operator: 'contains', target: 'json' };
    case 'json':
      return { source, property: '$.status', operator: 'eq', target: 'ok' };
    default:
      return { source, operator: 'contains', target: '' };
  }
}

export function AssertionBuilder({
  value,
  onChange,
  sources = SOURCES,
  pathPlaceholder = '$.data.id',
  newAssertion,
}: {
  value: Assertion[];
  onChange: (v: Assertion[]) => void;
  /** Sources offered (protocol checks assert on their JSON result and the latency only). */
  sources?: Array<{ value: AssertionSource; label: string }>;
  pathPlaceholder?: string;
  newAssertion?: () => Assertion;
}) {
  const update = (i: number, patch: Partial<Assertion>) => onChange(value.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  return (
    <div className="flex flex-col gap-1.5">
      {value.map((a, i) => {
        const needsProperty = a.source === 'header' || a.source === 'json';
        const needsTarget = a.operator !== 'exists' && a.operator !== 'not_exists';
        const ops = a.source === 'status' || a.source === 'latency' ? OPERATORS.filter((o) => NUMERIC_OPS.includes(o.value) || o.value === 'matches') : OPERATORS;
        return (
          <div key={i} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-1.5 sm:flex-nowrap">
            <Select
              inputSize="sm"
              className="w-[130px] shrink-0"
              aria-label="Assertion source"
              value={a.source}
              options={sources.some((s) => s.value === a.source) ? sources : [...sources, SOURCES.find((s) => s.value === a.source) ?? { value: a.source, label: a.source }]}
              onChange={(e) => update(i, defaultAssertion(e.target.value as AssertionSource))}
            />
            {needsProperty && (
              <Input
                inputSize="sm"
                mono
                className="min-w-0 flex-1"
                aria-label={a.source === 'header' ? 'Header name' : 'JSONPath'}
                placeholder={a.source === 'header' ? 'content-type' : pathPlaceholder}
                value={str(a.property)}
                onChange={(e) => update(i, { property: e.target.value })}
              />
            )}
            <Select
              inputSize="sm"
              className="w-[140px] shrink-0"
              aria-label="Operator"
              value={a.operator}
              options={ops}
              onChange={(e) => update(i, { operator: e.target.value as AssertionOperator })}
            />
            {needsTarget && (
              <Input
                inputSize="sm"
                mono
                className="min-w-0 flex-1"
                aria-label="Expected value"
                placeholder={a.source === 'latency' ? 'ms' : 'value'}
                value={str(a.target)}
                onChange={(e) => update(i, { target: e.target.value })}
              />
            )}
            {!needsTarget && !needsProperty && <div className="flex-1" />}
            <IconBtn label="Remove assertion" danger onClick={() => onChange(value.filter((_, j) => j !== i))}>
              <X />
            </IconBtn>
          </div>
        );
      })}
      <AddButton onClick={() => onChange([...value, newAssertion ? newAssertion() : defaultAssertion(value.length ? 'json' : 'status')])}>Add assertion</AddButton>
    </div>
  );
}

// ------------------------------------------------------------------ simple types

interface EditorProps {
  config: Cfg;
  onChange: (c: Cfg) => void;
}

type HttpAuthMode = 'none' | 'basic' | 'oauth2';
interface OAuth2State {
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  audience?: string;
  authStyle?: 'body' | 'basic';
}
interface MtlsState {
  cert?: string;
  key?: string;
  ca?: string;
  passphrase?: string;
}
interface ProxyState {
  url?: string;
  username?: string;
  password?: string;
}

const BODY_ENCODINGS = [
  { value: '', label: 'Auto (JSON or text)' },
  { value: 'json', label: 'JSON' },
  { value: 'form', label: 'Form (urlencoded)' },
  { value: 'xml', label: 'XML' },
  { value: 'text', label: 'Plain text' },
];

/** The editor's auth tab: kept in `__auth` (dropped on save) so switching tabs doesn't lose what was typed. */
function httpAuthMode(c: Cfg): HttpAuthMode {
  if (c.__auth === 'none' || c.__auth === 'basic' || c.__auth === 'oauth2') return c.__auth;
  if ((c.oauth2 as OAuth2State | undefined)?.tokenUrl) return 'oauth2';
  if ((c.basicAuth as { username?: string } | undefined)?.username) return 'basic';
  return 'none';
}
const mtlsEnabled = (c: Cfg) => (typeof c.__mtls === 'boolean' ? c.__mtls : Boolean((c.mtls as MtlsState | undefined)?.cert || (c.mtls as MtlsState | undefined)?.key));

export function HttpEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  const method = str(config.method) || 'GET';
  const auth = (config.basicAuth as { username?: string; password?: string } | undefined) ?? {};
  const oauth = (config.oauth2 as OAuth2State | undefined) ?? {};
  const mtls = (config.mtls as MtlsState | undefined) ?? {};
  const proxy = (config.proxy as ProxyState | undefined) ?? {};
  const assertions = (config.assertions as Assertion[] | undefined) ?? [];
  const headers = (config.headers as Record<string, string> | undefined) ?? {};
  const authMode = httpAuthMode(config);
  const mtlsOn = mtlsEnabled(config);
  const follow = config.followRedirects !== false;
  const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(
      auth.username ||
        oauth.tokenUrl ||
        Object.keys(headers).length ||
        config.body ||
        config.ignoreTls ||
        proxy.url ||
        mtls.cert ||
        config.maxRedirects !== undefined ||
        config.followRedirects === false,
    ),
  );
  const setOauth = (p: Partial<OAuth2State>) => set({ oauth2: { ...oauth, ...p } });
  const setMtls = (p: Partial<MtlsState>) => set({ mtls: { ...mtls, ...p } });
  const setProxy = (p: Partial<ProxyState>) => set({ proxy: { ...proxy, ...p } });
  return (
    <div className="flex flex-col gap-4">
      <Field label="URL" required>
        <div className="flex gap-2">
          <Select className="w-28 shrink-0" aria-label="Method" value={method} options={HTTP_METHODS.map((m) => ({ value: m, label: m }))} onChange={(e) => set({ method: e.target.value })} />
          <Input
            className="flex-1"
            mono
            name="url"
            value={str(config.url)}
            placeholder="https://api.example.com/health"
            onChange={(e) => set({ url: e.target.value.trim() })}
            data-autofocus
          />
        </div>
      </Field>
      <FormGrid>
        <Field label="Accepted status codes" hint={'Ranges and lists, e.g. "200-299" or "200,301-302"'}>
          <Input mono value={str(config.expectedStatus)} placeholder="200-299" onChange={(e) => set({ expectedStatus: e.target.value })} />
        </Field>
        <Field label="Keyword" hint={config.keywordInvert ? 'Fails if the body contains this text' : 'Body must contain this text'}>
          <Input value={str(config.keyword)} placeholder="Optional" onChange={(e) => set({ keyword: e.target.value })} />
        </Field>
      </FormGrid>
      {Boolean(str(config.keyword)) && (
        <Toggle size="sm" checked={Boolean(config.keywordInvert)} onChange={(v) => set({ keywordInvert: v })} label="Invert keyword" description="Treat the check as failed when the keyword is present" />
      )}
      <Field label="Assertions" hint="Every assertion must pass. JSON body assertions take a path such as $.data.items[0].status. Combine with the status code and keyword checks above.">
        <AssertionBuilder value={assertions} onChange={(a) => set({ assertions: a })} />
      </Field>
      <button
        type="button"
        aria-expanded={showAdvanced}
        className="flex w-fit cursor-pointer items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-200"
        onClick={() => setShowAdvanced((s) => !s)}
      >
        {showAdvanced ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        Headers, body, authentication, TLS and proxy
      </button>
      {showAdvanced && (
        <div className="flex flex-col gap-5 border-l border-zinc-800 pl-4" data-testid="http-advanced">
          <Field label="Request headers">
            <KeyValueEditor value={headers} onChange={(h) => set({ headers: h })} keyPlaceholder="Header" valuePlaceholder="Value" addLabel="Add header" />
          </Field>
          {hasBody && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field label="Request body" className="sm:col-span-2">
                <Textarea mono rows={4} value={str(config.body)} placeholder='{"ping": true}' onChange={(e) => set({ body: e.target.value })} />
              </Field>
              <Field label="Body encoding" hint="Sets Content-Type unless a header does. Form encodes a JSON object as key=value pairs.">
                <Select value={str(config.bodyEncoding)} options={BODY_ENCODINGS} onChange={(e) => set({ bodyEncoding: e.target.value })} />
              </Field>
            </div>
          )}
          <Field label="Authentication">
            <div className="flex flex-col gap-3">
              <SegmentedControl
                size="sm"
                className="w-fit"
                value={authMode}
                onChange={(m) => set({ __auth: m })}
                options={[
                  { value: 'none', label: 'None' },
                  { value: 'basic', label: 'Basic' },
                  { value: 'oauth2', label: 'OAuth2 client credentials' },
                ]}
              />
              {authMode === 'basic' && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Input
                    placeholder="Username"
                    aria-label="Username"
                    autoComplete="off"
                    value={str(auth.username)}
                    onChange={(e) => set({ basicAuth: { username: e.target.value, password: str(auth.password) } })}
                  />
                  <SecretInput aria-label="Password" placeholder="Password" value={str(auth.password)} onChange={(p) => set({ basicAuth: { username: str(auth.username), password: p } })} />
                </div>
              )}
              {authMode === 'oauth2' && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-6" data-testid="oauth2">
                  <Field label="Token URL" required className="sm:col-span-6">
                    <Input mono value={str(oauth.tokenUrl)} placeholder="https://auth.example.com/oauth/token" onChange={(e) => setOauth({ tokenUrl: e.target.value.trim() })} />
                  </Field>
                  <Field label="Client ID" required className="sm:col-span-3">
                    <Input mono autoComplete="off" value={str(oauth.clientId)} onChange={(e) => setOauth({ clientId: e.target.value.trim() })} />
                  </Field>
                  <Field label="Client secret" required className="sm:col-span-3">
                    <SecretInput value={str(oauth.clientSecret)} onChange={(v) => setOauth({ clientSecret: v })} />
                  </Field>
                  <Field label="Scope" hint="Space-separated" className="sm:col-span-3">
                    <Input mono value={str(oauth.scope)} placeholder="optional" onChange={(e) => setOauth({ scope: e.target.value })} />
                  </Field>
                  <Field label="Audience" hint="Auth0, Okta and similar" className="sm:col-span-3">
                    <Input mono value={str(oauth.audience)} placeholder="optional" onChange={(e) => setOauth({ audience: e.target.value })} />
                  </Field>
                  <Field label="Send client credentials" className="sm:col-span-6">
                    <SegmentedControl
                      size="sm"
                      className="w-fit"
                      value={oauth.authStyle ?? 'body'}
                      onChange={(v) => setOauth({ authStyle: v })}
                      options={[
                        { value: 'body', label: 'In the request body' },
                        { value: 'basic', label: 'As a Basic auth header' },
                      ]}
                    />
                  </Field>
                  <p className="text-xs leading-relaxed text-zinc-500 sm:col-span-6">
                    Opsvorn requests a token with the client credentials grant, caches it until it expires and sends it as <code className="font-mono">Authorization: Bearer</code>.
                  </p>
                </div>
              )}
            </div>
          </Field>
          <div className="flex flex-col gap-3">
            <Toggle size="sm" checked={mtlsOn} onChange={(v) => set({ __mtls: v })} label="Client certificate (mutual TLS)" description="Present a certificate in the TLS handshake" />
            {mtlsOn && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="mtls">
                <Field label="Certificate (PEM)" required className="sm:col-span-2">
                  <Textarea mono rows={4} value={str(mtls.cert)} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => setMtls({ cert: e.target.value })} spellCheck={false} />
                </Field>
                <SecretPemField label="Private key (PEM)" required className="sm:col-span-2" value={str(mtls.key)} placeholder="-----BEGIN PRIVATE KEY-----" onChange={(v) => setMtls({ key: v })} />
                <Field label="Key passphrase" hint="Only for encrypted keys">
                  <SecretInput value={str(mtls.passphrase)} placeholder="optional" onChange={(v) => setMtls({ passphrase: v })} />
                </Field>
                <Field label="Extra trusted CA (PEM)" hint="Trusted in addition to the system roots, for private PKI" className="sm:col-span-2">
                  <Textarea mono rows={2} value={str(mtls.ca)} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => setMtls({ ca: e.target.value })} spellCheck={false} />
                </Field>
              </div>
            )}
          </div>
          <Field label="Proxy" hint="http:// and https:// proxies use CONNECT for HTTPS targets; socks5:// tunnels both. Leave empty to connect directly.">
            <div className="flex flex-col gap-2">
              <Input mono aria-label="Proxy URL" value={str(proxy.url)} placeholder="http://proxy.internal:3128" onChange={(e) => setProxy({ url: e.target.value.trim() })} />
              {Boolean(proxy.url) && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Input aria-label="Proxy username" autoComplete="off" value={str(proxy.username)} placeholder="Proxy username (optional)" onChange={(e) => setProxy({ username: e.target.value })} />
                  <SecretInput aria-label="Proxy password" value={str(proxy.password)} placeholder="Proxy password" onChange={(v) => setProxy({ password: v })} />
                </div>
              )}
            </div>
          </Field>
          <div className="flex flex-wrap items-start gap-x-10 gap-y-3">
            <div className="flex items-start gap-3">
              <Toggle
                size="sm"
                checked={follow}
                onChange={(v) => set({ followRedirects: v })}
                label="Follow redirects"
                description={follow ? 'Credentials are dropped on cross-origin hops' : 'A 3xx response is the result'}
              />
              {follow && (
                <label className="shrink-0">
                  <span className="sr-only">Max redirects</span>
                  <NumberInput inputSize="sm" className="w-24" value={numOrNull(config.maxRedirects)} min={0} max={20} placeholder="10" suffix="max" onChange={(v) => set({ maxRedirects: v })} />
                </label>
              )}
            </div>
            <Toggle size="sm" checked={Boolean(config.ignoreTls)} onChange={(v) => set({ ignoreTls: v })} label="Ignore TLS errors" description="Accept self-signed or expired certificates" />
          </div>
        </div>
      )}
    </div>
  );
}

export function TcpEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  return (
    <div className="flex flex-col gap-4">
      <FormGrid cols={3}>
        <Field label="Host" required className="sm:col-span-2">
          <Input mono value={str(config.host)} placeholder="db.internal or 10.0.0.12" onChange={(e) => set({ host: e.target.value.trim() })} data-autofocus />
        </Field>
        <Field label="Port" required>
          <NumberInput value={numOrNull(config.port)} min={1} max={65535} onChange={(v) => set({ port: v })} placeholder="5432" />
        </Field>
      </FormGrid>
      <Toggle size="sm" checked={Boolean(config.tls)} onChange={(v) => set({ tls: v })} label="Use TLS" description="Perform a TLS handshake after connecting" />
    </div>
  );
}

const DNS_TRANSPORT_OPTIONS = [
  { value: '', label: 'Automatic' },
  { value: 'udp', label: 'UDP' },
  { value: 'tcp', label: 'TCP' },
  { value: 'doh', label: 'DNS over HTTPS' },
];
const DNS_TRANSPORT_HINTS: Record<string, string> = {
  '': 'The system resolver; DNSSEC and record types it cannot query go over UDP',
  udp: 'Retries over TCP when the answer is truncated',
  tcp: 'One query per connection',
  doh: 'RFC 8484 POST to the resolver URL',
};
/** Types the OS resolver library can't query, so the check speaks DNS on the wire for them. */
const WIRE_ONLY_TYPES = new Set(['DS', 'DNSKEY', 'TLSA', 'HTTPS', 'SVCB', 'SSHFP', 'ANY']);

export function DnsEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  const transport = config.transport === 'system' ? '' : str(config.transport);
  const recordType = str(config.recordType) || 'A';
  const [hadPort] = useState(() => numOrNull(config.port) !== null);
  const wirePort = transport === 'udp' || transport === 'tcp' || (transport === '' && hadPort);
  return (
    <div className="flex flex-col gap-4">
      <FormGrid cols={3}>
        <Field label="Hostname" required className="sm:col-span-2" hint={recordType === 'PTR' ? 'An IP address is turned into its reverse name' : undefined}>
          <Input mono value={str(config.hostname)} placeholder="example.com" onChange={(e) => set({ hostname: e.target.value.trim() })} data-autofocus />
        </Field>
        <Field label="Record type" required hint={!transport && WIRE_ONLY_TYPES.has(recordType) ? 'Queried over UDP' : undefined}>
          <Select value={recordType} options={DNS_RECORD_TYPES.map((t) => ({ value: t, label: t }))} onChange={(e) => set({ recordType: e.target.value })} />
        </Field>
      </FormGrid>
      <Field label="Transport" hint={DNS_TRANSPORT_HINTS[transport]}>
        <SegmentedControl size="sm" className="w-fit" value={transport} options={DNS_TRANSPORT_OPTIONS} onChange={(v) => set({ transport: v })} />
      </Field>
      <FormGrid cols={3}>
        {transport === 'doh' ? (
          <Field label="Resolver URL" required className="sm:col-span-2" hint="e.g. https://cloudflare-dns.com/dns-query or https://dns.google/dns-query">
            <Input mono value={str(config.dohUrl)} placeholder="https://cloudflare-dns.com/dns-query" onChange={(e) => set({ dohUrl: e.target.value.trim() })} />
          </Field>
        ) : (
          <>
            <Field label="Resolver" hint="Comma-separated; empty uses the host's resolvers" className="sm:col-span-2">
              <Input mono value={str(config.resolver)} placeholder="1.1.1.1, 8.8.8.8" onChange={(e) => set({ resolver: e.target.value })} />
            </Field>
            {wirePort && (
              <Field label="Port" hint={transport === '' ? 'Ports other than 53 are queried over UDP' : undefined}>
                <NumberInput value={numOrNull(config.port)} min={1} max={65535} placeholder="53" onChange={(v) => set({ port: v })} />
              </Field>
            )}
          </>
        )}
        <Field label="Expected answer" hint="Comma-separated; every value must be present" className="sm:col-span-2 sm:col-start-1">
          <Input mono value={str(config.expected)} placeholder="93.184.216.34" onChange={(e) => set({ expected: e.target.value })} />
        </Field>
      </FormGrid>
      <Toggle size="sm" checked={Boolean(config.dnssec)} onChange={(v) => set({ dnssec: v })} label="Require DNSSEC" description="The resolver must validate the answer (AD flag)" />
    </div>
  );
}

export function PingEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  return (
    <FormGrid cols={3}>
      <Field label="Host" required>
        <Input mono value={str(config.host)} placeholder="8.8.8.8" onChange={(e) => set({ host: e.target.value.trim() })} data-autofocus />
      </Field>
      <Field label="Packets" hint="1–10 per check">
        <NumberInput value={numOrNull(config.count)} min={1} max={10} onChange={(v) => set({ count: v })} placeholder="3" />
      </Field>
      <Field label="Max packet loss" hint="Fails above this">
        <NumberInput value={numOrNull(config.maxPacketLossPercent)} min={0} max={100} suffix="%" onChange={(v) => set({ maxPacketLossPercent: v })} placeholder="0" />
      </Field>
    </FormGrid>
  );
}

export function TlsEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  return (
    <FormGrid cols={2}>
      <Field label="Host" required>
        <Input mono value={str(config.host)} placeholder="example.com" onChange={(e) => set({ host: e.target.value.trim() })} data-autofocus />
      </Field>
      <Field label="Port">
        <NumberInput value={numOrNull(config.port)} min={1} max={65535} onChange={(v) => set({ port: v })} placeholder="443" />
      </Field>
      <Field label="SNI server name" hint="Defaults to the host">
        <Input mono value={str(config.servername)} placeholder="Optional" onChange={(e) => set({ servername: e.target.value.trim() })} />
      </Field>
      <Field label="Alert when expiring within" hint="The monitor goes down below this many days">
        <NumberInput value={numOrNull(config.minDaysRemaining)} min={0} suffix="days" onChange={(v) => set({ minDaysRemaining: v })} placeholder="14" />
      </Field>
      <Field label="Extra CA certificates" hint="To trust a private CA" className="sm:col-span-2">
        <Textarea mono rows={2} spellCheck={false} value={str(config.ca)} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => set({ ca: e.target.value })} />
      </Field>
    </FormGrid>
  );
}

export function HeartbeatEditor({ config, onChange }: EditorProps) {
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs leading-relaxed text-zinc-400">
        Heartbeat monitors are passive: your cron jobs, workers or pipelines call a unique push URL. If no ping arrives within the expected interval plus the
        grace period, the monitor goes down. The URL is shown after you save.
      </p>
      <FormGrid>
        <Field label="Grace period" hint="Extra time allowed for late pings">
          <NumberInput value={numOrNull(config.graceSeconds)} min={0} suffix="sec" onChange={(v) => set({ graceSeconds: v })} placeholder="0" />
        </Field>
      </FormGrid>
    </div>
  );
}

// ------------------------------------------------------------------ protocol checks (driven by shared/protocols.ts)

/** Password input with a reveal toggle. */
export function SecretInput({ value, onChange, placeholder, id, disabled, 'aria-label': ariaLabel }: { value: string; onChange: (v: string) => void; placeholder?: string; id?: string; disabled?: boolean; 'aria-label'?: string }) {
  const [shown, setShown] = useState(false);
  return (
    <Input
      id={id}
      mono={shown}
      type={shown ? 'text' : 'password'}
      autoComplete="new-password"
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
      trailing={
        <button type="button" tabIndex={-1} aria-label={shown ? 'Hide value' : 'Show value'} className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={() => setShown((s) => !s)}>
          {shown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
      }
    />
  );
}

/** The API's placeholder for a secret the caller may not read. */
const REDACTED = '••••••••';

const PEM_ACRONYMS = new Set(['RSA', 'DSA', 'EC']);

/** "-----BEGIN RSA PRIVATE KEY-----" → "RSA private key". */
function pemLabel(pem: string): string {
  const kind = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pem)?.[1];
  if (!kind) return 'Private key';
  const words = kind
    .trim()
    .split(/\s+/)
    .map((w) => (w === 'OPENSSH' ? 'OpenSSH' : PEM_ACRONYMS.has(w) ? w : w.toLowerCase()));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** PEM private key input. A saved key stays out of sight until the user shows or replaces it. */
function SecretPemField({
  label,
  required,
  className,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  required?: boolean;
  className?: string;
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const redacted = value === REDACTED;
  const concealed = value !== '' && (!open || redacted);
  const aside =
    value !== '' && !redacted ? (
      <button
        type="button"
        className="flex cursor-pointer items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-200"
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
        {open ? 'Hide' : 'Show'}
      </button>
    ) : undefined;
  return (
    <Field label={label} required={required} className={className} htmlFor={concealed ? undefined : id} aside={aside}>
      {concealed ? (
        <div className={clsx(inputClass, 'flex h-8 items-center gap-2 pr-1 text-xs text-zinc-400')} data-testid="secret-pem">
          <Lock className="size-3.5 shrink-0 text-zinc-500" />
          <span className="min-w-0 flex-1 truncate">{redacted ? 'Saved key · hidden' : `${pemLabel(value)} · hidden`}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              onChange('');
              setOpen(true);
            }}
          >
            Replace
          </Button>
        </div>
      ) : (
        <Textarea
          id={id}
          mono
          rows={4}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          autoFocus={open && value === ''}
          onChange={(e) => {
            setOpen(true);
            onChange(e.target.value);
          }}
        />
      )}
    </Field>
  );
}

/** What the check does, shown above its fields. */
export function CheckHelp({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-2.5 rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2.5 text-xs leading-relaxed text-zinc-400" data-testid="check-help">
      <Info className="mt-0.5 size-3.5 shrink-0 text-accent-300" />
      <div>{children}</div>
    </div>
  );
}

const SPAN_CLASS = { 2: 'sm:col-span-2', 3: 'sm:col-span-3', 4: 'sm:col-span-4', 6: 'sm:col-span-6' } as const;
const FULL_ROW_KINDS: Array<FieldSpec['kind']> = ['textarea', 'keyvalue', 'assertions'];
const PROTOCOL_ASSERTION_SOURCES: Array<{ value: AssertionSource; label: string }> = [
  { value: 'json', label: 'Result field' },
  { value: 'latency', label: 'Response time' },
];

const isUnset = (f: FieldSpec, v: unknown) =>
  v === undefined || v === null || v === '' || v === f.default || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length);

const spanOf = (f: FieldSpec) => f.span ?? (FULL_ROW_KINDS.includes(f.kind) ? 6 : 3);

/** Which fields are toggles sharing a grid row with inputs (they get nudged down to line up with the inputs). */
function alignedToggles(fields: FieldSpec[]): Set<string> {
  const rowOf: number[] = [];
  let row = 0;
  let used = 0;
  for (const f of fields) {
    const s = spanOf(f);
    if (used + s > 6) {
      row++;
      used = 0;
    }
    rowOf.push(row);
    used += s;
  }
  const inputRows = new Set(rowOf.filter((_, i) => fields[i]!.kind !== 'boolean'));
  return new Set(fields.filter((f, i) => f.kind === 'boolean' && inputRows.has(rowOf[i]!)).map((f) => f.key));
}

function ProtocolField({ spec, field: f, config, onSet, align }: { spec: ProtocolSpec; field: FieldSpec; config: Cfg; onSet: (key: string, value: unknown) => void; align: boolean }) {
  const id = useId();
  const v = config[f.key];
  const span = SPAN_CLASS[spanOf(f)];
  const field = (child: ReactNode) => (
    <Field label={f.label} htmlFor={id} required={f.required} hint={f.hint} className={span}>
      {child}
    </Field>
  );
  switch (f.kind) {
    case 'port':
      return field(
        <NumberInput id={id} value={numOrNull(v)} min={f.min ?? 1} max={f.max ?? 65535} placeholder={spec.defaultPort ? String(spec.defaultPort(config)) : f.placeholder} onChange={(n) => onSet(f.key, n)} />,
      );
    case 'number':
      return field(<NumberInput id={id} value={numOrNull(v)} min={f.min} max={f.max} suffix={f.suffix} placeholder={f.placeholder ?? (f.default !== undefined ? String(f.default) : undefined)} onChange={(n) => onSet(f.key, n)} />);
    case 'boolean':
      return (
        <div className={clsx(span, align && 'sm:pt-7')}>
          <Toggle size="sm" checked={typeof v === 'boolean' ? v : f.default === true} onChange={(b) => onSet(f.key, b)} label={f.label} description={f.hint} />
        </div>
      );
    case 'select':
      return field(<Select id={id} value={str(v) || str(f.default)} options={f.options ?? []} onChange={(e) => onSet(f.key, e.target.value)} />);
    case 'secret':
      return field(<SecretInput id={id} value={str(v)} placeholder={f.placeholder} onChange={(s) => onSet(f.key, s)} />);
    case 'textarea':
      return field(<Textarea id={id} mono rows={3} value={str(v)} placeholder={f.placeholder} onChange={(e) => onSet(f.key, e.target.value)} />);
    case 'keyvalue':
      return field(
        <KeyValueEditor value={(v as Record<string, string> | undefined) ?? {}} onChange={(kv) => onSet(f.key, kv)} keyPlaceholder="Name" valuePlaceholder="Value" addLabel={`Add ${f.label.toLowerCase().replace(/s$/, '')}`} />,
      );
    case 'assertions': {
      const first = spec.resultKeys[0] ?? 'value';
      return field(
        <AssertionBuilder
          value={(v as Assertion[] | undefined) ?? []}
          onChange={(a) => onSet(f.key, a)}
          sources={PROTOCOL_ASSERTION_SOURCES}
          pathPlaceholder={`$.${first}`}
          newAssertion={() => ({ source: 'json', property: `$.${first}`, operator: 'exists' })}
        />,
      );
    }
    default:
      return field(
        <Input
          id={id}
          mono
          value={str(v)}
          placeholder={f.placeholder}
          onChange={(e) => onSet(f.key, f.kind === 'host' || f.kind === 'url' ? e.target.value.trim() : e.target.value)}
        />,
      );
  }
}

/** Generic editor for the protocol checks: fields, layout, defaults and help come from the type's spec. */
export function ProtocolEditor({ type, config, onChange }: EditorProps & { type: ProtocolType }) {
  const spec = PROTOCOL_SPECS[type];
  const onSet = (key: string, value: unknown) => onChange({ ...config, [key]: value });
  const visible = spec.fields.filter((f) => fieldVisible(f, config));
  const main = visible.filter((f) => !f.advanced);
  const advanced = visible.filter((f) => f.advanced);
  const changed = advanced.filter((f) => !isUnset(f, config[f.key])).length;
  const [open, setOpen] = useState(changed > 0);
  const grid = (fields: FieldSpec[]) => {
    const aligned = alignedToggles(fields);
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-6">
        {fields.map((f) => (
          <ProtocolField key={f.key} spec={spec} field={f} config={config} onSet={onSet} align={aligned.has(f.key)} />
        ))}
      </div>
    );
  };
  return (
    <div className="flex flex-col gap-4" data-testid={`protocol-editor-${type}`}>
      <CheckHelp>{spec.help}</CheckHelp>
      {grid(main)}
      {advanced.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={open}
            className="flex w-fit cursor-pointer items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-200"
            onClick={() => setOpen((s) => !s)}
          >
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            {advancedSummary(advanced)}
            {changed > 0 && <span className="ml-1 rounded bg-accent-500/15 px-1.5 text-[10px] font-medium text-accent-200">{changed} set</span>}
          </button>
          {open && <div className="border-l border-zinc-800 pl-4">{grid(advanced)}</div>}
        </>
      )}
    </div>
  );
}

/** "Credentials, TLS and assertions" from the advanced fields present. */
function advancedSummary(fields: FieldSpec[]): string {
  const keys = new Set(fields.map((f) => f.key));
  const parts: string[] = [];
  if (keys.has('username') || keys.has('password') || keys.has('sasl')) parts.push('credentials');
  if (keys.has('tls') || keys.has('ssl') || keys.has('ignoreTls') || keys.has('minDaysRemaining')) parts.push('TLS');
  if (fields.some((f) => !['username', 'password', 'sasl', 'tls', 'ssl', 'ignoreTls', 'minDaysRemaining', 'assertions'].includes(f.key))) parts.push('options');
  if (keys.has('assertions')) parts.push('assertions');
  if (!parts.length) return 'Advanced';
  const text = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export { ApiEditor } from './editors-api';
export { BROWSER_ACTION_META, BrowserEditor } from './editors-browser';
export { MobileEditor } from './editors-mobile';

// ------------------------------------------------------------------ validation + cleanup

function prune(v: unknown, keepEmpty = false): unknown {
  if (Array.isArray(v)) return v.map((x) => prune(x));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k.startsWith('__')) continue;
      if (!keepEmpty && (x === '' || x === null || x === undefined)) continue;
      out[k] = k === 'headers' || k === 'variables' ? x : prune(x);
    }
    return out;
  }
  return v;
}

/** Converts editor state into the config payload the server expects. */
export function buildConfig(type: MonitorType, raw: Cfg): Cfg {
  if (isTelemetryMonitorType(type)) return buildTelemetryConfig(type, raw);
  const c = prune(raw) as Cfg;
  if (isProtocolType(type)) return buildProtocolConfig(type, raw);
  if (type === 'http') {
    const mode = httpAuthMode(raw);
    const auth = c.basicAuth as { username?: string; password?: string } | undefined;
    if (mode !== 'basic' || !auth?.username) delete c.basicAuth;
    else c.basicAuth = { username: auth.username, password: auth.password ?? '' };
    const oauth = c.oauth2 as OAuth2State | undefined;
    // Kept even when empty in OAuth2 mode so validation can point at the missing fields.
    if (mode !== 'oauth2') delete c.oauth2;
    else c.oauth2 = { ...oauth, clientSecret: oauth?.clientSecret ?? '' };
    if (!mtlsEnabled(raw)) delete c.mtls;
    else c.mtls = { cert: '', key: '', ...(c.mtls as MtlsState | undefined) };
    const proxy = c.proxy as ProxyState | undefined;
    if (!proxy?.url) delete c.proxy;
    if (c.followRedirects === false) delete c.maxRedirects;
    if (!c.keyword) delete c.keywordInvert;
    if (['GET', 'HEAD', 'OPTIONS'].includes(str(c.method))) delete c.body;
    if (!c.body) delete c.bodyEncoding;
  }
  if (type === 'dns') {
    if (c.transport !== 'doh') delete c.dohUrl;
    else {
      delete c.resolver;
      delete c.port;
    }
    if (!c.dnssec) delete c.dnssec;
  }
  if (type === 'api') return buildApiConfig(c);
  if (type === 'browser') return buildBrowserConfig(c, raw);
  if (type === 'mobile') return buildMobileConfig(c, raw);
  return c;
}

/** Protocol config with only the visible, non-empty fields of the type's spec. */
function buildProtocolConfig(type: ProtocolType, raw: Cfg): Cfg {
  const out: Cfg = {};
  for (const f of PROTOCOL_SPECS[type].fields) {
    if (!fieldVisible(f, raw)) continue;
    const v = raw[f.key];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    if (f.kind === 'keyvalue') {
      if (v && typeof v === 'object' && Object.keys(v).length) out[f.key] = v;
    } else if (f.kind === 'assertions') out[f.key] = prune(v);
    else out[f.key] = typeof v === 'string' && (f.kind === 'host' || f.kind === 'url') ? v.trim() : v;
  }
  return out;
}

const MASKED = '••••••••';
const isPem = (v: string) => v === MASKED || /-----BEGIN [A-Z0-9 ]+-----/.test(v);

export function validateConfig(type: MonitorType, c: Cfg): string | null {
  if (isTelemetryMonitorType(type)) return telemetryIssues(type, draftFromConfig(type, c))[0]?.message ?? null;
  if (isProtocolType(type)) return validateProtocolConfig(type, c);
  switch (type) {
    case 'http': {
      if (!str(c.url)) return 'Enter the URL to check';
      if (!/^https?:\/\/.+/i.test(str(c.url))) return 'The URL must start with http:// or https://';
      const oauth = c.oauth2 as OAuth2State | undefined;
      if (oauth) {
        if (!oauth.tokenUrl) return 'Enter the OAuth2 token URL';
        if (!/^https?:\/\/.+/i.test(oauth.tokenUrl)) return 'The OAuth2 token URL must start with http:// or https://';
        if (!oauth.clientId) return 'Enter the OAuth2 client ID';
        if (!oauth.clientSecret) return 'Enter the OAuth2 client secret';
      }
      const mtls = c.mtls as MtlsState | undefined;
      if (mtls) {
        if (!isPem(str(mtls.cert))) return 'Paste the client certificate in PEM form (-----BEGIN CERTIFICATE-----)';
        if (!isPem(str(mtls.key))) return 'Paste the private key in PEM form (-----BEGIN PRIVATE KEY-----)';
        if (mtls.ca && !isPem(mtls.ca)) return 'The extra trusted CA must be PEM (-----BEGIN CERTIFICATE-----)';
      }
      const proxy = c.proxy as ProxyState | undefined;
      if (proxy?.url && !/^(https?|socks5h?):\/\/[^/]/i.test(proxy.url)) return 'The proxy URL must start with http://, https://, socks5:// or socks5h://';
      return null;
    }
    case 'tcp':
      if (!str(c.host)) return 'Enter a host';
      if (!c.port) return 'Enter a port';
      return null;
    case 'dns':
      if (!str(c.hostname)) return 'Enter a hostname to resolve';
      if (c.transport === 'doh') {
        if (!str(c.dohUrl)) return 'Enter the DNS-over-HTTPS resolver URL';
        if (!/^https?:\/\/.+/i.test(str(c.dohUrl))) return 'The resolver URL must start with https://';
      }
      return null;
    case 'ping':
    case 'tls':
      return str(c.host) ? null : 'Enter a host';
    case 'api':
      return validateApiConfig(c);
    case 'browser':
      return validateBrowserConfig(c);
    case 'mobile':
      return validateMobileConfig(c);
    case 'plugin':
      if (!str(c.pluginId) || !str(c.checkType)) return 'Choose a plugin check type';
      return null;
    default:
      return null;
  }
}
