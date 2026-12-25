import { Code2, Flame, GitCompareArrows, KeyRound, List, Search, Terminal, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { ProfiledService } from '@shared/profiling';
import { profileTypeInfo } from '@shared/profiling';
import { CodeBlock, PageHeader, Tabs } from '../../components/data';
import { Input, SegmentedControl, type SelectOption } from '../../components/form';
import { Badge, type BadgeTone, ButtonLink, Card } from '../../components/ui';
import { useDebounced } from '../../lib/hooks';
import { useIntakeSetup } from './api';

export type ProfilingTab = 'explorer' | 'compare' | 'profiles';

/** Parameters carried over when switching between the profiler tabs. */
const SHARED_PARAMS = ['t', 'from', 'to', 'service', 'type', 'env'];

export function ProfilingHeader({ tab, actions }: { tab: ProfilingTab; actions?: ReactNode }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const go = (v: ProfilingTab) => {
    const keep = new URLSearchParams();
    for (const k of SHARED_PARAMS) {
      const val = params.get(k);
      if (val) keep.set(k, val);
    }
    const qs = keep.toString();
    navigate(`${v === 'explorer' ? '/profiling' : `/profiling/${v}`}${qs ? `?${qs}` : ''}`);
  };
  return (
    <>
      <PageHeader
        icon={<Flame />}
        title="Profiler"
        description="Always-on code profiles from every service: see which functions burn CPU, allocate memory or wait on locks, and what changed between versions."
        actions={actions}
        className="mb-4"
      />
      <Tabs<ProfilingTab>
        className="mb-4"
        value={tab}
        onChange={go}
        tabs={[
          { value: 'explorer', label: 'Explorer', icon: <Flame /> },
          { value: 'compare', label: 'Compare', icon: <GitCompareArrows /> },
          { value: 'profiles', label: 'Profiles', icon: <List /> },
        ]}
      />
    </>
  );
}

/** Search params as page state (replace, so typing does not flood the history). */
export function useUrlState() {
  const [params, setParams] = useSearchParams();
  const get = useCallback((k: string) => params.get(k) ?? '', [params]);
  const set = useCallback(
    (patch: Record<string, string | number | null | undefined>, push = false) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === undefined || v === '') next.delete(k);
            else next.set(k, String(v));
          }
          return next;
        },
        { replace: !push },
      ),
    [setParams],
  );
  return { get, set, params };
}

/** A search box mirrored (debounced) into the `q` search param so links keep the highlight. */
export function useSearchParamState(key = 'q') {
  const { get, set } = useUrlState();
  const [search, setSearch] = useState(() => get(key));
  const debounced = useDebounced(search, 300);
  const current = get(key);
  useEffect(() => {
    if (debounced !== current) set({ [key]: debounced });
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps
  return { search, setSearch, debounced };
}

/** Keeps a value that may be missing from a picker's options (e.g. from a shared link). */
export function withValue(values: string[], value: string) {
  return value && !values.includes(value) ? [value, ...values] : values;
}

/** Function search for flame graphs: a substring, or a /regex/. */
export function FunctionSearch({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Input
      inputSize="sm"
      aria-label="Search functions"
      leading={<Search />}
      trailing={
        value ? (
          <button type="button" aria-label="Clear search" className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={() => onChange('')}>
            <X className="size-3.5" />
          </button>
        ) : undefined
      }
      value={value}
      placeholder="Search functions or files · /regex/"
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && value) {
          e.stopPropagation();
          onChange('');
        }
      }}
      className="w-full sm:w-96"
    />
  );
}

// ---------------------------------------------------------------- types and services

export function typeLabel(type: string, unit?: string) {
  return profileTypeInfo(type, unit).label;
}

/** Profile types most people look for first. */
const TYPE_ORDER = ['cpu', 'wall', 'alloc-space', 'inuse-space', 'alloc-objects', 'inuse-objects', 'lock-time', 'lock-count', 'block-time', 'block-count', 'exceptions', 'goroutines', 'threads'];

