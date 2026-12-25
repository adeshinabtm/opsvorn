import { Gauge } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { useScores } from './api';
import { formatSec, GradeBadge, Meter, pct } from './common';
import { ChaosHeader } from './Experiments';

const tone = (v: number | null) => (v === null ? 'accent' : v >= 0.85 ? 'emerald' : v >= 0.6 ? 'amber' : 'rose');

export function ScorePage() {
  useDocumentTitle('Resilience score');
  const [days, setDays] = useState('90');
  const q = useScores(Number(days));
  return (
    <div>
      <ChaosHeader
        title="Chaos engineering"
        description="How each service holds up under failure, whether its alerts catch it, and whether paging reaches a human."
        actions={
          <SegmentedControl
            size="sm"
            value={days}
            onChange={setDays}
            options={[
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
              { value: '180', label: '180 days' },
            ]}
          />
        }
      />
      <Card className="mb-5 grid grid-cols-1 gap-4 p-4 text-xs text-zinc-400 md:grid-cols-3">
        <div>
          <div className="mb-1 text-[13px] font-medium text-zinc-200">Experiments held · 40%</div>
          Share of experiments whose steady state held while faults were injected. A guardrail breach or an incident counts as failed; runs stopped by hand or by the kill switch are inconclusive and don't count.
        </div>
        <div>
          <div className="mb-1 text-[13px] font-medium text-zinc-200">Detection coverage · 35%</div>
          Share of expected alerts that fired within their deadline (late counts half). Every miss is a blind spot a real outage would hit.
        </div>
        <div>
          <div className="mb-1 text-[13px] font-medium text-zinc-200">Paging readiness · 25%</div>
          Fire drills acknowledged within target score 1, late 0.6, never 0, minus 0.25 per unreachable responder and 0.1 per warning.
        </div>
      </Card>
      <QueryState query={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState
              icon={<Gauge />}
              title="No scores yet"
              description={`Run an experiment or a fire drill against a service in the last ${pluralize(Number(days), 'day')} and its resilience score appears here.`}
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-800">
              <Table>
                <THead>
                  <TH>Service</TH>
                  <TH>Experiments held</TH>
                  <TH>Detection coverage</TH>
                  <TH>Paging readiness</TH>
                  <TH>Median ack</TH>
                  <TH>Last exercised</TH>
                </THead>
                <tbody>
                  {rows.map((s) => (
                    <TR key={s.serviceId}>
                      <TD>
                        <div className="flex items-center gap-3">
                          <GradeBadge grade={s.grade} score={s.score} />
                          <Link to={`/services/${s.serviceId}`} className="text-[13px] font-medium text-zinc-100 hover:underline">
                            {s.serviceName}
                          </Link>
                        </div>
                      </TD>
                      <TD className="w-48">
                        <Metric value={s.experiments.rate} sub={s.experiments.runs ? `${s.experiments.held} held · ${s.experiments.failed} failed of ${s.experiments.runs}` : 'No runs'} />
                      </TD>
                      <TD className="w-48">
                        <Metric value={s.detection.coverage} sub={s.detection.expected ? `${s.detection.fired} of ${s.detection.expected} alert${s.detection.expected === 1 ? '' : 's'} fired${s.detection.late ? ` · ${s.detection.late} late` : ''}` : 'No expected alerts'} />
                      </TD>
                      <TD className="w-48">
                        <Metric value={s.drills.readiness} sub={s.drills.runs ? `${s.drills.acked} of ${s.drills.runs} drill${s.drills.runs === 1 ? '' : 's'} acknowledged` : 'No drills'} />
                      </TD>
                      <TD className="tabular text-xs text-zinc-300">{formatSec(s.drills.medianTtaSec)}</TD>
                      <TD className="text-xs text-zinc-400">{s.lastRunAt ? <RelativeTime value={s.lastRunAt} /> : '—'}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )
        }
      </QueryState>
    </div>
  );
}

function Metric({ value, sub }: { value: number | null; sub: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="tabular text-[13px] font-medium text-zinc-100">{pct(value)}</span>
        <span className="truncate text-[11px] text-zinc-500">{sub}</span>
      </div>
      <Meter value={value} tone={tone(value)} />
    </div>
  );
}
