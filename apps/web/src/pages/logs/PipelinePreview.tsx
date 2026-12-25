// Live preview for the pipeline editor: runs the unsaved pipeline over recent stored logs or pasted
// samples (POST /logs/pipelines/preview) and shows each log's changes and processor errors.
import type { LogPipelinePreviewRequest, LogPreviewChange, LogPreviewResult, LogProcessor, LogSampleInput } from '@shared/logs';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowRight, CircleSlash, ClipboardList, ExternalLink, History, RefreshCw, TriangleAlert } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState } from '../../components/data';
import { SegmentedControl, Select, Textarea } from '../../components/form';
import { Card, IconButton, Spinner } from '../../components/ui';
import { useDebounced } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { logsApi } from './api';
import { displayValue, formatLogTime, StatusPill } from './common';
import { QueryInput, queryProblem } from './processors';

export type PreviewMode = 'recent' | 'samples';

export interface PreviewSettings {
  mode: PreviewMode;
  /** Search for recent logs; empty means the pipeline filter. */
  query: string;
  samples: string;
  limit: number;
}

const SAMPLE_KEYS = new Set(['message', 'status', 'service', 'host', 'source', 'env', 'attributes', 'tags', 'timestamp', 'traceId', 'spanId']);

/**
 * One log per line. A JSON object with a string `message` and only log-record keys is used as a
 * full record; any other line (including raw JSON application logs) is used as the message.
 */
export function parseSamples(text: string): LogSampleInput[] {
  const out: LogSampleInput[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line) as unknown;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const rec = obj as Record<string, unknown>;
          if (typeof rec.message === 'string' && Object.keys(rec).every((k) => SAMPLE_KEYS.has(k))) {
            out.push(rec as unknown as LogSampleInput);
            if (out.length >= 50) break;
            continue;
          }
        }
      } catch {
        /* not JSON: use the line as the message */
      }
    }
    out.push({ message: line });
    if (out.length >= 50) break;
  }
  return out;
}

/** The preview request for the current draft, or a reason why it can't be previewed. */
function previewRequest(
  pipeline: { filter: string; processors: LogProcessor[] },
  settings: PreviewSettings,
  unfinished: boolean,
): { body: LogPipelinePreviewRequest; problem: null } | { body: null; problem: string } {
  if (queryProblem(pipeline.filter)) return { body: null, problem: 'Fix the pipeline filter to preview.' };
  if (unfinished) return { body: null, problem: 'Finish the highlighted processors to preview.' };
  const base = { pipeline: { filter: pipeline.filter, processors: pipeline.processors } };
  if (settings.mode === 'samples') {
    const logs = parseSamples(settings.samples);
    if (!logs.length) return { body: null, problem: 'Paste one or more sample logs to preview.' };
    return { body: { ...base, logs }, problem: null };
  }
  if (queryProblem(settings.query)) return { body: null, problem: 'Fix the search query to preview.' };
  return { body: { ...base, query: settings.query.trim() || pipeline.filter, limit: settings.limit }, problem: null };
}

/** Debounced preview of the draft pipeline. */
export function usePipelinePreview(pipeline: { filter: string; processors: LogProcessor[] }, settings: PreviewSettings, enabled: boolean, unfinished: boolean) {
  const request = useMemo(() => previewRequest(pipeline, settings, unfinished), [pipeline, settings, unfinished]);
  const key = request.body ? JSON.stringify(request.body) : null;
  const debounced = useDebounced(key, 600);
  const query = useQuery({
    queryKey: ['logs', 'pipeline-preview', debounced],
    queryFn: () => logsApi.previewPipeline(JSON.parse(debounced!) as LogPipelinePreviewRequest),
    enabled: enabled && debounced !== null,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  });
  return { query, problem: request.problem, pending: key !== debounced || query.isFetching };
}

export type PipelinePreviewState = ReturnType<typeof usePipelinePreview>;

/** Processor errors in the preview, by processor index. */
export function previewErrors(results: LogPreviewResult[] | undefined): Map<number, { count: number; first: string }> {
  const map = new Map<number, { count: number; first: string }>();
  for (const r of results ?? []) {
    for (const e of r.errors) {
      const cur = map.get(e.processor);
      if (cur) cur.count++;
      else map.set(e.processor, { count: 1, first: e.error });
    }
  }
  return map;
}

