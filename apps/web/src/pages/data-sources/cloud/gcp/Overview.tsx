// Google Cloud overview: what arrives (logs, change events, alerts, metrics), from where, and what
// polling costs.
import type { CloudAccount } from '@shared/cloud';
import {
  GCP_METRIC_SERVICES,
  GCP_PUSH_PATHS,
  GCP_QUOTA,
  gcpResourceLabel,
  gcpSeriesCost,
  gcpServiceLabel,
  type CloudCounter,
  type CloudPollStats,
  type GcpOverview,
} from '@shared/gcp';
import { BellRing, ChartLine, CloudCog, GitCommitHorizontal, ScrollText, Server } from 'lucide-react';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../../../components/data';
import { ButtonLink, Card } from '../../../../components/ui';
import { formatCompact, formatInterval, formatNumber, formatPct } from '../../../../lib/format';
import { explorerUrl } from '../../../logs/common';
import { useCloudAccounts } from '../api';
import { CounterList, count, Panel, PushEndpoints, RecentAlerts, RecentChanges, SampleChart, usd, useProviderOverview, useServiceChart } from './parts';
import { gcpConfigOf } from './Projects';

/** Charts of the services Vigil knows how to summarize. Other services, and these when their metric is missing, chart their first metric. */
const CHARTS: Record<string, { title: string; query: string }> = {
  'compute.googleapis.com': { title: 'Compute Engine CPU', query: 'avg:gcp.gce.instance.cpu.utilization{*} by {instance_name}' },
  'run.googleapis.com': { title: 'Cloud Run p95 latency', query: 'p95:gcp.run.request_latencies{*} by {service_name}' },
  'kubernetes.io': { title: 'GKE node CPU', query: 'avg:gcp.gke.node.cpu.allocatable_utilization{*} by {cluster_name}' },
  'cloudsql.googleapis.com': { title: 'Cloud SQL CPU', query: 'avg:gcp.cloudsql.database.cpu.utilization{*} by {database_id}' },
  'cloudfunctions.googleapis.com': { title: 'Cloud Functions executions', query: 'sum:gcp.cloudfunctions.function.execution_count{*} by {function_name}' },
  'pubsub.googleapis.com': { title: 'Pub/Sub unacked messages', query: 'avg:gcp.pubsub.subscription.num_undelivered_messages{*} by {subscription_id}' },
};

const EVENT_SOURCES = new Set(['cloudbuild', 'clouddeploy', 'monitoring']);

export function gcpLogHref(c: CloudCounter): string {
  if (EVENT_SOURCES.has(c.key)) return explorerUrl(`source:gcp event_source:${c.key}`);
  if (c.key === 'pubsub' || c.key === 'json') return explorerUrl('source:gcp');
  return explorerUrl(`source:gcp.${c.key}`);
}

/** Reporting services of every project, merged. */
function reporting(stats: CloudPollStats[]): CloudCounter[] {
  const merged = new Map<string, CloudCounter>();
  for (const s of stats) for (const r of s.reporting) merged.set(r.key, { key: r.key, label: r.label, count: (merged.get(r.key)?.count ?? 0) + r.count });
  return [...merged.values()].sort((a, b) => b.count - a.count);
}

