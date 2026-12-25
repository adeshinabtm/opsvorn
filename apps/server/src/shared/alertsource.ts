// What produced an alert, in words. `alerts.source` holds the machine value, which routing rules match on.
const LABELS: Record<string, string> = {
  analytics: 'Product analytics',
  api: 'API',
  app: 'App',
  appsec: 'App security',
  catalog: 'Service catalog',
  cloudmap: 'Cloud map',
  cloudwatch: 'Amazon CloudWatch',
  codesec: 'Code security',
  cost: 'Cloud cost',
  cspm: 'Cloud security',
  datadog: 'Datadog',
  dataobs: 'Data observability',
  dbm: 'Database monitoring',
  errors: 'Error tracking',
  fleet: 'Fleet',
  flags: 'Feature flags',
  'opsvorn-flags': 'Feature flags',
  gitops: 'Config as code',
  gpu: 'GPU monitoring',
  hotline: 'Phone hotline',
  loadtest: 'Load testing',
  metering: 'Usage budget',
  mobile: 'Mobile RUM',
  newrelic: 'New Relic',
  packs: 'Integration',
  pagerduty: 'PagerDuty',
  pipelines: 'Data pipelines',
  rightsizing: 'Resource optimization',
  rpa: 'Browser automation',
  siem: 'Threat detection',
  slo: 'SLO',
  sql_monitor: 'SQL monitor',
};

/** A machine key such as `sql_monitor` or `runbookUrl` as words: "Sql monitor", "Runbook url". */
export function keyWords(key: string): string {
  const text = key.replace(/[_-]+/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const alertSourceLabel = (source: string): string => LABELS[source] ?? keyWords(source);

/** What sent a change event. Names that customers chose for their own tools stay as they wrote them. */
export const eventSourceLabel = (source: string): string => LABELS[source] ?? source;
