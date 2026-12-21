// Multistep API test editor: HTTP requests chained with variables, network checks (TCP, DNS, TLS,
// ping), waits and subtests, with assertions, extraction, authentication (basic, digest, bearer,
// OAuth 2.0, mutual TLS) and retries.
import {
  PROTOCOL_ASSERTION_SOURCES,
  PROTOCOL_EXTRACTION_SOURCES,
  PROTOCOL_FIELDS,
  PROTOCOL_LABELS,
  PROTOCOL_STEP_TYPES,
  TEMPLATE_HELPERS,
  TIMING_PHASES,
  protocolCheckIssues,
  protocolTarget,
  type ApiAssertion,
  type ApiAssertionSource,
  type ApiAuth,
  type ApiAuthType,
  type ApiBodyType,
  type ApiStep,
  type ApiStepKind,
  type Extraction,
  type ExtractionSource,
  type ProtocolCheckValue,
  type ProtocolField,
  type ProtocolStepType,
} from '@shared/synthetics';
import type { AssertionOperator } from '@shared/types';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Braces, ChevronDown, ChevronRight, Combine, Copy, EllipsisVertical, KeyRound, Network, Send, Timer, Trash2, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Popover } from '../../components/overlay';
import { useSyntheticsOverview, useVariables } from '../synthetics/api';
import { AddButton, HTTP_METHODS, IconBtn, move, str, type Cfg } from './editors';

interface EditorProps {
  config: Cfg;
  onChange: (c: Cfg) => void;
}

/** Editor state of one step: `__key` keeps React state with the step when steps move. */
export type ApiStepState = ApiStep & { __key?: string; __open?: boolean };

let keySeq = 0;
export const newKey = () => `s${++keySeq}`;
export const rowKey = (x: { __key?: string }, i: number) => x.__key ?? `i${i}`;
/** Gives every item a stable key before the list is reordered. */
export function keyed<T extends { __key?: string }>(list: T[]): T[] {
  return list.some((x) => !x.__key) ? list.map((x) => (x.__key ? x : { ...x, __key: newKey() })) : list;
}

const BODYLESS = ['GET', 'HEAD', 'OPTIONS'];

// ------------------------------------------------------------------ assertions