export function GcpOverviewPage() {
  const overview = useProviderOverview<GcpOverview>('gcp');
  const accounts = useCloudAccounts('gcp');
  if (overview.isLoading || accounts.isLoading) return <LoadingState label="Loading Google Cloud…" />;
  if (overview.error) return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;
  const data = overview.data!;
  const list = accounts.data ?? [];
  const push = data.push;
  const logs = push.endpoints.find((e) => e.path === GCP_PUSH_PATHS.logs);
  const received = push.endpoints.some((e) => e.requests > 0) || push.recentAlerts.length > 0;
  if (!list.length && !received) {
    return (
      <Card>
        <EmptyState
          icon={<CloudCog />}
          title="Google Cloud isn’t connected yet"
          description="Stream Cloud Logging through Pub/Sub, page on Cloud Monitoring incidents, follow Cloud Build and Cloud Deploy, and read metrics and VMs. The wizard writes the gcloud commands or the Terraform for you."
          action={
            <ButtonLink to="/data-sources/cloud/gcp/setup" variant="primary">
              Set up Google Cloud
            </ButtonLink>
          }
        />
      </Card>
    );
  }
  const stats = new Map(data.accounts.map((s) => [s.accountId, s]));
  const points = data.accounts.reduce((n, s) => n + s.records, 0);
  const vms = data.accounts.reduce((n, s) => n + s.hosts, 0);
  const services = reporting(data.accounts);
  const metricsError = list.find((a) => a.status === 'error');

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Log entries"
          icon={<ScrollText />}
          value={formatCompact(logs?.records ?? 0)}
          sub={logs?.lastAt ? <>last <RelativeTime value={logs.lastAt} /></> : 'none yet'}
          to={explorerUrl('source:gcp*')}
        />
        <Stat label="Change events" icon={<GitCommitHorizontal />} value={formatCompact(push.changes)} sub="Builds, rollouts, audit logs" to="/events?q=source:gcp" />
        <Stat label="Alerts" icon={<BellRing />} value={formatCompact(push.alerts)} sub="Cloud Monitoring incidents" to="/alerts" />
        <Stat
          label="Metric points"
          icon={<ChartLine />}
          value={formatCompact(points)}
          tone={metricsError ? 'rose' : undefined}
          sub={metricsError ? `${metricsError.name} is failing` : `${count(list.length, 'project')} polled`}
          to="/data-sources/cloud/gcp/projects"
        />
      </div>
      <p className="-mt-1 text-[11px] text-zinc-500">Counts since the Opsvorn server started.</p>

      {services.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-[13px] font-semibold text-zinc-100">Reporting services</h2>
            {vms > 0 && (
              <ButtonLink to="/infrastructure" size="xs" variant="ghost" icon={<Server />}>
                {count(vms, 'VM')} in Infrastructure
              </ButtonLink>
            )}
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {services.slice(0, 6).map((s) => (
              <ServiceChart key={s.key} prefix={s.key} points={s.count} />
            ))}
          </div>
        </section>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Log sources" description="Entries per monitored resource type.">
          <CounterList counters={push.logs.map((c) => ({ ...c, label: gcpResourceLabel(c.key) }))} href={gcpLogHref} empty="Logs arrive once the log sink and its push subscription exist." />
        </Panel>
        <Panel title="Push endpoints" description="Requests from Pub/Sub push subscriptions.">
          <PushEndpoints
            endpoints={push.endpoints}
            paths={[
              { path: GCP_PUSH_PATHS.logs, label: 'Logs' },
              { path: GCP_PUSH_PATHS.events, label: 'Change events' },
            ]}
          />
          <div className="border-t border-zinc-800/70 px-4 py-3">
            <DescriptionList
              items={[
                ['Push tokens', data.oidc.audience || data.oidc.serviceAccounts.length ? `${formatNumber(push.tokens.verified)} verified, ${formatNumber(push.tokens.failed)} refused` : 'Not checked (VIGIL_GCP_PUSH_AUDIENCE is not set)'],
                data.oidc.serviceAccounts.length > 0 && ['From', <span className="font-mono text-[11px] break-all">{data.oidc.serviceAccounts.join(', ')}</span>],
              ]}
            />
          </div>
        </Panel>
        <Panel title="Recent changes" description="Builds, rollouts and changes from the audit logs.">
          <RecentChanges changes={push.recentChanges} empty="Builds and rollouts appear once Pub/Sub pushes the cloud-builds and clouddeploy-operations topics; audit-log changes come with the logs." />
        </Panel>
        <Panel title="Recent alerts" description="Cloud Monitoring incidents and test notifications.">
          <RecentAlerts alerts={push.recentAlerts} empty="Add the Opsvorn notification channel to an alerting policy." />
        </Panel>
      </div>

      <Panel title="Quota and cost" description="Of the last poll of each project. Cloud Monitoring bills reads per time series returned.">
        {list.length ? (
          <QuotaTable accounts={list} stats={stats} />
        ) : (
          <EmptyState compact title="No polled projects" description="Add a project to read metrics and VMs." />
        )}
        <ul className="flex list-disc flex-col gap-1 border-t border-zinc-800/70 py-3 pr-4 pl-8 text-[11px] leading-relaxed text-zinc-500">
          <li>Cloud Monitoring: the first million time series read a month are free per billing account, then $0.50 per million. Descriptor and VM lists are free.</li>
          <li>The read quota is {formatNumber(GCP_QUOTA.timeSeriesQueriesPerMinute)} time series queries a minute per project.</li>
          <li>Cloud Logging doesn’t charge for routing logs to Pub/Sub. Pub/Sub bills delivery at about $40 per TiB after the first 10 GiB a month.</li>
        </ul>
      </Panel>
    </div>
  );
}

