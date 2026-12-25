// Risk context for collected resources: internet exposure, admin privileges, sensitive data and
// production tags. Findings on a resource inherit its factors; an exposed resource that is also
// sensitive or privileged has its findings raised one severity step.
import { SEVERITY_RANK, raiseSeverity, type PostureSeverity, type RiskFactor } from '../../shared/posture';
import { arrOf, isWorld, obj, strArr } from './collectors/common';
import type { CollectedResource } from './types';

export interface ResourceRisk {
  internetExposed: boolean;
  factors: RiskFactor[];
  riskScore: number;
  owner: string | null;
  service: string | null;
}

const FACTOR_POINTS: Record<RiskFactor, number> = { 'internet-exposed': 30, 'sensitive-data': 25, 'admin-privileges': 25, production: 20 };
const SEVERITY_BASE: Record<PostureSeverity, number> = { critical: 60, high: 45, medium: 30, low: 15, info: 5 };

const SENSITIVE = /(^|[^a-z])(pii|phi|pci|hipaa|gdpr|cardholder|confidential|sensitive|restricted)([^a-z]|$)/i;
const PROD_KEYS = new Set(['env', 'environment', 'stage', 'tier', 'deployment-environment']);
const PROD_VALUES = /^(prod|production|prd|live)$/i;
const OWNER_KEYS = ['owner', 'team', 'owning-team', 'owner-team', 'contact', 'maintainer'];
const SERVICE_KEYS = ['service', 'opsvorn-service', 'service-name', 'app', 'application', 'app.kubernetes.io/name', 'app.kubernetes.io/part-of'];
const DATA_TYPES = new Set(['aws.s3.bucket', 'aws.rds.instance', 'aws.ec2.volume', 'aws.ec2.snapshot', 'gcp.storage.bucket', 'gcp.sql.instance', 'azure.storage.account', 'azure.sql.server', 'azure.compute.disk']);

const lowerTags = (tags: Record<string, string>) => Object.entries(tags).map(([k, v]) => [k.toLowerCase(), String(v ?? '')] as const);

export function internetExposed(r: CollectedResource): boolean {
  const c = r.config;
  switch (r.type) {
    case 'aws.ec2.instance':
    case 'gcp.compute.instance':
    case 'azure.compute.vm':
      return obj(c.exposure).internet === true;
    case 'aws.s3.bucket':
    case 'gcp.storage.bucket':
    case 'aws.ec2.snapshot':
      return c.public === true;
    case 'aws.rds.instance':
      return c.publiclyAccessible === true;
    case 'aws.elb.load-balancer':
      return c.scheme === 'internet-facing';
    case 'aws.lambda.function':
      return c.policyPublic === true || obj(c.functionUrl).authType === 'NONE';
    case 'aws.eks.cluster': {
      const cidrs = strArr(c.publicAccessCidrs);
      return c.endpointPublicAccess === true && (cidrs.length === 0 || cidrs.some(isWorld));
    }
    case 'aws.ec2.security-group':
      return Number(c.attachments ?? 0) > 0 && arrOf(c.ingress).some((i) => i.world === true);
    case 'aws.kms.key':
      return c.policyPublic === true;
    case 'aws.iam.role':
      return obj(c.trust).public === true;
    case 'gcp.sql.instance':
      return c.worldAuthorized === true;
    case 'gcp.compute.firewall':
      return c.disabled !== true && c.direction === 'INGRESS' && arrOf(c.ingress).some((i) => i.world === true);
    case 'azure.storage.account':
      return c.allowBlobPublicAccess === true && c.publicNetworkAccess !== 'Disabled' && c.networkDefaultAction !== 'Deny';
    case 'azure.sql.server':
      return c.worldFirewall === true;
    case 'azure.network.nsg':
      return Number(c.interfaces ?? 0) + Number(c.subnets ?? 0) > 0 && arrOf(c.ingress).some((i) => i.world === true);
    case 'azure.keyvault.vault':
      return c.publicNetworkAccess !== 'Disabled' && c.networkDefaultAction === 'Allow';
    case 'azure.compute.disk':
      return c.networkAccessPolicy === 'AllowAll';
    case 'k8s.workload':
      return strArr(c.exposedBy).length > 0;
    case 'k8s.service':
      return (c.serviceType === 'LoadBalancer' && strArr(c.loadBalancerSourceRanges).length === 0) || strArr(c.externalIPs).length > 0;
    case 'k8s.ingress':
      return true;
    default:
      return false;
  }
}

