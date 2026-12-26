import { FilePen, MonitorCheck, ShieldBan, Siren, SquareTerminal } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { WORKLOAD_GROUPS, type WorkloadHost, type WorkloadOverview } from '@shared/workload';
import { EmptyState, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { SeverityBadge, SeverityDot, signalPath, techniqueName } from '../security/common';
import { useWorkloadOverview } from './api';
import { activityPath, GROUP_COLOR } from './common';

/** The agent reports every five minutes; one that missed two reports is no longer there. */
const SILENT_AFTER = 11 * 60_000;

export default function Overview() {
  useDocumentTitle('Workload protection');
  const range = useTimeRange('1d');
  const overview = useWorkloadOverview(range.from, range.to);
  return (
    <>
      <div className="mb-4 flex justify-end">
        <TimeRangePicker value={range} />
      </div>
      <QueryState query={overview}>{(o) => (o.hosts.length ? <Watched o={o} range={range} /> : <Nothing />)}</QueryState>
    </>
  );
}

function Nothing() {
  return (
    <Card>
      <EmptyState
        icon={<ShieldBan />}
        title="No machine reported anything in this time"
        description="The Opsvorn Agent tells you which programs start, which important files change, which ports open and which kernel modules load. It is one setting of the agent on Linux."
        action={
          <ButtonLink to="/workload-security/setup" variant="primary">
            Set it up
          </ButtonLink>
        }
      />
    </Card>
  );
}

const isSilent = (h: WorkloadHost, to: number) => h.reportedAt === null || to - h.reportedAt > SILENT_AFTER;

function Watched({ o, range }: { o: WorkloadOverview; range: TimeRangeState }) {
  const [params] = useSearchParams();
  const silent = o.hosts.filter((h) => isSilent(h, o.to)).length;
  const span = range.preset ? `t=${range.preset}` : `from=${range.from}&to=${range.to}`;
  const series = useMemo(
    () => WORKLOAD_GROUPS.filter((g) => o.events[g.id] > 0).map((g) => ({ key: g.id, label: g.label, color: GROUP_COLOR[g.id], points: o.series.points[g.id] })),
    [o],
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Open signals"
          value={formatNumber(o.openSignals)}
          sub={o.openSignals ? 'about these machines' : 'Nothing needs a look'}
          icon={<Siren />}
          tone={o.openSignals ? 'rose' : 'emerald'}
          to={`/security/signals?status=open,under_review&${span}`}
        />
        <Stat
          label="Machines"
          value={formatNumber(o.hosts.length)}
          sub={silent ? `${formatNumber(silent)} stopped reporting` : 'All of them report'}
          icon={<MonitorCheck />}
          tone={silent ? 'amber' : 'neutral'}
        />
        <Stat label="Programs started" value={formatNumber(o.events.programs)} sub="Repeats are counted once in ten minutes" icon={<SquareTerminal />} to={activityPath({ show: 'programs' }, params)} />
        <Stat label="File changes" value={formatNumber(o.events.files)} sub="Accounts, sign-in, start-up and system files" icon={<FilePen />} to={activityPath({ show: 'files' }, params)} />
      </div>

      <SectionCard title="Activity" description="What the machines reported" bodyClassName="p-4">
        <TimeseriesChart series={series} type="bars" stacked height={160} from={o.from} to={o.to} onZoom={range.setAbsolute} emptyLabel="Nothing happened in this time range" />
      </SectionCard>

      <SectionCard
        title="Open signals"
        description="Detection rules that fired for these machines, worst first"
        actions={
          <Link to="/security/rules?q=workload" className="text-xs text-accent-300 hover:underline">
            Detection rules
          </Link>
        }
      >
        {o.signals.length ? (
          <ul className="divide-y divide-zinc-800/60">
            {o.signals.slice(0, 8).map((s) => (
              <li key={s.id}>
                <Link to={signalPath(s.id)} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-zinc-800/40">
                  <SeverityDot severity={s.severity} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-zinc-100">{s.title}</span>
                    <span className="block truncate text-xs text-zinc-500">
                      {s.host}
                      {s.technique && ` · ${techniqueName(s.technique)}`}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-zinc-500">
                    <RelativeTime value={new Date(s.lastSeen).toISOString()} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState compact icon={<Siren />} title="No open signals" description="The rules look at every event as it arrives." />
        )}
      </SectionCard>

      <SectionCard title="Machines" description={pluralize(o.hosts.length, 'machine')}>
        <Hosts o={o} params={params} />
      </SectionCard>
    </div>
  );
}

function Hosts({ o, params }: { o: WorkloadOverview; params: URLSearchParams }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Machine</TH>
        <TH>Status</TH>
        <TH className="text-right" priority={2}>
          Programs
        </TH>
        <TH className="text-right" priority={2}>
          File changes
        </TH>
        <TH className="text-right" priority={3}>
          Ports
        </TH>
        <TH className="text-right" priority={3}>
          Modules
        </TH>
        <TH>Signals</TH>
      </THead>
      <tbody>
        {o.hosts.map((h) => (
          <TR key={h.host} onClick={() => void navigate(activityPath({ host: h.host }, params))}>
            <TD>
              <div className="font-medium text-zinc-100">{h.host}</div>
              <div className="text-xs text-zinc-500">
                {h.reportedAt === null ? 'Not reported in this time' : `${pluralize(h.running, 'program')} running · ${pluralize(h.files, 'file')} watched`}
              </div>
            </TD>
            <TD>
              <HostStatus host={h} to={o.to} />
            </TD>
            <TD className="text-right tabular-nums" priority={2}>
              {formatNumber(h.events.programs)}
            </TD>
            <TD className="text-right tabular-nums" priority={2}>
              {formatNumber(h.events.files)}
            </TD>
            <TD className="text-right tabular-nums" priority={3}>
              {formatNumber(h.events.network)}
            </TD>
            <TD className="text-right tabular-nums" priority={3}>
              {formatNumber(h.events.kernel)}
            </TD>
            <TD>{h.severity ? <SignalCount host={h} severity={h.severity} /> : <span className="text-zinc-500">None</span>}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

const SignalCount = ({ host, severity }: { host: WorkloadHost; severity: NonNullable<WorkloadHost['severity']> }) => (
  <span className="flex items-center gap-2">
    <SeverityBadge severity={severity} />
    <span className="text-zinc-400 tabular-nums">{formatNumber(host.signals)}</span>
  </span>
);

function HostStatus({ host, to }: { host: WorkloadHost; to: number }) {
  if (isSilent(host, to)) {
    return (
      <div>
        <Badge tone="amber">Silent</Badge>
        {host.reportedAt !== null && (
          <div className="mt-1 text-xs text-zinc-500">
            since <RelativeTime value={new Date(host.reportedAt).toISOString()} />
          </div>
        )}
      </div>
    );
  }
  const limits = [
    host.rights === 'own' && 'Sees only the programs of its own user',
    host.method === 'proc' && 'May miss programs that run for less than a tenth of a second',
    host.missed > 0 && `${formatNumber(host.missed)} missed`,
  ].filter(Boolean);
  return (
    <div>
      <Badge tone={host.rights === 'own' ? 'amber' : 'emerald'}>{host.rights === 'own' ? 'Sees a part' : 'Watching'}</Badge>
      {limits.length > 0 && <div className="mt-1 max-w-72 text-xs text-zinc-500">{limits.join(' · ')}</div>}
    </div>
  );
}
