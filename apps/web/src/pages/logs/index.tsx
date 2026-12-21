import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Analytics from './Analytics';
import Explorer from './Explorer';
import Patterns from './Patterns';

// Pipeline management is admin-heavy and rarely visited: keep it out of the explorer's chunk.
const PipelinesPage = lazy(() => import('./Pipelines'));
const PipelineEditorPage = lazy(() => import('./PipelineEditor'));

/** Routes under /logs. Owned by the logs area. */
export default function LogsSection() {
  return (
    <Routes>
      <Route index element={<Explorer />} />
      <Route path="patterns" element={<Patterns />} />
      <Route path="analytics" element={<Analytics />} />
      <Route path="pipelines" element={<PipelinesPage />} />
      <Route path="pipelines/new" element={<PipelineEditorPage />} />
      <Route path="pipelines/:id" element={<PipelineEditorPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
