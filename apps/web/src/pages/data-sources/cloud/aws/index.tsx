import { ChartLine, LayoutDashboard, Rocket, Server, SquareFunction } from 'lucide-react';
import { lazy, Suspense, type ReactNode } from 'react';
import { Route, Routes, useNavigate, useParams } from 'react-router';
import { LoadingState } from '../../../../components/data';
import { SegmentedControl } from '../../../../components/form';
import NotFound from '../../../NotFound';
import Overview from './Overview';
import { AWS_BASE } from './parts';

const Namespaces = lazy(() => import('./Namespaces'));
const Lambda = lazy(() => import('./Lambda'));
const Accounts = lazy(() => import('./Accounts'));
const Wizard = lazy(() => import('./Wizard'));

type View = 'overview' | 'metrics' | 'lambda' | 'accounts' | 'setup';

const VIEWS: Array<{ value: View; label: string; icon: ReactNode }> = [
  { value: 'overview', label: 'Overview', icon: <LayoutDashboard /> },
  { value: 'metrics', label: 'Metrics', icon: <ChartLine /> },
  { value: 'lambda', label: 'Lambda', icon: <SquareFunction /> },
  { value: 'accounts', label: 'Accounts', icon: <Server /> },
  { value: 'setup', label: 'Set up', icon: <Rocket /> },
];

/** Amazon Web Services: what each account sends, CloudWatch namespaces, Lambda functions, polled accounts and the setup guide. */
export default function AwsPage() {
  const rest = useParams()['*'] ?? '';
  const navigate = useNavigate();
  const first = rest.split('/')[0] ?? '';
  const view: View = VIEWS.some((v) => v.value === first) ? (first as View) : 'overview';
  return (
    <div className="flex flex-col gap-5">
      <div className="-mx-1 overflow-x-auto px-1 pb-0.5">
        <SegmentedControl
          value={view}
          onChange={(v) => navigate(v === 'overview' ? AWS_BASE : `${AWS_BASE}/${v}`)}
          options={VIEWS.map((v) => ({ value: v.value, label: v.label, icon: v.icon }))}
        />
      </div>
      <Suspense fallback={<LoadingState />}>
        <Routes>
          <Route index element={<Overview />} />
          <Route path="metrics" element={<Namespaces />} />
          <Route path="lambda" element={<Lambda />} />
          <Route path="accounts" element={<Accounts />} />
          <Route path="setup" element={<Wizard />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </div>
  );
}
