// Identity risks: principals across clouds and clusters (users, roles, service accounts, members)
// with their admin rights, MFA, credentials, escalation paths and open identity findings.
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { postureAccounts, postureFindings, postureResources } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  RESOURCE_TYPES,
  SEVERITY_RANK,
  type IdentityPrincipal,
  type IdentityRisksResponse,
  type PostureProvider,
  type PostureSeverity,
} from '../../shared/posture';
import { arrOf, obj, strArr } from './collectors/common';
import { findingsByIds } from './findings';
import type { Catalog } from './rules';

const DAY = 86_400_000;
/** Keys older than this, or unused for this long, are stale. */
export const STALE_KEY_DAYS = 90;

const PRINCIPAL_TYPES = ['aws.account', 'aws.iam.user', 'aws.iam.role', 'aws.iam.group', 'gcp.iam.member', 'gcp.iam.service-account', 'azure.rbac.principal', 'k8s.service-account'];
const PUBLIC_TYPES = ['aws.s3.bucket', 'aws.kms.key', 'aws.lambda.function', 'aws.ec2.snapshot', 'aws.iam.role', 'gcp.storage.bucket', 'azure.storage.account'];

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const ageDays = (iso: unknown, now: number): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : 0;
};

/** Whether a resource is readable or invocable by anyone through its policy or ACL. */
export function publicByPolicy(type: string, config: Record<string, unknown>): boolean {
  switch (type) {
    case 'aws.s3.bucket':
    case 'aws.ec2.snapshot':
    case 'gcp.storage.bucket':
      return config.public === true;
    case 'aws.kms.key':
      return config.policyPublic === true;
    case 'aws.lambda.function':
      return config.policyPublic === true || obj(config.functionUrl).authType === 'NONE';
    case 'aws.iam.role':
      return obj(config.trust).public === true;
    case 'azure.storage.account':
      return config.allowBlobPublicAccess === true && config.publicNetworkAccess !== 'Disabled';
    default:
      return false;
  }
}

interface PrincipalResource {
  id: string;
  provider: string;
  type: string;
  name: string;
  accountName: string;
  config: Record<string, unknown>;
}

function principalOf(r: PrincipalResource, now: number): Omit<IdentityPrincipal, 'risks' | 'riskScore'> | null {
  const c = r.config;
  const base = { id: r.id, provider: r.provider as PostureProvider, type: r.type, name: r.name, accountName: r.accountName };
  const escalations = arrOf(c.escalations).map((e) => String(e.title ?? e.id ?? 'escalation path'));
  switch (r.type) {
    case 'aws.account': {
      const root = obj(c.root);
      if (!Object.keys(root).length) return null;
      return {
        ...base,
        kind: 'user',
        name: `root (${r.name})`,
        admin: true,
        mfa: typeof root.mfaEnabled === 'boolean' ? root.mfaEnabled : null,
        lastUsedAt: str(root.lastUsedAt),
        keys: Number(root.accessKeys ?? 0) > 0 ? [{ id: 'root access key', ageDays: 0, lastUsedAt: null, active: true }] : [],
        escalations: [],
      };
    }
    case 'aws.iam.user':
      return {
        ...base,
        kind: 'user',
        admin: c.admin === true,
        mfa: c.consoleAccess === true ? c.mfaEnabled === true : null,
        lastUsedAt: str(c.lastActivityAt) ?? str(c.passwordLastUsed),
        keys: arrOf(c.accessKeys).map((k) => ({
          id: String(k.id ?? ''),
          ageDays: ageDays(k.createdAt, now),
          lastUsedAt: str(k.lastUsedAt),
          active: k.active !== false,
        })),
        escalations,
      };
    case 'aws.iam.role':
      return { ...base, kind: 'role', admin: c.admin === true, mfa: null, lastUsedAt: str(c.lastUsedAt), keys: [], escalations };
    case 'aws.iam.group':
      return { ...base, kind: 'group', admin: c.admin === true, mfa: null, lastUsedAt: null, keys: [], escalations };
    case 'gcp.iam.member':
      return {
        ...base,
        kind: c.kind === 'group' ? 'group' : c.kind === 'serviceAccount' ? 'service-account' : 'member',
        admin: strArr(c.adminRoles).length > 0 || strArr(c.primitiveRoles).includes('roles/owner'),
        mfa: null,
        lastUsedAt: null,
        keys: [],
        escalations: [
          ...(c.saUserAtProject === true ? ['Can act as any service account in the project'] : []),
          ...(c.saAdminAndUser === true ? ['Service Account Admin together with Service Account User'] : []),
          ...(c.kmsAdminAndCrypto === true ? ['KMS admin together with encrypt/decrypt'] : []),
        ],
      };
    case 'gcp.iam.service-account':
      return {
        ...base,
        kind: 'service-account',
        admin: strArr(c.adminRoles).length > 0,
        mfa: null,
        lastUsedAt: null,
        keys: arrOf(c.userManagedKeys).map((k) => ({ id: String(k.id ?? ''), ageDays: ageDays(k.createdAt, now), lastUsedAt: null, active: true })),
        escalations: [],
      };
    case 'azure.rbac.principal': {
      const type = String(c.principalType ?? '');
      return {
        ...base,
        kind: type === 'User' ? 'user' : type === 'Group' ? 'group' : type === 'ServicePrincipal' ? 'service-account' : 'principal',
        admin: c.owner === true || c.userAccessAdmin === true,
        mfa: null,
        lastUsedAt: null,
        keys: [],
        escalations: c.userAccessAdmin === true && c.owner !== true ? ['User Access Administrator can grant itself any role'] : [],
      };
    }
    case 'k8s.service-account':
      return { ...base, kind: 'service-account', admin: c.clusterAdmin === true, mfa: null, lastUsedAt: null, keys: [], escalations: [] };
    default:
      return null;
  }
}

