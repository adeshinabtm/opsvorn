import { ArrowRight, Check, Download, FileCode2, FolderGit2, GitPullRequestArrow, RefreshCw, ShieldAlert, Terminal, X } from 'lucide-react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat } from '../../components/data';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useGitopsOverview, type Overview as OverviewData, type PlanBrief } from './api';
import { summaryText, useApplyPlan, useDiscardPlan, useSyncSource } from './actions';
import { CommitChip, KindIcon, PlanStatusBadge, SourceStatusBadge, SourceTypeIcon, SummaryChips, originLabel, sourceLocation, useGoToTab } from './parts';

function GetStarted() {
  const go = useGoToTab();
  const isAdmin = useCan('admin');
  const steps = [
    {
      icon: <Download />,
      title: 'Export what you already have',
      text: 'Download your monitors, on-call setup, SLOs and dashboards as YAML. Exports are ready to commit.',
      action: { label: 'Export', run: () => go('export') },
    },
    {
      icon: <FolderGit2 />,
      title: 'Commit it and add a source',
      text: 'Point Opsvorn at a GitHub repository, an HTTPS archive or a directory. Pushes sync through a webhook.',
      action: { label: isAdmin ? 'Add a source' : 'View sources', run: () => go('sources', isAdmin ? { new: '1' } : undefined) },
    },
    {
      icon: <Terminal />,
      title: 'Or apply from CI',
      text: 'opsvornctl validates, plans and applies from any pipeline. Plans show up here for review.',
      action: { label: 'CLI & CI', run: () => go('reference', { ref: 'cli' }) },
    },
  ];
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-zinc-800/80 bg-gradient-to-r from-accent-500/[0.07] to-transparent px-5 py-4">
        <h2 className="text-sm font-semibold text-zinc-100">Manage Opsvorn from Git</h2>
        <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-400">
          Describe monitors, escalation policies, schedules, SLOs, status pages and more in YAML. Every change is planned first, so you see exactly what will be
          created, updated or deleted, and drift from the code is caught when someone edits a resource by hand.
        </p>
      </div>
      <div className="grid gap-px bg-zinc-800/60 md:grid-cols-3">
        {steps.map((s, i) => (
          <div key={s.title} className="flex flex-col gap-2 bg-zinc-900/70 p-5">
            <div className="flex items-center gap-2 text-zinc-300 [&_svg]:size-4">
              <span className="flex size-6 items-center justify-center rounded-full border border-zinc-700 text-[11px] font-semibold text-zinc-400">{i + 1}</span>
              {s.icon}
              <span className="text-[13px] font-semibold text-zinc-100">{s.title}</span>
            </div>
            <p className="flex-1 text-xs leading-relaxed text-zinc-500">{s.text}</p>
            <div>
              <Button size="sm" variant={i === 0 ? 'primary' : 'secondary'} onClick={s.action.run}>
                {s.action.label}
                <ArrowRight className="size-3.5" />
              </Button>
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

function PendingApprovals({ plans }: { plans: PlanBrief[] }) {
  const canApply = useCan('responder');
  const apply = useApplyPlan();
  const discard = useDiscardPlan();
  if (!plans.length) return null;
  return (
    <SectionCard
      title="Awaiting approval"
      icon={<GitPullRequestArrow />}
      description="Synced plans from sources without auto-apply."
      className="border-amber-500/30"
      bodyClassName="divide-y divide-zinc-800/70"
    >
      {plans.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1">
            <Link to={`/config-as-code?tab=plans&plan=${p.id}`} className="text-[13px] font-medium text-zinc-100 hover:text-accent-200">
              {p.sourceName ?? originLabel(p.origin)}
            </Link>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <CommitChip commit={p.commit} />
              {p.commitMessage && <span className="max-w-[24rem] truncate">{p.commitMessage}</span>}
              <span>{relativeTime(p.createdAt)}</span>
            </div>
          </div>
          <SummaryChips summary={p.summary} />
          {canApply && (
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="primary"
                icon={<Check />}
                loading={apply.isPending && apply.variables === p.id}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: `Apply ${p.sourceName ?? 'this plan'}?`,
                    message: `This applies the planned changes: ${summaryText(p.summary)}.`,
                    confirmLabel: 'Apply',
                    danger: (p.summary.delete ?? 0) > 0,
                  });
                  if (ok) apply.mutate(p.id);
                }}
              >
                Apply
              </Button>
              <Button size="xs" variant="ghost" icon={<X />} loading={discard.isPending && discard.variables === p.id} onClick={() => discard.mutate(p.id)}>
                Discard
              </Button>
            </div>
          )}
        </div>
      ))}
    </SectionCard>
  );
}

