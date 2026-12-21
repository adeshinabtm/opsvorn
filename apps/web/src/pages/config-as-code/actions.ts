import { useQueryClient } from '@tanstack/react-query';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { gitopsApi, type PlanDetail, type PlanSummary, type SyncResult } from './api';

export function summaryText(s: Partial<PlanSummary> | null | undefined): string {
  const parts: string[] = [];
  if (s?.create) parts.push(`${s.create} created`);
  if (s?.update) parts.push(`${s.update} updated`);
  if (s?.delete) parts.push(`${s.delete} deleted`);
  if (s?.adopt) parts.push(`${s.adopt} adopted`);
  return parts.join(', ') || 'no changes';
}

/** Toasts for the outcome of a sync or an apply. */
export function reportSync(name: string, r: SyncResult) {
  const href = r.planId ? `/config-as-code?tab=plans&plan=${r.planId}` : undefined;
  switch (r.status) {
    case 'applied':
      return toast.success(`Synced ${name}`, { description: summaryText(r.summary), href });
    case 'noop':
    case 'unchanged':
      return toast.info(`${name} is up to date`, { description: r.status === 'unchanged' ? 'The commit has not changed since the last sync.' : undefined, href });
    case 'pending_approval':
    case 'planned':
      return toast.info(`Plan for ${name} awaits approval`, { description: summaryText(r.summary), href });
    case 'skipped':
      return toast.info(`Sync of ${name} skipped`, { description: r.error ?? undefined });
    case 'partial':
      return toast.error(`Sync of ${name} partially applied`, { description: r.error ?? undefined, href });
    default:
      return toast.error(`Sync of ${name} failed`, { description: r.error ?? undefined, href });
  }
}

export function reportPlan(plan: PlanDetail) {
  const href = plan.id ? `/config-as-code?tab=plans&plan=${plan.id}` : undefined;
  if (plan.status === 'applied') toast.success('Applied', { description: summaryText(plan.summary), href });
  else if (plan.status === 'noop') toast.info('Nothing to apply', { description: 'Everything already matches the documents.', href });
  else if (plan.status === 'partial') toast.error('Partially applied', { description: plan.error ?? 'Some changes failed.', href });
  else if (plan.status === 'invalid') toast.error('The documents have errors', { description: `${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}; nothing was applied.`, href });
  else if (plan.status === 'failed') toast.error('Apply failed', { description: plan.error ?? undefined, href });
}

/** Applying config changes resources everywhere, so every cached query is refreshed. */
export function useRefreshAll() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries();
}

export function useSyncSource() {
  const refresh = useRefreshAll();
  return useAction(({ id, force }: { id: string; name: string; force?: boolean }) => gitopsApi.syncSource(id, force), {
    onSuccess: ({ result }, vars) => {
      refresh();
      reportSync(vars.name, result);
    },
  });
}

export function useApplyPlan() {
  const refresh = useRefreshAll();
  return useAction((id: string) => gitopsApi.applyPlan(id), {
    onSuccess: ({ plan }) => {
      refresh();
      reportPlan(plan);
    },
  });
}

export function useDiscardPlan() {
  return useAction((id: string) => gitopsApi.discardPlan(id), { invalidate: [['gitops']], success: 'Plan discarded' });
}
