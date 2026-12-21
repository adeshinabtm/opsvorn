import clsx from 'clsx';
import { ArrowRight, Clock, CornerDownLeft, Sparkles, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { AiQueryResult, AiQuerySource } from '@shared/assistant';
import { CopyButton } from '../../components/data';
import { Popover } from '../../components/overlay';
import { relativeRangeLabel } from '../../components/timerange';
import { Button, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { aiApi, useAiStatus } from './api';
import { ProviderBadge } from './util';

const EXAMPLES: Record<AiQuerySource, string[]> = {
  logs: ['Errors from checkout in the last hour', 'Payment timeouts mentioning card_declined', 'Warnings from search excluding health checks'],
  spans: ['Slow checkout requests over 500ms', 'Failed calls to the payments service today', 'Database spans slower than 1 second'],
  metrics: ['p95 checkout latency by region', 'Error rate of payments over the last day', 'CPU usage by host'],
};

const NOUN: Record<AiQuerySource, string> = { logs: 'log search', spans: 'trace search', metrics: 'metric query' };

/**
 * "Ask AI" for the explorers: describe what you want in plain language and get a query back.
 * `apply` writes the query into a copy of the URL parameters; a suggested time range is applied too.
 */
export function AskAiQuery({
  source,
  current,
  apply,
  className,
}: {
  source: AiQuerySource;
  current?: string;
  apply: (params: URLSearchParams, query: string) => URLSearchParams;
  className?: string;
}) {
  const status = useAiStatus();
  const [, setParams] = useSearchParams();
  const [text, setText] = useState('');
  const [refine, setRefine] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiQueryResult | null>(null);
  const seq = useRef(0);
  if (!status.data?.enabled) return null;
  const hasCurrent = Boolean(current?.trim());

  const ask = async (value = text) => {
    const t = value.trim();
    if (!t) return;
    const n = ++seq.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const r = await aiApi.query({ source, text: t, ...(hasCurrent && refine ? { current: current!.trim() } : {}) });
      if (n === seq.current) setResult(r);
    } catch (err) {
      if (n === seq.current) setError(errorMessage(err));
    } finally {
      if (n === seq.current) setBusy(false);
    }
  };

  const use = (r: AiQueryResult, close: () => void) => {
    setParams((prev) => {
      const next = apply(new URLSearchParams(prev), r.query);
      if (r.range) {
        next.set('t', r.range);
        next.delete('from');
        next.delete('to');
      }
      return next;
    });
    close();
    setResult(null);
    setText('');
  };

  return (
    <Popover
      align="right"
      width="w-[min(28rem,calc(100vw-2rem))]"
      trigger={({ open, toggle }) => (
        <Button size="sm" variant="secondary" icon={<Sparkles className="text-accent-300" />} onClick={toggle} aria-expanded={open} className={className} title={`Describe what you want and get a ${NOUN[source]}`}>
          Ask AI
        </Button>
      )}
    >
      {(close) => (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <Sparkles className="size-3.5 text-accent-300" />
            <span className="text-[12.5px] font-medium text-zinc-200">Describe the {NOUN[source]} you want</span>
            {status.data && <ProviderBadge provider={status.data.providers.nlquery} className="ml-auto" />}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (result?.valid && !busy) use(result, close);
              else void ask();
            }}
            className="flex items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-950/60 pr-1 focus-within:border-accent-500/60"
          >
            <input
              autoFocus
              value={text}
              maxLength={500}
              onChange={(e) => {
                setText(e.target.value);
                if (result) setResult(null);
              }}
              placeholder={EXAMPLES[source][0]}
              aria-label="Describe the query"
              className="min-w-0 flex-1 bg-transparent px-2.5 py-2 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
            {result?.valid && !busy ? (
              <span className="flex shrink-0 items-center gap-1 px-1.5 text-[11px] text-zinc-500">
                <CornerDownLeft className="size-3" />
                to apply
              </span>
            ) : (
              <Button type="submit" size="xs" variant="secondary" disabled={busy || !text.trim()} icon={busy ? <Spinner className="size-3" /> : <CornerDownLeft />}>
                Ask
              </Button>
            )}
          </form>
          {hasCurrent && (
            <label className="flex items-center gap-1.5 text-[11.5px] text-zinc-500">
              <input type="checkbox" checked={refine} onChange={(e) => setRefine(e.target.checked)} className="accent-[var(--color-accent-500)]" />
              Refine the current query
              <code className="max-w-[16rem] truncate rounded bg-white/[0.04] px-1 font-mono text-[11px] text-zinc-400">{current}</code>
            </label>
          )}
          {error && (
            <div className="flex items-start gap-1.5 rounded-md bg-rose-500/[0.08] px-2.5 py-2 text-[12px] text-rose-200">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {error}
            </div>
          )}
          {result ? (
            <div className="flex flex-col gap-2 rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
              <div className="flex items-start gap-2">
                <code className={clsx('min-w-0 flex-1 font-mono text-[12.5px] break-words whitespace-pre-wrap', result.valid ? 'text-zinc-100' : 'text-rose-200')}>{result.query || '(empty)'}</code>
                {result.query && <CopyButton text={result.query} size="sm" />}
              </div>
              {result.explanation && <p className="text-[12px] leading-relaxed text-zinc-400">{result.explanation}</p>}
              {!result.valid && result.error && (
                <p className="flex items-start gap-1.5 text-[12px] text-amber-300">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  <span>This query doesn't parse: {result.error}. Try rephrasing.</span>
                </p>
              )}
              <div className="flex items-center gap-2">
                {result.range && (
                  <span className="inline-flex items-center gap-1 rounded bg-white/[0.05] px-1.5 py-0.5 text-[11px] text-zinc-400">
                    <Clock className="size-3" />
                    {relativeRangeLabel(result.range)}
                  </span>
                )}
                <Button size="xs" variant="primary" icon={<ArrowRight />} className="ml-auto" disabled={!result.valid} onClick={() => use(result, close)}>
                  Apply
                </Button>
              </div>
            </div>
          ) : (
            !busy &&
            !error && (
              <div className="flex flex-col gap-0.5">
                {EXAMPLES[source].map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    onClick={() => {
                      setText(ex);
                      void ask(ex);
                    }}
                    className="rounded px-1.5 py-1 text-left text-[12px] text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-300"
                  >
                    {ex}
                  </button>
                ))}
              </div>
            )
          )}
          {busy && (
            <div className="flex items-center gap-2 px-1 py-1 text-[12px] text-zinc-500">
              <Spinner className="size-3" />
              Writing the query…
            </div>
          )}
        </div>
      )}
    </Popover>
  );
}
