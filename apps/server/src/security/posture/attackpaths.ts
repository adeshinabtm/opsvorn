// Attack paths: chains of individually ordinary misconfigurations that together give an outsider a
// route to privileged access or sensitive data. Derived from inventory relationships on each request.
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { postureAccounts, postureFindings, postureResources } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { RESOURCE_TYPES, SEVERITY_RANK, type AttackPath, type AttackPathNode, type PostureProvider, type PostureSeverity } from '../../shared/posture';
import { arrOf, obj, strArr } from './collectors/common';
import { isSensitive } from './enrich';
import { publicByPolicy } from './identity';
import type { CollectedResource } from './types';

const PATH_TYPES = [
  'aws.ec2.instance',
  'aws.lambda.function',
  'aws.iam.role',
  'aws.iam.user',
  'aws.s3.bucket',
  'aws.rds.instance',
  'gcp.compute.instance',
  'gcp.storage.bucket',
  'gcp.sql.instance',
  'azure.storage.account',
  'azure.sql.server',
  'k8s.workload',
  'k8s.service-account',
];

export const ATTACK_PATH_KINDS: Record<string, string> = {
  'exposed-compute-admin': 'Internet-exposed instance with an admin role',
  'exposed-workload-cluster-admin': 'Internet-exposed workload running as cluster-admin',
  'public-sensitive-data': 'Publicly readable sensitive data',
  'vm-default-sa-full-scope': 'Public VM with the default service account and full API scope',
  'public-function-admin': 'Public function with an admin role',
  'console-user-no-mfa': 'Console user without MFA who can become admin',
  'public-database': 'Database reachable from the internet',
  'cross-account-admin': 'Cross-account trust to an admin role without an external ID',
};

interface Res {
  id: string;
  resourceId: string;
  provider: string;
  type: string;
  name: string;
  region: string | null;
  tags: Record<string, string>;
  config: Record<string, unknown>;
  relationships: Array<{ type: string; target: string }>;
}

const INTERNET: AttackPathNode = { id: null, name: 'Internet', type: 'internet', provider: 'aws', label: 'Anyone on the internet' };
const node = (r: Res): AttackPathNode => ({ id: r.id, name: r.name, type: r.type, provider: r.provider as PostureProvider, label: RESOURCE_TYPES[r.type]?.label ?? r.type });
const virtual = (provider: string, type: string, name: string, label: string): AttackPathNode => ({ id: null, name, type, provider: provider as PostureProvider, label });
const internet = (provider: string): AttackPathNode => ({ ...INTERNET, provider: provider as PostureProvider });
const asCollected = (r: Res): CollectedResource => ({ resourceId: r.resourceId, type: r.type, name: r.name, region: r.region, tags: r.tags, config: r.config, relationships: r.relationships });

const DB_TYPES = new Set(['aws.rds.instance', 'gcp.sql.instance', 'azure.sql.server']);
const STORAGE_TYPES = new Set(['aws.s3.bucket', 'gcp.storage.bucket', 'azure.storage.account']);

