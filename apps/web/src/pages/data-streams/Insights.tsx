import { clsx } from 'clsx';
import { ArrowRight, CircleCheck, Flame, Lightbulb, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { MapResponse } from './api';
import { LAG_CRIT_S, LAG_WARN_S, LAT_WARN_MS, drainLabel, formatLagSeconds, formatMessages, formatP, queuePath, serviceViewPath, useDsmLink } from './util';

type Severity = 'crit' | 'warn' | 'info' | 'ok';

interface Insight {
  key: string;
  severity: Severity;
  title: string;
  body: ReactNode;
  to: string;
  cta: string;
}

const STYLES: Record<Severity, { border: string; icon: ReactNode }> = {
  crit: { border: 'border-l-rose-400', icon: <Flame className="size-4 text-rose-300" /> },
  warn: { border: 'border-l-amber-400', icon: <TriangleAlert className="size-4 text-amber-300" /> },
  info: { border: 'border-l-sky-400', icon: <Lightbulb className="size-4 text-sky-300" /> },
  ok: { border: 'border-l-emerald-400', icon: <CircleCheck className="size-4 text-emerald-300" /> },
};

const Code = ({ children }: { children: ReactNode }) => <span className="font-mono text-zinc-100">{children}</span>;

/** Bottleneck callouts derived from the map: the worst consumer lag, the slowest hop, failing consumers and broken context. */
export function buildInsights(data: MapResponse): Insight[] {
  const out: Insight[] = [];
  const lagging = data.edges
    .filter((e) => e.lag && (e.lag.lagSeconds ?? 0) >= LAG_WARN_S)
    .sort((a, b) => (b.lag!.lagSeconds ?? 0) - (a.lag!.lagSeconds ?? 0));
  for (const e of lagging.slice(0, 2)) {
    const lag = e.lag!;
    const who = e.service ? (
      <>
        <Code>{e.service}</Code>
        {e.group ? <> (group <Code>{e.group}</Code>)</> : null}
      </>
    ) : (
      <>
        group <Code>{e.group}</Code>
      </>
    );
    out.push({
      key: `lag:${e.id}`,
      severity: (lag.lagSeconds ?? 0) >= LAG_CRIT_S ? 'crit' : 'warn',
      title: `Consumer lag on ${e.topic}`,
      body: (
        <>
          {who} is <b className="text-zinc-100">{formatLagSeconds(lag.lagSeconds)}</b> behind ({formatMessages(lag.lag)} messages) and{' '}
          {lag.trend === 'growing' ? 'still falling behind' : lag.trend === 'draining' ? `draining (${drainLabel(lag)} to catch up)` : 'holding steady'}.
        </>
      ),
      to: queuePath(e.system, e.topic),
      cta: 'Queue details',
    });
  }

  const hops = data.edges.filter((e) => e.service && e.latency.p95 !== null && e.latency.p95 >= LAT_WARN_MS).sort((a, b) => (b.latency.p95 ?? 0) - (a.latency.p95 ?? 0));
  const slow = hops[0];
  if (slow) {
    out.push({
      key: `slow:${slow.id}`,
      severity: 'warn',
      title: 'Slowest hop',
      body:
        slow.kind === 'consume' ? (
          <>
            Messages wait <b className="text-zinc-100">{formatP(slow.latency)}</b> (p95) in <Code>{slow.topic}</Code> before <Code>{slow.service}</Code> picks them up
            {slow.pathLatency?.p95 ? <>; end-to-end p95 at this point is {formatP(slow.pathLatency)}</> : null}.
          </>
        ) : (
          <>
            <Code>{slow.service}</Code> takes <b className="text-zinc-100">{formatP(slow.latency)}</b> (p95) between consuming a message and producing to <Code>{slow.topic}</Code>.
          </>
        ),
      to: slow.kind === 'consume' ? queuePath(slow.system, slow.topic) : serviceViewPath(slow.service),
      cta: slow.kind === 'consume' ? 'Queue details' : 'Service streams',
    });
  }

  const failing = data.edges.filter((e) => e.errors > 0).sort((a, b) => b.errors - a.errors)[0];
  if (failing) {
    out.push({
      key: `err:${failing.id}`,
      severity: failing.messages > 0 && failing.errors / failing.messages >= 0.05 ? 'crit' : 'warn',
      title: failing.kind === 'consume' ? 'Failing consumer' : 'Failing producer',
      body: (
        <>
          <Code>{failing.service}</Code> {failing.kind === 'consume' ? 'failed to process' : 'failed to publish'} {formatMessages(failing.errors)} of {formatMessages(failing.messages)} messages{' '}
          {failing.kind === 'consume' ? 'from' : 'to'} <Code>{failing.topic}</Code>.
        </>
      ),
      to: serviceViewPath(failing.service),
      cta: 'Service streams',
    });
  }

  const unlinked = data.edges.filter((e) => e.kind === 'consume' && e.unlinked > 0).sort((a, b) => b.unlinked - a.unlinked)[0];
  if (unlinked) {
    out.push({
      key: `ctx:${unlinked.id}`,
      severity: 'info',
      title: 'Missing pathway context',
      body: (
        <>
          {formatMessages(unlinked.unlinked)} messages consumed by <Code>{unlinked.service}</Code> from <Code>{unlinked.topic}</Code> arrived without a producer span: the producer is not traced or
          does not propagate trace context headers.
        </>
      ),
      to: queuePath(unlinked.system, unlinked.topic),
      cta: 'Queue details',
    });
  }

  if (!lagging.length) {
    const groups = data.edges.filter((e) => e.lag);
    const max = Math.max(0, ...groups.map((e) => e.lag!.lagSeconds ?? 0));
    if (groups.length)
      out.unshift({
        key: 'ok',
        severity: 'ok',
        title: 'Consumers are keeping up',
        body: (
          <>
            All {groups.length} consumer {groups.length === 1 ? 'group is' : 'groups are'} within {formatLagSeconds(LAG_WARN_S)} of the head; the highest lag is{' '}
            <b className="text-zinc-100">{formatLagSeconds(max)}</b>.
          </>
        ),
        to: '/data-streams/queues',
        cta: 'All queues',
      });
  }
  return out.slice(0, 3);
}

export function Insights({ data }: { data: MapResponse }) {
  const link = useDsmLink();
  const items = buildInsights(data);
  if (!items.length) return null;
  return (
    <div className="mb-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Insights">
      {items.map((i) => (
        <div key={i.key} className={clsx('flex flex-col gap-1.5 rounded-lg border border-l-2 border-zinc-800 bg-zinc-900/40 px-3.5 py-3', STYLES[i.severity].border)}>
          <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
            {STYLES[i.severity].icon}
            <span className="truncate">{i.title}</span>
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">{i.body}</p>
          <Link to={link(i.to)} className="mt-auto inline-flex w-fit items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
            {i.cta} <ArrowRight className="size-3" />
          </Link>
        </div>
      ))}
    </div>
  );
}
