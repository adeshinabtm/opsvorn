import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import BatchDetail from './BatchDetail';
import Batches from './Batches';
import Coverage from './Coverage';
import RunDetail from './RunDetail';
import Suites from './Suites';
import TestDetail from './TestDetail';
import Tests from './Tests';
import Variables from './Variables';

/** Synthetics: tests, runs, CI batches, suites, global variables and RUM coverage, under /synthetics. */
export default function SyntheticsPage() {
  return (
    <Routes>
      <Route index element={<Tests />} />
      <Route path="tests/:id" element={<TestDetail />} />
      <Route path="runs/:id" element={<RunDetail />} />
      <Route path="ci" element={<Batches />} />
      <Route path="ci/:id" element={<BatchDetail />} />
      <Route path="suites" element={<Suites />} />
      <Route path="variables" element={<Variables />} />
      <Route path="coverage" element={<Coverage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
