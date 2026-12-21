import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import Home from './Home';

// The editor, run view and comparison are heavier: keep them out of the list's chunk.
const TestEditor = lazy(() => import('./TestEditor'));
const TestDetail = lazy(() => import('./TestDetail'));
const RunView = lazy(() => import('./RunView'));
const Compare = lazy(() => import('./Compare'));

/** Routes under /load-tests. Owned by the loadtest area. */
export default function LoadTestsSection() {
  return (
    <Routes>
      <Route index element={<Home />} />
      <Route path="new" element={<RequireRole role="responder" to="create or edit load tests"><TestEditor /></RequireRole>} />
      <Route path="runs/:runId" element={<RunView />} />
      <Route path="runs/:runId/compare" element={<Compare />} />
      <Route path=":id" element={<TestDetail />} />
      <Route path=":id/edit" element={<RequireRole role="responder" to="create or edit load tests"><TestEditor /></RequireRole>} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
