// IaC scanning: Terraform plans (`terraform show -json`), CloudFormation templates and Kubernetes
// manifests are mapped onto the normalized resource shapes the collectors produce and judged by the
// same rule catalog (built-in and custom rules), so a misconfiguration fails review before it is
// deployed. Facts a template cannot know (account-wide settings, runtime exposure, last use, values
// computed at apply time) are marked unknown and the rules reading them are skipped, not guessed.
import { desc, eq } from 'drizzle-orm';
import { LineCounter, isMap, isSeq, parseAllDocuments, parseDocument, type Tags } from 'yaml';
import { postureIacScans, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import {
  IAC_FORMATS,
  POSTURE_SEVERITIES,
  SEVERITY_RANK,
  atLeast,
  type IacFileInput,
  type IacFinding,
  type IacFormat,
  type IacScanDetail,
  type IacScanSource,
  type IacScanSummary,
  type PostureSeverity,
} from '../../shared/posture';
import { baseline } from './baselines';
import type { K8sObject } from './cloudapi';
import { AWS_MANAGED_DOCS, DEPRECATED_RUNTIMES, MIN_EKS_VERSION } from './collectors/aws';
import { effectiveIngress } from './collectors/azure';
import { SECRET_NAME, arrOf, isSecretReference, isWorld, lastSegment, normalizeProtocol, obj, portRange, strArr, touchesUnknown, type NormalizedIngress } from './collectors/common';
import { k8sId, normalizeKubernetes } from './collectors/kubernetes';
import { ruleFrameworks } from './findings';
import {
  analyzeTrust,
  deniesInsecureTransport,
  escalationPaths,
  externalAccounts,
  grantsFullAdmin,
  isAdmin,
  isPublicPolicy,
  parsePolicy,
  publicActions,
  wildcardActions,
  type PolicyDocument,
} from './iam';
import { evaluateRule, type Catalog } from './rules';
import { rulePaths } from './scan';

/** Placeholder for a value that is set but only known once the change is applied. */
export const KNOWN_AFTER_APPLY = '(known after apply)';
export const IAC_MAX_FILES = 500;
const MAX_STORED = 2000;
const MAX_EVIDENCE = 25;
const IAC_CLUSTER = 'manifests';

type Values = Record<string, unknown>;

/** A resource mapped from a template. `resourceType` is null for kinds no rule covers. */
interface IacResource {
  address: string;
  sourceType: string;
  resourceType: string | null;
  name: string;
  region: string | null;
  tags: Record<string, string>;
  file: string;
  line: number | null;
  config: Values;
  unknown: string[];
}

interface Mapped {
  resourceType: string;
  name: string;
  region?: string | null;
  tags?: Record<string, string>;
  /** Keys whose value is `undefined` are unknown. */
  config: Values;
  unknown?: string[];
}

// ------------------------------------------------------------------------------------ helpers

const first = (v: unknown): Values => (Array.isArray(v) ? obj(v[0]) : obj(v));
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const truthy = (v: unknown) => /^(true|1|yes)$/i.test(String(v ?? '').trim());
const stringMap = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(obj(v)).map(([k, x]) => [k, String(x)]));
const ALL_BLOCKED = { blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true };
const PUBLIC_CANNED_ACLS: Record<string, string[]> = {
  'public-read': ['READ'],
  'public-read-write': ['READ', 'WRITE'],
  'authenticated-read': ['READ'],
  PublicRead: ['READ'],
  PublicReadWrite: ['READ', 'WRITE'],
  AuthenticatedRead: ['READ'],
};
const PUBLIC_GRANTEE = /\/groups\/global\/(AllUsers|AuthenticatedUsers)$/;
const DEFAULT_COMPUTE_SA = /^\d+-compute@developer\.gserviceaccount\.com$/;
const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_ELB_POLICY = 'ELBSecurityPolicy-TLS13-1-2-2021-06';

const envSecrets = (vars: Values) =>
  Object.entries(vars)
    .filter(([k, v]) => SECRET_NAME.test(k) && typeof v === 'string' && v !== '' && !isSecretReference(v))
    .map(([k]) => k);

const eksSupported = (version: string) => {
  const [maj, min] = version.split('.').map(Number);
  return (maj ?? 0) > MIN_EKS_VERSION[0] || ((maj ?? 0) === MIN_EKS_VERSION[0] && (min ?? 0) >= MIN_EKS_VERSION[1]);
};

const listener = (port: number, protocolIn: string, sslPolicyIn: string | null, redirectsToHttps: boolean) => {
  const protocol = protocolIn.toUpperCase();
  const sslPolicy = protocol === 'HTTPS' || protocol === 'TLS' ? (sslPolicyIn ?? DEFAULT_ELB_POLICY) : null;
  return { port, protocol, sslPolicy, redirectsToHttps, modernTls: !sslPolicy || /TLS13|TLS-1-2|FS-1-2/.test(sslPolicy) };
};

const ingressEntries = (protocolRaw: unknown, from: unknown, to: unknown, sources: string[]): NormalizedIngress[] => {
  const protocol = normalizeProtocol(protocolRaw);
  const [fromPort, toPort] = protocol === 'all' ? [0, 65535] : [num(from) ?? 0, num(to) ?? num(from) ?? 65535];
  return sources.map((source) => ({ protocol, fromPort, toPort, source, world: isWorld(source) }));
};

interface S3Facts {
  name: string;
  pab: typeof ALL_BLOCKED | null;
  /** undefined: the policy is computed at apply time. */
  policy: PolicyDocument | null | undefined;
  /** null: unknown (an existing bucket whose ownership controls are not in the template). */
  ownership: string | null;
  publicAclPermissions: string[];
  algorithm: string;
  kmsKeyId: string | null;
  bucketKey: boolean;
  versioning: { status: string; mfaDelete: boolean };
  loggingTarget: string | null;
}

/** The S3 bucket config, as the AWS collector computes it. Account-level public access blocks are
 * not visible to a template: the bucket's own settings are taken as effective. */
function s3Config(f: S3Facts): Values {
  const policyKnown = f.policy !== undefined;
  const policyPublic = policyKnown && isPublicPolicy(f.policy);
  const aclRaw = f.publicAclPermissions.length > 0;
  const aclPublic = aclRaw && f.ownership !== 'BucketOwnerEnforced';
  const publicKnown = policyKnown && (f.pab !== null || (!policyPublic && !aclRaw)) && (f.ownership !== null || !aclRaw);
  const external = policyKnown ? externalAccounts(f.policy, null) : [];
  return {
    arn: `arn:aws:s3:::${f.name}`,
    publicAccessBlock: f.pab ?? undefined,
    effectivePublicAccessBlock: f.pab ?? undefined,
    public: publicKnown ? (policyPublic && !f.pab?.restrictPublicBuckets) || (aclPublic && !f.pab?.ignorePublicAcls) : undefined,
    policyPublic: policyKnown ? policyPublic : undefined,
    aclPublic: f.ownership !== null || !aclRaw ? aclPublic : undefined,
    publicActions: policyKnown ? [...publicActions(f.policy), ...f.publicAclPermissions.map((p) => `acl:${p}`)] : undefined,
    // Without the deploying account's id every account principal looks external: judged only when there are none.
    externalAccounts: policyKnown && !external.length ? [] : undefined,
    secureTransport: policyKnown ? deniesInsecureTransport(f.policy) : undefined,
    encryption: { enabled: true, algorithm: f.algorithm, kmsKeyId: f.kmsKeyId, bucketKey: f.bucketKey },
    versioning: f.versioning,
    logging: { enabled: !!f.loggingTarget, targetBucket: f.loggingTarget },
    ownership: f.ownership ?? undefined,
  };
}

interface RoleFacts {
  attached: Array<{ name: string; arn: string }>;
  inline: string[];
  docs: PolicyDocument[];
  /** null when a policy could not be resolved and none of the known ones grants admin. */
  admin: boolean | null;
}

function finishRole(attached: RoleFacts['attached'], inline: string[], docs: PolicyDocument[], unresolved: boolean): RoleFacts {
  const admin = isAdmin(docs) ? true : unresolved ? null : false;
  return { attached, inline, docs, admin };
}

/** Resolves a managed policy ARN that is not defined in the template. */
function managedDoc(arn: string, docs: PolicyDocument[]): boolean {
  const doc = AWS_MANAGED_DOCS[arn];
  if (doc) docs.push(doc);
  return !!doc || arn.startsWith('arn:aws:iam::aws:policy/');
}

function roleConfig(trustDoc: PolicyDocument | null | undefined, path: string, facts: RoleFacts): Mapped['config'] {
  const trust = trustDoc === undefined ? undefined : analyzeTrust(trustDoc, null);
  return {
    path,
    serviceLinked: false,
    trust,
    attachedPolicies: facts.attached,
    inlinePolicies: facts.inline,
    admin: facts.admin ?? undefined,
    escalations: facts.admin === null ? undefined : facts.admin ? [] : escalationPaths(facts.docs),
  };
}

/** Trust policies naming other accounts cannot be judged without knowing the deploying account. */
const roleUnknown = (config: Values) => ((config.trust as { crossAccount?: unknown[] } | undefined)?.crossAccount?.length ? ['trust.crossAccount'] : []);

// ------------------------------------------------------------------------------------ terraform

interface TfInstance {
  address: string;
  /** Address without instance keys, as configuration references use it. */
  configAddress: string;
  modulePrefix: string;
  type: string;
  name: string;
  index: unknown;
  values: Values;
  afterUnknown: Values;
  creating: boolean;
  expressions: Values;
}

const stripKeys = (address: string) => address.replace(/\[[^\]]*\]/g, '');
const REF_ROOTS = new Set(['var', 'local', 'data', 'module', 'each', 'count', 'path', 'self', 'terraform']);

interface TfLink {
  attr: string;
  parents: string[];
  keys: string[];
}

