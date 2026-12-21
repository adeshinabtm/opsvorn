import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Catalog from './Catalog';
import PackPage from './PackPage';

/** Routes under /integrations. Owned by the packs area. */
export default function IntegrationsPage() {
  return (
    <Routes>
      <Route index element={<Catalog />} />
      <Route path=":id" element={<PackPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
