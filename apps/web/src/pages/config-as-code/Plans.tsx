import { Check, FileCode2, X } from 'lucide-react';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { usePlan, usePlans, useSources, type PlanDetail } from './api';
import { summaryText, useApplyPlan, useDiscardPlan } from './actions';
import { CommitChip, PlanBody, PlanStatusBadge, SummaryChips, originLabel, useParam } from './parts';

const STATUS_FILTERS = [
  { value: '', label: 'All statuses' },
  { value: 'pending_approval,planned', label: 'Awaiting approval' },
  { value: 'applied', label: 'Applied' },
  { value: 'partial,failed,invalid', label: 'Failed' },
  { value: 'noop', label: 'No changes' },
  { value: 'discarded,superseded', label: 'Discarded' },
];

export const isActionable = (p: { status: string }) => p.status === 'planned' || p.status === 'pending_approval';

/** Apply and discard buttons, with the role rules of the server: Git source plans need an admin. */
export function PlanActions({ plan, size = 'sm', onDone }: { plan: PlanDetail; size?: 'xs' | 'sm' | 'md'; onDone?: () => void }) {
  const isAdmin = useCan('admin');
  const isResponder = useCan('responder');
  const apply = useApplyPlan();
  const discard = useDiscardPlan();
  if (!plan.id || !isActionable(plan)) return null;
  const allowed = plan.sourceId ? isAdmin : isResponder;
  const id = plan.id;
  const deletes = plan.summary.delete ?? 0;
  return (
    <>
      <Button
        size={size}
        variant="ghost"
        icon={<X />}
        disabled={!allowed || apply.isPending}
        loading={discard.isPending}
        title={allowed ? undefined : 'Plans from a Git source need an admin'}
        onClick={() => discard.mutate(id, { onSuccess: onDone })}
      >
        Discard
      </Button>
      <Button
        size={size}
        variant={deletes ? 'danger' : 'primary'}
        icon={<Check />}
        disabled={!allowed || discard.isPending}
        loading={apply.isPending}
        title={allowed ? undefined : 'Plans from a Git source need an admin'}
        onClick={async () => {
          const ok = await confirmDialog({
            title: 'Apply this plan?',
            message: `${summaryText(plan.summary)}. Changes are checked against the live state again before they are made.`,
            confirmLabel: deletes ? `Apply and delete ${deletes}` : 'Apply',
            danger: deletes > 0,
          });
          if (ok) apply.mutate(id, { onSuccess: onDone });
        }}
      >
        Apply
      </Button>
    </>
  );
}

export function PlanDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const q = usePlan(id);
  const plan = q.data?.plan;
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          Plan
          {plan && <PlanStatusBadge status={plan.status} />}
        </span>
      }
      description={plan ? `${plan.sourceName ?? originLabel(plan.origin)} · ${formatDateTime(plan.createdAt ?? '')}` : undefined}
      footer={plan && isActionable(plan) ? <PlanActions plan={plan} /> : undefined}
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.error || !plan ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className="space-y-5">
          <DescriptionList
            items={[
              ['Source', plan.sourceName ?? originLabel(plan.origin)],
              plan.sourceName && ['Trigger', plan.trigger ? `${plan.trigger === 'webhook' ? 'Push webhook' : plan.trigger === 'poll' ? 'Poll' : plan.trigger} sync` : 'Sync'],
              plan.commit && [
                'Commit',
                <span className="flex flex-wrap items-center gap-2">
                  <CommitChip commit={plan.commit} />
                  {plan.ref && <span className="font-mono text-[11px] text-zinc-500">{plan.ref.replace(/^refs\/heads\//, '')}</span>}
                  {plan.commitMessage && <span className="text-zinc-300">{plan.commitMessage}</span>}
                  {plan.commitAuthor && <span className="text-zinc-500">by {plan.commitAuthor}</span>}
                </span>,
              ],
              ['Planned', <span>
                  <RelativeTime value={plan.createdAt} />
                  {plan.createdByUser && <span className="text-zinc-500"> by {plan.createdByUser.name}</span>}
                </span>],
              plan.appliedAt && [
                plan.status === 'discarded' ? 'Discarded' : 'Applied',
                <span>
                  <RelativeTime value={plan.appliedAt} />
                  {plan.appliedByUser && <span className="text-zinc-500"> by {plan.appliedByUser.name}</span>}
                </span>,
              ],
              ['Summary', <SummaryChips summary={plan.summary} />],
            ]}
          />
          {plan.status === 'pending_approval' && (
            <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2 text-xs text-amber-200/90">
              This source doesn't apply automatically. Review the changes, then apply or discard. A newer commit replaces this plan.
            </p>
          )}
          {plan.status === 'superseded' && <p className="text-xs text-zinc-500">A newer plan for the same source replaced this one.</p>}
          <PlanBody plan={plan} />
        </div>
      )}
    </Drawer>
  );
}

