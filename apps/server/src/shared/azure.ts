// Microsoft Azure integration: settings of a polled subscription, Datadog-compatible metric names,
// cost estimates and the Cloud page's overview. Shared by the server and the web app.
import type { CloudCostEstimate, CloudPollStats, CloudPushStats } from './gcp';

export interface AzureResourceType {
  /** Lower-cased ARM resource type. */
  type: string;
  label: string;
  /** Polled by default. */
  default: boolean;
}

export const AZURE_RESOURCE_TYPES: AzureResourceType[] = [
  { type: 'microsoft.compute/virtualmachines', label: 'Virtual machines', default: true },
  { type: 'microsoft.compute/virtualmachinescalesets', label: 'VM scale sets', default: true },
  { type: 'microsoft.web/sites', label: 'App Service and Functions', default: true },
  { type: 'microsoft.web/serverfarms', label: 'App Service plans', default: true },
  { type: 'microsoft.sql/servers/databases', label: 'Azure SQL databases', default: true },
  { type: 'microsoft.dbforpostgresql/flexibleservers', label: 'PostgreSQL flexible servers', default: true },
  { type: 'microsoft.dbformysql/flexibleservers', label: 'MySQL flexible servers', default: false },
  { type: 'microsoft.documentdb/databaseaccounts', label: 'Cosmos DB', default: true },
  { type: 'microsoft.cache/redis', label: 'Azure Cache for Redis', default: true },
  { type: 'microsoft.storage/storageaccounts', label: 'Storage accounts', default: true },
  { type: 'microsoft.containerservice/managedclusters', label: 'AKS clusters', default: true },
  { type: 'microsoft.app/containerapps', label: 'Container Apps', default: true },
  { type: 'microsoft.network/loadbalancers', label: 'Load balancers', default: true },
  { type: 'microsoft.network/applicationgateways', label: 'Application gateways', default: true },
  { type: 'microsoft.cdn/profiles', label: 'Front Door and CDN', default: false },
  { type: 'microsoft.servicebus/namespaces', label: 'Service Bus', default: true },
  { type: 'microsoft.eventhub/namespaces', label: 'Event Hubs', default: true },
  { type: 'microsoft.keyvault/vaults', label: 'Key Vault', default: false },
  { type: 'microsoft.containerregistry/registries', label: 'Container registries', default: false },
  { type: 'microsoft.apimanagement/service', label: 'API Management', default: false },
];

export const AZURE_DEFAULT_RESOURCE_TYPES = AZURE_RESOURCE_TYPES.filter((t) => t.default).map((t) => t.type);
export const AZURE_RESOURCE_TYPE_RE = /^[a-z][a-z0-9.]*\/[a-z0-9]+(\/[a-z0-9]+)*$/;
export const AZURE_GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const azureResourceLabel = (type: string) => AZURE_RESOURCE_TYPES.find((t) => t.type === type.toLowerCase())?.label ?? type;

// ---------------------------------------------------------------- metric names

/** Datadog's prefixes that don't follow `azure.<provider>_<type>`. */
const PREFIX_OVERRIDES: Record<string, string> = {
  'microsoft.compute/virtualmachines': 'azure.vm',
  'microsoft.web/sites': 'azure.app_services',
  'microsoft.web/sites/slots': 'azure.web_sites_slots',
  'microsoft.cache/redis': 'azure.cache_redis',
  'microsoft.documentdb/databaseaccounts': 'azure.cosmosdb',
};

/** Metric prefix of a resource type ("microsoft.sql/servers/databases" → "azure.sql_servers_databases"). */
export function azureMetricPrefix(type: string, kind?: string | null): string {
  const t = type.toLowerCase();
  if (t === 'microsoft.web/sites' && kind?.toLowerCase().includes('functionapp')) return 'azure.functions';
  const fixed = PREFIX_OVERRIDES[t];
  if (fixed) return fixed;
  const [provider = '', ...path] = t.split('/');
  const parts = [provider.replace(/^microsoft\./, ''), ...path].map((p) => p.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')).filter(Boolean);
  return `azure.${parts.join('_') || 'resource'}`;
}

/** snake_case of an Azure metric name ("Percentage CPU" → "percentage_cpu", "Http5xx" → "http5xx"). */
export function azureSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
    .replace(/_+/g, '_');
}