export function PreviewPanel({
  settings,
  onSettings,
  preview,
  filter,
  sampleHint,
}: {
  settings: PreviewSettings;
  onSettings: (s: PreviewSettings) => void;
  preview: PipelinePreviewState;
  filter: string;
  sampleHint?: string;
}) {
  const { query, problem, pending } = preview;
  const results = query.data?.results;
  const set = (patch: Partial<PreviewSettings>) => onSettings({ ...settings, ...patch });

  return (
    <Card className="flex max-h-[calc(100vh-6rem)] min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <h2 className="text-[13px] font-semibold text-zinc-100">Preview</h2>
          {pending && !problem && <Spinner className="size-3.5" />}
        </div>
        <div className="flex items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={settings.mode}
            onChange={(mode) => set({ mode })}
            options={[
              { value: 'recent', label: 'Recent logs', icon: <History /> },
              { value: 'samples', label: 'Samples', icon: <ClipboardList /> },
            ]}
          />
          <IconButton label="Run again" size="sm" onClick={() => void query.refetch()} disabled={Boolean(problem) || query.isFetching}>
            <RefreshCw />
          </IconButton>
        </div>
      </div>
      <div className="space-y-2 border-b border-zinc-800 px-3 py-2.5">
        {settings.mode === 'recent' ? (
          <div className="flex items-start gap-2">
            <QueryInput value={settings.query} onChange={(q) => set({ query: q })} placeholder={filter.trim() ? `Pipeline filter: ${filter.trim()}` : 'All logs'} className="flex-1" />
            <Select
              inputSize="sm"
              aria-label="Number of logs"
              value={String(settings.limit)}
              onChange={(e) => set({ limit: Number(e.target.value) })}
              options={[10, 25, 50].map((n) => ({ value: String(n), label: pluralize(n, 'log') }))}
              className="w-24 shrink-0"
            />
          </div>
        ) : (
          <>
            <Textarea
              mono
              rows={5}
              value={settings.samples}
              onChange={(e) => set({ samples: e.target.value })}
              spellCheck={false}
              placeholder={sampleHint ?? '127.0.0.1 - - [10/Oct/2026:13:55:36 +0000] "GET /api/cart HTTP/1.1" 502 157 "-" "curl/8.4.0"\n{"level":"error","msg":"payment declined","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736"}'}
              className="text-[11px] whitespace-pre"
            />
            <p className="text-[11px] leading-relaxed text-zinc-500">
              One log per line, as received. A JSON object with a <code className="text-zinc-400">message</code> plus fields like <code className="text-zinc-400">service</code> or{' '}
              <code className="text-zinc-400">attributes</code> is used as a full log record.
            </p>
          </>
        )}
        {settings.mode === 'recent' && <p className="text-[11px] text-zinc-500">Newest stored logs from the last 24 hours. Stored logs have already been through the saved pipelines.</p>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {problem ? (
          <EmptyState compact icon={<CircleSlash />} title="Nothing to preview" description={problem} />
        ) : query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !results ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-zinc-500">
            <Spinner /> Running the pipeline…
          </div>
        ) : results.length === 0 ? (
          <EmptyState
            compact
            icon={<History />}
            title="No matching logs"
            description={
              <>
                No logs from the last 24 hours match this search.{' '}
                <button type="button" className="cursor-pointer text-accent-300 hover:text-accent-200" onClick={() => set({ mode: 'samples' })}>
                  Paste sample logs
                </button>{' '}
                instead.
              </>
            }
          />
        ) : (
          <div className={clsx('transition-opacity', pending && 'opacity-60')}>
            <PreviewSummary results={results} />
            {results.map((r, i) => (
              <PreviewResultRow key={r.input.id ?? i} result={r} />
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

function PreviewSummary({ results }: { results: LogPreviewResult[] }) {
  const matched = results.filter((r) => r.matched).length;
  const changed = results.filter((r) => r.changes.length > 0).length;
  const dropped = results.filter((r) => r.dropped).length;
  const failed = results.filter((r) => r.errors.length > 0).length;
  return (
    <div className="sticky top-0 z-10 flex flex-wrap gap-x-3 gap-y-1 border-b border-zinc-800 bg-zinc-900/95 px-3 py-2 text-[11px] text-zinc-500 backdrop-blur">
      <span>
        <span className="font-medium text-zinc-200 tabular-nums">{matched}</span>/{results.length} matched
      </span>
      <span>
        <span className="font-medium text-zinc-200 tabular-nums">{changed}</span> changed
      </span>
      {dropped > 0 && (
        <span className="text-amber-300/90">
          <span className="font-medium tabular-nums">{dropped}</span> dropped
        </span>
      )}
      {failed > 0 && (
        <span className="text-rose-300">
          <span className="font-medium tabular-nums">{failed}</span> with errors
        </span>
      )}
    </div>
  );
}

const MAX_CHANGES = 12;

function PreviewResultRow({ result: r }: { result: LogPreviewResult }) {
  const [all, setAll] = useState(false);
  const shown = r.output ?? r.input;
  const changes = all ? r.changes : r.changes.slice(0, MAX_CHANGES);
  return (
    <div className={clsx('border-b border-zinc-800/70 px-3 py-2.5 last:border-b-0', !r.matched && 'opacity-55')}>
      <div className="flex min-w-0 items-center gap-2 text-[11px]">
        <StatusPill status={shown.status} />
        <span className="truncate text-zinc-400">{shown.service ?? 'no service'}</span>
        <span className="shrink-0 text-zinc-600 tabular-nums">{formatLogTime(shown.timestamp)}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {r.dropped ? (
            <Tag className="bg-amber-500/10 text-amber-300">dropped</Tag>
          ) : !r.matched ? (
            <Tag className="bg-zinc-800 text-zinc-400">filter not matched</Tag>
          ) : r.changes.length ? (
            <Tag className="bg-accent-500/10 text-accent-300">
              {r.changes.length} change{r.changes.length === 1 ? '' : 's'}
            </Tag>
          ) : (
            <Tag className="bg-zinc-800 text-zinc-400">unchanged</Tag>
          )}
          {r.input.id && (
            <Link to={`/logs?log=${encodeURIComponent(r.input.id)}&t=1d`} title="Open the stored log" className="text-zinc-600 hover:text-zinc-300">
              <ExternalLink className="size-3" />
            </Link>
          )}
        </span>
      </div>
      <p className="mt-1.5 line-clamp-3 font-mono text-[11px] leading-relaxed break-all text-zinc-300">{r.input.message || <span className="text-zinc-600 italic">empty message</span>}</p>
      {changes.length > 0 && (
        <dl className="mt-2 grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5 rounded-md bg-zinc-950/60 px-2 py-1.5 font-mono text-[11px]">
          {changes.map((c) => (
            <ChangeRow key={c.field} change={c} />
          ))}
          {r.changes.length > MAX_CHANGES && (
            <button type="button" onClick={() => setAll((a) => !a)} className="col-span-2 cursor-pointer text-left font-sans text-accent-300 hover:text-accent-200">
              {all ? 'Show fewer' : `Show ${r.changes.length - MAX_CHANGES} more changes`}
            </button>
          )}
        </dl>
      )}
      {r.errors.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {r.errors.map((e, i) => (
            <li key={i} className="flex gap-1.5 text-[11px] text-rose-300">
              <TriangleAlert className="mt-px size-3 shrink-0" />
              <span className="min-w-0 break-words">
                <span className="font-medium">
                  #{e.processor + 1} {e.name}:
                </span>{' '}
                {e.error}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Tag({ className, children }: { className: string; children: ReactNode }) {
  return <span className={clsx('rounded px-1.5 py-px text-[10px] font-medium', className)}>{children}</span>;
}

function ChangeValue({ value, removed }: { value: unknown; removed?: boolean }) {
  if (value === undefined || value === null) return <span className="text-zinc-600 italic">{removed ? 'removed' : 'none'}</span>;
  const text = displayValue(value);
  const shown = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return <span className={typeof value === 'string' ? 'text-emerald-200/90' : typeof value === 'number' ? 'text-sky-300' : 'text-amber-200/90'}>{typeof value === 'string' ? JSON.stringify(shown) : shown}</span>;
}

function ChangeRow({ change: c }: { change: LogPreviewChange }) {
  const added = c.before === undefined || c.before === null;
  return (
    <>
      <dt className="truncate text-zinc-400" title={c.field}>
        {c.field}
      </dt>
      <dd className="min-w-0 break-all">
        {added ? (
          <ChangeValue value={c.after} removed />
        ) : (
          <>
            <span className="line-through decoration-zinc-600 opacity-60">
              <ChangeValue value={c.before} />
            </span>
            <ArrowRight className="mx-1 inline size-3 text-zinc-600" />
            <ChangeValue value={c.after} removed />
          </>
        )}
      </dd>
    </>
  );
}
