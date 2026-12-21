// Cloud resources the posture scanner (cloud security) collects: accounts, projects and
// subscriptions, instances, volumes, security groups, databases, buckets, keys, functions… and how
// they connect (security groups, attached disks, roles, log destinations). Scanned accounts appear
// on the cloud map without a separate inventory. Ids are the scanner's (ARNs, resource self links,
// lowercased ARM ids), so the open posture findings (cspmSecurityOverlay) land on the same
// resources. Exposure and encryption settings stay out of attrs: the posture findings report them.
import { and, eq, isNull } from 'drizzle-orm';
import { postureAccounts, postureFindings, postureResources } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import { BUILTIN_BY_ID } from '../../../security/posture/rules';
import type { EdgeInput, EdgeKind, FindingSeverity, ResourceGraph, ResourceInput, SecurityFinding } from '../../../shared/cloudmap';
import { normalizeAwsTags } from '../../aws/tags';
import type { ResourceSource, SecurityOverlaySource } from '../registry';
import { hostId } from './hosts';

export interface PostureRow {
  provider: string;
  type: string;
  resourceId: string;
  name: string;
  region: string | null;
  tags: Record<string, string> | null;
  config: Record<string, unknown> | null;
  relationships: Array<{ type: string; target: string }> | null;
  owner: string | null;
  service: string | null;
  /** The posture account (uuid) and its external id (AWS account, GCP project, Azure subscription). */
  accountId: string;
  accountExternalId: string | null;
}

/** Identities, policies and per-region settings: not resources on the map. */
const SKIPPED = new Set(['aws.iam.user', 'aws.iam.group', 'aws.iam.policy', 'aws.region', 'aws.ec2.snapshot', 'gcp.iam.member']);
const skipped = (type: string) => SKIPPED.has(type) || type.startsWith('k8s.') || type.startsWith('azure.rbac.');

/** Posture types the map knows by another name. */
const TYPE_MAP: Record<string, string> = { 'aws.ec2.security-group': 'aws.security-group', 'aws.ec2.vpc': 'aws.vpc', 'azure.compute.vm': 'azure.vm' };

/** Configuration shown as attrs (scalar settings that describe the resource, not its posture). */
const ATTRS: Record<string, string[]> = {
  'aws.ec2.instance': ['instanceType', 'imageId', 'privateIp', 'state'],
  'aws.ec2.volume': ['sizeGb', 'state'],
  'aws.rds.instance': ['engine', 'engineVersion', 'instanceClass', 'multiAz'],
  'aws.elb.load-balancer': ['scheme'],
  'aws.lambda.function': ['runtime'],
  'aws.eks.cluster': ['version'],
  'gcp.compute.instance': ['machineType', 'status'],
  'gcp.sql.instance': ['databaseVersion', 'tier'],
  'azure.compute.vm': ['osType', 'vmSize'],
  'azure.compute.disk': ['sizeGb'],
  'azure.storage.account': ['kind'],
  'azure.sql.server': ['version'],
};

/** Relationships drawn as edges: [kind, whether the edge runs from the target to the resource]. */
const EDGES: Record<string, [EdgeKind, boolean]> = {
  'uses-security-group': ['attached', true],
  'attached-to': ['attached', false],
  'assumes-role': ['uses', false],
  'runs-as': ['uses', false],
  'logs-to': ['uses', false],
};

const VM_TYPES = new Set(['gcp.compute.instance', 'azure.compute.vm']);

/** The key a posture resource id has on the map (ARM ids are case-insensitive: lowercased). */
export const postureKey = (provider: string, resourceId: string) => (provider === 'azure' ? resourceId.toLowerCase() : resourceId);

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const lastSegment = (id: string) => id.slice(id.lastIndexOf('/') + 1);
const awsAccountOf = (arn: string) => /^arn:aws[a-z-]*:[^:]*:[^:]*:(\d{12}):/.exec(arn)?.[1] ?? null;
const gcpProjectOf = (id: string) => /\/projects\/([^/]+)/.exec(id)?.[1] ?? null;
const azureSubscriptionOf = (id: string) => /^\/subscriptions\/([^/]+)/i.exec(id)?.[1]?.toLowerCase() ?? null;
export const gcpProjectId = (project: string) => `gcp:project:${project}`;

