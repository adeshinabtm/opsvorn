// AWS resources of the connected AWS accounts (Cloud tab), listed with the Resource Groups Tagging
// API (GetResources): every tagged resource of every polled region, typed from its ARN. Accounts
// with polling or "Collect resources" turned off are skipped.
import { eq } from 'drizzle-orm';
import { cloudAccounts } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import { errorMessage } from '../../../lib/util';
import { parseArn } from '../../../shared/aws';
import type { EdgeInput, ResourceInput } from '../../../shared/cloudmap';
import { parseAwsConfig } from '../../aws/config';
import { accountCredentials, type AwsDeps, regionClient } from '../../aws/session';
import { normalizeAwsTags } from '../../aws/tags';
import { openCloudAccount } from '../../cloud/accounts';
import type { CollectOptions, ResourceSource } from '../registry';
import { clusterId } from './apm';
import { hostId } from './hosts';

/** An account's listing is reused for this long (GetResources is paginated and rate limited). */
export const AWS_CACHE_MS = 10 * 60_000;
/** Pages of 100 resources per region and collection. */
export const AWS_MAX_PAGES = 20;

interface GetResourcesOutput {
  PaginationToken?: string;
  ResourceTagMappingList?: Array<{ ResourceARN?: string; Tags?: Array<{ Key?: string; Value?: string }> }>;
}

interface Typed {
  type: string;
  name: string;
  cluster?: string;
}

const seg = (resource: string) => resource.split(/[/:]/);

/** The cloud map type and display name of an ARN's resource. */
export function typeOfArn(service: string, resource: string): Typed {
  const parts = seg(resource);
  const last = parts.at(-1) || resource;
  const kind = parts[0] ?? '';
  switch (service) {
    case 'ec2': {
      const types: Record<string, string> = {
        instance: 'aws.ec2.instance',
        vpc: 'aws.vpc',
        subnet: 'aws.subnet',
        'security-group': 'aws.security-group',
        volume: 'aws.ec2.volume',
        natgateway: 'aws.nat-gateway',
        'internet-gateway': 'aws.internet-gateway',
      };
      return { type: types[kind] ?? `aws.ec2.${kind || 'resource'}`, name: last };
    }
    case 'rds':
      return { type: kind === 'cluster' ? 'aws.rds.cluster' : kind === 'db' ? 'aws.rds.instance' : `aws.rds.${kind}`, name: last };
    case 'lambda':
      return { type: 'aws.lambda.function', name: parts[1] ?? last };
    case 's3':
      return { type: 'aws.s3.bucket', name: parts[0] ?? resource };
    case 'sqs':
      return { type: 'aws.sqs.queue', name: last };
    case 'sns':
      return { type: 'aws.sns.topic', name: last };
    case 'elasticloadbalancing':
      if (kind === 'targetgroup') return { type: 'aws.elb.target-group', name: parts[1] ?? last };
      // loadbalancer/app/<name>/<id>, loadbalancer/net/<name>/<id> or loadbalancer/<name> (classic)
      return { type: 'aws.elb.load-balancer', name: parts.length >= 4 ? parts[2]! : last };
    case 'eks':
      if (kind === 'nodegroup') return { type: 'aws.eks.nodegroup', name: parts[2] ?? last, cluster: parts[1] };
      if (kind === 'cluster') return { type: 'aws.eks.cluster', name: parts[1] ?? last };
      return { type: `aws.eks.${kind}`, name: last };
    case 'dynamodb':
      return { type: 'aws.dynamodb.table', name: parts[1] ?? last };
    case 'elasticache':
      return { type: 'aws.elasticache.cluster', name: parts[1] ?? last };
    case 'kinesis':
      return { type: 'aws.kinesis.stream', name: parts[1] ?? last };
    case 'es':
      return { type: 'aws.opensearch.domain', name: parts[1] ?? last };
    case 'redshift':
      return { type: 'aws.redshift.cluster', name: parts[1] ?? last };
    case 'cloudfront':
      return { type: 'aws.cloudfront.distribution', name: last };
    case 'route53':
      return { type: 'aws.route53.zone', name: last };
    case 'iam':
      return { type: kind === 'role' ? 'aws.iam.role' : `aws.iam.${kind}`, name: last };
    case 'kms':
      return { type: 'aws.kms.key', name: last };
    case 'secretsmanager':
      return { type: 'aws.secretsmanager.secret', name: (parts[1] ?? last).replace(/-[A-Za-z0-9]{6}$/, '') };
    case 'ecs':
      if (kind === 'service') return { type: 'aws.ecs.service', name: last, cluster: parts.length >= 3 ? parts[1] : undefined };
      return { type: kind === 'cluster' ? 'aws.ecs.cluster' : `aws.ecs.${kind}`, name: last };
    case 'ecr':
      return { type: 'aws.ecr.repository', name: parts.slice(1).join('/') || last };
    case 'autoscaling':
      return { type: 'aws.autoscaling.group', name: resource.split('autoScalingGroupName/')[1] ?? last };
    case 'apigateway':
      return { type: 'aws.apigateway.api', name: last };
    case 'kafka':
      return { type: 'aws.msk.cluster', name: parts[1] ?? last };
    case 'cloudwatch':
      return { type: 'aws.cloudwatch.alarm', name: parts.slice(1).join(':') || last };
    default:
      return { type: `aws.${service}${kind && parts.length > 1 ? `.${kind}` : ''}`, name: last };
  }
}

