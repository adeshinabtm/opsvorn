import { FolderKanban, LayoutDashboard, Rocket } from 'lucide-react';
import type { ReactNode } from 'react';
import { Route, Routes, useNavigate, useParams } from 'react-router';
import { SegmentedControl } from '../../../../components/form';
import NotFound from '../../../NotFound';
import { GcpOverviewPage } from './Overview';
import { GcpProjects } from './Projects';
import { GcpSetup } from './Setup';

const BASE = '/data-sources/cloud/gcp';

type View = 'overview' | 'projects' | 'setup';

const VIEWS: Array<{ value: View; label: string; icon: ReactNode }> = [
  { value: 'overview', label: 'Overview', icon: <LayoutDashboard /> },
  { value: 'projects', label: 'Projects', icon: <FolderKanban /> },
  { value: 'setup', label: 'Set up', icon: <Rocket /> },
];

/** Google Cloud: what arrives from each project, the polled projects and the setup wizard. */
export default function GcpPage() {
  const rest = useParams()['*'] ?? '';
  const navigate = useNavigate();
  const first = rest.split('/')[0] ?? '';
  const view: View = VIEWS.some((v) => v.value === first) ? (first as View) : 'overview';
  return (
    <div className="flex flex-col gap-5">
      <div className="-mx-1 overflow-x-auto px-1 pb-0.5">
        <SegmentedControl value={view} onChange={(v) => navigate(v === 'overview' ? BASE : `${BASE}/${v}`)} options={VIEWS} />
      </div>
      <Routes>
        <Route index element={<GcpOverviewPage />} />
        <Route path="projects" element={<GcpProjects />} />
        <Route path="setup" element={<GcpSetup />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
}
