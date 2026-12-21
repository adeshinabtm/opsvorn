import { lazy, Suspense, type ReactNode } from 'react';
import { Route, Routes } from 'react-router';
import { LoadingState } from '../../components/data';
import NotFound from '../NotFound';
import RumApps from './Apps';
import RumErrorDetail from './ErrorDetail';
import RumErrors from './Errors';
import RumPerformance from './Performance';
import RumResources from './Resources';
import RumSessionDetail from './SessionDetail';
import RumSessions from './Sessions';
import RumViews from './Views';

const ReplayList = lazy(() => import('./replay/Replays'));
const ReplayHeatmaps = lazy(() => import('./replay/Heatmaps'));
const ReplayPlayer = lazy(() => import('./replay/Player'));

const later = (page: ReactNode) => <Suspense fallback={<LoadingState />}>{page}</Suspense>;

/** Routes under /rum. Owned by the RUM area. */
export default function RumSection() {
  return (
    <Routes>
      <Route index element={<RumPerformance />} />
      <Route path="views" element={<RumViews />} />
      <Route path="errors" element={<RumErrors />} />
      <Route path="errors/:id" element={<RumErrorDetail />} />
      <Route path="sessions" element={<RumSessions />} />
      <Route path="sessions/:id" element={<RumSessionDetail />} />
      <Route path="replay" element={later(<ReplayList />)} />
      <Route path="replay/heatmaps" element={later(<ReplayHeatmaps />)} />
      <Route path="replay/:id" element={later(<ReplayPlayer />)} />
      <Route path="resources" element={<RumResources />} />
      <Route path="apps" element={<RumApps />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