function Sources({ data }: { data: OverviewData }) {
  const go = useGoToTab();
  const isAdmin = useCan('admin');
  const canSync = useCan('responder');
  const sync = useSyncSource();
  return (
    <SectionCard
      title="Sources"
      icon={<FolderGit2 />}
      actions={
        <Button size="xs" variant="ghost" onClick={() => go('sources')}>
          All sources
        </Button>
      }
      bodyClassName="divide-y divide-zinc-800/70"
    >
      {data.sources.length === 0 ? (
        <EmptyState
          compact
          icon={<FolderGit2 />}
          title="No sources yet"
          description="A source syncs YAML from a repository on every push."
          action={isAdmin && (
            <Button size="sm" onClick={() => go('sources', { new: '1' })}>
              Add a source
            </Button>
          )}
        />
      ) : (
        data.sources.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3">
            <SourceTypeIcon type={s.type} className="text-zinc-500" />
            <div className="min-w-0 flex-1 basis-48">
              <button type="button" onClick={() => go('sources', { source: s.id })} className="cursor-pointer text-[13px] font-medium text-zinc-100 hover:text-accent-200">
                {s.name}
              </button>
              <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{sourceLocation(s)}</div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span className="tabular">{s.managed} managed</span>
              {s.drifted > 0 && <Badge tone="amber">{s.drifted} drifted</Badge>}
              <SourceStatusBadge status={s.lastStatus} enabled={s.enabled} />
              <CommitChip commit={s.lastCommit} />
              <span className="w-20 text-right">{s.lastSyncAt ? relativeTime(s.lastSyncAt) : 'never'}</span>
              {canSync && (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<RefreshCw />}
                  loading={sync.isPending && sync.variables?.id === s.id}
                  onClick={() => sync.mutate({ id: s.id, name: s.name })}
                >
                  Sync
                </Button>
              )}
            </div>
            {s.lastError && (s.lastStatus === 'failed' || s.lastStatus === 'partial') && (
              <p className="w-full truncate pl-6 text-xs text-rose-300" title={s.lastError}>
                {s.lastError}
              </p>
            )}
          </div>
        ))
      )}
    </SectionCard>
  );
}

function RecentPlans({ plans }: { plans: PlanBrief[] }) {
  const go = useGoToTab();
  return (
    <SectionCard
      title="Recent plans"
      icon={<FileCode2 />}
      actions={
        <Button size="xs" variant="ghost" onClick={() => go('plans')}>
          All plans
        </Button>
      }
      bodyClassName="divide-y divide-zinc-800/70"
    >
      {plans.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">Plans from syncs, the editor, imports and opsvornctl appear here.</p>
      ) : (
        plans.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => go('plans', { plan: p.id })}
            className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-zinc-800/30"
          >
            <span className="w-32 shrink-0">
              <PlanStatusBadge status={p.status} />
            </span>
            <span className="min-w-0 flex-1 basis-32 truncate text-[13px] text-zinc-200">
              {p.sourceName ?? originLabel(p.origin)}
              {p.commitMessage && <span className="ml-2 text-xs text-zinc-500">{p.commitMessage}</span>}
            </span>
            <SummaryChips summary={p.summary} />
            <span className="w-24 text-right text-xs text-zinc-500">{relativeTime(p.appliedAt ?? p.createdAt)}</span>
          </button>
        ))
      )}
    </SectionCard>
  );
}

