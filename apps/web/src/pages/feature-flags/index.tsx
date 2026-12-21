import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import FlagList from './FlagList';
import FlagPage from './FlagPage';

// Screens visited less often than the list and a flag stay out of the main chunk.
const Segments = lazy(() => import('./Segments'));
const SegmentPage = lazy(() => import('./SegmentPage'));
const Experiments = lazy(() => import('./Experiments'));
const ExperimentPage = lazy(() => import('./ExperimentPage'));
const Changes = lazy(() => import('./Changes'));
const Cleanup = lazy(() => import('./Cleanup'));
const Setup = lazy(() => import('./Setup'));

/** Routes under /feature-flags. Owned by the flags area. */
export default function FeatureFlagsSection() {
  return (
    <Routes>
      <Route index element={<FlagList />} />
      <Route path="segments" element={<Segments />} />
      <Route path="segments/:key" element={<SegmentPage />} />
      <Route path="experiments" element={<Experiments />} />
      <Route path="experiments/:id" element={<ExperimentPage />} />
      <Route path="changes" element={<Changes />} />
      <Route path="cleanup" element={<Cleanup />} />
      <Route path="setup" element={<Setup />} />
      <Route path=":key" element={<FlagPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
