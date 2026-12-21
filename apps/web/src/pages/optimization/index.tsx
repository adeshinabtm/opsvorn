import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Changes from './Changes';
import DataPage from './Data';
import Nodes from './Nodes';
import Overview from './Overview';
import Policies from './Policies';
import OptimizationSettings from './Settings';
import WorkloadDetailPage from './WorkloadDetail';
import Workloads from './Workloads';

/** Routes under /optimization. Owned by the rightsizing area. */
export default function OptimizationSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="workloads" element={<Workloads />} />
      <Route path="workloads/:id" element={<WorkloadDetailPage />} />
      <Route path="nodes" element={<Nodes />} />
      <Route path="changes" element={<Changes />} />
      <Route path="policies" element={<Policies />} />
      <Route path="data" element={<DataPage />} />
      <Route path="settings" element={<OptimizationSettings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
