import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import DevicePage from './DevicePage';
import DevicesPage from './Devices';
import Flows from './Flows';
import NetworkMap from './NetworkMap';
import Overview from './Overview';
import PathPage from './PathPage';
import PathsPage from './Paths';
import NetworkSettingsPage from './Settings';
import TrapsPage from './Traps';

/** Network monitoring: flows, the traffic map, SNMP devices and traps, path tests and settings. */
export default function NetworkPage() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="flows" element={<Flows />} />
      <Route path="map" element={<NetworkMap />} />
      <Route path="devices" element={<DevicesPage />} />
      <Route path="devices/:id" element={<DevicePage />} />
      <Route path="traps" element={<TrapsPage />} />
      <Route path="paths" element={<PathsPage />} />
      <Route path="paths/:id" element={<PathPage />} />
      <Route path="settings" element={<NetworkSettingsPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
