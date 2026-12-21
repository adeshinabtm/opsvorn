import { HardDrive } from 'lucide-react';
import { PageHeader, RequireRole } from '../../components/data';
import { useDocumentTitle } from '../../lib/hooks';
import { SystemPanel } from '../settings/General';

export default function AdminPage() {
  useDocumentTitle('System health');
  return (
    <RequireRole role="admin" to="view workspace system health">
      <PageHeader title="System health" icon={<HardDrive />} description="Check the scheduler, background jobs and notification queue for this workspace." />
      <SystemPanel />
    </RequireRole>
  );
}
