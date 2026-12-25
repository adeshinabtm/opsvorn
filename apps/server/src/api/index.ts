import type { FastifyInstance } from 'fastify';
import { actionRoutes } from './actions';
import { alertRoutes } from './alerts';
import { apmRoutes } from './apm';
import { authRoutes } from './auth';
import { awsRoutes } from './aws';
import { awsIntakeRoutes } from './aws-intake';
import { azureRoutes } from './azure';
import { azureIntakeRoutes } from './azure-intake';
import { channelRoutes } from './channels';
import { cloudRoutes } from './cloud';
import { dashboardRoutes } from './dashboards';
import { drainAdminRoutes, drainRoutes } from './drains';
import { eventRoutes } from './events';
import { gcpRoutes } from './gcp';
import { gcpIntakeRoutes } from './gcp-intake';
import type { Deps, Routes } from './helpers';
import { infrastructureRoutes } from './infrastructure';
import { insightRoutes } from './insights';
import { intakeAdminRoutes, intakeRoutes } from './intake';
import { incidentRoutes } from './incidents';
import { compatRoutes, integrationRoutes } from './integrations';
import { llmRoutes } from './llm';
import { logsRoutes } from './logs';
import { maintenanceRoutes } from './maintenance';
import { metricsRoutes } from './metrics';
import { monitorRoutes } from './monitors';
import { policyRoutes } from './policies';
import { queryRoutes } from './query';
import { rumIntakeRoutes, rumRoutes } from './rum';
import { runnerRoutes } from './runner';
import { samplingRoutes } from './sampling';
import { scheduleRoutes } from './schedules';
import { sdkNodeRoutes } from './sdk-node';
import { installRoutes } from './install';
import { serviceRoutes } from './services';
import { shippersIntakeRoutes } from './shippers-intake';
import { sloRoutes } from './slos';
import { statusPageRoutes } from './statuspages';
import { systemRoutes } from './system';
import { userRoutes } from './users';
// Pillars built in parallel: one stub module per team, each replaced by its team.
import { pagingRootRoutes, pagingRoutes } from './paging';
import { oncallRootRoutes, oncallRoutes } from './oncall';
import { oncallImportRoutes } from './oncall-import';
import { loadTestRootRoutes, loadTestRoutes } from './loadtests';
import { certificateRootRoutes, certificateRoutes } from './certificates';
import { syntheticsRootRoutes, syntheticsRoutes } from './synthetics';
import { rpaRootRoutes, rpaRoutes } from './rpa';
import { workflowRootRoutes, workflowRoutes } from './workflows';
import { replayRootRoutes, replayRoutes } from './replay';
import { databaseRootRoutes, databaseRoutes } from './databases';
import { notebookRootRoutes, notebookRoutes } from './notebooks';
import { securityRootRoutes, securityRoutes } from './security';
import { caseRootRoutes, caseRoutes } from './cases';
import { catalogRootRoutes, catalogRoutes } from './catalog';
import { networkRootRoutes, networkRoutes } from './network';
import { costRootRoutes, costRoutes } from './cost';
import { pipelineRootRoutes, pipelineRoutes } from './pipelines';
import { assistantRootRoutes, assistantRoutes } from './assistant';
import { flagRootRoutes, flagRoutes } from './flags';
import { appsecRootRoutes, appsecRoutes } from './appsec';
import { subscriberRootRoutes, subscriberRoutes } from './subscribers';
import { platformRootRoutes, platformRoutes } from './platform';
import { packRootRoutes, packRoutes } from './packs';
import { analyticsRootRoutes, analyticsRoutes } from './analytics';
import { mobileRootRoutes, mobileRoutes } from './mobile';
import { dataStreamRootRoutes, dataStreamRoutes } from './datastreams';
import { dataObsRootRoutes, dataObsRoutes } from './dataobs';
import { postureRootRoutes, postureRoutes } from './posture';
import { debuggerRootRoutes, debuggerRoutes } from './debugger';
import { chaosRootRoutes, chaosRoutes } from './chaos';
import { gitopsRootRoutes, gitopsRoutes } from './gitops';
import { errorTrackingRootRoutes, errorTrackingRoutes } from './errortracking';
import { fleetRootRoutes, fleetRoutes } from './fleet';
import { usageRootRoutes, usageRoutes } from './usage';
import { workloadRootRoutes, workloadRoutes } from './workload';
import { qualityRootRoutes, qualityRoutes } from './quality';
import { codeSecRootRoutes, codeSecRoutes } from './codesec';
import { explorerRootRoutes, explorerRoutes } from './explorer';
import { optimizationRootRoutes, optimizationRoutes } from './optimization';
import { cloudMapRootRoutes, cloudMapRoutes } from './cloudmap';
import { searchRootRoutes, searchRoutes } from './search';
import { powerpackRoutes } from './powerpacks';
import { profilingRoutes } from './profiling';
import { mobileTestsRootRoutes, mobileTestsRoutes } from './mobiletests';
import { appBuilderRootRoutes, appBuilderRoutes } from './appbuilder';
import { apiCatalogRootRoutes, apiCatalogRoutes } from './apicatalog';
import { aiopsRootRoutes, aiopsRoutes } from './aiops';
import { pluginsRootRoutes, pluginsRoutes } from './plugins';
import { gpuRootRoutes, gpuRoutes } from './gpu';
import { agentRootRoutes, agentRoutes } from './agent';
import { dashshareRootRoutes, dashshareRoutes } from './dashshare';
import { genmetricsRootRoutes, genmetricsRoutes } from './genmetrics';
import { promqlRootRoutes, promqlRoutes } from './promql';
import { serverlessRootRoutes, serverlessRoutes } from './serverless';
import { ddcompatRootRoutes, ddcompatRoutes } from './ddcompat';
import { selfhostRootRoutes, selfhostRoutes } from './selfhost';
import { chatopsRootRoutes, chatopsRoutes } from './chatops';
import { ssiRootRoutes, ssiRoutes } from './ssi';
import { sdkPythonRootRoutes } from './sdk-python';
import { wireIntakeRoutes } from './wire-intake';
import { devtoolsRoutes } from './devtools';
import { devtoolsIntakeRoutes } from './devtools-intake';
import { kubernetesRoutes } from './kubernetes';
import { kubernetesIntakeRoutes } from './kubernetes-intake';
import { autofixRoutes } from './autofix';

