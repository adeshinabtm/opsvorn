import type { IntakeSetup, SourceSummary } from '@shared/intake';
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, ArrowUpRight, Cable, CircleCheck, Database, Info, KeyRound, Send, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatBytes, formatCompact, formatNumber, formatTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { linuxCommandWith } from '../agent/install';
import { intakeApi, sendTestEvent, type TestEventResult, useIngestKeys, useTelemetrySetup, useTelemetrySources } from './api';
import { GUIDES, KEY_PLACEHOLDER, sourceGuideGroups, type SourceGuide } from './guides';
import { isLive, LiveBadge, SignalBadges, SourceName, sourceLabel, StepNumber } from './parts';

export default function GetStarted() {
  useDocumentTitle('Get started · Data sources');
  return <SourceSetup />;
}

export function SourceSetup({ guides = GUIDES }: { guides?: SourceGuide[] }) {
  const setup = useTelemetrySetup();
  const sources = useTelemetrySources();
  const [params, setParams] = useSearchParams();
  const guide = guides.find((g) => g.id === params.get('source')) ?? guides[0]!;
  const scoped = guides !== GUIDES;
  const visible = scoped ? sources.data?.filter((s) => guides.some((g) => g.source === s.source)) : sources.data;
  const [created, setCreated] = useState<{
    name: string;
    token: string;
  } | null>(null);

  const select = (id: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('source', id);
        return next;
      },
      { replace: true },
    );

  return (
    <div className="flex flex-col gap-5">
      {!scoped && <OverviewStats sources={visible} />}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[264px_minmax(0,1fr)]">
        <SourcePicker guides={guides} selected={guide.id} onSelect={select} sources={visible} />
        {setup.isLoading ? (
          <Card>
            <LoadingState />
          </Card>
        ) : setup.error || !setup.data ? (
          <Card>
            <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />
          </Card>
        ) : (
          <GuidePanel key={guide.id} guide={guide} setup={setup.data} created={created} onCreated={setCreated} sources={visible} />
        )}
      </div>
      <ConnectedSources sources={visible} loading={sources.isLoading} error={sources.error} onRetry={() => void sources.refetch()} />
    </div>
  );
}

function OverviewStats({ sources }: { sources: SourceSummary[] | undefined }) {
  const list = sources ?? [];
  const live = list.filter((s) => isLive(s.lastSeenAt)).length;
  const lastHour = list.reduce((n, s) => n + s.lastHour, 0);
  const lastDay = list.reduce((n, s) => n + s.lastDay, 0);
  const bytes = list.reduce((n, s) => n + s.bytesLastDay, 0);
  const rejected = list.reduce((n, s) => n + s.rejectedLastDay, 0);
  const dash = sources ? undefined : '—';
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat
        label="Sources reporting"
        icon={<Cable />}
        tone={live ? 'emerald' : 'neutral'}
        value={dash ?? `${live} / ${list.length}`}
        sub={list.length ? 'live in the last 5 minutes / seen in 30 days' : 'No data received yet'}
      />
      <Stat label="Records · last hour" icon={<Activity />} value={dash ?? formatCompact(lastHour)} sub="Metric points, log events and spans" />
      <Stat
        label="Records · last 24 h"
        icon={<Database />}
        value={dash ?? formatCompact(lastDay)}
        sub={`${formatBytes(bytes)} received`}
        to="/data-sources/usage"
      />
      <Stat
        label="Rejected · last 24 h"
        icon={<ShieldAlert />}
        tone={rejected ? 'rose' : 'neutral'}
        value={dash ?? formatCompact(rejected)}
        sub={rejected && lastDay ? `${((rejected / lastDay) * 100).toFixed(rejected / lastDay < 0.01 ? 2 : 1)}% of records` : 'Nothing dropped'}
      />
    </div>
  );
}

