import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import NotFound from '../NotFound';
import AppList from './List';
import AppViewer from './Viewer';

// The editor is the heaviest screen and only builders need it.
const Editor = lazy(() => import('./editor/Editor'));
const Templates = lazy(() => import('./Templates'));
const Approvals = lazy(() => import('./Approvals'));
const Runs = lazy(() => import('./Runs'));
const Analytics = lazy(() => import('./Analytics'));
const Connections = lazy(() => import('./Connections'));

/** Routes under /app-builder. Owned by the appbuilder area. */
export default function AppBuilderSection() {
  return (
    <Routes>
      <Route index element={<AppList />} />
      <Route path="templates" element={<Templates />} />
      <Route path="approvals" element={<Approvals />} />
      <Route path="runs" element={<Runs />} />
      <Route path="analytics" element={<Analytics />} />
      <Route path="connections" element={<Connections />} />
      <Route path="apps/:id" element={<AppViewer />} />
      <Route path="apps/:id/embed" element={<AppViewer embed />} />
      <Route path="apps/:id/edit" element={<Editor />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
