// The pipeline tester: runs the unsaved draft on stored or pasted events and traces each processor.
import type { PipelineProcessor, PipelineSignal, PipelineTestEvent, PipelineTestResult, SdsAction, TestStepOutcome } from '@shared/pipelines';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronDown, CircleSlash, FlaskConical, ListChecks, RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Checkbox, SegmentedControl, Select, Textarea } from '../../components/form';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDebounced } from '../../lib/hooks';
import { pipelinesApi, type TestRequest } from './api';
import { QueryInput, queryProblem } from './common';

export interface TesterSettings {
  mode: 'stored' | 'paste';
  query: string;
  limit: number;
  text: string;
  applyScanner: boolean;
}

export const EXAMPLE_SAMPLES: Record<PipelineSignal, string> = {
  logs: [
    { service: 'checkout', status: 'info', message: 'order 1042 placed', attributes: { http: { status_code: 201 }, duration: 182 } },
    { service: 'checkout', status: 'debug', message: 'cart recalculated in 3ms' },
    { service: 'payments', status: 'error', message: 'card declined for user alice@example.com', attributes: { error: { kind: 'CardDeclined' } } },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n'),
  spans: [
    { service: 'checkout', name: 'POST /orders', resource: 'POST /orders', kind: 'server', status: 'ok', durationMs: 120, attributes: { http: { status_code: 201 } } },
    { service: 'payments', name: 'charge', resource: 'POST /charges', kind: 'client', status: 'error', durationMs: 900 },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n'),
};

/** Pasted samples: a JSON array, one JSON object, or one event per line (plain lines are log messages). */
export function parseSamples(text: string): { events: unknown[]; error: string | null } {
  const trimmed = text.trim();
  if (!trimmed) return { events: [], error: null };
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return Array.isArray(parsed) ? { events: parsed, error: null } : { events: [], error: 'Expected a JSON array' };
    } catch (err) {
      return { events: [], error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  try {
    const one = JSON.parse(trimmed) as unknown;
    if (one && typeof one === 'object' && !Array.isArray(one)) return { events: [one], error: null };
  } catch {
    // Not a single document: one event per line.
  }
  const events = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      if (!line.startsWith('{')) return line;
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return line;
      }
    });
  return { events, error: null };
}

export interface TestDraft {
  id?: string;
  name: string;
  signal: PipelineSignal;
  filter: string;
  processors: PipelineProcessor[];
}

const MAX_EVENTS = 100;

/** Runs the draft (debounced) whenever it or the settings change. `blocked` explains why it cannot run. */
export function usePipelineTest(draft: TestDraft, settings: TesterSettings, blocked: string | null) {
  const pasted = useMemo(() => (settings.mode === 'paste' ? parseSamples(settings.text) : null), [settings.mode, settings.text]);
  const queryError = settings.mode === 'stored' ? queryProblem(settings.query) : null;
  const request = useMemo((): TestRequest | null => {
    if (blocked || queryError) return null;
    const base = { pipeline: draft, applyScanner: settings.applyScanner };
    if (settings.mode === 'stored') return { ...base, query: settings.query.trim() || undefined, limit: settings.limit };
    if (!pasted || pasted.error || pasted.events.length === 0) return null;
    return { ...base, events: pasted.events.slice(0, MAX_EVENTS) };
  }, [blocked, queryError, draft, settings, pasted]);
  const debounced = useDebounced(request, 500);
  const key = debounced ? JSON.stringify(debounced) : null;
  const query = useQuery({
    queryKey: ['pipelines', 'test', key],
    queryFn: () => pipelinesApi.test(debounced!),
    enabled: debounced !== null,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  });
  return { query, pasted, queryError, pending: request !== null && key !== JSON.stringify(request), active: request !== null };
}

export type PipelineTest = ReturnType<typeof usePipelineTest>;

/** Per-processor outcome counts across the test events, keyed by processor position. */
export function testOutcomes(result: PipelineTestResult | undefined): Map<number, Partial<Record<TestStepOutcome, number>>> {
  const out = new Map<number, Partial<Record<TestStepOutcome, number>>>();
  for (const e of result?.events ?? []) {
    e.steps.forEach((s, i) => {
      const m = out.get(i) ?? {};
      m[s.outcome] = (m[s.outcome] ?? 0) + 1;
      out.set(i, m);
    });
  }
  return out;
}

const OUTCOME: Record<TestStepOutcome, { label: string; className: string }> = {
  disabled: { label: 'disabled', className: 'text-zinc-600' },
  nomatch: { label: 'no match', className: 'text-zinc-500' },
  kept: { label: 'kept', className: 'text-emerald-300' },
  dropped: { label: 'dropped', className: 'text-rose-300' },
  changed: { label: 'changed', className: 'text-sky-300' },
  unchanged: { label: 'unchanged', className: 'text-zinc-400' },
  counted: { label: 'counted', className: 'text-violet-300' },
};

