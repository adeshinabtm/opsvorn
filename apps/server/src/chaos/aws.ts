// The real cloud API for chaos faults on AWS: EC2 instance actions over the query protocol and AWS FIS
// experiments over REST-JSON, signed with each cloud account's own credentials (access key, profile
// or server chain, with its role assumed on top) through the AWS integration's client.
import type { Ctx } from '../engine/context';
import { type AwsClient, flattenQuery } from '../telemetry/aws/client';
import { parseAwsConfig } from '../telemetry/aws/config';
import { accountCredentials, type AwsDeps, regionClient } from '../telemetry/aws/session';
import { child, members, textOf } from '../telemetry/aws/xml';
import type { OpenCloudAccount } from '../telemetry/cloud/registry';
import type { ChaosCloudApi, Ec2Instance, FisExperiment } from './cloud';

const MAX_PAGES = 20;
const CALL_TIMEOUT_MS = 120_000;

interface FisWire {
  experiment?: { id?: string; state?: { status?: string; reason?: string } };
}

function clientFor(ctx: Ctx, account: OpenCloudAccount, region: string, deps: AwsDeps): AwsClient {
  if (account.provider !== 'aws') throw new Error(`Cloud account "${account.name}" is not an AWS account`);
  const config = parseAwsConfig(account.config);
  return regionClient(region, accountCredentials(ctx, account, config, deps), config, deps, AbortSignal.timeout(CALL_TIMEOUT_MS), { maxAttempts: 3 });
}

const fisExperiment = (wire: FisWire, fallbackId: string): FisExperiment => ({
  experimentId: wire.experiment?.id ?? fallbackId,
  state: wire.experiment?.state?.status ?? 'unknown',
  reason: wire.experiment?.state?.reason ?? null,
});

export function awsChaosApi(deps: AwsDeps = {}): ChaosCloudApi {
  const instanceAction = async (ctx: Ctx, account: OpenCloudAccount, region: string, action: string, ids: string[]) => {
    if (!ids.length) return;
    await clientFor(ctx, account, region, deps).query('ec2', action, flattenQuery({ InstanceId: ids }, 'ec2'));
  };
  return {
    aws: {
      async describeInstances(ctx, account, region, tags) {
        const client = clientFor(ctx, account, region, deps);
        const filters = Object.entries(tags).map(([name, value]) => ({ Name: `tag:${name}`, Value: [value] }));
        const out: Ec2Instance[] = [];
        let token: string | undefined;
        let pages = 0;
        do {
          const doc = await client.query('ec2', 'DescribeInstances', flattenQuery({ Filter: filters, MaxResults: 1000, NextToken: token }, 'ec2'));
          const root = child(doc, 'DescribeInstancesResponse');
          for (const reservation of members(child(root, 'reservationSet'))) {
            for (const inst of members(child(reservation, 'instancesSet'))) {
              const instanceId = textOf(inst, 'instanceId');
              if (!instanceId) continue;
              const instanceTags: Record<string, string> = {};
              for (const tag of members(child(inst, 'tagSet'))) {
                const key = textOf(tag, 'key');
                if (key) instanceTags[key] = textOf(tag, 'value') ?? '';
              }
              out.push({
                instanceId,
                name: instanceTags.Name ?? null,
                state: textOf(inst, 'instanceState/name') ?? 'unknown',
                tags: instanceTags,
                az: textOf(inst, 'placement/availabilityZone') ?? null,
              });
            }
          }
          token = textOf(root, 'nextToken') || undefined;
        } while (token && ++pages < MAX_PAGES);
        return out;
      },
      stopInstances: (ctx, account, region, ids) => instanceAction(ctx, account, region, 'StopInstances', ids),
      startInstances: (ctx, account, region, ids) => instanceAction(ctx, account, region, 'StartInstances', ids),
      rebootInstances: (ctx, account, region, ids) => instanceAction(ctx, account, region, 'RebootInstances', ids),
      terminateInstances: (ctx, account, region, ids) => instanceAction(ctx, account, region, 'TerminateInstances', ids),
      async startFisExperiment(ctx, account, region, templateId, clientToken) {
        const wire = await clientFor(ctx, account, region, deps).rest<FisWire>('fis', 'StartExperiment', 'POST', '/experiments', {
          clientToken,
          experimentTemplateId: templateId,
          tags: { 'opsvorn:chaos': 'true' },
        });
        return fisExperiment(wire, '');
      },
      async getFisExperiment(ctx, account, region, experimentId) {
        const wire = await clientFor(ctx, account, region, deps).rest<FisWire>('fis', 'GetExperiment', 'GET', `/experiments/${encodeURIComponent(experimentId)}`);
        return fisExperiment(wire, experimentId);
      },
      async stopFisExperiment(ctx, account, region, experimentId) {
        const wire = await clientFor(ctx, account, region, deps).rest<FisWire>('fis', 'StopExperiment', 'DELETE', `/experiments/${encodeURIComponent(experimentId)}`);
        return fisExperiment(wire, experimentId);
      },
    },
  };
}