/** Supporting resources and the attribute that ties them to the resource they configure. */
const TF_LINKS: Record<string, TfLink[]> = {};
const link = (types: string[], attr: string, parents: string[], keys: string[]) => {
  for (const t of types) (TF_LINKS[t] ??= []).push({ attr, parents, keys });
};
link(
  [
    'aws_s3_bucket_public_access_block',
    'aws_s3_bucket_policy',
    'aws_s3_bucket_acl',
    'aws_s3_bucket_ownership_controls',
    'aws_s3_bucket_server_side_encryption_configuration',
    'aws_s3_bucket_versioning',
    'aws_s3_bucket_logging',
  ],
  'bucket',
  ['aws_s3_bucket'],
  ['bucket', 'id'],
);
link(
  ['aws_security_group_rule', 'aws_vpc_security_group_ingress_rule', 'aws_vpc_security_group_egress_rule'],
  'security_group_id',
  ['aws_security_group', 'aws_default_security_group'],
  ['id'],
);
link(['aws_lambda_function_url', 'aws_lambda_permission'], 'function_name', ['aws_lambda_function'], ['function_name', 'arn', 'id']);
link(['aws_lb_listener', 'aws_alb_listener'], 'load_balancer_arn', ['aws_lb', 'aws_alb'], ['arn', 'id']);
link(['aws_iam_role_policy', 'aws_iam_role_policy_attachment', 'aws_iam_instance_profile'], 'role', ['aws_iam_role'], ['name', 'id']);
link(
  ['aws_iam_role_policy_attachment', 'aws_iam_user_policy_attachment', 'aws_iam_group_policy_attachment', 'aws_iam_policy_attachment'],
  'policy_arn',
  ['aws_iam_policy'],
  ['arn', 'id'],
);
link(['google_storage_bucket_iam_member', 'google_storage_bucket_iam_binding'], 'bucket', ['google_storage_bucket'], ['name', 'id']);
link(['azurerm_mssql_firewall_rule', 'azurerm_mssql_server_extended_auditing_policy', 'azurerm_mssql_database'], 'server_id', ['azurerm_mssql_server'], ['id']);
link(['azurerm_network_security_rule'], 'network_security_group_name', ['azurerm_network_security_group'], ['name']);
link(['azurerm_storage_account_network_rules', 'azurerm_storage_account_customer_managed_key'], 'storage_account_id', ['azurerm_storage_account'], ['id']);

class TfPlan {
  readonly instances: TfInstance[] = [];
  private byConfig = new Map<string, TfInstance[]>();
  private kids = new Map<TfInstance, Map<string, TfInstance[]>>();
  private roles = new Map<TfInstance, RoleFacts>();

  constructor(plan: Values) {
    const changes = new Map<string, Values>();
    for (const rc of arrOf(plan.resource_changes)) if (rc.mode !== 'data') changes.set(String(rc.address), rc);
    const expressions = new Map<string, Values>();
    const walkConfig = (mod: Values, prefix: string) => {
      for (const r of arrOf(mod.resources)) expressions.set(prefix + String(r.address), obj(r.expressions));
      for (const [name, call] of Object.entries(obj(mod.module_calls))) walkConfig(obj(obj(call).module), `${prefix}module.${name}.`);
    };
    walkConfig(obj(obj(plan.configuration).root_module), '');

    const seen = new Set<string>();
    const push = (address: string, type: string, name: string, index: unknown, values: Values, change: Values) => {
      if (seen.has(address)) return;
      seen.add(address);
      const configAddress = stripKeys(address);
      const modulePrefix = configAddress.slice(0, Math.max(0, configAddress.length - `${type}.${name}`.length));
      const inst: TfInstance = {
        address,
        configAddress,
        modulePrefix,
        type,
        name,
        index,
        values,
        afterUnknown: obj(change.after_unknown),
        creating: strArr(change.actions).includes('create'),
        expressions: expressions.get(configAddress) ?? {},
      };
      this.instances.push(inst);
      this.byConfig.set(configAddress, [...(this.byConfig.get(configAddress) ?? []), inst]);
    };
    const walk = (mod: Values) => {
      for (const r of arrOf(mod.resources)) {
        if (r.mode === 'data') continue;
        const address = String(r.address);
        push(address, String(r.type), String(r.name), r.index, obj(r.values), obj(changes.get(address)?.change));
      }
      for (const c of arrOf(mod.child_modules)) walk(c);
    };
    walk(obj(obj(plan.planned_values).root_module));
    // Plans rendered without planned_values: fall back to the changes' after state.
    for (const [address, rc] of changes) {
      const change = obj(rc.change);
      const actions = strArr(change.actions);
      if (actions.includes('delete') && !actions.includes('create')) continue;
      push(address, String(rc.type), String(rc.name), rc.index, obj(change.after), change);
    }
  }

  /** Whether an attribute is computed at apply time. */
  unknownAt(i: TfInstance, path: Array<string | number>): boolean {
    let cur: unknown = i.afterUnknown;
    for (const p of path) {
      if (cur === true) return true;
      if (!cur || typeof cur !== 'object') return false;
      cur = (cur as Record<string | number, unknown>)[p];
    }
    return cur === true;
  }

  /** Whether the configuration sets an attribute (by constant or reference). */
  configuredAt(i: TfInstance, path: Array<string | number>): boolean {
    let cur: unknown = i.expressions;
    for (const p of path) {
      if (!cur || typeof cur !== 'object') return false;
      cur = (cur as Record<string | number, unknown>)[p];
    }
    return cur !== undefined;
  }

  /** An attribute value; `KNOWN_AFTER_APPLY` when configured from a value computed at apply time. */
  value(i: TfInstance, attr: string): unknown {
    const v = i.values[attr];
    if (v !== undefined && v !== null) return v;
    return this.unknownAt(i, [attr]) && this.configuredAt(i, [attr]) ? KNOWN_AFTER_APPLY : v;
  }

  /** Instances `i` references through `attr`, restricted to `types`. */
  refs(i: TfInstance, attr: string, types: string[]): TfInstance[] {
    const out: TfInstance[] = [];
    for (const ref of strArr(obj(i.expressions[attr]).references)) {
      const parts = stripKeys(ref).split('.');
      if (parts.length < 2 || REF_ROOTS.has(parts[0]!) || !types.includes(parts[0]!)) continue;
      const candidates = this.byConfig.get(`${i.modulePrefix}${parts[0]}.${parts[1]}`) ?? [];
      const picked = candidates.length === 1 ? candidates : candidates.filter((c) => c.index !== undefined && c.index === i.index);
      for (const c of picked) if (!out.includes(c)) out.push(c);
    }
    return out;
  }

  /** The instance `i` points at through `attr`: by configuration reference, else by literal value. */
  linked(i: TfInstance, attr: string, types: string[], keys: string[]): TfInstance | null {
    const byRef = this.refs(i, attr, types);
    if (byRef.length) return byRef[0]!;
    const v = i.values[attr];
    if (typeof v !== 'string' || !v) return null;
    return this.instances.find((c) => types.includes(c.type) && keys.some((k) => c.values[k] === v)) ?? null;
  }

  /** Supporting resources of `type` attached to `parent`. */
  children(parent: TfInstance, type: string): TfInstance[] {
    if (!this.kids.size) {
      for (const inst of this.instances)
        for (const l of TF_LINKS[inst.type] ?? []) {
          const p = this.linked(inst, l.attr, l.parents, l.keys);
          if (!p) continue;
          const m = this.kids.get(p) ?? new Map<string, TfInstance[]>();
          m.set(inst.type, [...(m.get(inst.type) ?? []), inst]);
          this.kids.set(p, m);
        }
      if (!this.kids.size) this.kids.set({} as TfInstance, new Map());
    }
    return this.kids.get(parent)?.get(type) ?? [];
  }

  policyDoc(i: TfInstance, attr = 'policy'): PolicyDocument | null | undefined {
    const src = this.value(i, attr);
    return src === KNOWN_AFTER_APPLY ? undefined : parsePolicy(src);
  }

  roleFacts(role: TfInstance): RoleFacts {
    const cached = this.roles.get(role);
    if (cached) return cached;
    const attached: RoleFacts['attached'] = [];
    const inline: string[] = [];
    const docs: PolicyDocument[] = [];
    let unresolved = false;
    const addPolicy = (pol: TfInstance) => {
      const doc = this.policyDoc(pol);
      if (doc === undefined) unresolved = true;
      else if (doc) docs.push(doc);
      attached.push({ name: str(pol.values.name) ?? pol.name, arn: str(pol.values.arn) ?? KNOWN_AFTER_APPLY });
    };
    const addArn = (arn: string) => {
      attached.push({ name: arn.split('/').pop() ?? arn, arn });
      if (!managedDoc(arn, docs)) unresolved = true;
    };
    const managed = this.refs(role, 'managed_policy_arns', ['aws_iam_policy']);
    managed.forEach(addPolicy);
    for (const arn of strArr(role.values.managed_policy_arns)) addArn(arn);
    if (!managed.length && this.value(role, 'managed_policy_arns') === KNOWN_AFTER_APPLY) unresolved = true;
    for (const att of this.children(role, 'aws_iam_role_policy_attachment')) {
      const pol = this.linked(att, 'policy_arn', ['aws_iam_policy'], ['arn', 'id']);
      if (pol) addPolicy(pol);
      else if (str(att.values.policy_arn)) addArn(String(att.values.policy_arn));
      else unresolved = true;
    }
    for (const p of arrOf(role.values.inline_policy)) {
      if (!str(p.name)) continue;
      inline.push(String(p.name));
      const doc = parsePolicy(p.policy);
      if (doc) docs.push(doc);
    }
    for (const rp of this.children(role, 'aws_iam_role_policy')) {
      inline.push(str(rp.values.name) ?? rp.name);
      const doc = this.policyDoc(rp);
      if (doc === undefined) unresolved = true;
      else if (doc) docs.push(doc);
    }
    const facts = finishRole(attached, inline, docs, unresolved);
    this.roles.set(role, facts);
    return facts;
  }
}

const tfTags = (i: TfInstance) => stringMap(i.values.tags ?? i.values.labels);

type TfMapper = (i: TfInstance, t: TfPlan) => Mapped;

