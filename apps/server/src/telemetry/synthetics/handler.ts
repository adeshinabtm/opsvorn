// Runs one synthetic test run as a task of kind 'synthetics' ("Run now", recorder previews and CI
// batches), inside the server or on a private location's runner. Every finished step is reported as
// progress (browser steps with their JPEG screenshot), so the run page fills in live.
// Keep this module free of database imports: runners load it too.
import type { TaskHandler } from '../../runner/tasks';
import { runApiTest } from '../../checks/api';
import { runBrowserTest, type VisualImages } from '../../checks/browser';
import { runMobileTest } from '../../checks/mobile';
import { DEVICE_IDS, isSyntheticTestType, mobileDeviceMatches, type ApiConfig, type BrowserConfig, type CheckOutcome, type MobileTestConfig, type RunDevice, type SyntheticDetails, type SyntheticStepResult, type SyntheticTestType, type TestOverrides } from '../../shared/types';
import { resolveEnv } from './env';

/** What a run's task carries (see runs.ts). */
export interface RunPayload {
  runId: string;
  testId: string | null;
  type: SyntheticTestType;
  name: string;
  config: Record<string, unknown>;
  overrides?: TestOverrides;
  device?: RunDevice | null;
  timeoutMs: number;
}

/** Progress events the handler sends, in order. */
export type RunProgress =
  | { type: 'step'; index: number; total: number; result: SyntheticStepResult; screenshot?: string; visual?: VisualImages }
  | { type: 'attempt'; attempt: number };

/** What the handler resolves with (the task result). */
export interface RunTaskResult {
  status: CheckOutcome['status'];
  latencyMs: number;
  message: string;
  traceId?: string;
  details: SyntheticDetails;
  /** Index of the step whose screenshot is the run's main artifact. */
  artifactStep?: number;
  /** Fallback when the progress event's screenshot was not retained. */
  artifactBase64?: string;
}

function parsePayload(raw: Record<string, unknown>): RunPayload {
  const p = raw as unknown as RunPayload;
  if (!p || typeof p.runId !== 'string' || !isSyntheticTestType(p.type) || !p.config || typeof p.config !== 'object') {
    throw new Error('Invalid synthetic run payload');
  }
  return p;
}

export const handleTask: TaskHandler = async (task, io) => {
  const p = parsePayload(task.payload);
  const synthetics = { ...(p.testId ? { testId: p.testId } : {}), resultId: p.runId, location: task.locationId };
  const overrides = p.overrides ?? {};
  const timeoutMs = Math.max(1000, Math.min(p.timeoutMs || 60_000, task.timeoutMs));
  const env = await resolveEnv({ ...p.config, overrides: { variables: overrides.variables, headers: overrides.headers } });
  io.log(`Running ${p.type === 'api' ? 'API' : p.type === 'mobile' ? 'mobile app' : 'browser'} test "${p.name}"${p.device ? ` on ${p.device}` : ''} (${io.where === 'runner' ? 'private location runner' : 'server'})`, 'info');

  if (p.type === 'api') {
    const { outcome } = await runApiTest(p.config as unknown as ApiConfig, {
      timeoutMs,
      signal: io.signal,
      env,
      overrides,
      synthetics,
      onStep: (index, result) => {
        io.progress({ type: 'step', index, total: 0, result } satisfies RunProgress);
        io.log(`${result.status === 'passed' ? '✓' : result.status === 'skipped' ? '–' : '✗'} ${result.name}${result.error ? `: ${result.error}` : ''}`, result.status === 'failed' ? 'warn' : 'info');
      },
    });
    return { status: outcome.status, latencyMs: outcome.latencyMs, message: outcome.message, traceId: outcome.traceId, details: outcome.details } satisfies RunTaskResult;
  }

  if (p.type === 'mobile') {
    const config = p.config as unknown as MobileTestConfig;
    const configured = overrides.mobileDevices?.length ? overrides.mobileDevices : config.devices;
    const selected = p.device ? configured?.find((d) => mobileDeviceMatches(d, p.device!, config.platform)) : undefined;
    if (p.device && configured?.length && !selected) throw new Error(`Unknown mobile device ${p.device}`);
    const devices = selected ? [selected] : p.device ? [{ name: p.device }] : overrides.mobileDevices;
    const result = await runMobileTest(config, {
      timeoutMs,
      signal: io.signal,
      env,
      overrides: { variables: overrides.variables, headers: overrides.headers, cookies: overrides.cookies, startUrl: overrides.startUrl, startUrlSubstitution: overrides.startUrlSubstitution, app: overrides.app, ...(devices ? { devices } : {}) },
      synthetics,
      onStep: (event) => {
        io.progress({ type: 'step', index: event.index, total: event.total, result: event.result, screenshot: event.screenshot } satisfies RunProgress);
        const r = event.result;
        io.log(`${r.status === 'passed' ? '✓' : r.status === 'skipped' ? '–' : '✗'} ${r.name}${r.error ? `: ${r.error}` : ''}`, r.status === 'failed' ? 'warn' : 'info');
      },
    });
    const { artifactBase64, ...outcome } = result.outcome;
    const artifactParts = result.artifactKey?.split('/').map(Number);
    const artifactStep = artifactParts ? artifactParts[0]! * (config.steps.length + 1) + artifactParts[1]! : undefined;
    return { status: outcome.status, latencyMs: outcome.latencyMs, message: outcome.message, traceId: outcome.traceId, details: outcome.details, ...(artifactStep !== undefined && Number.isFinite(artifactStep) ? { artifactStep, ...(artifactBase64 ? { artifactBase64 } : {}) } : {}) } satisfies RunTaskResult;
  }

  const config = p.config as unknown as BrowserConfig;
  const selected = p.device ? DEVICE_IDS.find((d) => d === p.device) : undefined;
  const devices = selected ? [selected] : overrides.devices;
  const result = await runBrowserTest(config, {
    timeoutMs,
    browserPath: io.browserPath,
    signal: io.signal,
    env,
    overrides: { ...overrides, ...(devices ? { devices } : {}) },
    synthetics,
    onStep: (event) => {
      io.progress({ type: 'step', index: event.index, total: event.total, result: event.result, screenshot: event.screenshot, ...(event.visual ? { visual: event.visual } : {}) } satisfies RunProgress);
      const r = event.result;
      io.log(`${r.status === 'passed' ? '✓' : r.status === 'skipped' ? '–' : '✗'} ${r.name}${r.error ? `: ${r.error}` : ''}`, r.status === 'failed' ? 'warn' : 'info');
    },
  });
  const { artifactBase64, ...outcome } = result.outcome;
  const artifactStep = result.artifactKey ? Number(result.artifactKey.split('/')[1]) : undefined;
  return {
    status: outcome.status,
    latencyMs: outcome.latencyMs,
    message: outcome.message,
    traceId: outcome.traceId,
    details: outcome.details,
    ...(artifactStep !== undefined && Number.isFinite(artifactStep) ? { artifactStep, ...(artifactBase64 ? { artifactBase64 } : {}) } : {}),
  } satisfies RunTaskResult;
};
