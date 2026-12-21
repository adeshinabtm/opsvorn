// CloudTrail records (from a trail's CloudWatch Logs group, EventBridge "AWS API Call via
// CloudTrail" events, or {"Records":[…]} files) → a log for every record, and a change event for
// successful management write calls made by people and pipelines.
import { awsCloudTrailConsoleUrl, AWS_CLOUDTRAIL_NOISY_WRITES } from '../../shared/aws';
import type { ChangeEventInput, ChangeKind } from '../intake/changes';
import { isObject, parseTimestamp } from '../intake/common';
import type { LogInput } from '../types';

export interface AwsEventDefaults {
  service?: string | null;
  env?: string | null;
  account?: string | null;
  region?: string | null;
  tags?: Record<string, string>;
}

export function isCloudTrailRecord(o: Record<string, unknown>): boolean {
  return typeof o.eventVersion === 'string' && typeof o.eventSource === 'string' && typeof o.eventName === 'string';
}

const READ_PREFIX = /^(Get|List|Describe|Head|Lookup|Search|Check|Validate|Test|Preview|Scan|Query|Select|Estimate|Simulate|Download|View|Batch(Get|Describe)|Can|Is|Verify|Decrypt|Encrypt|Generate|ReEncrypt|Sign)/;

const NOISY_WRITES: ReadonlySet<string> = new Set(AWS_CLOUDTRAIL_NOISY_WRITES);

const INFRA_VERBS = /^(Create|Run|Terminate|Delete|Launch|Start|Stop|Reboot|Register|Deregister|Attach|Detach|Allocate|Release|Associate|Disassociate|Import|Restore|Copy|Provision|Deprovision|Purchase)/;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** "ec2.amazonaws.com" → "ec2". */
export function shortEventSource(source: string): string {
  return source.replace(/\.amazonaws\.com(\.cn)?$/, '');
}

/** The person or service that made the call. */
export function cloudTrailAuthor(rec: Record<string, unknown>): string {
  const id = isObject(rec.userIdentity) ? rec.userIdentity : {};
  const type = str(id.type);
  const arn = str(id.arn);
  if (type === 'Root') return 'root';
  if (type === 'IAMUser') return str(id.userName) ?? arn ?? 'IAM user';
  if (type === 'AssumedRole' && arn) {
    // arn:aws:sts::123456789012:assumed-role/RoleName/session-name
    const parts = arn.split('/');
    return parts.length >= 3 ? parts.slice(2).join('/') : (parts[1] ?? arn);
  }
  if (type === 'AWSService') return str(id.invokedBy) ?? 'AWS service';
  if (type === 'FederatedUser' && arn) return arn.split('/').pop() ?? arn;
  if (type === 'AWSAccount') return str(id.accountId) ?? 'AWS account';
  if (type === 'IdentityCenterUser') {
    const onBehalf = isObject(id.onBehalfOf) ? id.onBehalfOf : {};
    return str(id.userName) ?? str(onBehalf.userId) ?? 'Identity Center user';
  }
  return str(id.userName) ?? arn ?? str(id.principalId) ?? str(id.invokedBy) ?? 'unknown';
}

const RESOURCE_KEYS = [
  'functionName',
  'service',
  'cluster',
  'stackName',
  'bucketName',
  'tableName',
  'dBInstanceIdentifier',
  'dBClusterIdentifier',
  'loadBalancerName',
  'loadBalancerArn',
  'targetGroupArn',
  'autoScalingGroupName',
  'roleName',
  'userName',
  'policyArn',
  'groupName',
  'groupId',
  'topicArn',
  'queueUrl',
  'repositoryName',
  'ruleName',
  'alarmName',
  'logGroupName',
  'secretId',
  'keyId',
  'name',
  'instanceId',
];

const lastPart = (v: string) => (v.startsWith('arn:') ? v.split(/[:/]/).pop() || v : v.startsWith('https://') ? v.split('/').pop() || v : v);

/** Identifiers of the resources a call touched (at most five). */
export function cloudTrailResources(rec: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    const s = str(v);
    if (s && out.length < 5 && !out.includes(lastPart(s))) out.push(lastPart(s));
  };
  const req = isObject(rec.requestParameters) ? rec.requestParameters : {};
  const res = isObject(rec.responseElements) ? rec.responseElements : {};
  for (const k of RESOURCE_KEYS) {
    if (req[k] !== undefined) {
      add(req[k]);
      break;
    }
  }
  for (const set of [req.instancesSet, res.instancesSet]) {
    const items = isObject(set) && Array.isArray(set.items) ? set.items : [];
    for (const item of items) if (isObject(item)) add(item.instanceId);
  }
  if (Array.isArray(rec.resources)) for (const r of rec.resources) if (isObject(r)) add(r.ARN ?? r.arn);
  return out;
}