const modules: Routes[] = [
  authRoutes,
  userRoutes,
  monitorRoutes,
  alertRoutes,
  serviceRoutes,
  policyRoutes,
  scheduleRoutes,
  channelRoutes,
  maintenanceRoutes,
  sloRoutes,
  statusPageRoutes,
  incidentRoutes,
  runnerRoutes,
  systemRoutes,
  metricsRoutes,
  logsRoutes,
  apmRoutes,
  rumRoutes,
  llmRoutes,
  queryRoutes,
  dashboardRoutes,
  powerpackRoutes,
  infrastructureRoutes,
  insightRoutes,
  intakeAdminRoutes,
  cloudRoutes,
  drainAdminRoutes,
  // Pillars built in parallel (one line per team; do not reorder).
  pagingRoutes,
  oncallRoutes,
  oncallImportRoutes,
  loadTestRoutes,
  certificateRoutes,
  syntheticsRoutes,
  rpaRoutes,
  workflowRoutes,
  replayRoutes,
  databaseRoutes,
  notebookRoutes,
  securityRoutes,
  caseRoutes,
  catalogRoutes,
  networkRoutes,
  costRoutes,
  pipelineRoutes,
  assistantRoutes,
  flagRoutes,
  appsecRoutes,
  subscriberRoutes,
  platformRoutes,
  packRoutes,
  analyticsRoutes,
  mobileRoutes,
  dataStreamRoutes,
  dataObsRoutes,
  postureRoutes,
  debuggerRoutes,
  chaosRoutes,
  gitopsRoutes,
  errorTrackingRoutes,
  fleetRoutes,
  usageRoutes,
  workloadRoutes,
  qualityRoutes,
  codeSecRoutes,
  explorerRoutes,
  optimizationRoutes,
  cloudMapRoutes,
  searchRoutes,
  profilingRoutes,
  mobileTestsRoutes,
  appBuilderRoutes,
  apiCatalogRoutes,
  aiopsRoutes,
  pluginsRoutes,
  gpuRoutes,
  agentRoutes,
  dashshareRoutes,
  genmetricsRoutes,
  promqlRoutes,
  serverlessRoutes,
  ddcompatRoutes,
  selfhostRoutes,
  chatopsRoutes,
  ssiRoutes,
  samplingRoutes,
  devtoolsRoutes,
  kubernetesRoutes,
  // These add their own body parsers, which stay scoped to their plugin.
  integrationRoutes,
  actionRoutes,
  awsRoutes,
  eventRoutes,
  gcpRoutes,
  azureRoutes,
  autofixRoutes,
];

