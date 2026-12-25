// In-memory fakes of the cloud APIs the posture collectors read. They speak the real wire formats (AWS
// query/EC2/REST-XML/JSON protocols with their error envelopes and pagination, Google and Azure JSON
// REST) over plain structured models, so the collectors run unchanged against them. Used by the tests,
// the demo seed and fixture-backed posture accounts. Nothing here touches the network.

import { CloudApiError, type AwsRequest, type AwsTransport, type CloudResponse, type HttpTransport, type K8sObject, type PostureKubernetesSource } from './cloudapi';
import { escapeXml } from './xml';

export interface FakeCall {
  service: string;
  region: string;
  /** Query action, JSON target operation, or `GET /path?subresource` for REST calls. */
  op: string;
}

export interface FakeOptions {
  /** Items per page of paginated APIs (default 50). */
  pageSize?: number;
  /** Fails matching calls with the given HTTP status (and provider error code). */
  fail?: (call: FakeCall) => number | { status: number; code?: string } | null | undefined | false;
  /** Every call is appended here. */
  log?: FakeCall[];
}

/** Deterministic lowercase hex of the given length derived from `seed` (FNV-1a). */
export function hexId(seed: string, length = 17): string {
  let out = '';
  let h = 0x811c9dc5;
  for (let round = 0; out.length < length; round++) {
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h = Math.imul(h ^ (round + 1), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, length);
}

function paginate<T>(items: T[], token: unknown, size: number): { items: T[]; next: string | null } {
  const start = typeof token === 'string' && /^p\d+$/.test(token) ? Number(token.slice(1)) : 0;
  const end = start + Math.max(1, size);
  return { items: items.slice(start, end), next: end < items.length ? `p${end}` : null };
}

const failureOf = (opts: FakeOptions, call: FakeCall): { status: number; code: string } | null => {
  const f = opts.fail?.(call);
  if (!f) return null;
  return typeof f === 'number' ? { status: f, code: f === 403 ? 'AccessDenied' : 'InternalFailure' } : { status: f.status, code: f.code ?? 'InternalFailure' };
};

// ==================================================================================== AWS model

export interface PolicyDoc {
  Version?: string;
  Statement: Array<Record<string, unknown>> | Record<string, unknown>;
}

export interface FakeAccessKey {
  id: string;
  active: boolean;
  created: string;
  lastUsed?: string | null;
}

export interface FakeIamUser {
  name: string;
  path?: string;
  created: string;
  groups?: string[];
  /** Attached managed policy ARNs. */
  managed?: string[];
  inline?: Record<string, PolicyDoc>;
  tags?: Record<string, string>;
  /** Console password; `lastUsed: null` means never signed in. */
  console?: { lastUsed: string | null; changed?: string } | null;
  mfa?: boolean;
  keys?: FakeAccessKey[];
}

export interface FakeIamRole {
  name: string;
  path?: string;
  created: string;
  trust: PolicyDoc;
  managed?: string[];
  inline?: Record<string, PolicyDoc>;
  tags?: Record<string, string>;
  lastUsed?: string | null;
  /** Creates an instance profile of the same name. */
  instanceProfile?: boolean;
}

export interface FakeIamGroup {
  name: string;
  path?: string;
  created: string;
  managed?: string[];
  inline?: Record<string, PolicyDoc>;
}

/** Customer managed policies, and the AWS managed policies the account uses (`arn:aws:iam::aws:…`). */
export interface FakeManagedPolicy {
  arn: string;
  name: string;
  path?: string;
  created: string;
  doc: PolicyDoc;
}

export interface FakePublicAccessBlock {
  BlockPublicAcls: boolean;
  IgnorePublicAcls: boolean;
  BlockPublicPolicy: boolean;
  RestrictPublicBuckets: boolean;
}

export interface FakeBucket {
  name: string;
  region: string;
  created: string;
  publicAccessBlock?: FakePublicAccessBlock | null;
  policy?: PolicyDoc | null;
  /** Grants besides the owner's FULL_CONTROL. */
  grants?: Array<{ group: 'AllUsers' | 'AuthenticatedUsers' | 'LogDelivery'; permission: string }>;
  encryption?: { algorithm: 'AES256' | 'aws:kms' | 'aws:kms:dsse'; keyId?: string; bucketKey?: boolean } | null;
  versioning?: { status: 'Enabled' | 'Suspended'; mfaDelete?: boolean } | null;
  logging?: string | null;
  ownership?: 'BucketOwnerEnforced' | 'BucketOwnerPreferred' | 'ObjectWriter' | null;
  tags?: Record<string, string>;
}

export interface FakeIpRule {
  /** tcp | udp | icmp | -1 */
  protocol: string;
  from?: number;
  to?: number;
  cidrs?: string[];
  cidrs6?: string[];
  groups?: string[];
  prefixLists?: string[];
}

export interface FakeSecurityGroup {
  id: string;
  name: string;
  vpcId: string;
  description?: string;
  tags?: Record<string, string>;
  ingress: FakeIpRule[];
  egress?: FakeIpRule[];
}

export interface FakeInstance {
  id: string;
  type: string;
  image: string;
  launched: string;
  state?: 'running' | 'stopped' | 'terminated';
  stoppedAt?: string;
  securityGroups: string[];
  publicIp?: string;
  privateIp: string;
  vpcId: string;
  subnetId: string;
  /** Instance profile name (profiles are named after their role). */
  profile?: string;
  imds?: { tokens?: 'required' | 'optional'; endpoint?: 'enabled' | 'disabled'; hops?: number };
  tags?: Record<string, string>;
}

export interface FakeVolume {
  id: string;
  size: number;
  encrypted: boolean;
  kmsKeyId?: string;
  instanceId?: string;
  tags?: Record<string, string>;
}

export interface FakeSnapshot {
  id: string;
  volumeId: string;
  size: number;
  encrypted: boolean;
  started: string;
  public?: boolean;
  sharedWith?: string[];
  description?: string;
  tags?: Record<string, string>;
}

export interface FakeVpc {
  id: string;
  cidr: string;
  isDefault?: boolean;
  flowLogs?: boolean;
  tags?: Record<string, string>;
}

export interface FakeDatabase {
  id: string;
  engine: string;
  version: string;
  instanceClass: string;
  public?: boolean;
  encrypted?: boolean;
  kmsKeyId?: string;
  iamAuth?: boolean;
  multiAz?: boolean;
  backupDays?: number;
  deletionProtection?: boolean;
  autoMinorUpgrade?: boolean;
  securityGroups?: string[];
  tags?: Record<string, string>;
}

export interface FakeLoadBalancer {
  name: string;
  type: 'application' | 'network';
  scheme: 'internet-facing' | 'internal';
  securityGroups?: string[];
  listeners: Array<{ port: number; protocol: string; sslPolicy?: string; redirectHttps?: boolean }>;
  attributes?: Record<string, string>;
  tags?: Record<string, string>;
}

export interface FakeTrail {
  name: string;
  bucket: string;
  multiRegion?: boolean;
  validation?: boolean;
  kmsKeyId?: string;
  cloudWatchLogGroup?: string;
  logging?: boolean;
  managementEvents?: boolean;
  s3DataEvents?: boolean;
  tags?: Record<string, string>;
}

export interface FakeKey {
  id: string;
  alias?: string;
  manager?: 'CUSTOMER' | 'AWS';
  state?: 'Enabled' | 'Disabled' | 'PendingDeletion';
  spec?: string;
  created: string;
  rotation?: boolean;
  policy?: PolicyDoc;
  tags?: Record<string, string>;
}

export interface FakeFunction {
  name: string;
  runtime: string;
  /** Role name; the path is taken from the IAM model. */
  role: string;
  modified: string;
  env?: Record<string, string>;
  tracing?: 'Active' | 'PassThrough';
  url?: { authType: 'NONE' | 'AWS_IAM' };
  policy?: PolicyDoc;
  tags?: Record<string, string>;
}

export interface FakeEksCluster {
  name: string;
  version: string;
  publicAccess?: boolean;
  publicCidrs?: string[];
  privateAccess?: boolean;
  secretsEncryption?: boolean;
  logging?: string[];
  tags?: Record<string, string>;
}

export interface FakeAwsRegion {
  ebsEncryptionByDefault?: boolean;
  guardduty?: boolean;
  configRecorder?: boolean;
  accessAnalyzer?: boolean;
  vpcs?: FakeVpc[];
  securityGroups?: FakeSecurityGroup[];
  instances?: FakeInstance[];
  volumes?: FakeVolume[];
  snapshots?: FakeSnapshot[];
  databases?: FakeDatabase[];
  loadBalancers?: FakeLoadBalancer[];
  trails?: FakeTrail[];
  keys?: FakeKey[];
  functions?: FakeFunction[];
  eks?: FakeEksCluster[];
}

export interface FakeAwsModel {
  accountId: string;
  root: { created: string; mfa: boolean; virtualMfa?: boolean; accessKeys: number; passwordLastUsed: string | null };
  /** GetAccountPasswordPolicy fields (wire names); null when no policy is set. */
  passwordPolicy: Record<string, number | boolean> | null;
  accountPublicAccessBlock: FakePublicAccessBlock | null;
  users: FakeIamUser[];
  groups: FakeIamGroup[];
  roles: FakeIamRole[];
  policies: FakeManagedPolicy[];
  buckets: FakeBucket[];
  regions: Record<string, FakeAwsRegion>;
}

// ==================================================================================== AWS wire rendering

type XmlValue = string | number | boolean | null | undefined | XmlValue[] | { [key: string]: XmlValue };

/**
 * Renders a value as XML content. Object keys are element names; `'Container>Item'` renders an array as
 * `<Container><Item>…</Item>…</Container>`, and plain array keys use the protocol's item name.
 */
function xml(value: XmlValue, item: string): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => `<${item}>${xml(v, item)}</${item}>`).join('');
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([key, v]) => {
        if (v === null || v === undefined) return '';
        const [name, itemName] = key.split('>') as [string, string | undefined];
        const inner = Array.isArray(v) ? v.map((x) => `<${itemName ?? item}>${xml(x, item)}</${itemName ?? item}>`).join('') : xml(v, item);
        return inner === '' ? `<${name}/>` : `<${name}>${inner}</${name}>`;
      })
      .join('');
  return escapeXml(String(value));
}

