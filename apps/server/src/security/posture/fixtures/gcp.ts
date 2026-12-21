// The "acme-analytics" Google Cloud project: the data team's warehouse project. Mostly clean, with a public
// reports bucket, an internet-reachable Postgres instance and an ETL VM running as the default compute
// service account with full API scope.

import { hexId, type FakeGcpModel } from '../fake';

export const GCP_FIXTURE_PROJECT = 'acme-analytics';
const PROJECT_NUMBER = '418392017734';
const DAY = 86_400_000;

const sa = (name: string) => `${name}@${GCP_FIXTURE_PROJECT}.iam.gserviceaccount.com`;
const DEFAULT_COMPUTE = `${PROJECT_NUMBER}-compute@developer.gserviceaccount.com`;
const NETWORK = `https://www.googleapis.com/compute/v1/projects/${GCP_FIXTURE_PROJECT}/global/networks/analytics-vpc`;
const SUBNET = `https://www.googleapis.com/compute/v1/projects/${GCP_FIXTURE_PROJECT}/regions/us-central1/subnetworks/analytics-us-central1`;
const SCOPES_MINIMAL = ['https://www.googleapis.com/auth/devstorage.read_only', 'https://www.googleapis.com/auth/logging.write', 'https://www.googleapis.com/auth/monitoring.write'];
const SHIELDED = { enableSecureBoot: true, enableVtpm: true, enableIntegrityMonitoring: true };

