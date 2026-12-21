// AWS collector: reads an account through the posture transport in the services' own wire formats
// (query/XML for STS, IAM, EC2, RDS and ELBv2; REST/XML for S3; JSON 1.1 for CloudTrail, KMS and
// Config; REST/JSON for Lambda, EKS, GuardDuty and Access Analyzer) and normalizes every resource to
// the shapes in baselines.ts. Read-only calls only. Each API area fails independently.
import { CloudApiError, type AwsRequest, type AwsTransport, type CloudResponse } from '../cloudapi';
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
} from '../iam';
import type { CollectedResource } from '../types';
import { sleep } from '../../../lib/util';
import { bool, children, find, int, list, parseXml, text, type XmlNode } from '../xml';
import {
  Collection,
  arrOf,
  markUnknown,
  isSecretReference,
  isWorld,
  latest,
  mapLimit,
  normalizeProtocol,
  obj,
  strArr,
  toIso,
  worldOpenPorts,
  type CollectResult,
  type NormalizedIngress,
  SECRET_NAME,
} from './common';

export interface AwsCollectOptions {
  regions: string[];
  /** Display name of the account (the cloud account's name). */
  accountName: string;
  externalId?: string | null;
  now: number;
  signal?: AbortSignal;
}

/** Lambda runtimes past their deprecation date. */
export const DEPRECATED_RUNTIMES = new Set([
  'nodejs',
  'nodejs4.3',
  'nodejs4.3-edge',
  'nodejs6.10',
  'nodejs8.10',
  'nodejs10.x',
  'nodejs12.x',
  'nodejs14.x',
  'nodejs16.x',
  'python2.7',
  'python3.6',
  'python3.7',
  'python3.8',
  'ruby2.5',
  'ruby2.7',
  'java8',
  'go1.x',
  'dotnetcore1.0',
  'dotnetcore2.0',
  'dotnetcore2.1',
  'dotnetcore3.1',
  'dotnet5.0',
  'dotnet6',
  'provided',
]);

/** Oldest EKS minor version still in standard or extended support. */
export const MIN_EKS_VERSION = [1, 29] as const;

/** AWS managed policies whose documents matter for admin and escalation analysis, used when the
 * account authorization details do not include them. */
export const AWS_MANAGED_DOCS: Record<string, PolicyDocument> = {
  'arn:aws:iam::aws:policy/AdministratorAccess': { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] },
  'arn:aws:iam::aws:policy/PowerUserAccess': {
    Statement: [
      { Effect: 'Allow', NotAction: ['iam:*', 'organizations:*', 'account:*'], Resource: '*' },
      { Effect: 'Allow', Action: ['iam:CreateServiceLinkedRole', 'iam:DeleteServiceLinkedRole', 'iam:ListRoles', 'organizations:DescribeOrganization'], Resource: '*' },
    ],
  },
  'arn:aws:iam::aws:policy/IAMFullAccess': { Statement: [{ Effect: 'Allow', Action: ['iam:*', 'organizations:DescribeOrganization', 'organizations:ListRoots'], Resource: '*' }] },
  'arn:aws:iam::aws:policy/AmazonS3FullAccess': { Statement: [{ Effect: 'Allow', Action: ['s3:*', 's3-object-lambda:*'], Resource: '*' }] },
  'arn:aws:iam::aws:policy/AmazonEC2FullAccess': { Statement: [{ Effect: 'Allow', Action: ['ec2:*', 'elasticloadbalancing:*', 'cloudwatch:*', 'autoscaling:*'], Resource: '*' }] },
};

const SENSITIVE_MANAGED = new Set(['arn:aws:iam::aws:policy/AWSSupportAccess']);

// ------------------------------------------------------------------------------------ wire helpers

const NOT_FOUND_CODES = new Set([
  'NoSuchEntity',
  'NoSuchBucketPolicy',
  'NoSuchPublicAccessBlockConfiguration',
  'ServerSideEncryptionConfigurationNotFoundError',
  'NoSuchTagSet',
  'NoSuchTagSetError',
  'OwnershipControlsNotFoundError',
  'ResourceNotFoundException',
  'NoSuchConfigurationRecorderException',
]);

function jsonErrorCode(res: CloudResponse): string | null {
  const header = res.headers['x-amzn-errortype'] ?? res.headers['X-Amzn-ErrorType'];
  if (header) return header.split(':')[0]!.split('#').pop() ?? null;
  try {
    const body = JSON.parse(res.text) as Record<string, unknown>;
    const t = body.__type ?? body.code ?? body.Code ?? body.errorCode;
    return typeof t === 'string' ? (t.split('#').pop() ?? t) : null;
  } catch {
    return null;
  }
}

function errorCodeOf(res: CloudResponse): string | null {
  const body = res.text.trim();
  if (body.startsWith('<')) {
    const doc = parseXml(body);
    const err = find(doc, 'Error') ?? find(doc, 'Errors');
    return text(err, 'Code') ?? text(find(err, 'Code')) ?? null;
  }
  return jsonErrorCode(res);
}

class AwsClient {
  constructor(
    private readonly t: AwsTransport,
    private readonly signal?: AbortSignal,
  ) {}

  async send(service: string, region: string, req: AwsRequest): Promise<CloudResponse> {
    this.signal?.throwIfAborted();
    const res = await this.t.call(service, region, req, this.signal);
    if (res.status >= 400) {
      const code = errorCodeOf(res);
      const action = req.body && req.headers?.['content-type']?.startsWith('application/x-www-form-urlencoded') ? new URLSearchParams(req.body).get('Action') : null;
      const what = action ?? req.headers?.['x-amz-target']?.split('.').pop() ?? req.path ?? '';
      throw new CloudApiError(`${service} ${what}: ${code ?? `HTTP ${res.status}`}`, res.status, code);
    }
    return res;
  }

  async query(service: string, region: string, action: string, version: string, params: Record<string, string> = {}): Promise<XmlNode> {
    const body = new URLSearchParams({ Action: action, Version: version, ...params }).toString();
    const res = await this.send(service, region, {
      method: 'POST',
      path: '/',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    });
    return parseXml(res.text);
  }

  /** Follows Marker / NextToken pagination of query APIs (at most 100 pages). */
  async queryPages(
    service: string,
    region: string,
    action: string,
    version: string,
    params: Record<string, string>,
    token: { request: string; response: string },
  ): Promise<XmlNode[]> {
    const pages: XmlNode[] = [];
    let next: string | undefined;
    for (let i = 0; i < 100; i++) {
      const doc = await this.query(service, region, action, version, next ? { ...params, [token.request]: next } : params);
      pages.push(doc);
      const truncated = text(find(doc, 'IsTruncated'));
      next = text(find(doc, token.response)) || undefined;
      if (!next || truncated === 'false') break;
    }
    return pages;
  }

