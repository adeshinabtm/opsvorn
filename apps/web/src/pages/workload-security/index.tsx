import { ShieldBan } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import NotFound from '../NotFound';
import { WorkloadNav } from './common';
import Overview from './Overview';

const Activity = lazy(() => import('./Activity'));
const Setup = lazy(() => import('./Setup'));

function Layout() {
  return (
    <>
      <PageHeader
        icon={<ShieldBan />}
        title="Workload protection"
        description="What runs on your machines and in your containers: programs, important files, open ports and kernel modules."
      />
      <WorkloadNav />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
    </>
  );
}

export default function WorkloadSecuritySection() {
  return (
    <Suspense fallback={<LoadingState />}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Overview />} />
          <Route path="activity" element={<Activity />} />
          <Route path="setup" element={<Setup />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