/** True for calls that change something (management writes that succeeded, made by a principal). */
export function isCloudTrailChange(rec: Record<string, unknown>): boolean {
  const name = String(rec.eventName);
  if (rec.errorCode !== undefined && rec.errorCode !== null) return false;
  if (rec.managementEvent === false) return false;
  if (rec.readOnly === true || (rec.readOnly === undefined && READ_PREFIX.test(name))) return false;
  const type = str(rec.eventType);
  if (type && type !== 'AwsApiCall' && type !== 'AwsConsoleAction') return false;
  if (NOISY_WRITES.has(name)) return false;
  const id = isObject(rec.userIdentity) ? rec.userIdentity : {};
  return id.type !== 'AWSService';
}

function changeKind(source: string, name: string, req: Record<string, unknown>): ChangeKind {
  if (source === 'lambda' && /^(UpdateFunctionCode|PublishVersion|UpdateAlias)/.test(name)) return 'deployment';
  if (source === 'ecs' && /^UpdateService/.test(name) && (req.taskDefinition !== undefined || req.forceNewDeployment === true)) return 'deployment';
  if (source === 'codedeploy' && name === 'CreateDeployment') return 'deployment';
  if (source === 'elasticbeanstalk' && name === 'UpdateEnvironment' && req.versionLabel !== undefined) return 'deployment';
  if (source === 'apprunner' && name === 'StartDeployment') return 'deployment';
  if (source === 'amplify' && (name === 'StartJob' || name === 'StartDeployment')) return 'deployment';
  return INFRA_VERBS.test(name) ? 'infrastructure' : 'config';
}

/** The service a change belongs to, when the call names one (a Lambda function, an ECS service). */
function changeService(source: string, req: Record<string, unknown>): string | null {
  if (source === 'lambda') return str(req.functionName) ? lastPart(str(req.functionName)!) : null;
  if (source === 'ecs') return str(req.service) ? lastPart(str(req.service)!) : null;
  if (source === 'apprunner') return str(req.serviceArn) ? (str(req.serviceArn)!.split('/')[1] ?? null) : null;
  return null;
}

const clipJson = (v: unknown, max: number): string => {
  let s: string;
  try {
    s = JSON.stringify(v, null, 2);
  } catch {
    return '';
  }
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
};

export interface CloudTrailResult {
  log: LogInput;
  change: ChangeEventInput | null;
}

export function cloudTrailRecord(rec: Record<string, unknown>, defaults: AwsEventDefaults = {}, fallbackTs = Date.now()): CloudTrailResult {
  const name = String(rec.eventName);
  const source = shortEventSource(String(rec.eventSource));
  const region = str(rec.awsRegion) ?? defaults.region ?? null;
  const account = str(rec.recipientAccountId) ?? (isObject(rec.userIdentity) ? str(rec.userIdentity.accountId) : null) ?? defaults.account ?? null;
  const author = cloudTrailAuthor(rec);
  const resources = cloudTrailResources(rec);
  const timestamp = parseTimestamp(rec.eventTime) ?? fallbackTs;
  const errorCode = str(rec.errorCode);
  const tags: Record<string, string> = { ...(defaults.tags ?? {}) };
  if (region) tags.region = region;
  if (account) tags.aws_account = account;
  const subject = `${name}${resources.length ? ` ${resources.join(', ')}` : ''}`;
  const log: LogInput = {
    timestamp,
    status: errorCode ? 'error' : 'info',
    message: `${source}:${subject} by ${author}${errorCode ? ` failed: ${errorCode}${str(rec.errorMessage) ? ` (${str(rec.errorMessage)})` : ''}` : ''}`,
    service: defaults.service ?? 'cloudtrail',
    source: 'cloudtrail',
    env: defaults.env ?? null,
    attributes: { ...rec },
    tags,
  };
  if (!isCloudTrailChange(rec)) return { log, change: null };
  const req = isObject(rec.requestParameters) ? rec.requestParameters : {};
  const eventId = str(rec.eventID);
  const identity = isObject(rec.userIdentity) ? rec.userIdentity : {};
  const lines = [
    `**${source}:${name}** by ${str(identity.arn) ? `\`${str(identity.arn)}\`` : author}${str(rec.sourceIPAddress) ? ` from ${str(rec.sourceIPAddress)}` : ''}`,
    [region ? `Region: ${region}` : '', account ? `Account: ${account}` : ''].filter(Boolean).join(' · '),
    resources.length ? `Resources: ${resources.join(', ')}` : '',
    Object.keys(req).length ? `\`\`\`json\n${clipJson(req, 1500)}\n\`\`\`` : '',
  ].filter(Boolean);
  const change: ChangeEventInput = {
    timestamp,
    kind: changeKind(source, name, req),
    title: `${source}:${subject} by ${author}`.slice(0, 300),
    text: lines.join('\n\n'),
    service: changeService(source, req) ?? defaults.service ?? null,
    env: defaults.env ?? null,
    tags: { ...tags, event_source: source, event_name: name },
    source: 'aws',
    url: region && eventId ? awsCloudTrailConsoleUrl(region, eventId) : null,
    author,
    alertType: 'info',
    dedupKey: eventId ? `aws:cloudtrail:${eventId}` : null,
  };
  return { log, change };
}