const PROLOG = '<?xml version="1.0" encoding="UTF-8"?>\n';
const XMLNS: Record<string, string> = {
  iam: 'https://iam.amazonaws.com/doc/2010-05-08/',
  sts: 'https://sts.amazonaws.com/doc/2011-06-15/',
  rds: 'http://rds.amazonaws.com/doc/2014-10-31/',
  elasticloadbalancing: 'http://elasticloadbalancing.amazonaws.com/doc/2015-12-01/',
  ec2: 'http://ec2.amazonaws.com/doc/2016-11-15/',
  s3: 'http://s3.amazonaws.com/doc/2006-03-01/',
};
const REST_JSON = new Set(['guardduty', 'access-analyzer', 'lambda', 'eks']);

const ok = (text: string, contentType: string): CloudResponse => ({ status: 200, headers: { 'content-type': contentType, 'x-amzn-requestid': hexId(text.slice(0, 64), 32) }, text });

function queryResponse(service: string, action: string, result: Record<string, XmlValue>): CloudResponse {
  const ns = XMLNS[service] ?? '';
  if (service === 'ec2') return ok(`${PROLOG}<${action}Response xmlns="${ns}"><requestId>${hexId(action, 32)}</requestId>${xml(result, 'item')}</${action}Response>`, 'text/xml');
  return ok(
    `${PROLOG}<${action}Response xmlns="${ns}"><${action}Result>${xml(result, 'member')}</${action}Result><ResponseMetadata><RequestId>${hexId(action, 32)}</RequestId></ResponseMetadata></${action}Response>`,
    'text/xml',
  );
}

const xmlDoc = (root: string, body: XmlValue): CloudResponse => ok(`${PROLOG}<${root} xmlns="${XMLNS.s3}">${xml(body, 'member')}</${root}>`, 'application/xml');
const jsonDoc = (body: unknown): CloudResponse => ok(JSON.stringify(body), 'application/json');

class AwsFault extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

function awsError(service: string, json: boolean, status: number, code: string, message: string): CloudResponse {
  const requestId = hexId(`${service}${code}${message}`, 32);
  if (json || REST_JSON.has(service))
    return {
      status,
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amzn-errortype': `${code}:http://internal.amazon.com/coral/com.amazon.coral.service/`, 'x-amzn-requestid': requestId },
      text: JSON.stringify({ __type: code, message }),
    };
  if (service === 's3' || service === 's3-control')
    return { status, headers: { 'content-type': 'application/xml' }, text: `${PROLOG}<Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message><RequestId>${requestId}</RequestId></Error>` };
  if (service === 'ec2')
    return {
      status,
      headers: { 'content-type': 'text/xml' },
      text: `${PROLOG}<Response><Errors><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error></Errors><RequestID>${requestId}</RequestID></Response>`,
    };
  return {
    status,
    headers: { 'content-type': 'text/xml' },
    text: `${PROLOG}<ErrorResponse xmlns="${XMLNS[service] ?? ''}"><Error><Type>Sender</Type><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>`,
  };
}

const iso = (d: string) => new Date(d).toISOString();
/** Credential report timestamps: `2024-01-15T10:00:00+00:00`. */
const reportTime = (d: string | null | undefined) => (d ? new Date(d).toISOString().replace(/\.\d{3}Z$/, '+00:00') : 'N/A');
const encodeDoc = (doc: PolicyDoc) => encodeURIComponent(JSON.stringify(doc));
const tagMembers = (tags?: Record<string, string>) => (tags && Object.keys(tags).length ? Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) : undefined);
const ec2TagSet = (tags?: Record<string, string>) => (tags && Object.keys(tags).length ? Object.entries(tags).map(([key, value]) => ({ key, value })) : undefined);

// ==================================================================================== AWS fake