export function sortTypes<T extends { type: string }>(types: T[]): T[] {
  const rank = (t: string) => {
    const i = TYPE_ORDER.indexOf(t);
    return i < 0 ? TYPE_ORDER.length : i;
  };
  return [...types].sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type));
}

export function defaultType(service: ProfiledService | undefined): string {
  return service ? (sortTypes(service.types)[0]?.type ?? 'cpu') : 'cpu';
}

export function typeOptions(service: ProfiledService | undefined): SelectOption[] {
  return sortTypes(service?.types ?? []).map((t) => ({ value: t.type, label: typeLabel(t.type, t.unit) }));
}

const RUNTIMES: Record<string, { label: string; tone: BadgeTone }> = {
  go: { label: 'Go', tone: 'sky' },
  java: { label: 'Java', tone: 'orange' },
  python: { label: 'Python', tone: 'amber' },
  node: { label: 'Node.js', tone: 'emerald' },
  ruby: { label: 'Ruby', tone: 'rose' },
  dotnet: { label: '.NET', tone: 'violet' },
  php: { label: 'PHP', tone: 'accent' },
  rust: { label: 'Rust', tone: 'orange' },
  ebpf: { label: 'eBPF', tone: 'slate' },
};

export function runtimeLabel(runtime: string) {
  return RUNTIMES[runtime]?.label ?? runtime;
}

export function RuntimeBadge({ runtime, className }: { runtime: string; className?: string }) {
  if (!runtime) return null;
  const r = RUNTIMES[runtime];
  return (
    <Badge tone={r?.tone ?? 'neutral'} className={className}>
      {r?.label ?? runtime}
    </Badge>
  );
}

