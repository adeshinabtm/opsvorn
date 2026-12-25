// The Google Cloud cloud-account module: settings and credentials schemas, "Test connection", and
// the poll (Cloud Monitoring metrics of the selected services, plus Compute Engine instances →
// hosts).
import { z } from 'zod';
import type { Ctx } from '../../engine/context';
import type { CloudAccountCheck } from '../../shared/cloud';
import {
  GCP_DEFAULT_CONFIG,
  GCP_PREFIX_RE,
  GCP_PROJECT_RE,
  GCP_SA_EMAIL_RE,
  type GcpAccountConfig,
  gcpCostEstimate,
  gcpServiceLabel,
} from '../../shared/gcp';
import type { CloudProviderModule, OpenCloudAccount } from '../cloud/registry';
import { recordHosts } from '../hosts/store';
import { GcpTokenSource, gcpCredentialsFingerprint, keyProjectId, parseServiceAccountKey } from './auth';
import { computeHint, listInstances } from './compute';
import { AccountStates, blank, CloudApiError, CloudHttp, endpointUrlSchema, runLimited } from './http';
import { collectGcpMetrics, type GcpApi, type GcpMetricState, listDescriptors, monitoringHint, newGcpMetricState } from './monitoring';
import { pollDuration, pollStats } from './stats';

export const gcpConfigSchema = z
  .object({
    projectId: z.preprocess(
      blank,
      z.string().trim().toLowerCase().regex(GCP_PROJECT_RE, 'projectId is the project ID (not its name or number), like my-project-123').optional(),
    ),
    auth: z.enum(['service_account_key', 'metadata']).default(GCP_DEFAULT_CONFIG.auth),
    impersonate: z.preprocess(
      blank,
      z.string().trim().toLowerCase().regex(GCP_SA_EMAIL_RE, 'impersonate is a service account email like opsvorn@my-project.iam.gserviceaccount.com').optional(),
    ),
    metricPrefixes: z
      .array(z.string().trim().toLowerCase().regex(GCP_PREFIX_RE, 'metric prefixes look like compute.googleapis.com'))
      .min(1, 'choose at least one service')
      .max(50)
      .default(() => [...GCP_DEFAULT_CONFIG.metricPrefixes])
      .transform((list) => [...new Set(list.map((p) => p.replace(/\/+$/, '')))]),
    intervalSeconds: z.number().int().min(60).max(3600).default(GCP_DEFAULT_CONFIG.intervalSeconds),
    collectInstances: z.boolean().default(GCP_DEFAULT_CONFIG.collectInstances),
    endpointUrl: endpointUrlSchema,
  })
  .superRefine((c, issue) => {
    if (c.auth === 'metadata' && !c.projectId) issue.addIssue({ code: 'custom', path: ['projectId'], message: 'projectId is required with the metadata server' });
  });

