// Amazon EventBridge events → change events (deployments, infrastructure changes, AWS Health,
// CloudWatch alarm state changes) and logs. Events arrive through a Firehose delivery stream that
// is a rule target, or through an API destination posting to /aws/events.
import { awsAlarmConsoleUrl, parseArn } from '../../shared/aws';
import type { ChangeEventInput, ChangeKind } from '../intake/changes';
import { isObject, parseTimestamp } from '../intake/common';
import type { LogInput, LogStatus } from '../types';
import { type AwsBatch, batchSeen } from './batch';
import { type AwsEventDefaults, cloudTrailRecord, isCloudTrailRecord } from './cloudtrail';

export function isEventBridgeEvent(o: Record<string, unknown>): boolean {
  return typeof o['detail-type'] === 'string' && typeof o.source === 'string';
}

type AlertType = NonNullable<ChangeEventInput['alertType']>;

interface Mapped {
  change?: { kind: ChangeKind; title: string; text?: string; service?: string | null; version?: string | null; alertType: AlertType; dedupKey?: string | null; url?: string | null; author?: string | null; tags?: Record<string, string> };
  status?: LogStatus;
  message?: string;
  service?: string | null;
  host?: string | null;
  alarm?: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

const resourceName = (arn: string | null | undefined): string | null => {
  if (!arn) return null;
  const parsed = parseArn(arn);
  return parsed ? (parsed.resource.split(/[/:]/).pop() ?? null) : arn;
};

const ALERT: Record<string, AlertType> = {};
for (const s of ['COMPLETED', 'SUCCESS', 'SUCCEEDED', 'SUCCEED', 'OK', 'RESOLVED', 'CLOSED']) ALERT[s] = 'success';
for (const s of ['FAILED', 'FAILURE', 'ALARM', 'ERROR']) ALERT[s] = 'error';
for (const s of ['STOPPED', 'STOP', 'CANCELED', 'CANCELLED', 'SUPERSEDED', 'INSUFFICIENT_DATA', 'ROLLBACK', 'ABORTED']) ALERT[s] = 'warning';
const alertOf = (state: string): AlertType => ALERT[state.toUpperCase()] ?? 'info';
const statusOf = (a: AlertType): LogStatus => (a === 'error' ? 'error' : a === 'warning' ? 'warn' : 'info');

function ecsDeployment(ev: Record<string, unknown>, d: Record<string, unknown>): Mapped {
  const name = str(d.eventName) ?? 'SERVICE_DEPLOYMENT';
  const state = name.replace(/^SERVICE_DEPLOYMENT_/, '');
  const resources = Array.isArray(ev.resources) ? ev.resources.map(String) : [];
  // arn:aws:ecs:region:account:service/<cluster>/<service>
  const svcArn = resources.find((r) => r.includes(':service/')) ?? resources[0] ?? null;
  const parts = svcArn ? (parseArn(svcArn)?.resource.split('/') ?? []) : [];
  const service = parts.length >= 3 ? parts[2]! : (parts[1] ?? null);
  const cluster = parts.length >= 3 ? parts[1]! : null;
  const deploymentId = str(d.deploymentId);
  const alertType = alertOf(state);
  const reason = str(d.reason);
  return {
    change: {
      kind: 'deployment',
      title: `ECS deployment of ${service ?? 'a service'} ${state.toLowerCase().replace(/_/g, ' ')}`,
      text: [reason, cluster ? `Cluster: ${cluster}` : '', deploymentId ? `Deployment: ${deploymentId}` : ''].filter(Boolean).join('\n\n'),
      service,
      alertType,
      dedupKey: deploymentId ? `aws:ecs:${deploymentId}:${state}` : null,
      tags: cluster ? { cluster } : {},
    },
    status: statusOf(alertType),
    message: `ECS deployment ${deploymentId ?? ''} ${name}${reason ? `: ${reason}` : ''}`.replace(/\s+/g, ' ').trim(),
    service,
  };
}

function codeDeploy(d: Record<string, unknown>): Mapped {
  const app = str(d.application);
  const group = str(d.deploymentGroup);
  const state = str(d.state) ?? 'UNKNOWN';
  const id = str(d.deploymentId);
  const alertType = alertOf(state);
  return {
    change: {
      kind: 'deployment',
      title: `CodeDeploy ${app ?? ''}${group ? `/${group}` : ''} deployment ${state.toLowerCase()}`.replace(/\s+/g, ' '),
      text: id ? `Deployment: ${id}` : undefined,
      service: app,
      alertType,
      dedupKey: id ? `aws:codedeploy:${id}:${state}` : null,
      tags: group ? { deployment_group: group } : {},
    },
    status: statusOf(alertType),
    message: `CodeDeploy deployment ${id ?? ''} of ${app ?? 'an application'} ${state}`.replace(/\s+/g, ' '),
    service: app,
  };
}

function codePipeline(d: Record<string, unknown>, detailType: string): Mapped {
  const pipeline = str(d.pipeline);
  const state = str(d.state) ?? 'UNKNOWN';
  const execution = str(d['execution-id']);
  const alertType = alertOf(state);
  const message = `CodePipeline ${pipeline ?? ''}${d.stage ? ` stage ${str(d.stage)}` : ''}${d.action ? ` action ${str(d.action)}` : ''} ${state}`.replace(/\s+/g, ' ');
  if (detailType !== 'CodePipeline Pipeline Execution State Change') return { status: statusOf(alertType), message, service: pipeline };
  return {
    change: {
      kind: 'deployment',
      title: `Pipeline ${pipeline ?? ''} ${state.toLowerCase()}`.replace(/\s+/g, ' '),
      text: execution ? `Execution: ${execution}` : undefined,
      service: pipeline,
      version: str(d.version),
      alertType,
      dedupKey: execution ? `aws:codepipeline:${execution}:${state}` : null,
    },
    status: statusOf(alertType),
    message,
    service: pipeline,
  };
}

function health(d: Record<string, unknown>): Mapped {
  const service = str(d.service);
  const code = str(d.eventTypeCode) ?? 'AWS_HEALTH_EVENT';
  const category = str(d.eventTypeCategory) ?? 'issue';
  const status = str(d.statusCode) ?? 'open';
  const descriptions = Array.isArray(d.eventDescription) ? d.eventDescription : [];
  const en = descriptions.find((x) => isObject(x) && x.language === 'en_US') ?? descriptions[0];
  const description = isObject(en) ? str(en.latestDescription) : null;
  const entities = Array.isArray(d.affectedEntities) ? d.affectedEntities.flatMap((e) => (isObject(e) && str(e.entityValue) ? [str(e.entityValue)!] : [])).slice(0, 10) : [];
  const alertType: AlertType = status === 'closed' ? 'success' : category === 'issue' ? 'error' : category === 'scheduledChange' ? 'warning' : 'info';
  const arn = str(d.eventArn);
  return {
    change: {
      kind: 'alert',
      title: `AWS Health: ${code}${status === 'closed' ? ' (resolved)' : status === 'upcoming' ? ' (upcoming)' : ''}`,
      text: [description, entities.length ? `Affected: ${entities.join(', ')}` : ''].filter(Boolean).join('\n\n'),
      service: null,
      alertType,
      dedupKey: arn ? `aws:health:${arn}:${status}` : null,
      tags: { ...(service ? { aws_service: service.toLowerCase() } : {}), category },
    },
    status: statusOf(alertType),
    message: `AWS Health ${category} ${code} (${status})${description ? `: ${description.slice(0, 500)}` : ''}`,
  };
}

function alarmState(ev: Record<string, unknown>, d: Record<string, unknown>, region: string | null): Mapped {
  const name = str(d.alarmName) ?? 'alarm';
  const state = isObject(d.state) ? (str(d.state.value) ?? 'UNKNOWN') : 'UNKNOWN';
  const prev = isObject(d.previousState) ? str(d.previousState.value) : null;
  const reason = isObject(d.state) ? str(d.state.reason) : null;
  const at = isObject(d.state) ? str(d.state.timestamp) : null;
  const config = isObject(d.configuration) ? d.configuration : {};
  const arn = Array.isArray(ev.resources) ? str(ev.resources[0]) : null;
  const alertType = alertOf(state);
  return {
    change: {
      kind: 'alert',
      title: `CloudWatch alarm ${name}: ${prev ? `${prev} → ` : ''}${state}`,
      text: [str(config.description), reason].filter(Boolean).join('\n\n'),
      alertType,
      dedupKey: `aws:alarm:${arn ?? name}:${state}:${at ?? str(ev.time) ?? ''}`,
      url: region ? awsAlarmConsoleUrl(region, name) : null,
    },
    status: statusOf(alertType),
    message: `CloudWatch alarm ${name} is ${state}${reason ? `: ${reason}` : ''}`,
    alarm: true,
  };
}

function autoscaling(d: Record<string, unknown>, detailType: string): Mapped {
  const group = str(d.AutoScalingGroupName);
  const instance = str(d.EC2InstanceId);
  const failed = /Unsuccessful/.test(detailType);
  const launched = /Launch/.test(detailType);
  const what = launched ? 'launch' : /Terminate/.test(detailType) ? 'terminate' : null;
  const message = `${detailType}${group ? ` in ${group}` : ''}${instance ? `: ${instance}` : ''}${str(d.Cause) ? `. ${str(d.Cause)}` : ''}`;
  if (!what) return { message, status: 'info', host: instance };
  return {
    change: {
      kind: 'infrastructure',
      title: `Auto Scaling ${group ?? ''} ${failed ? `failed to ${what}` : launched ? 'launched' : 'terminated'} ${instance ?? 'an instance'}`.replace(/\s+/g, ' '),
      text: [str(d.Cause), str(d.StatusMessage)].filter(Boolean).join('\n\n'),
      alertType: failed ? 'error' : 'info',
      dedupKey: str(d.ActivityId) ? `aws:autoscaling:${str(d.ActivityId)}` : null,
      tags: group ? { autoscaling_group: group } : {},
    },
    status: failed ? 'error' : 'info',
    message,
    host: instance,
  };
}

function ec2State(ev: Record<string, unknown>, d: Record<string, unknown>): Mapped {
  const instance = str(d['instance-id']);
  const state = str(d.state) ?? 'unknown';
  const message = `EC2 instance ${instance ?? ''} is ${state}`.replace(/\s+/g, ' ');
  if (!['running', 'stopped', 'terminated'].includes(state)) return { message, status: 'info', host: instance };
  return {
    change: {
      kind: 'infrastructure',
      title: `EC2 instance ${instance ?? ''} ${state}`.replace(/\s+/g, ' '),
      alertType: state === 'running' ? 'success' : 'info',
      dedupKey: `aws:ec2:${instance}:${state}:${str(ev.time) ?? ''}`,
    },
    status: 'info',
    message,
    host: instance,
  };
}

function spotInterruption(d: Record<string, unknown>): Mapped {
  const instance = str(d['instance-id']);
  return {
    change: {
      kind: 'infrastructure',
      title: `Spot instance ${instance ?? ''} will be interrupted (${str(d['instance-action']) ?? 'terminate'})`.replace(/\s+/g, ' '),
      alertType: 'warning',
      dedupKey: instance ? `aws:spot:${instance}` : null,
    },
    status: 'warn',
    message: `EC2 Spot Instance Interruption Warning for ${instance ?? 'an instance'}`,
    host: instance,
  };
}

function beanstalk(d: Record<string, unknown>): Mapped {
  const env = str(d.EnvironmentName);
  const app = str(d.ApplicationName);
  const msg = str(d.Message) ?? 'Elastic Beanstalk event';
  const severity = (str(d.Severity) ?? 'INFO').toUpperCase();
  const status: LogStatus = severity === 'ERROR' || severity === 'FATAL' ? 'error' : severity === 'WARN' ? 'warn' : 'info';
  if (!/deploy|application version/i.test(msg)) return { message: msg, status, service: app };
  const failed = status === 'error' || /fail/i.test(msg);
  return {
    change: {
      kind: 'deployment',
      title: `Elastic Beanstalk ${env ?? app ?? ''}: ${msg}`.slice(0, 300),
      alertType: failed ? 'error' : /complete|success/i.test(msg) ? 'success' : 'info',
      service: app,
    },
    status,
    message: msg,
    service: app,
  };
}

function amplify(d: Record<string, unknown>): Mapped {
  const app = str(d.appId);
  const branch = str(d.branchName);
  const job = str(d.jobId);
  const state = str(d.jobStatus) ?? 'UNKNOWN';
  const alertType = alertOf(state);
  return {
    change: {
      kind: 'deployment',
      title: `Amplify ${app ?? ''}${branch ? `/${branch}` : ''} deployment ${state.toLowerCase()}`.replace(/\s+/g, ' '),
      alertType,
      service: app,
      dedupKey: app && job ? `aws:amplify:${app}:${branch}:${job}:${state}` : null,
    },
    status: statusOf(alertType),
    message: `Amplify job ${job ?? ''} on ${branch ?? 'a branch'} ${state}`.replace(/\s+/g, ' '),
    service: app,
  };
}

const RDS_SEVERE = /failure|failover|low storage|notification/i;

function mapEvent(ev: Record<string, unknown>, region: string | null): Mapped {
  const source = String(ev.source);
  const detailType = String(ev['detail-type']);
  const d = isObject(ev.detail) ? ev.detail : {};
  if (source === 'aws.ecs' && detailType === 'ECS Deployment State Change') return ecsDeployment(ev, d);
  if (source === 'aws.codedeploy' && /Deployment State-change/.test(detailType)) return codeDeploy(d);
  if (source === 'aws.codepipeline') return codePipeline(d, detailType);
  if (source === 'aws.health') return health(d);
  if (source === 'aws.cloudwatch' && detailType === 'CloudWatch Alarm State Change') return alarmState(ev, d, region);
  if (source === 'aws.autoscaling') return autoscaling(d, detailType);
  if (source === 'aws.ec2' && detailType === 'EC2 Instance State-change Notification') return ec2State(ev, d);
  if (source === 'aws.ec2' && detailType === 'EC2 Spot Instance Interruption Warning') return spotInterruption(d);
  if (source === 'aws.elasticbeanstalk') return beanstalk(d);
  if (source === 'aws.amplify' && /Deployment Status Change/.test(detailType)) return amplify(d);
  if (source === 'aws.ecs' && detailType === 'ECS Task State Change') {
    const containers = Array.isArray(d.containers) ? d.containers.filter(isObject) : [];
    const failed = containers.some((c) => typeof c.exitCode === 'number' && c.exitCode !== 0) || d.stopCode === 'TaskFailedToStart';
    const group = str(d.group);
    return {
      status: failed ? 'warn' : 'info',
      message: `ECS task ${resourceName(str(d.taskArn)) ?? ''} ${str(d.lastStatus) ?? ''}${str(d.stoppedReason) ? `: ${str(d.stoppedReason)}` : ''}`.replace(/\s+/g, ' '),
      service: group?.startsWith('service:') ? group.slice(8) : null,
    };
  }
  if (source === 'aws.rds') {
    const categories = Array.isArray(d.EventCategories) ? d.EventCategories.map(String).join(', ') : '';
    return { status: RDS_SEVERE.test(categories) ? (/failure/i.test(categories) ? 'error' : 'warn') : 'info', message: str(d.Message) ?? detailType, service: str(d.SourceIdentifier) };
  }
  if (source === 'aws.guardduty') {
    const sev = typeof d.severity === 'number' ? d.severity : 0;
    return { status: sev >= 7 ? 'error' : sev >= 4 ? 'warn' : 'info', message: str(d.title) ?? detailType };
  }
  if (source === 'aws.securityhub') return { status: 'warn', message: detailType };
  const message = str(d.message) ?? str(d.Message) ?? str(d.description) ?? detailType;
  const level = str(d.level) ?? str(d.severity) ?? str(d.status);
  const status: LogStatus = level && /^(error|err|fatal|critical|failed|failure)$/i.test(level) ? 'error' : level && /^warn(ing)?$/i.test(level) ? 'warn' : 'info';
  return { message, status };
}

/** "aws.ecs" → "ecs"; custom sources stay as they are. */
export const eventSourceName = (source: string): string => (source.startsWith('aws.') ? source.slice(4) : source);

/** Decodes one EventBridge event into the batch. */
export function decodeEventBridge(ev: Record<string, unknown>, defaults: AwsEventDefaults, b: AwsBatch): void {
  const region = str(ev.region) ?? defaults.region ?? null;
  const account = str(ev.account) ?? defaults.account ?? null;
  const timestamp = parseTimestamp(ev.time) ?? Date.now();
  const detailType = String(ev['detail-type']);
  const detail = isObject(ev.detail) ? ev.detail : {};
  if (/via CloudTrail$/.test(detailType) && isCloudTrailRecord(detail)) {
    const r = cloudTrailRecord(detail, { ...defaults, region, account }, timestamp);
    b.logs.push(r.log);
    batchSeen(b, account, 'logs', 1, { region });
    if (r.change) {
      b.changes.push(r.change);
      batchSeen(b, account, 'events', 1, { region });
    }
    return;
  }
  const source = String(ev.source);
  const short = eventSourceName(source);
  const m = mapEvent(ev, region);
  const tags: Record<string, string> = { ...(defaults.tags ?? {}), event_source: source };
  if (region) tags.region = region;
  if (account && /^\d{12}$/.test(account)) tags.aws_account = account;
  const { detail: _detail, ...envelope } = ev;
  b.logs.push({
    timestamp,
    status: m.status ?? 'info',
    message: m.message ?? detailType,
    service: defaults.service ?? m.service ?? short,
    source: 'eventbridge',
    env: defaults.env ?? null,
    host: m.host ?? null,
    attributes: { aws: { eventbridge: envelope }, detail },
    tags,
  });
  batchSeen(b, account, 'logs', 1, { region });
  if (m.alarm) batchSeen(b, account, 'alarms', 1, { region });
  if (m.change) {
    const c = m.change;
    b.changes.push({
      timestamp,
      kind: c.kind,
      title: c.title.slice(0, 300),
      text: c.text || undefined,
      service: defaults.service ?? c.service ?? null,
      env: defaults.env ?? null,
      version: c.version ?? null,
      tags: { ...tags, ...(c.tags ?? {}) },
      source: 'aws',
      url: c.url ?? null,
      author: c.author ?? null,
      alertType: c.alertType,
      dedupKey: c.dedupKey ?? (str(ev.id) ? `aws:event:${str(ev.id)}` : null),
    });
    batchSeen(b, account, 'events', 1, { region });
  }
}