const rootModules: Routes[] = [
  pagingRootRoutes,
  oncallRootRoutes,
  loadTestRootRoutes,
  certificateRootRoutes,
  syntheticsRootRoutes,
  rpaRootRoutes,
  workflowRootRoutes,
  replayRootRoutes,
  databaseRootRoutes,
  notebookRootRoutes,
  securityRootRoutes,
  caseRootRoutes,
  catalogRootRoutes,
  networkRootRoutes,
  costRootRoutes,
  pipelineRootRoutes,
  assistantRootRoutes,
  flagRootRoutes,
  appsecRootRoutes,
  subscriberRootRoutes,
  platformRootRoutes,
  packRootRoutes,
  analyticsRootRoutes,
  mobileRootRoutes,
  dataStreamRootRoutes,
  dataObsRootRoutes,
  postureRootRoutes,
  debuggerRootRoutes,
  chaosRootRoutes,
  gitopsRootRoutes,
  errorTrackingRootRoutes,
  fleetRootRoutes,
  usageRootRoutes,
  workloadRootRoutes,
  qualityRootRoutes,
  codeSecRootRoutes,
  explorerRootRoutes,
  optimizationRootRoutes,
  cloudMapRootRoutes,
  searchRootRoutes,
  mobileTestsRootRoutes,
  appBuilderRootRoutes,
  apiCatalogRootRoutes,
  aiopsRootRoutes,
  pluginsRootRoutes,
  gpuRootRoutes,
  agentRootRoutes,
  dashshareRootRoutes,
  genmetricsRootRoutes,
  promqlRootRoutes,
  serverlessRootRoutes,
  ddcompatRootRoutes,
  selfhostRootRoutes,
  chatopsRootRoutes,
  ssiRootRoutes,
  // Python SDK wheel download (GET /sdk/python), outside /api so the pip URL stays short.
  sdkPythonRootRoutes,
  // Agents, cloud templates and CI actions the setup guides download (GET /install/<name>).
  installRoutes,
  devtoolsIntakeRoutes,
  kubernetesIntakeRoutes,
];

/**
 * Mounts the REST API under /api/v1 plus root-level endpoints: compatibility (PagerDuty, Uptime
 * Kuma push), telemetry intake (OTLP, Datadog-compatible, Prometheus, Loki, Zipkin) and AWS
 * push endpoints (Data Firehose, EventBridge).
 */
export async function registerApi(app: FastifyInstance, deps: Deps): Promise<void> {
  await app.register(
    async (api) => {
      for (const routes of modules) await api.register(async (scope) => routes(scope, deps));
    },
    { prefix: '/api/v1' },
  );
  await app.register(async (scope) => compatRoutes(scope, deps));
  await app.register(async (scope) => intakeRoutes(scope, deps));
  await app.register(async (scope) => shippersIntakeRoutes(scope, deps));
  await app.register(async (scope) => drainRoutes(scope, deps), { prefix: '/drains' });
  await app.register(async (scope) => awsIntakeRoutes(scope, deps));
  // Wire protocols: Datadog tracers and Agent forwarding, Jaeger remote sampling (telemetry/wire).
  await app.register(async (scope) => wireIntakeRoutes(scope, deps));
  // Real User Monitoring: the browser SDK and its public event intake.
  await app.register(async (scope) => rumIntakeRoutes(scope, deps));
  // Root-level routes of the pillars (public pages, webhooks, intake), each in its own scope.
  for (const routes of rootModules) await app.register(async (scope) => routes(scope, deps));
  // Node.js SDK downloads (npm tarball built from packages/sdk-node).
  await app.register(async (scope) => sdkNodeRoutes(scope, deps));
  // Google Cloud and Azure push endpoints (own scopes: the key comes from the URL).
  await app.register(async (scope) => gcpIntakeRoutes(scope, deps));
  await app.register(async (scope) => azureIntakeRoutes(scope, deps));
}
