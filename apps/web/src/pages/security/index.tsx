import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import EntitiesPage from './Entities';
import EntityDetailPage from './EntityDetail';
import IntelPage from './Intel';
import IntelListPage from './IntelList';
import MitrePage from './Mitre';
import SecurityOverview from './Overview';
import PacksPage from './Packs';
import RuleEditorPage from './RuleEditor';
import RulesPage from './Rules';
import SecuritySettingsPage from './Settings';
import SignalDetailPage from './SignalDetail';
import SignalsPage from './Signals';

/** Routes under /security (Cloud SIEM). Owned by the siem area. */
export default function SecuritySection() {
  return (
    <Routes>
      <Route index element={<SecurityOverview />} />
      <Route path="signals" element={<SignalsPage />} />
      <Route path="signals/:id" element={<SignalDetailPage />} />
      <Route path="rules" element={<RulesPage />} />
      <Route path="rules/new" element={<RuleEditorPage />} />
      <Route path="rules/:id" element={<RuleEditorPage />} />
      <Route path="mitre" element={<MitrePage />} />
      <Route path="entities" element={<EntitiesPage />} />
      <Route path="entities/:type" element={<EntityDetailPage />} />
      <Route path="entities/:type/:value" element={<EntityDetailPage />} />
      <Route path="intel" element={<IntelPage />} />
      <Route path="intel/:id" element={<IntelListPage />} />
      <Route path="packs" element={<PacksPage />} />
      <Route path="settings" element={<SecuritySettingsPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