export function PlansTab() {
  const [sourceId, setSourceId] = useParam('sourceId');
  const [status, setStatus] = useParam('status');
  const [planId, setPlanId] = useParam('plan');
  const sources = useSources();
  const q = usePlans({ sourceId: sourceId || undefined, status: status || undefined });
  const plans = q.data?.pages.flatMap((p) => p.plans) ?? [];
  const sourceOptions = [
    { value: '', label: 'All sources' },
    { value: 'manual', label: 'Editor, CLI and API' },
    ...(sources.data?.sources ?? []).map((s) => ({ value: s.id, label: s.name })),
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={sourceId} onChange={(e) => setSourceId(e.target.value)} options={sourceOptions} className="w-56" />
        <Select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          options={STATUS_FILTERS.some((f) => f.value === status) ? STATUS_FILTERS : [...STATUS_FILTERS, { value: status, label: status }]}
          className="w-48"
        />
        <span className="ml-auto text-xs text-zinc-500">Plans are kept for 30 days; the last applied plan of each source is always kept.</span>
      </div>
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : plans.length === 0 ? (
        <EmptyState
          icon={<FileCode2 />}
          title="No plans"
          description={sourceId || status ? 'No plans match the filters.' : 'Plans are created by syncs, the editor, imports and opsvornctl.'}
        />
      ) : (
        <>
          <Table>
            <THead>
              <TH>Status</TH>
              <TH>From</TH>
              <TH>Commit</TH>
              <TH>Changes</TH>
              <TH>By</TH>
              <TH>When</TH>
            </THead>
            <tbody>
              {plans.map((p) => (
                <TR key={p.id} onClick={() => setPlanId(p.id)} selected={p.id === planId}>
                  <TD>
                    <PlanStatusBadge status={p.status} />
                  </TD>
                  <TD>
                    <div className="text-zinc-100">{p.sourceName ?? originLabel(p.origin)}</div>
                    {p.sourceName && p.trigger && <div className="text-[11px] text-zinc-500">{p.trigger} sync</div>}
                  </TD>
                  <TD>
                    <div className="flex max-w-[22rem] items-center gap-2">
                      <CommitChip commit={p.commit} />
                      <span className="truncate text-xs text-zinc-400">{p.commitMessage ?? (p.error && p.status !== 'applied' ? p.error : '')}</span>
                    </div>
                  </TD>
                  <TD>
                    <SummaryChips summary={p.summary} />
                  </TD>
                  <TD className="text-xs text-zinc-400">{p.appliedBy?.name ?? p.createdBy?.name ?? p.commitAuthor ?? '—'}</TD>
                  <TD className="text-xs text-zinc-400">
                    <RelativeTime value={p.appliedAt ?? p.createdAt} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {q.hasNextPage && (
            <div className="flex justify-center">
              <Button size="sm" variant="ghost" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                Load older plans
              </Button>
            </div>
          )}
        </>
      )}
      {planId && <PlanDrawer id={planId} onClose={() => setPlanId(null)} />}
    </div>
  );
}