export const gcpSecretsSchema = z.object({
  serviceAccountKey: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .superRefine((text, issue) => {
      try {
        parseServiceAccountKey(text);
      } catch (err) {
        issue.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    })
    .optional(),
});

interface GcpAccountState {
  http: CloudHttp;
  tokens: GcpTokenSource | null;
  /** Descriptors and cursors of `project`. */
  metrics: GcpMetricState;
  project: string | null;
}

const states = new AccountStates<GcpAccountState>(() => ({
  // Cloud Monitoring allows 6,000 time series reads a minute per project; stay well below.
  http: new CloudHttp({ ratePerMinute: 1200, burst: 50 }),
  tokens: null,
  metrics: newGcpMetricState(),
  project: null,
}));

function configOf(account: OpenCloudAccount): GcpAccountConfig {
  return gcpConfigSchema.parse(account.config) as GcpAccountConfig;
}

/** The project an account reads: the configured one, else the key's. */
export function gcpProjectOf(config: Pick<GcpAccountConfig, 'projectId'>, secrets: Record<string, string | undefined>): string | null {
  return config.projectId || keyProjectId(secrets.serviceAccountKey) || null;
}

function apiFor(account: OpenCloudAccount, config: GcpAccountConfig, signal: AbortSignal): { api: GcpApi; state: GcpAccountState; tokens: GcpTokenSource } {
  const projectId = gcpProjectOf(config, account.secrets);
  if (!projectId) throw new Error('Set the project ID: the service account key does not name a project.');
  const state = states.get(account.id);
  const spec = { auth: config.auth, key: config.auth === 'service_account_key' ? account.secrets.serviceAccountKey : undefined, impersonate: config.impersonate, endpointUrl: config.endpointUrl };
  if (!state.tokens || state.tokens.fingerprint !== gcpCredentialsFingerprint(spec)) state.tokens = new GcpTokenSource(spec, state.http);
  if (state.project !== projectId) {
    state.metrics = newGcpMetricState();
    state.project = projectId;
  }
  const tokens = state.tokens;
  return { api: { http: state.http, token: (s) => tokens.token(s), projectId, endpointUrl: config.endpointUrl, signal }, state, tokens };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * A poll's message: "Read 2,085 metric points of 16 metric types and 4 instances in 180 ms", or, when
 * Cloud Monitoring has published nothing new since the last poll, "No new metric points yet; read 4
 * instances (12 ms)". `instances` is null when the account doesn't list instances.
 */
export function gcpPollSummary(points: number, types: number, instances: number | null, ms: number): string {
  const vms = instances === null ? null : plural(instances, 'instance');
  if (points) return `Read ${plural(points, 'metric point')} of ${plural(types, 'metric type')}${vms ? ` and ${vms}` : ''} in ${pollDuration(ms)}`;
  return `No new metric points ${types ? `in ${plural(types, 'metric type')}` : 'yet'}${vms ? `; read ${vms}` : ''} (${pollDuration(ms)})`;
}

export async function testGcpAccount(_ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<CloudAccountCheck> {
  let config: GcpAccountConfig;
  let setup: ReturnType<typeof apiFor>;
  try {
    config = configOf(account);
    setup = apiFor(account, config, signal);
  } catch (err) {
    return { ok: false, message: message(err) };
  }
  const { api, state, tokens } = setup;
  try {
    await tokens.token(signal);
  } catch (err) {
    return { ok: false, message: `Could not sign in as ${tokens.principal}: ${message(err)}` };
  }

  const byPrefix = new Map<string, number>();
  const failures: Array<{ prefix: string; err: unknown }> = [];
  // Always ask Google (a cached failure would hide a permission that was just granted), and keep
  // the fresh lists for the next poll.
  const fresh = newGcpMetricState();
  await runLimited(config.metricPrefixes, 4, signal, async (prefix) => {
    try {
      byPrefix.set(prefix, (await listDescriptors(api, fresh, prefix)).defs.length);
    } catch (err) {
      failures.push({ prefix, err });
    }
  });
  if (signal.aborted) return { ok: false, message: 'The connection test timed out.' };
  for (const [prefix, entry] of fresh.descriptors) if (!entry.error) state.metrics.descriptors.set(prefix, entry);
  if (failures.length === config.metricPrefixes.length) return { ok: false, message: monitoringHint(failures[0]!.err, tokens.principal, api.projectId) };
  const warnings = failures.map((f) => `${gcpServiceLabel(f.prefix)}: ${monitoringHint(f.err, tokens.principal, api.projectId)}`);

  let instances: number | null = null;
  if (config.collectInstances) {
    try {
      instances = (await listInstances(api, { accountTags: account.tags })).hosts.length;
    } catch (err) {
      if (signal.aborted) return { ok: false, message: 'The connection test timed out.' };
      warnings.push(`Instances can't be listed: ${computeHint(err, tokens.principal, api.projectId)}`);
    }
  }

  const types = [...byPrefix.values()].reduce((a, b) => a + b, 0);
  const estimate = gcpCostEstimate({ prefixes: config.metricPrefixes.length, metricTypes: types, instances: config.collectInstances, intervalSeconds: config.intervalSeconds });
  const services = [...byPrefix]
    .sort((a, b) => b[1] - a[1])
    .map(([prefix, n]) => `${gcpServiceLabel(prefix)} ${n}`)
    .slice(0, 4);
  const found = [`${plural(types, 'metric type')} in ${plural(byPrefix.size, 'service')} (${services.join(', ')}${byPrefix.size > 4 ? ', …' : ''})`];
  if (instances !== null) found.push(plural(instances, 'Compute Engine instance'));
  const summary = `Connected to project ${api.projectId} as ${tokens.principal}: ${found.join(' and ')}.`;
  return {
    ok: true,
    message: warnings.length ? `${summary} ${warnings[0]}` : summary,
    details: { projectId: api.projectId, principal: tokens.principal, types, byPrefix: Object.fromEntries(byPrefix), instances, warnings, estimate },
  };
}

export async function pollGcpAccount(ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<{ records: number; message: string }> {
  const config = configOf(account);
  const { api, state, tokens } = apiFor(account, config, signal);
  states.prune(24 * 3600_000);
  const stats = pollStats(ctx, 'gcp', account.id);
  state.http.resetCounters();
  const started = Date.now();
  try {
    const metrics = await collectGcpMetrics(ctx, api, { prefixes: config.metricPrefixes, intervalSeconds: config.intervalSeconds, accountTags: account.tags, state: state.metrics, lastDataAt: account.lastDataAt });
    const warnings = [...metrics.warnings];
    let hosts = 0;
    let instances = 0;
    if (config.collectInstances) {
      try {
        const list = await listInstances(api, { accountTags: account.tags });
        instances = list.hosts.length;
        hosts = list.hosts.length ? await recordHosts(ctx, list.hosts) : 0;
        warnings.push(...list.warnings);
      } catch (err) {
        if (signal.aborted || (err instanceof CloudApiError && err.status === 401)) throw err;
        warnings.push(`Instances skipped: ${computeHint(err, tokens.principal, api.projectId)}`);
      }
    }
    if (metrics.okCalls === 0 && metrics.failedCalls > 0 && !hosts) {
      throw new Error(metrics.firstError ? monitoringHint(metrics.firstError, tokens.principal, api.projectId) : (warnings[0] ?? 'Every Cloud Monitoring request failed'));
    }
    const records = metrics.points + hosts;
    Object.assign(stats, {
      polls: stats.polls + 1,
      lastCalls: state.http.calls,
      calls: stats.calls + state.http.calls,
      throttled: stats.throttled + state.http.throttled,
      lastBillable: metrics.billable,
      records: stats.records + records,
      lastRecords: records,
      hosts: instances,
      reporting: metrics.byPrefix,
      remainingReads: null,
      lastPollAt: new Date().toISOString(),
      lastError: warnings[0] ?? null,
    });
    const summary = gcpPollSummary(metrics.points, metrics.read, config.collectInstances ? instances : null, Date.now() - started);
    return { records, message: warnings.length ? `${summary}; ${warnings[0]}` : summary };
  } catch (err) {
    Object.assign(stats, {
      polls: stats.polls + 1,
      lastCalls: state.http.calls,
      calls: stats.calls + state.http.calls,
      throttled: stats.throttled + state.http.throttled,
      lastPollAt: new Date().toISOString(),
      lastError: message(err),
    });
    if (err instanceof CloudApiError && err.status === 401) state.tokens?.invalidate();
    throw err;
  }
}

export const gcpModule: CloudProviderModule = {
  provider: 'gcp',
  config: gcpConfigSchema as unknown as z.ZodType<Record<string, unknown>>,
  secrets: gcpSecretsSchema as z.ZodType<Record<string, string>>,
  externalId: (config, secrets) => gcpProjectOf(config as Pick<GcpAccountConfig, 'projectId'>, secrets),
  hostedProblem: (config) => (config.auth === 'metadata' ? 'Sign in with a service account key of your project.' : null),
  test: testGcpAccount,
  poll: pollGcpAccount,
  intervalMs: (account) => configOf(account).intervalSeconds * 1000,
  timeoutMs: 110_000,
};