function tfSgIngress(i: TfInstance, t: TfPlan, direction: 'ingress' | 'egress'): NormalizedIngress[] {
  const legacy = (r: Values) => [
    ...strArr(r.cidr_blocks),
    ...strArr(r.ipv6_cidr_blocks),
    ...strArr(r.security_groups),
    ...strArr(r.source_security_group_id),
    ...strArr(r.prefix_list_ids),
    ...(r.self === true ? ['self'] : []),
  ];
  return [
    ...arrOf(i.values[direction]).flatMap((r) => ingressEntries(r.protocol, r.from_port, r.to_port, legacy(r))),
    ...t
      .children(i, 'aws_security_group_rule')
      .filter((r) => r.values.type === direction)
      .flatMap((r) => ingressEntries(r.values.protocol, r.values.from_port, r.values.to_port, legacy(r.values))),
    ...t.children(i, `aws_vpc_security_group_${direction}_rule`).flatMap((r) =>
      ingressEntries(
        r.values.ip_protocol,
        r.values.from_port,
        r.values.to_port,
        [r.values.cidr_ipv4, r.values.cidr_ipv6, r.values.referenced_security_group_id, r.values.prefix_list_id].filter((s): s is string => !!str(s)),
      ),
    ),
  ];
}

const tfSecurityGroup: TfMapper = (i, t) => ({
  resourceType: 'aws.ec2.security-group',
  name: str(i.values.name) ?? i.name,
  tags: tfTags(i),
  config: {
    groupId: str(i.values.id) ?? undefined,
    groupName: str(i.values.name) ?? i.name,
    vpcId: t.value(i, 'vpc_id') ?? null,
    isDefault: i.type === 'aws_default_security_group',
    ingress: tfSgIngress(i, t, 'ingress'),
    egress: tfSgIngress(i, t, 'egress'),
  },
});

const tfLoadBalancer: TfMapper = (i, t) => {
  const v = i.values;
  const type = String(v.load_balancer_type ?? 'application');
  return {
    resourceType: 'aws.elb.load-balancer',
    name: str(v.name) ?? i.name,
    tags: tfTags(i),
    config: {
      type,
      scheme: v.internal === true ? 'internal' : 'internet-facing',
      listeners: [...t.children(i, 'aws_lb_listener'), ...t.children(i, 'aws_alb_listener')].map((l) => {
        const action = first(l.values.default_action);
        return listener(
          num(l.values.port) ?? 0,
          String(l.values.protocol ?? (type === 'network' ? 'TCP' : 'HTTP')),
          str(l.values.ssl_policy),
          action.type === 'redirect' && String(first(action.redirect).protocol ?? '').toUpperCase() === 'HTTPS',
        );
      }),
      accessLogs: first(v.access_logs).enabled === true,
      deletionProtection: v.enable_deletion_protection === true,
      dropInvalidHeaders: v.drop_invalid_header_fields === true,
    },
  };
};

