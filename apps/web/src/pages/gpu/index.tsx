import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import Overview from './Overview';

const Fleet = lazy(() => import('./Fleet'));
const Device = lazy(() => import('./Device'));
const Serving = lazy(() => import('./Serving'));
const Jobs = lazy(() => import('./Jobs'));
const Cost = lazy(() => import('./Cost'));
const Settings = lazy(() => import('./Settings'));
const NotFound = lazy(() => import('../NotFound'));

export default function GpuPage() {
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="fleet" element={<Fleet />} />
      <Route path="devices/*" element={<Device />} />
      <Route path="serving" element={<Serving />} />
      <Route path="jobs" element={<Jobs />} />
      <Route path="cost" element={<Cost />} />
      <Route path="settings" element={<Settings />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