/** An AWS transport answering from `model`. Mutating the model changes later responses. */
export function fakeAwsTransport(model: FakeAwsModel, opts: FakeOptions = {}): AwsTransport {
  const size = opts.pageSize ?? 50;
  const acct = model.accountId;
  const iamArn = (kind: string, path: string | undefined, name: string) => `arn:aws:iam::${acct}:${kind}${path ?? '/'}${name}`;
  const roleArn = (name: string) => {
    const role = model.roles.find((r) => r.name === name);
    return iamArn('role', role?.path, name);
  };
  const region = (name: string) => {
    const r = model.regions[name];
    if (!r) throw new AwsFault(401, 'AuthFailure', `region ${name} is not enabled for this account`);
    return r;
  };
  const lbArn = (regionName: string, lb: FakeLoadBalancer) => `arn:aws:elasticloadbalancing:${regionName}:${acct}:loadbalancer/${lb.type === 'network' ? 'net' : 'app'}/${lb.name}/${hexId(lb.name, 16)}`;
  const trailArn = (regionName: string, t: FakeTrail) => `arn:aws:cloudtrail:${regionName}:${acct}:trail/${t.name}`;
  const keyArn = (regionName: string, k: FakeKey) => `arn:aws:kms:${regionName}:${acct}:key/${k.id}`;
  const fnArn = (regionName: string, f: FakeFunction) => `arn:aws:lambda:${regionName}:${acct}:function:${f.name}`;

  // ---------------------------------------------------------------- IAM
  const attachments = (arn: string) => [...model.users, ...model.groups, ...model.roles].filter((p) => p.managed?.includes(arn)).length;
  const managedRefs = (arns?: string[]) =>
    arns?.map((arn) => ({ PolicyName: model.policies.find((p) => p.arn === arn)?.name ?? arn.split('/').pop()!, PolicyArn: arn }));
  const inlineList = (inline?: Record<string, PolicyDoc>) => (inline ? Object.entries(inline).map(([PolicyName, doc]) => ({ PolicyName, PolicyDocument: encodeDoc(doc) })) : undefined);

  function authorizationDetails(params: Record<string, string>) {
    type Entry = { list: 'UserDetailList' | 'GroupDetailList' | 'RoleDetailList' | 'Policies'; value: XmlValue };
    const entries: Entry[] = [
      ...model.users.map((u): Entry => ({
        list: 'UserDetailList',
        value: {
          Path: u.path ?? '/',
          UserName: u.name,
          UserId: `AIDA${hexId(u.name, 17).toUpperCase()}`,
          Arn: iamArn('user', u.path, u.name),
          CreateDate: iso(u.created),
          UserPolicyList: inlineList(u.inline),
          GroupList: u.groups,
          AttachedManagedPolicies: managedRefs(u.managed),
          Tags: tagMembers(u.tags),
        },
      })),
      ...model.groups.map((g): Entry => ({
        list: 'GroupDetailList',
        value: {
          Path: g.path ?? '/',
          GroupName: g.name,
          GroupId: `AGPA${hexId(g.name, 17).toUpperCase()}`,
          Arn: iamArn('group', g.path, g.name),
          CreateDate: iso(g.created),
          GroupPolicyList: inlineList(g.inline),
          AttachedManagedPolicies: managedRefs(g.managed),
        },
      })),
      ...model.roles.map((r): Entry => ({
        list: 'RoleDetailList',
        value: {
          Path: r.path ?? '/',
          RoleName: r.name,
          RoleId: `AROA${hexId(r.name, 17).toUpperCase()}`,
          Arn: iamArn('role', r.path, r.name),
          CreateDate: iso(r.created),
          AssumeRolePolicyDocument: encodeDoc(r.trust),
          InstanceProfileList: r.instanceProfile
            ? [{ Path: '/', InstanceProfileName: r.name, InstanceProfileId: `AIPA${hexId(`ip${r.name}`, 17).toUpperCase()}`, Arn: iamArn('instance-profile', '/', r.name), CreateDate: iso(r.created) }]
            : undefined,
          RolePolicyList: inlineList(r.inline),
          AttachedManagedPolicies: managedRefs(r.managed),
          Tags: tagMembers(r.tags),
          RoleLastUsed: r.lastUsed ? { LastUsedDate: iso(r.lastUsed), Region: 'us-east-1' } : {},
        },
      })),
      ...model.policies.map((p): Entry => ({
        list: 'Policies',
        value: {
          PolicyName: p.name,
          PolicyId: `ANPA${hexId(p.arn, 17).toUpperCase()}`,
          Arn: p.arn,
          Path: p.path ?? '/',
          DefaultVersionId: 'v1',
          AttachmentCount: attachments(p.arn),
          PermissionsBoundaryUsageCount: 0,
          IsAttachable: true,
          CreateDate: iso(p.created),
          UpdateDate: iso(p.created),
          PolicyVersionList: [{ Document: encodeDoc(p.doc), VersionId: 'v1', IsDefaultVersion: true, CreateDate: iso(p.created) }],
        },
      })),
    ];
    const { items, next } = paginate(entries, params.Marker, size);
    const lists: Record<string, XmlValue[]> = { UserDetailList: [], GroupDetailList: [], RoleDetailList: [], Policies: [] };
    for (const e of items) lists[e.list]!.push(e.value);
    return { ...lists, IsTruncated: next !== null, Marker: next ?? undefined };
  }

  function credentialReport(): string {
    const header =
      'user,arn,user_creation_time,password_enabled,password_last_used,password_last_changed,password_next_rotation,mfa_active,access_key_1_active,access_key_1_last_rotated,access_key_1_last_used_date,access_key_1_last_used_region,access_key_1_last_used_service,access_key_2_active,access_key_2_last_rotated,access_key_2_last_used_date,access_key_2_last_used_region,access_key_2_last_used_service,cert_1_active,cert_1_last_rotated,cert_2_active,cert_2_last_rotated';
    const key = (k: FakeAccessKey | undefined) =>
      k ? [String(k.active), reportTime(k.created), reportTime(k.lastUsed), k.lastUsed ? 'us-east-1' : 'N/A', k.lastUsed ? 's3' : 'N/A'] : ['false', 'N/A', 'N/A', 'N/A', 'N/A'];
    const root = model.root;
    const rows = [
      [
        '<root_account>',
        `arn:aws:iam::${acct}:root`,
        reportTime(root.created),
        'not_supported',
        root.passwordLastUsed ? reportTime(root.passwordLastUsed) : 'no_information',
        'not_supported',
        'not_supported',
        String(root.mfa),
        String(root.accessKeys > 0),
        root.accessKeys > 0 ? reportTime(root.created) : 'N/A',
        'N/A',
        'N/A',
        'N/A',
        String(root.accessKeys > 1),
        'N/A',
        'N/A',
        'N/A',
        'N/A',
        'false',
        'N/A',
        'false',
        'N/A',
      ],
      ...model.users.map((u) => [
        u.name,
        iamArn('user', u.path, u.name),
        reportTime(u.created),
        String(!!u.console),
        u.console ? (u.console.lastUsed ? reportTime(u.console.lastUsed) : 'no_information') : 'N/A',
        u.console ? reportTime(u.console.changed ?? u.created) : 'N/A',
        'N/A',
        String(!!u.mfa),
        ...key(u.keys?.[0]),
        ...key(u.keys?.[1]),
        'false',
        'N/A',
        'false',
        'N/A',
      ]),
    ];
    return [header, ...rows.map((r) => r.join(','))].join('\n');
  }

  function iam(action: string, params: Record<string, string>): CloudResponse {
    const respond = (result: Record<string, XmlValue>) => queryResponse('iam', action, result);
    switch (action) {
      case 'GetAccountAuthorizationDetails':
        return respond(authorizationDetails(params));
      case 'GenerateCredentialReport':
        return respond({ State: 'COMPLETE', Description: 'No report exists. Starting a new report generation task' });
      case 'GetCredentialReport':
        return respond({ Content: Buffer.from(credentialReport()).toString('base64'), ReportFormat: 'text/csv', GeneratedTime: new Date().toISOString() });
      case 'GetAccountSummary': {
        const mfaUsers = model.users.filter((u) => u.mfa).length;
        const summary: Record<string, number> = {
          Users: model.users.length,
          Groups: model.groups.length,
          Roles: model.roles.length,
          Policies: model.policies.filter((p) => !p.arn.startsWith('arn:aws:iam::aws:')).length,
          AccountMFAEnabled: model.root.mfa ? 1 : 0,
          AccountAccessKeysPresent: model.root.accessKeys > 0 ? 1 : 0,
          AccountSigningCertificatesPresent: 0,
          MFADevices: mfaUsers + (model.root.mfa ? 1 : 0),
          MFADevicesInUse: mfaUsers + (model.root.mfa ? 1 : 0),
          InstanceProfiles: model.roles.filter((r) => r.instanceProfile).length,
          UsersQuota: 5000,
          RolesQuota: 1000,
        };
        return respond({ 'SummaryMap>entry': Object.entries(summary).map(([key, value]) => ({ key, value })) });
      }
      case 'GetAccountPasswordPolicy':
        if (!model.passwordPolicy) throw new AwsFault(404, 'NoSuchEntity', `The Password Policy with domain name ${acct} cannot be found.`);
        return respond({ PasswordPolicy: { ...model.passwordPolicy, ExpirePasswords: Number(model.passwordPolicy.MaxPasswordAge ?? 0) > 0 } });
      case 'ListVirtualMFADevices': {
        const devices: XmlValue[] = model.users
          .filter((u) => u.mfa)
          .map((u) => ({ SerialNumber: `arn:aws:iam::${acct}:mfa/${u.name}`, User: { UserName: u.name, Arn: iamArn('user', u.path, u.name), CreateDate: iso(u.created) }, EnableDate: iso(u.created) }));
        if (model.root.mfa && model.root.virtualMfa)
          devices.push({ SerialNumber: `arn:aws:iam::${acct}:mfa/root-account-mfa-device`, User: { Arn: `arn:aws:iam::${acct}:root`, CreateDate: iso(model.root.created) }, EnableDate: iso(model.root.created) });
        const { items, next } = paginate(devices, params.Marker, size);
        return respond({ VirtualMFADevices: items, IsTruncated: next !== null, Marker: next ?? undefined });
      }
      case 'ListAccessKeys': {
        const user = model.users.find((u) => u.name === params.UserName);
        if (!user) throw new AwsFault(404, 'NoSuchEntity', `The user with name ${params.UserName} cannot be found.`);
        return respond({
          AccessKeyMetadata: (user.keys ?? []).map((k) => ({ UserName: user.name, AccessKeyId: k.id, Status: k.active ? 'Active' : 'Inactive', CreateDate: iso(k.created) })),
          IsTruncated: false,
        });
      }
      case 'GetAccessKeyLastUsed': {
        const owner = model.users.find((u) => u.keys?.some((k) => k.id === params.AccessKeyId));
        const k = owner?.keys?.find((x) => x.id === params.AccessKeyId);
        if (!owner || !k) throw new AwsFault(403, 'AccessDenied', 'The access key does not belong to this account');
        return respond({
          UserName: owner.name,
          AccessKeyLastUsed: k.lastUsed ? { LastUsedDate: iso(k.lastUsed), ServiceName: 's3', Region: 'us-east-1' } : { ServiceName: 'N/A', Region: 'N/A' },
        });
      }
      default:
        throw new AwsFault(400, 'InvalidAction', `Could not find operation ${action} for version 2010-05-08`);
    }
  }

  // ---------------------------------------------------------------- S3
  const pabXml = (p: FakePublicAccessBlock) => ({ BlockPublicAcls: p.BlockPublicAcls, IgnorePublicAcls: p.IgnorePublicAcls, BlockPublicPolicy: p.BlockPublicPolicy, RestrictPublicBuckets: p.RestrictPublicBuckets });
  const canonical = hexId(`canonical${acct}`, 64);

  function s3(regionName: string, path: string, query: Record<string, string>): CloudResponse {
    if (path === '/' || path === '') {
      if (regionName !== 'us-east-1') throw new AwsFault(400, 'AuthorizationHeaderMalformed', 'ListBuckets must be signed for us-east-1');
      return xmlDoc('ListAllMyBucketsResult', {
        Owner: { ID: canonical, DisplayName: 'acme-aws' },
        'Buckets>Bucket': model.buckets.map((b) => ({ Name: b.name, CreationDate: iso(b.created) })),
      });
    }
    const name = decodeURIComponent(path.replace(/^\//, '').split('/')[0] ?? '');
    const b = model.buckets.find((x) => x.name === name);
    if (!b) throw new AwsFault(404, 'NoSuchBucket', 'The specified bucket does not exist');
    const sub = Object.keys(query)[0] ?? '';
    if (sub === 'location') {
      const loc = b.region === 'us-east-1' ? '' : b.region;
      return ok(loc ? `${PROLOG}<LocationConstraint xmlns="${XMLNS.s3}">${loc}</LocationConstraint>` : `${PROLOG}<LocationConstraint xmlns="${XMLNS.s3}"/>`, 'application/xml');
    }
    if (regionName !== b.region) throw new AwsFault(400, 'AuthorizationHeaderMalformed', `the region '${regionName}' is wrong; expecting '${b.region}'`);
    switch (sub) {
      case 'publicAccessBlock':
        if (!b.publicAccessBlock) throw new AwsFault(404, 'NoSuchPublicAccessBlockConfiguration', 'The public access block configuration was not found');
        return xmlDoc('PublicAccessBlockConfiguration', pabXml(b.publicAccessBlock));
      case 'policy':
        if (!b.policy) throw new AwsFault(404, 'NoSuchBucketPolicy', 'The bucket policy does not exist');
        return ok(JSON.stringify(b.policy), 'application/json');
      case 'acl':
        return xmlDoc('AccessControlPolicy', {
          Owner: { ID: canonical, DisplayName: 'acme-aws' },
          'AccessControlList>Grant': [
            { Grantee: { ID: canonical, DisplayName: 'acme-aws' }, Permission: 'FULL_CONTROL' },
            ...(b.grants ?? []).map((g) => ({ Grantee: { URI: `http://acs.amazonaws.com/groups/${g.group === 'LogDelivery' ? 's3' : 'global'}/${g.group}` }, Permission: g.permission })),
          ],
        });
      case 'encryption':
        if (!b.encryption) throw new AwsFault(404, 'ServerSideEncryptionConfigurationNotFoundError', 'The server side encryption configuration was not found');
        return xmlDoc('ServerSideEncryptionConfiguration', {
          Rule: { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: b.encryption.algorithm, KMSMasterKeyID: b.encryption.keyId }, BucketKeyEnabled: b.encryption.bucketKey ?? false },
        });
      case 'versioning':
        return xmlDoc('VersioningConfiguration', b.versioning ? { Status: b.versioning.status, MfaDelete: b.versioning.mfaDelete ? 'Enabled' : 'Disabled' } : {});
      case 'logging':
        return xmlDoc('BucketLoggingStatus', b.logging ? { LoggingEnabled: { TargetBucket: b.logging, TargetPrefix: `${b.name}/` } } : {});
      case 'ownershipControls':
        if (!b.ownership) throw new AwsFault(404, 'OwnershipControlsNotFoundError', 'The bucket ownership controls were not found');
        return xmlDoc('OwnershipControls', { Rule: { ObjectOwnership: b.ownership } });
      case 'tagging':
        if (!b.tags || !Object.keys(b.tags).length) throw new AwsFault(404, 'NoSuchTagSet', 'The TagSet does not exist');
        return xmlDoc('Tagging', { 'TagSet>Tag': tagMembers(b.tags) });
      default:
        throw new AwsFault(400, 'InvalidRequest', `unsupported bucket subresource ${sub || '(none)'}`);
    }
  }

  // ---------------------------------------------------------------- EC2
  function ec2(regionName: string, action: string, params: Record<string, string>): CloudResponse {
    const r = region(regionName);
    const respond = (result: Record<string, XmlValue>) => queryResponse('ec2', action, result);
    const pageOf = (key: string, items: XmlValue[]) => {
      const { items: pageItems, next } = paginate(items, params.NextToken, size);
      return respond({ [key]: pageItems, nextToken: next ?? undefined });
    };
    const ipPerms = (rules: FakeIpRule[] | undefined) =>
      (rules ?? []).map((p) => ({
        ipProtocol: p.protocol,
        fromPort: p.protocol === '-1' ? undefined : p.from,
        toPort: p.protocol === '-1' ? undefined : p.to,
        groups: p.groups?.map((groupId) => ({ groupId, userId: acct })) ?? [],
        ipRanges: p.cidrs?.map((cidrIp) => ({ cidrIp })) ?? [],
        ipv6Ranges: p.cidrs6?.map((cidrIpv6) => ({ cidrIpv6 })) ?? [],
        prefixListIds: p.prefixLists?.map((prefixListId) => ({ prefixListId })) ?? [],
      }));
    switch (action) {
      case 'GetEbsEncryptionByDefault':
        return respond({ ebsEncryptionByDefault: !!r.ebsEncryptionByDefault });
      case 'DescribeNetworkInterfaces': {
        const enis: XmlValue[] = [];
        const add = (owner: string, groups: string[]) =>
          enis.push({ networkInterfaceId: `eni-${hexId(owner, 17)}`, status: 'in-use', groupSet: groups.map((groupId) => ({ groupId })) });
        for (const i of r.instances ?? []) if ((i.state ?? 'running') !== 'terminated') add(i.id, i.securityGroups);
        for (const lb of r.loadBalancers ?? []) if (lb.securityGroups?.length) for (const az of ['a', 'b']) add(`${lb.name}${az}`, lb.securityGroups);
        for (const db of r.databases ?? []) add(db.id, db.securityGroups ?? []);
        return pageOf('networkInterfaceSet', enis);
      }
      case 'DescribeSecurityGroups':
        return pageOf(
          'securityGroupInfo',
          (r.securityGroups ?? []).map((g) => ({
            ownerId: acct,
            groupId: g.id,
            groupName: g.name,
            groupDescription: g.description ?? g.name,
            vpcId: g.vpcId,
            ipPermissions: ipPerms(g.ingress),
            ipPermissionsEgress: ipPerms(g.egress ?? [{ protocol: '-1', cidrs: ['0.0.0.0/0'] }]),
            tagSet: ec2TagSet(g.tags),
          })),
        );
      case 'DescribeInstances':
        return pageOf(
          'reservationSet',
          (r.instances ?? []).map((i) => {
            const state = i.state ?? 'running';
            return {
              reservationId: `r-${hexId(i.id, 17)}`,
              ownerId: acct,
              instancesSet: [
                {
                  instanceId: i.id,
                  imageId: i.image,
                  instanceState: { code: state === 'running' ? 16 : state === 'stopped' ? 80 : 48, name: state },
                  privateDnsName: `ip-${i.privateIp.replaceAll('.', '-')}.ec2.internal`,
                  reason: state === 'stopped' && i.stoppedAt ? `User initiated (${new Date(i.stoppedAt).toISOString().slice(0, 19).replace('T', ' ')} GMT)` : '',
                  instanceType: i.type,
                  launchTime: iso(i.launched),
                  placement: { availabilityZone: `${regionName}a`, tenancy: 'default' },
                  subnetId: i.subnetId,
                  vpcId: i.vpcId,
                  privateIpAddress: i.privateIp,
                  ipAddress: i.publicIp,
                  groupSet: i.securityGroups.map((groupId) => ({ groupId, groupName: r.securityGroups?.find((g) => g.id === groupId)?.name ?? groupId })),
                  iamInstanceProfile: i.profile ? { arn: iamArn('instance-profile', '/', i.profile), id: `AIPA${hexId(`ip${i.profile}`, 17).toUpperCase()}` } : undefined,
                  metadataOptions: {
                    state: 'applied',
                    httpTokens: i.imds?.tokens ?? 'optional',
                    httpPutResponseHopLimit: i.imds?.hops ?? 1,
                    httpEndpoint: i.imds?.endpoint ?? 'enabled',
                  },
                  tagSet: ec2TagSet(i.tags),
                },
              ],
            };
          }),
        );
      case 'DescribeVolumes':
        return pageOf(
          'volumeSet',
          (r.volumes ?? []).map((v) => ({
            volumeId: v.id,
            size: v.size,
            availabilityZone: `${regionName}a`,
            status: v.instanceId ? 'in-use' : 'available',
            createTime: '2024-01-01T00:00:00.000Z',
            attachmentSet: v.instanceId ? [{ volumeId: v.id, instanceId: v.instanceId, device: '/dev/xvda', status: 'attached' }] : [],
            volumeType: 'gp3',
            encrypted: v.encrypted,
            kmsKeyId: v.kmsKeyId,
            tagSet: ec2TagSet(v.tags),
          })),
        );
      case 'DescribeSnapshots':
        if (params['Owner.1'] !== 'self') throw new AwsFault(400, 'InvalidParameterCombination', 'the fake only lists snapshots owned by self');
        return pageOf(
          'snapshotSet',
          (r.snapshots ?? []).map((s) => ({
            snapshotId: s.id,
            volumeId: s.volumeId,
            status: 'completed',
            startTime: iso(s.started),
            progress: '100%',
            ownerId: acct,
            volumeSize: s.size,
            description: s.description ?? '',
            encrypted: s.encrypted,
            tagSet: ec2TagSet(s.tags),
          })),
        );
      case 'DescribeSnapshotAttribute': {
        const s = r.snapshots?.find((x) => x.id === params.SnapshotId);
        if (!s) throw new AwsFault(400, 'InvalidSnapshot.NotFound', `The snapshot '${params.SnapshotId}' does not exist.`);
        return respond({
          snapshotId: s.id,
          createVolumePermission: [...(s.public ? [{ group: 'all' }] : []), ...(s.sharedWith ?? []).map((userId) => ({ userId }))],
        });
      }
      case 'DescribeFlowLogs':
        return pageOf(
          'flowLogSet',
          (r.vpcs ?? [])
            .filter((v) => v.flowLogs)
            .map((v) => ({ flowLogId: `fl-${hexId(v.id, 17)}`, flowLogStatus: 'ACTIVE', deliverLogsStatus: 'SUCCESS', resourceId: v.id, trafficType: 'ALL', logDestinationType: 'cloud-watch-logs' })),
        );
      case 'DescribeVpcs':
        return pageOf(
          'vpcSet',
          (r.vpcs ?? []).map((v) => ({ vpcId: v.id, state: 'available', cidrBlock: v.cidr, isDefault: !!v.isDefault, tagSet: ec2TagSet(v.tags) })),
        );
      default:
        throw new AwsFault(400, 'InvalidAction', `The action ${action} is not valid for this web service.`);
    }
  }

  // ---------------------------------------------------------------- RDS, ELB, STS
  function rds(regionName: string, action: string, params: Record<string, string>): CloudResponse {
    if (action !== 'DescribeDBInstances') throw new AwsFault(400, 'InvalidAction', `unsupported RDS action ${action}`);
    const r = region(regionName);
    const { items, next } = paginate(r.databases ?? [], params.Marker, size);
    return queryResponse('rds', action, {
      'DBInstances>DBInstance': items.map((d) => ({
        DBInstanceIdentifier: d.id,
        DBInstanceClass: d.instanceClass,
        Engine: d.engine,
        DBInstanceStatus: 'available',
        Endpoint: { Address: `${d.id}.${hexId(d.id, 12)}.${regionName}.rds.amazonaws.com`, Port: d.engine.includes('postgres') ? 5432 : 3306 },
        BackupRetentionPeriod: d.backupDays ?? 1,
        'VpcSecurityGroups>VpcSecurityGroupMembership': (d.securityGroups ?? []).map((VpcSecurityGroupId) => ({ VpcSecurityGroupId, Status: 'active' })),
        MultiAZ: !!d.multiAz,
        EngineVersion: d.version,
        AutoMinorVersionUpgrade: !!d.autoMinorUpgrade,
        PubliclyAccessible: !!d.public,
        StorageEncrypted: !!d.encrypted,
        KmsKeyId: d.kmsKeyId,
        DBInstanceArn: `arn:aws:rds:${regionName}:${acct}:db:${d.id}`,
        IAMDatabaseAuthenticationEnabled: !!d.iamAuth,
        DeletionProtection: !!d.deletionProtection,
        'TagList>Tag': tagMembers(d.tags) ?? [],
      })),
      Marker: next ?? undefined,
    });
  }

  function elb(regionName: string, action: string, params: Record<string, string>): CloudResponse {
    const r = region(regionName);
    const respond = (result: Record<string, XmlValue>) => queryResponse('elasticloadbalancing', action, result);
    const byArn = (arn: string | undefined) => {
      const lb = (r.loadBalancers ?? []).find((x) => lbArn(regionName, x) === arn);
      if (!lb) throw new AwsFault(400, 'LoadBalancerNotFound', `Load balancers '[${arn}]' not found`);
      return lb;
    };
    switch (action) {
      case 'DescribeLoadBalancers': {
        const { items, next } = paginate(r.loadBalancers ?? [], params.Marker, size);
        return respond({
          LoadBalancers: items.map((lb) => ({
            LoadBalancerArn: lbArn(regionName, lb),
            DNSName: `${lb.name}-${hexId(lb.name, 10)}.${regionName}.elb.amazonaws.com`,
            CreatedTime: '2023-03-01T00:00:00.000Z',
            LoadBalancerName: lb.name,
            Scheme: lb.scheme,
            State: { Code: 'active' },
            Type: lb.type,
            SecurityGroups: lb.securityGroups,
            IpAddressType: 'ipv4',
          })),
          NextMarker: next ?? undefined,
        });
      }
      case 'DescribeTags': {
        const arns = Object.entries(params)
          .filter(([k]) => k.startsWith('ResourceArns.member.'))
          .map(([, v]) => v);
        return respond({ TagDescriptions: arns.map((arn) => ({ ResourceArn: arn, Tags: tagMembers(byArn(arn).tags) ?? [] })) });
      }
      case 'DescribeListeners': {
        const lb = byArn(params.LoadBalancerArn);
        return respond({
          Listeners: lb.listeners.map((l) => ({
            ListenerArn: `${lbArn(regionName, lb).replace(':loadbalancer/', ':listener/')}/${hexId(`${lb.name}${l.port}`, 16)}`,
            LoadBalancerArn: lbArn(regionName, lb),
            Port: l.port,
            Protocol: l.protocol,
            SslPolicy: l.sslPolicy,
            DefaultActions: [
              l.redirectHttps
                ? { Type: 'redirect', Order: 1, RedirectConfig: { Protocol: 'HTTPS', Port: '443', Host: '#{host}', Path: '/#{path}', Query: '#{query}', StatusCode: 'HTTP_301' } }
                : { Type: 'forward', Order: 1, TargetGroupArn: `arn:aws:elasticloadbalancing:${regionName}:${acct}:targetgroup/${lb.name}/${hexId(lb.name, 16)}` },
            ],
          })),
        });
      }
      case 'DescribeLoadBalancerAttributes': {
        const lb = byArn(params.LoadBalancerArn);
        return respond({ Attributes: Object.entries(lb.attributes ?? {}).map(([Key, Value]) => ({ Key, Value })) });
      }
      default:
        throw new AwsFault(400, 'InvalidAction', `unsupported ELB action ${action}`);
    }
  }

  // ---------------------------------------------------------------- JSON protocol services
  function jsonService(service: string, regionName: string, op: string, payload: Record<string, unknown>): CloudResponse {
    const r = region(regionName);
    if (service === 'config') {
      if (op === 'DescribeConfigurationRecorders')
        return jsonDoc({
          ConfigurationRecorders: r.configRecorder
            ? [{ name: 'default', roleARN: roleArn('aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig'), recordingGroup: { allSupported: true, includeGlobalResourceTypes: true, resourceTypes: [] } }]
            : [],
        });
      if (op === 'DescribeConfigurationRecorderStatus')
        return jsonDoc({ ConfigurationRecordersStatus: r.configRecorder ? [{ name: 'default', recording: true, lastStatus: 'SUCCESS', lastStartTime: 1_700_000_000 }] : [] });
    }
    if (service === 'cloudtrail') {
      const trails = r.trails ?? [];
      const find = (nameOrArn: unknown) => {
        const t = trails.find((x) => x.name === nameOrArn || trailArn(regionName, x) === nameOrArn);
        if (!t) throw new AwsFault(400, 'TrailNotFoundException', `Unknown trail: ${String(nameOrArn)} for the user: ${acct}`);
        return t;
      };
      switch (op) {
        case 'DescribeTrails':
          return jsonDoc({
            trailList: trails.map((t) => ({
              Name: t.name,
              S3BucketName: t.bucket,
              IncludeGlobalServiceEvents: true,
              IsMultiRegionTrail: !!t.multiRegion,
              HomeRegion: regionName,
              TrailARN: trailArn(regionName, t),
              LogFileValidationEnabled: !!t.validation,
              CloudWatchLogsLogGroupArn: t.cloudWatchLogGroup,
              KmsKeyId: t.kmsKeyId,
              HasCustomEventSelectors: !!t.s3DataEvents,
              IsOrganizationTrail: false,
            })),
          });
        case 'GetTrailStatus':
          return jsonDoc({ IsLogging: !!find(payload.Name).logging });
        case 'GetEventSelectors': {
          const t = find(payload.TrailName);
          return jsonDoc({
            TrailARN: trailArn(regionName, t),
            EventSelectors: [
              {
                ReadWriteType: 'All',
                IncludeManagementEvents: t.managementEvents !== false,
                DataResources: t.s3DataEvents ? [{ Type: 'AWS::S3::Object', Values: ['arn:aws:s3'] }] : [],
                ExcludeManagementEventSources: [],
              },
            ],
          });
        }
        case 'ListTags': {
          const ids = Array.isArray(payload.ResourceIdList) ? (payload.ResourceIdList as unknown[]) : [];
          return jsonDoc({ ResourceTagList: ids.map((id) => ({ ResourceId: id, TagsList: tagMembers(find(id).tags) ?? [] })) });
        }
      }
    }
    if (service === 'kms') {
      const keys = r.keys ?? [];
      const find = (id: unknown) => {
        const k = keys.find((x) => x.id === id || keyArn(regionName, x) === id);
        if (!k) throw new AwsFault(400, 'NotFoundException', `Key '${String(id)}' does not exist`);
        return k;
      };
      const customer = (k: FakeKey) => {
        if ((k.manager ?? 'CUSTOMER') !== 'CUSTOMER') throw new AwsFault(400, 'AccessDeniedException', 'operation not permitted on AWS managed keys');
        return k;
      };
      switch (op) {
        case 'ListKeys': {
          const { items, next } = paginate(keys, payload.Marker, Math.min(size, Number(payload.Limit ?? 1000)));
          return jsonDoc({ Keys: items.map((k) => ({ KeyId: k.id, KeyArn: keyArn(regionName, k) })), Truncated: next !== null, NextMarker: next ?? undefined });
        }
        case 'ListAliases':
          return jsonDoc({
            Aliases: keys
              .filter((k) => k.alias)
              .map((k) => ({ AliasName: `alias/${k.alias}`, AliasArn: `arn:aws:kms:${regionName}:${acct}:alias/${k.alias}`, TargetKeyId: k.id })),
            Truncated: false,
          });
        case 'DescribeKey': {
          const k = find(payload.KeyId);
          return jsonDoc({
            KeyMetadata: {
              AWSAccountId: acct,
              KeyId: k.id,
              Arn: keyArn(regionName, k),
              CreationDate: Math.floor(Date.parse(k.created) / 1000),
              Enabled: (k.state ?? 'Enabled') === 'Enabled',
              Description: k.alias ?? '',
              KeyUsage: 'ENCRYPT_DECRYPT',
              KeyState: k.state ?? 'Enabled',
              Origin: 'AWS_KMS',
              KeyManager: k.manager ?? 'CUSTOMER',
              CustomerMasterKeySpec: k.spec ?? 'SYMMETRIC_DEFAULT',
              KeySpec: k.spec ?? 'SYMMETRIC_DEFAULT',
              EncryptionAlgorithms: ['SYMMETRIC_DEFAULT'],
              MultiRegion: false,
            },
          });
        }
        case 'GetKeyRotationStatus':
          return jsonDoc({ KeyRotationEnabled: !!customer(find(payload.KeyId)).rotation });
        case 'GetKeyPolicy': {
          const k = customer(find(payload.KeyId));
          const policy = k.policy ?? { Version: '2012-10-17', Statement: [{ Sid: 'Enable IAM User Permissions', Effect: 'Allow', Principal: { AWS: `arn:aws:iam::${acct}:root` }, Action: 'kms:*', Resource: '*' }] };
          return jsonDoc({ Policy: JSON.stringify(policy), PolicyName: 'default' });
        }
        case 'ListResourceTags':
          return jsonDoc({ Tags: Object.entries(customer(find(payload.KeyId)).tags ?? {}).map(([TagKey, TagValue]) => ({ TagKey, TagValue })), Truncated: false });
      }
    }
    throw new AwsFault(400, 'UnknownOperationException', `unsupported ${service} operation ${op}`);
  }

  // ---------------------------------------------------------------- REST JSON services
  function restService(service: string, regionName: string, path: string, query: Record<string, string>): CloudResponse {
    const r = region(regionName);
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
    if (service === 'guardduty') {
      const id = hexId(`gd${regionName}`, 32);
      if (parts.length === 1 && parts[0] === 'detector') return jsonDoc({ detectorIds: r.guardduty ? [id] : [] });
      if (parts.length === 2 && parts[0] === 'detector' && parts[1] === id && r.guardduty)
        return jsonDoc({ status: 'ENABLED', findingPublishingFrequency: 'FIFTEEN_MINUTES', createdAt: '2023-02-01T00:00:00.000Z', serviceRole: roleArn('AWSServiceRoleForAmazonGuardDuty') });
      throw new AwsFault(400, 'BadRequestException', 'The request is rejected because the input detectorId is not owned by the current account.');
    }
    if (service === 'access-analyzer' && parts.length === 1 && parts[0] === 'analyzer')
      return jsonDoc({
        analyzers: r.accessAnalyzer
          ? [{ arn: `arn:aws:access-analyzer:${regionName}:${acct}:analyzer/account-analyzer`, name: 'account-analyzer', type: 'ACCOUNT', status: 'ACTIVE', createdAt: '2023-02-01T00:00:00Z' }]
          : [],
      });
    if (service === 'lambda') {
      const fns = r.functions ?? [];
      const find = (name: string | undefined) => {
        const f = fns.find((x) => x.name === name || fnArn(regionName, x) === name);
        if (!f) throw new AwsFault(404, 'ResourceNotFoundException', `Function not found: ${name}`);
        return f;
      };
      if (parts.join('/') === '2015-03-31/functions') {
        const { items, next } = paginate(fns, query.Marker, Math.min(size, Number(query.MaxItems ?? 50)));
        return jsonDoc({
          Functions: items.map((f) => ({
            FunctionName: f.name,
            FunctionArn: fnArn(regionName, f),
            Runtime: f.runtime,
            Role: roleArn(f.role),
            Handler: f.runtime.startsWith('java') ? 'com.acme.Handler::handleRequest' : 'index.handler',
            CodeSize: 4_096_000,
            Timeout: 30,
            MemorySize: 512,
            LastModified: new Date(f.modified).toISOString().replace('Z', '+0000'),
            Version: '$LATEST',
            Environment: f.env ? { Variables: f.env } : undefined,
            TracingConfig: { Mode: f.tracing ?? 'PassThrough' },
            PackageType: 'Zip',
            Architectures: ['arm64'],
          })),
          NextMarker: next ?? undefined,
        });
      }
      if (parts.length === 4 && parts[0] === '2015-03-31' && parts[1] === 'functions' && parts[3] === 'policy') {
        const f = find(parts[2]);
        if (!f.policy) throw new AwsFault(404, 'ResourceNotFoundException', 'The resource you requested does not exist.');
        return jsonDoc({ Policy: JSON.stringify(f.policy), RevisionId: hexId(f.name, 32) });
      }
      if (parts.length === 4 && parts[0] === '2021-10-31' && parts[1] === 'functions' && parts[3] === 'url') {
        const f = find(parts[2]);
        if (!f.url) throw new AwsFault(404, 'ResourceNotFoundException', 'The resource you requested does not exist.');
        return jsonDoc({ FunctionUrl: `https://${hexId(f.name, 32)}.lambda-url.${regionName}.on.aws/`, FunctionArn: fnArn(regionName, f), AuthType: f.url.authType, CreationTime: iso(f.modified) });
      }
      if (parts.length === 3 && parts[0] === '2017-03-31' && parts[1] === 'tags') return jsonDoc({ Tags: find(parts[2]).tags ?? {} });
    }
    if (service === 'eks') {
      const clusters = r.eks ?? [];
      if (parts.length === 1 && parts[0] === 'clusters') return jsonDoc({ clusters: clusters.map((c) => c.name) });
      if (parts.length === 2 && parts[0] === 'clusters') {
        const c = clusters.find((x) => x.name === parts[1]);
        if (!c) throw new AwsFault(404, 'ResourceNotFoundException', `No cluster found for name: ${parts[1]}.`);
        const all = ['api', 'audit', 'authenticator', 'controllerManager', 'scheduler'];
        const enabled = c.logging ?? [];
        return jsonDoc({
          cluster: {
            name: c.name,
            arn: `arn:aws:eks:${regionName}:${acct}:cluster/${c.name}`,
            createdAt: '2023-05-01T00:00:00Z',
            version: c.version,
            endpoint: `https://${hexId(c.name, 32).toUpperCase()}.gr7.${regionName}.eks.amazonaws.com`,
            roleArn: roleArn('eks-cluster-role'),
            resourcesVpcConfig: {
              endpointPublicAccess: c.publicAccess !== false,
              endpointPrivateAccess: !!c.privateAccess,
              publicAccessCidrs: c.publicAccess === false ? [] : (c.publicCidrs ?? ['0.0.0.0/0']),
            },
            logging: {
              clusterLogging: [
                ...(enabled.length ? [{ types: enabled, enabled: true }] : []),
                ...(all.some((t) => !enabled.includes(t)) ? [{ types: all.filter((t) => !enabled.includes(t)), enabled: false }] : []),
              ],
            },
            status: 'ACTIVE',
            encryptionConfig: c.secretsEncryption ? [{ resources: ['secrets'], provider: { keyArn: `arn:aws:kms:${regionName}:${acct}:key/${hexId(`eks${c.name}`, 8)}` } }] : undefined,
            tags: c.tags ?? {},
            platformVersion: 'eks.7',
          },
        });
      }
    }
    throw new AwsFault(400, 'UnknownOperationException', `unsupported ${service} request GET ${path}`);
  }

  return {
    async call(service: string, regionName: string, req: AwsRequest, signal?: AbortSignal): Promise<CloudResponse> {
      signal?.throwIfAborted();
      const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const form = (headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
      const target = headers['x-amz-target'];
      const params = form ? Object.fromEntries(new URLSearchParams(req.body ?? '')) : {};
      const query = req.query ?? {};
      const op = form
        ? (params.Action ?? '')
        : target
          ? target.slice(target.lastIndexOf('.') + 1)
          : `${req.method ?? 'GET'} ${req.path ?? '/'}${Object.keys(query).length ? `?${Object.keys(query).join('&')}` : ''}`;
      const call = { service, region: regionName, op };
      opts.log?.push(call);
      const json = !!target;
      const failure = failureOf(opts, call);
      if (failure) return awsError(service, json, failure.status, failure.code, `injected failure for ${op}`);
      try {
        if (form) {
          switch (service) {
            case 'sts':
              if (op === 'GetCallerIdentity')
                return queryResponse('sts', op, { Arn: `arn:aws:sts::${acct}:assumed-role/OpsvornSecurityAudit/opsvorn-posture`, UserId: `AROA${hexId('opsvorn', 17).toUpperCase()}:opsvorn-posture`, Account: acct });
              break;
            case 'iam':
              if (regionName !== 'us-east-1') throw new AwsFault(400, 'InvalidClientTokenId', 'IAM requests must be signed for us-east-1');
              return iam(op, params);
            case 'ec2':
              return ec2(regionName, op, params);
            case 'rds':
              return rds(regionName, op, params);
            case 'elasticloadbalancing':
              return elb(regionName, op, params);
          }
          throw new AwsFault(400, 'InvalidAction', `unsupported ${service} action ${op}`);
        }
        if (json) return jsonService(service, regionName, op, JSON.parse(req.body || '{}') as Record<string, unknown>);
        if ((req.method ?? 'GET') !== 'GET') throw new AwsFault(405, 'MethodNotAllowed', 'the posture fake only serves reads');
        if (service === 's3') return s3(regionName, req.path ?? '/', query);
        if (service === 's3-control') {
          if (req.path !== '/v20180820/configuration/publicAccessBlock' || headers['x-amz-account-id'] !== acct) throw new AwsFault(403, 'AccessDenied', 'Access Denied');
          if (!model.accountPublicAccessBlock) throw new AwsFault(404, 'NoSuchPublicAccessBlockConfiguration', 'The public access block configuration was not found');
          return xmlDoc('PublicAccessBlockConfiguration', pabXml(model.accountPublicAccessBlock));
        }
        return restService(service, regionName, req.path ?? '/', query);
      } catch (err) {
        if (err instanceof AwsFault) return awsError(service, json, err.status, err.code, err.message);
        throw err;
      }
    },
  };
}

// ==================================================================================== Google Cloud

export interface FakeGcpProject {
  projectId: string;
  projectNumber: string;
  name: string;
  labels?: Record<string, string>;
  iamPolicy: { bindings: Array<{ role: string; members: string[]; condition?: Record<string, unknown> }>; auditConfigs?: Array<Record<string, unknown>> };
  sinks: Array<Record<string, unknown>>;
  /** Project-wide compute metadata (`enable-oslogin`, …). */
  metadata: Record<string, string>;
  networks: Array<Record<string, unknown>>;
  serviceAccounts: Array<{ email: string; displayName?: string; disabled?: boolean; keys?: Array<{ id: string; created: string; expires?: string; disabled?: boolean }> }>;
  /** Bucket resources (`projection=full`) with their IAM bindings. */
  buckets: Array<{ bucket: Record<string, unknown> & { name: string }; bindings: Array<{ role: string; members: string[] }> }>;
  firewalls: Array<Record<string, unknown>>;
  /** Instance resources; `zone` is the short zone name. */
  instances: Array<Record<string, unknown> & { name: string; zone: string }>;
  sqlInstances: Array<Record<string, unknown>>;
}

export interface FakeGcpModel {
  projects: FakeGcpProject[];
}

function httpJson(status: number, body: unknown): CloudResponse {
  return { status, headers: { 'content-type': 'application/json; charset=UTF-8' }, text: JSON.stringify(body) };
}

/** A Google Cloud HTTP transport answering from `model`. */
export function fakeGcpTransport(model: FakeGcpModel, opts: FakeOptions = {}): HttpTransport {
  const size = opts.pageSize ?? 50;
  const gErr = (code: number, status: string, message: string) => httpJson(code, { error: { code, message, status } });
  return {
    async fetch(url: string, init?: { method?: string; body?: string }, signal?: AbortSignal): Promise<CloudResponse> {
      signal?.throwIfAborted();
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const call = { service: u.hostname.split('.')[0]!, region: 'global', op: `${method} ${u.pathname}` };
      opts.log?.push(call);
      const failure = failureOf(opts, call);
      if (failure) return gErr(failure.status, failure.code, `injected failure for ${call.op}`);
      const token = u.searchParams.get('pageToken');
      const pageOf = (key: string, items: unknown[]) => {
        const { items: pageItems, next } = paginate(items, token, size);
        return httpJson(200, { [key]: pageItems, ...(next ? { nextPageToken: next } : {}) });
      };
      const path = decodeURIComponent(u.pathname);
      const m = /^\/(?:v1|v2|compute\/v1|storage\/v1)\/(?:projects\/([^/:]+))?/.exec(path);
      const bucketPath = /^\/storage\/v1\/b\/([^/]+)/.exec(path);
      const projectId = bucketPath
        ? (model.projects.find((x) => x.buckets.some((b) => b.bucket.name === bucketPath[1]))?.projectId ?? '')
        : (m?.[1] ?? u.searchParams.get('project') ?? '');
      const p = model.projects.find((x) => x.projectId === projectId);
      const host = u.hostname;
      if (!p) return gErr(403, 'PERMISSION_DENIED', `The caller does not have permission on project ${projectId || '(none)'}`);
      if (method !== 'GET' && !(host.startsWith('cloudresourcemanager') && path.endsWith(':getIamPolicy'))) return gErr(405, 'METHOD_NOT_ALLOWED', 'the posture fake only serves reads');
      const rest = path.replace(/^\/(?:v1|v2|compute\/v1|storage\/v1)\/projects\/[^/:]+/, '');
      const selfLink = (kind: string, name: string) => `https://www.googleapis.com/compute/v1/projects/${p.projectId}/${kind}/${name}`;

      if (host === 'cloudresourcemanager.googleapis.com') {
        if (rest === '')
          return httpJson(200, { projectNumber: p.projectNumber, projectId: p.projectId, lifecycleState: 'ACTIVE', name: p.name, labels: p.labels ?? {}, createTime: '2022-04-11T09:00:00.000Z', parent: { type: 'organization', id: '658204913377' } });
        if (rest === ':getIamPolicy') return httpJson(200, { version: 3, etag: 'BwYQ2c8yYVk=', bindings: p.iamPolicy.bindings, auditConfigs: p.iamPolicy.auditConfigs ?? [] });
      }
      if (host === 'logging.googleapis.com' && rest === '/sinks') return pageOf('sinks', p.sinks);
      if (host === 'iam.googleapis.com') {
        if (rest === '/serviceAccounts')
          return pageOf(
            'accounts',
            p.serviceAccounts.map((sa) => ({
              name: `projects/${p.projectId}/serviceAccounts/${sa.email}`,
              projectId: p.projectId,
              uniqueId: BigInt(`0x${hexId(sa.email, 15)}`).toString(),
              email: sa.email,
              displayName: sa.displayName,
              disabled: sa.disabled ?? false,
            })),
          );
        const km = /^\/serviceAccounts\/([^/]+)\/keys$/.exec(rest);
        if (km) {
          const sa = p.serviceAccounts.find((x) => x.email === km[1]);
          if (!sa) return gErr(404, 'NOT_FOUND', `Service account ${km[1]} does not exist.`);
          return httpJson(200, {
            keys: (sa.keys ?? []).map((k) => ({
              name: `projects/${p.projectId}/serviceAccounts/${sa.email}/keys/${k.id}`,
              validAfterTime: new Date(k.created).toISOString().replace(/\.\d{3}Z$/, 'Z'),
              validBeforeTime: k.expires ? new Date(k.expires).toISOString().replace(/\.\d{3}Z$/, 'Z') : '9999-12-31T23:59:59Z',
              keyAlgorithm: 'KEY_ALG_RSA_2048',
              keyOrigin: 'GOOGLE_PROVIDED',
              keyType: 'USER_MANAGED',
              disabled: k.disabled ?? false,
            })),
          });
        }
      }
      if (host === 'storage.googleapis.com') {
        if (path === '/storage/v1/b') return pageOf('items', p.buckets.map((b) => ({ kind: 'storage#bucket', id: b.bucket.name, projectNumber: p.projectNumber, ...b.bucket })));
        const bm = /^\/storage\/v1\/b\/([^/]+)\/iam$/.exec(path);
        const b = bm ? p.buckets.find((x) => x.bucket.name === bm[1]) : undefined;
        if (b) return httpJson(200, { kind: 'storage#policy', resourceId: `projects/_/buckets/${b.bucket.name}`, version: 1, etag: 'CAE=', bindings: b.bindings });
        if (bm) return gErr(404, 'NOT_FOUND', 'The specified bucket does not exist.');
      }
      if (host === 'compute.googleapis.com') {
        if (rest === '') return httpJson(200, { kind: 'compute#project', id: p.projectNumber, name: p.projectId, commonInstanceMetadata: { kind: 'compute#metadata', items: Object.entries(p.metadata).map(([key, value]) => ({ key, value })) } });
        if (rest === '/global/networks') return pageOf('items', p.networks.map((n) => ({ kind: 'compute#network', selfLink: selfLink('global/networks', String(n.name)), ...n })));
        if (rest === '/global/firewalls')
          return pageOf(
            'items',
            p.firewalls.map((f) => ({ kind: 'compute#firewall', selfLink: selfLink('global/firewalls', String(f.name)), direction: 'INGRESS', priority: 1000, ...f, network: selfLink('global/networks', String(f.network ?? 'default')) })),
          );
        if (rest === '/aggregated/instances') {
          const { items, next } = paginate(p.instances, token, size);
          const byZone: Record<string, unknown> = {};
          for (const i of items) {
            const scoped = (byZone[`zones/${i.zone}`] ??= { instances: [] }) as { instances: unknown[] };
            const { zone, ...body } = i;
            scoped.instances.push({ kind: 'compute#instance', ...body, zone: `https://www.googleapis.com/compute/v1/projects/${p.projectId}/zones/${zone}`, selfLink: selfLink(`zones/${zone}/instances`, i.name) });
          }
          byZone['zones/europe-west4-c'] ??= { warning: { code: 'NO_RESULTS_ON_PAGE', message: 'There are no results for scope zones/europe-west4-c on this page.' } };
          return httpJson(200, { kind: 'compute#instanceAggregatedList', items: byZone, ...(next ? { nextPageToken: next } : {}) });
        }
      }
      if (host === 'sqladmin.googleapis.com' && rest === '/instances') return pageOf('items', p.sqlInstances.map((s) => ({ kind: 'sql#instance', project: p.projectId, ...s })));
      return gErr(404, 'NOT_FOUND', `The requested URL ${u.pathname} was not found on this server.`);
    },
  };
}

// ==================================================================================== Azure

export interface FakeAzureSqlServer {
  server: Record<string, unknown> & { id: string; name: string };
  firewallRules: Array<{ name: string; start: string; end: string }>;
  auditing?: { state: 'Enabled' | 'Disabled'; retentionDays?: number } | null;
  adAdmin?: string | null;
  databases: Array<{ name: string; tde: boolean }>;
}

export interface FakeAzureModel {
  subscriptionId: string;
  displayName: string;
  tags?: Record<string, string>;
  /** ARM list payloads keyed by `Namespace/type` (e.g. `Microsoft.Storage/storageAccounts`). */
  lists: Record<string, Array<Record<string, unknown>>>;
  sqlServers: FakeAzureSqlServer[];
}

/** An Azure Resource Manager HTTP transport answering from `model`. */
export function fakeAzureTransport(model: FakeAzureModel, opts: FakeOptions = {}): HttpTransport {
  const size = opts.pageSize ?? 50;
  const armErr = (status: number, code: string, message: string) => httpJson(status, { error: { code, message } });
  return {
    async fetch(url: string, init?: { method?: string; body?: string }, signal?: AbortSignal): Promise<CloudResponse> {
      signal?.throwIfAborted();
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const path = decodeURIComponent(u.pathname);
      const call = { service: 'arm', region: 'global', op: `${method} ${path}` };
      opts.log?.push(call);
      const failure = failureOf(opts, call);
      if (failure) return armErr(failure.status, failure.code, `injected failure for ${call.op}`);
      if (u.hostname !== 'management.azure.com') return armErr(404, 'NotFound', `unknown host ${u.hostname}`);
      if (method !== 'GET') return armErr(405, 'MethodNotAllowed', 'the posture fake only serves reads');
      if (!u.searchParams.get('api-version')) return armErr(400, 'MissingApiVersionParameter', "The api-version query parameter (?api-version=) is required for all requests.");
      const sub = `/subscriptions/${model.subscriptionId}`;
      if (!path.toLowerCase().startsWith(sub.toLowerCase())) return armErr(403, 'AuthorizationFailed', `The client does not have authorization to perform action over scope '${path}'.`);
      const pageOf = (items: Array<Record<string, unknown>>) => {
        const { items: pageItems, next } = paginate(items, u.searchParams.get('$skiptoken'), size);
        const nextUrl = new URL(u.toString());
        if (next) nextUrl.searchParams.set('$skiptoken', next);
        return httpJson(200, { value: pageItems, ...(next ? { nextLink: nextUrl.toString() } : {}) });
      };
      const rest = path.slice(sub.length);
      if (rest === '' || rest === '/')
        return httpJson(200, {
          id: sub,
          authorizationSource: 'RoleBased',
          subscriptionId: model.subscriptionId,
          tenantId: '72f988bf-0000-4000-8000-2d7cd011db47',
          displayName: model.displayName,
          state: 'Enabled',
          tags: model.tags ?? {},
        });
      const lm = /^\/providers\/([^/]+\/[^/]+)$/i.exec(rest);
      if (lm) {
        if (lm[1]!.toLowerCase() === 'microsoft.sql/servers') return pageOf(model.sqlServers.map((s) => s.server));
        const key = Object.keys(model.lists).find((k) => k.toLowerCase() === lm[1]!.toLowerCase());
        return pageOf(key ? model.lists[key]! : []);
      }
      const lower = path.toLowerCase();
      for (const s of model.sqlServers) {
        const base = s.server.id.toLowerCase();
        if (!lower.startsWith(`${base}/`)) continue;
        const tail = path.slice(base.length);
        if (/^\/firewallRules$/i.test(tail))
          return pageOf(s.firewallRules.map((f) => ({ id: `${s.server.id}/firewallRules/${f.name}`, name: f.name, type: 'Microsoft.Sql/servers/firewallRules', properties: { startIpAddress: f.start, endIpAddress: f.end } })));
        if (/^\/auditingSettings\/default$/i.test(tail)) {
          if (!s.auditing) return armErr(404, 'ResourceNotFound', 'auditing settings not found');
          return httpJson(200, { id: `${s.server.id}/auditingSettings/Default`, name: 'Default', properties: { state: s.auditing.state, retentionDays: s.auditing.retentionDays ?? 0, isAzureMonitorTargetEnabled: true } });
        }
        if (/^\/administrators$/i.test(tail))
          return pageOf(
            s.adAdmin
              ? [{ id: `${s.server.id}/administrators/ActiveDirectory`, name: 'ActiveDirectory', properties: { administratorType: 'ActiveDirectory', login: s.adAdmin, sid: hexId(s.adAdmin, 32), tenantId: '72f988bf-0000-4000-8000-2d7cd011db47' } }]
              : [],
          );
        if (/^\/databases$/i.test(tail))
          return pageOf(
            [{ name: 'master', tde: true }, ...s.databases].map((d) => ({ id: `${s.server.id}/databases/${d.name}`, name: d.name, type: 'Microsoft.Sql/servers/databases', location: s.server.location, properties: { status: 'Online' } })),
          );
        const tm = /^\/databases\/([^/]+)\/transparentDataEncryption\/current$/i.exec(tail);
        const db = tm ? [{ name: 'master', tde: true }, ...s.databases].find((d) => d.name.toLowerCase() === tm[1]!.toLowerCase()) : undefined;
        if (db) return httpJson(200, { id: `${s.server.id}/databases/${db.name}/transparentDataEncryption/Current`, name: 'Current', properties: { state: db.tde ? 'Enabled' : 'Disabled' } });
      }
      return armErr(404, 'ResourceNotFound', `The Resource '${path}' was not found.`);
    },
  };
}

// ==================================================================================== Kubernetes

/** A Kubernetes source serving fixed object lists per cluster. */
export function fakeKubernetesSource(clusters: Record<string, K8sObject[]>): PostureKubernetesSource {
  return {
    async clusters() {
      return Object.keys(clusters).map((name) => ({ name }));
    },
    async objects(_ctx, cluster, signal) {
      signal?.throwIfAborted();
      const objects = clusters[cluster];
      if (!objects) throw new CloudApiError(`unknown cluster ${cluster}`, 404, 'NotFound');
      return structuredClone(objects);
    },
  };
}
