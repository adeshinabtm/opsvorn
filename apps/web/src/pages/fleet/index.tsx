import { Route, Routes } from 'react-router';
import { RequireRole } from '../../components/data';
import NotFound from '../NotFound';
import ConfigEditor from './ConfigEditor';
import Configs from './Configs';
import Inventory from './Inventory';
import Overview from './Overview';
import RolloutDetail from './RolloutDetail';
import Rollouts from './Rollouts';
import Rules from './Rules';
import Setup from './Setup';
import Upgrades from './Upgrades';

/** Routes under /fleet. Owned by the fleet team. */
export default function FleetSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="inventory" element={<Inventory />} />
      <Route path="configs" element={<Configs />} />
      <Route path="configs/new" element={<RequireRole role="responder" to="create fleet configurations"><ConfigEditor /></RequireRole>} />
      <Route path="configs/:id" element={<ConfigEditor />} />
      <Route path="rollouts" element={<Rollouts />} />
      <Route path="rollouts/:id" element={<RolloutDetail />} />
      <Route path="rules" element={<Rules />} />
      <Route path="upgrades" element={<Upgrades />} />
      <Route path="setup" element={<Setup />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
