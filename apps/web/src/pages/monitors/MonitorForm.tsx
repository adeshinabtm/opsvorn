import { clsx } from 'clsx';
import { Beaker, Check, HeartPulse, Info, Lock, MapPin, Play, Save } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { isTelemetryMonitorType, type TelemetryMonitorType } from '@shared/monitorquery';
import { DEFAULT_MOBILE_TIMEOUT_MS } from '@shared/mobiletest';
import { isProtocolType, PROTOCOL_SPECS, type MonitorGroup } from '@shared/protocols';
import type { ProtocolType } from '@shared/types';
import { api, errorMessage, type MonitorInput } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { preferredDefault } from '../../lib/defaults';
import { formatDuration, formatMs } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useLocations, useMonitor, useMonitors, useProviders, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { MONITOR_TYPES, type Monitor, type MonitorDetail, type MonitorType, type Severity, type TestOutcome } from '../../lib/types';
import { ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SearchInput, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { ProviderIcon, providerLabel } from '../../components/ProviderFields';
import { MONITOR_TYPE_CATEGORIES, MONITOR_TYPE_META, SEVERITIES, SEVERITY_META } from '../../components/status';
import { Button, ButtonLink, Card, Spinner } from '../../components/ui';
import {
  ApiEditor,
  BrowserEditor,
  buildConfig,
  CheckHelp,
  DEFAULT_CONFIGS,
  DnsEditor,
  HeartbeatEditor,
  HttpEditor,
  MobileEditor,
  PingEditor,
  ProtocolEditor,
  TcpEditor,
  TlsEditor,
  validateConfig,
  type Cfg,
} from './editors';
import { CheckDetailsView, HeartbeatInstructions } from './parts';
import { PluginCheckEditor } from '../plugins/MonitorConfig';
import { useTelemetryPreview } from './query/api';
import { buildTelemetryConfig, draftFromConfig, readPrefill, suggestMonitorName, telemetryIssues, type DraftIssue, type Prefill } from './query/model';
import { issueStepNumber, jumpToStep, TelemetryEditor, TelemetrySummary } from './query/TelemetryEditor';
import NotFound from '../NotFound';

type Mode = 'new' | 'edit' | 'clone';
type SyntheticEditorType = Exclude<MonitorType, TelemetryMonitorType | ProtocolType | 'browser' | 'mobile'>;

interface FormState {
  type: MonitorType;
  name: string;
  description: string;
  enabled: boolean;
  intervalSeconds: number | null;
  timeoutSec: number | null;
  locations: string[];
  failureThreshold: number | null;
  recoveryThreshold: number | null;
  minFailingLocations: number | null;
  retryIntervalSeconds: number | null;
  degradedThresholdMs: number | null;
  serviceId: string;
  severity: Severity;
  channelIds: string[];
  renotifyMinutes: number | null;
  dependsOn: string[];
  tags: string[];
  runbookUrl: string;
  autoResolve: boolean;
}

/** `serviceId` is null until a service is chosen: new monitors then use the default one. */
type FormDraft = Omit<FormState, 'serviceId'> & { serviceId: string | null };

const DEFAULT_TIMEOUT_SEC: Partial<Record<MonitorType, number>> = { api: 30, browser: 60, mobile: DEFAULT_MOBILE_TIMEOUT_MS / 1000 };
const timeoutFor = (t: MonitorType) => DEFAULT_TIMEOUT_SEC[t] ?? 10;

const INTERVAL_PRESETS = [
  { label: '30s', value: 30 },
  { label: '1m', value: 60 },
  { label: '5m', value: 300 },
  { label: '15m', value: 900 },
  { label: '1h', value: 3600 },
];
const HEARTBEAT_PRESETS = [
  { label: '1m', value: 60 },
  { label: '5m', value: 300 },
  { label: '1h', value: 3600 },
  { label: '1d', value: 86400 },
];

function initialForm(m: MonitorDetail | null, mode: Mode, type: MonitorType): FormState {
  if (!m) {
    return {
      type,
      name: '',
      description: '',
      enabled: true,
      intervalSeconds: type === 'heartbeat' ? 300 : 60,
      timeoutSec: timeoutFor(type),
      locations: [],
      failureThreshold: type === 'heartbeat' ? 1 : 2,
      recoveryThreshold: 1,
      minFailingLocations: 1,
      retryIntervalSeconds: null,
      degradedThresholdMs: null,
      serviceId: '',
      severity: 'critical',
      channelIds: [],
      renotifyMinutes: null,
      dependsOn: [],
      tags: [],
      runbookUrl: '',
      autoResolve: true,
    };
  }
  return {
    type: m.type,
    name: mode === 'clone' ? `${m.name} (copy)` : m.name,
    description: m.description ?? '',
    enabled: true,
    intervalSeconds: m.intervalSeconds,
    timeoutSec: m.timeoutMs / 1000,
    locations: m.locations ?? [],
    failureThreshold: m.failureThreshold,
    recoveryThreshold: m.recoveryThreshold,
    minFailingLocations: m.minFailingLocations,
    retryIntervalSeconds: m.retryIntervalSeconds,
    degradedThresholdMs: m.degradedThresholdMs,
    serviceId: m.serviceId ?? '',
    severity: m.severity,
    channelIds: m.channelIds ?? [],
    renotifyMinutes: m.renotifyMinutes,
    dependsOn: m.dependsOn ?? [],
    tags: m.tags ?? [],
    runbookUrl: m.runbookUrl ?? '',
    autoResolve: m.autoResolve,
  };
}

function PresetChips({ presets, value, onPick }: { presets: Array<{ label: string; value: number }>; value: number | null; onPick: (v: number) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {presets.map((p) => (
        <button
          key={p.value}
          type="button"
          onClick={() => onPick(p.value)}
          className={clsx(
            'h-6 cursor-pointer rounded-md border px-2 text-[11px] font-medium transition-colors',
            value === p.value ? 'border-accent-500/50 bg-accent-500/15 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
          )}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}

/** Extra words the type search matches (aliases, protocols, Uptime Kuma names). */
const TYPE_KEYWORDS: Partial<Record<MonitorType, string>> = {
  http: 'website url rest keyword status json query',
  tls: 'ssl certificate expiry https',
  tcp: 'port socket',
  dns: 'domain resolver record doh dnssec',
  ping: 'icmp packet loss reachability',
  heartbeat: 'push cron job dead man switch passive',
  api: 'multistep rest chain request',
  browser: 'playwright e2e journey real browser rpa',
  mobile: 'android ios appium native app device simulator emulator',
  plugin: 'extension addon custom marketplace sandbox',
};

function typeMatches(t: MonitorType, q: string): boolean {
  const meta = MONITOR_TYPE_META[t];
  const extra = isProtocolType(t) ? (PROTOCOL_SPECS[t].kumaTypes ?? []).join(' ') : '';
  return [t, meta.label, meta.description, meta.group, TYPE_KEYWORDS[t] ?? '', extra].join(' ').toLowerCase().includes(q);
}

function TypePicker({ value, onChange, locked }: { value: MonitorType; onChange: (t: MonitorType) => void; locked: boolean }) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<MonitorGroup>(() => MONITOR_TYPE_META[value].group);
  if (locked) {
    const meta = MONITOR_TYPE_META[value];
    const Icon = meta.icon;
    return (
      <div className="flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-950/40 p-3">
        <div className="flex size-9 items-center justify-center rounded-lg bg-accent-500/15 text-accent-300">
          <Icon className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-zinc-100">{meta.label}</div>
          <div className="text-xs text-zinc-500">{meta.description}</div>
        </div>
        <span className="flex items-center gap-1 text-[11px] text-zinc-500">
          <Lock className="size-3" /> Type can’t be changed
        </span>
      </div>
    );
  }
  const q = query.trim().toLowerCase();
  const current = MONITOR_TYPE_CATEGORIES.find((c) => c.label === group) ?? MONITOR_TYPE_CATEGORIES[0]!;
  const shown = q ? MONITOR_TYPES.filter((t) => typeMatches(t, q)) : current.types;
  const selectedGroup = MONITOR_TYPE_META[value].group;
  return (
    <div className="@container flex flex-col gap-3" data-testid="type-picker">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div>
          <h3 className="text-[13px] font-medium text-zinc-100">What do you want to monitor?</h3>
          <p className="text-xs text-zinc-500">
            {MONITOR_TYPES.length} check types · <span className="text-zinc-400">Selected: {MONITOR_TYPE_META[value].label}</span>
          </p>
        </div>
        <div
          className="w-full @xl:w-64"
          onKeyDown={(e) => {
            // Enter picks the first match instead of submitting the monitor form.
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (q && shown[0]) {
              setGroup(MONITOR_TYPE_META[shown[0]].group);
              onChange(shown[0]);
            }
          }}
        >
          <SearchInput value={query} onChange={setQuery} placeholder="Search, e.g. postgres or smtp" className="sm:w-full!" />
        </div>
      </div>
      {!q && (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Type groups">
          {MONITOR_TYPE_CATEGORIES.map((c) => (
            <button
              key={c.label}
              type="button"
              aria-pressed={c.label === current.label}
              title={`${c.types.length} type${c.types.length === 1 ? '' : 's'}: ${c.types.map((t) => MONITOR_TYPE_META[t].label).join(', ')}`}
              onClick={() => setGroup(c.label)}
              className={clsx(
                'relative flex h-7 cursor-pointer items-center rounded-md border px-2 text-xs font-medium transition-colors',
                c.label === current.label
                  ? 'border-accent-500/50 bg-accent-500/15 text-accent-100'
                  : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
              )}
            >
              {c.label}
              {c.label === selectedGroup && c.label !== current.label && <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-accent-400" title="Selected type" />}
            </button>
          ))}
        </div>
      )}
      <p className="text-[11px] text-zinc-500">
        {q ? (
          `${shown.length} match${shown.length === 1 ? '' : 'es'}`
        ) : (
          <>
            <span className="tabular text-zinc-400">
              {current.types.length} type{current.types.length === 1 ? '' : 's'}
            </span>{' '}
            · {current.description}
          </>
        )}
      </p>
      {shown.length ? (
        <div className="grid grid-cols-1 gap-2 @md:grid-cols-2 @2xl:grid-cols-3 @4xl:grid-cols-4" role="radiogroup" aria-label="Monitor type">
          {shown.map((t) => (
            <TypeCard
              key={t}
              type={t}
              showGroup={Boolean(q)}
              active={t === value}
              onSelect={() => {
                setGroup(MONITOR_TYPE_META[t].group);
                onChange(t);
              }}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-500">
          No monitor type matches “{query.trim()}”.{' '}
          <button type="button" className="cursor-pointer text-accent-300 hover:text-accent-200" onClick={() => setQuery('')}>
            Show all types
          </button>
        </div>
      )}
    </div>
  );
}

function TypeCard({ type, active, onSelect, showGroup }: { type: MonitorType; active: boolean; onSelect: () => void; showGroup?: boolean }) {
  const meta = MONITOR_TYPE_META[type];
  const Icon = meta.icon;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      data-type={type}
      title={meta.description}
      onClick={onSelect}
      className={clsx(
        'group relative flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 pr-7 text-left transition-all',
        active ? 'border-accent-500/60 bg-accent-500/[0.08] ring-1 ring-accent-500/30' : 'border-zinc-800 bg-zinc-950/30 hover:border-zinc-700 hover:bg-zinc-900/60',
      )}
    >
      <div
        className={clsx(
          'flex size-7 shrink-0 items-center justify-center rounded-md transition-colors',
          active ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800/80 text-zinc-400 group-hover:text-zinc-200',
        )}
      >
        <Icon className="size-3.5" />
      </div>
      <div className="min-w-0">
        <div className={clsx('truncate text-[13px] font-medium', active ? 'text-zinc-50' : 'text-zinc-200')}>{meta.label}</div>
        <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-500">
          {showGroup && <span className="text-zinc-400">{meta.group} · </span>}
          {meta.description}
        </div>
      </div>
      {active && (
        <span className="absolute top-2.5 right-2.5 flex size-3.5 items-center justify-center rounded-full bg-accent-500 text-white">
          <Check className="size-2.5" />
        </span>
      )}
    </button>
  );
}

/** What the built-in checks do (protocol checks carry their own help in shared/protocols.ts). */
const BUILTIN_HELP: Partial<Record<MonitorType, string>> = {
  http: 'Sends the request and checks the status code, the keyword and every assertion, with DNS, connect, TLS, first-byte and download timings. Headers, a body, Basic or OAuth2 client-credentials auth, a client certificate (mTLS), a proxy and redirect limits are under the advanced options.',
  tcp: 'Opens a TCP connection to the port and closes it; with TLS it also completes a handshake. Fails when the connection is refused, times out or the handshake fails.',
  dns: 'Resolves the record and checks that every expected value is in the answer. Automatic uses the host’s resolver library; choose UDP, TCP or DNS over HTTPS to query a resolver directly, which also allows DS, DNSKEY, TLSA, HTTPS, SVCB and SSHFP records and DNSSEC validation.',
  ping: 'Sends ICMP echo requests with the system ping command and reports round-trip times and packet loss. Fails when the host does not answer or loses more packets than allowed.',
  tls: 'Completes a TLS handshake and inspects the certificate: trust chain, hostname, issuer and days until expiry. Goes down when the certificate is not trusted or expires within the threshold.',
  plugin: 'Runs a check type that an installed plugin adds, inside the plugin’s sandbox. The plugin can only reach the hosts it was approved for; the timeout below applies to every run.',
};

function testHint(type: MonitorType): string {
  if (type === 'heartbeat') return 'After saving you get a push URL. Call it from cron, CI or a worker on every successful run.';
  if (isProtocolType(type)) return 'Connect once with these settings and see what the server answered: versions, banners, handshake details, the result document and every assertion.';
  return type === 'mobile' ? 'Validate the Appium connection, installed build and steps before saving. Runs report the device and screenshots when captured.' : 'Validate URLs, assertions and credentials before you save. Results include timings, assertion outcomes and screenshots for browser checks.';
}

function TestPanel({
  type,
  from,
  run,
  pending,
  result,
  error,
}: {
  type: MonitorType;
  /** Name of the private location the test runs at; null for Opsvorn's own. */
  from: string | null;
  run: () => void;
  pending: boolean;
  result: TestOutcome | null;
  error: string | null;
}) {
  return (
    <SectionCard
      title="Test run"
      icon={<Beaker />}
      description={type === 'heartbeat' ? 'Heartbeats are pushed by your jobs, so there is nothing to run.' : `Run the check once${from ? ` from ${from}` : ''} without saving.`}
      actions={
        type !== 'heartbeat' && (
          <Button size="sm" icon={<Play />} onClick={run} loading={pending} data-testid="test-now">
            Test now
          </Button>
        )
      }
    >
      {pending ? (
        <div className="flex items-center gap-2 py-6 text-xs text-zinc-400">
          <Spinner className="size-4" /> Running {MONITOR_TYPE_META[type].label} check…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-3 text-xs text-rose-200">{error}</div>
      ) : result ? (
        <CheckDetailsView status={result.status} latencyMs={result.latencyMs} message={result.message} details={result.details} screenshot={result.screenshot} />
      ) : (
        <p className="py-2 text-xs leading-relaxed text-zinc-500">{testHint(type)}</p>
      )}
    </SectionCard>
  );
}

function MonitorEditor({
  source,
  mode,
  initialType,
  initialServiceId,
  prefill,
  mobileArea,
}: {
  source: MonitorDetail | null;
  mode: Mode;
  initialType: MonitorType;
  initialServiceId?: string;
  /** A telemetry definition linked from an explorer or dashboard (new monitors only). */
  prefill?: Prefill | null;
  mobileArea?: boolean;
}) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const [draft, setForm] = useState<FormDraft>(() => {
    const f = initialForm(source, mode, initialType);
    return source ? f : { ...f, serviceId: initialServiceId ?? null };
  });
  const [configs, setConfigs] = useState<Record<MonitorType, Cfg>>(() => {
    const base = structuredClone(DEFAULT_CONFIGS);
    if (source) base[source.type] = isTelemetryMonitorType(source.type) ? draftFromConfig(source.type, source.config ?? {}) : structuredClone(source.config ?? {});
    else if (prefill) base[initialType] = prefill.config;
    return base;
  });
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestOutcome | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [created, setCreated] = useState<Monitor | null>(null);

  const locations = useLocations();
  const services = useServices();
  const channels = useChannels();
  const providers = useProviders();
  const monitors = useMonitors();

  // A new monitor pages someone unless “no service” is picked on purpose.
  const form: FormState = { ...draft, serviceId: draft.serviceId ?? preferredDefault(services.data)?.id ?? '' };
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));
  const type = form.type;
  const config = configs[type];
  const setConfig = (c: Cfg) => {
    setConfigs((all) => ({ ...all, [type]: c }));
    if (type === 'mobile') {
      setError(null);
      setTestError(null);
    }
  };

  // Telemetry monitors (metric, log, APM, error tracking, composite) use the stepped editor.
  const teleType = isTelemetryMonitorType(type) ? type : null;
  const selfId = mode === 'edit' ? (source?.id ?? null) : null;
  const tele = useTelemetryPreview(teleType, teleType ? config : undefined, selfId);
  // Fields not filled in yet only show as errors once saving was tried.
  const [showAllIssues, setShowAllIssues] = useState(false);
  const allIssues = useMemo(() => (teleType ? telemetryIssues(teleType, config, selfId) : []), [teleType, config, selfId]);
  const shownIssues: DraftIssue[] = showAllIssues ? allIssues : allIssues.filter((i) => !i.missing);
  const pendingIssues = showAllIssues ? [] : allIssues.filter((i) => i.missing);
  const suggestedName = teleType ? suggestMonitorName(teleType, config, tele.query.data?.unit) : '';

  const pickType = (t: MonitorType) => {
    setForm((f) => ({
      ...f,
      type: t,
      timeoutSec: f.timeoutSec === timeoutFor(f.type) ? timeoutFor(t) : f.timeoutSec,
      failureThreshold: t === 'heartbeat' && f.failureThreshold === 2 ? 1 : f.type === 'heartbeat' && f.failureThreshold === 1 ? 2 : f.failureThreshold,
      intervalSeconds: t === 'heartbeat' && f.intervalSeconds === 60 ? 300 : f.type === 'heartbeat' && f.intervalSeconds === 300 ? 60 : f.intervalSeconds,
    }));
    setTestResult(null);
    setTestError(null);
    setError(null);
    setShowAllIssues(false);
  };

  const localLocation = locations.data?.find((l) => l.local);
  // A test runs where the monitor will: at Opsvorn's own location if that is one of them, else at a private one that is online.
  const chosenLocations = (locations.data ?? []).filter((l) => form.locations.includes(l.id));
  const testLocation = !chosenLocations.length || chosenLocations.some((l) => l.local) ? null : (chosenLocations.find((l) => l.online) ?? chosenLocations[0]!);
  const locationOptions = (locations.data ?? []).map((l) => ({
    value: l.id,
    label: l.name,
    hint: [l.region, l.local ? 'built-in' : l.online ? 'online' : 'offline'].filter(Boolean).join(' · '),
    icon: <MapPin className={l.online || l.local ? 'text-emerald-400' : 'text-zinc-500'} />,
  }));
  const allTags = useMemo(() => [...new Set((monitors.data ?? []).flatMap((m) => m.tags))].sort(), [monitors.data]);
  const dependencyOptions = (monitors.data ?? [])
    .filter((m) => m.id !== (mode === 'edit' ? source?.id : undefined))
    .map((m) => ({ value: m.id, label: m.name, hint: MONITOR_TYPE_META[m.type]?.label }));
  const channelOptions = (channels.data ?? []).map((c) => ({
    value: c.id,
    label: c.name,
    hint: `${providerLabel(providers.data, c.type)}${c.enabled ? '' : ' · disabled'}`,
    icon: <ProviderIcon type={c.type} size="sm" />,
  }));

  const locationCount = type === 'heartbeat' ? 1 : Math.max(1, form.locations.length);
  const interval = form.intervalSeconds ?? 60;
  const detectionSec =
    type === 'heartbeat'
      ? interval + Number((config.graceSeconds as number | undefined) ?? 0)
      : interval + Math.max(0, (form.failureThreshold ?? 1) - 1) * (form.retryIntervalSeconds ?? interval);

  const payload = (): MonitorInput => {
    if (teleType) {
      // Evaluated by the engine: no locations, retries or latency thresholds; the window smooths.
      const body: MonitorInput = {
        name: form.name.trim() || suggestedName,
        description: form.description.trim(),
        intervalSeconds: form.intervalSeconds ?? 60,
        config: buildTelemetryConfig(teleType, config),
        locations: [],
        failureThreshold: 1,
        recoveryThreshold: 1,
        minFailingLocations: 1,
        retryIntervalSeconds: null,
        degradedThresholdMs: null,
        serviceId: form.serviceId || null,
        severity: form.severity,
        channelIds: form.channelIds,
        renotifyMinutes: form.renotifyMinutes,
        dependsOn: form.dependsOn,
        tags: form.tags,
        runbookUrl: form.runbookUrl.trim() || null,
        autoResolve: form.autoResolve,
      };
      if (mode !== 'edit') {
        body.type = type;
        body.enabled = form.enabled;
      }
      return body;
    }
    const body: MonitorInput = {
      name: form.name.trim(),
      description: form.description.trim(),
      intervalSeconds: form.intervalSeconds ?? 60,
      timeoutMs: Math.round((form.timeoutSec ?? timeoutFor(type)) * 1000),
      config: buildConfig(type, config),
      locations: type === 'heartbeat' ? [] : form.locations,
      failureThreshold: form.failureThreshold ?? 1,
      recoveryThreshold: form.recoveryThreshold ?? 1,
      minFailingLocations: Math.min(form.minFailingLocations ?? 1, Math.max(1, form.locations.length)),
      retryIntervalSeconds: form.retryIntervalSeconds,
      degradedThresholdMs: type === 'heartbeat' ? null : form.degradedThresholdMs,
      serviceId: form.serviceId || null,
      severity: form.severity,
      channelIds: form.channelIds,
      renotifyMinutes: form.renotifyMinutes,
      dependsOn: form.dependsOn,
      tags: form.tags,
      runbookUrl: form.runbookUrl.trim() || null,
      autoResolve: form.autoResolve,
    };
    if (mode !== 'edit') {
      body.type = type;
      body.enabled = form.enabled;
    }
    return body;
  };

  const validate = (): string | null => {
    if (teleType) {
      if (allIssues.length) return allIssues[0].message;
      if (form.runbookUrl.trim() && !/^https?:\/\/\S+$/i.test(form.runbookUrl.trim())) return 'The runbook URL must be a valid http(s) URL';
      return null;
    }
    if (!form.name.trim()) return 'Give the monitor a name';
    const cfgError = validateConfig(type, buildConfig(type, config));
    if (cfgError) return cfgError;
    if (!form.intervalSeconds || form.intervalSeconds < 1) return 'Set a check interval';
    if (form.timeoutSec !== null && (form.timeoutSec < 0.5 || form.timeoutSec > 300)) return 'Timeout must be between 0.5 and 300 seconds';
    if (form.runbookUrl.trim() && !/^https?:\/\/\S+$/i.test(form.runbookUrl.trim())) return 'The runbook URL must be a valid http(s) URL';
    return null;
  };

  const save = useAction((body: MonitorInput) => (mode === 'edit' ? api.updateMonitor(source!.id, body) : api.createMonitor(body)), {
    invalidate: ['monitors', 'monitor', 'overview', 'synthetics'],
    onSuccess: (m) => {
      if (mode === 'edit') {
        toast.success(m.type === 'mobile' ? 'Mobile test saved' : 'Changes saved');
        navigate(mobileArea ? `/mobile-tests/${m.id}` : m.type === 'mobile' ? `/synthetics/tests/${m.id}` : `/monitors/${m.id}`);
      } else if (m.type === 'heartbeat') {
        setCreated(m);
      } else {
        toast.success(m.type === 'mobile' ? 'Mobile test created' : 'Monitor created', { description: m.type === 'mobile' && !m.enabled ? 'The test is paused.' : 'The first check is running now.' });
        navigate(mobileArea ? `/mobile-tests/${m.id}` : m.type === 'mobile' ? `/synthetics/tests/${m.id}` : `/monitors/${m.id}`);
      }
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const test = useAction(
    () =>
      api.testMonitor({
        type,
        config: buildConfig(type, config),
        // The test endpoint caps timeouts at 120 s (monitors themselves allow up to 300 s).
        timeoutMs: Math.min(Math.round((form.timeoutSec ?? timeoutFor(type)) * 1000), 120_000),
        monitorId: mode === 'edit' ? source?.id : undefined,
        locationId: testLocation?.id,
      }),
    {
      silent: true,
      onSuccess: (r) => {
        setTestResult(r);
        setTestError(null);
      },
      onError: (err) => {
        setTestResult(null);
        setTestError(errorMessage(err));
      },
    },
  );

  const runTest = () => {
    const cfgError = validateConfig(type, buildConfig(type, config));
    if (cfgError) {
      setTestResult(null);
      setTestError(cfgError);
      return;
    }
    setTestError(null);
    test.mutate();
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const v = validate();
    setError(v);
    if (teleType) setShowAllIssues(true);
    if (v) {
      toast.error(v);
      if (teleType && allIssues.length) jumpToStep(issueStepNumber(teleType, allIssues[0]));
      return;
    }
    save.mutate(payload());
  };

  const cancelTo = mobileArea ? (mode === 'edit' && source ? `/mobile-tests/${source.id}` : '/mobile-tests') : mode === 'edit' && source ? `/monitors/${source.id}` : '/monitors';
  const Editor = isProtocolType(type) ? null : { http: HttpEditor, tcp: TcpEditor, dns: DnsEditor, ping: PingEditor, tls: TlsEditor, heartbeat: HeartbeatEditor, api: ApiEditor, plugin: PluginCheckEditor }[type as SyntheticEditorType];
  const targetTitle = isProtocolType(type)
    ? 'Connection'
    : ({ http: 'Request', api: 'Test steps', browser: 'User journey', mobile: 'Mobile journey', heartbeat: 'Heartbeat', tcp: 'Target', dns: 'Query', ping: 'Target', tls: 'Certificate', plugin: 'Plugin check' } as Partial<Record<MonitorType, string>>)[type];
  const builtinHelp = BUILTIN_HELP[type];
  const pushUrl = created ? (created.pushUrl ?? `${window.location.origin}/api/v1/hb/${created.heartbeatToken}`) : '';

  // Fields shared by every monitor type (laid out differently for telemetry monitors).
  const tagsField = (
    <Field label="Tags" hint="Group and filter monitors, e.g. prod, team-payments">
      <TagInput value={form.tags} onChange={(v) => set('tags', v)} suggestions={allTags} />
    </Field>
  );
  const descriptionField = (
    <Field label="Description">
      <Textarea rows={2} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="What does this check cover? Who owns it?" maxLength={2000} />
    </Field>
  );
  const severityField = (
    <Field label="Severity" hint={teleType ? 'Of alerts; warnings open as warning' : undefined}>
      <Select value={form.severity} options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} onChange={(e) => set('severity', e.target.value as Severity)} />
    </Field>
  );
  const renotifyField = (
    <Field label="Remind every" hint={teleType ? 'Repeat notifications while alerting' : 'Repeat notifications while down'}>
      <NumberInput value={form.renotifyMinutes} min={1} max={10080} suffix="min" placeholder="Never" onChange={(v) => set('renotifyMinutes', v)} />
    </Field>
  );
  const serviceField = (
    <Field label="Service" hint={teleType ? 'Alerts open on the service and page its escalation policy' : 'Down events open an alert and page the service’s escalation policy'}>
      <Select
        value={form.serviceId}
        placeholder="No service — notify channels only"
        options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
        onChange={(e) => set('serviceId', e.target.value)}
      />
    </Field>
  );
  const channelsField = (
    <Field label="Notification channels" hint={teleType ? 'Sent on alert, warning, no data and recovery' : 'Sent on down, degraded and recovery'}>
      <MultiSelect options={channelOptions} value={form.channelIds} onChange={(v) => set('channelIds', v)} placeholder="None" emptyText="No channels configured" />
    </Field>
  );
  const dependsField = (
    <Field label="Depends on" hint="Suppress alerts while any of these monitors is down">
      <MultiSelect options={dependencyOptions} value={form.dependsOn} onChange={(v) => set('dependsOn', v)} placeholder="No dependencies" emptyText="No other monitors" />
    </Field>
  );
  const runbookField = (
    <Field label="Runbook URL" hint="Linked from alerts and notifications">
      <Input type="url" value={form.runbookUrl} onChange={(e) => set('runbookUrl', e.target.value)} placeholder="https://wiki.example.com/…" />
    </Field>
  );
  const toggles = (
    <div className="flex flex-wrap gap-x-10 gap-y-3">
      <Toggle
        checked={form.autoResolve}
        onChange={(v) => set('autoResolve', v)}
        label="Auto-resolve alerts"
        description={teleType ? 'Resolve alerts when what triggered them recovers' : 'Resolve the open alert when the monitor recovers'}
      />
      {mode !== 'edit' && <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} label="Start immediately" description="Turn off to create the monitor paused" />}
    </div>
  );
  const footer = (
    <>
      {error && (
        <div role="alert" className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}
      <div className="mt-5 flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-5">
        <ButtonLink to={cancelTo} variant="ghost">
          Cancel
        </ButtonLink>
        <Button type="submit" variant="primary" icon={<Save />} loading={save.isPending}>
          {mode === 'edit' ? 'Save changes' : mobileArea ? 'Create mobile test' : 'Create monitor'}
        </Button>
      </div>
    </>
  );

  const serviceName = services.data?.find((s) => s.id === form.serviceId)?.name;
  const notifyParts = [
    form.serviceId ? `Page ${serviceName ?? 'the service'} on-call` : null,
    form.channelIds.length ? `${form.channelIds.length} channel${form.channelIds.length === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  const paging: ReactNode = (
    <div className="flex flex-col gap-4 border-t border-zinc-800/70 pt-5" data-testid="paging">
      <div>
        <h4 className="text-[13px] font-medium text-zinc-100">Who is notified</h4>
        <p className="mt-0.5 text-xs text-zinc-500">Alerts page the service’s on-call through its escalation policy; channels hear about every state change.</p>
      </div>
      <FormGrid>
        {serviceField}
        {channelsField}
      </FormGrid>
      <FormGrid cols={3}>
        {severityField}
        {renotifyField}
        {runbookField}
      </FormGrid>
      <FormGrid>
        {tagsField}
        {dependsField}
      </FormGrid>
      {descriptionField}
      {toggles}
    </div>
  );

  return (
    <>
      <PageHeader
        title={mode === 'edit' ? `Edit ${source?.name ?? 'monitor'}` : mode === 'clone' ? 'Duplicate monitor' : mobileArea ? 'Create mobile test' : 'Create monitor'}
        description={
          mode === 'edit'
            ? teleType
              ? 'Changes apply from the next evaluation.'
              : 'Changes apply from the next check.'
            : mobileArea ? 'Configure a native Android or iOS journey on an Appium server or device cloud.' : 'Check websites, APIs, user journeys, certificates, databases, mail servers, brokers and jobs, or alert on metrics, logs, events, traces, errors and other monitors.'
        }
        back={{ to: cancelTo, label: mobileArea ? (mode === 'edit' ? 'Mobile test' : 'Mobile app tests') : mode === 'edit' ? 'Monitor' : 'Monitors' }}
        actions={
          <>
            <ButtonLink to={cancelTo} variant="ghost">
              Cancel
            </ButtonLink>
            <Button variant="primary" icon={<Save />} loading={save.isPending} onClick={() => submit()}>
              {mode === 'edit' ? 'Save changes' : mobileArea ? 'Create mobile test' : 'Create monitor'}
            </Button>
          </>
        }
      />
      <form onSubmit={submit} className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_400px]" noValidate>
        <div className="flex min-w-0 flex-col gap-5">
          <Card className="p-4 sm:p-5">
            <TypePicker value={type} onChange={pickType} locked={mode === 'edit'} />
          </Card>

          {teleType && prefill?.notice && initialType === type && (
            <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200">
              <Info className="mt-px size-3.5 shrink-0" />
              {prefill.notice}
            </div>
          )}

          {teleType ? (
            <Card className="px-4 py-5 sm:px-6" data-testid="telemetry-editor">
              <TelemetryEditor
                key={teleType}
                type={teleType}
                draft={config}
                onDraft={setConfig}
                selfId={selfId}
                issues={shownIssues}
                tele={tele}
                intervalSeconds={form.intervalSeconds ?? 60}
                onInterval={(v) => set('intervalSeconds', v)}
                name={form.name}
                onName={(v) => set('name', v)}
                nameError={null}
                suggestedName={suggestedName}
                monitorUrl={`${window.location.origin}/monitors/${selfId ?? '<id>'}`}
                paging={paging}
              />
              {footer}
            </Card>
          ) : (
            <Card className="px-4 py-5 sm:px-6">
              <FormSection title="Basics" description="How this monitor appears in lists, alerts and notifications.">
                <FormGrid>
                  <Field label="Name" required htmlFor="monitor-name">
                    <Input id="monitor-name" name="name" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder={type === 'mobile' ? 'Checkout mobile app' : 'Checkout API'} maxLength={200} />
                  </Field>
                  {tagsField}
                </FormGrid>
                {descriptionField}
              </FormSection>

              <FormSection title={targetTitle} description={MONITOR_TYPE_META[type].description}>
                {type === 'browser' ? (
                  <BrowserEditor key={`browser-${type}`} config={config} onChange={setConfig} isAdmin={isAdmin} />
                ) : type === 'mobile' ? (
                  <MobileEditor key={type} config={config} onChange={setConfig} />
                ) : isProtocolType(type) ? (
                  <ProtocolEditor key={type} type={type} config={config} onChange={setConfig} />
                ) : Editor ? (
                  <>
                    {builtinHelp && <CheckHelp>{builtinHelp}</CheckHelp>}
                    <Editor key={type} config={config} onChange={setConfig} />
                  </>
                ) : null}
              </FormSection>

              <FormSection
                title={type === 'heartbeat' ? 'Schedule' : 'Frequency & locations'}
                description={type === 'heartbeat' ? 'How often your job is expected to ping.' : 'How often to check and from where. Multiple locations reduce false alarms.'}
              >
                <FormGrid>
                  <Field label={type === 'heartbeat' ? 'Expected every' : 'Check every'} required>
                    <div className="flex flex-col gap-1.5">
                      <NumberInput value={form.intervalSeconds} min={1} max={86400} suffix="sec" onChange={(v) => set('intervalSeconds', v)} />
                      <PresetChips presets={type === 'heartbeat' ? HEARTBEAT_PRESETS : INTERVAL_PRESETS} value={form.intervalSeconds} onPick={(v) => set('intervalSeconds', v)} />
                    </div>
                  </Field>
                  {type !== 'heartbeat' && (
                    <Field label="Timeout" hint={`Default ${timeoutFor(type)}s for ${MONITOR_TYPE_META[type].label}`}>
                      <NumberInput value={form.timeoutSec} min={0.5} max={300} step={0.5} suffix="sec" onChange={(v) => set('timeoutSec', v)} />
                    </Field>
                  )}
                </FormGrid>
                {type !== 'heartbeat' && (
                  <FormGrid>
                    <Field
                      label="Locations"
                      hint={form.locations.length ? `${form.locations.length} selected` : `Runs from ${localLocation?.name ?? 'the built-in location'} when none are selected`}
                    >
                      <MultiSelect
                        options={locationOptions}
                        value={form.locations}
                        onChange={(v) => set('locations', v)}
                        placeholder={`Default · ${localLocation?.name ?? 'Local'}`}
                        emptyText="No locations yet"
                      />
                    </Field>
                    {form.locations.length > 1 && (
                      <Field label="Down when failing in" hint="Number of locations that must fail before the monitor is down">
                        <NumberInput
                          value={form.minFailingLocations}
                          min={1}
                          max={form.locations.length}
                          suffix={`of ${form.locations.length}`}
                          onChange={(v) => set('minFailingLocations', v)}
                        />
                      </Field>
                    )}
                  </FormGrid>
                )}
              </FormSection>

              <FormSection title="Alerting" description="When the monitor changes state and who hears about it.">
                <FormGrid cols={3}>
                  <Field label="Failures before down" hint="Consecutive failed checks">
                    <NumberInput value={form.failureThreshold} min={1} max={100} onChange={(v) => set('failureThreshold', v)} />
                  </Field>
                  <Field label="Successes before up" hint="Consecutive passing checks">
                    <NumberInput value={form.recoveryThreshold} min={1} max={100} onChange={(v) => set('recoveryThreshold', v)} />
                  </Field>
                  {type !== 'heartbeat' ? (
                    <Field label="Retry interval" hint="Check faster while failing">
                      <NumberInput value={form.retryIntervalSeconds} min={1} max={86400} suffix="sec" placeholder="Same as interval" onChange={(v) => set('retryIntervalSeconds', v)} />
                    </Field>
                  ) : (
                    <div />
                  )}
                </FormGrid>
                <FormGrid cols={3}>
                  {type !== 'heartbeat' && (
                    <Field label="Degraded above" hint="Latency that marks the monitor degraded">
                      <NumberInput value={form.degradedThresholdMs} min={1} max={600000} suffix="ms" placeholder="Off" onChange={(v) => set('degradedThresholdMs', v)} />
                    </Field>
                  )}
                  {severityField}
                  {renotifyField}
                </FormGrid>
                <FormGrid>
                  {serviceField}
                  {channelsField}
                  {dependsField}
                  {runbookField}
                </FormGrid>
                {toggles}
              </FormSection>
              {footer}
            </Card>
          )}
        </div>

        <aside className="flex min-w-0 flex-col gap-5 xl:sticky xl:top-20">
          {teleType ? (
            <TelemetrySummary
              type={teleType}
              draft={config}
              intervalSeconds={form.intervalSeconds ?? 60}
              tele={tele}
              issues={shownIssues}
              pending={pendingIssues}
              notify={notifyParts.length ? notifyParts.join(' + ') : null}
            />
          ) : (
            <>
              <TestPanel type={type} from={testLocation?.name ?? null} run={runTest} pending={test.isPending} result={testResult} error={testError} />
              <SectionCard title="Summary" bodyClassName="p-4">
                <ul className="flex flex-col gap-2.5 text-xs text-zinc-400">
                  <li className="flex justify-between gap-3">
                    <span>{type === 'heartbeat' ? 'Expected ping' : 'Checks'}</span>
                    <span className="text-right text-zinc-200">
                      every {formatDuration(interval)}
                      {type !== 'heartbeat' && ` from ${locationCount} location${locationCount === 1 ? '' : 's'}`}
                    </span>
                  </li>
                  {type !== 'heartbeat' && (
                    <li className="flex justify-between gap-3">
                      <span>Runs per day</span>
                      <span className="tabular text-zinc-200">{Math.round((86400 / Math.max(interval, 1)) * locationCount).toLocaleString()}</span>
                    </li>
                  )}
                  <li className="flex justify-between gap-3">
                    <span>Worst-case detection</span>
                    <span className="text-zinc-200">≈ {formatDuration(detectionSec)}</span>
                  </li>
                  {form.degradedThresholdMs && type !== 'heartbeat' ? (
                    <li className="flex justify-between gap-3">
                      <span>Degraded above</span>
                      <span className="text-zinc-200">{formatMs(form.degradedThresholdMs)}</span>
                    </li>
                  ) : null}
                  <li className="flex justify-between gap-3">
                    <span>On down</span>
                    <span className="text-right text-zinc-200">
                      {[form.serviceId ? 'page on-call' : null, form.channelIds.length ? `${form.channelIds.length} channel${form.channelIds.length === 1 ? '' : 's'}` : null]
                        .filter(Boolean)
                        .join(' + ') || <span className="text-amber-300">nobody is notified</span>}
                    </span>
                  </li>
                </ul>
              </SectionCard>
            </>
          )}
        </aside>
      </form>

      <Modal
        open={Boolean(created)}
        onClose={() => created && navigate(`/monitors/${created.id}`)}
        size="lg"
        icon={<HeartPulse />}
        title="Heartbeat monitor created"
        description="Point your job at this URL. The monitor stays pending until the first ping arrives."
        footer={
          <Button variant="primary" onClick={() => created && navigate(`/monitors/${created.id}`)}>
            Go to monitor
          </Button>
        }
      >
        {created && <HeartbeatInstructions pushUrl={pushUrl} />}
      </Modal>
    </>
  );
}

export default function MonitorForm({ mobileArea = false }: { mobileArea?: boolean }) {
  const { id } = useParams();
  const [params] = useSearchParams();
  const cloneId = params.get('clone') ?? undefined;
  const typeParam = params.get('type') as MonitorType | null;
  const mode: Mode = id ? 'edit' : cloneId ? 'clone' : 'new';
  const sourceId = id ?? cloneId;
  const source = useMonitor(sourceId);
  useDocumentTitle(mode === 'edit' ? `Edit ${source.data?.name ?? 'monitor'}` : mobileArea ? 'New mobile test' : 'New monitor');
  const canEdit = useCan('responder');

  if (!canEdit) {
    return <ErrorState denied error={new Error('You need the responder role or higher to create or edit monitors.')} />;
  }
  if (sourceId && source.isLoading) return <LoadingState />;
  if (sourceId && source.error) return <ErrorState error={source.error} onRetry={() => void source.refetch()} />;
  if (mobileArea && source.data && source.data.type !== 'mobile') return <NotFound />;
  const initialType = mobileArea ? 'mobile' : typeParam && (MONITOR_TYPES as readonly string[]).includes(typeParam) ? typeParam : 'http';
  const prefill = mode === 'new' && isTelemetryMonitorType(initialType) ? readPrefill(initialType, params) : null;
  return (
    <MonitorEditor
      key={`${mode}:${sourceId ?? ''}:${initialType}:${params.get('def') ?? ''}:${params.get('q') ?? ''}`}
      source={source.data ?? null}
      mode={mode}
      initialType={initialType}
      initialServiceId={params.get('serviceId') ?? undefined}
      prefill={prefill}
      mobileArea={mobileArea}
    />
  );
}