export function TesterPanel({
  signal,
  filter,
  settings,
  onSettings,
  test,
  blocked,
}: {
  signal: PipelineSignal;
  filter: string;
  settings: TesterSettings;
  onSettings: (s: TesterSettings) => void;
  test: PipelineTest;
  blocked: string | null;
}) {
  const set = (patch: Partial<TesterSettings>) => onSettings({ ...settings, ...patch });
  const { query, pasted } = test;
  const result = query.data;
  const loading = test.active && (query.isFetching || test.pending);

  return (
    <Card className="flex max-h-[calc(100vh-6rem)] flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
        <h3 className="flex items-center gap-2 text-[13px] font-semibold text-zinc-200">
          <FlaskConical className="size-4 text-zinc-500" /> Test the draft
        </h3>
        <div className="flex items-center gap-2">
          {loading && <RefreshCw className="size-3.5 animate-spin text-zinc-500" aria-label="Running" />}
          <SegmentedControl
            size="sm"
            value={settings.mode}
            onChange={(mode) => set({ mode, text: mode === 'paste' && !settings.text.trim() ? EXAMPLE_SAMPLES[signal] : settings.text })}
            options={[
              { value: 'stored', label: 'Stored events' },
              { value: 'paste', label: 'Paste' },
            ]}
          />
        </div>
      </div>
      <div className="space-y-2.5 border-b border-zinc-800 px-4 py-3">
        {settings.mode === 'stored' ? (
          <div className="flex items-start gap-2">
            <QueryInput
              className="flex-1"
              value={settings.query}
              onChange={(query) => set({ query })}
              placeholder={filter.trim() ? `The pipeline filter: ${filter}` : `Recent ${signal} (last 24 hours)`}
            />
            <Select
              inputSize="sm"
              className="w-28 shrink-0"
              value={String(settings.limit)}
              onChange={(e) => set({ limit: Number(e.target.value) })}
              options={[10, 25, 50].map((n) => ({ value: String(n), label: pluralize(n, 'event') }))}
              aria-label="How many events"
            />
          </div>
        ) : (
          <>
            <Textarea
              mono
              rows={6}
              value={settings.text}
              onChange={(e) => set({ text: e.target.value })}
              placeholder={'One JSON event per line, or a JSON array.\nPlain lines are log messages.'}
              spellCheck={false}
              className="text-[11px]"
              aria-label="Sample events"
            />
            {pasted?.error ? (
              <p className="text-[11px] text-rose-300">{pasted.error}</p>
            ) : (
              <p className="text-[11px] text-zinc-500">
                {pasted?.events.length ? `${pasted.events.length} event${pasted.events.length === 1 ? '' : 's'}` : 'No events yet'}
                {(pasted?.events.length ?? 0) > MAX_EVENTS ? ` — the first ${MAX_EVENTS} are tested` : ''}
                {' · '}
                <button type="button" className="cursor-pointer text-accent-300 hover:underline" onClick={() => set({ text: EXAMPLE_SAMPLES[signal] })}>
                  Load an example
                </button>
              </p>
            )}
          </>
        )}
        <Checkbox
          checked={settings.applyScanner}
          onChange={(applyScanner) => set({ applyScanner })}
          label={<span className="text-xs text-zinc-400">Run sensitive data scanner rules first, as ingestion does</span>}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {blocked ? (
          <EmptyState compact icon={<TriangleAlert />} title="Can’t test yet" description={blocked} />
        ) : test.queryError ? (
          <EmptyState compact icon={<TriangleAlert />} title="Fix the sample search" description={test.queryError} />
        ) : !test.active ? (
          <EmptyState compact icon={<FlaskConical />} title="Nothing to test" description="Paste one or more events to see what the pipeline does to them." />
        ) : query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !result ? (
          <LoadingState label="Running the pipeline…" />
        ) : result.events.length === 0 ? (
          <EmptyState
            compact
            icon={<CircleSlash />}
            title={`No stored ${signal} match`}
            description="Nothing in the last 24 hours matches the sample search. Widen it, or paste events instead."
            action={
              <Button size="sm" onClick={() => set({ mode: 'paste', text: settings.text.trim() ? settings.text : EXAMPLE_SAMPLES[signal] })}>
                Paste events
              </Button>
            }
          />
        ) : (
          <TestResults result={result} stale={loading} />
        )}
      </div>
    </Card>
  );
}

