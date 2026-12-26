import { BadgeCheck } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import NotFound from '../NotFound';
import { QualityNav } from './common';
import Runs from './Runs';

const RunPage = lazy(() => import('./RunPage'));
const Rules = lazy(() => import('./Rules'));
const Coverage = lazy(() => import('./Coverage'));
const CoveragePage = lazy(() => import('./CoveragePage'));
const Setup = lazy(() => import('./Setup'));

function Layout() {
  return (
    <>
      <PageHeader
        icon={<BadgeCheck />}
        title="Quality gates"
        description="Stops a commit that breaks your rules before it ships, and tells you within minutes when a new version makes things worse."
      />
      <QualityNav />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
    </>
  );
}

export default function QualitySection() {
  return (
    <Suspense fallback={<LoadingState />}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Runs />} />
          <Route path="rules" element={<Rules />} />
          <Route path="coverage" element={<Coverage />} />
          <Route path="setup" element={<Setup />} />
        </Route>
        <Route path="runs/:id" element={<RunPage />} />
        <Route path="coverage/:id" element={<CoveragePage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
