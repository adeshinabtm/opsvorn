import { FLEET_TARGET_STATUSES, FLEET_TARGET_STATUS_LABELS, type FleetRollout, type FleetRolloutDetail, type FleetRolloutTarget, type FleetTargetStatus } from '@shared/fleet';
import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, Pause, Play, Rocket, Undo2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useDocumentTitle } from '../../lib/hooks';
import { useFleetRollout, useRolloutAction } from './api';
import { strategyText } from './Rollouts';
import { EventList, formatSeconds, HealthBadge, KindIcon, RolloutProgress, RolloutStatusBadge, SelectorSummary, StackedBar, targetSegments, TargetStatusBadge } from './util';

export default function RolloutDetailPage() {
  const { id = '' } = useParams();
  const q = useFleetRollout(id);
  useDocumentTitle(q.data ? `${q.data.rollout.name} · Rollout` : 'Rollout');
  return <QueryState query={q}>{(d) => <RolloutView detail={d} />}</QueryState>;
}

function RolloutView({ detail }: { detail: FleetRolloutDetail }) {
  const { rollout: r, targets, events } = detail;
  const canEdit = useCan('responder');
  const act = useRolloutAction();
  const active = r.status === 'running' || r.status === 'paused';
  const rollback = async () => {
    const applied = targets.filter((t) => t.status !== 'pending' && t.status !== 'skipped' && t.status !== 'rolled_back').length;
    const ok = await confirmDialog({
      title: `Roll back ${r.name}?`,
      message: `${applied ? `${applied} agent${applied === 1 ? '' : 's'} that took v${r.config.version} go back to the configuration they ran before` : 'No agent has taken the new version yet'}, and the batches still waiting are skipped.`,
      confirmLabel: 'Roll back',
      danger: true,
    });
    if (ok) act.mutate({ id: r.id, action: 'rollback' });
  };
  const lastWord = r.status === 'rolled_back' ? events.find((e) => e.type === 'rollout_rolled_back')?.message : null;
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        className="mb-0!"
        back={{ to: '/fleet/rollouts', label: 'Rollouts' }}
        icon={<Rocket />}
        title={r.name}
        meta={
          <>
            <RolloutStatusBadge status={r.status} />
            <span className="text-xs text-zinc-400">
              <Link to={`/fleet/configs/${r.config.id}`} className="text-zinc-200 hover:underline">
                {r.config.name}
              </Link>{' '}
              {r.fromVersion ? `v${r.fromVersion} → ` : ''}v{r.config.version}
            </span>
            <span className="text-xs text-zinc-500">
              started <RelativeTime value={r.createdAt} />
            </span>
          </>
        }
        actions={
          canEdit &&
          active && (
            <>
              {r.status === 'running' ? (
                <Button size="sm" variant="secondary" icon={<Pause />} loading={act.isPending && act.variables?.action === 'pause'} onClick={() => act.mutate({ id: r.id, action: 'pause' })}>
                  Pause
                </Button>
              ) : (
                <Button size="sm" variant="primary" icon={<Play />} loading={act.isPending && act.variables?.action === 'resume'} onClick={() => act.mutate({ id: r.id, action: 'resume' })}>
                  Resume
                </Button>
              )}
              <Button size="sm" variant="danger" icon={<Undo2 />} loading={act.isPending && act.variables?.action === 'rollback'} onClick={rollback}>
                Roll back
              </Button>
            </>
          )
        }
      />
      {r.status === 'paused' && r.pausedReason && (
        <Banner tone="amber" icon={<CircleAlert />}>
          <span className="font-medium">Paused.</span> {r.pausedReason}
          {/[.!?]$/.test(r.pausedReason.trim()) ? '' : '.'}
          {canEdit && <span className="text-amber-200/70"> Resume to carry on with the failures accepted, or roll back.</span>}
        </Banner>
      )}
      {r.status === 'rolled_back' && lastWord && (
        <Banner tone="rose" icon={<Undo2 />}>
          {lastWord}
        </Banner>
      )}
      {r.status === 'completed' && (
        <Banner tone="emerald" icon={<CircleCheck />}>
          Finished <RelativeTime value={r.finishedAt} />. {r.counts.succeeded ?? 0} of {r.total} agent{r.total === 1 ? '' : 's'} run v{r.config.version}
          {r.counts.failed || r.counts.rolled_back ? `; ${(r.counts.failed ?? 0) + (r.counts.rolled_back ?? 0)} did not take it` : ''}.
        </Banner>
      )}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Progress" bodyClassName="flex flex-col gap-4 p-4">
            <RolloutProgress rollout={r} />
            <Batches rollout={r} />
          </SectionCard>
          <Targets rollout={r} targets={targets} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Strategy">
            <DescriptionList
              items={[
                ['Agents', <SelectorSummary key="s" selector={Object.keys(r.selector).length ? r.selector : null} />],
                ['Batches', `${r.strategy.batches}${r.strategy.canary > 0 && r.strategy.batches > 1 ? `, the first a canary of ${r.strategy.canary}${r.strategy.canaryUnit === 'percent' ? '%' : ''}` : ''}`],
                ['Health wait', formatSeconds(r.strategy.waitSeconds)],
                ['Apply timeout', formatSeconds(r.strategy.applyTimeoutSeconds)],
                ['Failures tolerated', String(r.strategy.maxFailures)],
                ['Failed agents', r.strategy.autoRollback ? 'Rolled back' : 'Left as they are'],
                ['Data check', r.strategy.requireData ? 'Agents must keep sending data' : 'Off'],
              ]}
            />
            <p className="mt-3 text-[11px] text-zinc-500">{strategyText(r.strategy)}</p>
          </SectionCard>
          <SectionCard title="Activity" bodyClassName="max-h-[32rem] overflow-y-auto p-4">
            <EventList events={events} linkAgents />
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

const BANNER_TONES = {
  amber: 'border-amber-500/25 bg-amber-500/10 text-amber-100 [&_svg]:text-amber-300',
  rose: 'border-rose-500/25 bg-rose-500/10 text-rose-100 [&_svg]:text-rose-300',
  emerald: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-100 [&_svg]:text-emerald-300',
};

function Banner({ tone, icon, children }: { tone: keyof typeof BANNER_TONES; icon: ReactNode; children: ReactNode }) {
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-4 py-3 text-sm [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0', BANNER_TONES[tone])}>
      {icon}
      <div>{children}</div>
    </div>
  );
}

const BATCH_STATE: Record<FleetRollout['batches'][number]['state'], { label: string; cls: string }> = {
  waiting: { label: 'Waiting', cls: 'text-zinc-500' },
  running: { label: 'In progress', cls: 'text-sky-300' },
  done: { label: 'Done', cls: 'text-emerald-300' },
  failed: { label: 'Had failures', cls: 'text-rose-300' },
};

function Batches({ rollout: r }: { rollout: FleetRollout }) {
  return (
    <ol className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.min(Math.max(r.batches.length, 1), 6)}, minmax(0, 1fr))` }}>
      {r.batches.map((b) => {
        const current = b.index === r.currentBatch && r.status !== 'completed' && r.status !== 'rolled_back';
        const st = BATCH_STATE[b.state];
        return (
          <li key={b.index} className={clsx('rounded-lg border px-3 py-2.5', current ? 'border-accent-500/50 bg-accent-500/5' : 'border-zinc-800')}>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-zinc-200">
                Batch {b.index + 1}
                {b.index === 0 && r.batches.length > 1 && r.strategy.canary > 0 && <span className="ml-1.5 font-normal text-accent-300">canary</span>}
              </span>
              <span className="text-[11px] text-zinc-500 tabular">
                {b.size} agent{b.size === 1 ? '' : 's'}
              </span>
            </div>
            <StackedBar
              className="mt-2"
              total={b.size}
              segments={targetSegments(b.counts)}
            />
            <div className={clsx('mt-1.5 text-[11px]', st.cls)}>
              {current && r.status === 'paused' ? 'Paused' : st.label}
              {current && r.status === 'running' && r.batchStartedAt && (
                <span className="text-zinc-500">
                  {' '}
                  · since <RelativeTime value={r.batchStartedAt} />
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Targets({ rollout: r, targets }: { rollout: FleetRollout; targets: FleetRolloutTarget[] }) {
  const [batch, setBatch] = useState('all');
  const [status, setStatus] = useState<FleetTargetStatus | ''>('');
  const shown = useMemo(
    () => targets.filter((t) => (batch === 'all' || t.batch === Number(batch)) && (!status || t.status === status)).sort((a, b) => a.batch - b.batch || a.name.localeCompare(b.name)),
    [targets, batch, status],
  );
  const present = FLEET_TARGET_STATUSES.filter((s) => targets.some((t) => t.status === s));
  return (
    <SectionCard
      title="Agents"
      description={`${targets.length} agent${targets.length === 1 ? '' : 's'} in this rollout`}
      bodyClassName="p-0"
      actions={
        <div className="flex items-center gap-2">
          {r.batches.length > 1 && (
            <SegmentedControl
              size="sm"
              value={batch}
              onChange={setBatch}
              options={[{ value: 'all', label: 'All' }, ...r.batches.map((b) => ({ value: String(b.index), label: `Batch ${b.index + 1}` }))]}
            />
          )}
          <Select
            inputSize="sm"
            value={status}
            onChange={(e) => setStatus(e.target.value as FleetTargetStatus | '')}
            options={[{ value: '', label: 'Any status' }, ...present.map((s) => ({ value: s, label: FLEET_TARGET_STATUS_LABELS[s] }))]}
          />
        </div>
      }
    >
      <Table>
        <THead>
          <TH>Agent</TH>
          <TH>Batch</TH>
          <TH>Status</TH>
          <TH>Health</TH>
          <TH>Applied</TH>
          <TH>Detail</TH>
        </THead>
        <tbody>
          {shown.map((t) => (
            <TR key={t.agentId}>
              <TD className="max-w-64">
                <Link to={`/fleet/inventory?agent=${t.agentId}`} className="flex items-center gap-2 text-zinc-100 hover:underline">
                  <KindIcon kind={t.kind} />
                  <span className="truncate">{t.name}</span>
                </Link>
                {t.host && <div className="ml-5.5 truncate text-[11px] text-zinc-500">{t.host}</div>}
              </TD>
              <TD className="text-xs text-zinc-400 tabular">{t.batch + 1}</TD>
              <TD>
                <TargetStatusBadge status={t.status} />
              </TD>
              <TD>
                <HealthBadge health={t.health} />
              </TD>
              <TD className="text-xs whitespace-nowrap text-zinc-400">{t.appliedAt ? <RelativeTime value={t.appliedAt} /> : '—'}</TD>
              <TD className="max-w-80 text-xs">
                {t.error ? (
                  <span className="line-clamp-2 text-rose-300" title={t.error}>
                    {t.error}
                  </span>
                ) : t.previousVersion ? (
                  <span className="text-zinc-500">
                    was v{t.previousVersion}
                    {t.status === 'rolled_back' ? ', back on it' : ''}
                  </span>
                ) : (
                  <span className="text-zinc-600">—</span>
                )}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {!shown.length && <p className="py-6 text-center text-xs text-zinc-500">No agents match.</p>}
    </SectionCard>
  );
}
