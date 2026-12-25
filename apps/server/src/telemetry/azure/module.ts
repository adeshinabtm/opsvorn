// The Azure cloud-account module: settings and credentials schemas, "Test connection", and the
// poll (platform metrics of the selected resource types, plus virtual machines → hosts).
import { z } from 'zod';
import type { Ctx } from '../../engine/context';
import {
  AZURE_DEFAULT_CONFIG,
  AZURE_GUID_RE,
  AZURE_RESOURCE_TYPE_RE,
  type AzureAccountConfig,
  azureCallsPerPoll,
  azureCostEstimate,
  azureResourceLabel,
} from '../../shared/azure';
import type { CloudAccountCheck } from '../../shared/cloud';
import type { CloudProviderModule, OpenCloudAccount } from '../cloud/registry';
import { AccountStates, blank, CloudApiError, CloudHttp, endpointUrlSchema } from '../gcp/http';
import { pollDuration, pollStats } from '../gcp/stats';
import { recordHosts } from '../hosts/store';
import { ARM_SCOPE, AzureTokenSource, azureCredentialsFingerprint } from './auth';
import { type AzureApi, type AzureMetricState, collectAzureMetrics, listResources, newAzureMetricState } from './metrics';
import { listVirtualMachines } from './vms';

const guid = (what: string) =>
  z
    .string()
    .trim()
    .regex(AZURE_GUID_RE, `${what} must be a GUID like 00000000-0000-0000-0000-000000000000`)
    .transform((s) => s.toLowerCase());

export const azureConfigSchema = z
  .object({
    subscriptionId: guid('subscriptionId'),
    tenantId: z.preprocess(
      blank,
      z
        .string()
        .trim()
        .regex(/^([0-9a-fA-F-]{36}|[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,})$/, 'tenantId must be the directory GUID or a domain like contoso.onmicrosoft.com')
        .transform((s) => s.toLowerCase())
        .optional(),
    ),
    clientId: z.preprocess(blank, guid('clientId').optional()),
    auth: z.enum(['client_secret', 'managed_identity', 'workload_identity']).default(AZURE_DEFAULT_CONFIG.auth),
    resourceTypes: z
      .array(z.string().trim().toLowerCase().regex(AZURE_RESOURCE_TYPE_RE, 'resource types look like microsoft.compute/virtualmachines'))
      .min(1, 'choose at least one resource type')
      .max(100)
      .default(() => [...AZURE_DEFAULT_CONFIG.resourceTypes])
      .transform((list) => [...new Set(list)]),
    resourceGroups: z
      .array(z.string().trim().toLowerCase().min(1).max(90))
      .max(100)
      .default(() => [])
      .transform((list) => [...new Set(list)]),
    resourceTags: z
      .record(z.string().trim().min(1).max(512), z.string().max(256))
      .default(() => ({}))
      .refine((tags) => Object.keys(tags).length <= 20, 'at most 20 resource tags'),
    intervalSeconds: z.number().int().min(60).max(3600).default(AZURE_DEFAULT_CONFIG.intervalSeconds),
    backfillMinutes: z.number().int().min(0).max(360).default(AZURE_DEFAULT_CONFIG.backfillMinutes),
    collectVirtualMachines: z.boolean().default(AZURE_DEFAULT_CONFIG.collectVirtualMachines),
    endpointUrl: endpointUrlSchema,
  })
  .superRefine((c, issue) => {
    if (c.auth === 'client_secret' && !c.tenantId) issue.addIssue({ code: 'custom', path: ['tenantId'], message: 'tenantId is required with a client secret' });
    if (c.auth === 'client_secret' && !c.clientId) issue.addIssue({ code: 'custom', path: ['clientId'], message: 'clientId is required with a client secret' });
  });

export const azureSecretsSchema = z.object({
  clientSecret: z.string().trim().min(1).max(2000).optional(),
});

interface AzureAccountState {
  http: CloudHttp;
  tokens: AzureTokenSource | null;
  /** The subscription the metric state and the remaining-reads reading belong to. */
  subscriptionId: string | null;
  metrics: AzureMetricState;
  remainingReads: number | null;
}

const READS_HEADER = 'x-ms-ratelimit-remaining-subscription-reads';

const states = new AccountStates<AzureAccountState>(() => {
  const state: AzureAccountState = { http: null as unknown as CloudHttp, tokens: null, subscriptionId: null, metrics: newAzureMetricState(), remainingReads: null };
  state.http = new CloudHttp({
    // ARM allows a 250-request burst refilled at 25/s per subscription and region; stay well below.
    ratePerMinute: 1200,
    burst: 100,
    onResponse(res) {
      const v = res.headers.get(READS_HEADER);
      if (v !== null && Number.isFinite(Number(v))) state.remainingReads = Number(v);
    },
  });
  return state;
});

