// AWS resource tags: loaded with the Resource Groups Tagging API (GetResources), matched to
// CloudWatch dimensions (an EC2 instance ARN ↔ InstanceId, a Lambda function ARN ↔ FunctionName…)
// so metrics carry the tags of their resource, and used by the account's tag filters.
import { parseArn } from '../../shared/aws';
import type { AwsClient } from './client';

/** Tags of the resources in one account and region, by dimension key ("InstanceId=i-0abc"). */
export interface ResourceTagIndex {
  region: string;
  loadedAt: number;
  byKey: Map<string, Record<string, string>>;
  resources: number;
  /** The listing stopped at the page limit. */
  truncated: boolean;
}

/** Tag keys that would clash with the tags Opsvorn sets itself. */
const RESERVED_KEYS = new Set(['host', 'region', 'aws_account']);
const MAX_TAGS_PER_RESOURCE = 30;

/** "Environment" → "environment", "aws:cloudformation:stack-name" → "aws_cloudformation_stack-name". */
export function normalizeAwsTagKey(raw: string): string | null {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.\-/@]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100);
  return key && !RESERVED_KEYS.has(key) ? key : null;
}

export function normalizeAwsTags(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(list)) return out;
  let n = 0;
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const { Key, Value, key: k2, value: v2 } = t as Record<string, unknown>;
    const rawKey = typeof Key === 'string' ? Key : typeof k2 === 'string' ? k2 : null;
    const rawValue = typeof Value === 'string' ? Value : typeof v2 === 'string' ? v2 : '';
    const key = rawKey ? normalizeAwsTagKey(rawKey) : null;
    if (!key) continue;
    out[key] = rawValue.trim().slice(0, 200);
    if (++n >= MAX_TAGS_PER_RESOURCE) break;
  }
  return out;
}

// ---------------------------------------------------------------- ARN ↔ CloudWatch dimensions

/** Dimensions that identify a taggable resource (metrics with one of them are subject to tag filters). */
export const RESOURCE_DIMENSIONS = new Set([
  'InstanceId',
  'VolumeId',
  'NatGatewayId',
  'DBInstanceIdentifier',
  'DBClusterIdentifier',
  'FunctionName',
  'QueueName',
  'TopicName',
  'TableName',
  'LoadBalancer',
  'LoadBalancerName',
  'TargetGroup',
  'CacheClusterId',
  'ReplicationGroupId',
  'BucketName',
  'StreamName',
  'DeliveryStreamName',
  'StateMachineArn',
  'ClusterName',
  'ServiceName',
  'DomainName',
  'AutoScalingGroupName',
  'FileSystemId',
  'DistributionId',
  'HealthCheckId',
  'Cluster Name',
  'ApiId',
  'RuleName',
  'LogGroupName',
]);

const key = (pairs: Array<[string, string]>) =>
  pairs
    .slice()
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('|');

