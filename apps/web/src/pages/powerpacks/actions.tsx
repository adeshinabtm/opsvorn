// Adding a powerpack to a dashboard and deleting one, from the list and from its page.
import { LayoutGrid, Plus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { PowerpackSummary } from '@shared/dashboards';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { dashboardKeys, dashboardsApi, powerpackKeys, powerpacksApi, useDashboards } from '../dashboards/api';

type Pack = Pick<PowerpackSummary, 'id' | 'name'>;

export function AddToDashboardDialog({ pack, onClose }: { pack: Pack; onClose: () => void }) {
  const navigate = useNavigate();
  const dashboards = useDashboards();
  const [q, setQ] = useState('');
  const open = (id: string) => navigate(`/dashboards/${id}?edit=1&powerpack=${pack.id}`);
  const create = useAction(() => dashboardsApi.create({ title: pack.name, description: '', tags: [], defaultRange: '1h', variables: [], widgets: [] }), {
    invalidate: [dashboardKeys.list],
    onSuccess: (d) => open(d.id),
  });
  const text = q.trim().toLowerCase();
  const shown = (dashboards.data ?? []).filter((d) => [d.title, ...d.tags].some((s) => s.toLowerCase().includes(text)));
  return (
    <Modal
      open
      onClose={onClose}
      icon={<LayoutGrid />}
      title={`Add “${pack.name}” to a dashboard`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button icon={<Plus />} loading={create.isPending} onClick={() => create.mutate()}>
            New dashboard
          </Button>
        </>
      }
    >
      {dashboards.isPending ? (
        <LoadingState />
      ) : dashboards.error ? (
        <ErrorState error={dashboards.error} onRetry={() => void dashboards.refetch()} />
      ) : !dashboards.data.length ? (
        <EmptyState compact icon={<LayoutGrid />} title="No dashboards yet" description="Make a new one with this powerpack on it." />
      ) : (
        <div className="flex flex-col gap-3">
          <SearchInput value={q} onChange={setQ} placeholder="Search dashboards" />
          <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto">
            {shown.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  onClick={() => open(d.id)}
                  className="focus-ring flex w-full cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-zinc-800/60"
                >
                  <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{d.title}</span>
                  <span className="shrink-0 text-[11px] text-zinc-500">
                    {pluralize(d.widgetCount, 'widget')} · <RelativeTime value={d.updatedAt} />
                  </span>
                </button>
              </li>
            ))}
            {!shown.length && <li className="py-6 text-center text-xs text-zinc-500">No dashboard matches “{q.trim()}”.</li>}
          </ul>
        </div>
      )}
    </Modal>
  );
}

/** Deletes a powerpack after asking. Dashboards keep its widgets as their own. */
export function useDeletePowerpack(onDeleted?: (pack: Pack) => void) {
  const remove = useAction((pack: Pack) => powerpacksApi.remove(pack.id), {
    invalidate: [powerpackKeys.list, dashboardKeys.list, ['dashboard']],
    success: (r, pack) => `Deleted “${pack.name}”${r.dashboards ? `. ${pluralize(r.dashboards, 'dashboard')} kept its widgets` : ''}`,
    onSuccess: (_, pack) => onDeleted?.(pack),
  });
  return async (pack: Pack, dashboardCount: number) => {
    const ok = await confirmDialog({
      title: `Delete “${pack.name}”?`,
      message: dashboardCount
        ? `It is on ${pluralize(dashboardCount, 'dashboard')}. The widgets stay there as an ordinary group, but no longer change together.`
        : 'No dashboard has it, so its widgets are gone after this.',
      confirmLabel: 'Delete powerpack',
      danger: true,
    });
    if (ok) remove.mutate(pack);
  };
}
