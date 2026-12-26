import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import MonitorForm from '../monitors/MonitorForm';
import TestDetail from '../synthetics/TestDetail';
import Tests from '../synthetics/Tests';

export default function MobileTestsPage() {
  return (
    <Routes>
      <Route index element={<Tests mobileOnly />} />
      <Route path="new" element={<MonitorForm mobileArea />} />
      <Route path=":id" element={<TestDetail mobileArea />} />
      <Route path=":id/edit" element={<MonitorForm mobileArea />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
