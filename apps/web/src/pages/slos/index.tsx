import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import SloDetail from './SloDetail';
import SloList from './SloList';

// The editor and the admin screens are visited less often: keep them out of the list's chunk.
const SloEditor = lazy(() => import('./SloEditor'));
const Reports = lazy(() => import('./Reports'));
const ImportExport = lazy(() => import('./ImportExport'));
const Freezes = lazy(() => import('./Freezes'));

/** Routes under /slos. Owned by the SLO area. */
export default function SlosSection() {
  return (
    <Routes>
      <Route index element={<SloList />} />
      <Route path="new" element={<RequireRole role="responder" to="create or edit SLOs"><SloEditor /></RequireRole>} />
      <Route path="import" element={<ImportExport />} />
      <Route path="freezes" element={<Freezes />} />
      <Route path="reports" element={<Reports />} />
      <Route path="reports/:reportId" element={<Reports />} />
      <Route path="reports/:reportId/runs/:runId" element={<Reports />} />
      <Route path=":id/edit" element={<RequireRole role="responder" to="create or edit SLOs"><SloEditor /></RequireRole>} />
      <Route path=":id" element={<SloDetail />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
