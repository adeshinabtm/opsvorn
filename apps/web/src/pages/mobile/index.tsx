import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Apps from './Apps';
import Crashes from './Crashes';
import IssueDetail from './IssueDetail';
import Monitors from './Monitors';
import Overview from './Overview';
import Releases from './Releases';
import Setup from './Setup';
import Symbols from './Symbols';
import Vitals from './Vitals';

/** Routes under /mobile. Owned by the mobile area. */
export default function MobileSection() {
  return (
    <Routes>
      <Route index element={<Apps />} />
      <Route path="symbols" element={<Symbols />} />
      <Route path=":appId" element={<Overview />} />
      <Route path=":appId/crashes" element={<Crashes />} />
      <Route path=":appId/crashes/:issueId" element={<IssueDetail />} />
      <Route path=":appId/vitals" element={<Vitals />} />
      <Route path=":appId/releases" element={<Releases />} />
      <Route path=":appId/monitors" element={<Monitors />} />
      <Route path=":appId/setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
