import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Editor from './Editor';
import Monitors from './Monitors';
import Queries from './Queries';
import Reports from './Reports';
import TableDetail from './TableDetail';
import Tables from './Tables';

/** Routes under /explorer. Owned by the sql area. */
export default function ExplorerSection() {
  return (
    <Routes>
      <Route index element={<Editor />} />
      <Route path="queries" element={<Queries />} />
      <Route path="tables" element={<Tables />} />
      <Route path="tables/:id" element={<TableDetail />} />
      <Route path="reports" element={<Reports />} />
      <Route path="monitors" element={<Monitors />} />
      <Route path="monitors/:id" element={<Monitors />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