const TF_MAPPERS: Record<string, TfMapper> = {
  aws_s3_bucket: (i, t) => {
    const kid = (type: string) => t.children(i, type)[0];
    const name = str(i.values.bucket) ?? i.name;
    const pabRes = kid('aws_s3_bucket_public_access_block');
    const policyRes = kid('aws_s3_bucket_policy');
    const ownRes = kid('aws_s3_bucket_ownership_controls');
    const aclRes = kid('aws_s3_bucket_acl');
    const sseRes = kid('aws_s3_bucket_server_side_encryption_configuration');
    const verRes = kid('aws_s3_bucket_versioning');
    const logRes = kid('aws_s3_bucket_logging');
    const acl = String((aclRes ? aclRes.values.acl : i.values.acl) ?? 'private');
    const grants = aclRes ? arrOf(first(aclRes.values.access_control_policy).grant) : [];
    const sseRule = first((sseRes ? sseRes.values : first(i.values.server_side_encryption_configuration)).rule);
    const sseDefault = first(sseRule.apply_server_side_encryption_by_default);
    const verCfg = verRes ? first(verRes.values.versioning_configuration) : null;
    const inlineVer = first(i.values.versioning);
    const loggingTarget = logRes ? t.value(logRes, 'target_bucket') : first(i.values.logging).target_bucket;
    // New buckets get the S3 defaults: public access blocked, ACLs disabled, SSE-S3 encryption.
    const policy = policyRes ? t.policyDoc(policyRes) : i.creating && !t.configuredAt(i, ['policy']) ? null : t.policyDoc(i);
    return {
      resourceType: 'aws.s3.bucket',
      name,
      tags: tfTags(i),
      config: s3Config({
        name,
        pab: pabRes
          ? {
              blockPublicAcls: pabRes.values.block_public_acls === true,
              ignorePublicAcls: pabRes.values.ignore_public_acls === true,
              blockPublicPolicy: pabRes.values.block_public_policy === true,
              restrictPublicBuckets: pabRes.values.restrict_public_buckets === true,
            }
          : i.creating
            ? ALL_BLOCKED
            : null,
        policy,
        ownership: ownRes ? String(first(ownRes.values.rule).object_ownership ?? 'ObjectWriter') : i.creating ? 'BucketOwnerEnforced' : null,
        publicAclPermissions: [
          ...(PUBLIC_CANNED_ACLS[acl] ?? []),
          ...grants.filter((g) => PUBLIC_GRANTEE.test(String(first(g.grantee).uri ?? ''))).map((g) => String(g.permission ?? 'READ')),
        ],
        algorithm: String(sseDefault.sse_algorithm ?? 'AES256'),
        kmsKeyId: str(sseDefault.kms_master_key_id) ?? (sseRes && t.unknownAt(sseRes, ['rule']) ? KNOWN_AFTER_APPLY : null),
        bucketKey: sseRule.bucket_key_enabled === true,
        versioning: verCfg
          ? { status: String(verCfg.status ?? 'Disabled'), mfaDelete: verCfg.mfa_delete === 'Enabled' }
          : { status: inlineVer.enabled === true ? 'Enabled' : 'Disabled', mfaDelete: inlineVer.mfa_delete === true },
        loggingTarget: str(loggingTarget),
      }),
    };
  },

  aws_security_group: tfSecurityGroup,
  aws_default_security_group: tfSecurityGroup,

  aws_instance: (i, t) => {
    const v = i.values;
    const mo = first(v.metadata_options);
    const profile = t.linked(i, 'iam_instance_profile', ['aws_iam_instance_profile'], ['name', 'id']);
    const role = profile ? t.linked(profile, 'role', ['aws_iam_role'], ['name', 'id']) : null;
    const profileName = t.value(i, 'iam_instance_profile');
    return {
      resourceType: 'aws.ec2.instance',
      name: str(stringMap(v.tags).Name) ?? i.name,
      tags: tfTags(i),
      config: {
        state: 'running',
        instanceType: v.instance_type,
        imageId: t.value(i, 'ami') ?? null,
        publicIp: v.associate_public_ip_address === true ? KNOWN_AFTER_APPLY : v.associate_public_ip_address === false ? null : undefined,
        subnetId: t.value(i, 'subnet_id') ?? null,
        securityGroups: [...strArr(v.vpc_security_group_ids), ...strArr(v.security_groups)],
        iamRole: role ? (str(role.values.name) ?? role.name) : (str(profileName) ?? null),
        // Instances launched without metadata options accept IMDSv1.
        metadataOptions: {
          httpTokens: String(mo.http_tokens ?? 'optional'),
          httpEndpoint: String(mo.http_endpoint ?? 'enabled'),
          hopLimit: num(mo.http_put_response_hop_limit) ?? 1,
        },
        roleAdmin: role ? (t.roleFacts(role).admin ?? undefined) : profileName ? undefined : false,
        stoppedSince: null,
      },
    };
  },

  aws_ebs_volume: (i, t) => ({
    resourceType: 'aws.ec2.volume',
    name: str(stringMap(i.values.tags).Name) ?? i.name,
    tags: tfTags(i),
    config: {
      // Unset: the account's EBS encryption-by-default setting decides.
      encrypted: typeof i.values.encrypted === 'boolean' ? i.values.encrypted : undefined,
      kmsKeyId: t.value(i, 'kms_key_id') ?? null,
      sizeGb: num(i.values.size),
      state: 'available',
    },
  }),

  aws_db_instance: (i, t) => {
    const v = i.values;
    return {
      resourceType: 'aws.rds.instance',
      name: str(v.identifier) ?? i.name,
      tags: tfTags(i),
      config: {
        dbInstanceId: str(v.identifier) ?? i.name,
        engine: v.engine ?? null,
        engineVersion: v.engine_version ?? null,
        instanceClass: v.instance_class ?? null,
        publiclyAccessible: v.publicly_accessible === true,
        storageEncrypted: typeof v.storage_encrypted === 'boolean' ? v.storage_encrypted : t.unknownAt(i, ['storage_encrypted']) ? undefined : false,
        kmsKeyId: t.value(i, 'kms_key_id') ?? null,
        multiAz: v.multi_az === true,
        backupRetentionDays: num(v.backup_retention_period) ?? 1,
        deletionProtection: v.deletion_protection === true,
        autoMinorVersionUpgrade: v.auto_minor_version_upgrade !== false,
        iamAuth: v.iam_database_authentication_enabled === true,
        vpcSecurityGroups: strArr(v.vpc_security_group_ids),
      },
    };
  },

  aws_cloudtrail: (i, t) => {
    const v = i.values;
    const selectors = arrOf(v.event_selector);
    const advanced = arrOf(v.advanced_event_selector);
    const fieldIs = (field: string, value: string) => advanced.some((a) => arrOf(a.field_selector).some((f) => f.field === field && strArr(f.equals).includes(value)));
    return {
      resourceType: 'aws.cloudtrail.trail',
      name: str(v.name) ?? i.name,
      tags: tfTags(i),
      config: {
        multiRegion: v.is_multi_region_trail === true,
        logging: v.enable_logging !== false,
        logFileValidation: v.enable_log_file_validation === true,
        kmsKeyId: t.value(i, 'kms_key_id') ?? null,
        s3Bucket: t.value(i, 's3_bucket_name') ?? null,
        cloudWatchLogsGroup: t.value(i, 'cloud_watch_logs_group_arn') ?? null,
        managementEvents: selectors.length
          ? selectors.some((s) => s.include_management_events !== false)
          : advanced.length
            ? fieldIs('eventCategory', 'Management')
            : true,
        s3DataEvents: selectors.some((s) => arrOf(s.data_resource).some((d) => d.type === 'AWS::S3::Object')) || fieldIs('resources.type', 'AWS::S3::Object'),
      },
    };
  },

  aws_kms_key: (i, t) => {
    const policy = t.policyDoc(i);
    return {
      resourceType: 'aws.kms.key',
      name: str(i.values.description) ?? i.name,
      tags: tfTags(i),
      config: {
        manager: 'CUSTOMER',
        state: i.values.is_enabled === false ? 'Disabled' : 'Enabled',
        spec: String(i.values.customer_master_key_spec ?? 'SYMMETRIC_DEFAULT'),
        rotation: i.values.enable_key_rotation === true,
        policyPublic: policy === undefined ? undefined : isPublicPolicy(policy),
      },
    };
  },

  aws_lambda_function: (i, t) => {
    const v = i.values;
    const runtime = str(v.runtime);
    const url = t.children(i, 'aws_lambda_function_url')[0];
    const role = t.linked(i, 'role', ['aws_iam_role'], ['arn']);
    const roleArn = str(v.role);
    return {
      resourceType: 'aws.lambda.function',
      name: str(v.function_name) ?? i.name,
      tags: tfTags(i),
      config: {
        runtime,
        deprecatedRuntime: runtime !== null && DEPRECATED_RUNTIMES.has(runtime),
        role: role ? (str(role.values.name) ?? role.name) : roleArn ? (roleArn.split('/').pop() ?? roleArn) : undefined,
        functionUrl: url ? { url: KNOWN_AFTER_APPLY, authType: String(url.values.authorization_type ?? 'AWS_IAM') } : null,
        policyPublic: t.children(i, 'aws_lambda_permission').some((p) => p.values.principal === '*'),
        envVars: Object.keys(obj(first(v.environment).variables)),
        envSecrets: envSecrets(obj(first(v.environment).variables)),
        tracing: String(first(v.tracing_config).mode ?? 'PassThrough'),
        roleAdmin: role ? (t.roleFacts(role).admin ?? undefined) : undefined,
      },
    };
  },

  aws_eks_cluster: (i) => {
    const v = i.values;
    const vpc = first(v.vpc_config);
    const version = str(v.version);
    const cidrs = strArr(vpc.public_access_cidrs);
    return {
      resourceType: 'aws.eks.cluster',
      name: str(v.name) ?? i.name,
      tags: tfTags(i),
      config: {
        version: version ?? undefined,
        supportedVersion: version ? eksSupported(version) : undefined,
        endpointPublicAccess: vpc.endpoint_public_access !== false,
        publicAccessCidrs: cidrs.length ? cidrs : ['0.0.0.0/0'],
        endpointPrivateAccess: vpc.endpoint_private_access === true,
        secretsEncryption: arrOf(v.encryption_config).some((e) => strArr(e.resources).includes('secrets')),
        logging: strArr(v.enabled_cluster_log_types),
      },
    };
  },

  aws_lb: tfLoadBalancer,
  aws_alb: tfLoadBalancer,

  aws_iam_role: (i, t) => {
    const config = roleConfig(t.policyDoc(i, 'assume_role_policy'), String(i.values.path ?? '/'), t.roleFacts(i));
    return { resourceType: 'aws.iam.role', name: str(i.values.name) ?? i.name, tags: tfTags(i), config, unknown: roleUnknown(config) };
  },

  aws_iam_policy: (i, t) => {
    const doc = t.policyDoc(i);
    const attachments = ['aws_iam_role_policy_attachment', 'aws_iam_user_policy_attachment', 'aws_iam_group_policy_attachment', 'aws_iam_policy_attachment'].reduce(
      (n, type) => n + t.children(i, type).length,
      0,
    );
    return {
      resourceType: 'aws.iam.policy',
      name: str(i.values.name) ?? i.name,
      tags: tfTags(i),
      config: {
        // Unattached in the plan: it may be attached elsewhere.
        attachments: attachments || undefined,
        fullAdmin: doc === undefined ? undefined : grantsFullAdmin(doc),
        wildcardActions: doc === undefined ? undefined : wildcardActions([doc]),
        document: doc ?? undefined,
      },
    };
  },

  google_storage_bucket: (i, t) => {
    const v = i.values;
    const members = [
      ...t.children(i, 'google_storage_bucket_iam_member').flatMap((m) => strArr(m.values.member)),
      ...t.children(i, 'google_storage_bucket_iam_binding').flatMap((b) => strArr(b.values.members)),
    ];
    const publicMembers = [...new Set(members.filter((m) => m === 'allUsers' || m === 'allAuthenticatedUsers'))];
    const prevention = String(v.public_access_prevention ?? 'inherited');
    return {
      resourceType: 'gcp.storage.bucket',
      name: str(v.name) ?? i.name,
      region: str(v.location)?.toLowerCase() ?? null,
      tags: tfTags(i),
      config: {
        location: v.location ?? null,
        storageClass: String(v.storage_class ?? 'STANDARD'),
        uniformBucketLevelAccess: v.uniform_bucket_level_access === true,
        publicAccessPrevention: prevention,
        public: publicMembers.length > 0 && prevention !== 'enforced',
        publicMembers,
        versioning: first(v.versioning).enabled === true,
        logging: !!str(first(v.logging).log_bucket),
        retentionPolicy: arrOf(v.retention_policy).length > 0,
        cmek: !!str(first(v.encryption).default_kms_key_name),
      },
    };
  },

  google_compute_firewall: (i) => {
    const v = i.values;
    const direction = String(v.direction ?? 'INGRESS');
    const ranges = strArr(v.source_ranges);
    const tagged = [...strArr(v.source_tags).map((x) => `tag:${x}`), ...strArr(v.source_service_accounts).map((s) => `sa:${s}`)];
    // An ingress rule without any source applies to every address.
    const sourceRanges = direction === 'INGRESS' && !ranges.length && !tagged.length ? ['0.0.0.0/0'] : ranges;
    const sources = [...sourceRanges, ...tagged];
    return {
      resourceType: 'gcp.compute.firewall',
      name: str(v.name) ?? i.name,
      config: {
        network: lastSegment(v.network),
        direction,
        disabled: v.disabled === true,
        priority: num(v.priority) ?? 1000,
        logging: arrOf(v.log_config).length > 0,
        sourceRanges,
        ingress:
          direction === 'INGRESS'
            ? arrOf(v.allow).flatMap((a) => {
                const protocol = normalizeProtocol(a.protocol);
                const portRanges = protocol === 'all' || !strArr(a.ports).length ? [[0, 65535] as [number, number]] : strArr(a.ports).map(portRange);
                return portRanges.flatMap(([fromPort, toPort]) => sources.map((source) => ({ protocol, fromPort, toPort, source, world: isWorld(source) })));
              })
            : [],
      },
    };
  },

  google_compute_instance: (i, t) => {
    const v = i.values;
    const sa = arrOf(v.service_account)[0] ?? null;
    const emailSet = !!sa && (!!str(sa.email) || t.configuredAt(i, ['service_account', 0, 'email']));
    const email = sa ? (str(sa.email) ?? (emailSet ? KNOWN_AFTER_APPLY : null)) : null;
    const scopes = sa ? strArr(sa.scopes).map((s) => (s.includes('/') ? s : `https://www.googleapis.com/auth/${s}`)) : [];
    const md = obj(v.metadata);
    const shielded = first(v.shielded_instance_config);
    const nics = arrOf(v.network_interface);
    const zone = str(v.zone);
    return {
      resourceType: 'gcp.compute.instance',
      name: str(v.name) ?? i.name,
      region: zone ? zone.replace(/-[a-z]$/, '') : null,
      tags: tfTags(i),
      config: {
        zone,
        status: String(v.desired_status ?? 'RUNNING'),
        machineType: v.machine_type ?? null,
        network: lastSegment(nics[0]?.network),
        networkTags: strArr(v.tags),
        publicIp: nics.some((n) => arrOf(n.access_config).length > 0),
        serviceAccount: sa ? (email ?? 'default compute service account') : null,
        defaultServiceAccount: !!sa && (email === null || DEFAULT_COMPUTE_SA.test(email)),
        scopes,
        fullApiScope: scopes.includes(CLOUD_PLATFORM),
        shieldedVm: {
          secureBoot: shielded.enable_secure_boot === true,
          vtpm: shielded.enable_vtpm !== false,
          integrityMonitoring: shielded.enable_integrity_monitoring !== false,
        },
        ipForwarding: v.can_ip_forward === true,
        serialPort: truthy(md['serial-port-enable']),
        blockProjectSshKeys: truthy(md['block-project-ssh-keys']),
        // Unset on the instance: the project metadata decides.
        osLogin: md['enable-oslogin'] !== undefined ? truthy(md['enable-oslogin']) : undefined,
      },
    };
  },

  google_sql_database_instance: (i) => {
    const v = i.values;
    const settings = first(v.settings);
    const ip = first(settings.ip_configuration);
    const backup = first(settings.backup_configuration);
    const nets = arrOf(ip.authorized_networks).map((n) => String(n.value ?? ''));
    const publicIp = ip.ipv4_enabled !== false;
    const sslMode = str(ip.ssl_mode) ?? (ip.require_ssl === true ? 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED' : 'ALLOW_UNENCRYPTED_AND_ENCRYPTED');
    return {
      resourceType: 'gcp.sql.instance',
      name: str(v.name) ?? i.name,
      region: str(v.region),
      config: {
        databaseVersion: v.database_version ?? null,
        publicIp,
        authorizedNetworks: nets,
        worldAuthorized: publicIp && nets.some((n) => isWorld(n)),
        requireSsl: ip.require_ssl === true || sslMode !== 'ALLOW_UNENCRYPTED_AND_ENCRYPTED',
        sslMode,
        backups: backup.enabled === true,
        pointInTimeRecovery: backup.point_in_time_recovery_enabled === true || backup.binary_log_enabled === true,
      },
    };
  },

  azurerm_storage_account: (i, t) => {
    const v = i.values;
    const rulesRes = t.children(i, 'azurerm_storage_account_network_rules')[0];
    return {
      resourceType: 'azure.storage.account',
      name: str(v.name) ?? i.name,
      region: str(v.location),
      tags: tfTags(i),
      config: {
        kind: String(v.account_kind ?? 'StorageV2'),
        httpsOnly: (v.https_traffic_only_enabled ?? v.enable_https_traffic_only) !== false,
        minTlsVersion: String(v.min_tls_version ?? 'TLS1_2'),
        allowBlobPublicAccess: (v.allow_nested_items_to_be_public ?? v.allow_blob_public_access) !== false,
        publicNetworkAccess: v.public_network_access_enabled === false ? 'Disabled' : 'Enabled',
        networkDefaultAction: String((rulesRes ? rulesRes.values.default_action : first(v.network_rules).default_action) ?? 'Allow'),
        infrastructureEncryption: v.infrastructure_encryption_enabled === true,
        cmek: arrOf(v.customer_managed_key).length > 0 || t.children(i, 'azurerm_storage_account_customer_managed_key').length > 0,
        allowSharedKeyAccess: v.shared_access_key_enabled !== false,
      },
    };
  },

  azurerm_key_vault: (i) => {
    const v = i.values;
    return {
      resourceType: 'azure.keyvault.vault',
      name: str(v.name) ?? i.name,
      region: str(v.location),
      tags: tfTags(i),
      config: {
        softDelete: true,
        purgeProtection: v.purge_protection_enabled === true,
        rbacAuthorization: (v.enable_rbac_authorization ?? v.rbac_authorization_enabled) === true,
        publicNetworkAccess: v.public_network_access_enabled === false ? 'Disabled' : 'Enabled',
        networkDefaultAction: String(first(v.network_acls).default_action ?? 'Allow'),
      },
    };
  },

  azurerm_mssql_server: (i, t) => {
    const v = i.values;
    const firewall = t.children(i, 'azurerm_mssql_firewall_rule').map((r) => {
      const start = String(r.values.start_ip_address ?? '');
      const end = String(r.values.end_ip_address ?? '');
      return { name: str(r.values.name) ?? r.name, start, end, world: start === '0.0.0.0' && end === '255.255.255.255', azureServices: start === '0.0.0.0' && end === '0.0.0.0' };
    });
    const audit = t.children(i, 'azurerm_mssql_server_extended_auditing_policy')[0];
    const databases = t.children(i, 'azurerm_mssql_database');
    return {
      resourceType: 'azure.sql.server',
      name: str(v.name) ?? i.name,
      region: str(v.location),
      tags: tfTags(i),
      config: {
        version: v.version ?? null,
        publicNetworkAccess: v.public_network_access_enabled === false ? 'Disabled' : 'Enabled',
        minimalTlsVersion: String(v.minimum_tls_version ?? '1.2'),
        firewall,
        worldFirewall: firewall.some((r) => r.world),
        // Auditing may be configured outside the plan (policy, portal): judged only when declared here.
        auditing: audit ? audit.values.enabled !== false : undefined,
        auditRetentionDays: audit ? (num(audit.values.retention_in_days) ?? 0) : undefined,
        adAdmin: arrOf(v.azuread_administrator).length > 0,
        tdeAllDatabases: databases.every((d) => d.values.transparent_data_encryption_enabled !== false),
        databases: databases.length,
      },
    };
  },

  azurerm_network_security_group: (i, t) => {
    const rules = [...arrOf(i.values.security_rule), ...t.children(i, 'azurerm_network_security_rule').map((r) => r.values)]
      .filter((r) => String(r.direction ?? 'Inbound') === 'Inbound')
      .map((r) => ({
        name: String(r.name ?? ''),
        priority: num(r.priority) ?? 4096,
        access: String(r.access ?? 'Allow'),
        protocol: normalizeProtocol(r.protocol),
        sources: [...strArr(r.source_address_prefix), ...strArr(r.source_address_prefixes)].filter(Boolean),
        ranges: [...strArr(r.destination_port_range), ...strArr(r.destination_port_ranges)].filter(Boolean).map(portRange),
      }))
      .sort((a, b) => a.priority - b.priority);
    return { resourceType: 'azure.network.nsg', name: str(i.values.name) ?? i.name, region: str(i.values.location), tags: tfTags(i), config: { ingress: effectiveIngress(rules) } };
  },
};

const TF_SUPPORTING = new Set([...Object.keys(TF_LINKS)]);

function terraformResources(plan: Values, file: string): IacResource[] {
  const t = new TfPlan(plan);
  const out: IacResource[] = [];
  for (const i of t.instances) {
    if (TF_SUPPORTING.has(i.type)) continue;
    const mapper = TF_MAPPERS[i.type];
    const base = { address: i.address, sourceType: i.type, file, line: null };
    if (!mapper) {
      out.push({ ...base, resourceType: null, name: i.name, region: null, tags: {}, config: {}, unknown: [] });
      continue;
    }
    const m = mapper(i, t);
    out.push({ ...base, resourceType: m.resourceType, name: m.name, region: m.region ?? null, tags: m.tags ?? {}, config: m.config, unknown: m.unknown ?? [] });
  }
  return out;
}

// ------------------------------------------------------------------------------------ cloudformation

const CFN_FUNCTIONS = ['Ref', 'Sub', 'GetAtt', 'Join', 'If', 'Select', 'Split', 'FindInMap', 'GetAZs', 'ImportValue', 'Base64', 'Cidr', 'Equals', 'Not', 'And', 'Or', 'Condition', 'Transform', 'Length', 'ToJsonString'];
const cfnKey = (f: string) => (f === 'Ref' || f === 'Condition' ? f : `Fn::${f}`);
interface JsonNode {
  toJSON(): unknown;
}
/** The short-form intrinsic tags (`!Ref`, `!GetAtt`, …) in their scalar, sequence and mapping forms. */
const CFN_TAGS = CFN_FUNCTIONS.flatMap((f) => [
  { tag: `!${f}`, resolve: (s: string) => ({ [cfnKey(f)]: f === 'GetAtt' ? s.split('.') : s }) },
  { tag: `!${f}`, collection: 'seq' as const, resolve: (c: JsonNode) => ({ [cfnKey(f)]: c.toJSON() }) },
  { tag: `!${f}`, collection: 'map' as const, resolve: (c: JsonNode) => ({ [cfnKey(f)]: c.toJSON() }) },
]) as unknown as Tags;

const isFn = (v: unknown): boolean => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0] === 'Condition' || keys[0]!.startsWith('Fn::'));
};
/** A literal value, or `KNOWN_AFTER_APPLY` for an intrinsic. */
const cv = (v: unknown): unknown => (isFn(v) ? KNOWN_AFTER_APPLY : v);
/** A boolean property: undefined when computed by an intrinsic. */
const cbool = (v: unknown, dflt: boolean): boolean | undefined => (v === undefined || v === null ? dflt : isFn(v) ? undefined : v === true || String(v).toLowerCase() === 'true');
/** The logical id an intrinsic points at (`Ref`, `GetAtt`). */
const refTo = (v: unknown): string | null => {
  const o = obj(v);
  if (typeof o.Ref === 'string') return o.Ref;
  const att = o['Fn::GetAtt'];
  if (Array.isArray(att)) return typeof att[0] === 'string' ? att[0] : null;
  return typeof att === 'string' ? (att.split('.')[0] ?? null) : null;
};
/** A literal ARN, resolving the pseudo partition in `!Sub` strings. */
const cfnArn = (v: unknown): string | null => {
  if (typeof v === 'string') return v;
  const sub = obj(v)['Fn::Sub'];
  return typeof sub === 'string' && !/\$\{(?!AWS::Partition\})/.test(sub) ? sub.replaceAll('${AWS::Partition}', 'aws') : null;
};
const cfnTags = (p: Values) => Object.fromEntries(arrOf(p.Tags).filter((x) => typeof x.Key === 'string' && !isFn(x.Value)).map((x) => [String(x.Key), String(x.Value)]));

