// `POST /gcp/events`: Pub/Sub notifications from Google Cloud services. Cloud Deploy rollouts
// (topic clouddeploy-operations; attribute-only messages) become `deployment` change events and
// finished Cloud Build builds (topic cloud-builds; the Build resource as data) `custom` change
// events; every notification is also kept as a log. Cloud Monitoring incidents published to a
// Pub/Sub notification channel become `alert` change events; LogEntries are mapped as on
// /gcp/logs; anything else is a log with source `gcp`.
import type { ChangeEventInput } from '../intake/changes';
import { parseTimestamp } from '../intake/common';
import type { LogInput, LogStatus } from '../types';
import { clipText, noteError, num, type Obj, objectOf, str } from '../azure/util';
import { gcpIncidentSeverity, incidentOf } from './alerts';
import { addEntry, countKind, type GcpBatch, imageVersion, isLogEntry, newGcpBatch } from './logentry';
import { dataValues, entriesOf, MAX_GCP_RECORDS, messageAttr, type PubSubMessage, type PushBody, textLog } from './pubsub';

const pubsubInfo = (m: PubSubMessage) => ({ messageId: m.messageId, subscription: m.subscription, attributes: m.attributes });

const full = (batch: GcpBatch) => batch.logs.records.length + batch.logs.invalid >= MAX_GCP_RECORDS;

function pushLog(batch: GcpBatch, kind: string, log: LogInput): void {
  batch.logs.records.push(log);
  countKind(batch, kind);
}

// ------------------------------------------------------------------------- Cloud Deploy

const DEPLOY_PATH = /projects\/([^/]+)\/locations\/([^/]+)\/deliveryPipelines\/([^/]+)(?:\/releases\/([^/]+)(?:\/rollouts\/([^/]+)(?:\/jobRuns\/([^/]+))?)?)?/;
const DEPLOY_ACTIONS = new Set(['Create', 'Update', 'Delete', 'Start', 'Succeed', 'Failure', 'Terminated', 'Cancelled', 'Required', 'Approved', 'Rejected', 'Advanced']);
const ROLLOUT_RESULTS: Record<string, { alertType: ChangeEventInput['alertType']; verb: string }> = {
  Succeed: { alertType: 'success', verb: 'Deployed' },
  Failure: { alertType: 'error', verb: 'Failed to deploy' },
  Cancelled: { alertType: 'warning', verb: 'Cancelled deploying' },
};

/** Cloud Deploy notifications carry everything in attributes (Action, Resource, ResourceType…). */
export function isCloudDeploy(m: PubSubMessage): boolean {
  const action = messageAttr(m, 'Action');
  if (!action || !DEPLOY_ACTIONS.has(action)) return false;
  return !!(messageAttr(m, 'DeliveryPipelineId') || DEPLOY_PATH.test(messageAttr(m, 'Resource') ?? messageAttr(m, 'Rollout') ?? ''));
}

export interface DeployRef {
  action: string;
  resourceType: string | null;
  resource: string | null;
  project: string | null;
  location: string | null;
  pipeline: string | null;
  release: string | null;
  rollout: string | null;
  jobRun: string | null;
  target: string | null;
  phase: string | null;
}

export function deployRef(m: PubSubMessage): DeployRef {
  const a = (name: string) => messageAttr(m, name);
  const resource = a('Resource') ?? a('Rollout');
  const p = DEPLOY_PATH.exec(resource ?? '') ?? DEPLOY_PATH.exec(a('Rollout') ?? '');
  const rollout = p?.[5] ?? a('RolloutId');
  let resourceType = a('ResourceType');
  if (!resourceType && p) resourceType = p[6] ? 'JobRun' : p[5] ? 'Rollout' : p[4] ? 'Release' : 'DeliveryPipeline';
  return {
    action: a('Action')!,
    resourceType,
    resource,
    project: a('ProjectNumber') ?? p?.[1] ?? null,
    location: a('Location') ?? p?.[2] ?? null,
    pipeline: a('DeliveryPipelineId') ?? p?.[3] ?? null,
    // Prefer the release from the resource path: sample "Advanced" messages repeat the rollout id
    // in ReleaseId.
    release: p?.[4] ?? a('ReleaseId'),
    rollout,
    jobRun: p?.[6] ?? a('JobRunId'),
    // Rollout ids default to "<release>-to-<target>-<4 digits>".
    target: a('TargetId') ?? (rollout ? (/-to-(.+)-\d{4}$/.exec(rollout)?.[1] ?? null) : null),
    phase: a('PhaseId'),
  };
}

