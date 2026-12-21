import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import Detail from './Detail';
import Editor from './Editor';
import List from './List';

/** Routes under /generated-metrics. Owned by the genmetrics area. */
export default function GeneratedMetricsSection() {
  return (
    <Routes>
      <Route index element={<List />} />
      <Route path="new" element={<RequireRole role="responder" to="create generated metrics"><Editor /></RequireRole>} />
      <Route path=":id" element={<Detail />} />
      <Route path=":id/edit" element={<RequireRole role="responder" to="edit generated metrics"><Editor /></RequireRole>} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
