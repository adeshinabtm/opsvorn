import { ListChecks } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useRuns } from './api';
import { EnvBadge, formatSec, HALT_LABELS, PhaseBarMini, RunStatusBadge, VerdictBadge } from './common';
import { FindingCount } from './ExperimentDetail';
import { ChaosHeader } from './Experiments';

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'completed', label: 'Completed' },
  { value: 'halted', label: 'Halted' },
  { value: 'failed', label: 'Errored' },
] as const;

export function RunsPage() {
  useDocumentTitle('Chaos runs');
  const navigate = useNavigate();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['value']>('');
  const q = useRuns(filter === 'live' ? { live: true, limit: 200 } : { status: filter || undefined, limit: 200 });
  return (
    <div>
      <ChaosHeader title="Chaos engineering" description="Every experiment run, newest first, with what it found." />
      <div className="mb-4 flex items-center gap-3">
        <SegmentedControl size="sm" options={FILTERS.map((f) => ({ value: f.value, label: f.label }))} value={filter} onChange={setFilter} />
      </div>
      <QueryState query={q}>
        {(runs) =>
          runs.length === 0 ? (
            <EmptyState icon={<ListChecks />} title="No runs" description={filter ? 'Nothing matches this filter.' : 'Run an experiment and its results show up here.'} />
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-800">
              <Table>
                <THead>
                  <TH>Experiment</TH>
                  <TH>Status</TH>
                  <TH>Result</TH>
                  <TH>Findings</TH>
                  <TH>Detections</TH>
                  <TH>Started</TH>
                  <TH>Duration</TH>
                </THead>
                <tbody>
                  {runs.map((r) => {
                    const fired = r.detections.filter((d) => d.status === 'fired').length;
                    const live = r.status === 'queued' || r.status === 'running';
                    return (
                      <TR key={r.id} onClick={() => navigate(`/chaos/runs/${r.id}`)}>
                        <TD>
                          <div className="flex items-center gap-2">
                            <span className="text-[13px] font-medium text-zinc-100">{r.name}</span>
                            <EnvBadge env={r.environment} />
                          </div>
                          <div className="text-[11px] text-zinc-500">
                            {r.trigger === 'schedule' ? 'Scheduled' : r.trigger === 'gameday' ? 'Game day' : 'Manual'} · v{r.experimentVersion}
                            {r.haltedBy && ` · ${HALT_LABELS[r.haltedBy] ?? r.haltedBy}`}
                          </div>
                        </TD>
                        <TD>{live ? <PhaseBarMini phase={r.phase} /> : <RunStatusBadge status={r.status} />}</TD>
                        <TD>
                          <VerdictBadge verdict={r.verdict} short />
                        </TD>
                        <TD>
                          <FindingCount findings={r.findings} />
                        </TD>
                        <TD>
                          {r.detections.length ? (
                            <Badge tone={fired === r.detections.length ? 'emerald' : r.detections.some((d) => d.status === 'missed') ? 'rose' : 'neutral'}>
                              {fired}/{r.detections.length} fired
                            </Badge>
                          ) : (
                            <span className="text-xs text-zinc-600">—</span>
                          )}
                        </TD>
                        <TD>
                          <RelativeTime value={r.startedAt ?? r.createdAt} className="text-xs text-zinc-400" />
                        </TD>
                        <TD className="tabular text-xs text-zinc-400">
                          {r.startedAt ? formatSec(((r.endedAt ? Date.parse(r.endedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000) : '—'}
                        </TD>
                      </TR>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          )
        }
      </QueryState>
    </div>
  );
}