function TestResults({ result, stale }: { result: PipelineTestResult; stale: boolean }) {
  const matched = result.events.filter((e) => e.matched).length;
  const errors = result.events.filter((e) => e.error).length;
  const { redacted, tagged } = scannerCounts(result.events.flatMap((e) => e.findings));
  return (
    <div className={clsx('transition-opacity', stale && 'opacity-60')}>
      <div className="grid grid-cols-4 gap-px border-b border-zinc-800 bg-zinc-800 text-center">
        {[
          { label: 'Events', value: result.events.length, tone: 'text-zinc-100' },
          { label: 'Matched filter', value: matched, tone: 'text-zinc-100' },
          { label: 'Kept', value: result.kept, tone: 'text-emerald-300' },
          { label: 'Dropped', value: result.dropped, tone: result.dropped ? 'text-rose-300' : 'text-zinc-500' },
        ].map((s) => (
          <div key={s.label} className="bg-zinc-900 px-2 py-2">
            <div className={clsx('text-[15px] font-semibold tabular-nums', s.tone)}>{formatNumber(s.value)}</div>
            <div className="text-[10px] tracking-wide text-zinc-500 uppercase">{s.label}</div>
          </div>
        ))}
      </div>
      {(errors > 0 || redacted > 0 || tagged > 0) && (
        <div className="flex flex-wrap gap-2 border-b border-zinc-800 px-4 py-2 text-xs">
          {redacted > 0 && (
            <Badge tone="amber" icon={<ShieldAlert />}>
              {formatNumber(redacted)} sensitive value{redacted === 1 ? '' : 's'} redacted
            </Badge>
          )}
          {tagged > 0 && (
            <Badge tone="slate" icon={<ShieldAlert />}>
              {formatNumber(tagged)} tagged, left as is
            </Badge>
          )}
          {errors > 0 && (
            <Badge tone="rose" icon={<TriangleAlert />}>
              {errors} event{errors === 1 ? '' : 's'} failed
            </Badge>
          )}
        </div>
      )}
      <ol className="divide-y divide-zinc-800/80">
        {result.events.map((e) => (
          <TestEventRow key={e.index} event={e} />
        ))}
      </ol>
      {result.metrics.length > 0 && <TestMetrics result={result} />}
    </div>
  );
}

function eventTitle(e: PipelineTestEvent): string {
  const v = e.before;
  const text = (k: string) => (typeof v[k] === 'string' ? (v[k] as string) : '');
  const head = text('service');
  const body = text('message') || text('resource') || text('name') || JSON.stringify(v).slice(0, 120);
  return head ? `${head} · ${body}` : body;
}

const show = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));

/** Scanner matches split by whether the rule rewrote the value or only tagged the event. */
function scannerCounts(findings: PipelineTestEvent['findings']): { redacted: number; tagged: number } {
  const out = { redacted: 0, tagged: 0 };
  for (const f of findings) out[f.action === 'tag' ? 'tagged' : 'redacted'] += f.count;
  return out;
}

const SCANNED: Record<SdsAction, string> = { redact: 'redacted', mask: 'masked', hash: 'hashed', tag: 'tagged, value kept' };