function ServiceChart({ prefix, points }: { prefix: string; points: number }) {
  const short = GCP_METRIC_SERVICES.find((s) => s.prefix === prefix)?.short ?? prefix.split('.')[0];
  const chart = useServiceChart(CHARTS[prefix], `gcp.${short}.`, null);
  return <SampleChart title={chart.title ?? gcpServiceLabel(prefix)} query={chart.query} sub={`${count(points, 'point')} in the last poll`} />;
}

function QuotaTable({ accounts, stats }: { accounts: CloudAccount[]; stats: Map<string, CloudPollStats> }) {
  return (
    <Table>
      <THead>
        <TH>Project</TH>
        <TH className="text-right">Every</TH>
        <TH className="text-right">Calls a poll</TH>
        <TH className="text-right">Read quota</TH>
        <TH className="text-right">Series a poll</TH>
        <TH className="text-right">Series a month</TH>
        <TH className="text-right">Estimated cost</TH>
        <TH className="text-right">Throttled</TH>
      </THead>
      <tbody>
        {accounts.map((a) => {
          const s = stats.get(a.id);
          const interval = gcpConfigOf(a).intervalSeconds;
          const cost = s ? gcpSeriesCost(s.lastBillable, interval) : null;
          const quota = s ? (s.lastCalls * 60) / interval / GCP_QUOTA.timeSeriesQueriesPerMinute : null;
          return (
            <TR key={a.id}>
              <TD>
                <div className="text-[13px] text-zinc-200">{a.name}</div>
                <div className="font-mono text-[11px] text-zinc-500">{a.externalId}</div>
              </TD>
              <TD className="text-right text-xs">{formatInterval(interval)}</TD>
              {s && s.polls > 0 ? (
                <>
                  <TD className="tabular text-right text-xs">{formatNumber(s.lastCalls)}</TD>
                  <TD className="tabular text-right text-xs">{formatPct(quota! * 100, quota! < 0.01 ? 2 : 1)}</TD>
                  <TD className="tabular text-right text-xs">{formatNumber(s.lastBillable)}</TD>
                  <TD className="tabular text-right text-xs">{formatCompact(cost!.seriesPerMonth)}</TD>
                  <TD className="tabular text-right text-xs">{cost!.usdPerMonth > 0 ? `${usd(cost!.usdPerMonth)}/mo` : 'Free tier'}</TD>
                  <TD className={s.throttled ? 'tabular text-right text-xs text-amber-300' : 'tabular text-right text-xs text-zinc-500'}>{formatNumber(s.throttled)}</TD>
                </>
              ) : (
                <TD colSpan={6} className="text-right text-xs text-zinc-500">
                  Not polled since the server started
                </TD>
              )}
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}