export function gcpFixture(now: number): FakeGcpModel {
  const ago = (days: number) => new Date(now - days * DAY).toISOString();

  const bucket = (name: string, labels: Record<string, string>, extra: Record<string, unknown> = {}) => ({
    bucket: {
      name,
      location: 'US-CENTRAL1',
      locationType: 'region',
      storageClass: 'STANDARD',
      timeCreated: ago(200 + (parseInt(hexId(name, 4), 16) % 500)),
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
      versioning: { enabled: true },
      logging: { logBucket: 'acme-analytics-access-logs', logObjectPrefix: name },
      labels: { env: 'production', ...labels },
      ...extra,
    },
    bindings: [
      { role: 'roles/storage.legacyBucketOwner', members: [`projectEditor:${GCP_FIXTURE_PROJECT}`, `projectOwner:${GCP_FIXTURE_PROJECT}`] },
      { role: 'roles/storage.legacyBucketReader', members: [`projectViewer:${GCP_FIXTURE_PROJECT}`] },
    ],
  });

  const instance = (name: string, zone: string, i: number, extra: Record<string, unknown> = {}) => ({
    name,
    zone,
    id: BigInt(`0x${hexId(`gce:${name}`, 15)}`).toString(),
    status: 'RUNNING',
    machineType: `https://www.googleapis.com/compute/v1/projects/${GCP_FIXTURE_PROJECT}/zones/${zone}/machineTypes/e2-standard-4`,
    creationTimestamp: ago(30 + i * 17),
    canIpForward: false,
    networkInterfaces: [{ name: 'nic0', network: NETWORK, subnetwork: SUBNET, networkIP: `10.128.0.${10 + i}` }],
    serviceAccounts: [{ email: sa('analytics-vm'), scopes: SCOPES_MINIMAL }],
    shieldedInstanceConfig: SHIELDED,
    metadata: { kind: 'compute#metadata', items: [] },
    tags: { items: ['analytics'] },
    labels: { env: 'production', team: 'data-eng' },
    ...extra,
  });

  return {
    projects: [
      {
        projectId: GCP_FIXTURE_PROJECT,
        projectNumber: PROJECT_NUMBER,
        name: 'Acme Analytics',
        labels: { env: 'production', team: 'data-eng' },
        iamPolicy: {
          bindings: [
            { role: 'roles/owner', members: ['user:priya.raman@acme.example'] },
            { role: 'roles/editor', members: [`serviceAccount:${PROJECT_NUMBER}@cloudservices.gserviceaccount.com`] },
            { role: 'roles/bigquery.dataViewer', members: [`serviceAccount:${sa('etl-runner')}`, `serviceAccount:${sa('looker')}`, 'group:analysts@acme.example'] },
            { role: 'roles/bigquery.jobUser', members: [`serviceAccount:${sa('etl-runner')}`, `serviceAccount:${sa('looker')}`, 'group:analysts@acme.example'] },
            { role: 'roles/bigquery.dataEditor', members: [`serviceAccount:${sa('etl-runner')}`] },
            { role: 'roles/storage.objectViewer', members: [`serviceAccount:${sa('etl-runner')}`, `serviceAccount:${sa('looker')}`] },
            { role: 'roles/storage.objectCreator', members: [`serviceAccount:${sa('etl-runner')}`] },
            { role: 'roles/cloudsql.client', members: [`serviceAccount:${sa('looker')}`, `serviceAccount:${sa('analytics-vm')}`] },
            { role: 'roles/logging.logWriter', members: [`serviceAccount:${sa('analytics-vm')}`, `serviceAccount:${sa('etl-runner')}`] },
            { role: 'roles/monitoring.metricWriter', members: [`serviceAccount:${sa('analytics-vm')}`, `serviceAccount:${sa('etl-runner')}`] },
            { role: 'roles/iam.securityReviewer', members: ['group:security@acme.example'] },
            { role: 'roles/logging.viewer', members: ['group:sre@acme.example', 'group:security@acme.example'] },
            { role: 'roles/compute.viewer', members: ['group:sre@acme.example'] },
            { role: 'roles/iap.tunnelResourceAccessor', members: ['group:sre@acme.example'] },
            {
              role: 'roles/bigquery.admin',
              members: ['user:oncall-breakglass@acme.example'],
              condition: { title: 'incident-window', expression: `request.time < timestamp("${new Date(now + 2 * DAY).toISOString()}")` },
            },
          ],
          auditConfigs: [{ service: 'allServices', auditLogConfigs: [{ logType: 'ADMIN_READ' }, { logType: 'DATA_READ' }, { logType: 'DATA_WRITE' }] }],
        },
        sinks: [
          {
            name: '_Required',
            destination: `logging.googleapis.com/projects/${GCP_FIXTURE_PROJECT}/locations/global/buckets/_Required`,
            filter: 'LOG_ID("cloudaudit.googleapis.com/activity") OR LOG_ID("externalaudit.googleapis.com/activity") OR LOG_ID("cloudaudit.googleapis.com/system_event")',
          },
          {
            name: '_Default',
            destination: `logging.googleapis.com/projects/${GCP_FIXTURE_PROJECT}/locations/global/buckets/_Default`,
            filter: 'NOT LOG_ID("cloudaudit.googleapis.com/activity") AND NOT LOG_ID("externalaudit.googleapis.com/activity")',
          },
          { name: 'org-archive', destination: 'storage.googleapis.com/acme-analytics-log-archive', writerIdentity: `serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-logging.iam.gserviceaccount.com` },
        ],
        metadata: { 'enable-oslogin': 'TRUE' },
        networks: [{ name: 'analytics-vpc', autoCreateSubnetworks: false, routingConfig: { routingMode: 'REGIONAL' }, subnetworks: [SUBNET] }],
        serviceAccounts: [
          { email: sa('etl-runner'), displayName: 'ETL runner', keys: [{ id: hexId('etl-runner-key', 40), created: ago(200) }] },
          { email: sa('looker'), displayName: 'Looker BI' },
          { email: sa('analytics-vm'), displayName: 'Analytics VMs' },
          { email: DEFAULT_COMPUTE, displayName: 'Compute Engine default service account' },
        ],
        buckets: [
          // Quarterly reports published for investors, but the bucket also receives raw exports.
          {
            ...bucket('acme-analytics-public-reports', { team: 'data-eng' }, { iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'inherited' } }),
            bindings: [
              { role: 'roles/storage.legacyBucketOwner', members: [`projectEditor:${GCP_FIXTURE_PROJECT}`, `projectOwner:${GCP_FIXTURE_PROJECT}`] },
              { role: 'roles/storage.objectViewer', members: ['allUsers'] },
            ],
          },
          bucket('acme-analytics-raw', { team: 'data-eng' }),
          bucket('acme-analytics-curated', { team: 'data-eng' }),
          bucket('acme-analytics-dbt-artifacts', { team: 'data-eng' }),
          bucket('acme-analytics-airflow', { team: 'data-eng' }),
          bucket('acme-analytics-access-logs', { team: 'security' }, { logging: { logBucket: 'acme-analytics-log-archive', logObjectPrefix: 'access-logs' } }),
          bucket('acme-analytics-log-archive', { team: 'security' }, { retentionPolicy: { retentionPeriod: '31536000', isLocked: false } }),
        ],
        firewalls: [
          // Opened "temporarily" to debug the ETL worker from a laptop.
          {
            name: 'allow-ssh-anywhere',
            network: 'analytics-vpc',
            description: 'temporary: debug etl worker',
            allowed: [{ IPProtocol: 'tcp', ports: ['22'] }],
            sourceRanges: ['0.0.0.0/0'],
            targetTags: ['etl'],
            logConfig: { enable: true },
          },
          { name: 'allow-internal', network: 'analytics-vpc', allowed: [{ IPProtocol: 'tcp' }, { IPProtocol: 'udp' }, { IPProtocol: 'icmp' }], sourceRanges: ['10.128.0.0/9'], logConfig: { enable: true } },
          { name: 'allow-iap-ssh', network: 'analytics-vpc', allowed: [{ IPProtocol: 'tcp', ports: ['22'] }], sourceRanges: ['35.235.240.0/20'], targetTags: ['analytics', 'etl'], logConfig: { enable: true } },
          {
            name: 'allow-health-checks',
            network: 'analytics-vpc',
            allowed: [{ IPProtocol: 'tcp', ports: ['80', '443', '8080'] }],
            sourceRanges: ['35.191.0.0/16', '130.211.0.0/22'],
            targetTags: ['analytics'],
            logConfig: { enable: true },
          },
        ],
        instances: [
          instance('etl-worker-1', 'us-central1-a', 0, {
            networkInterfaces: [{ name: 'nic0', network: NETWORK, subnetwork: SUBNET, networkIP: '10.128.0.9', accessConfigs: [{ type: 'ONE_TO_ONE_NAT', name: 'External NAT', natIP: '34.122.18.201' }] }],
            serviceAccounts: [{ email: DEFAULT_COMPUTE, scopes: ['https://www.googleapis.com/auth/cloud-platform'] }],
            tags: { items: ['etl'] },
          }),
          instance('airflow-scheduler', 'us-central1-a', 1),
          instance('airflow-worker-1', 'us-central1-b', 2),
          instance('airflow-worker-2', 'us-central1-c', 3),
          instance('dbt-runner', 'us-central1-b', 4),
          instance('jupyter-hub', 'us-central1-a', 5, { machineType: `https://www.googleapis.com/compute/v1/projects/${GCP_FIXTURE_PROJECT}/zones/us-central1-a/machineTypes/n2-highmem-8` }),
        ],
        sqlInstances: [
          // Opened to the internet so a contractor's BI tool could connect.
          {
            name: 'analytics-pg',
            databaseVersion: 'POSTGRES_15',
            region: 'us-central1',
            state: 'RUNNABLE',
            settings: {
              tier: 'db-custom-4-16384',
              userLabels: { team: 'data-eng' },
              ipConfiguration: { ipv4Enabled: true, authorizedNetworks: [{ name: 'anywhere', value: '0.0.0.0/0' }], sslMode: 'ENCRYPTED_ONLY', requireSsl: false },
              backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: true, startTime: '03:00' },
            },
          },
          {
            name: 'looker-mysql',
            databaseVersion: 'MYSQL_8_0',
            region: 'us-central1',
            state: 'RUNNABLE',
            settings: {
              tier: 'db-custom-2-8192',
              userLabels: { team: 'data-eng' },
              ipConfiguration: { ipv4Enabled: false, privateNetwork: `projects/${GCP_FIXTURE_PROJECT}/global/networks/analytics-vpc`, sslMode: 'ENCRYPTED_ONLY', requireSsl: true },
              backupConfiguration: { enabled: true, binaryLogEnabled: true, startTime: '04:00' },
            },
          },
        ],
      },
    ],
  };
}
