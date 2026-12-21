import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Explorer from './Explorer';
import Summary from './Summary';
import Volume from './Volume';

/** Routes under /metrics. Owned by the metrics area. */
export default function MetricsSection() {
  return (
    <Routes>
      <Route index element={<Explorer />} />
      <Route path="summary" element={<Summary />} />
      <Route path="volume" element={<Volume />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
