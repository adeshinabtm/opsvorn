import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import ConnectionsPage from './Connections';
import MetricsPage from './Metrics';
import PolicyPage from './Policy';
import SessionPage from './SessionPage';
import SessionsPage from './Sessions';

/** Routes under /autofix. Owned by the autofix area. */
export default function AutofixArea() {
  return (
    <Routes>
      <Route index element={<SessionsPage />} />
      <Route path="sessions/:id" element={<SessionPage />} />
      <Route path="metrics" element={<MetricsPage />} />
      <Route path="policy" element={<PolicyPage />} />
      <Route path="connections" element={<ConnectionsPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