interface CfnResource {
  logicalId: string;
  type: string;
  props: Values;
  line: number | null;
}

class CfnTemplate {
  private readonly byId: Map<string, CfnResource>;
  constructor(readonly resources: CfnResource[]) {
    this.byId = new Map(resources.map((r) => [r.logicalId, r]));
  }
  get(id: string | null, type?: string): CfnResource | null {
    const r = id ? this.byId.get(id) : undefined;
    return r && (!type || r.type === type) ? r : null;
  }
  ofType(type: string): CfnResource[] {
    return this.resources.filter((r) => r.type === type);
  }
  /** Resources of `type` whose `prop` points at `target` (by reference, or by literal name). */
  pointing(type: string, prop: string, target: CfnResource, names: Array<unknown> = []): CfnResource[] {
    return this.ofType(type).filter((r) => {
      const v = r.props[prop];
      return refTo(v) === target.logicalId || (typeof v === 'string' && names.includes(v));
    });
  }
  roleFacts(role: CfnResource): RoleFacts {
    const attached: RoleFacts['attached'] = [];
    const inline: string[] = [];
    const docs: PolicyDocument[] = [];
    let unresolved = false;
    const p = role.props;
    for (const ref of Array.isArray(p.ManagedPolicyArns) ? p.ManagedPolicyArns : []) {
      const local = this.get(refTo(ref), 'AWS::IAM::ManagedPolicy');
      if (local) {
        const doc = parsePolicy(local.props.PolicyDocument);
        if (doc) docs.push(doc);
        attached.push({ name: str(local.props.ManagedPolicyName) ?? local.logicalId, arn: KNOWN_AFTER_APPLY });
        continue;
      }
      const arn = cfnArn(ref);
      if (!arn) {
        unresolved = true;
        continue;
      }
      attached.push({ name: arn.split('/').pop() ?? arn, arn });
      if (!managedDoc(arn, docs)) unresolved = true;
    }
    for (const pol of arrOf(p.Policies)) {
      inline.push(String(pol.PolicyName ?? 'inline'));
      const doc = parsePolicy(pol.PolicyDocument);
      if (doc) docs.push(doc);
    }
    for (const type of ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'])
      for (const pol of this.ofType(type).filter((x) => (Array.isArray(x.props.Roles) ? x.props.Roles : []).some((r) => refTo(r) === role.logicalId || r === p.RoleName))) {
        const doc = parsePolicy(pol.props.PolicyDocument);
        if (doc) docs.push(doc);
        if (type === 'AWS::IAM::Policy') inline.push(str(pol.props.PolicyName) ?? pol.logicalId);
        else attached.push({ name: str(pol.props.ManagedPolicyName) ?? pol.logicalId, arn: KNOWN_AFTER_APPLY });
      }
    return finishRole(attached, inline, docs, unresolved);
  }
}

type CfnMapper = (r: CfnResource, t: CfnTemplate) => Mapped;

const cfnName = (r: CfnResource, prop: string) => str(r.props[prop]) ?? r.logicalId;

function cfnSgRules(entries: Values[]): NormalizedIngress[] {
  return entries.flatMap((e) =>
    ingressEntries(
      e.IpProtocol,
      e.FromPort,
      e.ToPort,
      [e.CidrIp, e.CidrIpv6, e.SourceSecurityGroupId ?? e.DestinationSecurityGroupId, e.SourcePrefixListId ?? e.DestinationPrefixListId]
        .filter((s) => s !== undefined && s !== null)
        .map((s) => (isFn(s) ? `ref:${refTo(s) ?? 'computed'}` : String(s))),
    ),
  );
}

const CFN_MAPPERS: Record<string, CfnMapper> = {
  'AWS::S3::Bucket': (r, t) => {
    const p = r.props;
    const name = cfnName(r, 'BucketName');
    const pabRaw = obj(p.PublicAccessBlockConfiguration);
    const flags = [pabRaw.BlockPublicAcls, pabRaw.IgnorePublicAcls, pabRaw.BlockPublicPolicy, pabRaw.RestrictPublicBuckets].map((x) => cbool(x, p.PublicAccessBlockConfiguration === undefined));
    const policies = t.pointing('AWS::S3::BucketPolicy', 'Bucket', r, [p.BucketName]);
    const sse = first(obj(p.BucketEncryption).ServerSideEncryptionConfiguration);
    const sseDefault = obj(sse.ServerSideEncryptionByDefault);
    const logging = p.LoggingConfiguration === undefined ? null : obj(p.LoggingConfiguration);
    return {
      resourceType: 'aws.s3.bucket',
      name,
      tags: cfnTags(p),
      config: s3Config({
        name,
        pab: flags.some((f) => f === undefined)
          ? null
          : { blockPublicAcls: flags[0]!, ignorePublicAcls: flags[1]!, blockPublicPolicy: flags[2]!, restrictPublicBuckets: flags[3]! },
        policy: policies.length ? parsePolicy(policies[0]!.props.PolicyDocument) : null,
        ownership: str(first(obj(p.OwnershipControls).Rules).ObjectOwnership) ?? 'BucketOwnerEnforced',
        publicAclPermissions: PUBLIC_CANNED_ACLS[String(p.AccessControl ?? 'Private')] ?? [],
        algorithm: str(sseDefault.SSEAlgorithm) ?? 'AES256',
        kmsKeyId: (cv(sseDefault.KMSMasterKeyID) as string | undefined) ?? null,
        bucketKey: cbool(sse.BucketKeyEnabled, false) === true,
        versioning: { status: str(obj(p.VersioningConfiguration).Status) ?? 'Disabled', mfaDelete: false },
        loggingTarget: logging ? ((cv(logging.DestinationBucketName) as string | undefined) ?? name) : null,
      }),
    };
  },

  'AWS::EC2::SecurityGroup': (r, t) => {
    const p = r.props;
    const extra = (type: string) => t.pointing(type, 'GroupId', r).map((x) => x.props);
    const egress = [...arrOf(p.SecurityGroupEgress), ...extra('AWS::EC2::SecurityGroupEgress')];
    return {
      resourceType: 'aws.ec2.security-group',
      name: cfnName(r, 'GroupName'),
      tags: cfnTags(p),
      config: {
        groupName: cfnName(r, 'GroupName'),
        vpcId: cv(p.VpcId) ?? null,
        isDefault: false,
        ingress: cfnSgRules([...arrOf(p.SecurityGroupIngress), ...extra('AWS::EC2::SecurityGroupIngress')]),
        // Without egress rules a VPC security group allows all outbound traffic.
        egress: egress.length ? cfnSgRules(egress) : ingressEntries('-1', 0, 65535, ['0.0.0.0/0']),
      },
    };
  },

  'AWS::EC2::Instance': (r, t) => {
    const p = r.props;
    const assoc = arrOf(p.NetworkInterfaces)
      .map((n) => n.AssociatePublicIpAddress)
      .find((x) => x !== undefined);
    const profile = t.get(refTo(p.IamInstanceProfile), 'AWS::IAM::InstanceProfile');
    const role = profile ? t.get(refTo((Array.isArray(profile.props.Roles) ? profile.props.Roles : [])[0]), 'AWS::IAM::Role') : null;
    const template = t.get(refTo(obj(p.LaunchTemplate).LaunchTemplateId), 'AWS::EC2::LaunchTemplate');
    const mo = obj(obj(template?.props.LaunchTemplateData).MetadataOptions);
    const publicIp = assoc === undefined ? undefined : cbool(assoc, false) === undefined ? undefined : cbool(assoc, false) ? KNOWN_AFTER_APPLY : null;
    return {
      resourceType: 'aws.ec2.instance',
      name: cfnTags(p).Name ?? r.logicalId,
      tags: cfnTags(p),
      config: {
        state: 'running',
        instanceType: cv(p.InstanceType) ?? 'm1.small',
        imageId: cv(p.ImageId) ?? null,
        publicIp,
        subnetId: cv(p.SubnetId) ?? null,
        securityGroups: [...(Array.isArray(p.SecurityGroupIds) ? p.SecurityGroupIds : []), ...(Array.isArray(p.SecurityGroups) ? p.SecurityGroups : [])].map((x) => String(cv(x))),
        iamRole: role ? cfnName(role, 'RoleName') : p.IamInstanceProfile ? String(cv(p.IamInstanceProfile)) : null,
        metadataOptions: {
          httpTokens: String(cv(mo.HttpTokens) ?? 'optional'),
          httpEndpoint: String(cv(mo.HttpEndpoint) ?? 'enabled'),
          hopLimit: num(mo.HttpPutResponseHopLimit) ?? 1,
        },
        roleAdmin: role ? (t.roleFacts(role).admin ?? undefined) : p.IamInstanceProfile ? undefined : false,
        stoppedSince: null,
      },
    };
  },

  'AWS::EC2::Volume': (r) => ({
    resourceType: 'aws.ec2.volume',
    name: cfnTags(r.props).Name ?? r.logicalId,
    tags: cfnTags(r.props),
    config: {
      encrypted: r.props.Encrypted === undefined ? undefined : cbool(r.props.Encrypted, false),
      kmsKeyId: cv(r.props.KmsKeyId) ?? null,
      sizeGb: num(r.props.Size),
      state: 'available',
    },
  }),

  'AWS::RDS::DBInstance': (r) => {
    const p = r.props;
    return {
      resourceType: 'aws.rds.instance',
      name: cfnName(r, 'DBInstanceIdentifier'),
      tags: cfnTags(p),
      config: {
        dbInstanceId: cfnName(r, 'DBInstanceIdentifier'),
        engine: cv(p.Engine) ?? null,
        engineVersion: cv(p.EngineVersion) ?? null,
        instanceClass: cv(p.DBInstanceClass) ?? null,
        publiclyAccessible: cbool(p.PubliclyAccessible, false),
        storageEncrypted: cbool(p.StorageEncrypted, false),
        kmsKeyId: cv(p.KmsKeyId) ?? null,
        multiAz: cbool(p.MultiAZ, false),
        backupRetentionDays: p.BackupRetentionPeriod === undefined ? 1 : (num(p.BackupRetentionPeriod) ?? undefined),
        deletionProtection: cbool(p.DeletionProtection, false),
        autoMinorVersionUpgrade: cbool(p.AutoMinorVersionUpgrade, true),
        iamAuth: cbool(p.EnableIAMDatabaseAuthentication, false),
        vpcSecurityGroups: (Array.isArray(p.VPCSecurityGroups) ? p.VPCSecurityGroups : []).map((x) => String(cv(x))),
      },
    };
  },

  'AWS::CloudTrail::Trail': (r) => {
    const p = r.props;
    const selectors = arrOf(p.EventSelectors);
    const advanced = arrOf(p.AdvancedEventSelectors);
    const fieldIs = (field: string, value: string) => advanced.some((a) => arrOf(a.FieldSelectors).some((f) => f.Field === field && strArr(f.Equals).includes(value)));
    return {
      resourceType: 'aws.cloudtrail.trail',
      name: cfnName(r, 'TrailName'),
      tags: cfnTags(p),
      config: {
        multiRegion: cbool(p.IsMultiRegionTrail, false),
        logging: cbool(p.IsLogging, true),
        logFileValidation: cbool(p.EnableLogFileValidation, false),
        kmsKeyId: cv(p.KMSKeyId) ?? null,
        s3Bucket: cv(p.S3BucketName) ?? null,
        cloudWatchLogsGroup: cv(p.CloudWatchLogsLogGroupArn) ?? null,
        managementEvents: selectors.length ? selectors.some((s) => cbool(s.IncludeManagementEvents, true) !== false) : advanced.length ? fieldIs('eventCategory', 'Management') : true,
        s3DataEvents: selectors.some((s) => arrOf(s.DataResources).some((d) => d.Type === 'AWS::S3::Object')) || fieldIs('resources.type', 'AWS::S3::Object'),
      },
    };
  },

  'AWS::KMS::Key': (r) => {
    const p = r.props;
    const enabled = cbool(p.Enabled, true);
    return {
      resourceType: 'aws.kms.key',
      name: str(p.Description) ?? r.logicalId,
      tags: cfnTags(p),
      config: {
        manager: 'CUSTOMER',
        state: enabled === undefined ? undefined : enabled ? 'Enabled' : 'Disabled',
        spec: String(cv(p.KeySpec) ?? 'SYMMETRIC_DEFAULT'),
        rotation: cbool(p.EnableKeyRotation, false),
        policyPublic: isPublicPolicy(parsePolicy(p.KeyPolicy)),
      },
    };
  },

  'AWS::Lambda::Function': (r, t) => {
    const p = r.props;
    const runtime = str(p.Runtime);
    const role = t.get(refTo(p.Role), 'AWS::IAM::Role');
    const url = t.ofType('AWS::Lambda::Url').find((u) => refTo(u.props.TargetFunctionArn) === r.logicalId);
    const vars = obj(obj(p.Environment).Variables);
    return {
      resourceType: 'aws.lambda.function',
      name: cfnName(r, 'FunctionName'),
      tags: cfnTags(p),
      config: {
        runtime,
        deprecatedRuntime: runtime !== null && DEPRECATED_RUNTIMES.has(runtime),
        role: role ? cfnName(role, 'RoleName') : typeof p.Role === 'string' ? (p.Role.split('/').pop() ?? p.Role) : undefined,
        functionUrl: url ? { url: KNOWN_AFTER_APPLY, authType: String(url.props.AuthType ?? 'AWS_IAM') } : null,
        policyPublic: t.pointing('AWS::Lambda::Permission', 'FunctionName', r, [p.FunctionName]).some((x) => x.props.Principal === '*'),
        envVars: Object.keys(vars),
        envSecrets: envSecrets(vars),
        tracing: String(cv(obj(p.TracingConfig).Mode) ?? 'PassThrough'),
        roleAdmin: role ? (t.roleFacts(role).admin ?? undefined) : undefined,
      },
    };
  },

  'AWS::EKS::Cluster': (r) => {
    const p = r.props;
    const vpc = obj(p.ResourcesVpcConfig);
    const version = str(p.Version);
    const cidrs = strArr(vpc.PublicAccessCidrs);
    return {
      resourceType: 'aws.eks.cluster',
      name: cfnName(r, 'Name'),
      tags: cfnTags(p),
      config: {
        version: version ?? undefined,
        supportedVersion: version ? eksSupported(version) : undefined,
        endpointPublicAccess: cbool(vpc.EndpointPublicAccess, true),
        publicAccessCidrs: cidrs.length ? cidrs : ['0.0.0.0/0'],
        endpointPrivateAccess: cbool(vpc.EndpointPrivateAccess, false),
        secretsEncryption: arrOf(p.EncryptionConfig).some((e) => strArr(e.Resources).includes('secrets')),
        logging: arrOf(obj(obj(p.Logging).ClusterLogging).EnabledTypes).map((x) => String(x.Type)),
      },
    };
  },

  'AWS::ElasticLoadBalancingV2::LoadBalancer': (r, t) => {
    const p = r.props;
    const attrs = new Map(arrOf(p.LoadBalancerAttributes).map((a) => [String(a.Key), String(a.Value)]));
    const type = String(cv(p.Type) ?? 'application');
    return {
      resourceType: 'aws.elb.load-balancer',
      name: cfnName(r, 'Name'),
      tags: cfnTags(p),
      config: {
        type,
        scheme: String(cv(p.Scheme) ?? 'internet-facing'),
        listeners: t.pointing('AWS::ElasticLoadBalancingV2::Listener', 'LoadBalancerArn', r).map((l) => {
          const action = first(l.props.DefaultActions);
          return listener(
            num(l.props.Port) ?? 0,
            String(l.props.Protocol ?? (type === 'network' ? 'TCP' : 'HTTP')),
            str(l.props.SslPolicy),
            action.Type === 'redirect' && String(obj(action.RedirectConfig).Protocol ?? '').toUpperCase() === 'HTTPS',
          );
        }),
        accessLogs: attrs.get('access_logs.s3.enabled') === 'true',
        deletionProtection: attrs.get('deletion_protection.enabled') === 'true',
        dropInvalidHeaders: attrs.get('routing.http.drop_invalid_header_fields.enabled') === 'true',
      },
    };
  },

  'AWS::IAM::Role': (r, t) => {
    const config = roleConfig(parsePolicy(r.props.AssumeRolePolicyDocument), String(cv(r.props.Path) ?? '/'), t.roleFacts(r));
    return { resourceType: 'aws.iam.role', name: cfnName(r, 'RoleName'), tags: cfnTags(r.props), config, unknown: roleUnknown(config) };
  },

  'AWS::IAM::ManagedPolicy': (r, t) => {
    const p = r.props;
    const doc = parsePolicy(p.PolicyDocument);
    const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
    const viaRoles = t.ofType('AWS::IAM::Role').filter((role) => (Array.isArray(role.props.ManagedPolicyArns) ? role.props.ManagedPolicyArns : []).some((x) => refTo(x) === r.logicalId)).length;
    const attachments = len(p.Roles) + len(p.Users) + len(p.Groups) + viaRoles;
    return {
      resourceType: 'aws.iam.policy',
      name: cfnName(r, 'ManagedPolicyName'),
      config: {
        attachments: attachments || undefined,
        fullAdmin: grantsFullAdmin(doc),
        wildcardActions: wildcardActions([doc]),
        document: doc ?? undefined,
      },
    };
  },
};

const CFN_SUPPORTING = new Set([
  'AWS::S3::BucketPolicy',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::SecurityGroupEgress',
  'AWS::Lambda::Url',
  'AWS::Lambda::Permission',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::IAM::Policy',
  'AWS::IAM::InstanceProfile',
  'AWS::EC2::LaunchTemplate',
]);

function parseCfn(content: string): { resources: CfnResource[]; error?: string } {
  const lc = new LineCounter();
  const doc = parseDocument(content, { lineCounter: lc, customTags: CFN_TAGS, uniqueKeys: false });
  if (doc.errors.length) return { resources: [], error: doc.errors[0]!.message.split('\n')[0] };
  const js = obj(doc.toJS({ maxAliasCount: 1000 }));
  const lines = new Map<string, number>();
  const resNode = isMap(doc.contents) ? doc.contents.get('Resources', true) : null;
  if (isMap(resNode))
    for (const pair of resNode.items) {
      const key = pair.key as { value?: unknown; range?: [number, number, number] } | null;
      if (key?.range && key.value !== undefined) lines.set(String(key.value), lc.linePos(key.range[0]).line);
    }
  const resources = Object.entries(obj(js.Resources)).map(([logicalId, r]) => ({
    logicalId,
    type: String(obj(r).Type ?? ''),
    props: obj(obj(r).Properties),
    line: lines.get(logicalId) ?? null,
  }));
  return { resources };
}

function cloudFormationResources(template: CfnResource[], file: string): IacResource[] {
  const t = new CfnTemplate(template);
  const out: IacResource[] = [];
  for (const r of template) {
    if (CFN_SUPPORTING.has(r.type)) continue;
    const base = { address: r.logicalId, sourceType: r.type, file, line: r.line };
    const mapper = CFN_MAPPERS[r.type];
    if (!mapper) {
      out.push({ ...base, resourceType: null, name: r.logicalId, region: null, tags: {}, config: {}, unknown: [] });
      continue;
    }
    const m = mapper(r, t);
    out.push({ ...base, resourceType: m.resourceType, name: m.name, region: m.region ?? null, tags: m.tags ?? {}, config: m.config, unknown: m.unknown ?? [] });
  }
  return out;
}

// ------------------------------------------------------------------------------------ kubernetes

interface K8sSource {
  object: K8sObject;
  file: string;
  line: number | null;
}

const CLUSTER_SCOPED = new Set(['Namespace', 'ClusterRole', 'ClusterRoleBinding']);
const K8S_SUPPORTING = new Set(['NetworkPolicy']);

function parseManifests(content: string, file: string, errors: string[]): K8sSource[] {
  const lc = new LineCounter();
  const docs = parseAllDocuments(content, { lineCounter: lc, uniqueKeys: false });
  const out: K8sSource[] = [];
  if (!Array.isArray(docs)) return out;
  for (const doc of docs) {
    if (doc.errors.length) {
      errors.push(`${file}: ${doc.errors[0]!.message.split('\n')[0]}`);
      continue;
    }
    const js = obj(doc.toJS({ maxAliasCount: 1000 }));
    const at = (node: unknown) => {
      const range = (node as { range?: [number, number, number] } | null)?.range;
      return range ? lc.linePos(range[0]).line : null;
    };
    if (Array.isArray(js.items) && (js.kind === 'List' || String(js.kind ?? '').endsWith('List'))) {
      const itemsNode = isMap(doc.contents) ? doc.contents.get('items', true) : null;
      js.items.forEach((item, k) => {
        const o = obj(item);
        if (o.kind && o.apiVersion) out.push({ object: o as K8sObject, file, line: isSeq(itemsNode) ? at(itemsNode.items[k]) : null });
      });
    } else if (js.kind && js.apiVersion) out.push({ object: js as K8sObject, file, line: at(doc.contents) });
  }
  return out;
}

function kubernetesResources(sources: K8sSource[]): IacResource[] {
  const where = new Map<string, K8sSource>();
  const unsupported: IacResource[] = [];
  const address = (o: K8sObject) => {
    const ns = CLUSTER_SCOPED.has(o.kind ?? '') ? null : o.metadata?.namespace || 'default';
    return ns ? `${o.kind}/${ns}/${o.metadata?.name}` : `${o.kind}/${o.metadata?.name}`;
  };
  for (const s of sources) {
    const o = s.object;
    if (!o.metadata?.name) continue;
    const ns = CLUSTER_SCOPED.has(o.kind ?? '') ? null : o.metadata.namespace || 'default';
    where.set(k8sId(IAC_CLUSTER, o.kind ?? '', ns, o.metadata.name), s);
  }
  const normalized = normalizeKubernetes(
    sources.map((s) => s.object),
    { cluster: IAC_CLUSTER },
  );
  const covered = new Set<string>();
  const out: IacResource[] = normalized.map((r) => {
    covered.add(r.resourceId);
    const src = where.get(r.resourceId);
    const unknown = [...(r.unknown ?? [])];
    // Network policies may be applied from elsewhere: only their presence is conclusive.
    if (r.type === 'k8s.namespace' && r.config.networkPolicies === 0) unknown.push('networkPolicies');
    return {
      address: src ? address(src.object) : r.name,
      sourceType: src?.object.kind ?? r.type,
      resourceType: r.type,
      name: r.name,
      region: null,
      tags: r.tags,
      file: src?.file ?? '',
      line: src?.line ?? null,
      config: r.config,
      unknown,
    };
  });
  for (const [id, s] of where)
    if (!covered.has(id) && !K8S_SUPPORTING.has(s.object.kind ?? '') && !s.object.metadata?.ownerReferences?.length)
      unsupported.push({ address: address(s.object), sourceType: s.object.kind ?? '', resourceType: null, name: s.object.metadata?.name ?? '', region: null, tags: {}, file: s.file, line: s.line, config: {}, unknown: [] });
  return [...out, ...unsupported];
}

// ------------------------------------------------------------------------------------ detection

const isCfnTemplate = (js: Values) => 'AWSTemplateFormatVersion' in js || Object.values(obj(js.Resources)).some((r) => String(obj(r).Type ?? '').startsWith('AWS::'));
const isTfPlan = (js: Values) => 'planned_values' in js || 'resource_changes' in js || ('terraform_version' in js && 'format_version' in js);

/** Detects a file's format from its content. */
export function detectIacFormat(file: Pick<IacFileInput, 'path' | 'content'>): IacFormat | null {
  const text = file.content.trimStart();
  if (text.startsWith('{')) {
    try {
      const js = obj(JSON.parse(file.content));
      if (isTfPlan(js)) return 'terraform-plan';
      if (isCfnTemplate(js)) return 'cloudformation';
      if (js.apiVersion && js.kind) return 'kubernetes';
      return null;
    } catch {
      // Not JSON: fall through to YAML.
    }
  }
  try {
    const docs = parseAllDocuments(file.content, { customTags: CFN_TAGS, uniqueKeys: false });
    if (!Array.isArray(docs)) return null;
    const objs = docs.filter((d) => !d.errors.length).map((d) => obj(d.toJS({ maxAliasCount: 1000 })));
    if (objs[0] && isCfnTemplate(objs[0])) return 'cloudformation';
    if (objs.some((o) => o.apiVersion && o.kind)) return 'kubernetes';
  } catch {
    return null;
  }
  return null;
}

// ------------------------------------------------------------------------------------ scan

export interface IacScanInput {
  name?: string;
  files: IacFileInput[];
  failOn?: PostureSeverity | 'none';
  source?: IacScanSource;
}

export interface IacEvaluation {
  formats: IacFormat[];
  findings: IacFinding[];
  resources: IacScanDetail['resources'];
  resourceCount: number;
  passedChecks: number;
  errors: string[];
}

/** Maps and evaluates the files; pure apart from the catalog. */
export function evaluateIac(files: IacFileInput[], catalog: Catalog, now = Date.now()): IacEvaluation {
  const errors: string[] = [];
  const formats = new Set<IacFormat>();
  const resources: IacResource[] = [];
  const manifests: K8sSource[] = [];

  for (const f of files) {
    const path = String(f.path || 'input');
    if (/\.tf$/i.test(path)) {
      errors.push(`${path}: Terraform source is not scanned; submit the plan instead (terraform show -json plan.out)`);
      continue;
    }
    const format = f.format && (IAC_FORMATS as readonly string[]).includes(f.format) ? f.format : detectIacFormat(f);
    if (!format) {
      errors.push(`${path}: unrecognized format (expected a Terraform plan JSON, a CloudFormation template or Kubernetes manifests)`);
      continue;
    }
    formats.add(format);
    try {
      if (format === 'terraform-plan') {
        let plan: Values;
        try {
          plan = obj(JSON.parse(f.content));
        } catch (err) {
          errors.push(`${path}: invalid JSON (${(err as Error).message})`);
          continue;
        }
        resources.push(...terraformResources(plan, path));
      } else if (format === 'cloudformation') {
        const parsed = parseCfn(f.content);
        if (parsed.error) errors.push(`${path}: ${parsed.error}`);
        else resources.push(...cloudFormationResources(parsed.resources, path));
      } else manifests.push(...parseManifests(f.content, path, errors));
    } catch (err) {
      errors.push(`${path}: ${(err as Error).message}`);
    }
  }
  if (manifests.length) resources.push(...kubernetesResources(manifests));

  const findings: IacFinding[] = [];
  const perResource = new Map<IacResource, number>();
  const ruleErrors = new Set<string>();
  let passedChecks = 0;
  const env = { now };
  for (const r of resources) {
    if (!r.resourceType) continue;
    const config = Object.fromEntries(Object.entries(r.config).filter(([, v]) => v !== undefined));
    const unknown = [...new Set([...r.unknown, ...Object.keys(baseline(r.resourceType, now)).filter((k) => !(k in config))])];
    const input = { type: r.resourceType, name: r.name, region: r.region, tags: r.tags, config };
    for (const rule of catalog.byType.get(r.resourceType) ?? []) {
      if (unknown.length && touchesUnknown(rulePaths(rule), unknown)) continue;
      let crashed = false;
      const res = evaluateRule(rule, input, env, (err) => {
        crashed = true;
        if (!ruleErrors.has(rule.id)) {
          ruleErrors.add(rule.id);
          errors.push(`rule ${rule.id} failed: ${(err as Error)?.message ?? String(err)}`.slice(0, 300));
        }
      });
      if (crashed || !res) continue;
      if (unknown.length && touchesUnknown(res.evidence.map((e) => e.path), unknown)) continue;
      if (res.pass) {
        passedChecks++;
        continue;
      }
      perResource.set(r, (perResource.get(r) ?? 0) + 1);
      findings.push({
        ruleId: rule.id,
        title: rule.title,
        severity: rule.severity,
        provider: rule.provider,
        resourceType: r.resourceType,
        address: r.address,
        file: r.file,
        line: r.line,
        message: res.message ?? null,
        evidence: res.evidence.slice(0, MAX_EVIDENCE),
        remediation: rule.remediation,
        frameworks: ruleFrameworks(rule),
      });
    }
  }
  findings.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.address.localeCompare(b.address) ||
      a.ruleId.localeCompare(b.ruleId),
  );
  return {
    formats: [...formats],
    findings,
    resources: resources.map((r) => ({ address: r.address, type: r.sourceType, resourceType: r.resourceType, file: r.file, line: r.line, findings: perResource.get(r) ?? 0 })),
    resourceCount: resources.filter((r) => r.resourceType).length,
    passedChecks,
    errors,
  };
}

