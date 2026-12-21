import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import InsightDetailPage from './Detail';
import InsightsFeed from './Feed';
import InsightRules from './Rules';

/** Routes under /insights. Owned by the insights area. */
export default function InsightsSection() {
  return (
    <Routes>
      <Route index element={<InsightsFeed />} />
      <Route path="rules" element={<InsightRules />} />
      <Route path=":id" element={<InsightDetailPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
