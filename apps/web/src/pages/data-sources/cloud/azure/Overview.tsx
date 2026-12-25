// Azure overview: what arrives (logs, traces, change events, alerts, metrics), from where, and
// what polling costs.
import {
  ARM_READ_LIMITS,
  AZURE_PUSH_PATHS,
  azureCostEstimate,
  azureMetricPrefix,
  azureResourceLabel,
  type AzureOverview,
} from '@shared/azure';
import type { CloudAccount } from '@shared/cloud';
import type { CloudCounter, CloudPollStats } from '@shared/gcp';
import { BellRing, ChartLine, CloudLightning, GitCommitHorizontal, ScrollText, Server, Waypoints } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../../../components/data';
import { ButtonLink, Card } from '../../../../components/ui';
import { formatCompact, formatInterval, formatNumber, pluralize } from '../../../../lib/format';
import { explorerUrl } from '../../../logs/common';
import { useCloudAccounts } from '../api';
import { CounterList, count, Panel, PushEndpoints, RecentAlerts, RecentChanges, SampleChart, usd, useProviderOverview, useServiceChart } from '../gcp/parts';
import { azureConfigOf } from './Subscriptions';

/** Charts of the resource types Opsvorn knows how to summarize. Other types, and these when their metric is missing, chart their first metric. */
const CHARTS: Record<string, { title: string; query: string }> = {
  'microsoft.compute/virtualmachines': { title: 'Virtual machine CPU', query: 'avg:azure.vm.percentage_cpu{*} by {name}' },
  'microsoft.web/sites': { title: 'App Service requests', query: 'sum:azure.app_services.requests{*} by {name}' },
  'microsoft.web/serverfarms': { title: 'App Service plan CPU', query: 'avg:azure.web_serverfarms.cpu_percentage{*} by {name}' },
  'microsoft.sql/servers/databases': { title: 'Azure SQL CPU', query: 'avg:azure.sql_servers_databases.cpu_percent{*} by {name}' },
  'microsoft.containerservice/managedclusters': { title: 'AKS node CPU', query: 'avg:azure.containerservice_managedclusters.node_cpu_usage_percentage{*} by {name}' },
  'microsoft.dbforpostgresql/flexibleservers': { title: 'PostgreSQL CPU', query: 'avg:azure.dbforpostgresql_flexibleservers.cpu_percent{*} by {name}' },
  'microsoft.documentdb/databaseaccounts': { title: 'Cosmos DB requests', query: 'sum:azure.cosmosdb.total_requests{*} by {name}' },
  'microsoft.cache/redis': { title: 'Redis server load', query: 'avg:azure.cache_redis.server_load{*} by {name}' },
  'microsoft.storage/storageaccounts': { title: 'Storage transactions', query: 'sum:azure.storage_storageaccounts.transactions{*} by {name}' },
  'microsoft.app/containerapps': { title: 'Container Apps requests', query: 'sum:azure.app_containerapps.requests{*} by {name}' },
  'microsoft.servicebus/namespaces': { title: 'Service Bus active messages', query: 'avg:azure.servicebus_namespaces.count_of_active_messages_in_a_queue_topic{*} by {name}' },
};

const TRACE_CATEGORIES = new Set(['apprequests', 'appdependencies']);

export function azureLogHref(c: CloudCounter): string {
  if (c.key.startsWith('eventgrid:')) return explorerUrl('source:azure.eventgrid');
  if (TRACE_CATEGORIES.has(c.key)) return '/apm/traces';
  if (c.key === 'other') return explorerUrl('source:azure*');
  return explorerUrl(`source:azure* category:${c.key}`);
}

/** Reporting resource types of every subscription, merged. */
function reporting(stats: CloudPollStats[]): CloudCounter[] {
  const merged = new Map<string, CloudCounter>();
  for (const s of stats) for (const r of s.reporting) merged.set(r.key, { key: r.key, label: r.label, count: (merged.get(r.key)?.count ?? 0) + r.count });
  return [...merged.values()].sort((a, b) => b.count - a.count);
}