function attrsOf(type: string, config: Record<string, unknown> | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ATTRS[type] ?? []) {
    const v = config?.[k];
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v)) out[k] = v;
  }
  return out;
}

const tagsOf = (tags: Record<string, string> | null) => normalizeAwsTags(Object.entries(tags ?? {}).map(([Key, Value]) => ({ Key, Value })));

/** Builds the graph of the given posture resources (pure: exported for tests). */
export function postureGraph(rows: PostureRow[]): ResourceGraph {
  const resources: ResourceInput[] = [];
  const edges: EdgeInput[] = [];
  const seen = new Set<string>();
  const add = (r: ResourceInput) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    resources.push(r);
  };

  // Per posture account: its AWS account, and the GCP project when it scans only one (buckets
  // have no project in their id).
  const awsAccount = new Map<string, string>();
  const gcpProjects = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.type === 'aws.account') {
      const id = str(r.config?.accountId) ?? /^arn:aws[a-z-]*:iam::(\d{12}):root$/.exec(r.resourceId)?.[1] ?? r.accountExternalId;
      if (id) awsAccount.set(r.accountId, id);
    } else if (r.provider === 'gcp') {
      const p = r.type === 'gcp.project' ? (str(r.config?.projectId) ?? gcpProjectOf(r.resourceId)) : gcpProjectOf(r.resourceId);
      if (p) gcpProjects.set(r.accountId, (gcpProjects.get(r.accountId) ?? new Set()).add(p));
    }
  }
  const vmNames = new Map<string, number>();
  for (const r of rows) if (VM_TYPES.has(r.type)) vmNames.set(r.name, (vmNames.get(r.name) ?? 0) + 1);
  const hostAlias = (r: PostureRow) => (r.name && vmNames.get(r.name) === 1 ? [hostId(r.name)] : []);

  for (const r of rows) {
    if (skipped(r.type)) continue;
    const c = r.config ?? {};
    const base = {
      provider: r.provider,
      type: TYPE_MAP[r.type] ?? r.type,
      name: r.name,
      region: r.region,
      owner: r.owner,
      service: r.service,
      tags: tagsOf(r.tags),
      attrs: attrsOf(r.type, r.config),
    };
    const rels = r.relationships ?? [];
    const target = (type: string) => rels.find((x) => x.type === type)?.target ?? null;
    let id = postureKey(r.provider, r.resourceId);
    const aliases: string[] = [];
    let account: string | null = null;
    let vpc: string | null = null;
    let subnet: string | null = null;
    let zone: string | null = null;

    if (r.provider === 'aws') {
      account = awsAccountOf(r.resourceId) ?? awsAccount.get(r.accountId) ?? r.accountExternalId;
      switch (r.type) {
        case 'aws.account': {
          if (!account) continue;
          // The raw account id is what hosts and other sources put in their account field.
          id = account;
          aliases.push(`aws:account:${account}`, r.resourceId);
          account = null;
          break;
        }
        case 'aws.ec2.instance': {
          const instanceId = str(c.instanceId) ?? lastSegment(r.resourceId);
          aliases.push(instanceId, hostId(instanceId));
          subnet = str(c.subnetId);
          break;
        }
        case 'aws.ec2.security-group':
          aliases.push(str(c.groupId) ?? lastSegment(r.resourceId));
          break;
        case 'aws.ec2.vpc':
          aliases.push(str(c.vpcId) ?? lastSegment(r.resourceId));
          break;
        case 'aws.eks.cluster':
          // The cluster name: the Kubernetes and APM sources name the cluster by it.
          aliases.push(r.name);
          break;
        default:
          break;
      }
      if (r.type !== 'aws.ec2.vpc') vpc = target('in-vpc') ?? str(c.vpcId);
      const kms = str(c.kmsKeyId);
      if (kms?.startsWith('arn:aws') && kms.includes(':key/')) edges.push({ from: id, to: kms, kind: 'uses' });
    } else if (r.provider === 'gcp') {
      const projects = gcpProjects.get(r.accountId);
      const project = gcpProjectOf(r.resourceId) ?? (projects ? (projects.size === 1 ? [...projects][0]! : null) : r.accountExternalId);
      if (r.type === 'gcp.project') {
        const p = str(c.projectId) ?? project;
        if (!p) continue;
        // Not the raw project id as an alias: it could equal a cluster name and merge the two.
        id = gcpProjectId(p);
        aliases.push(r.resourceId);
      } else {
        account = project ? gcpProjectId(project) : null;
        zone = str(c.zone);
        const network = target('in-network');
        if (network) {
          vpc = network;
          add({ id: network, provider: 'gcp', type: 'gcp.vpc', name: lastSegment(network), account });
        }
        if (r.type === 'gcp.compute.instance') aliases.push(...hostAlias(r));
      }
    } else if (r.provider === 'azure') {
      const sub = azureSubscriptionOf(r.resourceId) ?? r.accountExternalId?.toLowerCase() ?? null;
      if (r.type === 'azure.subscription') {
        if (!sub) continue;
        id = sub;
        aliases.push(`azure:subscription:${sub}`, `/subscriptions/${sub}`);
      } else {
        account = sub;
        if (r.type === 'azure.compute.vm') aliases.push(...hostAlias(r));
      }
      if (r.resourceId !== id) aliases.push(r.resourceId);
    }

    add({ id, ...base, account, vpc, subnet, zone, aliases: [...new Set(aliases.filter((a) => a && a !== id))] });
    for (const rel of rels) {
      const e = EDGES[rel.type];
      if (!e || !rel.target) continue;
      const other = postureKey(r.provider, rel.target);
      edges.push(e[1] ? { from: other, to: id, kind: e[0] } : { from: id, to: other, kind: e[0] });
    }
  }
  return { resources, edges };
}

