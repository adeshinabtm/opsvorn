import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowUpRight, Cable, ChartLine, Cpu, Download, KeyRound, LayoutDashboard, Milestone, ScrollText, Waypoints } from 'lucide-react';
import { agentDashboard } from '@shared/dashboards';
import { CodeBlock, CopyField, PageHeader, QueryState, RelativeTime } from '../../components/data';
import { Badge, Button, ButtonLink, Card, CardBody, CardHeader, buttonClass } from '../../components/ui';
import { http } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { dashboardsApi, dashboardKeys } from '../dashboards/api';
import { intakeApi, useTelemetrySetup } from '../data-sources/api';
import { newMonitorLink } from '../monitors/query/model';

interface ConnectedHost {
  name: string;
  version?: string;
  provider: string;
  region?: string;
  env: string;
  service: string;
  lastReportAt: string;
}

const clouds = [
  { id: 'azure', name: 'Azure', host: 'VM or AKS workload', services: 'Connect Azure Monitor or Event Hubs for resource logs and platform metrics.' },
  { id: 'aws', name: 'AWS', host: 'EC2 instance or container', services: 'Connect CloudWatch and CloudTrail for managed services and account events.' },
  { id: 'gcp', name: 'Google Cloud', host: 'Compute Engine VM or container', services: 'Connect Cloud Monitoring and Cloud Logging for managed resources.' },
  { id: 'other', name: 'Other cloud', host: 'VM or container', services: 'Use the OpenTelemetry SDK in your application or forward with a collector.' },
];

const signals = [
  { name: 'Metrics', path: '/metrics', icon: ChartLine, link: newMonitorLink('metric', [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{opsvorn_agent:true} by {host}' }]) },
  { name: 'Logs', path: '/logs', icon: ScrollText, link: newMonitorLink('log', [{ name: 'a', source: 'logs', query: 'status:error', measure: { agg: 'count' } }]) },
  { name: 'Events', path: '/events', icon: Milestone, link: newMonitorLink('event', [{ name: 'a', source: 'events', query: 'alert_type:error', measure: { agg: 'count' } }]) },
  { name: 'Traces', path: '/apm/traces', icon: Waypoints, link: newMonitorLink('apm', [{ name: 'a', source: 'spans', query: '', measure: { agg: 'p95', field: '@duration' } }]) },
];

export default function AgentPage() {
  useDocumentTitle('Opsvorn Agent');
  const [cloud, selectCloud] = useState(clouds[0]!);
  const admin = useCan('admin');
  const responder = useCan('responder');
  const navigate = useNavigate();
  const setup = useTelemetrySetup();
  const hosts = useQuery({ queryKey: ['agent-hosts'], queryFn: () => http.get<ConnectedHost[]>('/agent/hosts'), refetchInterval: 15_000 });
  const key = useAction(() => intakeApi.createIngestKey(`Opsvorn Agent · ${cloud.name}`), { invalidate: ['ingest-keys'] });
  const dashboard = useAction(() => dashboardsApi.create(agentDashboard.build()), {
    invalidate: [dashboardKeys.list], onSuccess: (d) => navigate(`/dashboards/${d.id}`),
  });
  const origin = setup.data?.baseUrl || window.location.origin;
  const config = [
    `OPSVORN_URL=${origin}`,
    'OPSVORN_INGEST_KEY_FILE=/run/secrets/opsvorn-ingest-key',
    `OPSVORN_CLOUD_PROVIDER=${cloud.id}`,
    'OPSVORN_SERVICE=checkout',
    'OPSVORN_ENV=production',
    'OPSVORN_LOG_FILES=["/var/log/checkout/app.log"]',
  ].join('\n');
  return (
    <>
      <PageHeader title="Opsvorn Agent" icon={<Cpu />} description="Collect host metrics and selected log files. Forward OpenTelemetry and deployment events to this organization."
        actions={<a className={buttonClass('primary', 'md')} href="/api/v1/agent/download" download><Download className="size-4" /> Download agent</a>} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader title="Connect a host" icon={<Cable />} description="A single Node.js 20.19+ module. No cloud account credentials required." />
          <CardBody className="space-y-4 text-[13px] leading-relaxed text-zinc-300">
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {clouds.map((c) => <Button key={c.id} size="sm" aria-pressed={cloud.id === c.id} variant={cloud.id === c.id ? 'primary' : 'secondary'} onClick={() => selectCloud(c)}>{c.name}</Button>)}
            </div>
            <p>Run on your {cloud.host}. {cloud.services}{' '}
              <Link className="text-accent-300 hover:underline" to={cloud.id === 'other' ? '/data-sources' : `/data-sources/cloud/${cloud.id}`}>Cloud setup →</Link>
            </p>
            <h2 className="font-semibold text-zinc-100">1. Provide a write-only ingest key</h2>
            <p>Mount the key in the file below, readable only by the agent. Never place it in a command, image or repository.</p>
            {admin ? <div className="flex flex-wrap gap-2">
              {!key.data && <Button size="sm" icon={<KeyRound />} loading={key.isPending} onClick={() => key.mutate()}>Create ingest key</Button>}
              <ButtonLink size="sm" to="/data-sources/keys">Manage keys</ButtonLink>
            </div> : <p>Ask your administrator for an ingest key.</p>}
            {key.data && <div className="min-w-0 space-y-2 rounded-lg border border-amber-400/40 p-3">
              <p className="text-amber-300">Save this key now. It is shown only once.</p>
              <CopyField value={key.data.token} />
              <Button size="sm" onClick={() => key.reset()}>Hide key</Button>
            </div>}
            <h2 className="font-semibold text-zinc-100">2. Save as opsvorn.env</h2>
            <p>Change the service, environment and log paths. Use [] for no files. The agent reads new lines only. Exclude secrets and sensitive data.</p>
            <CodeBlock code={config} wrap />
            <h2 className="font-semibold text-zinc-100">3. Start the agent beside your application</h2>
            <CodeBlock code={'node --env-file=opsvorn.env opsvorn-agent.mjs'} wrap />
            <p>Set these variables in your instrumented application and restart it to forward logs, metrics and traces.</p>
            <CodeBlock code={'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318\nOTEL_SERVICE_NAME=checkout'} wrap />
            <p>Send deployment and infrastructure events as JSON to <code>POST /v1/events</code> on the same loopback port.</p>
            <Link to="/docs/agent" className="text-accent-300 hover:underline">View the agent guide →</Link>
          </CardBody>
        </Card>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Reporting hosts" description="Latest 100 hosts · refreshes every 15 seconds" />
            <CardBody>
              <QueryState query={hosts}>{(list) => list.length ? (
                <ul className="max-h-72 divide-y divide-zinc-800 overflow-auto">
                  {list.map((h) => (
                    <li key={h.name} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0 wrap-anywhere"><strong>{h.name}</strong> <Badge>{h.provider}</Badge>
                        <p className="text-xs text-zinc-400">{[h.service, h.env, h.region, h.version].filter(Boolean).join(' · ')}</p></div>
                      <RelativeTime value={h.lastReportAt} />
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-zinc-400">Waiting for an agent report. Check the workspace URL, key and outbound HTTPS access.</p>}</QueryState>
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
