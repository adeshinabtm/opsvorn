import { Bug } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import NotFound from '../NotFound';
import { DebuggerNav } from './common';
import Points from './Points';

const PointPage = lazy(() => import('./PointPage'));
const Setup = lazy(() => import('./Setup'));

function Layout() {
  return (
    <>
      <PageHeader
        icon={<Bug />}
        title="Live debugger"
        description="Adds a log line or a metric to code that is already running, without a new release and without pausing it."
      />
      <DebuggerNav />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
    </>
  );
}

export default function DebuggerSection() {
  return (
    <Suspense fallback={<LoadingState />}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Points />} />
          <Route path="setup" element={<Setup />} />
        </Route>
        <Route path="points/:id" element={<PointPage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