const staleKey = (k: IdentityPrincipal['keys'][number], now: number): boolean =>
  k.active && (k.ageDays > STALE_KEY_DAYS || (k.lastUsedAt !== null && ageDays(k.lastUsedAt, now) > STALE_KEY_DAYS));

export async function identityRisks(ctx: Ctx, catalog: Catalog, now = Date.now()): Promise<IdentityRisksResponse> {
  const resources = await ctx.db
    .select({
      id: postureResources.id,
      provider: postureResources.provider,
      type: postureResources.type,
      name: postureResources.name,
      config: postureResources.config,
      accountName: postureAccounts.name,
    })
    .from(postureResources)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
    .where(and(eq(postureAccounts.enabled, true), isNull(postureResources.deletedAt), inArray(postureResources.type, [...PRINCIPAL_TYPES, ...PUBLIC_TYPES])));

  const principals = resources.map((r) => principalOf(r, now)).filter((p): p is NonNullable<typeof p> => !!p);

  // Open findings of identity rules, plus those on principals (root MFA lives on the account resource).
  const identityRules = new Set(catalog.rules.filter((r) => r.enabled !== false && (r.category === 'identity' || RESOURCE_TYPES[r.resourceType]?.identity)).map((r) => r.id));
  const principalIds = new Set(principals.map((p) => p.id));
  const open = await ctx.db
    .select({ id: postureFindings.id, ruleId: postureFindings.ruleId, resourceId: postureFindings.resourceId, severity: postureFindings.severity, riskScore: postureFindings.riskScore })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        eq(postureAccounts.enabled, true),
        isNull(postureResources.deletedAt),
        eq(postureFindings.status, 'fail'),
        isNull(postureFindings.resolvedAt),
        isNull(postureFindings.mutedAt),
      ),
    );
  const relevant = open.filter((f) => {
    const rule = catalog.byId.get(f.ruleId);
    return rule && rule.enabled !== false && (identityRules.has(f.ruleId) || (principalIds.has(f.resourceId) && rule.category === 'identity'));
  });
  const risksBy = new Map<string, IdentityPrincipal['risks']>();
  const riskBy = new Map<string, number>();
  for (const f of relevant) {
    const rule = catalog.byId.get(f.ruleId)!;
    const list = risksBy.get(f.resourceId) ?? [];
    list.push({ findingId: f.id, ruleId: f.ruleId, title: rule.title, severity: f.severity as PostureSeverity });
    risksBy.set(f.resourceId, list);
    riskBy.set(f.resourceId, Math.max(riskBy.get(f.resourceId) ?? 0, f.riskScore));
  }

  const full: IdentityPrincipal[] = principals.map((p) => ({
    ...p,
    risks: (risksBy.get(p.id) ?? []).sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]),
    riskScore: riskBy.get(p.id) ?? 0,
  }));
  full.sort((a, b) => b.riskScore - a.riskScore || b.risks.length - a.risks.length || Number(b.admin) - Number(a.admin) || a.name.localeCompare(b.name));

  const roles = resources.filter((r) => r.type === 'aws.iam.role');
  const summary: IdentityRisksResponse['summary'] = {
    principals: full.filter((p) => p.type !== 'aws.account').length,
    withoutMfa: full.filter((p) => p.mfa === false).length,
    staleKeys: full.reduce((n, p) => n + p.keys.filter((k) => staleKey(k, now)).length, 0),
    admins: full.filter((p) => p.admin).length,
    escalationPaths: full.reduce((n, p) => n + (p.admin ? 0 : p.escalations.length), 0),
    crossAccountTrusts: roles.filter((r) => arrOf(obj(r.config.trust).crossAccount).some((t) => t.externalId !== true && t.mfa !== true)).length,
    publicResources: resources.filter((r) => publicByPolicy(r.type, r.config)).length,
    primitiveRoles: resources.filter((r) => r.type === 'gcp.iam.member' && strArr(r.config.primitiveRoles).length > 0).length,
    ownerSprawl: resources.filter((r) => r.type === 'azure.rbac.principal' && r.config.owner === true).length,
  };

  const findingIds = relevant
    .sort((a, b) => b.riskScore - a.riskScore || SEVERITY_RANK[b.severity as PostureSeverity] - SEVERITY_RANK[a.severity as PostureSeverity])
    .slice(0, 300)
    .map((f) => f.id);
  const findings = await findingsByIds(ctx, findingIds, catalog);
  return { summary, principals: full.slice(0, 1000), findings };
}