function deployUrl(r: DeployRef): string | null {
  if (!r.location || !r.pipeline) return null;
  const q = r.project ? `?project=${encodeURIComponent(r.project)}` : '';
  let path = `https://console.cloud.google.com/deploy/delivery-pipelines/${encodeURIComponent(r.location)}/${encodeURIComponent(r.pipeline)}`;
  if (r.release) path += `/releases/${encodeURIComponent(r.release)}`;
  if (r.release && r.rollout) path += `/rollouts/${encodeURIComponent(r.rollout)}`;
  return path + q;
}

function deployStatus(action: string): LogStatus {
  if (action === 'Failure') return 'error';
  if (action === 'Cancelled' || action === 'Terminated' || action === 'Rejected') return 'warn';
  return 'info';
}

function cloudDeploy(batch: GcpBatch, m: PubSubMessage, now: number): void {
  const r = deployRef(m);
  const timestamp = m.publishTime ?? now;
  const what = r.resourceType ?? 'resource';
  const name = r.jobRun ?? r.rollout ?? r.release ?? r.pipeline ?? r.resource ?? '?';
  const tags: Record<string, string> = { event_source: 'clouddeploy', action: r.action, resource_type: what };
  if (r.pipeline) tags.delivery_pipeline = r.pipeline;
  if (r.release) tags.release = r.release;
  if (r.rollout) tags.rollout = r.rollout;
  if (r.target) tags.target = r.target;
  if (r.phase) tags.phase = r.phase;
  if (r.location) tags.location = r.location;
  if (r.project) tags.project_number = r.project;
  if (r.release) tags.version = r.release;
  const url = deployUrl(r);
  pushLog(batch, 'clouddeploy', {
    timestamp,
    status: deployStatus(r.action),
    message: `Cloud Deploy ${what} ${name}: ${r.action}${r.target && r.resourceType !== 'Target' ? ` (target ${r.target})` : ''}${r.phase && r.action === 'Advanced' ? ` to phase ${r.phase}` : ''}`,
    service: r.pipeline,
    env: r.target,
    source: 'gcp',
    attributes: { gcp: { clouddeploy: { ...r, url }, pubsub: pubsubInfo(m) } },
    tags,
  });
  const result = ROLLOUT_RESULTS[r.action];
  if (r.resourceType === 'Rollout' && result) {
    const label = [r.pipeline, r.release].filter(Boolean).join(' ') || name;
    batch.changes.push({
      timestamp,
      kind: 'deployment',
      title: `${result.verb} ${label}${r.target ? ` to ${r.target}` : ''}`,
      text: [
        `Cloud Deploy rollout \`${r.rollout ?? name}\`: **${r.action}**`,
        r.pipeline ? `Delivery pipeline: ${r.pipeline}` : null,
        r.release ? `Release: ${r.release}` : null,
        r.target ? `Target: ${r.target}` : null,
        r.location ? `Location: ${r.location}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      service: r.pipeline,
      env: r.target,
      version: r.release,
      tags: Object.fromEntries(Object.entries(tags).filter(([k]) => k !== 'version' && k !== 'action')),
      source: 'gcp',
      url,
      alertType: result.alertType,
      dedupKey: `clouddeploy:${r.resource ?? `${r.pipeline}/${r.release}/${r.rollout}`}:${r.action}`,
    });
  }
}

// ------------------------------------------------------------------------- Cloud Build

const BUILD_DONE: Record<string, { status: LogStatus; alertType: ChangeEventInput['alertType']; words: string }> = {
  SUCCESS: { status: 'info', alertType: 'success', words: 'succeeded' },
  FAILURE: { status: 'error', alertType: 'error', words: 'failed' },
  INTERNAL_ERROR: { status: 'error', alertType: 'error', words: 'failed (internal error)' },
  TIMEOUT: { status: 'error', alertType: 'error', words: 'timed out' },
  CANCELLED: { status: 'warn', alertType: 'warning', words: 'was cancelled' },
  EXPIRED: { status: 'warn', alertType: 'warning', words: 'expired in the queue' },
};

/** A Build resource from the cloud-builds topic. */
export function isCloudBuild(m: PubSubMessage, o: Obj | null): o is Obj {
  if (!o || !str(o.id) || !str(o.status)) return false;
  return !!messageAttr(m, 'buildId') || Array.isArray(o.steps) || !!str(o.logUrl) || /\/builds\//.test(str(o.name) ?? '');
}

function cloudBuild(batch: GcpBatch, m: PubSubMessage, b: Obj, now: number): void {
  const id = str(b.id)!;
  const status = (str(b.status) ?? messageAttr(m, 'status') ?? 'STATUS_UNKNOWN').toUpperCase();
  const subs: Record<string, string> = {};
  for (const [k, v] of Object.entries(objectOf(b.substitutions) ?? {})) {
    const s = str(v);
    if (s !== null) subs[k] = s;
  }
  const trigger = subs.TRIGGER_NAME ?? null;
  const repo = subs.REPO_FULL_NAME ?? subs.REPO_NAME ?? null;
  const branch = subs.BRANCH_NAME ?? subs.TAG_NAME ?? subs.REF_NAME ?? null;
  const commit = subs.COMMIT_SHA ?? null;
  const shortSha = subs.SHORT_SHA ?? (commit ? commit.slice(0, 7) : null);
  const service = subs._SERVICE_NAME ?? subs.REPO_NAME ?? trigger;
  const project = str(b.projectId);
  const start = parseTimestamp(b.startTime);
  const finish = parseTimestamp(b.finishTime);
  const duration = spanMs({ startTime: b.startTime, endTime: b.finishTime });
  const results = objectOf(b.results);
  const images = [
    ...(Array.isArray(results?.images) ? results.images.map((i) => str(objectOf(i)?.name)) : []),
    ...(Array.isArray(b.images) ? b.images.map(str) : []),
  ].filter((s, i, all): s is string => !!s && all.indexOf(s) === i);
  const failure = objectOf(b.failureInfo);
  const failureDetail = str(failure?.detail) ?? str(b.statusDetail);
  const steps = (Array.isArray(b.steps) ? b.steps : [])
    .map((s) => objectOf(s))
    .filter((s): s is Obj => !!s)
    .slice(0, 50)
    .map((s) => ({ id: str(s.id), name: str(s.name), status: str(s.status), durationMs: spanMs(objectOf(s.timing)) }));
  const done = BUILD_DONE[status];
  const label = trigger ?? (repo ? `${repo}${branch ? `@${branch}` : ''}` : `build ${id.slice(0, 8)}`);
  const url = str(b.logUrl);

  const tags: Record<string, string> = { event_source: 'cloudbuild', build_id: id, build_status: status.toLowerCase() };
  if (trigger) tags.trigger = trigger;
  if (repo) tags.repo = repo;
  if (branch) tags.branch = branch;
  if (commit) tags.commit = commit;
  if (project) tags.project_id = project;
  if (shortSha) tags.version = shortSha;

  const timestamp = finish ?? start ?? parseTimestamp(b.createTime) ?? m.publishTime ?? now;
  pushLog(batch, 'cloudbuild', {
    timestamp,
    status: done?.status ?? 'info',
    message: `Cloud Build ${label} ${done ? done.words : status.toLowerCase()}${failureDetail && status !== 'SUCCESS' ? `: ${clipText(failureDetail, 500)}` : ''}`,
    service,
    source: 'gcp',
    attributes: {
      gcp: {
        cloudbuild: {
          id,
          status,
          name: str(b.name),
          trigger,
          triggerId: str(b.buildTriggerId),
          logUrl: url,
          createTime: str(b.createTime),
          startTime: str(b.startTime),
          finishTime: str(b.finishTime),
          durationMs: duration,
          images,
          failureInfo: failure,
          statusDetail: str(b.statusDetail),
          substitutions: subs,
          steps,
        },
        pubsub: pubsubInfo(m),
      },
      ...(duration !== null ? { duration } : {}),
    },
    tags,
  });

  if (done) {
    const text = [
      `Cloud Build \`${id}\` **${status}**${duration !== null ? ` after ${fmtDuration(duration)}` : ''}`,
      trigger ? `Trigger: ${trigger}` : null,
      repo ? `Repository: ${repo}${branch ? ` (${branch})` : ''}` : null,
      commit ? `Commit: ${commit}` : null,
      failureDetail && status !== 'SUCCESS' ? `\n${clipText(failureDetail, 2_000)}` : null,
      images.length ? `\nImages:\n${images.slice(0, 10).map((i) => `- ${i}`).join('\n')}` : null,
    ].filter(Boolean);
    batch.changes.push({
      timestamp,
      kind: 'custom',
      title: `Cloud Build ${label} ${done.words}${shortSha ? ` (${shortSha})` : ''}`,
      text: text.join('\n'),
      service,
      version: shortSha ?? imageVersion(images[0] ?? null),
      tags: Object.fromEntries(Object.entries(tags).filter(([k]) => k !== 'version')),
      source: 'gcp',
      url,
      alertType: done.alertType,
      dedupKey: `cloudbuild:${id}`,
    });
  }
}

function spanMs(t: Obj | null): number | null {
  const a = parseTimestamp(t?.startTime);
  const z = parseTimestamp(t?.endTime);
  return a !== null && z !== null && z >= a ? z - a : null;
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ------------------------------------------------------------------------- Monitoring incidents

const INCIDENT_STATUS: Record<string, LogStatus> = { critical: 'critical', high: 'error', warning: 'warn', info: 'info' };

/** An incident (notification version 1.2) → a log record and an alert change event. Test notifications log only. */
function monitoringIncident(batch: GcpBatch, m: PubSubMessage, incident: Obj, now: number, test: boolean): void {
  const state = (str(incident.state) ?? 'open').toLowerCase();
  const severity = gcpIncidentSeverity(incident);
  const policy = str(incident.policy_name) ?? 'Cloud Monitoring incident';
  const summary = str(incident.summary);
  const url = str(incident.url);
  const id = str(incident.incident_id);
  const resource = objectOf(incident.resource);
  const resourceLabels = objectOf(resource?.labels);
  const closed = state === 'closed';
  const startedAt = num(incident.started_at);
  const endedAt = num(incident.ended_at);
  const at = closed ? endedAt : startedAt;
  const timestamp = at && at > 0 ? at * 1000 : (m.publishTime ?? now);
  const tags: Record<string, string> = { event_source: 'monitoring', incident_state: state, severity };
  const project = str(incident.scoping_project_id) ?? str(resourceLabels?.project_id);
  if (project) tags.project_id = project;
  if (str(resource?.type)) tags.resource_type = str(resource?.type)!;
  if (test) tags.test = 'true';
  pushLog(batch, 'monitoring', {
    timestamp,
    status: test || closed ? 'info' : (INCIDENT_STATUS[severity] ?? 'error'),
    message: `${test ? 'Test notification' : closed ? 'Resolved' : 'Incident opened'}: ${policy}${summary ? ` — ${summary}` : ''}`,
    source: 'gcp',
    attributes: { gcp: { incident, pubsub: pubsubInfo(m) } },
    tags,
  });
  if (test) return;
  batch.changes.push({
    timestamp,
    kind: 'alert',
    title: `${closed ? 'Resolved' : 'Triggered'}: ${policy}`,
    text: [summary, str(incident.condition_name) ? `Condition: ${str(incident.condition_name)}` : null, str(incident.observed_value) ? `Observed value: ${str(incident.observed_value)}` : null]
      .filter(Boolean)
      .join('\n'),
    tags,
    source: 'gcp',
    url,
    alertType: closed ? 'success' : severity === 'warning' || severity === 'info' ? 'warning' : 'error',
    dedupKey: id ? `monitoring:${id}:${state}` : null,
  });
}

// ------------------------------------------------------------------------- dispatch

function attributeOnly(batch: GcpBatch, m: PubSubMessage, now: number): void {
  pushLog(batch, 'pubsub', {
    timestamp: m.publishTime ?? now,
    status: 'info',
    message: `Pub/Sub message${m.messageId ? ` ${m.messageId}` : ''}: ${Object.entries(m.attributes)
      .slice(0, 10)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
    source: 'gcp',
    attributes: { gcp: { pubsub: pubsubInfo(m) } },
    tags: { event_source: 'pubsub' },
  });
}

function oneEvent(batch: GcpBatch, m: PubSubMessage, now: number): void {
  if (isCloudDeploy(m)) return cloudDeploy(batch, m, now);
  if (m.data === null) {
    if (Object.keys(m.attributes).length) return attributeOnly(batch, m, now);
    batch.logs.invalid++;
    noteError(batch.logs.errors, 'Message without data or attributes (turn on "write metadata" for unwrapped subscriptions)');
    return;
  }
  const values = dataValues(m.data);
  if (!values) return textLog(batch, m, m.data, now);
  for (const v of values) {
    if (full(batch)) {
      batch.logs.invalid++;
      noteError(batch.logs.errors, `More than ${MAX_GCP_RECORDS} records in one request`);
      return;
    }
    const o = objectOf(v);
    const test = str(o?.version)?.toLowerCase() === 'test';
    if (isCloudBuild(m, o)) {
      cloudBuild(batch, m, o, now);
      continue;
    }
    const incident = incidentOf(o);
    if (incident) {
      monitoringIncident(batch, m, incident, now, test);
      continue;
    }
    const entries = o && isLogEntry(o) ? [o] : entriesOf(v);
    const fallbackTime = m.publishTime;
    for (const entry of entries) {
      if (full(batch)) {
        batch.logs.invalid++;
        noteError(batch.logs.errors, `More than ${MAX_GCP_RECORDS} records in one request`);
        return;
      }
      addEntry(batch, entry, { now, fallbackTime });
    }
  }
}

/** Converts a push request to /gcp/events. */
export function gcpEventsBatch(push: PushBody, now = Date.now()): GcpBatch {
  const batch = newGcpBatch();
  batch.logs.invalid += push.invalid;
  batch.logs.errors.push(...push.errors);
  for (const m of push.messages) {
    if (full(batch)) {
      batch.logs.invalid++;
      noteError(batch.logs.errors, `More than ${MAX_GCP_RECORDS} records in one request`);
      continue;
    }
    oneEvent(batch, m, now);
  }
  return batch;
}