function configOf(account: OpenCloudAccount): AzureAccountConfig {
  return azureConfigSchema.parse(account.config) as AzureAccountConfig;
}

function apiFor(account: OpenCloudAccount, config: AzureAccountConfig, signal: AbortSignal): { api: AzureApi; state: AzureAccountState; tokens: AzureTokenSource } {
  const state = states.get(account.id);
  const spec = { auth: config.auth, tenantId: config.tenantId, clientId: config.clientId, clientSecret: account.secrets.clientSecret, endpointUrl: config.endpointUrl };
  if (!state.tokens || state.tokens.fingerprint !== azureCredentialsFingerprint(spec)) state.tokens = new AzureTokenSource(spec, state.http);
  if (state.subscriptionId !== config.subscriptionId) {
    state.metrics = newAzureMetricState();
    state.remainingReads = null;
    state.subscriptionId = config.subscriptionId;
  }
  const tokens = state.tokens;
  return { api: { http: state.http, token: (scope, s) => tokens.token(scope, s), subscriptionId: config.subscriptionId, endpointUrl: config.endpointUrl, signal }, state, tokens };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Explains the setup mistakes behind a failed ARM or metrics call. */
function accessHint(err: unknown, who: string, subscriptionId: string): string {
  if (err instanceof CloudApiError && (err.code === 'MissingSubscriptionRegistration' || err.code === 'SubscriptionNotRegistered' || /not registered to use namespace '?microsoft\.insights/i.test(err.message))) {
    return `Subscription ${subscriptionId} is not registered for Azure Monitor: register the resource provider (az provider register --namespace Microsoft.Insights --subscription ${subscriptionId}). (${err.message})`;
  }
  if (err instanceof CloudApiError && (err.status === 403 || err.status === 404 || err.code === 'AuthorizationFailed' || err.code === 'SubscriptionNotFound')) {
    return `${who[0]!.toUpperCase()}${who.slice(1)} can't read subscription ${subscriptionId}: assign it the Monitoring Reader role on the subscription (az role assignment create --assignee <client id> --role "Monitoring Reader" --scope /subscriptions/${subscriptionId}). (${err.message})`;
  }
  return message(err);
}

/** The error with the role hint in its message (keeping the status, so a 401 still refreshes the token). */
function withHint(err: unknown, who: string, subscriptionId: string): unknown {
  if (!(err instanceof CloudApiError)) return err;
  const hinted = accessHint(err, who, subscriptionId);
  return hinted === err.message ? err : new CloudApiError(hinted, err.status, err.code);
}

export async function testAzureAccount(_ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<CloudAccountCheck> {
  let config: AzureAccountConfig;
  let setup: ReturnType<typeof apiFor>;
  try {
    config = configOf(account);
    setup = apiFor(account, config, signal);
  } catch (err) {
    return { ok: false, message: message(err) };
  }
  const { api, tokens } = setup;
  // Sign in afresh: a cached token would hide a secret deleted since it was issued.
  tokens.invalidate();
  try {
    await tokens.token(ARM_SCOPE, signal);
  } catch (err) {
    return { ok: false, message: `Could not sign in as ${tokens.principal}: ${message(err)}` };
  }
  let subscription: { displayName?: string; state?: string } | null;
  try {
    const res = await api.http.request<{ displayName?: string; state?: string }>(
      `${(config.endpointUrl ?? 'https://management.azure.com').replace(/\/+$/, '')}/subscriptions/${encodeURIComponent(config.subscriptionId)}?api-version=2022-12-01`,
      { headers: { authorization: `Bearer ${await tokens.token(ARM_SCOPE, signal)}` }, signal, what: 'read the subscription' },
    );
    subscription = res.body;
  } catch (err) {
    return { ok: false, message: accessHint(err, tokens.principal, config.subscriptionId) };
  }
  if (subscription?.state && subscription.state !== 'Enabled') {
    return { ok: false, message: `Subscription "${subscription.displayName ?? config.subscriptionId}" is ${subscription.state}: Azure Monitor has no data for it.` };
  }
  let resources: Awaited<ReturnType<typeof listResources>>;
  try {
    resources = await listResources(api, config);
  } catch (err) {
    return { ok: false, message: accessHint(err, tokens.principal, config.subscriptionId) };
  }
  const byType = new Map<string, { resources: number; regions: Set<string> }>();
  for (const r of resources.resources) {
    const t = byType.get(r.type) ?? { resources: 0, regions: new Set<string>() };
    t.resources++;
    t.regions.add(r.region);
    byType.set(r.type, t);
  }
  // A rough estimate assuming 30 metrics per type (definitions are read on the first poll).
  const groups = [...byType.values()].flatMap((t) => [...t.regions].map(() => Math.ceil(t.resources / t.regions.size)));
  const callsPerPoll = azureCallsPerPoll(groups, groups.map(() => 30));
  const cost = azureCostEstimate(callsPerPoll, config.intervalSeconds);
  const name = subscription?.displayName ? `"${subscription.displayName}"` : config.subscriptionId;
  const types = [...byType]
    .sort((a, b) => b[1].resources - a[1].resources)
    .map(([type, t]) => `${azureResourceLabel(type)} ${t.resources.toLocaleString('en-US')}`);
  const found = resources.resources.length
    ? `${plural(resources.resources.length, 'resource')} to poll (${types.slice(0, 4).join(', ')}${types.length > 4 ? ', …' : ''})`
    : `no resources of the selected types (${plural(resources.total, 'resource')} in the subscription)`;
  return {
    ok: true,
    message: `Connected to subscription ${name} as ${tokens.principal}: ${found}.`,
    details: {
      subscription: subscription?.displayName ?? null,
      resources: resources.resources.length,
      total: resources.total,
      byType: Object.fromEntries([...byType].map(([type, t]) => [type, t.resources])),
      estimate: cost,
    },
  };
}

export async function pollAzureAccount(ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<{ records: number; message: string }> {
  const config = configOf(account);
  const { api, state, tokens } = apiFor(account, config, signal);
  states.prune(24 * 3600_000);
  const stats = pollStats(ctx, 'azure', account.id);
  state.http.resetCounters();
  const started = Date.now();
  try {
    const metrics = await collectAzureMetrics(ctx, api, { config, accountTags: account.tags, state: state.metrics, lastDataAt: account.lastDataAt });
    const warnings = [...metrics.warnings];
    let hosts = 0;
    let vmCount = 0;
    if (config.collectVirtualMachines) {
      try {
        const vms = await listVirtualMachines({ ...api, accountTags: account.tags, resourceGroups: config.resourceGroups });
        vmCount = vms.hosts.length;
        hosts = vms.hosts.length ? await recordHosts(ctx, vms.hosts) : 0;
        warnings.push(...vms.warnings);
      } catch (err) {
        if (signal.aborted || (err instanceof CloudApiError && err.status === 401)) throw err;
        warnings.push(`Virtual machines skipped: ${message(err)}`);
      }
    }
    if (metrics.okCalls === 0 && metrics.failedCalls > 0 && !hosts) {
      throw metrics.firstError ? withHint(metrics.firstError, tokens.principal, config.subscriptionId) : new Error(warnings[0] ?? 'Every Azure Monitor metric request failed');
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
      hosts: vmCount,
      reporting: metrics.byType.map((t) => ({ key: t.key, label: azureResourceLabel(t.key), count: t.count })),
      remainingReads: state.remainingReads,
      lastPollAt: new Date().toISOString(),
      lastError: warnings[0] ?? null,
    });
    // Azure Monitor publishes each minute a few minutes late, so a poll right after another reads nothing.
    const parts = [`${metrics.points ? `Read ${plural(metrics.points, 'metric point')}` : 'No new metric points'} from ${plural(metrics.resources, 'resource')}`];
    if (config.collectVirtualMachines) parts.push(plural(vmCount, 'virtual machine'));
    const summary = `${parts.join(' and ')} in ${pollDuration(Date.now() - started)}`;
    return { records, message: warnings.length ? `${summary}; ${warnings[0]}` : summary };
  } catch (caught) {
    const err = withHint(caught, tokens.principal, config.subscriptionId);
    Object.assign(stats, {
      polls: stats.polls + 1,
      lastCalls: state.http.calls,
      calls: stats.calls + state.http.calls,
      throttled: stats.throttled + state.http.throttled,
      remainingReads: state.remainingReads,
      lastPollAt: new Date().toISOString(),
      lastError: message(err),
    });
    if (err instanceof CloudApiError && err.status === 401) state.tokens?.invalidate();
    throw err;
  }
}

export const azureModule: CloudProviderModule = {
  provider: 'azure',
  config: azureConfigSchema as unknown as z.ZodType<Record<string, unknown>>,
  secrets: azureSecretsSchema as z.ZodType<Record<string, string>>,
  externalId: (config) => (typeof config.subscriptionId === 'string' ? config.subscriptionId : null),
  hostedProblem: (config) => (config.auth === 'client_secret' ? null : 'Sign in with an app registration of your tenant and its client secret.'),
  test: testAzureAccount,
  poll: pollAzureAccount,
  intervalMs: (account) => configOf(account).intervalSeconds * 1000,
  timeoutMs: 110_000,
};
