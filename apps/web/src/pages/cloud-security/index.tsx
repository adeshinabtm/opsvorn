import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import AttackPaths from './AttackPaths';
import Compliance, { ComplianceDetail } from './Compliance';
import FindingDetail from './FindingDetail';
import Findings from './Findings';
import IacScans, { IacScanView } from './IacScans';
import Identity from './Identity';
import Inventory from './Inventory';
import Overview from './Overview';
import ResourceDetail from './ResourceDetail';
import Rules, { RuleEditor, RuleView } from './Rules';
import Settings from './Settings';

/** Routes under /cloud-security. */
export default function CloudSecurity() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="findings" element={<Findings />} />
      <Route path="findings/:id" element={<FindingDetail />} />
      <Route path="inventory" element={<Inventory />} />
      <Route path="inventory/:id" element={<ResourceDetail />} />
      <Route path="identity" element={<Identity />} />
      <Route path="compliance" element={<Compliance />} />
      <Route path="compliance/:fw" element={<ComplianceDetail />} />
      <Route path="attack-paths" element={<AttackPaths />} />
      <Route path="iac" element={<IacScans />} />
      <Route path="iac/:id" element={<IacScanView />} />
      <Route path="rules" element={<Rules />} />
      <Route path="rules/new" element={<RequireRole role="responder" to="create or edit custom rules"><RuleEditor /></RequireRole>} />
      <Route path="rules/:ruleId" element={<RuleView />} />
      <Route path="rules/:ruleId/edit" element={<RequireRole role="responder" to="create or edit custom rules"><RuleEditor /></RequireRole>} />
      <Route path="settings" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
