import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import CaseBoard from './Board';
import CasePage from './CasePage';
import CaseList from './List';

// Charts and admin screens are visited rarely: keep them out of the list's chunk.
const Analytics = lazy(() => import('./Analytics'));
const Settings = lazy(() => import('./Settings'));

/** Routes under /cases. Owned by the cases area. */
export default function CasesSection() {
  return (
    <Routes>
      <Route index element={<CaseList />} />
      <Route path="board" element={<CaseBoard />} />
      <Route path="analytics" element={<Analytics />} />
      <Route path="settings/*" element={<Settings />} />
      <Route path=":ref" element={<CasePage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
