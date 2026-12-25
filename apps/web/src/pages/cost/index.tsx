import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Allocation from './Allocation';
import Anomalies, { AnomalyDetail } from './Anomalies';
import Budgets, { BudgetDetail } from './Budgets';
import Explorer from './Explorer';
import BillingData from './Imports';
import Overview from './Overview';
import Recommendations from './Recommendations';
import CostSettingsPage from './Settings';
import UnitEconomics from './Unit';
import ObservabilityCost from './Opsvorn';

/** Routes under /cost. Owned by the cost area. */
export default function CostSection() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="explorer" element={<Explorer />} />
      <Route path="allocation" element={<Allocation />} />
      <Route path="budgets" element={<Budgets />} />
      <Route path="budgets/:id" element={<BudgetDetail />} />
      <Route path="anomalies" element={<Anomalies />} />
      <Route path="anomalies/:id" element={<AnomalyDetail />} />
      <Route path="unit" element={<UnitEconomics />} />
      <Route path="observability" element={<ObservabilityCost />} />
      <Route path="imports" element={<BillingData />} />
      <Route path="recommendations" element={<Recommendations />} />
      <Route path="settings" element={<CostSettingsPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