/** The CloudWatch dimensions an ARN corresponds to, as an index key (null when not mapped). */
export function arnDimensionKey(arn: string): string | null {
  const a = parseArn(arn);
  if (!a) return null;
  const r = a.resource;
  let m: RegExpExecArray | null;
  switch (a.service) {
    case 'ec2':
      if ((m = /^instance\/(.+)$/.exec(r))) return key([['InstanceId', m[1]!]]);
      if ((m = /^volume\/(.+)$/.exec(r))) return key([['VolumeId', m[1]!]]);
      if ((m = /^natgateway\/(.+)$/.exec(r))) return key([['NatGatewayId', m[1]!]]);
      return null;
    case 'rds':
      if ((m = /^db:(.+)$/.exec(r))) return key([['DBInstanceIdentifier', m[1]!]]);
      if ((m = /^cluster:(.+)$/.exec(r))) return key([['DBClusterIdentifier', m[1]!]]);
      return null;
    case 'lambda':
      if ((m = /^function:([^:]+)$/.exec(r))) return key([['FunctionName', m[1]!]]);
      return null;
    case 'sqs':
      return r && !r.includes('/') ? key([['QueueName', r]]) : null;
    case 'sns':
      return r && !r.includes(':') ? key([['TopicName', r]]) : null;
    case 'dynamodb':
      if ((m = /^table\/([^/]+)$/.exec(r))) return key([['TableName', m[1]!]]);
      return null;
    case 'elasticloadbalancing':
      if ((m = /^loadbalancer\/((?:app|net|gwy)\/.+)$/.exec(r))) return key([['LoadBalancer', m[1]!]]);
      if ((m = /^loadbalancer\/([^/]+)$/.exec(r))) return key([['LoadBalancerName', m[1]!]]);
      if ((m = /^(targetgroup\/.+)$/.exec(r))) return key([['TargetGroup', m[1]!]]);
      return null;
    case 'elasticache':
      if ((m = /^cluster:(.+)$/.exec(r))) return key([['CacheClusterId', m[1]!]]);
      if ((m = /^replicationgroup:(.+)$/.exec(r))) return key([['ReplicationGroupId', m[1]!]]);
      return null;
    case 's3':
      return r && !r.includes('/') ? key([['BucketName', r]]) : null;
    case 'kinesis':
      if ((m = /^stream\/([^/]+)$/.exec(r))) return key([['StreamName', m[1]!]]);
      return null;
    case 'firehose':
      if ((m = /^deliverystream\/(.+)$/.exec(r))) return key([['DeliveryStreamName', m[1]!]]);
      return null;
    case 'states':
      return /^stateMachine:/.test(r) ? key([['StateMachineArn', arn]]) : null;
    case 'ecs':
      if ((m = /^cluster\/(.+)$/.exec(r))) return key([['ClusterName', m[1]!]]);
      if ((m = /^service\/([^/]+)\/(.+)$/.exec(r))) return key([['ClusterName', m[1]!], ['ServiceName', m[2]!]]);
      return null;
    case 'es':
      if ((m = /^domain\/(.+)$/.exec(r))) return key([['DomainName', m[1]!]]);
      return null;
    case 'autoscaling':
      if ((m = /autoScalingGroupName\/(.+)$/.exec(r))) return key([['AutoScalingGroupName', m[1]!]]);
      return null;
    case 'elasticfilesystem':
      if ((m = /^file-system\/(.+)$/.exec(r))) return key([['FileSystemId', m[1]!]]);
      return null;
    case 'cloudfront':
      if ((m = /^distribution\/(.+)$/.exec(r))) return key([['DistributionId', m[1]!]]);
      return null;
    case 'route53':
      if ((m = /^healthcheck\/(.+)$/.exec(r))) return key([['HealthCheckId', m[1]!]]);
      return null;
    case 'kafka':
      if ((m = /^cluster\/([^/]+)\//.exec(r))) return key([['Cluster Name', m[1]!]]);
      return null;
    case 'apigateway':
      if ((m = /^\/apis\/([^/]+)$/.exec(r))) return key([['ApiId', m[1]!]]);
      return null;
    case 'events':
      if ((m = /^rule\/(?:[^/]+\/)?([^/]+)$/.exec(r))) return key([['RuleName', m[1]!]]);
      return null;
    case 'logs':
      if ((m = /^log-group:(.+?)(?::\*)?$/.exec(r))) return key([['LogGroupName', m[1]!]]);
      return null;
    default:
      return null;
  }
}

/** Index keys to look up for a datapoint's dimensions, least specific first. */
export function dimensionKeys(dimensions: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(dimensions)) if (RESOURCE_DIMENSIONS.has(k)) out.push(key([[k, v]]));
  if (dimensions.ClusterName && dimensions.ServiceName) out.push(key([['ClusterName', dimensions.ClusterName], ['ServiceName', dimensions.ServiceName]]));
  return out;
}

export function hasResourceDimension(dimensions: Record<string, string>): boolean {
  return Object.keys(dimensions).some((k) => RESOURCE_DIMENSIONS.has(k));
}

/** The merged tags of the resources behind a datapoint (null when none is known). */
export function lookupResourceTags(index: ResourceTagIndex | undefined, dimensions: Record<string, string>): Record<string, string> | null {
  if (!index) return null;
  let out: Record<string, string> | null = null;
  for (const k of dimensionKeys(dimensions)) {
    const tags = index.byKey.get(k);
    if (tags) out = { ...(out ?? {}), ...tags };
  }
  return out;
}

// ---------------------------------------------------------------- tag filters

export interface TagFilter {
  key: string;
  /** Alternatives for the key's value (any may match); empty means "the tag exists". */
  values: RegExp[];
}

const globToRegExp = (glob: string) => new RegExp(`^${glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

/** Parses "key:value" filters ("*" globs in values); filters on the same key are alternatives. */
export function parseTagFilters(filters: readonly string[]): TagFilter[] {
  const byKey = new Map<string, TagFilter>();
  for (const raw of filters) {
    const text = raw.trim();
    if (!text) continue;
    const i = text.indexOf(':');
    const k = normalizeAwsTagKey(i < 0 ? text : text.slice(0, i));
    if (!k) continue;
    let f = byKey.get(k);
    if (!f) {
      f = { key: k, values: [] };
      byKey.set(k, f);
    }
    const value = i < 0 ? '' : text.slice(i + 1).trim();
    if (value && value !== '*') f.values.push(globToRegExp(value));
  }
  return [...byKey.values()];
}

/** True when the tags satisfy every key of the filters. */
export function matchesTagFilters(tags: Record<string, string> | null | undefined, filters: readonly TagFilter[]): boolean {
  if (!filters.length) return true;
  if (!tags) return false;
  return filters.every((f) => {
    const v = tags[f.key];
    if (v === undefined) return false;
    return !f.values.length || f.values.some((re) => re.test(v));
  });
}

// ---------------------------------------------------------------- loading

interface GetResourcesOutput {
  PaginationToken?: string;
  ResourceTagMappingList?: Array<{ ResourceARN?: string; Tags?: Array<{ Key?: string; Value?: string }> }>;
}

/** Pages of 100 resources read per region and refresh (10,000 resources). */
export const MAX_TAG_PAGES = 100;

/** Lists the tagged resources of a region (GetResources, paginated). */
export async function loadResourceTags(client: AwsClient, opts: { maxPages?: number; now?: number } = {}): Promise<ResourceTagIndex> {
  const byKey = new Map<string, Record<string, string>>();
  let token: string | undefined;
  let pages = 0;
  let resources = 0;
  const maxPages = opts.maxPages ?? MAX_TAG_PAGES;
  do {
    const out = await client.json<GetResourcesOutput>('tagging', 'ResourceGroupsTaggingAPI_20170126.GetResources', {
      ResourcesPerPage: 100,
      ...(token ? { PaginationToken: token } : {}),
    });
    for (const item of out.ResourceTagMappingList ?? []) {
      if (typeof item.ResourceARN !== 'string') continue;
      resources++;
      const k = arnDimensionKey(item.ResourceARN);
      const tags = normalizeAwsTags(item.Tags);
      if (k && Object.keys(tags).length) byKey.set(k, tags);
    }
    token = out.PaginationToken || undefined;
    pages++;
  } while (token && pages < maxPages);
  return { region: client.region, loadedAt: opts.now ?? Date.now(), byKey, resources, truncated: Boolean(token) };
}