function TestEventRow({ event: e }: { event: PipelineTestEvent }) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  const scanned = scannerCounts(e.findings);
  const status = e.error
    ? { label: 'Error', tone: 'rose' as const }
    : !e.matched
      ? { label: 'Not matched', tone: 'neutral' as const }
      : e.dropped
        ? { label: 'Dropped', tone: 'rose' as const }
        : e.changes.length
          ? { label: 'Changed', tone: 'sky' as const }
          : { label: 'Kept', tone: 'emerald' as const };
  const active = e.steps.filter((s) => s.outcome !== 'disabled' && s.outcome !== 'nomatch');
  return (
    <li>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full cursor-pointer items-start gap-2.5 px-4 py-2.5 text-left hover:bg-zinc-900/60">
        <span className="mt-px w-5 shrink-0 text-right text-[11px] text-zinc-600 tabular-nums">{e.index + 1}</span>
        <span className="min-w-0 flex-1">
          <span className={clsx('block truncate font-mono text-[11px]', e.dropped ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-300')}>{eventTitle(e)}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
            <Badge tone={status.tone}>{status.label}</Badge>
            {e.dropped && e.droppedBy && <span className="text-zinc-500">by {e.droppedBy}</span>}
            {!e.dropped && e.changes.length > 0 && (
              <span className="text-zinc-500">
                {e.changes.length} field{e.changes.length === 1 ? '' : 's'} changed
              </span>
            )}
            {scanned.redacted > 0 && <span className="text-amber-300/90">{scanned.redacted} redacted</span>}
            {scanned.tagged > 0 && <span className="text-zinc-400">{scanned.tagged} tagged</span>}
            {e.matched && !e.error && active.length === 0 && e.steps.length > 0 && <span className="text-zinc-600">no processor applied</span>}
          </span>
        </span>
        <ChevronDown className={clsx('mt-0.5 size-3.5 shrink-0 text-zinc-600 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-3 bg-zinc-950/40 px-4 pt-1 pb-3 pl-11 text-xs">
          {e.error && <p className="text-rose-300">{e.error}</p>}
          {!e.matched && !e.error && <p className="text-zinc-500">The pipeline filter does not match this event, so it passes through unchanged.</p>}
          {e.findings.length > 0 && (
            <div>
              <h5 className="mb-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">Sensitive data scanner</h5>
              <ul className="space-y-0.5">
                {e.findings.map((f, i) => (
                  <li key={i} className="flex items-center gap-2 text-zinc-300">
                    <ShieldAlert className={clsx('size-3', f.action === 'tag' ? 'text-zinc-500' : 'text-amber-400')} />
                    {f.ruleName} <span className="font-mono text-[11px] text-zinc-500">{f.field}</span>
                    {f.count > 1 && <span className="text-zinc-500">×{f.count}</span>}
                    <span className="text-zinc-500">{SCANNED[f.action]}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {e.steps.length > 0 && (
            <div>
              <h5 className="mb-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">Processors</h5>
              <ol className="space-y-0.5">
                {e.steps.map((s, i) => (
                  <li key={i} className="flex min-w-0 items-baseline gap-2">
                    <span className="w-4 shrink-0 text-right text-[10px] text-zinc-600 tabular-nums">{i + 1}</span>
                    <span className={clsx('truncate', s.outcome === 'disabled' ? 'text-zinc-600' : 'text-zinc-300')}>{s.name}</span>
                    <span className={clsx('shrink-0', OUTCOME[s.outcome].className)}>{OUTCOME[s.outcome].label}</span>
                    {s.detail && <span className="truncate text-zinc-500">{s.detail}</span>}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {e.changes.length > 0 && (
            <div>
              <h5 className="mb-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">Changes</h5>
              <div className="overflow-hidden rounded-md border border-zinc-800">
                {e.changes.map((c) => (
                  <div key={c.field} className="grid grid-cols-[8rem_minmax(0,1fr)] gap-2 border-b border-zinc-800/70 px-2 py-1 font-mono text-[11px] last:border-b-0">
                    <span className="truncate text-zinc-400" title={c.field}>
                      {c.field}
                    </span>
                    <span className="min-w-0 break-all">
                      {c.before !== null && c.before !== undefined && <span className="text-rose-300/80 line-through">{show(c.before)}</span>}
                      {c.before !== null && c.before !== undefined && c.after !== null && c.after !== undefined && <span className="text-zinc-600"> → </span>}
                      {c.after !== null && c.after !== undefined ? <span className="text-emerald-300">{show(c.after)}</span> : <span className="text-zinc-500">removed</span>}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <div>
            <button type="button" className="cursor-pointer text-[11px] text-accent-300 hover:underline" onClick={() => setRaw((r) => !r)}>
              {raw ? 'Hide' : 'Show'} the event {e.after ? 'before and after' : ''}
            </button>
            {raw && (
              <div className="mt-1.5 grid gap-2">
                <pre className="max-h-64 overflow-auto rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-[10.5px] leading-relaxed text-zinc-400">{JSON.stringify(e.before, null, 2)}</pre>
                {e.after && (
                  <pre className="max-h-64 overflow-auto rounded-md border border-emerald-500/20 bg-zinc-950 p-2 font-mono text-[10.5px] leading-relaxed text-zinc-300">
                    {JSON.stringify(e.after, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function TestMetrics({ result }: { result: PipelineTestResult }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="border-t border-zinc-800">
      <div className="flex items-center justify-between px-4 py-2">
        <h5 className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
          <ListChecks className="size-3.5" /> Metrics written ({result.metrics.length})
        </h5>
        <IconButton label={open ? 'Hide metrics' : 'Show metrics'} size="sm" onClick={() => setOpen((o) => !o)}>
          <ChevronDown className={clsx('transition-transform', open && 'rotate-180')} />
        </IconButton>
      </div>
      {open && (
        <ul className="space-y-1 px-4 pb-3 font-mono text-[11px]">
          {result.metrics.map((m, i) => (
            <li key={i} className="flex min-w-0 items-baseline gap-2">
              <span className="truncate text-zinc-300">
                {m.metric}
                {Object.keys(m.tags).length > 0 && (
                  <span className="text-zinc-500">
                    {'{'}
                    {Object.entries(m.tags)
                      .map(([k, v]) => `${k}:${v}`)
                      .join(', ')}
                    {'}'}
                  </span>
                )}
              </span>
              <span className="ml-auto shrink-0 text-violet-300 tabular-nums" title={`${m.count} event${m.count === 1 ? '' : 's'}`}>
                {m.measure === 'distribution' ? `avg ${formatNumber(Math.round(m.value * 100) / 100)}` : formatNumber(m.value)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