export function findAttackPaths(resources: Res[]): Array<Omit<AttackPath, 'findingIds'> & { resourceIds: string[] }> {
  const byResourceId = new Map(resources.map((r) => [r.resourceId, r]));
  const related = (r: Res, type: string): Res | undefined => {
    for (const rel of r.relationships) if (rel.type === type && byResourceId.has(rel.target)) return byResourceId.get(rel.target);
    return undefined;
  };
  const out: Array<Omit<AttackPath, 'findingIds'> & { resourceIds: string[] }> = [];
  const push = (kind: string, subject: Res, severity: PostureSeverity, description: string, nodes: AttackPathNode[], edges: string[], extra: Res[] = []) =>
    out.push({
      id: `${kind}:${subject.id}`,
      kind,
      title: `${ATTACK_PATH_KINDS[kind]}: ${subject.name}`,
      description,
      severity,
      nodes,
      edges,
      resourceIds: [subject.id, ...extra.map((e) => e.id)],
    });

  for (const r of resources) {
    const c = r.config;
    switch (r.type) {
      case 'aws.ec2.instance': {
        if (obj(c.exposure).internet !== true || c.roleAdmin !== true) break;
        const role = related(r, 'assumes-role');
        const openPorts = obj(c.exposure).openPorts;
        const ports = (Array.isArray(openPorts) ? openPorts : []).map(String);
        push(
          'exposed-compute-admin',
          r,
          'critical',
          `${r.name} accepts traffic from anywhere${ports.length ? ` on ${ports.join(', ')}` : ''} and its instance role has administrator access: compromising the instance compromises the account.`,
          [internet('aws'), node(r), ...(role ? [node(role)] : [virtual('aws', 'role', String(c.iamRole ?? 'instance role'), 'IAM role')]), virtual('aws', 'privilege', 'AdministratorAccess', 'Full account access')],
          ['reaches', 'assumes', 'grants'],
          role ? [role] : [],
        );
        break;
      }
      case 'aws.lambda.function': {
        if (!publicByPolicy(r.type, c) || c.roleAdmin !== true) break;
        const role = related(r, 'assumes-role');
        push(
          'public-function-admin',
          r,
          'critical',
          `${r.name} can be invoked without authentication and runs with an administrator role.`,
          [internet('aws'), node(r), ...(role ? [node(role)] : [virtual('aws', 'role', String(c.role ?? 'execution role'), 'IAM role')]), virtual('aws', 'privilege', 'AdministratorAccess', 'Full account access')],
          ['invokes', 'assumes', 'grants'],
          role ? [role] : [],
        );
        break;
      }
      case 'aws.iam.user': {
        const escalations = arrOf(c.escalations);
        if (c.consoleAccess !== true || c.mfaEnabled !== false || (c.admin !== true && !escalations.length)) break;
        push(
          'console-user-no-mfa',
          r,
          c.admin === true ? 'critical' : 'high',
          c.admin === true
            ? `${r.name} signs in to the console with a password alone and has administrator access: one phished password is full account access.`
            : `${r.name} signs in with a password alone and can escalate to administrator via ${escalations.map((e) => String(e.title ?? e.id)).join(', ')}.`,
          [internet('aws'), virtual('aws', 'credential', 'Console password', 'Password only'), node(r), virtual('aws', 'privilege', 'Administrator', c.admin === true ? 'Full account access' : 'Privilege escalation')],
          ['phishes', 'signs in as', c.admin === true ? 'grants' : 'escalates to'],
        );
        break;
      }
      case 'aws.iam.role': {
        if (c.admin !== true) break;
        const weak = arrOf(obj(c.trust).crossAccount).filter((t) => t.externalId !== true && t.mfa !== true);
        if (!weak.length) break;
        const accounts = [...new Set(weak.map((t) => String(t.account ?? 'external')))];
        push(
          'cross-account-admin',
          r,
          'high',
          `${r.name} has administrator access and trusts ${accounts.join(', ')} without requiring an external ID or MFA (confused-deputy risk).`,
          [virtual('aws', 'external-account', accounts.join(', '), 'External AWS account'), node(r), virtual('aws', 'privilege', 'AdministratorAccess', 'Full account access')],
          ['assumes', 'grants'],
        );
        break;
      }
      case 'gcp.compute.instance': {
        if (c.defaultServiceAccount !== true || c.fullApiScope !== true) break;
        const exposed = obj(c.exposure).internet === true;
        if (!exposed && c.publicIp !== true) break;
        push(
          'vm-default-sa-full-scope',
          r,
          exposed ? 'critical' : 'high',
          `${r.name} has a public IP${exposed ? ' reachable through the firewall' : ''} and runs as the default compute service account with the cloud-platform scope, which holds Editor on the project.`,
          [internet('gcp'), node(r), virtual('gcp', 'role', String(c.serviceAccount ?? 'default compute SA'), 'Default service account'), virtual('gcp', 'privilege', 'roles/editor', 'Project editor')],
          ['reaches', 'runs as', 'grants'],
        );
        break;
      }
      case 'k8s.workload': {
        if (!strArr(c.exposedBy).length || c.clusterAdmin !== true) break;
        const sa = related(r, 'runs-as');
        push(
          'exposed-workload-cluster-admin',
          r,
          'critical',
          `${r.name} is exposed via ${strArr(c.exposedBy).join(', ')} and its service account is bound to cluster-admin: a remote code execution bug becomes full cluster control.`,
          [internet('kubernetes'), node(r), ...(sa ? [node(sa)] : [virtual('kubernetes', 'service-account', String(c.serviceAccountName ?? 'default'), 'Service account')]), virtual('kubernetes', 'privilege', 'cluster-admin', 'Full cluster control')],
          ['reaches', 'runs as', 'bound to'],
          sa ? [sa] : [],
        );
        break;
      }
      default:
        if (STORAGE_TYPES.has(r.type)) {
          if (!publicByPolicy(r.type, c) || !isSensitive(asCollected(r))) break;
          push(
            'public-sensitive-data',
            r,
            'critical',
            `${r.name} is readable by anyone and is tagged or named as holding sensitive data.`,
            [internet(r.provider), node(r), virtual(r.provider, 'data', 'Sensitive data', 'PII / confidential')],
            ['reads', 'exposes'],
          );
        } else if (DB_TYPES.has(r.type)) {
          const open = r.type === 'aws.rds.instance' ? c.publiclyAccessible === true : r.type === 'gcp.sql.instance' ? c.worldAuthorized === true : c.worldFirewall === true;
          if (!open) break;
          const sensitive = isSensitive(asCollected(r));
          push(
            'public-database',
            r,
            sensitive ? 'critical' : 'high',
            `${r.name} accepts connections from the internet; only its password stands between an attacker and ${sensitive ? 'sensitive data' : 'its data'}.`,
            [internet(r.provider), node(r), virtual(r.provider, 'data', sensitive ? 'Sensitive data' : 'Database contents', sensitive ? 'PII / confidential' : 'Data')],
            ['connects to', 'reads'],
          );
        }
    }
  }
  return out;
}

export async function attackPaths(ctx: Ctx): Promise<AttackPath[]> {
  const resources = await ctx.db
    .select({
      id: postureResources.id,
      resourceId: postureResources.resourceId,
      provider: postureResources.provider,
      type: postureResources.type,
      name: postureResources.name,
      region: postureResources.region,
      tags: postureResources.tags,
      config: postureResources.config,
      relationships: postureResources.relationships,
    })
    .from(postureResources)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
    .where(and(eq(postureAccounts.enabled, true), isNull(postureResources.deletedAt), inArray(postureResources.type, PATH_TYPES)));
  const paths = findAttackPaths(resources);
  if (!paths.length) return [];
  const ids = [...new Set(paths.flatMap((p) => p.resourceIds))];
  const open = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await ctx.db
      .select({ id: postureFindings.id, resourceId: postureFindings.resourceId })
      .from(postureFindings)
      .where(and(inArray(postureFindings.resourceId, ids.slice(i, i + 500)), eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt), isNull(postureFindings.mutedAt)));
    for (const r of rows) open.set(r.resourceId, [...(open.get(r.resourceId) ?? []), r.id]);
  }
  return paths
    .map(({ resourceIds, ...p }) => ({ ...p, findingIds: resourceIds.flatMap((id) => open.get(id) ?? []) }))
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.findingIds.length - a.findingIds.length || a.title.localeCompare(b.title));
}