function SourcePicker({ guides, selected, onSelect, sources }: { guides: SourceGuide[]; selected: string; onSelect: (id: string) => void; sources: SourceSummary[] | undefined }) {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const matches = needle ? guides.filter((g) => `${g.label} ${g.tagline} ${g.id}`.toLowerCase().includes(needle)) : guides;
  const showAgent = guides === GUIDES && (!needle || 'opsvorn agent'.includes(needle));
  const list = useRef<HTMLElement>(null);
  // Links from other pages preselect a source far down the list.
  useLayoutEffect(() => {
    const nav = list.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current=true]');
    if (!nav || !item) return;
    const top = item.getBoundingClientRect().top - nav.getBoundingClientRect().top;
    if (top < 0 || top + item.offsetHeight > nav.clientHeight) nav.scrollTop += top - (nav.clientHeight - item.offsetHeight) / 2;
  }, [selected]);
  return (
    <Card className="flex max-h-80 flex-col p-1.5 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6.5rem)]">
      {guides.length > 5 && (
        <div className="px-1 pt-1 pb-1.5">
          <SearchInput value={filter} onChange={setFilter} placeholder="Find a source…" className="sm:w-full" />
        </div>
      )}
      <nav ref={list} className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain" aria-label="Data source">
        {showAgent && (
          <Link to="/agent" className="focus-ring mx-1 flex items-center gap-2 rounded-lg px-2 py-2 text-[13px] font-semibold text-accent-300 hover:bg-zinc-800/50">
            <ArrowUpRight className="size-4" /> Opsvorn Agent
          </Link>
        )}
        {sourceGuideGroups(matches).map((group) => (
          <div key={group.id} className="flex flex-col gap-0.5" role="group" aria-label={group.label}>
            <p className="px-2.5 pt-2.5 pb-1 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">{group.label}</p>
            {group.items.map((g) => (
              <SourceButton key={g.id} guide={g} active={g.id === selected} live={isLive(sources?.find((s) => s.source === g.source)?.lastSeenAt)} onSelect={onSelect} />
            ))}
          </div>
        ))}
        {!matches.length && !showAgent && <p className="px-2.5 py-6 text-center text-xs text-zinc-500">No sources match “{filter.trim()}”.</p>}
      </nav>
    </Card>
  );
}

function SourceButton({ guide: g, active, live, onSelect }: { guide: SourceGuide; active: boolean; live: boolean; onSelect: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onSelect(g.id)}
      aria-current={active ? 'true' : undefined}
      className={clsx(
        'focus-ring group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
        active ? 'bg-accent-500/12 ring-1 ring-accent-500/30 ring-inset' : 'hover:bg-zinc-800/50',
      )}
    >
      <span
        className={clsx(
          'flex size-8 shrink-0 items-center justify-center rounded-md border [&_svg]:size-4',
          active ? 'border-accent-500/40 bg-accent-500/15 text-accent-200' : 'border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-zinc-200',
        )}
      >
        {g.icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className={clsx('flex items-center gap-1.5 text-[13px] font-medium', active ? 'text-zinc-50' : 'text-zinc-200')}>
          <span className="truncate">{g.label}</span>
          {live && <span className="size-1.5 shrink-0 rounded-full bg-emerald-400" title="Receiving data" />}
        </span>
        <span className="block truncate text-[11px] text-zinc-500">{g.tagline}</span>
      </span>
    </button>
  );
}

function Step({
  n,
  title,
  done,
  last,
  aside,
  children,
}: {
  n: number;
  title: ReactNode;
  done?: boolean;
  last?: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-3.5">
      <div className="flex flex-col items-center">
        <StepNumber n={n} done={done} />
        {!last && <div className="mt-1.5 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={clsx('min-w-0 flex-1', !last && 'pb-7')}>
        <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {aside}
        </div>
        <div className="mt-2.5">{children}</div>
      </div>
    </div>
  );
}

function Callout({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'success' | 'error'; children: ReactNode }) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400',
    warn: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    error: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  };
  const icons = {
    info: <Info />,
    warn: <TriangleAlert />,
    success: <CircleCheck />,
    error: <TriangleAlert />,
  };
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone])}>
      <span className="mt-px shrink-0 [&_svg]:size-3.5">{icons[tone]}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

interface CreatedKey {
  name: string;
  token: string;
}

