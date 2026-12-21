import { BookOpen, Database, HardDrive, Percent, Plus, SlidersHorizontal, Sigma, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { PageHeader, Stat, Tabs } from '../../../components/data';
import { TimeRangePicker, useTimeRange } from '../../../components/timerange';
import { Button } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { formatBytes } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { ApmNav, formatRps, useParam } from '../util';
import { useSamplingOverview, useSamplingRules } from './api';
import { HowTab } from './HowTab';
import { formatRate } from './parts';
import { RuleEditor, type EditorState } from './RuleEditor';
import { RulesTab } from './RulesTab';
import { ServicesTab } from './ServicesTab';

type Tab = 'services' | 'rules' | 'how';

/** /apm/ingestion: what each traced service sends and keeps, and the sampling rules that decide it. */
export default function IngestionControl() {
  useDocumentTitle('APM · Ingestion control');
  const range = useTimeRange('1h');
  const isAdmin = useCan('admin');
  const [tabParam, setTab] = useParam('tab', 'services');
  const tab: Tab = tabParam === 'rules' || tabParam === 'how' ? tabParam : 'services';
  const [editor, setEditor] = useState<EditorState | null>(null);

  const overview = useSamplingOverview({ from: range.from, to: range.to });
  const rules = useSamplingRules();
  const ruleNumbers = useMemo(() => new Map((rules.data ?? []).map((r, i) => [r.id, i + 1])), [rules.data]);
  const services = useMemo(() => [...new Set((overview.data?.rows ?? []).map((r) => r.service))].sort(), [overview.data]);

  const totals = overview.data?.totals;
  const effective = totals && totals.estimatedSpansPerSec > 0 ? totals.keptSpansPerSec / totals.estimatedSpansPerSec : null;
  const dropped = totals ? Math.max(0, totals.ingestedSpansPerSec - totals.keptSpansPerSec) : 0;

  return (
    <>
      <PageHeader
        title="Ingestion control"
        description="How many spans each traced service sends and Opsvorn keeps, and the sampling rules that decide it. Counts in APM stay accurate at any rate: each kept span is weighted by the traffic it stands for."
        actions={
          <>
            <TimeRangePicker value={range} />
            {isAdmin && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditor({})}>
                New rule
              </Button>
            )}
          </>
        }
      />
      <ApmNav />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Ingested spans"
          value={totals ? formatRps(totals.ingestedSpansPerSec) : '—'}
          sub={totals ? (dropped > totals.ingestedSpansPerSec * 0.005 ? `${formatRps(totals.keptSpansPerSec)} stored` : 'all stored') : undefined}
          icon={<Database />}
        />
        <Stat
          label="Estimated before sampling"
          value={totals ? formatRps(totals.estimatedSpansPerSec) : '—'}
          sub="spans emitted"
          icon={<Sigma />}
        />
        <Stat
          label="Effective rate"
          value={effective === null ? '—' : formatRate(effective)}
          sub={effective === null ? 'no traces yet' : 'of spans kept'}
          icon={<Percent />}
          tone={effective !== null && effective < 0.999 ? 'accent' : undefined}
        />
        <Stat
          label="Ingested volume"
          value={totals ? `${formatBytes(totals.bytesPerDay)}/day` : '—'}
          sub="at the time range's rate"
          icon={<HardDrive />}
        />
      </div>
      <Tabs<Tab>
        className="mb-4"
        value={tab}
        onChange={(v) => setTab(v)}
        tabs={[
          { value: 'services', label: 'Services', count: overview.data?.rows.length ?? null, icon: <Waypoints /> },
          { value: 'rules', label: 'Sampling rules', count: rules.data?.length ?? null, icon: <SlidersHorizontal /> },
          { value: 'how', label: 'How sampling works', icon: <BookOpen /> },
        ]}
      />
      {tab === 'services' ? (
        <ServicesTab query={overview} rules={rules.data ?? []} ruleNumbers={ruleNumbers} isAdmin={isAdmin} onEdit={setEditor} />
      ) : tab === 'rules' ? (
        <RulesTab rules={rules} overview={overview.data} ruleNumbers={ruleNumbers} isAdmin={isAdmin} onEdit={setEditor} />
      ) : (
        <HowTab />
      )}
      <RuleEditor state={editor} onClose={() => setEditor(null)} ruleNumbers={ruleNumbers} services={services} />
    </>
  );
}
