import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { ArrowUpRight, BookOpen, ChartLine, Cloud, Cpu, LayoutDashboard, Milestone, ScrollText, Waypoints } from 'lucide-react';
import { agentDashboard } from '@shared/dashboards';
import type { HostStatus } from '@shared/infrastructure';
import { PageHeader, QueryState, RelativeTime } from '../../components/data';
import { Badge, Button, ButtonLink, Card, CardBody, CardHeader } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { dashboardsApi, dashboardKeys } from '../dashboards/api';
import { HOST_STATUS_META } from '../infrastructure/parts';
import { newMonitorLink } from '../monitors/query/model';
import { AgentReceivers, ApplicationTelemetry, ConnectHost } from './Connect';

interface ConnectedHost {
  name: string;
  version?: string;
  provider?: string;
  region?: string;
  env?: string;
  service?: string;
  lastReportAt: string | null;
  status: HostStatus;
}

const clouds = [
  { name: 'AWS', to: '/data-sources/cloud/aws', text: 'CloudWatch metrics and logs, CloudTrail, account events' },
  { name: 'Azure', to: '/data-sources/cloud/azure', text: 'Azure Monitor metrics, resource and activity logs' },
  { name: 'Google Cloud', to: '/data-sources/cloud/gcp', text: 'Cloud Monitoring metrics and Cloud Logging' },
];

const providers: Record<string, string> = { aws: 'AWS', azure: 'Azure', gcp: 'Google Cloud' };

const signals = [
  { name: 'Metrics', path: '/metrics', icon: ChartLine, link: newMonitorLink('metric', [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{opsvorn_agent:true} by {host}' }]) },
  { name: 'Logs', path: '/logs', icon: ScrollText, link: newMonitorLink('log', [{ name: 'a', source: 'logs', query: 'status:error', measure: { agg: 'count' } }]) },
  { name: 'Events', path: '/events', icon: Milestone, link: newMonitorLink('event', [{ name: 'a', source: 'events', query: 'alert_type:error', measure: { agg: 'count' } }]) },
  { name: 'Traces', path: '/apm/traces', icon: Waypoints, link: newMonitorLink('apm', [{ name: 'a', source: 'spans', query: '', measure: { agg: 'p95', field: '@duration' } }]) },
];

export default function AgentPage() {
  useDocumentTitle('Opsvorn Agent');
  const responder = useCan('responder');
  const navigate = useNavigate();
  const hosts = useQuery({ queryKey: ['agent-hosts'], queryFn: () => http.get<ConnectedHost[]>('/agent/hosts'), refetchInterval: 5000 });
  const dashboard = useAction(() => dashboardsApi.create(agentDashboard.build()), {
    invalidate: [dashboardKeys.list], onSuccess: (d) => navigate(`/dashboards/${d.id}`),
  });
  return (
    <>
      <PageHeader title="Opsvorn Agent" icon={<Cpu />} description="Collects metrics and logs from your machines, and forwards traces, metrics, logs and events of the applications on them."
        actions={<ButtonLink to="/docs/agent" icon={<BookOpen />}>Agent guide</ButtonLink>} />
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <ConnectHost hosts={hosts.data?.map((h) => h.name)} />
          <ApplicationTelemetry />
          <AgentReceivers />
        </div>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Reporting hosts" description="The latest 100. Stale after 3 minutes without a report; down after 30 minutes." />
            <CardBody>
              <QueryState query={hosts}>{(list) => list.length ? (
                <ul className="max-h-72 divide-y divide-zinc-800 overflow-auto">
                  {list.map((h) => (
                    <li key={h.name} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0 text-[13px] wrap-anywhere"><Link className="font-medium text-zinc-100 hover:text-accent-300" to={`/infrastructure/hosts/${encodeURIComponent(h.name)}`}>{h.name}</Link>{h.provider && h.provider !== 'other' && <> <Badge>{providers[h.provider] ?? h.provider}</Badge></>}
                        <p className="text-xs text-zinc-400">{[h.service, h.env, h.region, h.version].filter(Boolean).join(' · ')}</p></div>
                      <div className="flex items-center gap-2">
                        <Badge tone={HOST_STATUS_META[h.status].tone} title={HOST_STATUS_META[h.status].hint}>{HOST_STATUS_META[h.status].label}</Badge>
                        <RelativeTime value={h.lastReportAt} />
                      </div>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-zinc-400">No agent has reported yet. A host appears here about 15 seconds after you run the command on it.</p>}</QueryState>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Managed cloud services" icon={<Cloud />} description="Databases, queues, functions and load balancers have no machine to install an agent on. Connect the account instead." />
            <CardBody className="divide-y divide-zinc-800 py-1">
              {clouds.map((c) => (
                <div key={c.to} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div className="min-w-0 text-[13px]"><strong className="font-medium text-zinc-200">{c.name}</strong>
                    <p className="text-xs text-zinc-400">{c.text}</p></div>
                  <ButtonLink size="sm" to={c.to}>Connect</ButtonLink>
                </div>
              ))}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Explore and alert" description="Open the data or create a monitor with a starter query." />
            <CardBody className="divide-y divide-zinc-800 py-1">
              {signals.map((s) => (
                <div key={s.name} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <Link className="flex items-center gap-2 text-zinc-200 hover:text-accent-300" to={s.path}><s.icon className="size-4" />{s.name}<ArrowUpRight className="size-3" /></Link>
                  {responder && <ButtonLink size="sm" to={s.link}>Monitor {s.name.toLowerCase()}</ButtonLink>}
                </div>
              ))}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Cloud operations dashboard" icon={<LayoutDashboard />} description={agentDashboard.description} />
            <CardBody className="flex flex-wrap gap-2">
              {responder && <Button variant="primary" loading={dashboard.isPending} onClick={() => dashboard.mutate()}>Create dashboard</Button>}
              <ButtonLink to="/dashboards">View dashboards</ButtonLink>
            </CardBody>
          </Card>
          <p className="text-sm leading-relaxed text-zinc-400">Route alerts to a <Link to="/services" className="text-accent-300">service</Link> for paging or choose email, Slack, Teams and other <Link className="text-accent-300" to="/channels">notification channels</Link> on the monitor.</p>
        </div>
      </div>
    </>
  );
}
