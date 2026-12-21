import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import ApiInventory from './ApiInventory';
import Attacks from './Attacks';
import Denylist from './Denylist';
import Findings from './Findings';
import Libraries from './Libraries';
import Overview from './Overview';
import Sboms from './Sboms';
import Scans from './Scans';
import Settings from './Settings';
import Signal from './Signal';
import Vulnerability from './Vulnerability';

/** Routes under /app-security. Owned by the appsec area. */
export default function AppSecurityPage() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="findings" element={<Findings />} />
      <Route path="libraries" element={<Libraries />} />
      <Route path="vulnerabilities/:id" element={<Vulnerability />} />
      <Route path="sboms" element={<Sboms />} />
      <Route path="api" element={<ApiInventory />} />
      <Route path="attacks" element={<Attacks />} />
      <Route path="attacks/:id" element={<Signal />} />
      <Route path="denylist" element={<Denylist />} />
      <Route path="scans" element={<Scans />} />
      <Route path="settings" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
