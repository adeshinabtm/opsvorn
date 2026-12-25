import { ArrowRight, CheckCircle2, Code2, Download, EyeOff, GitPullRequestArrow, History, Layers, RotateCcw, Rocket, ShieldAlert, TrendingDown } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { MODE_LABELS, type PatchFormat, type WorkloadDetail, type WorkloadRecommendation } from '@shared/optimization';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { FixWithOpsvorn } from '../autofix/FixButton';
import { ApplyModal, DismissModal, PullRequestModal } from './Actions';
import { OPT_KEY, optApi, useOptOverview, usePatch, useWorkload } from './api';
import {
  ActionBadge,
  ChangeStatusBadge,
  ConfidenceMeter,
  downloadText,
  METHOD_LABELS,
  pct,
  perMonth,
  podTotal,
  RecStatusBadge,
  ReplicaChange,
  ResourceChange,
  RiskBadge,
  Savings,
  showResource,
  VerifyBadge,
} from './parts';
import { UsageChart } from './UsageChart';

const ACTIONABLE = new Set(['downsize', 'upsize', 'resize', 'idle']);

export default function WorkloadDetailPage() {
  const { id } = useParams();
  const detail = useWorkload(id);
  const currency = useOptOverview().data?.currency ?? 'USD';
  useDocumentTitle(detail.data ? `${detail.data.recommendation.name} · Optimization` : 'Workload · Optimization');
  if (!detail.data) {
    return (
      <>
        <PageHeader back={{ to: '/optimization/workloads', label: 'Workloads' }} title="Workload" icon={<TrendingDown />} />
        {detail.error ? <ErrorState error={detail.error} onRetry={() => void detail.refetch()} /> : <LoadingState />}
      </>
    );
  }
  return <Body detail={detail.data} currency={currency} />;
}

function Body({ detail, currency }: { detail: WorkloadDetail; currency: string }) {
  const w = detail.recommendation;
  const can = useCan('responder');
  const [modal, setModal] = useState<null | 'apply' | 'pr' | 'dismiss'>(null);
  const actionable = ACTIONABLE.has(w.action);
  const reopen = useAction(() => optApi.reopen(w.id), { invalidate: [[...OPT_KEY]], success: 'Recommendation reopened' });
  const savings = w.cost.savings;
  const kinds = new Set(w.containers.flatMap((c) => c.guardrails.map((g) => g.kind)));
  const causes = [kinds.has('oom') && 'OOM kills', kinds.has('throttling') && 'CPU throttling', kinds.has('restarts') && 'restarts'].filter((x): x is string => Boolean(x));
  const addedWhy = causes.length ? `to stop ${causes.length > 1 ? `${causes.slice(0, -1).join(', ')} and ${causes[causes.length - 1]}` : causes[0]}` : 'use is above the requests';
  const close = () => setModal(null);

  return (
    <>
      <PageHeader
        back={{ to: '/optimization/workloads', label: 'Workloads' }}
        icon={<TrendingDown />}
        title={w.name}
        description={
          <span className="font-mono text-xs">
            {w.cluster} / {w.namespace} / {w.kind}
            {w.pool ? ` · pool ${w.pool}` : ''}
            {w.service ? ` · service ${w.service}` : ''}
          </span>
        }
        meta={
          <>
            <ActionBadge action={w.action} />
            <RecStatusBadge status={w.status} />
            {actionable && <RiskBadge risk={w.risk} reasons={w.riskReasons} />}
            <Badge tone="slate" title="Sizing mode">
              {MODE_LABELS[w.mode]}
            </Badge>
            {w.policyName && (
              <Badge tone="violet" title="Policy that applies to this workload">
                {w.policyName}
              </Badge>
            )}
            <span>
              Analysed <RelativeTime value={w.computedAt} />
            </span>
          </>
        }
        actions={
          can && (
            <>
              {w.status === 'open' && actionable && (
                <>
                  <FixWithOpsvorn source="optimization" sourceRef={w.id} size="md" />
                  <Button icon={<GitPullRequestArrow />} onClick={() => setModal('pr')}>
                    Pull request
                  </Button>
                  <Button variant="primary" icon={<Rocket />} onClick={() => setModal('apply')}>
                    Apply
                  </Button>
                </>
              )}
              {w.status === 'open' && (
                <Button variant="ghost" icon={<EyeOff />} onClick={() => setModal('dismiss')}>
                  Dismiss
                </Button>
              )}
              {w.status === 'dismissed' && (
                <Button icon={<RotateCcw />} loading={reopen.isPending} onClick={() => reopen.mutate()}>
                  Reopen
                </Button>
              )}
              {w.status === 'applied' && (
                <ButtonLink to={`/optimization/changes?key=${encodeURIComponent(w.key)}`} icon={<CheckCircle2 />}>
                  View change
                </ButtonLink>
              )}
            </>
          )
        }
      />

      {w.status === 'dismissed' && (
        <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-2.5 text-xs text-zinc-400">
          Dismissed <RelativeTime value={w.dismissedAt} />
          {w.dismissReason ? `: ${w.dismissReason}` : '.'}
        </div>
      )}

      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <Stat label="Monthly cost now" value={perMonth(w.cost.current, currency)} sub={`${perMonth(w.cost.recommended, currency)} after the change`} />
          <Stat
            label={savings < -0.5 ? 'Added cost' : 'Saving'}
            value={savings < -0.5 ? `+${perMonth(-savings, currency)}` : perMonth(Math.max(0, savings), currency)}
            sub={savings < -0.5 ? addedWhy : savings > 0.5 ? `${pct(savings / (w.cost.current || 1))} of its cost` : 'Nothing to save'}
            tone={savings > 0.5 ? 'emerald' : savings < -0.5 ? 'amber' : 'neutral'}
          />
          <Stat
            label="Request efficiency"
            value={pct(w.efficiency)}
            sub={<span title="Share of the requests that is used, weighted by what each resource costs">of the requests is used</span>}
          />
          <Stat label="Confidence" value={pct(w.confidence)} sub={`${w.dataDays} of ${pluralize(w.windowDays, 'day')} of data`} />
          <Stat
            label="Replicas"
            value={<ReplicaChange before={w.replicas.current} after={w.replicas.recommended} />}
            sub={w.scaling?.hpa ? `HPA ${w.scaling.hpa.name}` : 'average running pods'}
          />
        </div>

        <div className="grid gap-5 xl:grid-cols-3">
          <div className="xl:col-span-2">
            <UsageChart key={w.id} detail={detail} />
          </div>
          <Recommendation w={w} />
        </div>

        <Containers w={w} />

        {actionable && <PatchPanel w={w} />}

        <div className="grid gap-5 lg:grid-cols-2">
          <ChangesCard detail={detail} currency={currency} />
          <HistoryCard detail={detail} currency={currency} />
        </div>
      </div>

      {actionable && (
        <>
          <ApplyModal rec={w} open={modal === 'apply'} onClose={close} currency={currency} />
          <PullRequestModal rec={w} open={modal === 'pr'} onClose={close} />
        </>
      )}
      <DismissModal rec={w} open={modal === 'dismiss'} onClose={close} />
    </>
  );
}

