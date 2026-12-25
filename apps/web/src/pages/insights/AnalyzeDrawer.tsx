import { clsx } from 'clsx';
import { Sparkles, Telescope } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AnalyzeRequest, AnalyzeResponse } from '@shared/insights';
import { EmptyState, ErrorState } from '../../components/data';
import { Input, SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Button, Spinner } from '../../components/ui';
import { formatCompact, formatDateTime, countOf } from '../../lib/format';
import { useAnalyze } from './api';
import { DimensionCard, formatSpan, pct } from './parts';

type BaselineMode = 'auto' | 'previous' | 'query';

const hasProblemTerm = (q: string) => /(^|\s)(status:error|@duration:>|@http\.status_code:>=?5)/.test(q);

/**
 * "What is different about these spans?" for the trace explorer: compares the current search
 * (selection) with a baseline (the healthy rest of the search, the previous period or another
 * query) and ranks the tags whose distribution differs most.
 */
export function AnalyzeDrawer({ open, onClose, query, from, to, entryOnly }: { open: boolean; onClose: () => void; query: string; from: number; to: number; entryOnly: boolean }) {
  const [mode, setMode] = useState<BaselineMode>('auto');
  const [baseQuery, setBaseQuery] = useState('');
  const analyze = useAnalyze();
  const [result, setResult] = useState<AnalyzeResponse | null>(null);
  const lastKey = useRef('');

  const request = (): AnalyzeRequest => {
    const selection = { query, from, to, entryOnly };
    if (mode === 'previous') return { selection, baseline: { query, from: from - (to - from), to: from } };
    if (mode === 'query') return { selection, baseline: { query: baseQuery, from, to } };
    return { selection };
  };
  const run = () => {
    const req = request();
    lastKey.current = JSON.stringify(req);
    analyze.mutate(req, { onSuccess: (r) => setResult(r) });
  };

  useEffect(() => {
    if (!open) return;
    const key = JSON.stringify(request());
    if (key !== lastKey.current && mode !== 'query') run();
    // Re-run when the drawer opens on a new search or the baseline mode changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, from, to, entryOnly, mode]);

  const color = hasProblemTerm(query) ? '#fb7185' : '#818cf8';
  const r = result;
  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="xl"
      title={
        <span className="flex items-center gap-2">
          <Telescope className="size-4 text-accent-300" />
          Analyze spans
        </span>
      }
      description="Find the tags whose distribution differs most between your search and a baseline: versions, endpoints, hosts, error types, customers…"
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            <div className="mb-1 flex items-center gap-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
              <span className="size-2 rounded-sm" style={{ background: color }} />
              Selection
            </div>
            <div className="truncate font-mono text-xs text-zinc-100" title={query}>
              {query || 'All spans'}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              {formatDateTime(from, { second: undefined })} · {formatSpan(to - from)}
              {r && ` · ${countOf(r.selection.count, 'span')}${r.selection.analyzed < r.selection.count ? ` (newest ${formatCompact(r.selection.analyzed)} analyzed)` : ''}`}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            <div className="mb-1 flex items-center gap-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
              <span className="size-2 rounded-sm bg-zinc-500" />
              Baseline
            </div>
            <div className="truncate font-mono text-xs text-zinc-100" title={r?.baseline.query}>
              {r ? r.baseline.query || 'All spans' : '…'}
            </div>
            <div className="mt-1 text-[11px] text-zinc-500">
              {r ? (
                <>
                  {r.baseline.label} · {countOf(r.baseline.count, 'span')}
                </>
              ) : (
                'Waiting for the analysis'
              )}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-zinc-500">Compare with</span>
          <SegmentedControl
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'auto', label: hasProblemTerm(query) ? 'Healthy spans' : 'Automatic' },
              { value: 'previous', label: 'Previous period' },
              { value: 'query', label: 'Another query' },
            ]}
          />
          {mode === 'query' && (
            <form
              className="flex min-w-[16rem] flex-1 items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                run();
              }}
            >
              <Input inputSize="sm" mono className="flex-1" value={baseQuery} onChange={(e) => setBaseQuery(e.target.value)} placeholder="service:checkout -status:error" />
              <Button size="sm" type="submit" variant="primary" loading={analyze.isPending}>
                Analyze
              </Button>
            </form>
          )}
          {analyze.isPending && mode !== 'query' && <Spinner className="size-4" />}
          {r && !analyze.isPending && <span className="ml-auto text-[11px] text-zinc-600">{r.tookMs} ms</span>}
        </div>

        {analyze.error && !analyze.isPending ? (
          <ErrorState error={analyze.error} onRetry={run} />
        ) : !r ? (
          <div className="flex h-40 items-center justify-center">
            <Spinner />
          </div>
        ) : r.selection.count === 0 ? (
          <EmptyState compact icon={<Telescope />} title="No spans match the search" description="Widen the time range or change the query, then analyze again." />
        ) : r.dimensions.length === 0 ? (
          <EmptyState
            compact
            icon={<Sparkles />}
            title="Nothing stands out"
            description="No tag is distributed differently enough between the selection and the baseline. Try another baseline or a narrower search."
          />
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', analyze.isPending && 'opacity-50')}>
            <p className="flex items-start gap-2 rounded-md border border-accent-500/20 bg-accent-500/5 px-3 py-2 text-xs text-zinc-300">
              <Sparkles className="mt-0.5 size-3.5 shrink-0 text-accent-300" />
              <span>
                <span className="font-medium text-zinc-100">{r.dimensions[0]!.label}</span> differs most:{' '}
                <span className="font-mono text-zinc-100">{r.dimensions[0]!.values[0]?.value}</span> is {pctText(r.dimensions[0]!.values[0]?.selectionPct)} of the selection and{' '}
                {pctText(r.dimensions[0]!.values[0]?.baselinePct)} of the baseline. Click a value to open its traces.
              </span>
            </p>
            <div className={clsx('grid gap-3', r.dimensions.length > 1 && 'md:grid-cols-2')}>
              {r.dimensions.map((d) => (
                <DimensionCard key={d.field} dim={d} color={color} baseQuery={query} from={from} to={to} />
              ))}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}

const pctText = (v: number | undefined) => (v === undefined ? '—' : pct(v));