const emptyCounts = (): Record<PostureSeverity, number> => Object.fromEntries(POSTURE_SEVERITIES.map((s) => [s, 0])) as Record<PostureSeverity, number>;

export const scanPasses = (findings: Array<{ severity: PostureSeverity }>, failOn: PostureSeverity | 'none') =>
  failOn === 'none' || !findings.some((f) => atLeast(f.severity, failOn));

function defaultName(input: IacScanInput): string {
  const s = input.source ?? {};
  const ref = s.pullRequest ? `#${String(s.pullRequest).replace(/^#/, '')}` : (s.branch ?? (s.commit ? s.commit.slice(0, 12) : ''));
  const fromSource = [s.repo, ref].filter(Boolean).join(' ');
  return fromSource || input.files.slice(0, 3).map((f) => f.path).join(', ') || 'IaC scan';
}

type IacRow = typeof postureIacScans.$inferSelect;

function toSummary(row: Pick<IacRow, 'id' | 'name' | 'formats' | 'source' | 'failOn' | 'passed' | 'resourceCount' | 'findingCount' | 'counts' | 'createdAt'>, createdBy: string | null): IacScanSummary {
  return {
    id: row.id,
    name: row.name,
    formats: (row.formats ?? []).filter((f): f is IacFormat => (IAC_FORMATS as readonly string[]).includes(f)),
    source: row.source ?? {},
    failOn: (row.failOn === 'none' || row.failOn in SEVERITY_RANK ? row.failOn : 'high') as IacScanSummary['failOn'],
    passed: row.passed,
    exitCode: row.passed ? 0 : 1,
    resourceCount: row.resourceCount,
    findingCount: row.findingCount,
    counts: { ...emptyCounts(), ...(row.counts ?? {}) },
    createdAt: row.createdAt.toISOString(),
    createdBy,
  };
}

