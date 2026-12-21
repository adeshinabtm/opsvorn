import { Split } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Outlet, Route, Routes } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import NotFound from '../NotFound';
import { RoutingNav } from './common';
import Overview from './Overview';

const Rules = lazy(() => import('./Rules'));
const Simulate = lazy(() => import('./Simulate'));
const Services = lazy(() => import('./Services'));
const Sources = lazy(() => import('./Sources'));
const Health = lazy(() => import('./Health'));
const Noise = lazy(() => import('./Noise'));
const Hotlines = lazy(() => import('./Hotlines'));
const Settings = lazy(() => import('./Settings'));

function Layout() {
  return (
    <>
      <PageHeader
        icon={<Split />}
        title="Routing & paging"
        description="Event orchestration before anyone is paged: route, enrich, group, suppress and set urgency on alerts, then prove that pages arrive."
      />
      <RoutingNav />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
    </>
  );
}

/** Routes under /routing. Owned by the paging area. */
export default function RoutingSection() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="rules" element={<Rules />} />
        <Route path="simulate" element={<Simulate />} />
        <Route path="services" element={<Services />} />
        <Route path="sources" element={<Sources />} />
        <Route path="health" element={<Health />} />
        <Route path="noise" element={<Noise />} />
        <Route path="hotlines" element={<Hotlines />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
