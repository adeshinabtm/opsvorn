import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import FollowUps from './FollowUps';
import IncidentPage from './IncidentPage';
import IncidentList from './List';

// Charts and admin screens are visited rarely: keep them out of the list's chunk.
const Analytics = lazy(() => import('./Analytics'));
const Settings = lazy(() => import('./Settings'));

/** Routes under /incidents. Owned by the incidents area. */
export default function IncidentsSection() {
  return (
    <Routes>
      <Route index element={<IncidentList />} />
      <Route path="follow-ups" element={<FollowUps />} />
      <Route path="analytics" element={<Analytics />} />
      <Route path="settings" element={<Settings />} />
      <Route path=":ref" element={<IncidentPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
