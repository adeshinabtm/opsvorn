import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  Activity,
  ArrowUpRight,
  CalendarClock,
  Check,
  GitBranch,
  History,
  Lightbulb,
  MessageSquareText,
  Network,
  RotateCcw,
  ScrollText,
  Send,
  Siren,
  Sparkles,
  Target,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AiHypothesis, AiInvestigation, AiInvestigationFindings } from '@shared/assistant';
import { ErrorState, LoadingState } from '../../components/data';
import { Drawer } from '../../components/overlay';
import { Badge, Button, ButtonLink, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs, formatNumber, formatPct, relativeTime, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { aiApi, aiKeys, useAiStatus, useInvestigation, useInvestigations } from './api';
import { Sources, ToolSteps } from './chat';
import { AnswerMarkdown } from './markdown';
import { ConfidenceBadge, InvestigationStatus, ProviderBadge, SectionLabel, hypothesisIcon } from './util';

const REUSE_MS = 30 * 60_000;

/**
 * "Investigate with AI" for alert and incident pages. Opens the latest run for the target when it is recent
 * (including automatic ones), otherwise starts a new one, and shows it in a drawer that follows progress.
 */
export function InvestigateButton({
  targetType,
  targetRef,
  size = 'sm',
  className,
}: {
  targetType: 'alert' | 'incident';
  targetRef: string;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const status = useAiStatus();
  const enabled = status.data?.enabled !== false;
  const list = useInvestigations({ targetType, ref: targetRef, limit: 10 }, enabled);
  const [openId, setOpenId] = useState<string | null>(null);
  const qc = useQueryClient();
  const start = useAction(() => aiApi.investigate({ targetType, ref: targetRef }), {
    invalidate: [['assistant', 'investigations']],
    onSuccess: (inv) => {
      qc.setQueryData(aiKeys.investigation(inv.id), inv);
      setOpenId(inv.id);
    },
  });
  if (!enabled) return null;
  const history = list.data ?? [];
  const latest = history[0];
  const running = latest?.status === 'running';
  const open = () => {
    if (latest && (running || Date.now() - (latest.finishedAt ?? latest.createdAt) < REUSE_MS)) setOpenId(latest.id);
    else start.mutate();
  };
  return (
    <>
      <Button
        size={size}
        className={clsx('border-accent-500/30 hover:border-accent-400/50', className)}
        icon={running ? <Spinner className="text-accent-300" /> : <Sparkles className="text-accent-300" />}
        loading={start.isPending}
        onClick={open}
        title={latest ? `Last investigated ${relativeTime(latest.createdAt)}` : 'Correlates changes, errors, traces, dependencies and past incidents'}
      >
        {running ? 'Investigating…' : 'Investigate with AI'}
      </Button>
      <Drawer
        open={Boolean(openId)}
        onClose={() => setOpenId(null)}
        size="lg"
        title={
          <span className="flex items-center gap-2">
            <Sparkles className="size-4 text-accent-300" />
            AI investigation
          </span>
        }
        description={latest?.targetTitle ?? (targetType === 'alert' ? `Alert #${targetRef}` : targetRef)}
        footer={openId ? <DrawerFooter id={openId} rerun={() => start.mutate()} rerunning={start.isPending} /> : undefined}
      >
        {openId && <InvestigationLoader id={openId} />}
        {history.length > 1 && (
          <div className="mt-6 border-t border-zinc-800 pt-4">
            <SectionLabel>
              <History className="size-3.5" />
              Earlier runs
            </SectionLabel>
            <div className="flex flex-col gap-0.5">
              {history.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => setOpenId(h.id)}
                  className={clsx(
                    'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors',
                    h.id === openId ? 'bg-zinc-800/80 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200',
                  )}
                >
                  <InvestigationStatus inv={h} />
                  <span className="min-w-0 flex-1 truncate">{h.hypotheses[0]?.title ?? (h.status === 'running' ? 'Running…' : h.error ?? 'No likely cause found')}</span>
                  <span className="shrink-0 text-zinc-600">{relativeTime(h.createdAt)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </Drawer>
    </>
  );
}

function InvestigationLoader({ id }: { id: string }) {
  const q = useInvestigation(id);
  if (q.isLoading) return <LoadingState label="Loading investigation" />;
  if (q.error || !q.data) return <ErrorState error={q.error ?? new Error('Investigation not found')} onRetry={() => void q.refetch()} />;
  return <InvestigationView inv={q.data} compact />;
}

function DrawerFooter({ id, rerun, rerunning }: { id: string; rerun: () => void; rerunning: boolean }) {
  const q = useInvestigation(id);
  const inv = q.data;
  return (
    <>
      {inv && <FollowUpButton inv={inv} />}
      <span className="flex-1" />
      <Button size="sm" variant="ghost" icon={<RotateCcw />} loading={rerunning} disabled={inv?.status === 'running'} onClick={rerun}>
        Run again
      </Button>
      {inv && inv.status === 'done' && <PostButton inv={inv} />}
      <ButtonLink size="sm" to={`/assistant/investigations/${id}`} icon={<ArrowUpRight />}>
        Open
      </ButtonLink>
    </>
  );
}

export function FollowUpButton({ inv, variant = 'ghost' }: { inv: AiInvestigation; variant?: 'ghost' | 'secondary' }) {
  const ref = inv.targetType === 'alert' ? `alert=${encodeURIComponent(inv.targetRef)}` : `incident=${encodeURIComponent(inv.targetRef)}`;
  const top = inv.hypotheses[0]?.title;
  const prompt = top ? `The investigation's top hypothesis is "${top}". What should we check or do next?` : 'What should we check next?';
  return (
    <ButtonLink size="sm" variant={variant} icon={<MessageSquareText />} to={`/assistant?${ref}&prompt=${encodeURIComponent(prompt)}`}>
      Ask a follow-up
    </ButtonLink>
  );
}

export function PostButton({ inv }: { inv: AiInvestigation }) {
  const responder = useCan('responder');
  const post = useAction(() => aiApi.postInvestigation(inv.id), {
    invalidate: [['assistant', 'investigation'], ['assistant', 'investigations'], 'incidents', 'alert', 'alerts'],
    success: inv.targetType === 'incident' ? 'Posted to the incident timeline' : 'Added to the alert log',
  });
  if (!responder) return null;
  if (inv.postedAt)
    return (
      <Badge tone="emerald" icon={<Check />} title={formatDateTime(inv.postedAt)}>
        Posted {relativeTime(inv.postedAt)}
      </Badge>
    );
  return (
    <Button size="sm" variant="primary" icon={<Send />} loading={post.isPending} onClick={() => post.mutate()}>
      {inv.targetType === 'incident' ? 'Post to timeline' : 'Add to alert log'}
    </Button>
  );
}

// ------------------------------------------------------------------------------------------ the report

const RUNNING_CHECKS = [
  'Reading the target and its services',
  'Looking for deploys, config and flag changes',
  'Grouping error logs into patterns',
  'Finding failing endpoints in traces',
  'Checking upstream and downstream dependencies',
  'Comparing failing requests with all requests',
  'Searching for similar past incidents',
];

export function InvestigationView({ inv, compact }: { inv: AiInvestigation; compact?: boolean }) {
  const duration = inv.finishedAt ? inv.finishedAt - inv.createdAt : null;
  const status = useAiStatus();
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-zinc-500">
        <InvestigationStatus inv={inv} />
        <ProviderBadge provider={inv.provider ?? status.data?.providers.investigations} />
        <span>
          {inv.trigger === 'auto' ? 'Started automatically' : inv.createdBy ? `Started by ${inv.createdBy.name}` : 'Started'} {relativeTime(inv.createdAt)}
        </span>
        {duration !== null && <span>took {formatMs(duration)}</span>}
        {inv.tokensIn + inv.tokensOut > 0 && <span>{pluralize(inv.tokensIn + inv.tokensOut, 'token')}</span>}
        {!compact && (
          <Link to={inv.targetUrl} className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
            {inv.targetType === 'alert' ? 'Open alert' : `Open ${inv.targetRef}`}
            <ArrowUpRight className="size-3" />
          </Link>
        )}
      </div>

      {inv.status === 'running' && <RunningPanel startedAt={inv.createdAt} />}
      {inv.status === 'failed' && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2.5 text-[12.5px] text-rose-200">
          The investigation failed: {inv.error ?? 'unknown error'}
        </div>
      )}

      {inv.summary && (
        <section>
          <SectionLabel>Summary</SectionLabel>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-3">
            <AnswerMarkdown source={inv.summary} citations={inv.citations} />
          </div>
        </section>
      )}

      {inv.status === 'done' && (
        <section>
          <SectionLabel>Likely causes</SectionLabel>
          {inv.hypotheses.length ? (
            <ol className="flex flex-col gap-2">
              {inv.hypotheses.map((h, i) => (
                <HypothesisCard key={i} h={h} rank={i + 1} citations={inv.citations} />
              ))}
            </ol>
          ) : (
            <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-5 text-center text-[12.5px] text-zinc-500">
              Nothing stood out: no recent changes, failing dependencies or unusual attributes in the window.
            </div>
          )}
        </section>
      )}

      {inv.findings && <Findings f={inv.findings} compact={compact} />}

      {inv.steps.length > 0 && (
        <section>
          <ToolSteps steps={inv.steps.map((c) => ({ id: c.id, name: c.name, title: c.title, args: c.args, call: c }))} citations={inv.citations} />
          {inv.citations.length > 0 && <Sources citations={inv.citations} compact={compact} />}
        </section>
      )}
    </div>
  );
}

function RunningPanel({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 750);
    return () => clearInterval(t);
  }, []);
  const elapsed = Math.max(0, now - startedAt);
  const reached = Math.min(RUNNING_CHECKS.length - 1, Math.floor(elapsed / 1500));
  return (
    <div className="rounded-lg border border-accent-500/25 bg-accent-500/[0.05] px-4 py-3">
      <div className="mb-2 flex items-center gap-2 text-[12.5px] font-medium text-accent-200">
        <Spinner className="size-3.5 text-accent-300" />
        Investigating… this usually takes a few seconds
      </div>
      <ul className="flex flex-col gap-1">
        {RUNNING_CHECKS.map((c, i) => (
          <li key={c} className={clsx('flex items-center gap-2 text-[12px]', i <= reached ? 'text-zinc-300' : 'text-zinc-600')}>
            {i < reached ? <Check className="size-3 text-emerald-400" /> : i === reached ? <Spinner className="size-3" /> : <span className="size-3" />}
            {c}
          </li>
        ))}
      </ul>
    </div>
  );
}

function HypothesisCard({ h, rank, citations }: { h: AiHypothesis; rank: number; citations: AiInvestigation['citations'] }) {
  const Icon = hypothesisIcon(h.category);
  return (
    <li className={clsx('rounded-lg border px-4 py-3', rank === 1 ? 'border-accent-500/30 bg-accent-500/[0.04]' : 'border-zinc-800 bg-zinc-900/30')}>
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border',
            rank === 1 ? 'border-accent-500/40 bg-accent-500/10 text-accent-300' : 'border-zinc-700 bg-zinc-800/60 text-zinc-400',
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[13.5px] font-semibold text-zinc-100">
              <span className="mr-1.5 text-zinc-500 tabular-nums">{rank}.</span>
              {h.title}
            </h4>
            <ConfidenceBadge confidence={h.confidence} score={h.score} />
          </div>
          <div className="mt-1.5 h-1 w-40 overflow-hidden rounded-full bg-zinc-800" title={`Score ${Math.round(h.score * 100)} / 100`}>
            <div
              className={clsx('h-full rounded-full', h.confidence === 'high' ? 'bg-emerald-400' : h.confidence === 'medium' ? 'bg-amber-400' : 'bg-zinc-500')}
              style={{ width: `${Math.round(h.score * 100)}%` }}
            />
          </div>
          <AnswerMarkdown source={h.explanation} citations={citations} className="mt-2 text-[12.5px]" />
          {h.evidence.length > 0 && (
            <ul className="mt-2 flex flex-col gap-1">
              {h.evidence.map((e, i) => (
                <li key={i}>
                  <Link to={e.url} className="group inline-flex max-w-full items-center gap-1.5 text-[12px] text-zinc-400 hover:text-zinc-100">
                    <ArrowUpRight className="size-3 shrink-0 text-zinc-600 group-hover:text-accent-300" />
                    <span className="truncate">{e.label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </li>
  );
}

// ------------------------------------------------------------------------------------------ raw findings

function Findings({ f, compact }: { f: AiInvestigationFindings; compact?: boolean }) {
  const window = `${formatDateTime(f.window.from, { hour: 'numeric', minute: '2-digit' })} – ${formatDateTime(f.window.to, { hour: 'numeric', minute: '2-digit' })}`;
  const sections = [
    f.changes.length > 0 && (
      <FindingGroup key="changes" icon={CalendarClock} title="Changes before it started" count={f.changes.length}>
        {f.changes.slice(0, 8).map((c, i) => (
          <Row key={i} to={c.url} meta={c.minutesBefore >= 0 ? `${c.minutesBefore}m before` : `${-c.minutesBefore}m after`}>
            <Badge tone={c.kind === 'deployment' ? 'violet' : c.kind === 'feature_flag' ? 'sky' : 'neutral'} className="shrink-0">
              {c.kind.replace('_', ' ')}
            </Badge>
            <span className="truncate">{c.title}</span>
            {c.service && <span className="shrink-0 text-zinc-600">{c.service}</span>}
          </Row>
        ))}
      </FindingGroup>
    ),
    f.errors.length > 0 && (
      <FindingGroup key="errors" icon={ScrollText} title="Error log patterns" count={f.errors.length}>
        {f.errors.slice(0, 6).map((e, i) => (
          <Row key={i} to={e.url} meta={`${formatNumber(e.count)}×`}>
            <span className="truncate font-mono text-[11.5px]">{e.pattern}</span>
            {e.service && <span className="shrink-0 text-zinc-600">{e.service}</span>}
          </Row>
        ))}
      </FindingGroup>
    ),
    f.traces.length > 0 && (
      <FindingGroup key="traces" icon={GitBranch} title="Failing endpoints" count={f.traces.length}>
        {f.traces.slice(0, 6).map((t, i) => (
          <Row key={i} to={t.url} meta={`${pluralize(t.errors, 'error')} · ${formatPct(t.share * 100, 0)}`}>
            <span className="shrink-0 text-zinc-500">{t.service}</span>
            <span className="truncate font-mono text-[11.5px]">{t.resource}</span>
          </Row>
        ))}
      </FindingGroup>
    ),
    f.dependencies.length > 0 && (
      <FindingGroup key="deps" icon={Network} title="Dependencies" count={f.dependencies.length}>
        {f.dependencies.slice(0, 6).map((d, i) => {
          // With several investigated services, name the one on the other end of the edge.
          const via = f.services.length > 1 && d.via?.length ? d.via.join(', ') : null;
          return (
            <Row key={i} to={d.url} meta={`${formatPct(d.errorRate, d.errorRate >= 10 ? 0 : 1)} of ${pluralize(d.calls, 'call')} fail`}>
              <Badge tone="neutral" className="shrink-0">
                {d.direction}
              </Badge>
              {via && d.direction === 'downstream' && <span className="shrink-0 text-zinc-500">{via} →</span>}
              <span className={clsx('truncate', d.errorRate >= 5 && 'text-rose-300')}>{d.name}</span>
              {via && d.direction === 'upstream' && <span className="shrink-0 text-zinc-500">→ {via}</span>}
            </Row>
          );
        })}
      </FindingGroup>
    ),
    f.dimensions.length > 0 && (
      <FindingGroup key="dims" icon={Target} title="Over-represented in failing requests" count={f.dimensions.length}>
        {f.dimensions.slice(0, 6).map((d, i) => (
          <Row key={i} to={d.url} meta={`${formatPct(d.selectionPct, 0)} vs ${formatPct(d.baselinePct, 0)}`}>
            <span className="shrink-0 text-zinc-500">{d.label}</span>
            <span className="truncate font-mono text-[11.5px]">{d.value}</span>
          </Row>
        ))}
      </FindingGroup>
    ),
    f.anomalies.length > 0 && (
      <FindingGroup key="anomalies" icon={Lightbulb} title="Anomalies" count={f.anomalies.length}>
        {f.anomalies.slice(0, 6).map((a, i) => (
          <Row key={i} to={a.url} meta={a.severity}>
            <span className="truncate">{a.title}</span>
          </Row>
        ))}
      </FindingGroup>
    ),
    f.monitors.length > 0 && (
      <FindingGroup key="monitors" icon={Activity} title="Monitors" count={f.monitors.length}>
        {f.monitors.slice(0, 6).map((m) => (
          <Row key={m.id} to={m.url} meta={m.status}>
            <span className={clsx('size-1.5 shrink-0 rounded-full', m.status === 'up' ? 'bg-emerald-400' : m.status === 'down' ? 'bg-rose-400' : 'bg-zinc-500')} />
            <span className="truncate">{m.name}</span>
            {m.message && <span className="truncate text-zinc-600">{m.message}</span>}
          </Row>
        ))}
      </FindingGroup>
    ),
    f.similar.length > 0 && (
      <FindingGroup key="similar" icon={Siren} title="Similar past incidents" count={f.similar.length}>
        {f.similar.slice(0, 5).map((s) => (
          <Row key={s.ref} to={s.url} meta={`${Math.round(s.similarity * 100)}% similar`}>
            <span className="shrink-0 font-mono text-[11.5px] text-zinc-500">{s.ref}</span>
            <span className="truncate">{s.title}</span>
          </Row>
        ))}
      </FindingGroup>
    ),
  ].filter(Boolean);
  if (!sections.length) return null;
  return (
    <section>
      <SectionLabel>
        What was checked
        <span className="ml-1 font-normal tracking-normal text-zinc-600 normal-case">
          {window}
          {f.services.length > 0 && ` · ${f.services.join(', ')}`}
        </span>
      </SectionLabel>
      <div className={clsx('grid gap-3', compact ? 'grid-cols-1' : 'grid-cols-1 xl:grid-cols-2')}>{sections}</div>
    </section>
  );
}

function FindingGroup({ icon: Icon, title, count, children }: { icon: LucideIcon; title: string; count: number; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/30">
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-3 py-1.5 text-[12px] font-medium text-zinc-300">
        <Icon className="size-3.5 text-zinc-500" />
        {title}
        <span className="text-zinc-600">{count}</span>
      </div>
      <ul className="py-1">{children}</ul>
    </div>
  );
}

function Row({ to, meta, children }: { to: string; meta?: string; children: ReactNode }) {
  return (
    <li>
      <Link to={to} className="flex min-w-0 items-center gap-2 px-3 py-1 text-[12px] text-zinc-300 transition-colors hover:bg-zinc-800/40 hover:text-zinc-100">
        {children}
        {meta && <span className="ml-auto shrink-0 pl-2 text-[11px] text-zinc-500 tabular-nums">{meta}</span>}
      </Link>
    </li>
  );
}
