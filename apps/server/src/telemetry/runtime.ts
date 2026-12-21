// Background work contributed by the telemetry areas. The engine starts every area's loops and
// services alongside its own (see engine.ts). Each area owns its runtime.ts.
import type { Ctx } from '../engine/context';
import { cloudRuntime } from './cloud/runtime';
import { hostsRuntime } from './hosts/runtime';
import { insightsRuntime } from './insights/runtime';
import { intakeRuntime } from './intake/runtime';
import { llmRuntime } from './llm/runtime';
import { logsRuntime } from './logs/runtime';
import { metricsRuntime } from './metrics/runtime';
import { shippersRuntime } from './shippers/runtime';
import { syntheticsRuntime } from './synthetics/runtime';
import { rumRuntime } from './rum/runtime';
import { tracesRuntime } from './traces/runtime';
// Pillars built in parallel: one stub runtime per team, each filled in by its team.
import { pagingRuntime } from '../paging/runtime';
import { oncallRuntime } from '../oncall/runtime';
import { loadTestRuntime } from '../loadtest/runtime';
import { certsRuntime } from './certs/runtime';
import { rpaRuntime } from '../rpa/runtime';
import { workflowsRuntime } from '../workflows/runtime';
import { replayRuntime } from './replay/runtime';
import { dbmRuntime } from './dbm/runtime';
import { notebooksRuntime } from '../notebooks/runtime';
import { siemRuntime } from '../security/siem/runtime';
import { casesRuntime } from '../cases/runtime';
import { catalogRuntime } from './catalog/runtime';
import { networkRuntime } from './network/runtime';
import { costRuntime } from './cost/runtime';
import { pipelinesRuntime } from './pipelines/runtime';
import { assistantRuntime } from '../assistant/runtime';
import { flagsRuntime } from '../flags/runtime';
import { appsecRuntime } from '../security/appsec/runtime';
import { statusPagesRuntime } from '../statuspages/runtime';
import { platformRuntime } from '../platform/runtime';
import { packsRuntime } from './packs/runtime';
import { analyticsRuntime } from './analytics/runtime';
import { mobileRuntime } from './mobile/runtime';
import { dataStreamsRuntime } from './datastreams/runtime';
import { dataObsRuntime } from './dataobs/runtime';
import { postureRuntime } from '../security/posture/runtime';
import { debuggerRuntime } from './debugger/runtime';
import { chaosRuntime } from '../chaos/runtime';
import { gitopsRuntime } from '../gitops/runtime';
import { errorTrackingRuntime } from './errors/runtime';
import { sloRuntime } from '../slo/runtime';
import { fleetRuntime } from '../fleet/runtime';
import { meteringRuntime } from './metering/runtime';
import { workloadRuntime } from '../security/workload/runtime';
import { qualityRuntime } from '../quality/runtime';
import { codeSecRuntime } from '../security/code/runtime';
import { explorerRuntime } from './explorer/runtime';
import { optimizationRuntime } from './optimization/runtime';
import { cloudMapRuntime } from './cloudmap/runtime';
import { searchRuntime } from '../search/runtime';
import { profilingRuntime } from './profiling/runtime';
import { mobileTestsRuntime } from '../mobiletest/runtime';
import { appBuilderRuntime } from '../appbuilder/runtime';
import { apiCatalogRuntime } from './apicatalog/runtime';
import { aiopsRuntime } from '../aiops/runtime';
import { pluginsRuntime } from '../plugins/runtime';
import { gpuRuntime } from './gpu/runtime';
import { agentRuntime } from '../agent/runtime';
import { dashshareRuntime } from '../dashshare/runtime';
import { genmetricsRuntime } from './genmetrics/runtime';
import { promqlRuntime } from './promql/runtime';
import { serverlessRuntime } from './serverless/runtime';
import { ddcompatRuntime } from '../ddcompat/runtime';
import { selfhostRuntime } from '../selfhost/runtime';
import { chatopsRuntime } from '../chatops/runtime';
import { ssiRuntime } from '../ssi/runtime';
import { wireRuntime } from './wire/runtime';
import { devtoolsRuntime } from './devtools/runtime';
import { kubernetesRuntime } from './kubernetes/runtime';
import { autofixRuntime } from '../autofix/runtime';

export interface TelemetryLoop {
  name: string;
  /** Base interval; the engine scales it by config.tickScale. */
  intervalMs: number;
  /** Leader-only loops run on a single instance when several share a Postgres database. */
  leaderOnly: boolean;
  fn: () => Promise<unknown>;
  firstDelayMs?: number;
}

/** Long-lived listeners (e.g. a StatsD UDP socket) started on every instance. */
export interface TelemetryService {
  name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface TelemetryRuntime {
  loops(ctx: Ctx): TelemetryLoop[];
  services(ctx: Ctx): TelemetryService[];
}

const RUNTIMES: TelemetryRuntime[] = [
  intakeRuntime,
  metricsRuntime,
  logsRuntime,
  tracesRuntime,
  hostsRuntime,
  syntheticsRuntime,
  cloudRuntime,
  rumRuntime,
  insightsRuntime,
  llmRuntime,
  shippersRuntime,
  // Pillars built in parallel (one line per team; do not reorder).
  pagingRuntime,
  oncallRuntime,
  loadTestRuntime,
  certsRuntime,
  rpaRuntime,
  workflowsRuntime,
  replayRuntime,
  dbmRuntime,
  notebooksRuntime,
  siemRuntime,
  casesRuntime,
  catalogRuntime,
  networkRuntime,
  costRuntime,
  pipelinesRuntime,
  assistantRuntime,
  flagsRuntime,
  appsecRuntime,
  statusPagesRuntime,
  platformRuntime,
  packsRuntime,
  analyticsRuntime,
  mobileRuntime,
  dataStreamsRuntime,
  dataObsRuntime,
  postureRuntime,
  debuggerRuntime,
  chaosRuntime,
  gitopsRuntime,
  errorTrackingRuntime,
  sloRuntime,
  fleetRuntime,
  meteringRuntime,
  workloadRuntime,
  qualityRuntime,
  codeSecRuntime,
  explorerRuntime,
  optimizationRuntime,
  cloudMapRuntime,
  searchRuntime,
  profilingRuntime,
  mobileTestsRuntime,
  appBuilderRuntime,
  apiCatalogRuntime,
  aiopsRuntime,
  pluginsRuntime,
  gpuRuntime,
  agentRuntime,
  dashshareRuntime,
  genmetricsRuntime,
  promqlRuntime,
  serverlessRuntime,
  ddcompatRuntime,
  selfhostRuntime,
  chatopsRuntime,
  ssiRuntime,
  wireRuntime,
  devtoolsRuntime,
  kubernetesRuntime,
  autofixRuntime,
];

export function telemetryLoops(ctx: Ctx): TelemetryLoop[] {
  return RUNTIMES.flatMap((r) => r.loops(ctx));
}

export function telemetryServices(ctx: Ctx): TelemetryService[] {
  return RUNTIMES.flatMap((r) => r.services(ctx));
}