/** Scans, stores and returns the result. */
export async function runIacScan(ctx: Ctx, catalog: Catalog, input: IacScanInput, userId: string | null): Promise<IacScanDetail> {
  const failOn = input.failOn ?? 'high';
  const result = evaluateIac(input.files, catalog);
  const counts = emptyCounts();
  for (const f of result.findings) counts[f.severity]++;
  // Nothing could be read: a CI gate must not pass a change it never checked.
  const unreadable = result.resourceCount === 0 && result.errors.length > 0 && failOn !== 'none';
  const [row] = await ctx.db
    .insert(postureIacScans)
    .values({
      name: (input.name?.trim() || defaultName(input)).slice(0, 200),
      formats: result.formats,
      source: input.source ?? {},
      failOn,
      passed: !unreadable && scanPasses(result.findings, failOn),
      resourceCount: result.resourceCount,
      findingCount: result.findings.length,
      passedChecks: result.passedChecks,
      counts,
      findings: result.findings.slice(0, MAX_STORED),
      resources: result.resources.slice(0, MAX_STORED),
      errors: result.errors.slice(0, 100),
      createdBy: userId,
    })
    .returning();
  return iacScanDetail(ctx, row!.id);
}

export async function listIacScans(ctx: Ctx, limit = 50): Promise<IacScanSummary[]> {
  const t = postureIacScans;
  const rows = await ctx.db
    .select({
      id: t.id,
      name: t.name,
      formats: t.formats,
      source: t.source,
      failOn: t.failOn,
      passed: t.passed,
      resourceCount: t.resourceCount,
      findingCount: t.findingCount,
      counts: t.counts,
      createdAt: t.createdAt,
      createdBy: users.name,
    })
    .from(t)
    .leftJoin(users, eq(users.id, t.createdBy))
    .orderBy(desc(t.createdAt))
    .limit(limit);
  return rows.map((r) => toSummary(r, r.createdBy));
}

export async function iacScanDetail(ctx: Ctx, id: string): Promise<IacScanDetail> {
  const [row] = await ctx.db.select({ scan: postureIacScans, by: users.name }).from(postureIacScans).leftJoin(users, eq(users.id, postureIacScans.createdBy)).where(eq(postureIacScans.id, id));
  if (!row) throw notFound('IaC scan');
  return {
    ...toSummary(row.scan, row.by),
    findings: row.scan.findings ?? [],
    resources: row.scan.resources ?? [],
    errors: row.scan.errors ?? [],
    passedChecks: row.scan.passedChecks,
  };
}
