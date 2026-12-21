import clsx from 'clsx';
import { BookOpen, CircleCheck, Copy, Ellipsis, Hourglass, LayoutTemplate, Pencil, Play, Plus, Trash2, Workflow, Zap } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { describeTrigger, WORKFLOW_TRIGGER_TYPES, type WorkflowSummary } from '@shared/workflows';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { RUN_INVALIDATE, useApprovals, useWorkflows, WF, wfApi, type WorkflowListQuery } from './api';
import { runHref, RunStatusBadge, Sparkline, SuccessRate, TagChips, TRIGGER_META, TriggerIcon, workflowHref, WorkflowsNav } from './common';
import { RunModal } from './RunModal';

type EnabledFilter = 'all' | 'on' | 'off';

export default function WorkflowList() {
  useDocumentTitle('Workflows');
  const canEdit = useCan('responder');
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 250);
  const [trigger, setTrigger] = useState('');
  const [enabled, setEnabled] = useState<EnabledFilter>('all');
  const query: WorkflowListQuery = { q: q || undefined, trigger: trigger || undefined, enabled: enabled === 'all' ? undefined : enabled === 'on' ? 'true' : 'false' };
  const list = useWorkflows(query);
  const all = useWorkflows();
  const approvals = useApprovals('pending');
  const [running, setRunning] = useState<WorkflowSummary | null>(null);

  const stats = useMemo(() => {
    const ws = all.data ?? [];
    const sum = (f: (w: WorkflowSummary) => number) => ws.reduce((a, w) => a + f(w), 0);
    const succeeded = sum((w) => w.stats.succeeded7d);
    const failed = sum((w) => w.stats.failed7d);
    return {
      total: ws.length,
      enabled: ws.filter((w) => w.enabled).length,
      automatic: ws.filter((w) => w.enabled && w.trigger.type !== 'manual').length,
      runs: sum((w) => w.stats.runs7d),
      active: sum((w) => w.stats.active),
      succeeded,
      failed,
      rate: succeeded + failed ? Math.round((succeeded / (succeeded + failed)) * 100) : null,
    };
  }, [all.data]);

  const items = list.data ?? [];
  const filtered = Boolean(q || trigger || enabled !== 'all');
  const pending = approvals.data?.length ?? 0;

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Automate remediation and context gathering. Steps run when alerts fire, incidents change, monitors flip, on a schedule, from a webhook, or at the push of a button."
        actions={
          canEdit && (
            <>
              <ButtonLink to="/workflows/templates" icon={<LayoutTemplate />}>
                Templates
              </ButtonLink>
              <ButtonLink to="/workflows/new" variant="primary" icon={<Plus />}>
                New workflow
              </ButtonLink>
            </>
          )
        }
      />
      <WorkflowsNav />

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Enabled"
          value={all.data ? `${stats.enabled} / ${stats.total}` : '—'}
          icon={<Zap />}
          tone={stats.enabled ? 'accent' : 'neutral'}
          sub={all.data ? `${stats.automatic} with automatic triggers` : undefined}
        />
        <Stat label="Runs · 7d" value={all.data ? stats.runs : '—'} icon={<Play />} sub={stats.active ? `${stats.active} running now` : 'none running now'} to="/workflows/runs" tone={stats.active ? 'sky' : 'neutral'} />
        <Stat
          label="Success · 7d"
          value={stats.rate === null ? '—' : `${stats.rate}%`}
          icon={<CircleCheck />}
          tone={stats.rate === null ? 'neutral' : stats.rate >= 95 ? 'emerald' : stats.rate >= 80 ? 'amber' : 'rose'}
          sub={stats.failed ? `${pluralize(stats.failed, 'failed run')}` : 'no failed runs'}
          to={stats.failed ? '/workflows/runs?status=failed' : undefined}
        />
        <Stat
          label="Awaiting approval"
          value={approvals.data ? pending : '—'}
          icon={<Hourglass />}
          tone={pending ? 'amber' : 'neutral'}
          sub={pending ? 'runs paused for a decision' : 'nothing waiting'}
          to="/workflows/approvals"
        />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name, description or tag…" className="w-full sm:w-72" />
        <Select
          value={trigger}
          onChange={(e) => setTrigger(e.target.value)}
          placeholder="All triggers"
          options={WORKFLOW_TRIGGER_TYPES.map((t) => ({ value: t, label: TRIGGER_META[t].label }))}
          className="w-40"
        />
        <SegmentedControl<EnabledFilter>
          value={enabled}
          onChange={setEnabled}
          options={[
            { value: 'all', label: 'All' },
            { value: 'on', label: 'On' },
            { value: 'off', label: 'Off' },
          ]}
        />
        <span className="ml-auto text-xs text-zinc-500">{list.data ? pluralize(items.length, 'workflow') : ''}</span>
      </div>

      <Card>
        {list.isLoading ? (
          <LoadingState />
        ) : list.error && !list.data ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : !items.length ? (
          filtered ? (
            <EmptyState compact title="No workflows match" description="Try a different search, trigger or state." />
          ) : (
            <EmptyState
              icon={<Workflow />}
              title="No workflows yet"
              description="Start from a template (restart a deployment when errors spike, enrich new alerts with logs and changes, roll back a feature flag behind an approval) or build one step by step."
              action={
                canEdit && (
                  <div className="flex gap-2">
                    <ButtonLink to="/workflows/templates" variant="primary" icon={<LayoutTemplate />}>
                      Browse templates
                    </ButtonLink>
                    <ButtonLink to="/workflows/new" icon={<Plus />}>
                      Blank workflow
                    </ButtonLink>
                  </div>
                )
              }
            />
          )
        ) : (
          <div className={clsx('transition-opacity', list.isFetching && list.isPlaceholderData && 'opacity-60')}>
            <Table>
              <THead>
                <TH>Workflow</TH>
                <TH className="hidden md:table-cell">Trigger</TH>
                <TH className="hidden sm:table-cell">Last run</TH>
                <TH className="hidden lg:table-cell">14 days</TH>
                <TH className="hidden lg:table-cell">Success</TH>
                <TH className="w-16">On</TH>
                <TH className="w-10" />
              </THead>
              <tbody>
                {items.map((w) => (
                  <Row key={w.id} w={w} canEdit={canEdit} onRun={() => setRunning(w)} />
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </Card>
      <RunModal workflow={running} open={!!running} onClose={() => setRunning(null)} />
    </>
  );
}

function Row({ w, canEdit, onRun }: { w: WorkflowSummary; canEdit: boolean; onRun: () => void }) {
  const navigate = useNavigate();
  const toggle = useAction((on: boolean) => wfApi.patch(w.id, { enabled: on }), {
    invalidate: [WF.list, WF.one],
    success: (d) => (d.enabled ? `${d.name} is on` : `${d.name} is off`),
  });
  const duplicate = useAction(() => wfApi.duplicate(w.id), {
    invalidate: [WF.list],
    success: (r) => `Created ${r.workflow.name}`,
    onSuccess: (r) => navigate(`/workflows/${r.workflow.id}/edit`),
  });
  const remove = useAction(() => wfApi.remove(w.id), { invalidate: RUN_INVALIDATE, success: `Deleted ${w.name}` });
  const automatic = w.trigger.type !== 'manual';
  const tags = w.tags.filter((t) => !(w.runbook && t === 'runbook'));
  return (
    <TR onClick={() => navigate(workflowHref(w.id))}>
      <TD className="max-w-0 min-w-64">
        <div className="flex items-center gap-2">
          <Link to={workflowHref(w.id)} className="truncate font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
            {w.name}
          </Link>
          {w.runbook && (
            <Badge tone="accent" icon={<BookOpen />} className="shrink-0">
              Runbook
            </Badge>
          )}
        </div>
        {(w.description || tags.length > 0) && (
          <div className="mt-0.5 flex items-center gap-2">
            {w.description && <p className="min-w-0 truncate text-xs text-zinc-500">{w.description}</p>}
            <TagChips tags={tags} max={2} className="shrink-0 flex-nowrap" />
          </div>
        )}
      </TD>
      <TD className="hidden md:table-cell">
        <span className="flex items-center gap-2 text-xs text-zinc-300">
          <TriggerIcon type={w.trigger.type} className="size-3.5 text-zinc-500" />
          <span className="max-w-56 truncate">{describeTrigger(w.trigger)}</span>
        </span>
      </TD>
      <TD className="hidden sm:table-cell">
        {w.lastRun ? (
          <Link to={runHref(w.lastRun.id)} onClick={(e) => e.stopPropagation()} className="flex items-center gap-2 text-xs text-zinc-500 hover:text-zinc-300">
            <RunStatusBadge status={w.lastRun.status} />
            <RelativeTime value={w.lastRun.createdAt} />
          </Link>
        ) : (
          <span className="text-xs text-zinc-600">Never run</span>
        )}
      </TD>
      <TD className="hidden lg:table-cell">
        <Sparkline values={w.runsPerDay} failed={w.lastRun?.status === 'failed'} />
      </TD>
      <TD className="hidden lg:table-cell">
        <SuccessRate succeeded={w.stats.succeeded7d} failed={w.stats.failed7d} runs={w.stats.runs7d} />
      </TD>
      <TD onClick={(e) => e.stopPropagation()}>
        <span title={automatic ? (w.enabled ? 'Automatic trigger armed' : 'Automatic trigger off') : 'Manual workflows can always be run by hand; turning one off hides it from runbooks'}>
          <Toggle size="sm" checked={w.enabled} disabled={!canEdit || toggle.isPending} onChange={(on) => toggle.mutate(on)} />
        </span>
      </TD>
      <TD onClick={(e) => e.stopPropagation()}>
        <Menu
          width="w-44"
          trigger={({ toggle: t, open }) => <Button size="xs" variant="ghost" icon={<Ellipsis />} onClick={t} aria-label={`Actions for ${w.name}`} aria-expanded={open} />}
          items={[
            { label: 'Run now', icon: <Play />, onClick: onRun, disabled: !canEdit },
            { label: 'Edit', icon: <Pencil />, href: `/workflows/${w.id}/edit`, disabled: !canEdit },
            { label: 'Duplicate', icon: <Copy />, onClick: () => duplicate.mutate(), disabled: !canEdit },
            'divider',
            {
              label: 'Delete',
              icon: <Trash2 />,
              danger: true,
              disabled: !canEdit,
              onClick: async () => {
                if (
                  await confirmDialog({
                    title: `Delete ${w.name}?`,
                    message: 'The workflow, its versions and its run history are deleted. Running runs are cancelled.',
                    confirmLabel: 'Delete workflow',
                    danger: true,
                  })
                )
                  remove.mutate();
              },
            },
          ]}
        />
      </TD>
    </TR>
  );
}
