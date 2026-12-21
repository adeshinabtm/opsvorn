import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Detail from './Detail';
import Editor from './Editor';
import List from './List';

/** Routes under /generated-metrics. Owned by the genmetrics area. */
export default function GeneratedMetricsSection() {
  return (
    <Routes>
      <Route index element={<List />} />
      <Route path="new" element={<Editor />} />
      <Route path=":id" element={<Detail />} />
      <Route path=":id/edit" element={<Editor />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
