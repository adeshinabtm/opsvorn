import { BookOpen, FileCode, FileDown, GitBranch, Import, KeyRound, LayoutDashboard, ListChecks, Plus, ScanSearch, Boxes, PencilLine } from 'lucide-react';
import { PageHeader, Tabs } from '../../components/data';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useGitopsOverview } from './api';
import { DriftTab } from './Drift';
import { EditorTab } from './Editor';
import { ExportTab } from './Export';
import { ImportTab } from './Import';
import { OverviewTab } from './Overview';
import { useGoToTab, useParam } from './parts';
import { PlansTab } from './Plans';
import { ReferenceTab } from './Reference';
import { ResourcesTab } from './Resources';
import { SecretsTab } from './Secrets';
import { SourcesTab } from './Sources';

const TABS = ['overview', 'sources', 'plans', 'drift', 'resources', 'editor', 'import', 'export', 'secrets', 'reference'] as const;
type Tab = (typeof TABS)[number];

export default function ConfigAsCodePage() {
  useDocumentTitle('Configuration as code');
  const isAdmin = useCan('admin');
  const [param] = useParam('tab', 'overview');
  const goTo = useGoToTab();
  const overview = useGitopsOverview();
  const tab: Tab = (TABS as readonly string[]).includes(param) && (param !== 'secrets' || isAdmin) ? (param as Tab) : 'overview';
  const o = overview.data;
  const drifted = o ? o.drift.drifted + o.drift.missing : 0;

  return (
    <>
      <PageHeader
        icon={<FileCode />}
        title="Configuration as code"
        description="Keep monitors, on-call, SLOs, status pages and dashboards in Git as YAML. Review changes as plans, apply them from CI or a synced repository, and catch edits made outside code."
        className="mb-4"
        actions={
          <>
            <Button size="sm" variant="secondary" icon={<PencilLine />} onClick={() => goTo('editor')}>
              Editor
            </Button>
            {isAdmin && (
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => goTo('sources', { new: '1' })}>
                Connect a repository
              </Button>
            )}
          </>
        }
      />
      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={(v) => goTo(v)}
        tabs={[
          { value: 'overview', label: 'Overview', icon: <LayoutDashboard /> },
          { value: 'sources', label: 'Sources', icon: <GitBranch />, count: o?.sources.length || null },
          { value: 'plans', label: 'Plans', icon: <ListChecks />, count: o?.pendingPlans.length || null },
          { value: 'drift', label: 'Drift', icon: <ScanSearch />, count: drifted || null },
          { value: 'resources', label: 'Resources', icon: <Boxes /> },
          { value: 'editor', label: 'Editor', icon: <PencilLine /> },
          { value: 'import', label: 'Import', icon: <Import /> },
          { value: 'export', label: 'Export', icon: <FileDown /> },
          ...(isAdmin ? [{ value: 'secrets' as const, label: 'Secrets', icon: <KeyRound /> }] : []),
          { value: 'reference', label: 'Reference', icon: <BookOpen /> },
        ]}
      />
      {tab === 'overview' && <OverviewTab />}
      {tab === 'sources' && <SourcesTab />}
      {tab === 'plans' && <PlansTab />}
      {tab === 'drift' && <DriftTab />}
      {tab === 'resources' && <ResourcesTab />}
      {tab === 'editor' && <EditorTab />}
      {tab === 'import' && <ImportTab />}
      {tab === 'export' && <ExportTab />}
      {tab === 'secrets' && <SecretsTab />}
      {tab === 'reference' && <ReferenceTab />}
    </>
  );
}
