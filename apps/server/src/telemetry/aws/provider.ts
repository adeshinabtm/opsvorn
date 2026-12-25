// The "aws" cloud provider module: settings, "Test connection" (credentials and the permissions
// the poller needs) and polling.
import type { z } from 'zod';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { AWS_ACCOUNT_ID_RE, AWS_POLLING_ACTIONS, type AwsAccountConfig, parseArn } from '../../shared/aws';
import type { CloudAccountCheck } from '../../shared/cloud';
import type { CloudProviderModule, OpenCloudAccount } from '../cloud/registry';
import { describeAwsError, getCallerIdentity } from './client';
import { awsConfigSchema, awsSecretsSchema, parseAwsConfig } from './config';
import { AwsCredentialsError } from './credentials';
import { describeInstances, getMetricData, type ListedMetric, listMetrics, pollAwsAccount } from './poll';
import { accountCredentials, type AwsDeps, regionClient } from './session';

let runtimeDeps: AwsDeps = {};

/** Routes the module's AWS calls through another fetch (the dev script's fake AWS, tests). */
export function setAwsDeps(deps: AwsDeps): void {
  runtimeDeps = deps;
}

export type AwsPermission = (typeof AWS_POLLING_ACTIONS)[number];

export interface AwsPermissionCheck {
  action: AwsPermission;
  ok: boolean;
  message: string | null;
}

function explain(err: unknown, principal: string): string {
  if (err instanceof AwsCredentialsError) return err.message;
  return describeAwsError(err, { principal });
}

/** Checks the credentials (GetCallerIdentity) and each permission the enabled features need, in the first region. */
export async function testAwsAccount(ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal, deps: AwsDeps = runtimeDeps): Promise<CloudAccountCheck> {
  let config: AwsAccountConfig;
  try {
    config = parseAwsConfig(account.config);
  } catch (err) {
    return { ok: false, message: `Invalid settings: ${errorMessage(err)}` };
  }
  const creds = accountCredentials(ctx, account, config, deps);
  const region = config.regions[0]!;
  const client = regionClient(region, creds, config, deps, signal, { maxAttempts: 2, timeoutMs: 10_000 });
  const details: Record<string, unknown> = { region, principal: creds.principal, externalId: creds.externalId };

  let identity: { account: string; arn: string };
  try {
    identity = await getCallerIdentity(client);
  } catch (err) {
    if (signal.aborted) throw signal.reason ?? err;
    return { ok: false, message: explain(err, creds.basePrincipal), details };
  }
  details.awsAccountId = identity.account;
  details.arn = identity.arn;
  const who = `Connected to AWS account ${identity.account} as ${identity.arn}`;
  if (!config.polling) return { ok: true, message: `${who}. Polling is off: this account only pushes data.`, details: { ...details, permissions: [] } };

  const checks: AwsPermissionCheck[] = [];
  const probe = async <T>(action: AwsPermission, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      const value = await fn();
      checks.push({ action, ok: true, message: null });
      return value;
    } catch (err) {
      if (signal.aborted) throw signal.reason ?? err;
      checks.push({ action, ok: false, message: explain(err, creds.principal) });
      return undefined;
    }
  };
  const found: string[] = [];
  const now = deps.now?.() ?? Date.now();
  if (config.pollMetrics) {
    const ns = config.namespaces[0] ?? null;
    const listed = await probe('cloudwatch:ListMetrics', () => listMetrics(client, ns, 1));
    if (listed) found.push(`${listed.metrics.length.toLocaleString('en-US')}${listed.truncated ? '+' : ''} active metric${listed.metrics.length === 1 && !listed.truncated ? '' : 's'}${ns ? ` in ${ns}` : ''}`);
    const sample: ListedMetric = listed?.metrics[0] ?? { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: {} };
    const period = config.periodSeconds * 1000;
    const end = Math.floor(now / period) * period;
    await probe('cloudwatch:GetMetricData', () => getMetricData(client, [sample], end - 2 * period, end, config.periodSeconds));
  }
  if (config.collectResources) {
    const ec2 = await probe('ec2:DescribeInstances', () => describeInstances(client, { awsAccount: identity.account, filters: [], now, maxPages: 1 }));
    if (ec2) found.push(`${ec2.hosts.length.toLocaleString('en-US')}${ec2.truncated ? '+' : ''} running EC2 instance${ec2.hosts.length === 1 ? '' : 's'}`);
    await probe('tag:GetResources', () => client.json('tagging', 'ResourceGroupsTaggingAPI_20170126.GetResources', { ResourcesPerPage: 1 }));
  }
  details.permissions = checks;
  const failed = checks.filter((c) => !c.ok);
  details.missing = failed.map((c) => c.action);
  let message = `${who}${found.length ? `; found ${found.join(' and ')} in ${region}` : ''}.`;
  const expected = config.roleArn ? parseArn(config.roleArn)?.account : null;
  if (expected && expected !== identity.account) message += ` Note: the role is in account ${expected}.`;
  if (failed.length) {
    message = `${who}, but ${failed.length} of ${checks.length} checks failed. ${failed[0]!.message}`;
    return { ok: false, message, details };
  }
  if (config.regions.length > 1) message += ` The other ${config.regions.length - 1} region${config.regions.length === 2 ? ' is' : 's are'} checked by the first poll.`;
  return { ok: true, message, details };
}

export const awsModule: CloudProviderModule = {
  provider: 'aws',
  config: awsConfigSchema as unknown as z.ZodType<Record<string, unknown>>,
  secrets: awsSecretsSchema,
  externalId(config) {
    const roleArn = typeof config.roleArn === 'string' ? config.roleArn : '';
    const account = roleArn ? parseArn(roleArn)?.account : undefined;
    return account && AWS_ACCOUNT_ID_RE.test(account) ? account : null;
  },
  hostedProblem(config, secrets) {
    if (config.polling === false) return null;
    if (config.profile) return 'A credentials profile is a file on the Opsvorn server. Connect the account with an IAM role or an access key.';
    return config.roleArn || secrets.accessKeyId ? null : 'Connect the account with an IAM role or an access key.';
  },
  test: (ctx, account, signal) => testAwsAccount(ctx, account, signal),
  poll: (ctx, account, signal) => pollAwsAccount(ctx, account, parseAwsConfig(account.config), signal, runtimeDeps),
  // Hosts are "up" while seen in the last 3 minutes, so EC2 inventory is refreshed every minute;
  // metrics are only read when a new period has closed.
  intervalMs: () => 60_000,
  timeoutMs: 120_000,
};