export function AzureOverviewPage() {
  const overview = useProviderOverview<AzureOverview>('azure');
  const accounts = useCloudAccounts('azure');
  if (overview.isLoading || accounts.isLoading) return <LoadingState label="Loading Azure…" />;
  if (overview.error) return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;
  const data = overview.data!;
  const list = accounts.data ?? [];
  const push = data.push;
  const logs = push.endpoints.find((e) => e.path === AZURE_PUSH_PATHS.logs);
  const received = push.endpoints.some((e) => e.requests > 0) || push.recentAlerts.length > 0;
  if (!list.length && !received) {
    return (
      <Card>
        <EmptyState
          icon={<CloudLightning />}
          title="Azure isn’t connected yet"
          description="Stream resource logs and Application Insights traces through an Event Hub, follow changes with Event Grid, page on Azure Monitor alerts, and read metrics and VMs. The wizard writes the Azure CLI commands or the Bicep for you."
          action={
            <ButtonLink to="/data-sources/cloud/azure/setup" variant="primary">
              Set up Azure
            </ButtonLink>
          }
        />
      </Card>
    );
  }
  const stats = new Map(data.accounts.map((s) => [s.accountId, s]));
  const points = data.accounts.reduce((n, s) => n + s.records, 0);
  const vms = data.accounts.reduce((n, s) => n + s.hosts, 0);
  const types = reporting(data.accounts);
  const metricsError = list.find((a) => a.status === 'error');

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat
          label="Log records"
          icon={<ScrollText />}
          value={formatCompact(push.logRecords)}
          sub={logs?.lastAt ? <>last <RelativeTime value={logs.lastAt} /></> : 'none yet'}
          to={explorerUrl('source:azure*')}
        />
        <Stat label="Spans" icon={<Waypoints />} value={formatCompact(push.spans)} sub="Application Insights" to="/apm/traces" />
        <Stat label="Change events" icon={<GitCommitHorizontal />} value={formatCompact(push.changes)} sub="Activity Log, Event Grid" to="/events?q=source:azure" />
        <Stat label="Alerts" icon={<BellRing />} value={formatCompact(push.alerts)} sub="Azure Monitor notifications" to="/alerts" />
        <Stat
          label="Metric points"
          icon={<ChartLine />}
          value={formatCompact(points)}
          tone={metricsError ? 'rose' : undefined}
          sub={metricsError ? `${metricsError.name} is failing` : `${count(list.length, 'subscription')} polled`}
          to="/data-sources/cloud/azure/subscriptions"
        />
      </div>
      <p className="-mt-1 text-[11px] text-zinc-500">Counts since the last restart.</p>

      {types.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-[13px] font-semibold text-zinc-100">Reporting resources</h2>
            {vms > 0 && (
              <ButtonLink to="/infrastructure" size="xs" variant="ghost" icon={<Server />}>
                {count(vms, 'VM')} in Infrastructure
              </ButtonLink>
            )}
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {types.slice(0, 6).map((t) => (
              <TypeChart key={t.key} type={t.key} points={t.count} />
            ))}
          </div>
        </section>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Log categories" description="Records per diagnostic category and Event Grid event type.">
          <CounterList counters={push.logs} href={azureLogHref} empty="Logs arrive once a diagnostic setting streams to the opsvorn-logs Event Hub." />
        </Panel>
        <Panel title="Push endpoints" description="Requests from the Event Hub forwarder and Event Grid.">
          <PushEndpoints
            endpoints={push.endpoints}
            paths={[
              { path: AZURE_PUSH_PATHS.logs, label: 'Logs (forwarder)' },
              { path: AZURE_PUSH_PATHS.eventGrid, label: 'Event Grid' },
            ]}
          />
        </Panel>
        <Panel title="Recent changes" description="Deployments, configuration and infrastructure changes.">
          <RecentChanges changes={push.recentChanges} empty="Changes appear once the Activity Log streams to the hub or Event Grid delivers resource events." />
        </Panel>
        <Panel title="Recent alerts" description="Azure Monitor alerts, Service Health and Resource Health.">
          <RecentAlerts alerts={push.recentAlerts} empty="Add the opsvorn action group to an alert rule." />
        </Panel>
      </div>

      <Panel title="Quota and cost" description="Of the last poll of each subscription. Azure Monitor bills metric API calls.">
        {list.length ? (
          <QuotaTable accounts={list} stats={stats} />
        ) : (
          <EmptyState compact title="No polled subscriptions" description="Add a subscription to read metrics and VMs." />
        )}
        <ul className="flex list-disc flex-col gap-1 border-t border-zinc-800/70 py-3 pr-4 pl-8 text-[11px] leading-relaxed text-zinc-500">
          <li>Azure Monitor: the first million metric API calls a month are free, then $0.01 per 1,000. Resource and VM lists are free ARM reads.</li>
          <li>ARM allows bursts of {pluralize(ARM_READ_LIMITS.bucket, 'read')} per subscription and region, refilled at {formatNumber(ARM_READ_LIMITS.refillPerSecond)} a second.</li>
          <li>
            Logs cost the Event Hub (throughput units by the hour, plus ingress events), streaming from diagnostic settings (per GB for some categories) and the forwarder’s
            executions on the Consumption plan.
          </li>
        </ul>
      </Panel>
    </div>
  );
}

function TypeChart({ type, points }: { type: string; points: number }) {
  // Azure distributions carry no buckets: the fallback charts the average.
  const chart = useServiceChart(CHARTS[type], `${azureMetricPrefix(type)}.`, 'name', 'avg');
  return <SampleChart title={chart.title ?? azureResourceLabel(type)} query={chart.query} sub={`${count(points, 'point')} in the last poll`} />;
}

function QuotaTable({ accounts, stats }: { accounts: CloudAccount[]; stats: Map<string, CloudPollStats> }) {
  return (
    <Table>
      <THead>
        <TH>Subscription</TH>
        <TH className="text-right">Every</TH>
        <TH className="text-right">Requests a poll</TH>
        <TH className="text-right">Metric calls a poll</TH>
        <TH className="text-right">Metric calls a month</TH>
        <TH className="text-right">Estimated cost</TH>
        <TH className="text-right">ARM reads left</TH>
        <TH className="text-right">Throttled</TH>
      </THead>
      <tbody>
        {accounts.map((a) => {
          const s = stats.get(a.id);
          const interval = azureConfigOf(a).intervalSeconds;
          const cost = s ? azureCostEstimate(s.lastBillable, interval) : null;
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
                  <TD className="tabular text-right text-xs">{formatNumber(s.lastBillable)}</TD>
                  <TD className="tabular text-right text-xs">{formatCompact(cost!.callsPerMonth)}</TD>
                  <TD className="tabular text-right text-xs">{cost!.usdPerMonth > 0 ? `${usd(cost!.usdPerMonth)}/mo` : 'Free tier'}</TD>
                  <TD className="tabular text-right text-xs">{s.remainingReads === null ? '–' : formatNumber(s.remainingReads)}</TD>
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
