import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Attribution from './Attribution';
import Budgets from './Budgets';
import MetricDetail from './MetricDetail';
import Metrics from './Metrics';
import Overview from './Overview';
import Prices from './Prices';
import Settings from './Settings';

/** Routes under /usage. Owned by the metering area. */
export default function UsageSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="attribution" element={<Attribution />} />
      <Route path="metrics" element={<Metrics />} />
      <Route path="metrics/detail" element={<MetricDetail />} />
      <Route path="budgets" element={<Budgets />} />
      <Route path="prices" element={<Prices />} />
      <Route path="settings" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