  async json<T = Record<string, unknown>>(service: string, region: string, target: string, payload: Record<string, unknown> = {}): Promise<T> {
    const res = await this.send(service, region, {
      method: 'POST',
      path: '/',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target },
    });
    return (res.text ? JSON.parse(res.text) : {}) as T;
  }

  async rest(service: string, region: string, path: string, query?: Record<string, string>, headers?: Record<string, string>): Promise<CloudResponse> {
    return this.send(service, region, { method: 'GET', path, query, headers });
  }

  async restJson<T = Record<string, unknown>>(service: string, region: string, path: string, query?: Record<string, string>): Promise<T> {
    const res = await this.rest(service, region, path, query);
    return (res.text ? JSON.parse(res.text) : {}) as T;
  }

  async restXml(service: string, region: string, path: string, query?: Record<string, string>, headers?: Record<string, string>): Promise<XmlNode> {
    return parseXml((await this.rest(service, region, path, query, headers)).text);
  }
}

/** Resolves to null when the resource or configuration does not exist. */
async function optional<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof CloudApiError && (err.status === 404 || (err.code && NOT_FOUND_CODES.has(err.code)))) return null;
    throw err;
  }
}

const xmlTags = (nodes: XmlNode[], keyName = 'key', valueName = 'value'): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const n of nodes) {
    const k = text(n, keyName);
    if (k) out[k] = text(n, valueName) ?? '';
  }
  return out;
};

const ec2Tags = (item: XmlNode | undefined) => xmlTags(list(item, 'tagSet'));
const nameTag = (tags: Record<string, string>, fallback: string) => tags.Name || tags.name || fallback;

const EC2 = '2016-11-15';
const IAM = '2010-05-08';
const RDS = '2014-10-31';
const ELB = '2015-12-01';

// ------------------------------------------------------------------------------------ IAM

interface Principal {
  kind: 'user' | 'role' | 'group';
  name: string;
  arn: string;
  path: string;
  createdAt: string | null;
  attached: Array<{ name: string; arn: string }>;
  inline: Array<{ name: string; doc: PolicyDocument | null }>;
  groups: string[];
  tags: Record<string, string>;
  trust: PolicyDocument | null;
  instanceProfiles: string[];
  lastUsedAt: string | null;
}

interface IamState {
  principals: Principal[];
  managed: Map<string, { name: string; arn: string; attachments: number; defaultVersion: string; doc: PolicyDocument | null }>;
}

function parsePrincipal(kind: Principal['kind'], node: XmlNode): Principal {
  const nameKey = kind === 'user' ? 'UserName' : kind === 'role' ? 'RoleName' : 'GroupName';
  const inlineKey = kind === 'user' ? 'UserPolicyList' : kind === 'role' ? 'RolePolicyList' : 'GroupPolicyList';
  return {
    kind,
    name: text(node, nameKey) ?? '',
    arn: text(node, 'Arn') ?? '',
    path: text(node, 'Path') ?? '/',
    createdAt: toIso(text(node, 'CreateDate')),
    attached: list(node, 'AttachedManagedPolicies').map((m) => ({ name: text(m, 'PolicyName') ?? '', arn: text(m, 'PolicyArn') ?? '' })),
    inline: list(node, inlineKey).map((m) => ({ name: text(m, 'PolicyName') ?? '', doc: parsePolicy(text(m, 'PolicyDocument')) })),
    groups: list(node, 'GroupList').map((g) => text(g) ?? ''),
    tags: xmlTags(list(node, 'Tags'), 'Key', 'Value'),
    trust: kind === 'role' ? parsePolicy(text(node, 'AssumeRolePolicyDocument')) : null,
    instanceProfiles: list(node, 'InstanceProfileList').map((p) => text(p, 'Arn') ?? ''),
    lastUsedAt: toIso(text(node, 'RoleLastUsed/LastUsedDate')),
  };
}

async function readIam(aws: AwsClient): Promise<IamState> {
  const pages = await aws.queryPages('iam', 'us-east-1', 'GetAccountAuthorizationDetails', IAM, {
    'Filter.member.1': 'User',
    'Filter.member.2': 'Role',
    'Filter.member.3': 'Group',
    'Filter.member.4': 'LocalManagedPolicy',
    'Filter.member.5': 'AWSManagedPolicy',
  }, { request: 'Marker', response: 'Marker' });
  const principals: Principal[] = [];
  const managed: IamState['managed'] = new Map();
  for (const doc of pages) {
    const result = find(doc, 'GetAccountAuthorizationDetailsResult') ?? doc;
    for (const u of list(result, 'UserDetailList')) principals.push(parsePrincipal('user', u));
    for (const r of list(result, 'RoleDetailList')) principals.push(parsePrincipal('role', r));
    for (const g of list(result, 'GroupDetailList')) principals.push(parsePrincipal('group', g));
    for (const p of list(result, 'Policies')) {
      const arn = text(p, 'Arn') ?? '';
      const versions = list(p, 'PolicyVersionList');
      const def = versions.find((v) => bool(v, 'IsDefaultVersion')) ?? versions[0];
      managed.set(arn, {
        name: text(p, 'PolicyName') ?? arn,
        arn,
        attachments: int(p, 'AttachmentCount') ?? 0,
        defaultVersion: text(p, 'DefaultVersionId') ?? text(def, 'VersionId') ?? 'v1',
        doc: parsePolicy(text(def, 'Document')),
      });
    }
  }
  return { principals, managed };
}

interface CredentialRow {
  [column: string]: string;
}

async function credentialReport(aws: AwsClient): Promise<Map<string, CredentialRow>> {
  for (let i = 0; i < 5; i++) {
    const gen = await aws.query('iam', 'us-east-1', 'GenerateCredentialReport', IAM);
    if (text(find(gen, 'State')) === 'COMPLETE') break;
    await sleep(1000 * (i + 1));
  }
  const rep = await aws.query('iam', 'us-east-1', 'GetCredentialReport', IAM);
  const csv = Buffer.from(text(find(rep, 'Content')) ?? '', 'base64').toString('utf8');
  const [header, ...lines] = csv.split(/\r?\n/).filter(Boolean);
  const cols = (header ?? '').split(',');
  const out = new Map<string, CredentialRow>();
  for (const line of lines) {
    const cells = line.split(',');
    const row: CredentialRow = {};
    cols.forEach((c, i) => (row[c] = cells[i] ?? ''));
    if (row.user) out.set(row.user, row);
  }
  return out;
}

// ------------------------------------------------------------------------------------ collector

