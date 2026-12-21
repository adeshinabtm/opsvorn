import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Inbox from './Inbox';
import IssuePage from './IssueDetail';
import { ReleaseComparePage, ReleaseDetailPage, ReleasesPage } from './Releases';
import ErrorSettings from './Settings';

export default function ErrorTracking() {
  return (
    <Routes>
      <Route index element={<Inbox />} />
      <Route path="issues/:ref" element={<IssuePage />} />
      <Route path="releases" element={<ReleasesPage />} />
      <Route path="releases/detail" element={<ReleaseDetailPage />} />
      <Route path="releases/compare" element={<ReleaseComparePage />} />
      <Route path="settings" element={<ErrorSettings />} />
      <Route path="settings/:section" element={<ErrorSettings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
