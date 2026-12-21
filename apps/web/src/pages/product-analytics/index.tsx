import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import Events from './Events';
import Experiments from './Experiments';
import Funnels from './Funnels';
import Insights from './Insights';
import MonitorEditor from './MonitorEditor';
import Monitors, { MonitorDetailPage } from './Monitors';
import Overview from './Overview';
import Paths from './Paths';
import Retention from './Retention';
import Saved from './Saved';
import Segments, { SegmentDetailPage } from './Segments';
import Setup from './Setup';
import UserProfile from './UserProfile';
import Users from './Users';

/** Routes under /product-analytics. Owned by the analytics area. */
export default function ProductAnalyticsSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="insights" element={<Insights />} />
      <Route path="funnels" element={<Funnels />} />
      <Route path="retention" element={<Retention />} />
      <Route path="paths" element={<Paths />} />
      <Route path="experiments" element={<Experiments />} />
      <Route path="users" element={<Users />} />
      <Route path="users/:id" element={<UserProfile />} />
      <Route path="segments" element={<Segments />} />
      <Route path="segments/:id" element={<SegmentDetailPage />} />
      <Route path="events" element={<Events />} />
      <Route path="monitors" element={<Monitors />} />
      <Route path="monitors/new" element={<RequireRole role="responder" to="create or edit product analytics monitors"><MonitorEditor /></RequireRole>} />
      <Route path="monitors/:id" element={<MonitorDetailPage />} />
      <Route path="monitors/:id/edit" element={<RequireRole role="responder" to="create or edit product analytics monitors"><MonitorEditor /></RequireRole>} />
      <Route path="saved" element={<Saved />} />
      <Route path="setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