/** A thin horizontal bar for share columns. */
export function ShareBar({ value, max, tone = 'accent', className }: { value: number; max: number; tone?: 'accent' | 'amber' | 'rose' | 'emerald' | 'zinc'; className?: string }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  const color = { accent: 'bg-accent-400/70', amber: 'bg-amber-400/70', rose: 'bg-rose-400/70', emerald: 'bg-emerald-400/70', zinc: 'bg-zinc-500/70' }[tone];
  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full bg-zinc-800/80 ${className ?? ''}`}>
      <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

// ---------------------------------------------------------------- setup guide

type Guide = 'datadog' | 'pyroscope' | 'http';

/** How to send profiles, shown while no service has sent any. */
export function SetupGuide() {
  const setup = useIntakeSetup();
  const [guide, setGuide] = useState<Guide>('datadog');
  const base = (setup.data?.baseUrl || window.location.origin).replace(/\/+$/, '');
  const key = '<INGEST_KEY>';
  const code: Record<Guide, { intro: ReactNode; blocks: Array<{ label: string; code: string }> }> = {
    datadog: {
      intro: (
        <>
          Datadog tracing libraries upload pprof profiles through the Datadog Agent. Point the Agent&apos;s profiling proxy at Opsvorn and enable the profiler in each service. Go, Python,
          Node.js, Ruby, .NET and PHP are supported; Java (JFR) uploads are skipped.
        </>
      ),
      blocks: [
        { label: 'datadog.yaml', code: `api_key: ${key}\napm_config:\n  enabled: true\n  profiling_dd_url: ${base}/api/v2/profile` },
        { label: 'Agent container (environment)', code: `DD_API_KEY=${key}\nDD_APM_PROFILING_DD_URL=${base}/api/v2/profile` },
        { label: 'Each service', code: 'DD_PROFILING_ENABLED=true\nDD_SERVICE=checkout\nDD_ENV=prod\nDD_VERSION=1.4.2' },
      ],
    },
    pyroscope: {
      intro: <>Pyroscope SDKs push to Opsvorn&apos;s Pyroscope-compatible /ingest endpoint. Use the ingest key as the basic-auth password; tags become filters.</>,
      blocks: [
        {
          label: 'Go',
          code: `pyroscope.Start(pyroscope.Config{\n  ApplicationName:   "checkout",\n  ServerAddress:     "${base}",\n  BasicAuthUser:     "opsvorn",\n  BasicAuthPassword: "${key}",\n  Tags:              map[string]string{"env": "prod", "version": "1.4.2"},\n})`,
        },
        {
          label: 'Python',
          code: `pyroscope.configure(\n    application_name="search",\n    server_address="${base}",\n    basic_auth_username="opsvorn",\n    basic_auth_password="${key}",\n    tags={"env": "prod", "version": "2.0.1"},\n)`,
        },
      ],
    },
    http: {
      intro: <>Upload pprof files (gzipped or not), folded stacks or Chrome / Node.js .cpuprofile files directly.</>,
      blocks: [
        { label: 'pprof', code: `curl -X POST "${base}/v1/profiles?service=checkout&env=prod&version=1.4.2" \\\n  -H "Authorization: Bearer ${key}" \\\n  --data-binary @cpu.pb.gz` },
        {
          label: 'Folded stacks (perf, async-profiler, py-spy --format raw)',
          code: `curl -X POST "${base}/v1/profiles?service=search&type=cpu&sampleRate=100" \\\n  -H "Authorization: Bearer ${key}" -H "Content-Type: text/plain" \\\n  --data-binary @stacks.folded`,
        },
        {
          label: 'Node.js --cpu-prof',
          code: `node --cpu-prof server.js\ncurl -X POST "${base}/v1/profiles?service=frontend&runtime=node" \\\n  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\\n  --data-binary @CPU.*.cpuprofile`,
        },
      ],
    },
  };
  const g = code[guide];
  return (
    <Card className="mx-auto max-w-3xl">
      <div className="flex flex-col items-center px-6 pt-10 pb-6 text-center">
        <div className="relative mb-4">
          <div className="absolute inset-0 rounded-2xl bg-orange-500/15 blur-xl" />
          <div className="relative flex size-11 items-center justify-center rounded-xl border border-zinc-700/70 bg-gradient-to-b from-zinc-800 to-zinc-900 text-orange-300 shadow-lg shadow-black/40">
            <Flame className="size-5" />
          </div>
        </div>
        <h2 className="text-base font-semibold text-zinc-100">No profiles yet</h2>
        <p className="mt-1.5 max-w-lg text-[13px] leading-relaxed text-zinc-500">
          Send continuous profiles with the Datadog profilers, a Pyroscope SDK or plain pprof files. Profiles show up here within a minute, linked to their service, version
          and traces.
        </p>
      </div>
      <div className="border-t border-zinc-800/70 px-6 py-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl<Guide>
            value={guide}
            onChange={setGuide}
            options={[
              { value: 'datadog', label: 'Datadog profilers', icon: <Code2 /> },
              { value: 'pyroscope', label: 'Pyroscope SDK', icon: <Flame /> },
              { value: 'http', label: 'pprof / HTTP', icon: <Terminal /> },
            ]}
          />
          <ButtonLink to="/data-sources/keys" size="sm" icon={<KeyRound />}>
            Ingest keys
          </ButtonLink>
        </div>
        <p className="mb-3 text-xs leading-relaxed text-zinc-400">{g.intro}</p>
        <div className="flex flex-col gap-3">
          {g.blocks.map((b) => (
            <CodeBlock key={b.label} label={b.label} code={b.code} />
          ))}
        </div>
        <p className="mt-4 text-xs text-zinc-500">
          Replace <span className="font-mono text-zinc-300">{key}</span> with a key from{' '}
          <Link to="/data-sources/keys" className="text-accent-300 hover:text-accent-200">
            Data sources › Ingest keys
          </Link>
          . Profiles tagged with trace span ids light up the <span className="text-zinc-300">Code hotspots</span> tab of traces.
        </p>
      </div>
    </Card>
  );
}
