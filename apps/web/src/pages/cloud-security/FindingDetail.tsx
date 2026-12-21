import { clsx } from 'clsx';
import { Bell, BellOff, CircleCheck, CircleX, ExternalLink, Flame, Pencil, RefreshCw, ScrollText, TrendingUp } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { FRAMEWORKS, RISK_FACTOR_LABELS, resourceTypeLabel, type PostureFindingDetail, type PostureFindingEvent } from '@shared/posture';
import { DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { Badge, Button, ButtonLink, Muted } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDate, formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { postureApi, useFinding } from './api';
import {
  BASE,
  categoryLabel,
  EvidenceTable,
  FindingsTable,
  MuteModal,
  ProviderBadge,
  RemediationPanel,
  RESOLUTION_LABELS,
  RiskFactorBadges,
  RiskMeter,
  SeverityBadge,
  StateBadge,
  type MuteTarget,
} from './parts';

export default function FindingDetail() {
  const { id } = useParams();
  const finding = useFinding(id);
  useDocumentTitle(finding.data ? `${finding.data.ruleTitle} · Findings` : 'Finding');
  return (
    <QueryState query={finding}>
      {(f) => <FindingView finding={f} />}
    </QueryState>
  );
}

function FindingView({ finding: f }: { finding: PostureFindingDetail }) {
  const canWrite = useCan('responder');
  const [muteTarget, setMuteTarget] = useState<MuteTarget | null>(null);
  const unmute = useAction(() => postureApi.unmute({ ids: [f.id] }), { invalidate: ['posture'], success: 'Finding unmuted' });
  const raised = f.severity !== f.ruleSeverity;
  return (
    <>
      <PageHeader
        back={{ to: `${BASE}/findings`, label: 'Findings' }}
        title={f.ruleTitle}
        meta={
          <>
            <SeverityBadge severity={f.severity} />
            <StateBadge state={f.state} resolution={f.resolution} />
            <ProviderBadge provider={f.provider} full />
            <span className="text-zinc-600">·</span>
            <Link to={`${BASE}/inventory/${f.resource.id}`} className="font-medium text-zinc-300 hover:text-zinc-100 hover:underline">
              {f.resource.name}
            </Link>
            <span>{resourceTypeLabel(f.resourceType)}</span>
            <span className="text-zinc-600">·</span>
            <span>{f.resource.accountName}</span>
            {f.resource.region && (
              <>
                <span className="text-zinc-600">·</span>
                <span>{f.resource.region}</span>
              </>
            )}
          </>
        }
        actions={
          <>
            <ButtonLink to={`${BASE}/rules/${encodeURIComponent(f.ruleId)}`} size="sm" icon={<ScrollText />}>
              Rule
            </ButtonLink>
            {canWrite && f.state === 'open' && (
              <Button size="sm" icon={<BellOff />} onClick={() => setMuteTarget({ ids: [f.id], count: 1 })}>
                Mute
              </Button>
            )}
            {canWrite && f.state === 'muted' && (
              <Button size="sm" icon={<Bell />} loading={unmute.isPending} onClick={() => unmute.mutate()}>
                Unmute
              </Button>
            )}
          </>
        }
      />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          {f.muted && (
            <div className="flex items-start gap-3 rounded-xl border border-zinc-700/70 bg-zinc-800/30 px-4 py-3 text-[13px]">
              <BellOff className="mt-0.5 size-4 shrink-0 text-zinc-400" />
              <div className="min-w-0">
                <div className="text-zinc-200">
                  Muted{f.muted.by ? ` by ${f.muted.by}` : ''} <RelativeTime value={f.muted.at} />
                  {f.muted.until ? (
                    <>
                      {' '}
                      until <span title={formatDateTime(f.muted.until)}>{formatDate(f.muted.until)}</span>
                    </>
                  ) : (
                    ' with no expiry'
                  )}
                </div>
                <div className="mt-0.5 text-zinc-400">{f.muted.reason}</div>
              </div>
            </div>
          )}

          <SectionCard title="What failed">
            {f.message && <p className="mb-3 rounded-lg border border-rose-500/20 bg-rose-500/[0.06] px-3 py-2 font-mono text-xs text-rose-100">{f.message}</p>}
            <p className="text-[13px] leading-relaxed text-zinc-300">{f.rule.description}</p>
            {f.rule.rationale && (
              <>
                <h4 className="mt-4 mb-1 text-xs font-semibold text-zinc-400">Why it matters</h4>
                <p className="text-[13px] leading-relaxed text-zinc-400">{f.rule.rationale}</p>
              </>
            )}
          </SectionCard>

          <SectionCard title="Evidence" description="The configuration fields the rule checked, with the value found and the value expected." bodyClassName="">
            <EvidenceTable evidence={f.evidence} />
          </SectionCard>

          <SectionCard title="Remediation">
            <RemediationPanel remediation={f.rule.remediation} />
          </SectionCard>

          {f.related.length > 0 && (
            <SectionCard title="Other open findings on this resource" bodyClassName="">
              <FindingsTable findings={f.related} hideResource />
            </SectionCard>
          )}

          <SectionCard title="History" bodyClassName="px-4 py-3">
            <Timeline events={f.history} />
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Details">
            <DescriptionList
              items={[
                ['Risk score', <RiskMeter key="risk" score={f.riskScore} />],
                [
                  'Severity',
                  <span key="sev" className="flex flex-wrap items-center gap-1.5">
                    <SeverityBadge severity={f.severity} />
                    {raised && <span className="text-xs text-zinc-500">rule default {f.ruleSeverity}</span>}
                  </span>,
                ],
                f.riskFactors.length > 0 && ['Risk factors', <RiskFactorBadges key="rf" factors={f.riskFactors} className="flex-wrap" />],
                ['Category', categoryLabel(f.category)],
                ['Rule', <code key="rule" className="font-mono text-xs text-zinc-300">{f.ruleId}</code>],
                [
                  'Resource ID',
                  <code key="rid" className="font-mono text-[11px] break-all text-zinc-400">
                    {f.resource.resourceId}
                  </code>,
                ],
                ['Owner', f.owner ?? <Muted key="owner">Unowned</Muted>],
                ['Service', f.service ?? <Muted key="svc">None</Muted>],
                ['First seen', <RelativeTime key="first" value={f.firstSeenAt} />],
                ['Last evaluated', <RelativeTime key="last" value={f.lastSeenAt} />],
                f.failingSince && f.state !== 'resolved' && ['Failing since', <RelativeTime key="since" value={f.failingSince} />],
                f.resolvedAt && [
                  'Resolved',
                  <span key="res">
                    <RelativeTime value={f.resolvedAt} />
                    {f.resolution && <span className="text-zinc-500"> · {RESOLUTION_LABELS[f.resolution] ?? f.resolution}</span>}
                  </span>,
                ],
              ]}
            />
          </SectionCard>

          {f.alert && (
            <SectionCard title="Alerting">
              <div className="flex items-start gap-2.5 text-[13px]">
                {f.alert.kind === 'page' ? <Flame className="mt-0.5 size-4 shrink-0 text-rose-400" /> : <Bell className="mt-0.5 size-4 shrink-0 text-accent-300" />}
                <div className="min-w-0">
                  <div className="text-zinc-200">
                    {f.alert.kind === 'page' ? <PagedService serviceId={f.alert.serviceId} /> : 'Sent to the notification channels'} <RelativeTime value={f.alert.at} />
                  </div>
                  {f.alertId !== null && (
                    <Link to={`/alerts/${f.alertId}`} className="mt-1 inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
                      Alert #{f.alertId}
                      <ExternalLink className="size-3" />
                    </Link>
                  )}
                </div>
              </div>
            </SectionCard>
          )}

          <SectionCard title="Compliance" description="Controls this rule maps to.">
            <FrameworkControls finding={f} />
          </SectionCard>

          {f.riskFactors.length > 0 && (
            <SectionCard title="Why the risk is raised">
              <ul className="flex flex-col gap-1.5 text-[13px] text-zinc-400">
                {f.riskFactors.map((r) => (
                  <li key={r} className="flex gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-rose-400" />
                    {RISK_FACTOR_EXPLAINERS[r] ?? RISK_FACTOR_LABELS[r]}
                  </li>
                ))}
              </ul>
            </SectionCard>
          )}

          {Object.keys(f.resourceTags).length > 0 && (
            <SectionCard title="Resource tags">
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(f.resourceTags).map(([k, v]) => (
                  <Badge key={k} tone="neutral" className="font-mono text-[11px]">
                    {k}
                    {v ? `=${v}` : ''}
                  </Badge>
                ))}
              </div>
            </SectionCard>
          )}
        </div>
      </div>
      <MuteModal target={muteTarget} onClose={() => setMuteTarget(null)} />
    </>
  );
}

