import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import ApprovalsPage from './Approvals';
import WorkflowPage from './Detail';
import WorkflowList from './List';
import RunbooksPage, { RunbookPage } from './Runbooks';
import RunsPage from './Runs';
import RunViewPage from './RunView';

// The builder is the heaviest screen and only editors need it.
const Builder = lazy(() => import('./builder/Builder'));
const Templates = lazy(() => import('./Templates'));
const Connections = lazy(() => import('./Connections'));
const Events = lazy(() => import('./Events'));

/** Routes under /workflows. Owned by the workflows area. */
export default function WorkflowsSection() {
  return (
    <Routes>
      <Route index element={<WorkflowList />} />
      <Route path="new" element={<RequireRole role="responder" to="create or edit workflows"><Builder /></RequireRole>} />
      <Route path="templates" element={<Templates />} />
      <Route path="runs" element={<RunsPage />} />
      <Route path="runs/:runId" element={<RunViewPage />} />
      <Route path="approvals" element={<ApprovalsPage />} />
      <Route path="runbooks" element={<RunbooksPage />} />
      <Route path="runbooks/:id" element={<RunbookPage />} />
      <Route path="connections" element={<Connections />} />
      <Route path="events" element={<Events />} />
      <Route path=":id" element={<WorkflowPage />} />
      <Route path=":id/edit" element={<RequireRole role="responder" to="create or edit workflows"><Builder /></RequireRole>} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