const API_SOURCES: Array<{ value: ApiAssertionSource; label: string }> = [
  { value: 'status', label: 'Status code' },
  { value: 'latency', label: 'Response time' },
  { value: 'header', label: 'Header' },
  { value: 'body', label: 'Body' },
  { value: 'json', label: 'JSON body' },
  { value: 'json_schema', label: 'JSON schema' },
  { value: 'body_size', label: 'Body size' },
  { value: 'timing', label: 'Timing phase' },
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
const NUMERIC_SOURCES: ApiAssertionSource[] = ['status', 'latency', 'body_size', 'timing'];

const TIMING_LABELS: Record<(typeof TIMING_PHASES)[number], string> = {
  dns: 'DNS lookup',
  connect: 'TCP connect',
  tls: 'TLS handshake',
  ttfb: 'Time to first byte',
  download: 'Download',
  total: 'Total',
};

const SCHEMA_EXAMPLE = '{\n  "type": "object",\n  "required": ["id", "status"],\n  "properties": { "id": { "type": "string" } }\n}';

// Network steps assert on the check's result document: { status, message, latencyMs, ...details }.
const PROTOCOL_SOURCE_LABELS: Record<(typeof PROTOCOL_ASSERTION_SOURCES)[number], string> = {
  latency: 'Latency',
  json: 'Result field',
  body: 'Result text',
  json_schema: 'Result schema',
};
const PROTOCOL_SOURCES = PROTOCOL_ASSERTION_SOURCES.map((value) => ({ value, label: PROTOCOL_SOURCE_LABELS[value] }));

/** The most useful result field of each network check: default assertion and extraction path. */
const PROTOCOL_RESULT: Record<ProtocolStepType, { assertion: ApiAssertion; extract: string; fields: string }> = {
  tcp: { assertion: { source: 'json', property: '$.status', operator: 'eq', target: 'up' }, extract: '$.latencyMs', fields: '' },
  dns: { assertion: { source: 'json', property: '$.records', operator: 'contains', target: '' }, extract: '$.records[0]', fields: 'records' },
  tls: {
    assertion: { source: 'json', property: '$.cert.daysRemaining', operator: 'gte', target: '30' },
    extract: '$.cert.validTo',
    fields: 'cert.daysRemaining, cert.validTo, cert.issuer, cert.subject, cert.authorized',
  },
  ping: { assertion: { source: 'json', property: '$.packetLoss', operator: 'lte', target: '0' }, extract: '$.packetLoss', fields: 'packetLoss' },
};

const PROTOCOL_SCHEMA_EXAMPLE = '{\n  "type": "object",\n  "required": ["status", "latencyMs"],\n  "properties": { "status": { "const": "up" } }\n}';

function defaultAssertion(source: ApiAssertionSource, protocol?: ProtocolStepType): ApiAssertion {
  if (protocol && source === 'json') return { ...PROTOCOL_RESULT[protocol].assertion };
  if (protocol && source === 'latency') return { source, operator: 'lt', target: '500' };
  if (protocol && source === 'json_schema') return { source, operator: 'eq', target: PROTOCOL_SCHEMA_EXAMPLE };
  switch (source) {
    case 'status':
      return { source, operator: 'eq', target: '200' };
    case 'latency':
      return { source, operator: 'lt', target: '1000' };
    case 'header':
      return { source, property: 'content-type', operator: 'contains', target: 'json' };
    case 'json':
      return { source, property: '$.status', operator: 'eq', target: 'ok' };
    case 'json_schema':
      return { source, operator: 'eq', target: SCHEMA_EXAMPLE };
    case 'body_size':
      return { source, operator: 'lt', target: '100000' };
    case 'timing':
      return { source, property: 'ttfb', operator: 'lt', target: '500' };
    default:
      return { source, operator: 'contains', target: '' };
  }
}

const targetHint = (a: ApiAssertion) =>
  a.source === 'latency' || a.source === 'timing' ? 'ms' : a.source === 'body_size' ? 'bytes' : a.source === 'status' ? '200' : 'value or {{ VARIABLE }}';

export function ApiAssertionBuilder({
  value,
  onChange,
  protocol,
}: {
  value: ApiAssertion[];
  onChange: (v: ApiAssertion[]) => void;
  /** Assertions of a network step: on the check's latency and result. */
  protocol?: ProtocolStepType;
}) {
  const update = (i: number, patch: Partial<ApiAssertion>) => onChange(value.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  return (
    <div className="@container flex flex-col gap-1.5">
      {value.map((a, i) => {
        const schema = a.source === 'json_schema';
        const needsProperty = a.source === 'header' || a.source === 'json';
        const needsTarget = !schema && a.operator !== 'exists' && a.operator !== 'not_exists';
        const ops = NUMERIC_SOURCES.includes(a.source)
          ? OPERATORS.filter((o) => NUMERIC_OPS.includes(o.value) || (a.source === 'status' && o.value === 'matches'))
          : OPERATORS;
        return (
          <div key={i} className="flex flex-col gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-1.5">
            <div className="flex flex-wrap items-center gap-1.5 @xl:flex-nowrap">
              <Select
                inputSize="sm"
                className="min-w-[132px] flex-1 @xl:w-[132px] @xl:flex-none"
                aria-label="Assertion source"
                value={a.source}
                options={protocol ? PROTOCOL_SOURCES : API_SOURCES}
                onChange={(e) => update(i, defaultAssertion(e.target.value as ApiAssertionSource, protocol))}
              />
              {needsProperty && (
                <Input
                  inputSize="sm"
                  mono
                  className="min-w-0 flex-[2] @xl:flex-1"
                  aria-label={a.source === 'header' ? 'Header name' : 'JSONPath'}
                  placeholder={a.source === 'header' ? 'content-type' : protocol ? (PROTOCOL_RESULT[protocol].assertion.property ?? '$.status') : '$.data.id'}
                  value={str(a.property)}
                  onChange={(e) => update(i, { property: e.target.value })}
                />
              )}
              {a.source === 'timing' && (
                <Select
                  inputSize="sm"
                  className="min-w-0 flex-[2] @xl:w-40 @xl:flex-none"
                  aria-label="Timing phase"
                  value={str(a.property) || 'total'}
                  options={TIMING_PHASES.map((p) => ({ value: p, label: TIMING_LABELS[p] }))}
                  onChange={(e) => update(i, { property: e.target.value })}
                />
              )}
              <div aria-hidden className="basis-full @xl:hidden" />
              {schema ? (
                <Select
                  inputSize="sm"
                  className="w-[140px] shrink-0"
                  aria-label="Operator"
                  value={a.operator === 'neq' ? 'neq' : 'eq'}
                  options={[
                    { value: 'eq', label: 'is valid' },
                    { value: 'neq', label: 'is not valid' },
                  ]}
                  onChange={(e) => update(i, { operator: e.target.value as AssertionOperator })}
                />
              ) : (
                <Select
                  inputSize="sm"
                  className="w-[132px] shrink-0"
                  aria-label="Operator"
                  value={a.operator}
                  options={ops}
                  onChange={(e) => update(i, { operator: e.target.value as AssertionOperator })}
                />
              )}
              {needsTarget && (
                <Input
                  inputSize="sm"
                  mono
                  className="min-w-0 flex-1"
                  aria-label="Expected value"
                  placeholder={targetHint(a)}
                  value={str(a.target)}
                  onChange={(e) => update(i, { target: e.target.value })}
                />
              )}
              {!needsTarget && !needsProperty && <div className="flex-1" />}
              <IconBtn label="Remove assertion" danger onClick={() => onChange(value.filter((_, j) => j !== i))}>
                <X />
              </IconBtn>
            </div>
            {schema && (
              <Textarea
                mono
                rows={5}
                aria-label="JSON schema"
                spellCheck={false}
                value={str(a.target)}
                placeholder={SCHEMA_EXAMPLE}
                onChange={(e) => update(i, { target: e.target.value })}
              />
            )}
          </div>
        );
      })}
      <AddButton onClick={() => onChange([...value, defaultAssertion(value.length ? 'json' : protocol ? 'latency' : 'status', protocol)])}>Add assertion</AddButton>
    </div>
  );
}

// ------------------------------------------------------------------ extraction

const EXTRACT_SOURCES: Array<{ value: ExtractionSource; label: string; placeholder: string }> = [
  { value: 'json', label: 'JSON body', placeholder: '$.token' },
  { value: 'header', label: 'Header', placeholder: 'location' },
  { value: 'cookie', label: 'Cookie', placeholder: 'session' },
  { value: 'body_regex', label: 'Body regex', placeholder: '"id":"(\\w+)"' },
  { value: 'status', label: 'Status code', placeholder: '' },
];

const PROTOCOL_EXTRACT_LABELS: Record<(typeof PROTOCOL_EXTRACTION_SOURCES)[number], string> = { json: 'Result field', body_regex: 'Result regex' };

function ExtractEditor({ value, onChange, protocol }: { value: Extraction[]; onChange: (v: Extraction[]) => void; protocol?: ProtocolStepType }) {
  const update = (i: number, patch: Partial<Extraction>) => onChange(value.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const sources: Array<{ value: ExtractionSource; label: string; placeholder: string }> = protocol
    ? PROTOCOL_EXTRACTION_SOURCES.map((v) => ({ value: v, label: PROTOCOL_EXTRACT_LABELS[v], placeholder: v === 'json' ? PROTOCOL_RESULT[protocol].extract : '"message":"([^"]+)"' }))
    : EXTRACT_SOURCES;
  return (
    <div className="@container flex flex-col gap-1.5">
      <p className="text-xs text-zinc-500">
        Extracted values become <code className="text-zinc-300">{'{{ name }}'}</code> variables for the following steps. Mark tokens as secret to mask them in results.
      </p>
      {value.map((x, i) => {
        const src = sources.find((s) => s.value === x.source) ?? sources[0]!;
        return (
          <div key={i} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-1.5 @xl:flex-nowrap">
            <Input
              inputSize="sm"
              mono
              className="w-32 shrink-0"
              aria-label="Variable name"
              placeholder="TOKEN"
              value={x.name}
              onChange={(e) => update(i, { name: e.target.value.replace(/[^\w.-]/g, '') })}
            />
            <span className="text-xs text-zinc-600">from</span>
            <Select
              inputSize="sm"
              className="w-[118px] shrink-0"
              aria-label="Source"
              value={x.source}
              options={sources}
              onChange={(e) => update(i, { source: e.target.value as ExtractionSource })}
            />
            <div aria-hidden className="basis-full @xl:hidden" />
            {x.source !== 'status' ? (
              <Input
                inputSize="sm"
                mono
                className="min-w-0 flex-1"
                aria-label="Path"
                placeholder={src.placeholder}
                value={str(x.path)}
                onChange={(e) => update(i, { path: e.target.value })}
              />
            ) : (
              <div className="flex-1" />
            )}
            <Checkbox checked={Boolean(x.secure)} onChange={(v) => update(i, { secure: v || undefined })} label={<span className="text-xs">Secret</span>} />
            <IconBtn label="Remove extraction" danger onClick={() => onChange(value.filter((_, j) => j !== i))}>
              <X />
            </IconBtn>
          </div>
        );
      })}
      <AddButton onClick={() => onChange([...value, { name: '', source: 'json', path: '' }])}>Extract variable</AddButton>
    </div>
  );
}

// ------------------------------------------------------------------ authentication

const AUTH_OPTIONS: Array<{ value: ApiAuthType; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'basic', label: 'Basic' },
  { value: 'digest', label: 'Digest' },
  { value: 'bearer', label: 'Bearer token' },
  { value: 'oauth2', label: 'OAuth 2.0 client credentials' },
];

function AuthFields({ step, onChange }: { step: ApiStep; onChange: (patch: Partial<ApiStep>) => void }) {
  const auth: ApiAuth = step.auth ?? { type: 'none' };
  const set = (patch: Partial<ApiAuth>) => onChange({ auth: { ...auth, ...patch } });
  const cert = step.clientCert;
  const [mtls, setMtls] = useState(Boolean(cert));
  const setCert = (patch: Partial<NonNullable<ApiStep['clientCert']>>) => onChange({ clientCert: { cert: '', key: '', ...cert, ...patch } });
  const secretHint = (
    <>
      Use a secret variable, e.g. <code className="text-zinc-300">{'{{ API_PASSWORD }}'}</code>
    </>
  );
  return (
    <div className="flex flex-col gap-3">
      <Field label="Authentication">
        <Select value={auth.type} options={AUTH_OPTIONS} onChange={(e) => onChange({ auth: { type: e.target.value as ApiAuthType } })} />
      </Field>
      {(auth.type === 'basic' || auth.type === 'digest') && (
        <FormGrid>
          <Field label="Username" required>
            <Input mono value={str(auth.username)} onChange={(e) => set({ username: e.target.value })} />
          </Field>
          <Field label="Password" hint={secretHint}>
            <Input mono value={str(auth.password)} placeholder="{{ API_PASSWORD }}" onChange={(e) => set({ password: e.target.value })} />
          </Field>
        </FormGrid>
      )}
      {auth.type === 'bearer' && (
        <Field label="Token" required hint={secretHint}>
          <Input mono value={str(auth.token)} placeholder="{{ API_TOKEN }}" onChange={(e) => set({ token: e.target.value })} />
        </Field>
      )}
      {auth.type === 'oauth2' && (
        <>
          <Field label="Token URL" required>
            <Input mono value={str(auth.tokenUrl)} placeholder="https://auth.example.com/oauth/token" onChange={(e) => set({ tokenUrl: e.target.value })} />
          </Field>
          <FormGrid>
            <Field label="Client ID" required>
              <Input mono value={str(auth.clientId)} onChange={(e) => set({ clientId: e.target.value })} />
            </Field>
            <Field label="Client secret">
              <Input mono value={str(auth.clientSecret)} placeholder="{{ OAUTH_SECRET }}" onChange={(e) => set({ clientSecret: e.target.value })} />
            </Field>
            <Field label="Scope">
              <Input mono value={str(auth.scope)} placeholder="read:orders" onChange={(e) => set({ scope: e.target.value })} />
            </Field>
            <Field label="Audience">
              <Input mono value={str(auth.audience)} onChange={(e) => set({ audience: e.target.value })} />
            </Field>
          </FormGrid>
          <Field label="Send client credentials" hint="Tokens are cached until shortly before they expire.">
            <SegmentedControl<'body' | 'basic'>
              size="sm"
              value={auth.clientAuth ?? 'body'}
              onChange={(v) => set({ clientAuth: v })}
              options={[
                { value: 'body', label: 'In the request body' },
                { value: 'basic', label: 'As basic auth' },
              ]}
            />
          </Field>
        </>
      )}
      <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
        <Toggle
          size="sm"
          checked={mtls}
          onChange={(v) => {
            setMtls(v);
            if (!v) onChange({ clientCert: undefined });
          }}
          label="Client certificate (mutual TLS)"
          description="PEM certificate and key presented to the server."
        />
        {mtls && (
          <div className="mt-3 flex flex-col gap-3">
            <FormGrid>
              <Field label="Certificate" required>
                <Textarea mono rows={4} spellCheck={false} value={str(cert?.cert)} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => setCert({ cert: e.target.value })} />
              </Field>
              <Field label="Private key" required hint={secretHint}>
                <Textarea mono rows={4} spellCheck={false} value={str(cert?.key)} placeholder="{{ CLIENT_KEY }}" onChange={(e) => setCert({ key: e.target.value })} />
              </Field>
            </FormGrid>
            <FormGrid>
              <Field label="Key passphrase">
                <Input mono value={str(cert?.passphrase)} onChange={(e) => setCert({ passphrase: e.target.value })} />
              </Field>
              <Field label="Extra CA certificates" hint="To trust a private CA">
                <Textarea mono rows={2} spellCheck={false} value={str(cert?.ca)} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => setCert({ ca: e.target.value })} />
              </Field>
            </FormGrid>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ one request

type RequestTab = 'assertions' | 'query' | 'headers' | 'body' | 'auth' | 'extract' | 'options';

const count = (r: Record<string, unknown> | undefined) => Object.keys(r ?? {}).length;

/** Method, URL, assertions, headers, body, auth, extraction and options of one HTTP request. */
export function RequestFields({ step, onChange, extract = true }: { step: ApiStep; onChange: (s: ApiStep) => void; extract?: boolean }) {
  const [tab, setTab] = useState<RequestTab>('assertions');
  const set = (patch: Partial<ApiStep>) => onChange({ ...step, ...patch });
  const method = step.method ?? 'GET';
  const bodyType: ApiBodyType = step.bodyType ?? (str(step.body).trim() ? (/^\s*[[{]/.test(str(step.body)) ? 'json' : 'raw') : 'none');
  const authType = step.auth?.type ?? 'none';
  const tabs: Array<{ value: RequestTab; label: ReactNode; count?: number }> = [
    { value: 'assertions', label: 'Assertions', count: step.assertions?.length || undefined },
    { value: 'query', label: 'Query', count: count(step.query) || undefined },
    { value: 'headers', label: 'Headers', count: count(step.headers) || undefined },
    { value: 'body', label: bodyType === 'none' ? 'Body' : `Body · ${bodyType}` },
    { value: 'auth', label: authType === 'none' && !step.clientCert ? 'Auth' : <span className="flex items-center gap-1">Auth <KeyRound className="size-3 text-accent-300" /></span> },
    ...(extract ? [{ value: 'extract' as const, label: 'Extract', count: step.extract?.length || undefined }] : []),
    { value: 'options', label: 'Options' },
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2">
        <Select className="w-28 shrink-0" aria-label="Method" value={method} options={HTTP_METHODS.map((m) => ({ value: m, label: m }))} onChange={(e) => set({ method: e.target.value })} />
        <Input
          className="min-w-0 flex-1"
          mono
          aria-label="URL"
          value={str(step.url)}
          placeholder="https://api.example.com/v1/login or {{ BASE_URL }}/login"
          onChange={(e) => set({ url: e.target.value })}
        />
      </div>
      <div>
        <SegmentedControl<RequestTab> size="sm" className="max-w-full flex-wrap" value={tab} onChange={setTab} options={tabs} />
      </div>
      {tab === 'assertions' && <ApiAssertionBuilder value={step.assertions ?? []} onChange={(a) => set({ assertions: a })} />}
      {tab === 'query' && (
        <KeyValueEditor value={step.query} onChange={(q) => set({ query: q })} keyPlaceholder="Parameter" valuePlaceholder="Value or {{ VARIABLE }}" addLabel="Add parameter" />
      )}
      {tab === 'headers' && (
        <KeyValueEditor value={step.headers} onChange={(h) => set({ headers: h })} keyPlaceholder="Header" valuePlaceholder="Value or {{ VARIABLE }}" addLabel="Add header" />
      )}
      {tab === 'body' && (
        <div className="flex flex-col gap-2">
          <SegmentedControl<ApiBodyType>
            size="sm"
            value={bodyType}
            onChange={(v) => set({ bodyType: v })}
            options={[
              { value: 'none', label: 'None' },
              { value: 'json', label: 'JSON' },
              { value: 'form', label: 'Form' },
              { value: 'raw', label: 'Text' },
            ]}
          />
          {bodyType !== 'none' && BODYLESS.includes(method) && <p className="text-xs text-amber-200/80">{method} requests usually have no body; most servers ignore it.</p>}
          {(bodyType === 'json' || bodyType === 'raw') && (
            <Textarea
              mono
              rows={6}
              spellCheck={false}
              aria-label="Request body"
              value={str(step.body)}
              placeholder={bodyType === 'json' ? '{\n  "email": "{{ USER_EMAIL }}",\n  "password": "{{ USER_PASSWORD }}"\n}' : 'Plain text body'}
              onChange={(e) => set({ body: e.target.value })}
            />
          )}
          {bodyType === 'form' && (
            <KeyValueEditor value={step.form} onChange={(f) => set({ form: f })} keyPlaceholder="Field" valuePlaceholder="Value or {{ VARIABLE }}" addLabel="Add field" />
          )}
          {bodyType === 'json' && <p className="text-[11px] text-zinc-500">Sent with content-type application/json unless a header sets another one.</p>}
        </div>
      )}
      {tab === 'auth' && <AuthFields step={step} onChange={set} />}
      {tab === 'extract' && extract && <ExtractEditor value={step.extract ?? []} onChange={(x) => set({ extract: x })} />}
      {tab === 'options' && <RequestOptions step={step} onChange={set} />}
    </div>
  );
}

function RequestOptions({ step, onChange }: { step: ApiStep; onChange: (patch: Partial<ApiStep>) => void }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Toggle size="sm" checked={step.followRedirects !== false} onChange={(v) => onChange({ followRedirects: v })} label="Follow redirects" />
        <Toggle size="sm" checked={Boolean(step.ignoreTls)} onChange={(v) => onChange({ ignoreTls: v })} label="Ignore TLS errors" description="Accept expired or self-signed certificates" />
      </div>
      <RetryOptions step={step} onChange={onChange} />
    </div>
  );
}

/** Timeout and retries of a request or network step. */
function RetryOptions({ step, onChange }: { step: ApiStep; onChange: (patch: Partial<ApiStep>) => void }) {
  const retry = step.retry ?? { count: 0, intervalMs: 1000 };
  return (
    <FormGrid cols={3}>
      <Field label="Timeout" hint="Empty: the test timeout">
        <NumberInput value={step.timeoutMs ?? null} min={100} max={300_000} suffix="ms" placeholder="Test timeout" onChange={(v) => onChange({ timeoutMs: v ?? undefined })} />
      </Field>
      <Field label="Retries" hint="Before the step fails">
        <NumberInput value={retry.count} min={0} max={5} onChange={(v) => onChange({ retry: { ...retry, count: v ?? 0 } })} />
      </Field>
      <Field label="Retry after">
        <NumberInput value={retry.intervalMs} min={0} max={60_000} suffix="ms" disabled={!retry.count} onChange={(v) => onChange({ retry: { ...retry, intervalMs: v ?? 0 } })} />
      </Field>
    </FormGrid>
  );
}

// ------------------------------------------------------------------ one network check

type ProtocolTab = 'assertions' | 'extract' | 'options';

const PROTOCOL_HINTS: Record<ProtocolStepType, string> = {
  tcp: 'Opens a TCP connection, optionally with a TLS handshake: databases, caches, queues, mail servers.',
  dns: 'Resolves a name with the system resolver or your own name servers.',
  tls: 'Fetches the certificate: fails when it is untrusted or expires within the minimum days.',
  ping: 'Sends ICMP echo requests from the location that runs the test.',
};

/** When a step would rather see the check fail: what an assertion of `$.status` equals `down` requires. */
const PROTOCOL_DOWN_EXAMPLES: Record<ProtocolStepType, string> = {
  tcp: 'a closed port',
  dns: 'a name that does not resolve',
  tls: 'a port that does not serve TLS',
  ping: 'an unreachable host',
};

const protocolStepName = (type: ProtocolStepType) => `${PROTOCOL_LABELS[type]} check`;

/**
 * A network step switched to another check type: the host and the options both types share carry over,
 * on top of what the step had when it last was that type (`previous`).
 */
function switchProtocol(step: ApiStep, to: ProtocolStepType, previous?: Record<string, ProtocolCheckValue>): Partial<ApiStep> {
  const from = step.protocol ?? 'tcp';
  const old = step.check ?? {};
  const keys = new Set(PROTOCOL_FIELDS[to].map((f) => f.key));
  const check: Record<string, ProtocolCheckValue> = { ...previous };
  for (const [k, v] of Object.entries(old)) if (keys.has(k) && k !== 'host' && k !== 'hostname') check[k] = v;
  const host = old.host ?? old.hostname;
  const hostKey = to === 'dns' ? 'hostname' : 'host';
  if (host !== undefined) check[hostKey] = host;
  else delete check[hostKey];
  return { protocol: to, check, ...(str(step.name).trim() === protocolStepName(from) ? { name: protocolStepName(to) } : {}) };
}

function ProtocolOption({ field, value, error, onChange }: { field: ProtocolField; value: ProtocolCheckValue | undefined; error?: string; onChange: (v: ProtocolCheckValue | undefined) => void }) {
  if (field.type === 'boolean') {
    return <Toggle size="sm" checked={value === true || value === 'true'} onChange={(v) => onChange(v || undefined)} label={field.label} description={field.hint} />;
  }
  return (
    <Field label={field.label} required={field.required} hint={field.hint} error={error}>
      {field.type === 'select' ? (
        <Select value={str(value) || str(field.default)} options={(field.options ?? []).map((o) => ({ value: o, label: o }))} onChange={(e) => onChange(e.target.value)} />
      ) : (
        // Numbers stay text while editing so they can be {{ VARIABLES }}; they are saved as numbers.
        <Input mono value={str(value)} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value || undefined)} />
      )}
    </Field>
  );
}

/** Check type, options, assertions, extraction and retries of one network step. */
function ProtocolFields({ step, onChange }: { step: ApiStep; onChange: (s: ApiStep) => void }) {
  const [tab, setTab] = useState<ProtocolTab>('assertions');
  // The options of the types this step was switched away from, restored when it switches back.
  const stash = useRef<Partial<Record<ProtocolStepType, Record<string, ProtocolCheckValue>>>>({});
  const type = step.protocol ?? 'tcp';
  const check = step.check ?? {};
  const set = (patch: Partial<ApiStep>) => onChange({ ...step, ...patch });
  const setOption = (key: string, v: ProtocolCheckValue | undefined) => {
    const next = { ...check };
    if (v === undefined) delete next[key];
    else next[key] = v;
    set({ check: next });
  };
  const fields = PROTOCOL_FIELDS[type];
  const inputs = fields.filter((f) => f.type !== 'boolean');
  // Malformed values show as you type; missing ones when the test is saved.
  const errors = new Map(protocolCheckIssues(type, check).flatMap((i) => (i.message === 'Required' ? [] : [[i.field, i.message] as const])));
  const ready = fields.every((f) => !f.required || str(check[f.key]).trim());
  const extraFields = PROTOCOL_RESULT[type].fields;
  const tabs: Array<{ value: ProtocolTab; label: ReactNode; count?: number }> = [
    { value: 'assertions', label: 'Assertions', count: step.assertions?.length || undefined },
    { value: 'extract', label: 'Extract', count: step.extract?.length || undefined },
    { value: 'options', label: 'Options' },
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <SegmentedControl<ProtocolStepType>
          size="sm"
          value={type}
          onChange={(t) => {
            if (t === type) return;
            stash.current[type] = check;
            set(switchProtocol(step, t, stash.current[t]));
          }}
          options={PROTOCOL_STEP_TYPES.map((t) => ({ value: t, label: PROTOCOL_LABELS[t] }))}
        />
        <span className="min-w-0 flex-1 text-[11px] text-zinc-500">{PROTOCOL_HINTS[type]}</span>
      </div>
      <FormGrid cols={2}>
        {inputs.map((f) => (
          <ProtocolOption key={`${type}.${f.key}`} field={f} value={check[f.key]} error={errors.get(f.key)} onChange={(v) => setOption(f.key, v)} />
        ))}
      </FormGrid>
      {fields
        .filter((f) => f.type === 'boolean')
        .map((f) => (
          <ProtocolOption key={`${type}.${f.key}`} field={f} value={check[f.key]} onChange={(v) => setOption(f.key, v)} />
        ))}
      {ready && (
        <p className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
          <span className="shrink-0">Checks</span>
          <code className="truncate font-mono text-zinc-300">{protocolTarget(type, check)}</code>
        </p>
      )}
      <div>
        <SegmentedControl<ProtocolTab> size="sm" value={tab} onChange={setTab} options={tabs} />
      </div>
      {tab === 'assertions' && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-zinc-500">
            Assertions read the check&apos;s result: <code className="text-zinc-300">status</code>, <code className="text-zinc-300">message</code>,{' '}
            <code className="text-zinc-300">latencyMs</code>
            {extraFields && (
              <>
                , <code className="text-zinc-300">{extraFields}</code>
              </>
            )}
            . The step fails when the check is down unless an assertion tests <code className="text-zinc-300">$.status</code>, e.g. equals{' '}
            <code className="text-zinc-300">down</code> to require {PROTOCOL_DOWN_EXAMPLES[type]}.
          </p>
          <ApiAssertionBuilder protocol={type} value={step.assertions ?? []} onChange={(a) => set({ assertions: a })} />
        </div>
      )}
      {tab === 'extract' && <ExtractEditor protocol={type} value={step.extract ?? []} onChange={(x) => set({ extract: x })} />}
      {tab === 'options' && <RetryOptions step={step} onChange={set} />}
    </div>
  );
}

// ------------------------------------------------------------------ steps

const KIND_META: Record<ApiStepKind, { label: string; icon: ReactNode }> = {
  request: { label: 'HTTP request', icon: <Send /> },
  protocol: { label: 'Network check', icon: <Network /> },
  wait: { label: 'Wait', icon: <Timer /> },
  subtest: { label: 'Subtest', icon: <Combine /> },
};

function StepOutcome({ step, onChange }: { step: ApiStep; onChange: (patch: Partial<ApiStep>) => void }) {
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-2 border-t border-zinc-800/60 pt-3">
      <Toggle size="sm" checked={step.critical !== false} onChange={(v) => onChange({ critical: v ? undefined : false })} label="Failure fails the test" />
      <Toggle size="sm" checked={Boolean(step.continueOnFailure)} onChange={(v) => onChange({ continueOnFailure: v || undefined })} label="Continue after a failure" />
    </div>
  );
}

function ApiStepCard({
  step,
  index,
  total,
  apiTests,
  onChange,
  onRemove,
  onMove,
  onDuplicate,
}: {
  step: ApiStepState;
  index: number;
  total: number;
  apiTests: Array<{ id: string; name: string }>;
  onChange: (s: ApiStepState) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
  onDuplicate: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const kind = step.kind ?? 'request';
  const set = (patch: Partial<ApiStep>) => onChange({ ...step, ...patch });
  const summary =
    kind === 'request'
      ? `${step.method ?? 'GET'} ${str(step.url) || '…'}`
      : kind === 'protocol'
        ? protocolTarget(step.protocol ?? 'tcp', step.check)
        : kind === 'wait'
        ? `${((step.waitMs ?? 0) / 1000).toLocaleString()} s`
        : (apiTests.find((t) => t.id === step.testId)?.name ?? 'Choose a test');
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40">
      <div className={clsx('flex items-center gap-2 px-3 py-2', !collapsed && 'border-b border-zinc-800/70')}>
        <button
          type="button"
          className="cursor-pointer text-zinc-500 hover:text-zinc-200"
          aria-label={collapsed ? 'Expand step' : 'Collapse step'}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
        </button>
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-300">{index + 1}</span>
        <span className="flex text-zinc-500 [&_svg]:size-3.5" title={KIND_META[kind].label}>
          {KIND_META[kind].icon}
        </span>
        <input
          value={step.name}
          aria-label="Step name"
          onChange={(e) => set({ name: e.target.value })}
          placeholder={`${KIND_META[kind].label} ${index + 1}`}
          className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 text-[13px] font-medium text-zinc-100 placeholder:text-zinc-600 hover:bg-zinc-800/50 focus:bg-zinc-800/60 focus:outline-none"
        />
        {collapsed && <span className="hidden max-w-[45%] truncate font-mono text-xs text-zinc-500 sm:block">{summary}</span>}
        {step.critical === false && <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">optional</span>}
        <Menu
          align="right"
          width="w-44"
          trigger={({ toggle }) => (
            <IconBtn label="Step actions" onClick={toggle}>
              <EllipsisVertical />
            </IconBtn>
          )}
          items={[
            { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate, disabled: total >= 50 },
            { label: 'Move up', icon: <ArrowUp />, onClick: () => onMove(-1), disabled: index === 0 },
            { label: 'Move down', icon: <ArrowDown />, onClick: () => onMove(1), disabled: index === total - 1 },
            'divider',
            { label: 'Delete', icon: <Trash2 />, onClick: onRemove, danger: true, disabled: total <= 1 },
          ]}
        />
      </div>
      {!collapsed && (
        <div className="flex flex-col gap-3 p-3">
          {kind === 'request' && <RequestFields step={step} onChange={(s) => onChange({ ...step, ...s })} />}
          {kind === 'protocol' && <ProtocolFields step={step} onChange={(s) => onChange({ ...step, ...s })} />}
          {kind === 'wait' && (
            <Field label="Wait for" hint="Up to 3 minutes, e.g. for an asynchronous job to finish">
              <NumberInput value={step.waitMs ?? null} min={0} max={180_000} suffix="ms" onChange={(v) => set({ waitMs: v ?? undefined })} />
            </Field>
          )}
          {kind === 'subtest' && (
            <Field label="API test to run" hint="Its steps run here and share variables with this test: extracted values flow both ways.">
              <Select
                value={str(step.testId)}
                placeholder={apiTests.length ? 'Choose a test…' : 'No other API tests yet'}
                options={apiTests.map((t) => ({ value: t.id, label: t.name }))}
                onChange={(e) => set({ testId: e.target.value })}
              />
            </Field>
          )}
          <StepOutcome step={step} onChange={set} />
        </div>
      )}
    </div>
  );
}

/** Global variables and template helpers, with copy-to-clipboard. */
export function TemplateHelp() {
  const vars = useVariables();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (t: string) => {
    void navigator.clipboard?.writeText(t).then(() => setCopied(t));
  };
  return (
    <Popover
      align="right"
      width="w-96"
      trigger={({ toggle }) => (
        <button type="button" onClick={toggle} className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-accent-300 hover:text-accent-200">
          <Braces className="size-3.5" /> Variables and helpers
        </button>
      )}
    >
      <div className="flex max-h-96 flex-col gap-3 overflow-y-auto">
        <div>
          <div className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Global variables</div>
          {vars.data?.length ? (
            <div className="flex flex-wrap gap-1">
              {vars.data.map((v) => {
                const t = v.kind === 'totp' ? `{{ totp('${v.name}') }}` : `{{ ${v.name} }}`;
                return (
                  <button
                    key={v.id}
                    type="button"
                    title={v.description || v.kind}
                    onClick={() => copy(t)}
                    className="cursor-pointer rounded border border-zinc-800 bg-zinc-950/60 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 hover:border-zinc-600"
                  >
                    {copied === t ? 'Copied' : v.name}
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">
              None yet. Create them under <a className="text-accent-300 hover:underline" href="/synthetics/variables">Synthetics → Variables</a>.
            </p>
          )}
        </div>
        <div>
          <div className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">Helpers</div>
          <ul className="flex flex-col gap-1">
            {TEMPLATE_HELPERS.map((h) => (
              <li key={h.syntax}>
                <button type="button" onClick={() => copy(h.syntax)} className="group flex w-full cursor-pointer flex-col rounded px-1.5 py-1 text-left hover:bg-zinc-800/60">
                  <code className="text-[11px] text-zinc-200">{copied === h.syntax ? 'Copied' : h.syntax}</code>
                  <span className="text-[11px] text-zinc-500">{h.description}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Popover>
  );
}

export function ApiEditor({ config, onChange }: EditorProps) {
  const steps = (config.steps as ApiStepState[] | undefined) ?? [];
  const setSteps = (s: ApiStepState[]) => onChange({ ...config, steps: s });
  const { id: selfId } = useParams();
  const overview = useSyntheticsOverview();
  const apiTests = (overview.data?.tests ?? []).filter((t) => t.type === 'api' && t.id !== selfId);
  const add = (kind: ApiStepKind) => {
    const n = steps.length + 1;
    const fresh: Record<ApiStepKind, ApiStep> = {
      request: { name: `Request ${n}`, method: 'GET', url: '', assertions: [{ source: 'status', operator: 'eq', target: '200' }] },
      protocol: { kind, name: protocolStepName('tcp'), protocol: 'tcp', check: {}, assertions: [defaultAssertion('latency', 'tcp')] },
      wait: { kind, name: 'Wait', waitMs: 2000 },
      subtest: { kind, name: 'Subtest', testId: '' },
    };
    const step: ApiStepState = { __key: newKey(), ...fresh[kind] };
    setSteps([...keyed(steps), step]);
  };
  return (
    <div className="flex flex-col gap-4">
      <Field
        label="Test variables"
        aside={<TemplateHelp />}
        hint={
          <>
            Use as <code className="text-zinc-300">{'{{ NAME }}'}</code> in URLs, headers, bodies and assertions, next to global variables and values extracted by earlier steps.
          </>
        }
      >
        <KeyValueEditor
          value={config.variables as Record<string, string> | undefined}
          onChange={(v) => onChange({ ...config, variables: v })}
          keyPlaceholder="BASE_URL"
          valuePlaceholder="https://api.example.com"
          addLabel="Add variable"
        />
      </Field>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-300">Steps</span>
          <span className="text-[11px] text-zinc-500">Run in order and stop at the first critical failure</span>
        </div>
        {steps.map((s, i) => (
          <ApiStepCard
            key={rowKey(s, i)}
            step={s}
            index={i}
            total={steps.length}
            apiTests={apiTests}
            onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
            onRemove={() => setSteps(keyed(steps).filter((_, j) => j !== i))}
            onMove={(dir) => setSteps(move(keyed(steps), i, i + dir))}
            onDuplicate={() => {
              const list = keyed(steps);
              const copy: ApiStepState = { ...structuredClone(list[i]!), __key: newKey(), name: `${list[i]!.name} (copy)` };
              setSteps([...list.slice(0, i + 1), copy, ...list.slice(i + 1)]);
            }}
          />
        ))}
        <div className="flex flex-wrap items-center gap-4">
          <AddButton disabled={steps.length >= 50} onClick={() => add('request')}>
            Add request
          </AddButton>
          <AddButton disabled={steps.length >= 50} onClick={() => add('protocol')}>
            Add network check
          </AddButton>
          <AddButton disabled={steps.length >= 50} onClick={() => add('wait')}>
            Add wait
          </AddButton>
          <AddButton disabled={steps.length >= 50} onClick={() => add('subtest')}>
            Add subtest
          </AddButton>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ build + validate (called from editors.tsx)

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const cleanAssertions = (list: ApiAssertion[]) =>
  list.map((a) => {
    const x = { ...a };
    if (x.operator === 'exists' || x.operator === 'not_exists') delete x.target;
    if (x.source !== 'header' && x.source !== 'json' && x.source !== 'timing') delete x.property;
    return x;
  });

const cleanExtract = (list: Extraction[]) =>
  list.filter((x) => x.name?.trim()).map((x) => (x.source === 'status' ? { name: x.name, source: x.source, ...(x.secure ? { secure: true } : {}) } : x));

/** The options of a network step as saved: known ones only, trimmed, numbers as numbers. */
function cleanProtocolCheck(type: ProtocolStepType, check: ApiStep['check']): Record<string, ProtocolCheckValue> {
  const out: Record<string, ProtocolCheckValue> = {};
  for (const f of PROTOCOL_FIELDS[type]) {
    const raw = check?.[f.key];
    const v = typeof raw === 'string' ? raw.trim() : raw;
    if (f.type === 'boolean') {
      if (v === true || v === 'true') out[f.key] = true;
    } else if (v !== undefined && v !== '') {
      out[f.key] = f.type === 'number' && typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : v;
    }
  }
  return out;
}

/** Drops fields that do not apply to the step's kind, body type or auth type. `s` is already pruned. */
export function cleanApiStep(s: ApiStep): ApiStep {
  const kind = s.kind ?? 'request';
  const outcome = { ...(s.continueOnFailure ? { continueOnFailure: true } : {}), ...(s.critical === false ? { critical: false } : {}) };
  if (kind === 'wait') return { kind, name: s.name, waitMs: s.waitMs, ...outcome };
  if (kind === 'subtest') return { kind, name: s.name, testId: s.testId ?? '', ...outcome };
  if (kind === 'protocol') {
    const type = s.protocol ?? 'tcp';
    return {
      kind,
      name: s.name,
      protocol: type,
      check: cleanProtocolCheck(type, s.check),
      ...(s.assertions?.length ? { assertions: cleanAssertions(s.assertions) } : {}),
      ...(s.extract?.length ? { extract: cleanExtract(s.extract) } : {}),
      ...(s.timeoutMs !== undefined ? { timeoutMs: s.timeoutMs } : {}),
      ...(s.retry?.count ? { retry: { count: s.retry.count, intervalMs: s.retry.intervalMs ?? 0 } } : {}),
      ...outcome,
    };
  }
  const out: ApiStep = { ...s, ...outcome };
  delete out.kind;
  delete out.waitMs;
  delete out.testId;
  delete out.protocol;
  delete out.check;
  if (!s.continueOnFailure) delete out.continueOnFailure;
  if (s.critical !== false) delete out.critical;
  for (const k of ['query', 'headers', 'form'] as const) if (isRecord(out[k]) && !count(out[k])) delete out[k];
  if (out.bodyType === 'none') {
    delete out.bodyType;
    delete out.body;
    delete out.form;
  } else if (out.bodyType === 'form') delete out.body;
  else if (out.bodyType === 'json' || out.bodyType === 'raw') delete out.form;
  if (!out.auth || out.auth.type === 'none') delete out.auth;
  else {
    const a = out.auth;
    const keep: Record<ApiAuthType, Array<keyof ApiAuth>> = {
      none: [],
      basic: ['username', 'password'],
      digest: ['username', 'password'],
      bearer: ['token'],
      oauth2: ['tokenUrl', 'clientId', 'clientSecret', 'scope', 'audience', 'clientAuth'],
    };
    out.auth = Object.fromEntries([['type', a.type], ...keep[a.type].filter((k) => a[k] !== undefined).map((k) => [k, a[k]])]) as unknown as ApiAuth;
  }
  if (out.clientCert && !out.clientCert.cert && !out.clientCert.key) delete out.clientCert;
  if (out.assertions) out.assertions = cleanAssertions(out.assertions);
  if (out.extract) out.extract = cleanExtract(out.extract);
  if (out.followRedirects !== false) delete out.followRedirects;
  if (!out.ignoreTls) delete out.ignoreTls;
  if (!out.retry?.count) delete out.retry;
  else out.retry = { count: out.retry.count, intervalMs: out.retry.intervalMs ?? 0 };
  return out;
}

/** The `api` part of `buildConfig`: `c` is the already pruned editor state. */
export function buildApiConfig(c: Cfg): Cfg {
  const names: Record<ApiStepKind, string> = { request: 'Request', protocol: 'Network check', wait: 'Wait', subtest: 'Subtest' };
  c.steps = ((c.steps as ApiStep[] | undefined) ?? []).map((s, i) => cleanApiStep({ ...s, name: str(s.name).trim() || `${names[s.kind ?? 'request']} ${i + 1}` }));
  if (isRecord(c.variables) && !count(c.variables)) delete c.variables;
  return c;
}

const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

/** What is wrong with the options of a network step, as the end of "Step N …". */
function protocolIssue(s: ApiStep): string | null {
  const type = s.protocol;
  if (!type || !PROTOCOL_STEP_TYPES.includes(type)) return `needs a check type: ${PROTOCOL_STEP_TYPES.map((t) => PROTOCOL_LABELS[t]).join(', ')}`;
  for (const issue of protocolCheckIssues(type, s.check)) {
    const field = PROTOCOL_FIELDS[type].find((f) => f.key === issue.field);
    if (!field) continue; // the editor drops options a check does not have when it saves
    const label = lowerFirst(field.label);
    return issue.message === 'Required' ? `needs ${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label}` : `has an invalid ${label}: ${lowerFirst(issue.message)}`;
  }
  return null;
}

/** What is wrong with one request, network check, wait or subtest step, as the end of "Step N …". */
export function apiStepIssue(s: ApiStep, opts: { needName?: boolean } = {}): string | null {
  const kind = s.kind ?? 'request';
  if (opts.needName !== false && !str(s.name).trim()) return 'needs a name';
  if (kind === 'wait') {
    if (s.waitMs === undefined || s.waitMs === null) return 'needs a duration';
    if (s.waitMs < 0 || s.waitMs > 180_000) return 'can wait at most 3 minutes';
    return null;
  }
  if (kind === 'subtest') return s.testId ? null : 'needs the API test to run';
  const network = kind === 'protocol';
  if (network) {
    const issue = protocolIssue(s);
    if (issue) return issue;
  } else {
    if (!str(s.url).trim()) return 'needs a URL';
    const a = s.auth;
    if (a && (a.type === 'basic' || a.type === 'digest') && !str(a.username).trim()) return 'needs a username for authentication';
    if (a?.type === 'bearer' && !str(a.token).trim()) return 'needs a bearer token';
    if (a?.type === 'oauth2' && (!str(a.tokenUrl).trim() || !str(a.clientId).trim())) return 'needs the OAuth token URL and client ID';
    if (s.clientCert && (s.clientCert.cert || s.clientCert.key) && (!s.clientCert.cert || !s.clientCert.key)) return 'needs both the client certificate and its private key';
  }
  const sources = network ? PROTOCOL_SOURCES : API_SOURCES;
  for (const x of s.assertions ?? []) {
    if (network && !sources.some((o) => o.value === x.source)) return `has a ${x.source} assertion: network checks assert on their latency and result`;
    if ((x.source === 'header' || x.source === 'json') && !str(x.property).trim())
      return `has a ${x.source === 'header' ? 'header assertion without a header name' : `${network ? 'result field' : 'JSON'} assertion without a JSONPath`}`;
    if (x.source === 'json_schema') {
      try {
        const v: unknown = JSON.parse(str(x.target));
        if (typeof v !== 'object' && typeof v !== 'boolean') throw new Error('not an object');
      } catch {
        return 'has a JSON schema assertion that is not valid JSON';
      }
    }
    if (NUMERIC_SOURCES.includes(x.source) && NUMERIC_OPS.includes(x.operator) && str(x.target).trim() && !/\{\{/.test(str(x.target)) && !Number.isFinite(Number(x.target)))
      return `has a ${sources.find((o) => o.value === x.source)?.label.toLowerCase()} assertion that needs a number`;
  }
  for (const x of s.extract ?? []) {
    if (!str(x.name).trim()) continue;
    if (!/^[\w.-]+$/.test(x.name)) return `extracts into "${x.name}": use letters, digits, _, . and - only`;
    if (network && !(PROTOCOL_EXTRACTION_SOURCES as readonly string[]).includes(x.source)) return `extracts "${x.name}" from the ${x.source}: network checks extract from their result`;
    if (x.source !== 'status' && !str(x.path).trim()) return `extracts "${x.name}" without a path`;
  }
  if (s.timeoutMs !== undefined && s.timeoutMs !== null && (s.timeoutMs < 100 || s.timeoutMs > 300_000)) return 'needs a timeout between 100 ms and 5 minutes';
  if (s.retry && (s.retry.count < 0 || s.retry.count > 5)) return 'can retry at most 5 times';
  if (s.retry?.count && (s.retry.intervalMs < 0 || s.retry.intervalMs > 60_000)) return 'can wait at most 60 s between retries';
  return null;
}

export function validateApiConfig(c: Cfg): string | null {
  const steps = (c.steps as ApiStep[] | undefined) ?? [];
  if (!steps.length) return 'Add at least one step';
  if (steps.length > 50) return 'A test can have at most 50 steps';
  for (const [i, s] of steps.entries()) {
    const issue = apiStepIssue(s);
    if (issue) return `Step ${i + 1}${str(s.name).trim() ? ` (${s.name})` : ''} ${issue}`;
  }
  return null;
}