function GuidePanel({
  guide,
  setup,
  created,
  onCreated,
  sources,
}: {
  guide: SourceGuide;
  setup: IntakeSetup;
  created: CreatedKey | null;
  onCreated: (k: CreatedKey) => void;
  sources: SourceSummary[] | undefined;
}) {
  const isAdmin = useCan('admin');
  const base = setup.baseUrl.replace(/\/+$/, '');
  const ctx = {
    base,
    key: guide.usesIngestKey && created ? created.token : KEY_PLACEHOLDER,
    setup,
  };
  const snippets = guide.snippets(ctx);
  const [snippetIdx, setSnippetIdx] = useState(0);
  const snippet = snippets[Math.min(snippetIdx, snippets.length - 1)]!;
  const summary = sources?.find((s) => s.source === guide.source);
  const notes = guide.notes?.(ctx) ?? [];
  const endpoints = guide.endpoints(ctx);
  const showsKeyPlaceholder = !created && guide.usesIngestKey && [snippet.code, ...endpoints.map((e) => e.url)].some((s) => s.includes(KEY_PLACEHOLDER));
  let step = 0;

  return (
    <Card>
      <div className="flex items-start gap-3.5 border-b border-zinc-800/70 px-5 py-4">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-200 [&_svg]:size-5">
          {guide.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold text-zinc-50">{guide.label}</h2>
            <SignalBadges signals={guide.signals} />
          </div>
          <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-500">{guide.intro}</p>
        </div>
      </div>
      <div className="px-5 py-5">
        {guide.usesIngestKey && (
          <Step n={++step} title="Create an ingest key" done={Boolean(created)}>
            <KeyStep guide={guide} created={created} onCreated={onCreated} />
          </Step>
        )}
        {guide.agent && (
          <Step n={++step} title="Install the Opsvorn Agent">
            <div className="flex flex-col gap-2.5">
              <CodeBlock label="Run on a Linux host" code={linuxCommandWith(base, ctx.key, guide.agent)} />
              {!created && <KeyHint admin={isAdmin} />}
              <p className="text-xs leading-relaxed text-zinc-500">
                {guide.agent.length > 0 ? 'Where the agent already runs, leave out the address and the key: it keeps its settings.' : 'Where the agent already runs, skip this step.'} See{' '}
                <Link to="/agent" className="text-accent-300 hover:text-accent-200">
                  Opsvorn Agent
                </Link>{' '}
                for Windows, macOS and containers.
              </p>
            </div>
          </Step>
        )}
        {guide.start && (
          <Step n={++step} title={guide.start.title}>
            <div className="flex flex-wrap items-center gap-3">
              {(isAdmin || !guide.start.askAdmin) && (
                <ButtonLink to={guide.start.to} variant="primary" size="sm">
                  {guide.start.label}
                </ButtonLink>
              )}
              <span className="text-xs text-zinc-500">{isAdmin || !guide.start.askAdmin ? guide.start.hint : guide.start.askAdmin}</span>
            </div>
          </Step>
        )}

        <Step
          n={++step}
          title={guide.id === 'prometheus-scrape' ? 'Or automate it' : `Configure ${guide.label}`}
          aside={
            snippets.length > 1 ? (
              <SegmentedControl
                size="sm"
                value={String(snippetIdx)}
                onChange={(v) => setSnippetIdx(Number(v))}
                options={snippets.map((s, i) => ({
                  value: String(i),
                  label: s.label,
                }))}
              />
            ) : undefined
          }
        >
          <div className="flex flex-col gap-3">
            {snippet.hint && <p className="text-xs text-zinc-500">{snippet.hint}</p>}
            <CodeBlock code={snippet.code} label={snippets.length > 1 ? snippet.label : undefined} />
            {showsKeyPlaceholder && <KeyHint admin={isAdmin} />}
            <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)] sm:items-center">
              {endpoints.map((e) => (
                <EndpointRow key={e.label} label={e.label} url={e.url} />
              ))}
            </div>
            {notes.length > 0 && (
              <Callout>
                <ul className="flex flex-col gap-1 wrap-anywhere">
                  {notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </Callout>
            )}
          </div>
        </Step>

        <Step n={++step} title="Verify data is arriving" done={Boolean(summary?.lastSeenAt)} last>
          <VerifyStep guide={guide} summary={summary} />
        </Step>
      </div>
    </Card>
  );
}

function KeyHint({ admin }: { admin: boolean }) {
  return (
    <p className="text-xs text-zinc-500">
      Replace <code className="font-mono text-zinc-400">{KEY_PLACEHOLDER}</code> with your ingest key {admin ? '(create one above to fill it in automatically).' : '(ask an admin to create one).'}
    </p>
  );
}