export function hasAdmin(r: CollectedResource): boolean {
  const c = r.config;
  switch (r.type) {
    case 'aws.iam.user':
    case 'aws.iam.role':
    case 'aws.iam.group':
      return c.admin === true;
    case 'aws.iam.policy':
      return c.fullAdmin === true;
    case 'aws.ec2.instance':
    case 'aws.lambda.function':
      return c.roleAdmin === true;
    case 'gcp.iam.member':
    case 'gcp.iam.service-account':
      return strArr(c.adminRoles).length > 0;
    case 'gcp.compute.instance':
      return c.defaultServiceAccount === true && c.fullApiScope === true;
    case 'azure.rbac.principal':
      return c.owner === true || c.userAccessAdmin === true;
    case 'azure.rbac.role':
      return c.subscriptionAdmin === true;
    case 'k8s.workload':
    case 'k8s.service-account':
      return c.clusterAdmin === true;
    case 'k8s.rbac.role':
      return c.wildcard === true;
    case 'k8s.rbac.binding':
      return c.clusterAdmin === true || c.systemMasters === true;
    default:
      return false;
  }
}

export function isSensitive(r: CollectedResource): boolean {
  if (lowerTags(r.tags).some(([k, v]) => SENSITIVE.test(v) || (SENSITIVE.test(k) && !/^(false|no|none|0)$/i.test(v)))) return true;
  return DATA_TYPES.has(r.type) && SENSITIVE.test(r.name);
}

export function isProduction(r: CollectedResource): boolean {
  if (lowerTags(r.tags).some(([k, v]) => PROD_KEYS.has(k) && PROD_VALUES.test(v.trim()))) return true;
  const ns = typeof r.config.namespace === 'string' ? r.config.namespace : '';
  return r.type.startsWith('k8s.') && PROD_VALUES.test(ns);
}

const tagValue = (tags: Record<string, string>, keys: string[]): string | null => {
  const lower = new Map(lowerTags(tags));
  for (const k of keys) {
    const v = lower.get(k);
    if (v && v.trim()) return v.trim();
  }
  return null;
};

export function assessResource(r: CollectedResource): ResourceRisk {
  const factors: RiskFactor[] = [];
  const exposed = internetExposed(r);
  if (exposed) factors.push('internet-exposed');
  if (isSensitive(r)) factors.push('sensitive-data');
  if (hasAdmin(r)) factors.push('admin-privileges');
  if (isProduction(r)) factors.push('production');
  return {
    internetExposed: exposed,
    factors,
    riskScore: Math.min(100, factors.reduce((n, f) => n + FACTOR_POINTS[f], 0)),
    owner: tagValue(r.tags, OWNER_KEYS),
    service: tagValue(r.tags, SERVICE_KEYS),
  };
}

/** Severity and risk score of a failing rule on a resource with the given factors. */
export function findingRisk(ruleSeverity: PostureSeverity, factors: RiskFactor[]): { severity: PostureSeverity; riskScore: number } {
  const exposed = factors.includes('internet-exposed');
  const amplified = exposed && (factors.includes('sensitive-data') || factors.includes('admin-privileges'));
  const severity = amplified && SEVERITY_RANK[ruleSeverity] >= SEVERITY_RANK.low ? raiseSeverity(ruleSeverity, 1) : ruleSeverity;
  return { severity, riskScore: Math.min(100, SEVERITY_BASE[severity] + 10 * factors.length) };
}
