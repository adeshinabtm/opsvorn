import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import DatasetDetail from './DatasetDetail';
import Datasets from './Datasets';
import Issues from './Issues';
import JobDetail from './JobDetail';
import Jobs from './Jobs';
import Lineage from './Lineage';
import Monitors from './Monitors';
import Overview from './Overview';
import RunDetail from './RunDetail';
import Setup from './Setup';
import { ConnectionDetail, Connections } from './Warehouses';

/** Routes under /data-observability. Owned by the dataobs area. */
export default function DataObservabilitySection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="jobs" element={<Jobs />} />
      <Route path="jobs/:id" element={<JobDetail />} />
      <Route path="runs/:id" element={<RunDetail />} />
      <Route path="datasets" element={<Datasets />} />
      <Route path="datasets/:id" element={<DatasetDetail />} />
      <Route path="lineage" element={<Lineage />} />
      <Route path="monitors" element={<Monitors />} />
      <Route path="issues" element={<Issues />} />
      <Route path="warehouses" element={<Connections />} />
      <Route path="warehouses/:id" element={<ConnectionDetail />} />
      <Route path="setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