function EndpointRow({ label, url }: { label: string; url: string }) {
  return (
    <>
      <span className="text-xs text-zinc-500">{label}</span>
      <CopyField value={url} />
    </>
  );
}

function KeyStep({ guide, created, onCreated }: { guide: SourceGuide; created: CreatedKey | null; onCreated: (k: CreatedKey) => void }) {
  const isAdmin = useCan('admin');
  const keys = useIngestKeys(isAdmin);
  const [name, setName] = useState(guide.label);
  const create = useAction(() => intakeApi.createIngestKey(name.trim()), {
    invalidate: ['ingest-keys'],
    success: (r) => `Ingest key “${r.key.name}” created`,
    onSuccess: (r) => onCreated({ name: r.key.name, token: r.token }),
  });

  if (created) {
    return (
      <div className="flex flex-col gap-2.5">
        <Callout tone="warn">
          Copy the <strong className="font-semibold">{created.name}</strong> key now: it is shown only once. It has been filled into the configuration below.
        </Callout>
        <CopyField value={created.token} />
      </div>
    );
  }
  if (!isAdmin) {
    return (
      <p className="text-[13px] text-zinc-400">
        Ingest keys are managed by admins. Ask one to create a key for you on the <span className="text-zinc-200">Ingest keys</span> tab.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-center"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <Input
          aria-label="Key name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Key name, e.g. production collectors"
          maxLength={100}
          className="sm:max-w-xs"
        />
        <Button type="submit" variant="primary" icon={<KeyRound />} loading={create.isPending} disabled={!name.trim()}>
          Create ingest key
        </Button>
      </form>
      <p className="text-xs text-zinc-500">
        Use one key per environment or team so you can revoke it independently.
        {keys.data && keys.data.length > 0 && (
          <>
            {' '}
            You already have {keys.data.length} —{' '}
            <Link to="/data-sources/keys" className="text-accent-300 hover:text-accent-200">
              manage keys
            </Link>
            .
          </>
        )}
      </p>
    </div>
  );
}

type TestState =
  | { phase: 'sending' }
  | { phase: 'waiting'; result: TestEventResult }
  | { phase: 'received'; result: TestEventResult; at: number }
  | { phase: 'timeout'; result: TestEventResult }
  | { phase: 'error'; message: string };

function VerifyStep({ guide, summary }: { guide: SourceGuide; summary: SourceSummary | undefined }) {
  const canSend = useCan('responder');
  const qc = useQueryClient();
  const [test, setTest] = useState<TestState | null>(null);

  const send = async () => {
    const before = qc.getQueryData<SourceSummary[]>(['telemetry-sources'])?.find((s) => s.source === 'otlp');
    setTest({ phase: 'sending' });
    let result: TestEventResult;
    try {
      result = await sendTestEvent();
    } catch (err) {
      setTest({ phase: 'error', message: errorMessage(err) });
      return;
    }
    setTest({ phase: 'waiting', result });
    for (let attempt = 0; attempt < 8; attempt++) {
      const list = await qc
        .fetchQuery({
          queryKey: ['telemetry-sources'],
          queryFn: intakeApi.sources,
          staleTime: 0,
        })
        .catch(() => undefined);
      const after = list?.find((s) => s.source === 'otlp');
      if (after && (after.lastDay > (before?.lastDay ?? 0) || after.lastSeenAt !== (before?.lastSeenAt ?? null))) {
        setTest({ phase: 'received', result, at: Date.now() });
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    setTest({ phase: 'timeout', result });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3.5 py-3">
        {summary?.lastSeenAt ? (
          <>
            <LiveBadge lastSeenAt={summary.lastSeenAt} />
            <span className="text-[13px] text-zinc-300">
              {sourceLabel(guide.source)} data last arrived <RelativeTime value={summary.lastSeenAt} className="text-zinc-100" />
            </span>
            <span className="text-xs text-zinc-500">
              {pluralize(summary.lastHour, 'record')} in the last hour · {formatNumber(summary.lastDay)} in 24 h
            </span>
            <SignalBadges signals={summary.signals} className="ml-auto" />
          </>
        ) : (
          <>
            <Spinner className="size-3.5 text-zinc-500" />
            <span className="text-[13px] text-zinc-400">Waiting for the first data from {sourceLabel(guide.source)}…</span>
            <span className="text-xs text-zinc-600">This updates automatically.</span>
          </>
        )}
      </div>
      {canSend && (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" icon={<Send />} loading={test?.phase === 'sending' || test?.phase === 'waiting'} onClick={() => void send()}>
              {guide.source === 'otlp' ? 'Send a test event' : 'Send an OTLP sample'}
            </Button>
            <span className="text-xs text-zinc-500">
              Posts a log and metric from this browser through OTLP. This tests the workspace intake, not your {guide.label} connection.
            </span>
          </div>
          {test && <TestOutcome state={test} />}
        </div>
      )}
    </div>
  );
}

function TestOutcome({ state }: { state: TestState }) {
  if (state.phase === 'sending') return null;
  if (state.phase === 'error') return <Callout tone="error">The intake refused the test event: {state.message}</Callout>;
  if (state.phase === 'waiting')
    return (
      <Callout>
        <span className="inline-flex items-center gap-2">
          <Spinner className="size-3" /> Sent — waiting for it to show up in usage…
        </span>
      </Callout>
    );
  const rejected = state.result.rejected;
  return (
    <div className="flex flex-col gap-2">
      {state.phase === 'received' ? (
        <Callout tone="success">
          <span>
            Received 1 log event and 1 metric point via OpenTelemetry at {formatTime(state.at)}.{' '}
            {rejected === 0 && (
              <>
                Look for <code className="font-mono">service:opsvorn-test</code> in{' '}
                <Link to="/logs" className="underline decoration-emerald-500/40 underline-offset-2 hover:text-emerald-100">
                  Logs
                </Link>{' '}
                or the <code className="font-mono">opsvorn.test.event</code> metric in{' '}
                <Link to="/metrics" className="underline decoration-emerald-500/40 underline-offset-2 hover:text-emerald-100">
                  Metrics
                </Link>
                .
              </>
            )}
          </span>
        </Callout>
      ) : (
        <Callout tone="warn">The intake accepted the test event, but it has not appeared in usage yet. Refresh in a minute.</Callout>
      )}
      {rejected > 0 && (
        <Callout tone="warn">
          Storage rejected {rejected} of the test records
          {state.result.errors.length ? `: ${state.result.errors.join('; ')}` : '.'}
        </Callout>
      )}
    </div>
  );
}

function ConnectedSources({
  sources,
  loading,
  error,
  onRetry,
}: {
  sources: SourceSummary[] | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const list = useMemo(() => sources ?? [], [sources]);
  const [, force] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => force((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <SectionCard
      title="Connected sources"
      icon={<Cable />}
      description="Sources that sent telemetry in the last 30 days."
      actions={
        list.length > 0 ? (
          <ButtonLink to="/data-sources/usage" size="sm" variant="ghost" icon={<ArrowUpRight />}>
            Usage
          </ButtonLink>
        ) : undefined
      }
      bodyClassName=""
    >
      {loading ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<Cable />}
          title="No data received yet"
          description="Pick a source above and follow the steps; it shows up here within seconds."
        />
      ) : (
        <Table>
          <THead>
            <TH>Source</TH>
            <TH>Signals</TH>
            <TH>Status</TH>
            <TH>Last data</TH>
            <TH className="text-right">Last hour</TH>
            <TH className="text-right">Last 24 h</TH>
            <TH className="hidden text-right md:table-cell">Volume 24 h</TH>
            <TH className="hidden text-right md:table-cell">Rejected 24 h</TH>
          </THead>
          <tbody>
            {list.map((s) => (
              <TR key={s.source}>
                <TD>
                  <SourceName source={s.source} />
                </TD>
                <TD>
                  <SignalBadges signals={s.signals} />
                </TD>
                <TD>
                  <LiveBadge lastSeenAt={s.lastSeenAt} />
                </TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={s.lastSeenAt} fallback="Never" />
                </TD>
                <TD className="tabular text-right text-zinc-200">{formatNumber(s.lastHour)}</TD>
                <TD className="tabular text-right text-zinc-200">{formatNumber(s.lastDay)}</TD>
                <TD className="tabular hidden text-right text-zinc-400 md:table-cell">{formatBytes(s.bytesLastDay)}</TD>
                <TD className="tabular hidden text-right md:table-cell">
                  {s.rejectedLastDay ? <Badge tone="rose">{formatNumber(s.rejectedLastDay)}</Badge> : <span className="text-zinc-600">0</span>}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}