const RISK_FACTOR_EXPLAINERS: Record<string, string> = {
  'internet-exposed': 'The resource is reachable from the internet.',
  'sensitive-data': 'The resource is tagged as holding sensitive data (PII, PHI or card data).',
  'admin-privileges': 'The identity behind this resource holds administrator privileges.',
  production: 'The resource is tagged as production.',
};

function FrameworkControls({ finding }: { finding: PostureFindingDetail }) {
  const mapped = FRAMEWORKS.filter((fw) => finding.rule.frameworks[fw.id]?.length);
  if (!mapped.length) return <Muted className="text-xs">Not mapped to a compliance framework.</Muted>;
  return (
    <ul className="flex flex-col gap-2.5">
      {mapped.map((fw) => (
        <li key={fw.id}>
          <Link to={`${BASE}/compliance/${fw.id}`} className="text-xs font-medium text-zinc-200 hover:underline">
            {fw.name}
          </Link>
          <div className="mt-1 flex flex-wrap gap-1">
            {finding.rule.frameworks[fw.id]!.map((c) => (
              <Badge key={c} tone="slate" className="font-mono text-[10px]">
                {c}
              </Badge>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

const EVENT_META: Record<string, { icon: ReactNode; tone: string }> = {
  opened: { icon: <CircleX />, tone: 'text-rose-400 border-rose-500/30 bg-rose-500/10' },
  reopened: { icon: <RefreshCw />, tone: 'text-rose-400 border-rose-500/30 bg-rose-500/10' },
  resolved: { icon: <CircleCheck />, tone: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10' },
  severity: { icon: <TrendingUp />, tone: 'text-amber-400 border-amber-500/30 bg-amber-500/10' },
  evidence: { icon: <Pencil />, tone: 'text-sky-400 border-sky-500/30 bg-sky-500/10' },
  muted: { icon: <BellOff />, tone: 'text-zinc-400 border-zinc-600/50 bg-zinc-800/60' },
  unmuted: { icon: <Bell />, tone: 'text-zinc-300 border-zinc-600/50 bg-zinc-800/60' },
  'mute-expired': { icon: <Bell />, tone: 'text-zinc-300 border-zinc-600/50 bg-zinc-800/60' },
  paged: { icon: <Flame />, tone: 'text-rose-400 border-rose-500/30 bg-rose-500/10' },
  notified: { icon: <Bell />, tone: 'text-accent-300 border-accent-500/30 bg-accent-500/10' },
};

function Timeline({ events }: { events: PostureFindingEvent[] }) {
  if (!events.length) return <Muted className="text-xs">No history recorded.</Muted>;
  return (
    <ol className="relative flex flex-col gap-3">
      {events.map((e, i) => {
        const meta = EVENT_META[e.kind] ?? EVENT_META.evidence!;
        return (
          <li key={e.id} className="relative flex gap-3">
            {i < events.length - 1 && <span className="absolute top-6 bottom-[-12px] left-[11px] w-px bg-zinc-800" />}
            <span className={clsx('relative flex size-6 shrink-0 items-center justify-center rounded-full border [&_svg]:size-3', meta.tone)}>{meta.icon}</span>
            <div className="min-w-0 pt-0.5">
              <div className="text-[13px] text-zinc-200">{e.message}</div>
              <div className="text-[11px] text-zinc-500">
                <RelativeTime value={e.at} />
                {e.user && ` · ${e.user}`}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function PagedService({ serviceId }: { serviceId: string | null }) {
  const services = useServices();
  const service = serviceId ? services.data?.find((s) => s.id === serviceId) : undefined;
  if (!service) return <>Paged the owning service</>;
  return (
    <>
      Paged{' '}
      <Link to={`/services/${service.id}`} className="text-accent-300 hover:text-accent-200">
        {service.name}
      </Link>
    </>
  );
}