function ManagedKinds({ data }: { data: OverviewData }) {
  const go = useGoToTab();
  const kinds = data.kinds.filter((k) => k.managed > 0);
  return (
    <SectionCard title="Managed by kind" icon={<FileCode2 />} bodyClassName="py-1.5">
      {kinds.length === 0 ? (
        <p className="px-4 py-4 text-xs text-zinc-500">Nothing is managed by code yet.</p>
      ) : (
        kinds.map((k) => (
          <button
            key={k.kind}
            type="button"
            onClick={() => go('resources', { kind: k.kind, managed: 'managed' })}
            className="flex w-full cursor-pointer items-center gap-2.5 px-4 py-1.5 text-left text-[13px] hover:bg-zinc-800/30"
            title={k.description}
          >
            <KindIcon kind={k.kind} />
            <span className="flex-1 text-zinc-300">{k.kind}</span>
            {k.drifted > 0 && <Badge tone="amber">{k.drifted} drifted</Badge>}
            <span className="tabular w-8 text-right text-zinc-100">{k.managed}</span>
          </button>
        ))
      )}
    </SectionCard>
  );
}

export function OverviewTab() {
  const q = useGitopsOverview();
  const go = useGoToTab();
  if (q.isLoading) return <LoadingState />;
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const data = q.data;
  const managed = data.kinds.reduce((n, k) => n + k.managed, 0);
  const failing = data.sources.filter((s) => s.enabled && (s.lastStatus === 'failed' || s.lastStatus === 'partial')).length;
  const drifted = data.drift.drifted + data.drift.missing;
  const fresh = managed === 0 && data.sources.length === 0 && data.recentPlans.length === 0;
  return (
    <div className="space-y-6">
      {fresh && <GetStarted />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Managed by code" value={managed} sub={`across ${data.kinds.filter((k) => k.managed > 0).length} kinds`} to="/config-as-code?tab=resources&managed=managed" />
        <Stat
          label="Sources"
          value={data.sources.length}
          tone={failing ? 'rose' : 'neutral'}
          sub={failing ? `${failing} failing` : data.sources.length ? 'all healthy' : 'none yet'}
          to="/config-as-code?tab=sources"
        />
        <Stat
          label="Drift"
          value={drifted}
          tone={drifted ? 'amber' : managed ? 'emerald' : 'neutral'}
          icon={drifted ? <ShieldAlert /> : undefined}
          sub={data.drift.lastCheckedAt ? `checked ${relativeTime(data.drift.lastCheckedAt)}` : 'not checked yet'}
          to="/config-as-code?tab=drift"
        />
        <Stat
          label="Awaiting approval"
          value={data.pendingPlans.length}
          tone={data.pendingPlans.length ? 'amber' : 'neutral'}
          sub="synced plans"
          to="/config-as-code?tab=plans&status=pending_approval"
        />
      </div>
      <PendingApprovals plans={data.pendingPlans} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Sources data={data} />
          <RecentPlans plans={data.recentPlans} />
        </div>
        <div className="space-y-6">
          <ManagedKinds data={data} />
          <Card className="p-4">
            <h3 className="text-[13px] font-semibold text-zinc-100">Try a change</h3>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">Paste YAML in the editor to validate it and see the plan before anything is applied.</p>
            <Button size="sm" className="mt-3" icon={<FileCode2 />} onClick={() => go('editor')}>
              Open the editor
            </Button>
          </Card>
          <ButtonLink to="/config-as-code?tab=reference" size="sm" variant="ghost" className="w-full justify-center">
            Kinds, schema and API reference
          </ButtonLink>
        </div>
      </div>
    </div>
  );
}