export async function collectAws(transport: AwsTransport, opts: AwsCollectOptions): Promise<CollectResult> {
  const aws = new AwsClient(transport, opts.signal);
  const col = new Collection(opts.signal);
  const regions = opts.regions.length ? [...new Set(opts.regions)] : ['us-east-1'];
  const home = regions[0]!;

  // Credentials are checked first: if this fails the scan fails as a whole.
  const ident = await aws.query('sts', home, 'GetCallerIdentity', '2011-06-15');
  const accountId = text(find(ident, 'Account')) || opts.externalId || 'unknown';
  const arnPrefix = (service: string, region: string) => `arn:aws:${service}:${region}:${accountId}`;

  // ---------------------------------------------------------------- IAM
  const IAM_TYPES = ['aws.iam.user', 'aws.iam.role', 'aws.iam.group', 'aws.iam.policy'];
  const iam = await col.section('iam', () => readIam(aws), { types: IAM_TYPES });
  const report = await col.section('iam:credential-report', () => credentialReport(aws));
  const summary = await col.section('iam:account-summary', async () => {
    const doc = await aws.query('iam', 'us-east-1', 'GetAccountSummary', IAM);
    const out: Record<string, number> = {};
    for (const e of list(find(doc, 'SummaryMap'), '', 'entry')) out[text(e, 'key') ?? ''] = Number(text(e, 'value') ?? 0);
    return out;
  });
  const passwordPolicy = await col.section('iam:password-policy', async () => {
    const doc = await optional(aws.query('iam', 'us-east-1', 'GetAccountPasswordPolicy', IAM));
    const p = find(doc ?? undefined, 'PasswordPolicy');
    if (!p) return null;
    return {
      minimumLength: int(p, 'MinimumPasswordLength') ?? 0,
      requireSymbols: bool(p, 'RequireSymbols') ?? false,
      requireNumbers: bool(p, 'RequireNumbers') ?? false,
      requireUppercase: bool(p, 'RequireUppercaseCharacters') ?? false,
      requireLowercase: bool(p, 'RequireLowercaseCharacters') ?? false,
      maxAgeDays: int(p, 'MaxPasswordAge') ?? null,
      reusePrevention: int(p, 'PasswordReusePrevention') ?? 0,
      allowUsersToChange: bool(p, 'AllowUsersToChangePassword') ?? false,
    };
  });
  const virtualMfa = await col.section('iam:mfa-devices', async () => {
    const pages = await aws.queryPages('iam', 'us-east-1', 'ListVirtualMFADevices', IAM, {}, { request: 'Marker', response: 'Marker' });
    return pages.flatMap((d) => list(find(d, 'VirtualMFADevices'), '')).map((m) => ({ serial: text(m, 'SerialNumber') ?? '', user: text(m, 'User/Arn') ?? '' }));
  });

  const principals = iam?.principals ?? [];
  const managed = iam?.managed ?? new Map();
  const managedDoc = (arn: string): PolicyDocument | null => managed.get(arn)?.doc ?? AWS_MANAGED_DOCS[arn] ?? null;
  const ownDocs = (p: Principal) => [...p.inline.map((i) => i.doc), ...p.attached.map((a) => managedDoc(a.arn))];
  const groupsByName = new Map(principals.filter((p) => p.kind === 'group').map((g) => [g.name, g]));
  const effectiveDocs = (p: Principal) => [...ownDocs(p), ...p.groups.flatMap((g) => (groupsByName.has(g) ? ownDocs(groupsByName.get(g)!) : []))];
  const roleAdmin = new Map<string, boolean>();
  const profileRole = new Map<string, string>();

  // Access keys per user (ids and last use are not in the credential report).
  const users = principals.filter((p) => p.kind === 'user');
  const keysByUser = new Map<string, Array<{ id: string; active: boolean; createdAt: string | null; lastUsedAt: string | null }>>();
  let keysFailed = false;
  await col.section('iam:access-keys', () =>
    mapLimit(users, 6, async (u) => {
      const doc = await aws.query('iam', 'us-east-1', 'ListAccessKeys', IAM, { UserName: u.name });
      const keys = await mapLimit(list(find(doc, 'AccessKeyMetadata'), ''), 4, async (k) => {
        const id = text(k, 'AccessKeyId') ?? '';
        const used = await optional(aws.query('iam', 'us-east-1', 'GetAccessKeyLastUsed', IAM, { AccessKeyId: id }));
        return { id, active: text(k, 'Status') === 'Active', createdAt: toIso(text(k, 'CreateDate')), lastUsedAt: toIso(text(find(used ?? undefined, 'LastUsedDate'))) };
      });
      keysByUser.set(u.name, keys);
    }),
    { onFail: () => (keysFailed = true) },
  );

  const groupMembers = new Map<string, number>();
  for (const u of users) for (const g of u.groups) groupMembers.set(g, (groupMembers.get(g) ?? 0) + 1);

  for (const p of principals) {
    const docs = p.kind === 'user' ? effectiveDocs(p) : ownDocs(p);
    const admin = isAdmin(docs);
    const escalations = admin ? [] : escalationPaths(docs);
    const common = {
      arn: p.arn,
      attachedPolicies: p.attached,
      inlinePolicies: p.inline.map((i) => i.name),
      admin,
      escalations,
    };
    const relationships = [
      ...p.attached.map((a) => ({ type: 'attached-policy', target: a.arn })),
      ...p.groups.filter((g) => groupsByName.has(g)).map((g) => ({ type: 'member-of', target: groupsByName.get(g)!.arn })),
    ];
    if (p.kind === 'user') {
      const row = report?.get(p.name);
      const keys = keysByUser.get(p.name) ?? [];
      const passwordLastUsed = toIso(row?.password_last_used);
      const added = col.add({
        resourceId: p.arn,
        type: 'aws.iam.user',
        name: p.name,
        region: null,
        tags: p.tags,
        relationships,
        config: {
          ...common,
          createdAt: p.createdAt,
          consoleAccess: row ? row.password_enabled === 'true' : false,
          passwordLastUsed,
          passwordLastChanged: toIso(row?.password_last_changed),
          mfaEnabled: row ? row.mfa_active === 'true' : false,
          accessKeys: keys,
          groups: p.groups,
          lastActivityAt: latest(passwordLastUsed, ...keys.map((k) => k.lastUsedAt)),
        },
      });
      if (!report) markUnknown(added, 'consoleAccess', 'passwordLastUsed', 'passwordLastChanged', 'mfaEnabled', 'lastActivityAt');
      if (keysFailed) markUnknown(added, 'accessKeys', 'lastActivityAt');
    } else if (p.kind === 'role') {
      roleAdmin.set(p.name, admin);
      for (const ip of p.instanceProfiles) profileRole.set(ip, p.name);
      col.add({
        resourceId: p.arn,
        type: 'aws.iam.role',
        name: p.name,
        region: null,
        tags: p.tags,
        relationships,
        config: {
          ...common,
          createdAt: p.createdAt,
          path: p.path,
          serviceLinked: p.path.startsWith('/aws-service-role/'),
          trust: analyzeTrust(p.trust, accountId),
          lastUsedAt: p.lastUsedAt,
        },
      });
    } else {
      col.add({
        resourceId: p.arn,
        type: 'aws.iam.group',
        name: p.name,
        region: null,
        tags: p.tags,
        relationships,
        config: { ...common, members: groupMembers.get(p.name) ?? 0 },
      });
    }
  }
  for (const pol of managed.values()) {
    if (pol.arn.startsWith('arn:aws:iam::aws:')) continue;
    col.add({
      resourceId: pol.arn,
      type: 'aws.iam.policy',
      name: pol.name,
      region: null,
      tags: {},
      relationships: [],
      config: {
        arn: pol.arn,
        defaultVersion: pol.defaultVersion,
        attachments: pol.attachments,
        fullAdmin: grantsFullAdmin(pol.doc),
        wildcardActions: wildcardActions([pol.doc]),
        document: pol.doc,
      },
    });
  }

  // ---------------------------------------------------------------- S3
  const pabOf = (node: XmlNode | undefined) => ({
    blockPublicAcls: bool(node, 'BlockPublicAcls') ?? false,
    ignorePublicAcls: bool(node, 'IgnorePublicAcls') ?? false,
    blockPublicPolicy: bool(node, 'BlockPublicPolicy') ?? false,
    restrictPublicBuckets: bool(node, 'RestrictPublicBuckets') ?? false,
  });
  // undefined: the call failed; null: no account-level block is configured.
  const accountPab = await col.section('s3:account-public-access-block', async () => {
    const doc = await optional(aws.restXml('s3-control', home, '/v20180820/configuration/publicAccessBlock', undefined, { 'x-amz-account-id': accountId }));
    return doc ? pabOf(find(doc, 'PublicAccessBlockConfiguration')) : null;
  });

  const buckets = new Map<string, { public: boolean; logging: boolean }>();
  const S3 = { types: ['aws.s3.bucket'] };
  await col.section('s3', async () => {
    const doc = await aws.restXml('s3', 'us-east-1', '/');
    const items = list(find(doc, 'Buckets'), '', 'Bucket').map((b) => ({ name: text(b, 'Name') ?? '', createdAt: toIso(text(b, 'CreationDate')) }));
    await mapLimit(items, 6, (b) =>
      col.section(`s3:${b.name}`, async () => {
        const loc = text(find(await aws.restXml('s3', 'us-east-1', `/${b.name}`, { location: '' }), 'LocationConstraint')) ?? '';
        const region = loc === '' ? 'us-east-1' : loc === 'EU' ? 'eu-west-1' : loc;
        const get = (q: string) => aws.restXml('s3', region, `/${b.name}`, { [q]: '' });
        const [pabDoc, policyRes, aclDoc, encDoc, verDoc, logDoc, ownDoc, tagDoc] = await Promise.all([
          optional(get('publicAccessBlock')),
          optional(aws.rest('s3', region, `/${b.name}`, { policy: '' })),
          get('acl'),
          optional(get('encryption')),
          get('versioning'),
          get('logging'),
          optional(get('ownershipControls')),
          optional(get('tagging')),
        ]);
        const pab = pabOf(find(pabDoc ?? undefined, 'PublicAccessBlockConfiguration'));
        const eff = {
          blockPublicAcls: pab.blockPublicAcls || !!accountPab?.blockPublicAcls,
          ignorePublicAcls: pab.ignorePublicAcls || !!accountPab?.ignorePublicAcls,
          blockPublicPolicy: pab.blockPublicPolicy || !!accountPab?.blockPublicPolicy,
          restrictPublicBuckets: pab.restrictPublicBuckets || !!accountPab?.restrictPublicBuckets,
        };
        const policy = parsePolicy(policyRes?.text ?? null);
        const ownership = text(find(ownDoc ?? undefined, 'ObjectOwnership')) ?? 'ObjectWriter';
        const publicGrants = children(find(aclDoc, 'AccessControlList'), 'Grant').filter((g) =>
          /\/groups\/global\/(AllUsers|AuthenticatedUsers)$/.test(text(g, 'Grantee/URI') ?? ''),
        );
        const aclPublic = publicGrants.length > 0 && ownership !== 'BucketOwnerEnforced';
        const policyPublic = isPublicPolicy(policy);
        const isPublic = (policyPublic && !eff.restrictPublicBuckets) || (aclPublic && !eff.ignorePublicAcls);
        const rule = find(encDoc ?? undefined, 'Rule');
        const algorithm = text(rule, 'ApplyServerSideEncryptionByDefault/SSEAlgorithm') ?? null;
        const loggingTarget = text(find(logDoc, 'LoggingEnabled'), 'TargetBucket') ?? null;
        const tags = xmlTags(list(find(tagDoc ?? undefined, 'TagSet'), '', 'Tag'), 'Key', 'Value');
        buckets.set(b.name, { public: isPublic, logging: !!loggingTarget });
        const added = col.add({
          resourceId: `arn:aws:s3:::${b.name}`,
          type: 'aws.s3.bucket',
          name: b.name,
          region,
          tags,
          relationships: loggingTarget ? [{ type: 'logs-to', target: `arn:aws:s3:::${loggingTarget}` }] : [],
          config: {
            arn: `arn:aws:s3:::${b.name}`,
            createdAt: b.createdAt,
            publicAccessBlock: pab,
            effectivePublicAccessBlock: eff,
            public: isPublic,
            policyPublic,
            aclPublic,
            publicActions: [...publicActions(policy), ...publicGrants.map((g) => `acl:${text(g, 'Permission') ?? 'READ'}`)],
            externalAccounts: externalAccounts(policy, accountId),
            secureTransport: deniesInsecureTransport(policy),
            encryption: {
              enabled: !!algorithm,
              algorithm,
              kmsKeyId: text(rule, 'ApplyServerSideEncryptionByDefault/KMSMasterKeyID') ?? null,
              bucketKey: bool(rule, 'BucketKeyEnabled') ?? false,
            },
            versioning: { status: text(find(verDoc, 'Status')) || 'Disabled', mfaDelete: text(find(verDoc, 'MfaDelete')) === 'Enabled' },
            logging: { enabled: !!loggingTarget, targetBucket: loggingTarget },
            ownership,
          },
        });
        if (accountPab === undefined) markUnknown(added, 'effectivePublicAccessBlock', 'public');
      }, S3),
    );
  }, S3);

  // ---------------------------------------------------------------- regional services
  const trails = new Map<string, CollectedResource>();
  let trailsFailed = false;
  const regionStates: Array<{ region: string; config: Record<string, unknown>; unknown: string[] }> = [];
  const instances: CollectedResource[] = [];
  const lambdas: CollectedResource[] = [];
  const sgIngress = new Map<string, NormalizedIngress[]>();

  for (const region of regions) {
    const arn = (service: string) => arnPrefix(service, region);
    const regionConfig: Record<string, unknown> = { accountId };
    const regionUnknown: string[] = [];
    regionStates.push({ region, config: regionConfig, unknown: regionUnknown });
    const unknownKey = (key: string) => ({ onFail: () => regionUnknown.push(key) });

    await col.section(
      `ec2:${region}:ebs-default`,
      async () => {
        regionConfig.ebsEncryptionByDefault = text(find(await aws.query('ec2', region, 'GetEbsEncryptionByDefault', EC2), 'ebsEncryptionByDefault')) === 'true';
      },
      unknownKey('ebsEncryptionByDefault'),
    );
    await col.section(`guardduty:${region}`, async () => {
      const ids = strArr((await aws.restJson('guardduty', region, '/detector')).detectorIds);
      if (!ids.length) {
        regionConfig.guardduty = { enabled: false, status: 'NOT_CONFIGURED', findingFrequency: null };
        return;
      }
      const det = await aws.restJson('guardduty', region, `/detector/${encodeURIComponent(ids[0]!)}`);
      regionConfig.guardduty = { enabled: det.status === 'ENABLED', status: String(det.status ?? 'UNKNOWN'), findingFrequency: det.findingPublishingFrequency ?? null };
    }, unknownKey('guardduty'));
    await col.section(`config:${region}`, async () => {
      const recs = arrOf((await aws.json('config', region, 'StarlingDoveService.DescribeConfigurationRecorders')).ConfigurationRecorders);
      const status = arrOf((await aws.json('config', region, 'StarlingDoveService.DescribeConfigurationRecorderStatus')).ConfigurationRecordersStatus);
      const rec = recs[0];
      const group = obj(rec?.recordingGroup);
      regionConfig.configRecorder = {
        exists: !!rec,
        recording: status.some((s) => s.recording === true),
        allSupported: group.allSupported === true,
        includeGlobalResources: group.includeGlobalResourceTypes === true,
      };
    }, unknownKey('configRecorder'));
    await col.section(`access-analyzer:${region}`, async () => {
      const analyzers = arrOf((await aws.restJson('access-analyzer', region, '/analyzer')).analyzers);
      regionConfig.accessAnalyzer = analyzers.some((a) => a.status === 'ACTIVE');
    }, unknownKey('accessAnalyzer'));

    // Security groups first: instances need their ingress to compute exposure.
    let sgFailed = false;
    await col.section(`ec2:${region}:security-groups`, async () => {
      const enis = await aws.queryPages('ec2', region, 'DescribeNetworkInterfaces', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      const attachments = new Map<string, number>();
      for (const d of enis)
        for (const eni of list(find(d, 'networkInterfaceSet'), ''))
          for (const g of list(eni, 'groupSet')) attachments.set(text(g, 'groupId') ?? '', (attachments.get(text(g, 'groupId') ?? '') ?? 0) + 1);
      const pages = await aws.queryPages('ec2', region, 'DescribeSecurityGroups', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      for (const d of pages)
        for (const g of list(find(d, 'securityGroupInfo'), '')) {
          const groupId = text(g, 'groupId') ?? '';
          const perms = (path: string): NormalizedIngress[] =>
            list(g, path).flatMap((p) => {
              const protocol = normalizeProtocol(text(p, 'ipProtocol'));
              const fromPort = protocol === 'all' ? 0 : (int(p, 'fromPort') ?? 0);
              const toPort = protocol === 'all' ? 65535 : (int(p, 'toPort') ?? 65535);
              const sources = [
                ...list(p, 'ipRanges').map((r) => text(r, 'cidrIp') ?? ''),
                ...list(p, 'ipv6Ranges').map((r) => text(r, 'cidrIpv6') ?? ''),
                ...list(p, 'groups').map((r) => text(r, 'groupId') ?? ''),
                ...list(p, 'prefixListIds').map((r) => text(r, 'prefixListId') ?? ''),
              ].filter(Boolean);
              return sources.map((source) => ({ protocol, fromPort: fromPort < 0 ? 0 : fromPort, toPort: toPort < 0 ? 65535 : toPort, source, world: isWorld(source) }));
            });
          const ingress = perms('ipPermissions');
          sgIngress.set(groupId, ingress);
          const tags = ec2Tags(g);
          const groupName = text(g, 'groupName') ?? groupId;
          col.add({
            resourceId: `${arn('ec2')}:security-group/${groupId}`,
            type: 'aws.ec2.security-group',
            name: tags.Name ? `${tags.Name} (${groupId})` : `${groupName} (${groupId})`,
            region,
            tags,
            relationships: text(g, 'vpcId') ? [{ type: 'in-vpc', target: `${arn('ec2')}:vpc/${text(g, 'vpcId')}` }] : [],
            config: {
              groupId,
              groupName,
              vpcId: text(g, 'vpcId') ?? null,
              isDefault: groupName === 'default',
              ingress,
              egress: perms('ipPermissionsEgress'),
              attachments: attachments.get(groupId) ?? 0,
            },
          });
        }
    }, { types: ['aws.ec2.security-group'], onFail: () => (sgFailed = true) });

    await col.section(`ec2:${region}:instances`, async () => {
      const pages = await aws.queryPages('ec2', region, 'DescribeInstances', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      for (const d of pages)
        for (const res of list(find(d, 'reservationSet'), ''))
          for (const i of list(res, 'instancesSet')) {
            const instanceId = text(i, 'instanceId') ?? '';
            const state = text(i, 'instanceState/name') ?? 'unknown';
            if (state === 'terminated') continue;
            const tags = ec2Tags(i);
            const groups = list(i, 'groupSet').map((g) => text(g, 'groupId') ?? '');
            const profile = text(i, 'iamInstanceProfile/arn') ?? null;
            const publicIp = text(i, 'ipAddress') || null;
            const ingress = groups.flatMap((g) => sgIngress.get(g) ?? []);
            const stopped = /\((\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) GMT\)/.exec(text(i, 'reason') ?? text(i, 'stateTransitionReason') ?? '');
            const r = col.add({
              resourceId: `${arn('ec2')}:instance/${instanceId}`,
              type: 'aws.ec2.instance',
              name: nameTag(tags, instanceId),
              region,
              tags,
              relationships: [
                ...groups.map((g) => ({ type: 'uses-security-group', target: `${arn('ec2')}:security-group/${g}` })),
                ...(text(i, 'vpcId') ? [{ type: 'in-vpc', target: `${arn('ec2')}:vpc/${text(i, 'vpcId')}` }] : []),
              ],
              config: {
                instanceId,
                state,
                instanceType: text(i, 'instanceType') ?? null,
                imageId: text(i, 'imageId') ?? null,
                launchedAt: toIso(text(i, 'launchTime')),
                publicIp,
                privateIp: text(i, 'privateIpAddress') ?? null,
                vpcId: text(i, 'vpcId') ?? null,
                subnetId: text(i, 'subnetId') ?? null,
                securityGroups: groups,
                iamRole: profile,
                metadataOptions: {
                  httpTokens: text(i, 'metadataOptions/httpTokens') ?? 'optional',
                  httpEndpoint: text(i, 'metadataOptions/httpEndpoint') ?? 'enabled',
                  hopLimit: int(i, 'metadataOptions/httpPutResponseHopLimit') ?? 1,
                },
                exposure: { internet: !!publicIp && state === 'running' && ingress.some((x) => x.world), openPorts: publicIp ? worldOpenPorts(ingress) : [] },
                roleAdmin: false,
                stoppedSince: state === 'stopped' && stopped ? toIso(`${stopped[1]!.replace(' ', 'T')}Z`) : null,
              },
            });
            if (sgFailed) markUnknown(r, 'exposure');
            instances.push(r);
          }
    }, { types: ['aws.ec2.instance'] });

    await col.section(`ec2:${region}:volumes`, async () => {
      const pages = await aws.queryPages('ec2', region, 'DescribeVolumes', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      for (const d of pages)
        for (const v of list(find(d, 'volumeSet'), '')) {
          const volumeId = text(v, 'volumeId') ?? '';
          const tags = ec2Tags(v);
          const attachedTo = text(list(v, 'attachmentSet')[0], 'instanceId') ?? null;
          col.add({
            resourceId: `${arn('ec2')}:volume/${volumeId}`,
            type: 'aws.ec2.volume',
            name: nameTag(tags, volumeId),
            region,
            tags,
            relationships: attachedTo ? [{ type: 'attached-to', target: `${arn('ec2')}:instance/${attachedTo}` }] : [],
            config: {
              volumeId,
              encrypted: bool(v, 'encrypted') ?? false,
              kmsKeyId: text(v, 'kmsKeyId') ?? null,
              sizeGb: int(v, 'size') ?? 0,
              state: text(v, 'status') ?? 'unknown',
              attachedTo,
            },
          });
        }
    }, { types: ['aws.ec2.volume'] });

    await col.section(`ec2:${region}:snapshots`, async () => {
      const pages = await aws.queryPages('ec2', region, 'DescribeSnapshots', EC2, { 'Owner.1': 'self' }, { request: 'NextToken', response: 'nextToken' });
      const snaps = pages.flatMap((d) => list(find(d, 'snapshotSet'), ''));
      await mapLimit(snaps, 6, async (s) => {
        const snapshotId = text(s, 'snapshotId') ?? '';
        const attr = await aws.query('ec2', region, 'DescribeSnapshotAttribute', EC2, { SnapshotId: snapshotId, Attribute: 'createVolumePermission' });
        const perms = list(find(attr, 'createVolumePermission'), '');
        const tags = ec2Tags(s);
        const volumeId = text(s, 'volumeId') ?? null;
        col.add({
          resourceId: `${arn('ec2')}:snapshot/${snapshotId}`,
          type: 'aws.ec2.snapshot',
          name: nameTag(tags, snapshotId),
          region,
          tags,
          relationships: volumeId ? [{ type: 'snapshot-of', target: `${arn('ec2')}:volume/${volumeId}` }] : [],
          config: {
            snapshotId,
            volumeId,
            encrypted: bool(s, 'encrypted') ?? false,
            public: perms.some((p) => text(p, 'group') === 'all'),
            sharedWith: perms.map((p) => text(p, 'userId')).filter((x): x is string => !!x),
            startedAt: toIso(text(s, 'startTime')),
          },
        });
      });
    }, { types: ['aws.ec2.snapshot'] });

    await col.section(`ec2:${region}:vpcs`, async () => {
      const flowDocs = await aws.queryPages('ec2', region, 'DescribeFlowLogs', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      const flows = new Map<string, string[]>();
      for (const d of flowDocs)
        for (const f of list(find(d, 'flowLogSet'), '')) {
          if ((text(f, 'flowLogStatus') ?? 'ACTIVE') !== 'ACTIVE') continue;
          const id = text(f, 'resourceId') ?? '';
          flows.set(id, [...(flows.get(id) ?? []), text(f, 'logDestinationType') ?? 'cloud-watch-logs']);
        }
      const pages = await aws.queryPages('ec2', region, 'DescribeVpcs', EC2, {}, { request: 'NextToken', response: 'nextToken' });
      for (const d of pages)
        for (const v of list(find(d, 'vpcSet'), '')) {
          const vpcId = text(v, 'vpcId') ?? '';
          const tags = ec2Tags(v);
          const dest = flows.get(vpcId) ?? [];
          col.add({
            resourceId: `${arn('ec2')}:vpc/${vpcId}`,
            type: 'aws.ec2.vpc',
            name: nameTag(tags, vpcId),
            region,
            tags,
            relationships: [],
            config: { vpcId, cidr: text(v, 'cidrBlock') ?? null, isDefault: bool(v, 'isDefault') ?? false, flowLogs: { enabled: dest.length > 0, destinations: [...new Set(dest)] } },
          });
        }
    }, { types: ['aws.ec2.vpc'] });

    await col.section(`rds:${region}`, async () => {
      const pages = await aws.queryPages('rds', region, 'DescribeDBInstances', RDS, {}, { request: 'Marker', response: 'Marker' });
      for (const d of pages)
        for (const db of children(find(d, 'DBInstances'), 'DBInstance')) {
          const id = text(db, 'DBInstanceIdentifier') ?? '';
          const sgs = children(find(db, 'VpcSecurityGroups'), 'VpcSecurityGroupMembership').map((m) => text(m, 'VpcSecurityGroupId') ?? '');
          col.add({
            resourceId: text(db, 'DBInstanceArn') ?? `${arn('rds')}:db:${id}`,
            type: 'aws.rds.instance',
            name: id,
            region,
            tags: xmlTags(children(find(db, 'TagList'), 'Tag'), 'Key', 'Value'),
            relationships: sgs.map((g) => ({ type: 'uses-security-group', target: `${arn('ec2')}:security-group/${g}` })),
            config: {
              dbInstanceId: id,
              engine: text(db, 'Engine') ?? null,
              engineVersion: text(db, 'EngineVersion') ?? null,
              instanceClass: text(db, 'DBInstanceClass') ?? null,
              publiclyAccessible: bool(db, 'PubliclyAccessible') ?? false,
              storageEncrypted: bool(db, 'StorageEncrypted') ?? false,
              kmsKeyId: text(db, 'KmsKeyId') ?? null,
              multiAz: bool(db, 'MultiAZ') ?? false,
              backupRetentionDays: int(db, 'BackupRetentionPeriod') ?? 0,
              deletionProtection: bool(db, 'DeletionProtection') ?? false,
              autoMinorVersionUpgrade: bool(db, 'AutoMinorVersionUpgrade') ?? false,
              iamAuth: bool(db, 'IAMDatabaseAuthenticationEnabled') ?? false,
              vpcSecurityGroups: sgs,
            },
          });
        }
    }, { types: ['aws.rds.instance'] });

    await col.section(`elb:${region}`, async () => {
      const pages = await aws.queryPages('elasticloadbalancing', region, 'DescribeLoadBalancers', ELB, {}, { request: 'Marker', response: 'NextMarker' });
      const lbs = pages.flatMap((d) => list(find(d, 'LoadBalancers'), ''));
      const tagsByArn = new Map<string, Record<string, string>>();
      for (let i = 0; i < lbs.length; i += 20) {
        const params: Record<string, string> = {};
        lbs.slice(i, i + 20).forEach((lb, j) => (params[`ResourceArns.member.${j + 1}`] = text(lb, 'LoadBalancerArn') ?? ''));
        const doc = await aws.query('elasticloadbalancing', region, 'DescribeTags', ELB, params);
        for (const td of list(find(doc, 'TagDescriptions'), '')) tagsByArn.set(text(td, 'ResourceArn') ?? '', xmlTags(list(td, 'Tags'), 'Key', 'Value'));
      }
      await mapLimit(lbs, 4, async (lb) => {
        const lbArn = text(lb, 'LoadBalancerArn') ?? '';
        const [listenersDoc, attrsDoc] = await Promise.all([
          aws.query('elasticloadbalancing', region, 'DescribeListeners', ELB, { LoadBalancerArn: lbArn }),
          aws.query('elasticloadbalancing', region, 'DescribeLoadBalancerAttributes', ELB, { LoadBalancerArn: lbArn }),
        ]);
        const attrs = xmlTags(list(find(attrsDoc, 'Attributes'), ''), 'Key', 'Value');
        const listeners = list(find(listenersDoc, 'Listeners'), '').map((l) => {
          const protocol = text(l, 'Protocol') ?? 'HTTP';
          const sslPolicy = text(l, 'SslPolicy') || null;
          return {
            port: int(l, 'Port') ?? 0,
            protocol,
            sslPolicy,
            redirectsToHttps: list(l, 'DefaultActions').some((a) => text(a, 'Type') === 'redirect' && (text(a, 'RedirectConfig/Protocol') ?? 'HTTPS') === 'HTTPS'),
            modernTls: !sslPolicy || /TLS13|TLS-1-2|FS-1-2/.test(sslPolicy),
          };
        });
        const sgs = list(lb, 'SecurityGroups').map((g) => text(g) ?? '');
        col.add({
          resourceId: lbArn,
          type: 'aws.elb.load-balancer',
          name: text(lb, 'LoadBalancerName') ?? lbArn,
          region,
          tags: tagsByArn.get(lbArn) ?? {},
          relationships: sgs.map((g) => ({ type: 'uses-security-group', target: `${arn('ec2')}:security-group/${g}` })),
          config: {
            arn: lbArn,
            type: text(lb, 'Type') ?? 'application',
            scheme: text(lb, 'Scheme') ?? 'internal',
            listeners,
            accessLogs: attrs['access_logs.s3.enabled'] === 'true',
            deletionProtection: attrs['deletion_protection.enabled'] === 'true',
            dropInvalidHeaders: attrs['routing.http.drop_invalid_header_fields.enabled'] === 'true' || (text(lb, 'Type') ?? 'application') !== 'application',
          },
        });
      });
    }, { types: ['aws.elb.load-balancer'] });

    await col.section(`cloudtrail:${region}`, async () => {
      const T = 'com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101';
      const described = arrOf((await aws.json('cloudtrail', region, `${T}.DescribeTrails`, { includeShadowTrails: false })).trailList);
      for (const t of described) {
        const trailArn = String(t.TrailARN ?? '');
        if (!trailArn || trails.has(trailArn)) continue;
        const [status, selectors, tagList] = await Promise.all([
          aws.json('cloudtrail', region, `${T}.GetTrailStatus`, { Name: trailArn }),
          aws.json('cloudtrail', region, `${T}.GetEventSelectors`, { TrailName: trailArn }),
          optional(aws.json('cloudtrail', region, `${T}.ListTags`, { ResourceIdList: [trailArn] })),
        ]);
        const basic = arrOf(selectors.EventSelectors);
        const advanced = arrOf(selectors.AdvancedEventSelectors);
        const advFields = advanced.flatMap((a) => arrOf(a.FieldSelectors));
        const managementEvents =
          basic.some((s) => s.IncludeManagementEvents !== false && (s.ReadWriteType ?? 'All') === 'All') ||
          advFields.some((f) => f.Field === 'eventCategory' && strArr(f.Equals).includes('Management'));
        const s3DataEvents =
          basic.some((s) => arrOf(s.DataResources).some((d) => d.Type === 'AWS::S3::Object')) ||
          advFields.some((f) => f.Field === 'resources.type' && strArr(f.Equals).includes('AWS::S3::Object'));
        const tags: Record<string, string> = {};
        for (const rt of arrOf(tagList?.ResourceTagList)) for (const tg of arrOf(rt.TagsList)) tags[String(tg.Key)] = String(tg.Value ?? '');
        const bucket = t.S3BucketName ? String(t.S3BucketName) : null;
        trails.set(
          trailArn,
          col.add({
            resourceId: trailArn,
            type: 'aws.cloudtrail.trail',
            name: String(t.Name ?? trailArn),
            region: String(t.HomeRegion ?? region),
            tags,
            relationships: bucket ? [{ type: 'logs-to', target: `arn:aws:s3:::${bucket}` }] : [],
            config: {
              arn: trailArn,
              homeRegion: String(t.HomeRegion ?? region),
              multiRegion: t.IsMultiRegionTrail === true,
              logging: status.IsLogging === true,
              logFileValidation: t.LogFileValidationEnabled === true,
              kmsKeyId: t.KmsKeyId ? String(t.KmsKeyId) : null,
              s3Bucket: bucket,
              cloudWatchLogsGroup: t.CloudWatchLogsLogGroupArn ? String(t.CloudWatchLogsLogGroupArn) : null,
              managementEvents,
              s3DataEvents,
              bucketPublic: null,
              bucketLogging: null,
            },
          }),
        );
      }
    }, { types: ['aws.cloudtrail.trail'], onFail: () => (trailsFailed = true) });

    await col.section(`kms:${region}`, async () => {
      const keys: Array<Record<string, unknown>> = [];
      let marker: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page = await aws.json('kms', region, 'TrentService.ListKeys', marker ? { Limit: 1000, Marker: marker } : { Limit: 1000 });
        keys.push(...arrOf(page.Keys));
        marker = page.Truncated === true && page.NextMarker ? String(page.NextMarker) : undefined;
        if (!marker) break;
      }
      const aliases = new Map<string, string>();
      for (const a of arrOf((await aws.json('kms', region, 'TrentService.ListAliases', { Limit: 100 })).Aliases))
        if (a.TargetKeyId) aliases.set(String(a.TargetKeyId), String(a.AliasName));
      await mapLimit(keys, 6, async (k) => {
        const keyId = String(k.KeyId);
        const meta = obj((await aws.json('kms', region, 'TrentService.DescribeKey', { KeyId: keyId })).KeyMetadata);
        const manager = String(meta.KeyManager ?? 'CUSTOMER');
        const state = String(meta.KeyState ?? 'Enabled');
        const spec = String(meta.KeySpec ?? meta.CustomerMasterKeySpec ?? 'SYMMETRIC_DEFAULT');
        let rotation = manager === 'AWS';
        let policyPublic = false;
        let tags: Record<string, string> = {};
        if (manager === 'CUSTOMER' && state !== 'PendingDeletion') {
          if (spec === 'SYMMETRIC_DEFAULT') rotation = (await aws.json('kms', region, 'TrentService.GetKeyRotationStatus', { KeyId: keyId })).KeyRotationEnabled === true;
          const pol = await aws.json('kms', region, 'TrentService.GetKeyPolicy', { KeyId: keyId, PolicyName: 'default' });
          policyPublic = isPublicPolicy(parsePolicy(pol.Policy));
          const t = await aws.json('kms', region, 'TrentService.ListResourceTags', { KeyId: keyId });
          tags = Object.fromEntries(arrOf(t.Tags).map((x) => [String(x.TagKey), String(x.TagValue ?? '')]));
        }
        col.add({
          resourceId: String(meta.Arn ?? k.KeyArn ?? `${arn('kms')}:key/${keyId}`),
          type: 'aws.kms.key',
          name: aliases.get(keyId)?.replace(/^alias\//, '') ?? keyId,
          region,
          tags,
          relationships: [],
          config: { keyId, arn: String(meta.Arn ?? k.KeyArn ?? ''), manager, state, spec, rotation, policyPublic, createdAt: toIso(meta.CreationDate) },
        });
      });
    }, { types: ['aws.kms.key'] });

    await col.section(`lambda:${region}`, async () => {
      const fns: Array<Record<string, unknown>> = [];
      let marker: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await aws.restJson('lambda', region, '/2015-03-31/functions/', marker ? { MaxItems: '50', Marker: marker } : { MaxItems: '50' });
        fns.push(...arrOf(page.Functions));
        marker = page.NextMarker ? String(page.NextMarker) : undefined;
        if (!marker) break;
      }
      await mapLimit(fns, 6, async (f) => {
        const name = String(f.FunctionName);
        const fnArn = String(f.FunctionArn ?? `${arn('lambda')}:function:${name}`);
        const [policy, url, tags] = await Promise.all([
          optional(aws.restJson('lambda', region, `/2015-03-31/functions/${encodeURIComponent(name)}/policy`)),
          optional(aws.restJson('lambda', region, `/2021-10-31/functions/${encodeURIComponent(name)}/url`)),
          optional(aws.restJson('lambda', region, `/2017-03-31/tags/${encodeURIComponent(fnArn)}`)),
        ]);
        const vars = obj(obj(f.Environment).Variables);
        const envSecrets = Object.entries(vars)
          .filter(([k, v]) => SECRET_NAME.test(k) && !isSecretReference(String(v ?? '')))
          .map(([k]) => k);
        const roleArn = String(f.Role ?? '');
        const runtime = f.Runtime ? String(f.Runtime) : null;
        const r = col.add({
          resourceId: fnArn,
          type: 'aws.lambda.function',
          name,
          region,
          tags: Object.fromEntries(Object.entries(obj(tags?.Tags)).map(([k, v]) => [k, String(v)])),
          relationships: roleArn ? [{ type: 'assumes-role', target: roleArn }] : [],
          config: {
            arn: fnArn,
            runtime,
            deprecatedRuntime: runtime !== null && DEPRECATED_RUNTIMES.has(runtime),
            role: roleArn.split('/').pop() ?? roleArn,
            lastModified: toIso(f.LastModified),
            functionUrl: url?.FunctionUrl ? { url: String(url.FunctionUrl), authType: String(url.AuthType ?? 'AWS_IAM') } : null,
            policyPublic: isPublicPolicy(parsePolicy(policy?.Policy)),
            envVars: Object.keys(vars),
            envSecrets,
            tracing: String(obj(f.TracingConfig).Mode ?? 'PassThrough'),
            roleAdmin: false,
          },
        });
        lambdas.push(r);
      });
    }, { types: ['aws.lambda.function'] });

    await col.section(`eks:${region}`, async () => {
      const names = strArr((await aws.restJson('eks', region, '/clusters')).clusters);
      await mapLimit(names, 4, async (name) => {
        const c = obj((await aws.restJson('eks', region, `/clusters/${encodeURIComponent(name)}`)).cluster);
        const vpc = obj(c.resourcesVpcConfig);
        const version = String(c.version ?? '');
        const [maj, min] = version.split('.').map(Number);
        const logging = arrOf(obj(c.logging).clusterLogging)
          .filter((l) => l.enabled === true)
          .flatMap((l) => strArr(l.types));
        col.add({
          resourceId: String(c.arn ?? `${arn('eks')}:cluster/${name}`),
          type: 'aws.eks.cluster',
          name,
          region,
          tags: Object.fromEntries(Object.entries(obj(c.tags)).map(([k, v]) => [k, String(v)])),
          relationships: [],
          config: {
            arn: String(c.arn ?? ''),
            version,
            supportedVersion: (maj ?? 0) > MIN_EKS_VERSION[0] || ((maj ?? 0) === MIN_EKS_VERSION[0] && (min ?? 0) >= MIN_EKS_VERSION[1]),
            endpointPublicAccess: vpc.endpointPublicAccess !== false,
            publicAccessCidrs: strArr(vpc.publicAccessCidrs ?? (vpc.endpointPublicAccess === false ? [] : ['0.0.0.0/0'])),
            endpointPrivateAccess: vpc.endpointPrivateAccess === true,
            secretsEncryption: arrOf(c.encryptionConfig).some((e) => strArr(e.resources).includes('secrets')),
            logging: [...new Set(logging)],
          },
        });
      });
    }, { types: ['aws.eks.cluster'] });
  }

  // ---------------------------------------------------------------- cross-resource facts
  for (const i of instances) {
    const profile = i.config.iamRole as string | null;
    const role = profile ? profileRole.get(profile) : undefined;
    i.config.iamRole = role ?? (profile ? (profile.split('/').pop() ?? profile) : null);
    i.config.roleAdmin = role ? (roleAdmin.get(role) ?? false) : false;
    if (role) i.relationships.push({ type: 'assumes-role', target: `arn:aws:iam::${accountId}:role/${role}` });
  }
  for (const f of lambdas) f.config.roleAdmin = roleAdmin.get(String(f.config.role)) ?? false;
  if (!iam) for (const r of [...instances, ...lambdas]) markUnknown(r, 'roleAdmin');
  for (const t of trails.values()) {
    const b = buckets.get(String(t.config.s3Bucket));
    if (b) {
      t.config.bucketPublic = b.public;
      t.config.bucketLogging = b.logging;
    }
  }

  // ---------------------------------------------------------------- account and regions
  const rootRow = report?.get('<root_account>');
  const rootMfa = summary ? summary.AccountMFAEnabled === 1 : rootRow?.mfa_active === 'true';
  const rootVirtual = (virtualMfa ?? []).some((m) => m.serial.endsWith(':mfa/root-account-mfa-device') || /:root$/.test(m.user));
  const trailList = [...trails.values()];
  const account = col.add({
    resourceId: `arn:aws:iam::${accountId}:root`,
    type: 'aws.account',
    name: opts.accountName || accountId,
    region: null,
    tags: {},
    relationships: [],
    config: {
      accountId,
      root: {
        mfaEnabled: !!rootMfa,
        hardwareMfa: !!rootMfa && !rootVirtual,
        accessKeys: summary?.AccountAccessKeysPresent ?? (rootRow?.access_key_1_active === 'true' ? 1 : 0) + (rootRow?.access_key_2_active === 'true' ? 1 : 0),
        lastUsedAt: latest(toIso(rootRow?.password_last_used), toIso(rootRow?.access_key_1_last_used_date), toIso(rootRow?.access_key_2_last_used_date)),
        passwordEnabled: rootRow ? rootRow.password_enabled !== 'false' : true,
      },
      passwordPolicy: passwordPolicy ?? null,
      publicAccessBlock: accountPab ?? null,
      cloudtrail: {
        trails: trailList.length,
        multiRegionLogging: trailList.some((t) => t.config.multiRegion === true && t.config.logging === true),
        managementEvents: trailList.some((t) => t.config.logging === true && t.config.managementEvents === true),
      },
      supportRole: principals.some((p) => p.kind === 'role' && p.attached.some((a) => SENSITIVE_MANAGED.has(a.arn))),
      regions,
      counts: {
        users: summary?.Users ?? users.length,
        roles: summary?.Roles ?? principals.filter((p) => p.kind === 'role').length,
        policies: summary?.Policies ?? [...managed.values()].filter((m) => !m.arn.startsWith('arn:aws:iam::aws:')).length,
        mfaDevices: summary?.MFADevices ?? 0,
      },
    },
  });
  if (!report && !summary) markUnknown(account, 'root');
  else if (!report) markUnknown(account, 'root.lastUsedAt', 'root.passwordEnabled');
  if (!virtualMfa) markUnknown(account, 'root.hardwareMfa');
  if (passwordPolicy === undefined) markUnknown(account, 'passwordPolicy');
  if (accountPab === undefined) markUnknown(account, 'publicAccessBlock');
  if (trailsFailed) markUnknown(account, 'cloudtrail');
  if (!iam) markUnknown(account, 'supportRole', 'counts');

  for (const { region, config, unknown } of regionStates) {
    const r = col.add({ resourceId: `arn:aws:ec2:${region}:${accountId}:region`, type: 'aws.region', name: region, region, tags: {}, relationships: [], config });
    if (unknown.length) markUnknown(r, ...unknown);
  }

  return col.result(accountId);
}
