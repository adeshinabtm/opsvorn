// Patterns: logs grouped by message template (fingerprint), with volume, status mix, the services
// emitting them and a sparkline. A click narrows the explorer to the pattern.
import { serviceLabel } from '@shared/apm';
import type { LogPattern } from '@shared/logs';
import { clsx } from 'clsx';
import { ExternalLink, Shapes } from 'lucide-react';
import { Fragment, useMemo, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, ErrorState, RelativeTime } from '../../components/data';
import { SearchBar, setSearchTerm } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Card, Spinner } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useLogPatterns } from './api';
import { LOG_SEARCH_EXAMPLES, LogsHeader, Sparkline, StatusMix, statusMeta, statusRank, useLogsHref, useQueryParam } from './common';

const TOKEN = /<(?:\*|date|time|uuid|email|ip|hex|num)>/g;

/** The template with its masked variable parts set off as chips. */
function Template({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    const i = m.index ?? 0;
    if (i > at) parts.push(text.slice(at, i));
    parts.push(
      <span key={i} className="mx-px rounded-[3px] bg-accent-500/15 px-[3px] text-[11px] text-accent-200">
        {m[0].slice(1, -1)}
      </span>,
    );
    at = i + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</>;
}

/** The most common status of the pattern, and the most severe one when it is worse. */
function patternStatus(p: LogPattern): { main: string; worst: { status: string; share: number } | null } {
  const present = Object.entries(p.statuses)
    .map(([status, n]) => [status, n ?? 0] as const)
    .filter(([, n]) => n > 0);
  if (!present.length) return { main: 'info', worst: null };
  const main = [...present].sort((a, b) => b[1] - a[1] || statusRank(a[0]) - statusRank(b[0]))[0]![0];
  const [worst, n] = [...present].sort((a, b) => statusRank(a[0]) - statusRank(b[0]))[0]!;
  const total = present.reduce((sum, [, c]) => sum + c, 0);
  return { main, worst: statusRank(worst) < statusRank(main) ? { status: worst, share: (n / total) * 100 } : null };
}

const formatShare = (pct: number) => (pct >= 10 ? `${Math.round(pct)}%` : pct >= 0.1 ? `${pct.toFixed(1)}%` : '<0.1%');

export default function Patterns() {
  useDocumentTitle('Log patterns');
  const [q, setQ] = useQueryParam();
  const range = useTimeRange('1h');
  const href = useLogsHref();
  const navigate = useNavigate();
  const patterns = useLogPatterns({ query: q, from: range.from, to: range.to, limit: 100 });
  const data = patterns.data;
  const maxCount = useMemo(() => Math.max(1, ...(data?.patterns.map((p) => p.count) ?? [1])), [data]);

  const open = (p: LogPattern, extra: Record<string, string> = {}) =>
    navigate(href('/logs', { q: setSearchTerm(q, 'fingerprint', p.fingerprint, 'include'), ...extra }));

  return (
    <div>
      <LogsHeader tab="patterns" actions={<TimeRangePicker value={range} />}>
        <SearchBar value={q} onSubmit={setQ} examples={LOG_SEARCH_EXAMPLES} placeholder="Narrow the logs to cluster, e.g. status:error service:checkout" />
      </LogsHeader>
      <Card>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-400">
          <Shapes className="size-3.5 text-zinc-500" />
          {data ? (
            <span>
              <span className="font-semibold text-zinc-100 tabular-nums">{formatNumber(data.patterns.length)}</span> patterns in{' '}
              <span className="font-semibold text-zinc-100 tabular-nums">{formatNumber(data.total)}</span> {data.total === 1 ? 'log' : 'logs'}
              {data.sampled && data.sampleFrom !== null && (
                <span className="text-amber-300/80">
                  {' '}
                  · sampled: the most recent logs since <RelativeTime value={new Date(data.sampleFrom).toISOString()} />
                </span>
              )}
            </span>
          ) : (
            <span>Clustering logs by message pattern…</span>
          )}
          {patterns.isFetching && <Spinner className="size-3" />}
          <span className="ml-auto text-[11px] text-zinc-500">Numbers, IDs, IPs, dates and quoted values are masked to group similar messages.</span>
        </div>
        {patterns.error && !data ? (
          <ErrorState error={patterns.error} onRetry={() => void patterns.refetch()} />
        ) : !data ? (
          <div className="flex justify-center py-16">
            <Spinner />
          </div>
        ) : data.patterns.length === 0 ? (
          <EmptyState icon={<Shapes />} title="No logs to cluster" description="No logs match the query in this time range. Widen the range or clear the query." />
        ) : (
          <div className={clsx('overflow-x-auto transition-opacity', patterns.isPlaceholderData && 'opacity-60')}>
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
                  <th className="w-32 py-2 pr-3 pl-4 font-medium">Count</th>
                  <th className="w-36 px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Pattern</th>
                  <th className="w-36 px-3 py-2 font-medium">Volume</th>
                  <th className="w-28 py-2 pr-4 pl-3 font-medium">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {data.patterns.map((p) => {
                  const { main, worst } = patternStatus(p);
                  const share = data.total ? (p.count / data.total) * 100 : 0;
                  return (
                    <tr
                      key={p.fingerprint}
                      onClick={() => open(p)}
                      className="group cursor-pointer border-b border-zinc-800/50 align-top last:border-b-0 hover:bg-zinc-800/30"
                    >
                      <td className="py-2.5 pr-3 pl-4">
                        <div className="font-semibold text-zinc-100 tabular-nums">{formatNumber(p.count)}</div>
                        <div className="mt-1 flex items-center gap-1.5">
                          <div className="h-1 w-14 overflow-hidden rounded-full bg-zinc-800">
                            <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${Math.max(2, (p.count / maxCount) * 100)}%` }} />
                          </div>
                          <span className="text-[10px] text-zinc-500 tabular-nums">{share >= 0.1 ? `${share.toFixed(1)}%` : '<0.1%'}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-baseline gap-1.5 text-[11px] whitespace-nowrap">
                          <span className={clsx('font-medium', statusMeta(main).text)}>{statusMeta(main).label}</span>
                          {worst && (
                            <span className={clsx('text-[10px] tabular-nums', statusMeta(worst.status).text)} title={`${formatShare(worst.share)} of these logs are ${worst.status}`}>
                              {formatShare(worst.share)} {worst.status}
                            </span>
                          )}
                        </div>
                        <StatusMix statuses={p.statuses} className="mt-1.5 w-20" />
                      </td>
                      <td className="max-w-0 px-3 py-2.5">
                        <div className="line-clamp-3 font-mono text-[12px] leading-[18px] break-words text-zinc-200">
                          <Template text={p.template} />
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                          {p.services.slice(0, 4).map((s) => (
                            <span key={s} className="rounded bg-zinc-800/80 px-1.5 py-px text-zinc-400">
                              {serviceLabel(s)}
                            </span>
                          ))}
                          {p.services.length > 4 && <span>+{p.services.length - 4}</span>}
                          <Link
                            to={href('/logs', { q: setSearchTerm(q, 'fingerprint', p.fingerprint, 'include'), log: p.sampleId })}
                            onClick={(e) => e.stopPropagation()}
                            className="invisible inline-flex items-center gap-1 text-accent-300 group-hover:visible hover:text-accent-200"
                          >
                            <ExternalLink className="size-3" /> Latest sample
                          </Link>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <Sparkline values={p.sparkline} color={statusMeta(main).color} width={128} height={26} />
                      </td>
                      <td className="py-2.5 pr-4 pl-3 whitespace-nowrap text-zinc-400">
                        <RelativeTime value={p.lastSeen} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