/** Opsvorn (Datadog-compatible) name of an Azure Monitor metric; `overrides` maps REST names to Datadog's suffix per type. */
export function azureMetricName(
  type: string,
  name: string,
  kind?: string | null,
  overrides?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string | null {
  const suffix = overrides?.[type.toLowerCase()]?.[name] ?? azureSnake(name);
  return suffix ? `${azureMetricPrefix(type, kind)}.${suffix}` : null;
}

// ---------------------------------------------------------------- log categories

export const AZURE_LOG_CATEGORIES: Record<string, string> = {
  Administrative: 'Activity Log: administrative',
  ServiceHealth: 'Activity Log: service health',
  ResourceHealth: 'Activity Log: resource health',
  Alert: 'Activity Log: alerts',
  Autoscale: 'Activity Log: autoscale',
  Security: 'Activity Log: security',
  Policy: 'Activity Log: policy',
  Recommendation: 'Activity Log: recommendations',
  AppServiceHTTPLogs: 'App Service HTTP logs',
  AppServiceConsoleLogs: 'App Service console logs',
  AppServiceAppLogs: 'App Service application logs',
  AppServicePlatformLogs: 'App Service platform logs',
  FunctionAppLogs: 'Functions logs',
  'kube-audit': 'AKS audit',
  'kube-audit-admin': 'AKS audit (admin)',
  'kube-apiserver': 'AKS API server',
  'kube-controller-manager': 'AKS controller manager',
  'kube-scheduler': 'AKS scheduler',
  'cluster-autoscaler': 'AKS cluster autoscaler',
  ContainerLogV2: 'AKS container logs',
  SQLInsights: 'Azure SQL insights',
  Errors: 'Azure SQL errors',
  QueryStoreRuntimeStatistics: 'Azure SQL Query Store',
  AuditEvent: 'Key Vault audit',
  ApplicationGatewayAccessLog: 'Application Gateway access',
  ApplicationGatewayFirewallLog: 'Application Gateway firewall',
  FrontDoorAccessLog: 'Front Door access',
  FrontDoorWebApplicationFirewallLog: 'Front Door firewall',
  NetworkSecurityGroupFlowEvent: 'NSG flow logs',
  AppRequests: 'App Insights requests',
  AppDependencies: 'App Insights dependencies',
  AppTraces: 'App Insights traces',
  AppExceptions: 'App Insights exceptions',
  AppEvents: 'App Insights events',
  AppPageViews: 'App Insights page views',
  AppAvailabilityResults: 'App Insights availability',
  Deadlocks: 'Azure SQL deadlocks',
  Blocks: 'Azure SQL blocks',
  Timeouts: 'Azure SQL timeouts',
  SQLSecurityAuditEvents: 'Azure SQL audit',
  AzureCdnAccessLog: 'Azure CDN access',
  FrontDoorHealthProbeLog: 'Front Door health probes',
  ContainerLog: 'AKS container logs (v1)',
  'cloud-controller-manager': 'AKS cloud controller manager',
  guard: 'AKS Entra ID guard',
  Other: 'Other',
};

const CATEGORY_LABELS_LC = new Map(Object.entries(AZURE_LOG_CATEGORIES).map(([k, v]) => [k.toLowerCase(), v]));

/** Display label of a log category (case-insensitive; unknown categories as they are). */
export const azureCategoryLabel = (category: string) => AZURE_LOG_CATEGORIES[category] ?? CATEGORY_LABELS_LC.get(category.toLowerCase()) ?? category;

// ---------------------------------------------------------------- poller settings

export type AzureAuthMode = 'client_secret' | 'managed_identity' | 'workload_identity';

export interface AzureAccountConfig {
  subscriptionId: string;
  tenantId?: string;
  clientId?: string;
  auth: AzureAuthMode;
  resourceTypes: string[];
  /** Only resources in these groups (empty = all). */
  resourceGroups: string[];
  /** Only resources carrying all these tags ("" matches any value). */
  resourceTags: Record<string, string>;
  intervalSeconds: number;
  /** Minutes re-read on the first poll and after gaps. */
  backfillMinutes: number;
  collectVirtualMachines: boolean;
  /** Replaces management.azure.com, the metrics endpoints and login.microsoftonline.com (tests). */
  endpointUrl?: string;
}

export const AZURE_DEFAULT_CONFIG: Omit<AzureAccountConfig, 'subscriptionId'> = {
  auth: 'client_secret',
  resourceTypes: AZURE_DEFAULT_RESOURCE_TYPES,
  resourceGroups: [],
  resourceTags: {},
  intervalSeconds: 120,
  backfillMinutes: 15,
  collectVirtualMachines: true,
};

export const AZURE_INTERVAL_CHOICES = [60, 120, 300, 600];

// ---------------------------------------------------------------- cost and limits

/** Azure Monitor platform metric queries: first 1,000,000 API calls per month free, then $0.01 per 1,000. */
export const AZURE_PRICING = { freeCallsPerMonth: 1_000_000, usdPerThousandCalls: 0.01 };
/** ARM read throttling: a token bucket per subscription and region. */
export const ARM_READ_LIMITS = { bucket: 250, refillPerSecond: 25 };
/** metrics:getBatch takes up to 50 resources and 20 metric names per call. */
export const AZURE_BATCH_LIMITS = { resources: 50, metrics: 20 };

/** Billable metric calls of one poll: per resource type and region, one batch call per 50 resources and 20 metrics. */
export function azureCallsPerPoll(resourcesByGroup: number[], metricsByGroup: number[]): number {
  let calls = 0;
  resourcesByGroup.forEach((n, i) => {
    calls += Math.ceil(n / AZURE_BATCH_LIMITS.resources) * Math.max(1, Math.ceil((metricsByGroup[i] ?? 1) / AZURE_BATCH_LIMITS.metrics));
  });
  return calls;
}

export function azureCostEstimate(callsPerPoll: number, intervalSeconds: number): CloudCostEstimate {
  const callsPerMonth = Math.round((callsPerPoll * 30 * 86_400) / Math.max(10, intervalSeconds));
  const billable = Math.max(0, callsPerMonth - AZURE_PRICING.freeCallsPerMonth);
  const perSecond = callsPerPoll / Math.max(10, intervalSeconds);
  return {
    callsPerPoll,
    callsPerMonth,
    quotaShare: perSecond / ARM_READ_LIMITS.refillPerSecond,
    billablePerMonth: callsPerMonth,
    usdPerMonth: Math.round((billable / 1000) * AZURE_PRICING.usdPerThousandCalls * 100) / 100,
  };
}

// ---------------------------------------------------------------- push and overview

export const AZURE_PUSH_PATHS = { logs: '/azure/logs', eventGrid: '/azure/eventgrid' } as const;

export interface AzureOverview {
  push: CloudPushStats;
  accounts: CloudPollStats[];
}
