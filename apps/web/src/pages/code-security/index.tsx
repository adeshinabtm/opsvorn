import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import FindingDetail from './FindingDetail';
import Findings from './Findings';
import Overview from './Overview';
import RepoDetail from './RepoDetail';
import Repos from './Repos';
import Rules from './Rules';
import Sarif from './Sarif';
import ScanDetail from './ScanDetail';
import Secrets from './Secrets';
import Settings from './Settings';
import Setup from './Setup';

/** Routes under /code-security. Owned by the codesec area. */
export default function CodeSecuritySection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="findings" element={<Findings />} />
      <Route path="findings/:id" element={<FindingDetail />} />
      <Route path="repos" element={<Repos />} />
      <Route path="repos/:id" element={<RepoDetail />} />
      <Route path="scans/:id" element={<ScanDetail />} />
      <Route path="secrets" element={<Secrets />} />
      <Route path="rules" element={<Rules />} />
      <Route path="sarif" element={<Sarif />} />
      <Route path="setup" element={<Setup />} />
      <Route path="settings" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
