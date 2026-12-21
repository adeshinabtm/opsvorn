import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Activity from './Activity';
import InstanceDetail from './InstanceDetail';
import Instances from './Instances';
import MonitorDetail from './MonitorDetail';
import Monitors from './Monitors';
import Overview from './Overview';
import PlanView from './PlanView';
import Queries from './Queries';
import QueryDetail from './QueryDetail';
import Recommendations from './Recommendations';
import Setup from './Setup';

/** Routes under /databases. Owned by the dbm area. */
export default function DatabasesSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="queries" element={<Queries />} />
      <Route path="queries/:signature" element={<QueryDetail />} />
      <Route path="plans/:id" element={<PlanView />} />
      <Route path="activity" element={<Activity />} />
      <Route path="recommendations" element={<Recommendations />} />
      <Route path="monitors" element={<Monitors />} />
      <Route path="monitors/:id" element={<MonitorDetail />} />
      <Route path="instances" element={<Instances />} />
      <Route path="instances/:id" element={<InstanceDetail />} />
      <Route path="setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
