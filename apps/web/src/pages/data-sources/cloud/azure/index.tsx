import { KeyRound, LayoutDashboard, Rocket } from 'lucide-react';
import type { ReactNode } from 'react';
import { Route, Routes, useNavigate, useParams } from 'react-router';
import { SegmentedControl } from '../../../../components/form';
import NotFound from '../../../NotFound';
import { AzureOverviewPage } from './Overview';
import { AzureSetup } from './Setup';
import { AzureSubscriptions } from './Subscriptions';

const BASE = '/data-sources/cloud/azure';

type View = 'overview' | 'subscriptions' | 'setup';

const VIEWS: Array<{ value: View; label: string; icon: ReactNode }> = [
  { value: 'overview', label: 'Overview', icon: <LayoutDashboard /> },
  { value: 'subscriptions', label: 'Subscriptions', icon: <KeyRound /> },
  { value: 'setup', label: 'Set up', icon: <Rocket /> },
];

/** Azure: what arrives from each subscription, the polled subscriptions and the setup wizard. */
export default function AzurePage() {
  const rest = useParams()['*'] ?? '';
  const navigate = useNavigate();
  const first = rest.split('/')[0] ?? '';
  const view: View = VIEWS.some((v) => v.value === first) ? (first as View) : 'overview';
  return (
    <div className="flex flex-col gap-5">
      <div className="-mx-1 overflow-x-auto px-1 pb-0.5">
        <SegmentedControl value={view} onChange={(v) => navigate(v === 'overview' ? BASE : `${BASE}/${v}`)} options={VIEWS} />
      </div>
      <Routes>
        <Route index element={<AzureOverviewPage />} />
        <Route path="subscriptions" element={<AzureSubscriptions />} />
        <Route path="setup" element={<AzureSetup />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
}
