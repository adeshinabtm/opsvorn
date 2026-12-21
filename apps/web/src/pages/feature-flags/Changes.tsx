import { CalendarClock, GitPullRequestArrow, History, Rocket } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useChangeInbox, useEnvironments, useRollouts } from './api';
import { ChangeList } from './History';
import { FlagsShell, useParam } from './parts';
import { RolloutCard } from './Rollouts';

const TABS = ['review', 'scheduled', 'rollouts', 'recent'] as const;
type Tab = (typeof TABS)[number];

/** Everything in flight across flags: changes awaiting review or a schedule, and progressive rollouts. */
export default function Changes() {
  useDocumentTitle('Changes · Feature flags');
  const [tab, setTab] = useParam<Tab>('tab', 'review', TABS);
  const pending = useChangeInbox('pending');
  const scheduled = useChangeInbox('scheduled');
  const rollouts = useRollouts(true);
  const envs = useEnvironments();
  return (
    <FlagsShell title="Changes" description="Changes to approval-protected environments wait here for a second pair of eyes. Scheduled changes apply on their own; rollouts advance step by step.">
      <div className="mb-4">
        <SegmentedControl
          options={[
            { value: 'review', label: 'Needs review', icon: <GitPullRequestArrow />, count: pending.data?.length },
            { value: 'scheduled', label: 'Scheduled', icon: <CalendarClock />, count: scheduled.data?.length },
            { value: 'rollouts', label: 'Rollouts', icon: <Rocket />, count: rollouts.data?.length },
            { value: 'recent', label: 'Recent', icon: <History /> },
          ]}
          value={tab}
          onChange={setTab}
        />
      </div>
      {tab === 'review' && <Inbox status="pending" envs={envs.data ?? []} empty="Nothing waiting for review. Changes to environments that require approval show up here." />}
      {tab === 'scheduled' && <Inbox status="scheduled" envs={envs.data ?? []} empty="No scheduled changes. Schedule one from a flag's targeting or toggle." />}
      {tab === 'recent' && <Inbox status="" envs={envs.data ?? []} empty="No flag changes yet." />}
      {tab === 'rollouts' && <ActiveRollouts />}
    </FlagsShell>
  );
}

function Inbox({ status, envs, empty }: { status: string; envs: Parameters<typeof ChangeList>[0]['environments']; empty: string }) {
  const changes = useChangeInbox(status);
  if (changes.isLoading) return <LoadingState />;
  if (changes.error) return <ErrorState error={changes.error} onRetry={() => void changes.refetch()} />;
  return <ChangeList changes={changes.data ?? []} environments={envs} showFlag empty={empty} />;
}

function ActiveRollouts() {
  const rollouts = useRollouts(true);
  const envs = useEnvironments();
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  if (rollouts.isLoading) return <LoadingState />;
  if (rollouts.error) return <ErrorState error={rollouts.error} onRetry={() => void rollouts.refetch()} />;
  if (!rollouts.data?.length)
    return (
      <Card>
        <EmptyState
          compact
          icon={<Rocket />}
          title="No rollouts in progress"
          description="Start one from a flag's Rollouts tab: Opsvorn raises the percentage step by step and rolls back if a guarded monitor or SLO alerts."
        />
      </Card>
    );
  return (
    <div className="space-y-3">
      {rollouts.data.map((r) => (
        <RolloutCard
          key={r.id}
          rollout={r}
          env={envs.data?.find((e) => e.key === r.envKey)}
          isAdmin={isAdmin}
          canEdit={canEdit}
          title={
            <>
              <Link to={`/feature-flags/${encodeURIComponent(r.flagKey)}?env=${encodeURIComponent(r.envKey)}&tab=rollouts`} className="hover:text-accent-300">
                {r.flagName}
              </Link>
              <span className="font-normal text-zinc-500">·</span>
            </>
          }
        />
      ))}
    </div>
  );
}
