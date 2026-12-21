import { Archive, Cable, ChartColumnStacked, Cloud, KeyRound, Radar, Rocket } from 'lucide-react';
import type { ReactNode } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router';
import { PageHeader, Tabs } from '../../components/data';
import { Badge, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import NotFound from '../NotFound';
import { useIngestKeys, useScrapeTargets, useTelemetrySources } from './api';
import CloudSection from './cloud';
import { GitBranch } from 'lucide-react';
import DevtoolsSection from './devtools';
import GetStarted from './GetStarted';
import IngestKeys from './IngestKeys';
import { isLive } from './parts';
import Retention from './Retention';
import ScrapeTargets from './ScrapeTargets';
import Usage from './Usage';

type Tab = '' | 'cloud' | 'devtools' | 'keys' | 'scrape' | 'usage' | 'retention';

const TABS: Array<{ value: Tab; label: string; icon: ReactNode }> = [
  { value: '', label: 'Get started', icon: <Rocket /> },
  { value: 'cloud', label: 'Cloud', icon: <Cloud /> },
  { value: 'devtools', label: 'Dev tools', icon: <GitBranch /> },
  { value: 'keys', label: 'Ingest keys', icon: <KeyRound /> },
  { value: 'scrape', label: 'Scrape targets', icon: <Radar /> },
  { value: 'usage', label: 'Usage', icon: <ChartColumnStacked /> },
  { value: 'retention', label: 'Retention', icon: <Archive /> },
];

function LiveSummary({ live, total }: { live: number; total: number }) {
  return (
    <Badge tone={live ? 'emerald' : 'slate'}>
      {live} of {total} {total === 1 ? 'source' : 'sources'} live
    </Badge>
  );
}

/** Routes under /data-sources. Owned by the data-sources area. */
export default function DataSourcesSection() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const keys = useIngestKeys(isAdmin);
  const targets = useScrapeTargets();
  const sources = useTelemetrySources().data ?? [];
  const segment = pathname.replace(/^\/data-sources\/?/, '').split('/')[0] ?? '';
  const current = TABS.find((t) => t.value === segment);
  const counts: Partial<Record<Tab, number | undefined>> = { keys: keys.data?.length, scrape: targets.data?.length };

  return (
    <>
      <PageHeader
        icon={<Cable />}
        title="Data sources"
        description="Collect metrics, logs, events and traces from cloud providers, applications and hosts."
        actions={<ButtonLink to="/agent" icon={<Rocket />} variant="primary">Set up Opsvorn Agent</ButtonLink>}
        meta={sources.length ? <LiveSummary live={sources.filter((s) => isLive(s.lastSeenAt)).length} total={sources.length} /> : undefined}
      />
      {current && (
        <Tabs
          className="mb-5"
          value={current.value}
          onChange={(v) => navigate(v ? `/data-sources/${v}` : '/data-sources')}
          tabs={TABS.map((t) => ({ ...t, count: counts[t.value] }))}
        />
      )}
      <Routes>
        <Route index element={<GetStarted />} />
        <Route path="cloud/*" element={<CloudSection />} />
        <Route path="devtools/*" element={<DevtoolsSection />} />
        <Route path="keys" element={<IngestKeys />} />
        <Route path="scrape" element={<ScrapeTargets />} />
        <Route path="usage" element={<Usage />} />
        <Route path="retention" element={<Retention />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </>
  );
}