export async function loadPostureRows(ctx: Ctx): Promise<PostureRow[]> {
  return (await ctx.db
    .select({
      provider: postureResources.provider,
      type: postureResources.type,
      resourceId: postureResources.resourceId,
      name: postureResources.name,
      region: postureResources.region,
      tags: postureResources.tags,
      config: postureResources.config,
      relationships: postureResources.relationships,
      owner: postureResources.owner,
      service: postureResources.service,
      accountId: postureResources.accountId,
      accountExternalId: postureAccounts.externalId,
    })
    .from(postureResources)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
    .where(and(isNull(postureResources.deletedAt), eq(postureAccounts.enabled, true), eq(postureAccounts.kind, 'cloud')))) as PostureRow[];
}

export const postureSource: ResourceSource = {
  id: 'posture',
  label: 'Cloud security posture',
  priority: 25,
  async collect(ctx) {
    return postureGraph(await loadPostureRows(ctx));
  },
};

const SEVERITY: Record<string, FindingSeverity> = { info: 'low', low: 'low', medium: 'medium', high: 'high', critical: 'critical' };

/** Open (failing, unmuted) posture findings of the resources on the map, Kubernetes objects included. */
export const cspmSecurityOverlay: SecurityOverlaySource = {
  id: 'cspm',
  label: 'Cloud security posture',
  async findings(ctx, resources) {
    const known = new Set<string>();
    for (const r of resources) {
      known.add(r.id);
      for (const a of r.aliases ?? []) known.add(a);
    }
    const out = new Map<string, SecurityFinding[]>();
    if (!known.size) return out;
    const rows = await ctx.db
      .select({
        id: postureFindings.id,
        ruleId: postureFindings.ruleId,
        severity: postureFindings.severity,
        message: postureFindings.message,
        provider: postureResources.provider,
        resourceId: postureResources.resourceId,
      })
      .from(postureFindings)
      .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
      .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
      .where(
        and(
          eq(postureFindings.status, 'fail'),
          isNull(postureFindings.resolvedAt),
          isNull(postureFindings.mutedAt),
          isNull(postureResources.deletedAt),
          eq(postureAccounts.enabled, true),
        ),
      )
      .limit(100_000);
    for (const f of rows) {
      const key = postureKey(f.provider, f.resourceId);
      if (!known.has(key)) continue;
      const list = out.get(key) ?? [];
      list.push({
        id: `cspm:${f.id}`,
        title: BUILTIN_BY_ID.get(f.ruleId)?.title ?? f.message ?? f.ruleId,
        severity: SEVERITY[f.severity] ?? 'medium',
        source: 'cspm',
        href: `/cloud-security/findings/${f.id}`,
      });
      out.set(key, list);
    }
    return out;
  },
};
