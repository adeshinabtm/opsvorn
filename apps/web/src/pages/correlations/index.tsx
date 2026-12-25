import { Combine } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import NotFound from '../NotFound';
import { CorrelationNav } from './common';
import Groups from './Groups';

const GroupPage = lazy(() => import('./GroupPage'));
const Rules = lazy(() => import('./Rules'));
const Patterns = lazy(() => import('./Patterns'));

function Layout() {
  return (
    <>
      <PageHeader
        icon={<Combine />}
        title="Event correlation"
        description="Puts the alerts of one problem into one group, pages once for all of them and shows where it probably started."
      />
      <CorrelationNav />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
    </>
  );
}

export default function CorrelationsSection() {
  return (
    <Suspense fallback={<LoadingState />}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Groups />} />
          <Route path="rules" element={<Rules />} />
          <Route path="patterns" element={<Patterns />} />
        </Route>
        <Route path=":id" element={<GroupPage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