/** The resource of one ARN and its (normalized) tags; null for ARNs that cannot be parsed. */
export function awsResource(arn: string, rawTags: unknown, fallbackRegion: string): ResourceInput | null {
  const p = parseArn(arn);
  if (!p) return null;
  const t = typeOfArn(p.service, p.resource);
  const tags = normalizeAwsTags(rawTags);
  const region = p.region || (p.service === 's3' ? fallbackRegion : null);
  const r: ResourceInput = { id: arn, provider: 'aws', type: t.type, name: tags.name || t.name, account: p.account || null, region, tags };
  const aliases: string[] = [];
  if (t.type === 'aws.eks.cluster') aliases.push(clusterId(t.name), t.name);
  if (t.type === 'aws.ec2.instance' || t.type === 'aws.vpc' || t.type === 'aws.subnet' || t.type === 'aws.security-group') aliases.push(t.name);
  // CloudWatch reports EC2 hosts by instance id (the Name tag is not unique enough to merge on).
  if (t.type === 'aws.ec2.instance') aliases.push(hostId(t.name));
  if (t.type === 'aws.ecs.cluster') aliases.push(`aws:ecs:${p.region}:${p.account}:${t.name}`);
  if (aliases.length) r.aliases = aliases;
  if (t.type === 'aws.eks.nodegroup' && t.cluster) r.cluster = clusterId(t.cluster);
  if (t.type === 'aws.ecs.service' && t.cluster) r.cluster = `aws:ecs:${p.region}:${p.account}:${t.cluster}`;
  const kube = tags['aws_eks_cluster-name'] ?? tags['eks_cluster-name'] ?? tags['alpha.eksctl.io/cluster-name'];
  if (kube && !r.cluster && t.type !== 'aws.eks.cluster') r.cluster = clusterId(kube);
  return r;
}

interface CacheEntry {
  at: number;
  key: string;
  graph: { resources: ResourceInput[]; edges: EdgeInput[] };
}

const cache = new Map<string, CacheEntry>();

/** Forgets cached listings (tests). */
export function resetAwsResourceCache(): void {
  cache.clear();
}

let deps: AwsDeps = {};
/** Credentials and transport overrides (tests and the dev script). */
export function setAwsResourceDeps(next: AwsDeps): void {
  deps = next;
}

async function listAccount(ctx: Ctx, row: typeof cloudAccounts.$inferSelect, opts: CollectOptions) {
  const config = parseAwsConfig(row.config);
  const account = openCloudAccount(ctx, row);
  const creds = accountCredentials(ctx, account, config, deps);
  const byArn = new Map<string, ResourceInput>();
  let accountId = row.externalId ?? null;
  for (const region of config.regions) {
    const client = regionClient(region, creds, config, deps, opts.signal, { maxAttempts: 3 });
    let token: string | undefined;
    for (let page = 0; page < AWS_MAX_PAGES; page++) {
      const out = await client.json<GetResourcesOutput>('tagging', 'ResourceGroupsTaggingAPI_20170126.GetResources', { ResourcesPerPage: 100, ...(token ? { PaginationToken: token } : {}) });
      for (const m of out.ResourceTagMappingList ?? []) {
        if (!m.ResourceARN || byArn.has(m.ResourceARN)) continue;
        const r = awsResource(m.ResourceARN, m.Tags, region);
        if (!r) continue;
        accountId ??= r.account ?? null;
        for (const [k, v] of Object.entries(row.tags ?? {})) r.tags![k] ??= v;
        byArn.set(m.ResourceARN, r);
      }
      token = out.PaginationToken || undefined;
      if (!token) break;
    }
  }
  const resources = [...byArn.values()];
  if (accountId) {
    resources.push({ id: `aws:account:${accountId}`, provider: 'aws', type: 'aws.account', name: row.name, account: accountId, tags: { ...(row.tags ?? {}) }, aliases: [accountId] });
    for (const r of resources) r.account ??= accountId;
  }
  return { resources, edges: [] as EdgeInput[] };
}

export const awsSource: ResourceSource = {
  id: 'aws',
  label: 'AWS accounts',
  priority: 20,
  timeoutMs: 120_000,
  async collect(ctx, opts) {
    const accounts = await ctx.db.select().from(cloudAccounts).where(eq(cloudAccounts.provider, 'aws'));
    const resources: ResourceInput[] = [];
    const edges: EdgeInput[] = [];
    const failed: string[] = [];
    const live = new Set<string>();
    for (const row of accounts) {
      if (!row.enabled) continue;
      let config;
      try {
        config = parseAwsConfig(row.config);
      } catch {
        continue;
      }
      if (!config.polling || !config.collectResources) continue;
      live.add(row.id);
      const key = `${row.updatedAt?.getTime() ?? 0}`;
      let entry = cache.get(row.id);
      if (!entry || entry.key !== key || opts.force || opts.now - entry.at >= AWS_CACHE_MS || opts.now < entry.at) {
        try {
          entry = { at: opts.now, key, graph: await listAccount(ctx, row, opts) };
          cache.set(row.id, entry);
        } catch (err) {
          failed.push(`${row.name}: ${errorMessage(err)}`);
          continue;
        }
      }
      resources.push(...entry.graph.resources);
      edges.push(...entry.graph.edges);
    }
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
    if (failed.length) throw new Error(`AWS inventory failed for ${failed.join('; ')}`);
    return { resources, edges };
  },
};
