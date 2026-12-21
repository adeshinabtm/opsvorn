import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import DashboardList from './DashboardList';
import DashboardPage from './DashboardPage';

/** Routes under /dashboards. Owned by the dashboards area. */
export default function DashboardsSection() {
  return (
    <Routes>
      <Route index element={<DashboardList />} />
      <Route path=":id" element={<DashboardPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
