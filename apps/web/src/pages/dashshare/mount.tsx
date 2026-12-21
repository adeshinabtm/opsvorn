import { CalendarClock, Camera, History, Share2 } from 'lucide-react';
import { lazy, Suspense, useCallback, useState, type ReactNode } from 'react';
import type { Dashboard, VariableValues } from '@shared/dashboards';
import type { MenuItem } from '../../components/overlay';
import { Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useSharedIds } from './api';

const ShareDialog = lazy(() => import('./ShareDialog'));
const HistoryDrawer = lazy(() => import('./HistoryDrawer'));
const SnapshotDialog = lazy(() => import('./SnapshotDialog'));
const ReportEditor = lazy(() => import('./ReportEditor'));

type Panel = 'share' | 'history' | 'snapshot' | 'report';

/**
 * Sharing for the dashboard page: Share and History header buttons (`element`, which also hosts
 * the dialogs) and "Send snapshot…" / "Schedule report…" entries for its More menu.
 * The dialogs load on first use.
 */
export function useDashboardSharing(dashboard: Dashboard, range: { from: number; to: number }, values: VariableValues): { element: ReactNode; menuItems: MenuItem[] } {
  const [panel, setPanel] = useState<Panel | null>(null);
  const canShare = useCan('responder');
  const sharedIds = useSharedIds();
  const shared = sharedIds.data?.includes(dashboard.id) ?? false;
  const close = useCallback(() => setPanel(null), []);

  const menuItems: MenuItem[] = canShare
    ? [
        { label: 'Send snapshot…', icon: <Camera />, onClick: () => setPanel('snapshot') },
        { label: 'Schedule report…', icon: <CalendarClock />, onClick: () => setPanel('report') },
      ]
    : [];

  const element = (
    <>
      {canShare && (
        <Button icon={<Share2 />} onClick={() => setPanel('share')} title={shared ? 'This dashboard has active share links' : 'Share a link or embed this dashboard'}>
          {shared ? 'Shared' : 'Share'}
        </Button>
      )}
      <IconButton label="Version history" variant="secondary" onClick={() => setPanel('history')}>
        <History />
      </IconButton>
      {panel && (
        <Suspense fallback={null}>
          {panel === 'share' && <ShareDialog open onClose={close} dashboard={dashboard} />}
          {panel === 'history' && <HistoryDrawer open onClose={close} dashboard={dashboard} range={range} values={values} />}
          {panel === 'snapshot' && <SnapshotDialog open onClose={close} dashboard={dashboard} range={range} values={values} />}
          {panel === 'report' && <ReportEditor open onClose={close} dashboard={dashboard} />}
        </Suspense>
      )}
    </>
  );
  return { element, menuItems };
}
