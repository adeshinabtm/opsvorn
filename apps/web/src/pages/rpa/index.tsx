import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import Approvals from './Approvals';
import BotDetail from './bot/BotDetail';
import Bots from './Bots';
import DatasetDetail from './DatasetDetail';
import Datasets from './Datasets';
import Overview from './Overview';
import QueueDetail from './QueueDetail';
import Queues from './Queues';
import RunDetail from './RunDetail';
import Runs from './Runs';
import Templates from './Templates';
import Vault from './Vault';

/** Robotic process automation: bots, runs, approvals, work queues, datasets and the vault. */
export default function RpaPage() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="bots" element={<Bots />} />
      <Route path="bots/:id" element={<BotDetail />} />
      <Route path="runs" element={<Runs />} />
      <Route path="runs/:id" element={<RunDetail />} />
      <Route path="approvals" element={<Approvals />} />
      <Route path="queues" element={<Queues />} />
      <Route path="queues/:id" element={<QueueDetail />} />
      <Route path="datasets" element={<Datasets />} />
      <Route path="datasets/:id" element={<DatasetDetail />} />
      <Route path="vault" element={<Vault />} />
      <Route path="templates" element={<Templates />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
