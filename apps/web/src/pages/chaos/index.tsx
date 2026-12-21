import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import { ExperimentBuilder } from './Builder';
import { DrillDetail, DrillList, DrillRunPage } from './Drills';
import { ExperimentDetail } from './ExperimentDetail';
import { ExperimentList } from './Experiments';
import { FaultsPage } from './Faults';
import { GamedayDetail, GamedayList } from './Gamedays';
import { RunDetail } from './RunDetail';
import { RunsPage } from './Runs';
import { ScorePage } from './Score';
import { SetupPage } from './Setup';

/** Routes under /chaos. Owned by the chaos area. */
export default function ChaosSection() {
  return (
    <Routes>
      <Route index element={<ExperimentList />} />
      <Route path="experiments/new" element={<ExperimentBuilder />} />
      <Route path="experiments/:id/edit" element={<ExperimentBuilder />} />
      <Route path="experiments/:id" element={<ExperimentDetail />} />
      <Route path="runs" element={<RunsPage />} />
      <Route path="runs/:id" element={<RunDetail />} />
      <Route path="drills" element={<DrillList />} />
      <Route path="drills/:id" element={<DrillDetail />} />
      <Route path="drill-runs/:id" element={<DrillRunPage />} />
      <Route path="gamedays" element={<GamedayList />} />
      <Route path="gamedays/:id" element={<GamedayDetail />} />
      <Route path="score" element={<ScorePage />} />
      <Route path="faults" element={<FaultsPage />} />
      <Route path="setup" element={<SetupPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