function Recommendation({ w }: { w: WorkloadRecommendation }) {
  const now = podTotal(w.containers, 'current');
  const next = podTotal(w.containers, 'recommended');
  const hpa = w.scaling?.hpa;
  const sized = w.action !== 'insufficient_data' && w.action !== 'excluded';
  return (
    <SectionCard title="Recommendation" icon={<ShieldAlert />}>
      <div className="space-y-4 text-[13px]">
        <p className="leading-relaxed text-zinc-200">{w.summary}</p>
        {sized && (
          <DescriptionList
            items={[
              ['CPU / pod', <ResourceChange key="cpu" kind="cpu" before={now.cpu} after={next.cpu} />],
              ['Memory / pod', <ResourceChange key="mem" kind="memory" before={now.memory} after={next.memory} />],
              ['Confidence', <ConfidenceMeter key="conf" value={w.confidence} />],
            ]}
          />
        )}
        {w.idle && <Callout tone="violet" title={`Idle for ${pluralize(w.idle.days, 'day')}`} text={w.idle.message} />}
        {w.riskReasons.length > 0 && (
          <div>
            <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Risk factors</div>
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-zinc-300 marker:text-zinc-600">
              {w.riskReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        )}
        {w.scaling && (w.scaling.message || hpa) && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{hpa ? 'Horizontal autoscaler' : 'Replicas'}</div>
            {w.scaling.message && <p className="mb-2 text-xs leading-relaxed text-zinc-300">{w.scaling.message}</p>}
            {hpa ? (
              <DescriptionList
                className="text-xs"
                items={[
                  ['HPA', <span key="n" className="font-mono">{hpa.name}</span>],
                  ['Min replicas', <Arrow key="min" before={hpa.min} after={hpa.recommendedMin} />],
                  ['Max replicas', <Arrow key="max" before={hpa.max} after={hpa.recommendedMax} />],
                  ['CPU target', <Arrow key="t" before={hpa.targetCpu} after={hpa.recommendedTargetCpu} unit="%" />],
                ]}
              />
            ) : (
              <DescriptionList
                className="text-xs"
                items={[
                  ['Running (avg)', w.scaling.currentReplicas?.toFixed(1) ?? '—'],
                  ['Declared', w.scaling.desiredReplicas ?? '—'],
                  ['Suggested', w.scaling.recommendedReplicas ?? '—'],
                ]}
              />
            )}
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function Arrow({ before, after, unit = '' }: { before: number | null; after: number | null; unit?: string }) {
  if (after === null || after === before) return <span className="tabular">{before === null ? '—' : `${before}${unit}`}</span>;
  return (
    <span className="tabular inline-flex items-center gap-1">
      <span className="text-zinc-500 line-through decoration-zinc-600">{before === null ? 'unset' : `${before}${unit}`}</span>
      <ArrowRight className="size-3 text-zinc-600" />
      <span className="font-medium text-accent-200">
        {after}
        {unit}
      </span>
    </span>
  );
}

function Callout({ tone, title, text }: { tone: 'violet' | 'amber'; title: string; text: string }) {
  const cls = tone === 'violet' ? 'border-violet-500/25 bg-violet-500/5 text-violet-200' : 'border-amber-500/25 bg-amber-500/5 text-amber-200';
  return (
    <div className={`rounded-lg border px-3 py-2 text-xs leading-relaxed ${cls}`}>
      <div className="font-medium">{title}</div>
      <div className="mt-0.5 opacity-80">{text}</div>
    </div>
  );
}

function Containers({ w }: { w: WorkloadRecommendation }) {
  const guardrails = w.containers.flatMap((c) => c.guardrails.map((g) => ({ ...g, container: c.name })));
  return (
    <SectionCard title="Containers" description="Requests and limits now and recommended, with the usage they are based on" icon={<Layers />} bodyClassName="p-0">
      <Table>
        <THead>
          <TH>Container</TH>
          <TH>CPU request</TH>
          <TH>CPU limit</TH>
          <TH>Memory request</TH>
          <TH>Memory limit</TH>
          <TH>Actual use</TH>
          <TH>Throttled</TH>
          <TH title="Out-of-memory kills and restarts in the window">OOMs · restarts</TH>
          <TH priority={3} title="Share of the window with data">
            Coverage
          </TH>
        </THead>
        <tbody>
          {w.containers.map((c) => (
            <TR key={c.name}>
              <TD className="max-w-56">
                <div className="truncate font-medium text-zinc-100">{c.name}</div>
                {c.image && <div className="truncate font-mono text-[11px] text-zinc-500">{c.image}</div>}
              </TD>
              <TD>
                <ResourceChange kind="cpu" before={c.current.requests.cpu} after={c.recommended.requests.cpu} />
              </TD>
              <TD>
                <ResourceChange kind="cpu" before={c.current.limits.cpu} after={c.recommended.limits.cpu} />
              </TD>
              <TD>
                <ResourceChange kind="memory" before={c.current.requests.memory} after={c.recommended.requests.memory} />
              </TD>
              <TD>
                <ResourceChange kind="memory" before={c.current.limits.memory} after={c.recommended.limits.memory} />
              </TD>
              <TD className="tabular whitespace-nowrap text-zinc-300">
                <div title="CPU p50 · p95 · max">
                  <span className="mr-1.5 text-xs text-zinc-500">CPU</span>
                  {showResource('cpu', c.usage.cpu.p50)} · {showResource('cpu', c.usage.cpu.p95)} · {showResource('cpu', c.usage.cpu.max)}
                </div>
                <div title="Memory p50 · p99 · max">
                  <span className="mr-1.5 text-xs text-zinc-500">Memory</span>
                  {showResource('memory', c.usage.memory.p50)} · {showResource('memory', c.usage.memory.p99)} · {showResource('memory', c.usage.memory.max)}
                </div>
              </TD>
              <TD className={c.throttling !== null && c.throttling > 0.05 ? 'tabular text-amber-300' : 'tabular text-zinc-400'}>{pct(c.throttling, 1)}</TD>
              <TD className="tabular whitespace-nowrap text-zinc-500">
                <span className={c.ooms ? 'font-medium text-rose-300' : undefined}>{c.ooms}</span> · <span className={c.restarts ? 'text-amber-300' : undefined}>{c.restarts}</span>
              </TD>
              <TD priority={3} className="tabular text-zinc-400" title={`${c.usage.cpu.samples} CPU samples${c.startupExcluded ? `, ${c.startupExcluded} start-up samples left out` : ''}`}>
                {pct(Math.min(c.usage.cpu.coverage, c.usage.memory.coverage))}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {guardrails.length > 0 && (
        <div className="border-t border-zinc-800/70 px-4 py-3">
          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Guardrails</div>
          <ul className="space-y-1.5">
            {guardrails.map((g, i) => (
              <li key={i} className="flex items-start gap-2 text-xs leading-relaxed text-zinc-300">
                <Badge tone={g.kind === 'oom' || g.kind === 'throttling' || g.kind === 'restarts' ? 'rose' : g.kind === 'startup' || g.kind === 'data' ? 'sky' : 'slate'}>{g.kind}</Badge>
                <span>
                  <span className="font-mono text-zinc-400">{g.container}</span>
                  {g.resource ? <span className="text-zinc-500"> · {g.resource}</span> : null}: {g.message}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SectionCard>
  );
}

const FORMAT_TABS: Array<{ value: PatchFormat; label: string }> = [
  { value: 'patch', label: 'Strategic merge patch' },
  { value: 'kubectl', label: 'kubectl' },
  { value: 'helm', label: 'Helm values' },
  { value: 'vpa', label: 'VPA' },
];

function PatchPanel({ w }: { w: WorkloadRecommendation }) {
  const [format, setFormat] = useState<PatchFormat>('patch');
  const patch = usePatch(w.id, format);
  const data = patch.data?.format === format ? patch.data : undefined;
  return (
    <SectionCard
      title="Change as code"
      description="The same change in the form your pipeline takes. The VPA object keeps it sized automatically."
      icon={<Code2 />}
      bodyClassName="px-4 pb-4"
      actions={
        data && (
          <Button size="xs" variant="subtle" icon={<Download />} onClick={() => downloadText(data.filename, data.content)}>
            Download
          </Button>
        )
      }
    >
      <Tabs<PatchFormat> className="mb-3" tabs={FORMAT_TABS} value={format} onChange={setFormat} />
      {data ? <CodeBlock code={data.content} label={data.filename} /> : patch.error ? <ErrorState error={patch.error} onRetry={() => void patch.refetch()} /> : <LoadingState />}
    </SectionCard>
  );
}

function ChangesCard({ detail, currency }: { detail: WorkloadDetail; currency: string }) {
  const navigate = useNavigate();
  return (
    <SectionCard title="Changes" description="Applied and proposed changes to this workload" icon={<CheckCircle2 />} bodyClassName="p-0">
      {detail.changes.length ? (
        <Table>
          <THead>
            <TH>When</TH>
            <TH>Method</TH>
            <TH>Status</TH>
            <TH>Verification</TH>
            <TH className="text-right">Saving / mo</TH>
          </THead>
          <tbody>
            {detail.changes.map((c) => (
              <TR key={c.id} onClick={() => navigate(`/optimization/changes?id=${encodeURIComponent(c.id)}`)}>
                <TD>
                  <RelativeTime value={c.appliedAt} />
                </TD>
                <TD className="text-zinc-300">{c.revertOf ? 'Revert' : METHOD_LABELS[c.method]}</TD>
                <TD>
                  <ChangeStatusBadge status={c.status} />
                </TD>
                <TD>
                  <VerifyBadge status={c.verification.status} />
                </TD>
                <TD className="text-right">
                  <Savings value={c.monthlySavings} currency={currency} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact title="No changes yet" description="Applying the recommendation or opening a pull request records a change here." />
      )}
    </SectionCard>
  );
}

function HistoryCard({ detail, currency }: { detail: WorkloadDetail; currency: string }) {
  return (
    <SectionCard title="History" description="This workload in earlier analyses" icon={<History />} bodyClassName="p-0">
      {detail.history.length ? (
        <Table>
          <THead>
            <TH>Analysed</TH>
            <TH>Action</TH>
            <TH className="text-right">Saving / mo</TH>
          </THead>
          <tbody>
            {detail.history.map((h) => (
              <TR key={`${h.computedAt}-${h.runId ?? ''}`}>
                <TD>
                  <RelativeTime value={h.computedAt} />
                </TD>
                <TD>
                  <ActionBadge action={h.action} />
                </TD>
                <TD className="text-right">
                  <Savings value={h.savings} currency={currency} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact title="No earlier analyses" description="History builds up as the analysis runs on its schedule." />
      )}
    </SectionCard>
  );
}
