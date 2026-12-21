import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import { DetailPage } from './Detail';
import { DeveloperPage } from './Developer';
import { InstalledPage } from './Installed';
import { MarketplacePage } from './Marketplace';
import { SettingsPage } from './Settings';

/** Routes under /plugins. Owned by the plugins area. */
export default function PluginsSection() {
  return (
    <Routes>
      <Route index element={<InstalledPage />} />
      <Route path="marketplace" element={<MarketplacePage />} />
      <Route path="developer" element={<DeveloperPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path=":id" element={<DetailPage />} />
      <Route path=":id/:tab" element={<DetailPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
