// Workflow automation model shared by the server (engine, API validation) and the web builder:
// triggers, the step tree, the action catalog with typed input fields, connection kinds and
// validation. No Node-only imports.
import { expressionError, expressionRefs, parseExpression, templateError, templateRefs } from './workflow-expr';

// ------------------------------------------------------------------ triggers

export const WORKFLOW_TRIGGER_TYPES = ['manual', 'alert', 'incident', 'monitor', 'schedule', 'webhook'] as const;
export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

export const ALERT_TRIGGER_EVENTS = ['created', 'acknowledged', 'resolved'] as const;
export const INCIDENT_TRIGGER_EVENTS = ['declared', 'updated', 'resolved'] as const;
/** States a monitor can change to that start a workflow. */
export const MONITOR_TRIGGER_STATES = ['down', 'degraded', 'up'] as const;
export const ALERT_SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;
export const INCIDENT_SEVERITY_LEVELS = ['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4', 'SEV-5'] as const;

export const INPUT_FIELD_TYPES = ['string', 'text', 'number', 'boolean', 'select', 'service', 'monitor', 'user'] as const;
export type InputFieldType = (typeof INPUT_FIELD_TYPES)[number];

/** A field of the form shown when a workflow is run by hand (and on runbook pages). */
export interface InputField {
  key: string;
  label: string;
  type: InputFieldType;
  required?: boolean;
  default?: string | number | boolean | null;
  /** Choices of a select field. */
  options?: string[];
  help?: string;
}

export interface WorkflowTrigger {
  type: WorkflowTriggerType;
  /** Typed form for manual runs (any trigger type can also be run by hand). */
  inputs?: InputField[];
  /** alert: created | acknowledged | resolved; incident: declared | updated | resolved. */
  events?: string[];
  /** alert and incident filters; an empty list matches everything. */
  serviceIds?: string[];
  /** alert: critical..info; incident: SEV-1..SEV-5. */
  severities?: string[];
  /** alert: the alert source (monitor, api, pagerduty, email, …). */
  sources?: string[];
  /** alert: any of these tags on the alert's monitor; monitor: any of these tags on the monitor. */
  monitorTags?: string[];
  /** monitor: limit to these monitors. */
  monitorIds?: string[];
  /** monitor: the state changed to. */
  states?: string[];
  /** schedule: a five-field cron expression. */
  cron?: string;
  /** schedule: IANA time zone of the cron expression (default UTC). */
  timezone?: string;
  /** Extra condition on the trigger payload, e.g. `trigger.alert.summary | contains('5xx')`. */
  condition?: string;
}

// ------------------------------------------------------------------ steps

export const STEP_KINDS = ['action', 'if', 'switch', 'foreach', 'parallel', 'wait', 'approval', 'script', 'stop'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export interface RetryPolicy {
  /** Extra attempts after the first one fails (0-10). */
  attempts: number;
  /** Delay before the first retry, in seconds (fractions allowed). */
  backoffSec: number;
  /** Multiplier applied to the delay on every retry (default 2). */
  factor?: number;
}

/** fail: the run fails. continue: record the error and go on. branch: run `errorSteps`, then go on. */
export type OnError = 'fail' | 'continue' | 'branch';

interface StepBase {
  /** Unique within the workflow; referenced as `steps.<id>.output`. */
  id: string;
  name?: string;
  disabled?: boolean;
  /** Seconds; for approvals the time to wait for a decision. */
  timeoutSec?: number;
  retry?: RetryPolicy;
  onError?: OnError;
  errorSteps?: WorkflowStep[];
}

export interface ActionStep extends StepBase {
  kind: 'action';
  action: string;
  connectionId?: string | null;
  inputs: Record<string, unknown>;
}
export interface IfStep extends StepBase {
  kind: 'if';
  condition: string;
  then: WorkflowStep[];
  else: WorkflowStep[];
}
export interface SwitchCase {
  value: string;
  label?: string;
  steps: WorkflowStep[];
}
export interface SwitchStep extends StepBase {
  kind: 'switch';
  /** Expression whose value picks the case. */
  value: string;
  cases: SwitchCase[];
  default: WorkflowStep[];
}
export interface ForEachStep extends StepBase {
  kind: 'foreach';
  /** Expression returning a list; the body sees `item` and `index`. */
  items: string;
  concurrency?: number;
  steps: WorkflowStep[];
}
export interface ParallelBranch {
  name: string;
  steps: WorkflowStep[];
}
export interface ParallelStep extends StepBase {
  kind: 'parallel';
  branches: ParallelBranch[];
}
export interface WaitStep extends StepBase {
  kind: 'wait';
  /** Seconds to wait (a number or a template). */
  seconds?: number | string;
  /** Or wait until this time (ISO 8601 template). */
  until?: string;
}
export interface ApprovalStep extends StepBase {
  kind: 'approval';
  title?: string;
  message: string;
  /** Users allowed to decide; empty means any responder. */
  approverIds?: string[];
  /** Channels notified with a link to the decision page. */
  channelIds?: string[];
  /** What a timeout means (default reject). */
  onTimeout?: 'reject' | 'approve';
}
export interface ScriptStep extends StepBase {
  kind: 'script';
  /** JavaScript function body; `return` gives the output. Admins only. */
  code: string;
}
export interface StopStep extends StepBase {
  kind: 'stop';
  status: 'succeeded' | 'failed' | 'cancelled';
  message?: string;
}

export type WorkflowStep = ActionStep | IfStep | SwitchStep | ForEachStep | ParallelStep | WaitStep | ApprovalStep | ScriptStep | StopStep;

export interface WorkflowSettings {
  /** Runs of this workflow executing at once; more wait in the queue (default 5). */
  maxConcurrentRuns?: number;
  /** Channels told when a run fails. */
  notifyOnFailure?: string[];
}

export interface WorkflowDefinition {
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  settings?: WorkflowSettings;
}

// ------------------------------------------------------------------ runs (API shapes)

export const RUN_STATUSES = ['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const ACTIVE_RUN_STATUSES: RunStatus[] = ['queued', 'running', 'waiting'];
export type StepStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'rejected';
export type RunTriggerKind = WorkflowTriggerType | 'rerun';

export interface StepLog {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  team: string;
  tags: string[];
  enabled: boolean;
  runbook: boolean;
  version: number;
  trigger: WorkflowTrigger;
  stepCount: number;
  lastRun: { id: string; number: number; status: RunStatus; createdAt: string; finishedAt: string | null } | null;
  /** Runs per day for the last 14 days, oldest first. */
  runsPerDay: number[];
  stats: { runs7d: number; succeeded7d: number; failed7d: number; active: number };
  updatedAt: string;
  createdAt: string;
  createdBy: string | null;
}

export interface WorkflowDetail extends Omit<WorkflowSummary, 'stepCount'> {
  definition: WorkflowDefinition;
  stepCount: number;
  webhook: { url: string; hasSecret: boolean } | null;
  nextRunAt: string | null;
  updatedBy: string | null;
}

export interface RunSummary {
  id: string;
  number: number;
  workflowId: string;
  workflowName: string;
  version: number;
  status: RunStatus;
  triggerKind: RunTriggerKind;
  /** One line describing what started the run. */
  triggerLabel: string;
  startedBy: string | null;
  error: string | null;
  alertId: number | null;
  incidentId: string | null;
  rerunOf: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** Pending approvals blocking the run. */
  pendingApprovals: number;
}

export interface RunStepRecord {
  path: string;
  stepId: string;
  kind: StepKind;
  action: string | null;
  name: string;
  status: StepStatus;
  attempt: number;
  input: unknown;
  output: unknown;
  error: string | null;
  handled: boolean;
  logs: StepLog[];
  wakeAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface ApprovalRecord {
  id: string;
  runId: string;
  runNumber: number;
  workflowId: string;
  workflowName: string;
  path: string;
  stepId: string;
  title: string;
  message: string;
  approverIds: string[];
  approvers: Array<{ id: string; name: string }>;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  decidedBy: string | null;
  comment: string;
  decidedAt: string | null;
  expiresAt: string | null;
  onTimeout: 'reject' | 'approve';
  createdAt: string;
  /** Whether the current user may decide. */
  canDecide: boolean;
}

export interface RunDetail extends RunSummary {
  trigger: Record<string, unknown>;
  definition: WorkflowDefinition;
  steps: RunStepRecord[];
  approvals: ApprovalRecord[];
  rerunFrom: string | null;
}

export interface ConnectionSummary {
  id: string;
  name: string;
  kind: ConnectionKind;
  description: string;
  /** Non-secret settings. */
  config: Record<string, unknown>;
  /** Secret fields that are set (values are never returned). */
  secrets: string[];
  usedBy: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowTemplateInfo {
  key: string;
  name: string;
  summary: string;
  category: 'Remediation' | 'Context' | 'Incident response' | 'Reporting';
  triggerType: WorkflowTriggerType;
  /** Connection kinds the template's steps use. */
  connections: ConnectionKind[];
  tags: string[];
  runbook: boolean;
  definition: WorkflowDefinition;
}

// ------------------------------------------------------------------ connections

/** Choices for the builder's pickers. */
export interface WorkflowOptions {
  channels: Array<{ id: string; name: string; type: string }>;
  services: Array<{ id: string; name: string }>;
  /** Telemetry service names (for queries, logs and changes). */
  serviceNames: string[];
  monitors: Array<{ id: string; name: string; type: string; status: string }>;
  users: Array<{ id: string; name: string; email: string; role: string }>;
  schedules: Array<{ id: string; name: string }>;
  connections: Array<{ id: string; name: string; kind: ConnectionKind }>;
}

export interface WorkflowVersionInfo {
  version: number;
  note: string;
  createdBy: string | null;
  createdAt: string;
  current: boolean;
  stepCount: number;
  triggerType: WorkflowTriggerType;
}

export interface WorkflowSaveResult {
  workflow: WorkflowDetail;
  issues: ValidationIssue[];
}

/** An event of the trigger inbox (what happened and how many runs it started). */
export interface WorkflowEventRecord {
  id: number;
  kind: string;
  event: string;
  label: string;
  status: 'pending' | 'processing' | 'done';
  runs: number;
  /** Why matching workflows were skipped, or the processing error. */
  notes: string | null;
  createdAt: string;
  processedAt: string | null;
}

export const CONNECTION_KINDS = ['http', 'github', 'kubernetes', 'aws', 'slack'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export interface ConnectionField {
  key: string;
  label: string;
  type: 'string' | 'text' | 'boolean' | 'select';
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
  default?: string | boolean;
  /** Only shown (and required) when another field has one of these values. */
  showIf?: { key: string; values: string[] };
}

export interface ConnectionKindInfo {
  label: string;
  description: string;
  fields: ConnectionField[];
  /** Sealed at rest, never returned by the API. */
  secrets: ConnectionField[];
}

export const CONNECTION_INFO: Record<ConnectionKind, ConnectionKindInfo> = {
  http: {
    label: 'HTTP',
    description: 'Base URL and credentials for HTTP request steps (internal APIs, feature flag services, webhooks).',
    fields: [
      { key: 'baseUrl', label: 'Base URL', type: 'string', placeholder: 'https://flags.internal.acme.dev', help: 'Steps can use paths relative to it.' },
      {
        key: 'authType',
        label: 'Authentication',
        type: 'select',
        default: 'bearer',
        options: [
          { value: 'none', label: 'None' },
          { value: 'bearer', label: 'Bearer token' },
          { value: 'basic', label: 'Basic (user and password)' },
          { value: 'header', label: 'Custom header' },
        ],
      },
      { key: 'username', label: 'User name', type: 'string', showIf: { key: 'authType', values: ['basic'] }, required: true },
      { key: 'headerName', label: 'Header name', type: 'string', placeholder: 'X-API-Key', showIf: { key: 'authType', values: ['header'] }, required: true },
    ],
    secrets: [
      { key: 'token', label: 'Token', type: 'string', showIf: { key: 'authType', values: ['bearer'] }, required: true },
      { key: 'password', label: 'Password', type: 'string', showIf: { key: 'authType', values: ['basic'] }, required: true },
      { key: 'headerValue', label: 'Header value', type: 'string', showIf: { key: 'authType', values: ['header'] }, required: true },
    ],
  },
  github: {
    label: 'GitHub',
    description: 'Create issues and dispatch GitHub Actions workflows.',
    fields: [{ key: 'apiUrl', label: 'API URL', type: 'string', default: 'https://api.github.com', help: 'Change for GitHub Enterprise Server (https://github.example.com/api/v3).' }],
    secrets: [{ key: 'token', label: 'Token', type: 'string', required: true, help: 'A fine-grained token with Issues and Actions write access.' }],
  },
  kubernetes: {
    label: 'Kubernetes',
    description: 'Restart and scale workloads through the Kubernetes API server.',
    fields: [
      { key: 'apiUrl', label: 'API server URL', type: 'string', required: true, placeholder: 'https://k8s.acme.internal:6443' },
      { key: 'namespace', label: 'Default namespace', type: 'string', default: 'default' },
      { key: 'caCert', label: 'CA certificate (PEM)', type: 'text', help: 'Leave empty for publicly trusted certificates.' },
      { key: 'insecureSkipTlsVerify', label: 'Skip TLS verification', type: 'boolean', default: false },
    ],
    secrets: [{ key: 'token', label: 'Service account token', type: 'string', required: true, help: 'Needs get and patch on deployments, statefulsets and daemonsets (and their scale).' }],
  },
  aws: {
    label: 'AWS',
    description: 'Signed (SigV4) calls to EC2, Lambda and Systems Manager.',
    fields: [
      { key: 'region', label: 'Region', type: 'string', required: true, default: 'us-east-1' },
      { key: 'accessKeyId', label: 'Access key ID', type: 'string', required: true },
      { key: 'endpoint', label: 'Endpoint override', type: 'string', help: 'For VPC endpoints or LocalStack, e.g. http://localhost:4566.' },
    ],
    secrets: [
      { key: 'secretAccessKey', label: 'Secret access key', type: 'string', required: true },
      { key: 'sessionToken', label: 'Session token', type: 'string', help: 'Only for temporary credentials.' },
    ],
  },
  slack: {
    label: 'Slack',
    description: 'Post messages with an incoming webhook or a bot token.',
    fields: [
      {
        key: 'mode',
        label: 'Mode',
        type: 'select',
        default: 'webhook',
        options: [
          { value: 'webhook', label: 'Incoming webhook' },
          { value: 'bot', label: 'Bot token (chat.postMessage)' },
        ],
      },
      { key: 'defaultChannel', label: 'Default channel', type: 'string', placeholder: '#ops', showIf: { key: 'mode', values: ['bot'] } },
      { key: 'apiUrl', label: 'API URL', type: 'string', default: 'https://slack.com/api', showIf: { key: 'mode', values: ['bot'] } },
    ],
    secrets: [
      { key: 'webhookUrl', label: 'Webhook URL', type: 'string', required: true, showIf: { key: 'mode', values: ['webhook'] } },
      { key: 'token', label: 'Bot token', type: 'string', required: true, showIf: { key: 'mode', values: ['bot'] } },
    ],
  },
};

export function fieldVisible(f: ConnectionField, values: Record<string, unknown>, all: ConnectionField[]): boolean {
  if (!f.showIf) return true;
  const dep = all.find((x) => x.key === f.showIf!.key);
  const v = values[f.showIf.key] ?? dep?.default;
  return f.showIf.values.includes(String(v ?? ''));
}

// ------------------------------------------------------------------ action catalog

export type ActionFieldType =
  | 'string'
  | 'text'
  | 'number'
  | 'boolean'
  | 'select'
  | 'json'
  | 'keyvalue'
  | 'list'
  | 'channels'
  | 'service'
  | 'services'
  | 'users'
  | 'monitor'
  | 'monitors'
  | 'schedules'
  | 'severity'
  | 'incident-severity';

export interface ActionField {
  key: string;
  label: string;
  type: ActionFieldType;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: Array<{ value: string; label: string }>;
  default?: unknown;
  /** Shown under "More options". */
  advanced?: boolean;
}

export const ACTION_GROUPS = ['Opsvorn', 'Telemetry', 'HTTP', 'GitHub', 'Kubernetes', 'AWS', 'Slack', 'Utility'] as const;
export type ActionGroup = (typeof ACTION_GROUPS)[number];

export interface ActionDef {
  type: string;
  label: string;
  group: ActionGroup;
  description: string;
  connection?: ConnectionKind;
  /** The connection is optional (HTTP requests can run without one). */
  connectionOptional?: boolean;
  fields: ActionField[];
  /** Output fields, for the data picker (`steps.<id>.output.<key>`). */
  output: string[];
  /** Changes production systems: the builder suggests an approval before it. */
  risky?: boolean;
  /** Default timeout in seconds. */
  timeoutSec: number;
}

const opt = (...values: string[]) => values.map((v) => ({ value: v, label: v }));
const SEVERITY_FIELD = (def: string): ActionField => ({ key: 'severity', label: 'Severity', type: 'severity', default: def });
const ALERT_ID: ActionField = { key: 'alertId', label: 'Alert', type: 'string', required: true, default: '{{trigger.alert.id}}', help: 'Alert number; defaults to the alert that started the run.' };
const INCIDENT_REF: ActionField = { key: 'incident', label: 'Incident', type: 'string', required: true, default: '{{trigger.incident.id}}', help: 'Incident id or key (INC-42); defaults to the incident that started the run.' };
const REGION: ActionField = { key: 'region', label: 'Region', type: 'string', advanced: true, help: 'Defaults to the connection region.' };
const WINDOW = (def: number): ActionField => ({ key: 'windowMinutes', label: 'Time window (minutes)', type: 'number', default: def });

export const ACTIONS: ActionDef[] = [
  {
    type: 'opsvorn.notify',
    label: 'Send notification',
    group: 'Opsvorn',
    description: 'Post a message to notification channels (Slack, Teams, email, webhooks) without paging anyone.',
    fields: [
      { key: 'channelIds', label: 'Channels', type: 'channels', required: true },
      { key: 'title', label: 'Title', type: 'string', required: true, placeholder: 'Checkout error rate is back to normal' },
      { key: 'text', label: 'Message', type: 'text' },
      { key: 'url', label: 'Link', type: 'string', default: '{{run.url}}', advanced: true },
      SEVERITY_FIELD('info'),
    ],
    output: ['sent', 'failed', 'results'],
    timeoutSec: 30,
  },
  {
    type: 'opsvorn.page',
    label: 'Page a service',
    group: 'Opsvorn',
    description: "Open an alert on a service, which pages its escalation policy (deduplicated per run).",
    fields: [
      { key: 'serviceId', label: 'Service', type: 'service', required: true },
      { key: 'summary', label: 'Summary', type: 'string', required: true },
      { key: 'details', label: 'Details', type: 'text' },
      SEVERITY_FIELD('high'),
      { key: 'dedupKey', label: 'Dedup key', type: 'string', advanced: true, help: 'Alerts with the same key are merged. Defaults to one alert per run and step.' },
    ],
    output: ['alertId', 'created', 'url'],
    timeoutSec: 30,
  },
  {
    type: 'opsvorn.alert.ack',
    label: 'Acknowledge alert',
    group: 'Opsvorn',
    description: 'Acknowledge an alert to stop its escalation.',
    fields: [ALERT_ID],
    output: ['alertId', 'changed', 'status'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.alert.resolve',
    label: 'Resolve alert',
    group: 'Opsvorn',
    description: 'Resolve an alert, for example after a successful remediation.',
    fields: [ALERT_ID, { key: 'note', label: 'Note', type: 'text', help: 'Added to the alert log before resolving.' }],
    output: ['alertId', 'changed', 'status'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.alert.escalate',
    label: 'Escalate alert',
    group: 'Opsvorn',
    description: 'Move an alert to the next escalation step now.',
    fields: [ALERT_ID],
    output: ['alertId', 'status', 'escalationStep'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.alert.note',
    label: 'Add alert note',
    group: 'Opsvorn',
    description: 'Write a note into the alert log (context for responders).',
    fields: [ALERT_ID, { key: 'message', label: 'Note', type: 'text', required: true }],
    output: ['alertId'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.incident.declare',
    label: 'Declare incident',
    group: 'Opsvorn',
    description: 'Declare an incident, link alerts and notify channels.',
    fields: [
      { key: 'title', label: 'Title', type: 'string', required: true, default: '{{trigger.alert.summary}}' },
      { key: 'severity', label: 'Severity', type: 'incident-severity', default: 'SEV-2' },
      { key: 'summary', label: 'Summary', type: 'text' },
      { key: 'serviceIds', label: 'Services', type: 'services' },
      { key: 'alertIds', label: 'Linked alerts', type: 'list', default: ['{{trigger.alert.id}}'], help: 'Alert numbers; empty entries are ignored.' },
      { key: 'notifyChannelIds', label: 'Notify channels', type: 'channels' },
    ],
    output: ['incidentId', 'key', 'url'],
    timeoutSec: 30,
  },
  {
    type: 'opsvorn.incident.note',
    label: 'Add incident note',
    group: 'Opsvorn',
    description: 'Add a note or a pinned link to an incident timeline.',
    fields: [
      INCIDENT_REF,
      { key: 'body', label: 'Note', type: 'text', required: true },
      { key: 'url', label: 'Link URL', type: 'string', help: 'When set, the entry is a pinned link (dashboard, runbook, logs …).' },
      { key: 'starred', label: 'Star the entry', type: 'boolean', default: false, advanced: true },
    ],
    output: ['incidentId', 'entryId'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.incident.update',
    label: 'Update incident',
    group: 'Opsvorn',
    description: 'Change the severity, state or summary of an incident.',
    fields: [
      INCIDENT_REF,
      { key: 'severity', label: 'Severity', type: 'incident-severity' },
      { key: 'state', label: 'State', type: 'select', options: opt('active', 'stable', 'resolved') },
      { key: 'summary', label: 'Summary', type: 'text' },
    ],
    output: ['incidentId', 'changed'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.maintenance',
    label: 'Start maintenance window',
    group: 'Opsvorn',
    description: 'Suppress alerts for monitors for a while (deploys, failovers).',
    fields: [
      { key: 'title', label: 'Title', type: 'string', required: true, default: 'Automated maintenance ({{workflow.name}})' },
      { key: 'monitorIds', label: 'Monitors', type: 'monitors', required: true },
      { key: 'durationMinutes', label: 'Duration (minutes)', type: 'number', default: 30 },
      { key: 'description', label: 'Description', type: 'text', advanced: true },
    ],
    output: ['windowId', 'startsAt', 'endsAt'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.monitor.mute',
    label: 'Mute monitor',
    group: 'Opsvorn',
    description: 'Mute one monitor for some minutes (a one-monitor maintenance window).',
    fields: [
      { key: 'monitorId', label: 'Monitor', type: 'monitor', required: true, default: '{{trigger.monitor.id}}' },
      { key: 'minutes', label: 'Minutes', type: 'number', default: 30 },
      { key: 'reason', label: 'Reason', type: 'string' },
    ],
    output: ['windowId', 'until'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.monitor.check',
    label: 'Run monitor check',
    group: 'Opsvorn',
    description: 'Run a monitor check now, optionally waiting for its result (verify a fix).',
    fields: [
      { key: 'monitorId', label: 'Monitor', type: 'monitor', required: true, default: '{{trigger.monitor.id}}' },
      { key: 'wait', label: 'Wait for the result', type: 'boolean', default: true },
    ],
    output: ['dispatched', 'status', 'message', 'latencyMs'],
    timeoutSec: 60,
  },
  {
    type: 'opsvorn.oncall',
    label: "Who's on call",
    group: 'Opsvorn',
    description: 'Current on-call users per schedule, open alerts and active incidents.',
    fields: [{ key: 'scheduleIds', label: 'Schedules', type: 'schedules', help: 'Empty means every schedule.' }],
    output: ['schedules', 'text', 'openAlerts', 'activeIncidents'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.query',
    label: 'Query telemetry',
    group: 'Telemetry',
    description: 'Evaluate a metrics, logs or spans query and expose its value.',
    fields: [
      { key: 'source', label: 'Source', type: 'select', options: opt('metrics', 'logs', 'spans'), default: 'metrics' },
      { key: 'query', label: 'Query', type: 'string', required: true, placeholder: 'avg:http.server.error_rate{service:checkout}' },
      WINDOW(15),
      { key: 'reducer', label: 'Reduce to', type: 'select', options: opt('avg', 'sum', 'min', 'max', 'last', 'count'), default: 'avg' },
    ],
    output: ['value', 'series', 'warnings'],
    timeoutSec: 30,
  },
  {
    type: 'opsvorn.logs.search',
    label: 'Search logs',
    group: 'Telemetry',
    description: 'Find recent log lines and the most frequent messages.',
    fields: [
      { key: 'query', label: 'Query', type: 'string', placeholder: 'service:checkout status:error' },
      WINDOW(15),
      { key: 'limit', label: 'Lines', type: 'number', default: 50 },
    ],
    output: ['count', 'logs', 'top'],
    timeoutSec: 30,
  },
  {
    type: 'opsvorn.changes.recent',
    label: 'Recent changes',
    group: 'Telemetry',
    description: 'Deploys, config and feature flag changes of a service.',
    fields: [
      { key: 'service', label: 'Service name', type: 'string', placeholder: 'checkout', help: 'Telemetry service name; empty means every service.' },
      { key: 'kinds', label: 'Kinds', type: 'list', default: ['deployment', 'feature_flag', 'config'] },
      WINDOW(180),
      { key: 'limit', label: 'Limit', type: 'number', default: 10 },
    ],
    output: ['count', 'changes'],
    timeoutSec: 15,
  },
  {
    type: 'opsvorn.changes.record',
    label: 'Record change event',
    group: 'Telemetry',
    description: 'Write a change event (deploy, flag change, rollback) to correlate with telemetry.',
    fields: [
      { key: 'kind', label: 'Kind', type: 'select', options: opt('deployment', 'feature_flag', 'config', 'infrastructure', 'custom'), default: 'custom' },
      { key: 'title', label: 'Title', type: 'string', required: true },
      { key: 'text', label: 'Details', type: 'text' },
      { key: 'service', label: 'Service name', type: 'string' },
      { key: 'tags', label: 'Tags', type: 'keyvalue', advanced: true },
    ],
    output: ['recorded'],
    timeoutSec: 15,
  },
  {
    type: 'http.request',
    label: 'HTTP request',
    group: 'HTTP',
    description: 'Call any HTTP API, with credentials from a connection.',
    connection: 'http',
    connectionOptional: true,
    fields: [
      { key: 'method', label: 'Method', type: 'select', options: opt('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'), default: 'GET' },
      { key: 'url', label: 'URL', type: 'string', required: true, placeholder: 'https://api.example.com/v1/things or /path with a connection' },
      { key: 'headers', label: 'Headers', type: 'keyvalue' },
      { key: 'query', label: 'Query parameters', type: 'keyvalue', advanced: true },
      { key: 'body', label: 'Body', type: 'json', help: 'JSON (sent as application/json) or text.' },
      { key: 'expectStatus', label: 'Expected status', type: 'string', default: '2xx', advanced: true, help: 'e.g. 2xx, 200, 200-299 or 2xx,404. Other statuses fail the step.' },
    ],
    output: ['status', 'ok', 'headers', 'body', 'durationMs'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'github.issue',
    label: 'Create GitHub issue',
    group: 'GitHub',
    description: 'Open an issue (follow-ups, bug reports from alerts).',
    connection: 'github',
    fields: [
      { key: 'repository', label: 'Repository', type: 'string', required: true, placeholder: 'acme/checkout' },
      { key: 'title', label: 'Title', type: 'string', required: true },
      { key: 'body', label: 'Body', type: 'text' },
      { key: 'labels', label: 'Labels', type: 'list' },
      { key: 'assignees', label: 'Assignees', type: 'list', advanced: true },
    ],
    output: ['number', 'url'],
    timeoutSec: 30,
  },
  {
    type: 'github.dispatch',
    label: 'Run GitHub Actions workflow',
    group: 'GitHub',
    description: 'Dispatch a workflow (rollback, redeploy, cache purge).',
    connection: 'github',
    fields: [
      { key: 'repository', label: 'Repository', type: 'string', required: true, placeholder: 'acme/checkout' },
      { key: 'workflow', label: 'Workflow file', type: 'string', required: true, placeholder: 'rollback.yml' },
      { key: 'ref', label: 'Branch or tag', type: 'string', default: 'main' },
      { key: 'inputs', label: 'Inputs', type: 'keyvalue' },
    ],
    output: ['dispatched', 'url'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'k8s.restart',
    label: 'Restart rollout',
    group: 'Kubernetes',
    description: 'Rolling restart of a deployment, statefulset or daemonset (kubectl rollout restart).',
    connection: 'kubernetes',
    fields: [
      { key: 'kind', label: 'Kind', type: 'select', options: opt('deployment', 'statefulset', 'daemonset'), default: 'deployment' },
      { key: 'name', label: 'Name', type: 'string', required: true, placeholder: 'checkout' },
      { key: 'namespace', label: 'Namespace', type: 'string', help: 'Defaults to the connection namespace.' },
    ],
    output: ['kind', 'name', 'namespace', 'restartedAt'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'k8s.scale',
    label: 'Scale workload',
    group: 'Kubernetes',
    description: 'Set the replica count of a deployment or statefulset.',
    connection: 'kubernetes',
    fields: [
      { key: 'kind', label: 'Kind', type: 'select', options: opt('deployment', 'statefulset'), default: 'deployment' },
      { key: 'name', label: 'Name', type: 'string', required: true },
      { key: 'replicas', label: 'Replicas', type: 'number', required: true },
      { key: 'namespace', label: 'Namespace', type: 'string', help: 'Defaults to the connection namespace.' },
    ],
    output: ['name', 'namespace', 'previous', 'replicas'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'aws.ec2.reboot',
    label: 'Reboot EC2 instances',
    group: 'AWS',
    description: 'Reboot instances (EC2 RebootInstances).',
    connection: 'aws',
    fields: [{ key: 'instanceIds', label: 'Instance IDs', type: 'list', required: true, placeholder: 'i-0abc…' }, REGION],
    output: ['requestId', 'instanceIds'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'aws.lambda.invoke',
    label: 'Invoke Lambda function',
    group: 'AWS',
    description: 'Invoke a function and return its response.',
    connection: 'aws',
    fields: [
      { key: 'functionName', label: 'Function', type: 'string', required: true, placeholder: 'purge-cdn-cache' },
      { key: 'payload', label: 'Payload', type: 'json' },
      { key: 'invocationType', label: 'Invocation', type: 'select', options: opt('RequestResponse', 'Event', 'DryRun'), default: 'RequestResponse' },
      REGION,
    ],
    output: ['statusCode', 'payload', 'functionError'],
    risky: true,
    timeoutSec: 60,
  },
  {
    type: 'aws.ssm.command',
    label: 'Run SSM command',
    group: 'AWS',
    description: 'Run shell commands on instances with Systems Manager (SendCommand).',
    connection: 'aws',
    fields: [
      { key: 'instanceIds', label: 'Instance IDs', type: 'list', required: true },
      { key: 'commands', label: 'Commands', type: 'text', required: true, placeholder: 'sudo systemctl restart nginx', help: 'One command per line.' },
      { key: 'documentName', label: 'Document', type: 'string', default: 'AWS-RunShellScript', advanced: true },
      { key: 'comment', label: 'Comment', type: 'string', advanced: true },
      REGION,
    ],
    output: ['commandId', 'status'],
    risky: true,
    timeoutSec: 30,
  },
  {
    type: 'slack.message',
    label: 'Send Slack message',
    group: 'Slack',
    description: 'Post to a Slack channel through a Slack connection.',
    connection: 'slack',
    fields: [
      { key: 'channel', label: 'Channel', type: 'string', placeholder: '#ops', help: 'Bot connections only; defaults to the connection channel.' },
      { key: 'text', label: 'Message', type: 'text', required: true },
      { key: 'threadTs', label: 'Thread timestamp', type: 'string', advanced: true },
    ],
    output: ['ok', 'ts', 'channel'],
    timeoutSec: 15,
  },
  {
    type: 'util.set',
    label: 'Set values',
    group: 'Utility',
    description: 'Compute values once and reuse them (`{{ expr }}` keeps numbers and lists).',
    fields: [{ key: 'values', label: 'Values', type: 'keyvalue', required: true }],
    output: [],
    timeoutSec: 5,
  },
  {
    type: 'util.log',
    label: 'Log message',
    group: 'Utility',
    description: 'Write a line to the run log.',
    fields: [{ key: 'message', label: 'Message', type: 'text', required: true }],
    output: ['message'],
    timeoutSec: 5,
  },
];

export const ACTION_MAP: Record<string, ActionDef> = Object.fromEntries(ACTIONS.map((a) => [a.type, a]));

export interface StepKindInfo {
  kind: Exclude<StepKind, 'action'>;
  label: string;
  description: string;
  /** Admin-only. */
  admin?: boolean;
}

export const CONTROL_STEPS: StepKindInfo[] = [
  { kind: 'if', label: 'If / else', description: 'Run one of two branches depending on a condition.' },
  { kind: 'switch', label: 'Switch', description: 'Pick a branch by value (severity, service, status …).' },
  { kind: 'foreach', label: 'For each', description: 'Repeat steps for every item of a list, several at a time.' },
  { kind: 'parallel', label: 'Parallel', description: 'Run branches at the same time and wait for all of them.' },
  { kind: 'approval', label: 'Approval', description: 'Pause until a person approves or rejects (with a timeout).' },
  { kind: 'wait', label: 'Wait', description: 'Pause for a duration or until a time.' },
  { kind: 'script', label: 'Script', description: 'Transform data with a short JavaScript function (sandboxed, time-limited).', admin: true },
  { kind: 'stop', label: 'End run', description: 'Stop the run as succeeded, failed or cancelled.' },
];

// ------------------------------------------------------------------ tree helpers

/** Child step lists of a step, with a label each (for display and walking). */
export function childLists(step: WorkflowStep): Array<{ key: string; label: string; steps: WorkflowStep[] }> {
  const out: Array<{ key: string; label: string; steps: WorkflowStep[] }> = [];
  switch (step.kind) {
    case 'if':
      out.push({ key: 'then', label: 'Then', steps: step.then }, { key: 'else', label: 'Else', steps: step.else });
      break;
    case 'switch':
      step.cases.forEach((c, i) => out.push({ key: `case${i}`, label: c.label || c.value || `Case ${i + 1}`, steps: c.steps }));
      out.push({ key: 'default', label: 'Default', steps: step.default });
      break;
    case 'foreach':
      out.push({ key: 'body', label: 'For each item', steps: step.steps });
      break;
    case 'parallel':
      step.branches.forEach((b, i) => out.push({ key: `branch${i}`, label: b.name || `Branch ${i + 1}`, steps: b.steps }));
      break;
  }
  if (step.onError === 'branch' && step.errorSteps) out.push({ key: 'error', label: 'On error', steps: step.errorSteps });
  return out;
}

/** Visits every step depth-first (parents before children). */
export function walkSteps(steps: WorkflowStep[], fn: (step: WorkflowStep, depth: number, parent: WorkflowStep | null) => void, depth = 0, parent: WorkflowStep | null = null): void {
  for (const s of steps ?? []) {
    fn(s, depth, parent);
    for (const c of childLists(s)) walkSteps(c.steps, fn, depth + 1, s);
  }
}

export function allSteps(def: Pick<WorkflowDefinition, 'steps'>): WorkflowStep[] {
  const out: WorkflowStep[] = [];
  walkSteps(def.steps, (s) => out.push(s));
  return out;
}

export function findStep(def: Pick<WorkflowDefinition, 'steps'>, id: string): WorkflowStep | undefined {
  return allSteps(def).find((s) => s.id === id);
}

export function stepTitle(step: WorkflowStep): string {
  if (step.name?.trim()) return step.name.trim();
  if (step.kind === 'action') return ACTION_MAP[step.action]?.label ?? step.action;
  return CONTROL_STEPS.find((c) => c.kind === step.kind)?.label ?? step.kind;
}

/** A free step id based on `base` (e.g. "restart", "restart_2"). */
export function uniqueStepId(def: Pick<WorkflowDefinition, 'steps'>, base: string): string {
  const taken = new Set(allSteps(def).map((s) => s.id));
  const clean =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, 's$1')
      .slice(0, 32) || 'step';
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}_${i}`)) return `${clean}_${i}`;
}

export function defaultInputs(action: ActionDef): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of action.fields) if (f.default !== undefined) out[f.key] = Array.isArray(f.default) ? [...f.default] : f.default;
  return out;
}

/** A new step of a kind with sensible defaults. */
export function newStep(def: Pick<WorkflowDefinition, 'steps'>, kind: StepKind, action?: string): WorkflowStep {
  if (kind === 'action') {
    const a = ACTION_MAP[action ?? ''] ?? ACTION_MAP['util.log']!;
    const base = a.type.split('.').slice(1).join('_') || a.type;
    return { id: uniqueStepId(def, base), kind: 'action', action: a.type, inputs: defaultInputs(a), ...(a.connection && !a.connectionOptional ? { connectionId: null } : {}) };
  }
  const id = uniqueStepId(def, kind === 'foreach' ? 'each' : kind);
  switch (kind) {
    case 'if':
      return { id, kind, condition: "trigger.alert.severity == 'critical'", then: [], else: [] };
    case 'switch':
      return { id, kind, value: '{{trigger.alert.severity}}', cases: [{ value: 'critical', steps: [] }, { value: 'high', steps: [] }], default: [] };
    case 'foreach':
      return { id, kind, items: '', concurrency: 3, steps: [] };
    case 'parallel':
      return { id, kind, branches: [{ name: 'Branch 1', steps: [] }, { name: 'Branch 2', steps: [] }] };
    case 'wait':
      return { id, kind, seconds: 300 };
    case 'approval':
      return { id, kind, title: 'Approve remediation', message: 'Approve to continue the remediation of {{trigger.alert.summary}}.', approverIds: [], channelIds: [], timeoutSec: 3600, onTimeout: 'reject' };
    case 'script':
      return { id, kind, code: 'const errors = steps.logs?.output?.count ?? 0;\nreturn { errors, noisy: errors > 100 };', timeoutSec: 1 };
    case 'stop':
      return { id, kind, status: 'succeeded', message: '' };
  }
}

// ------------------------------------------------------------------ trigger payload reference

/** Fields available as `trigger.*` per trigger type, for the data picker and the docs. */
export const TRIGGER_FIELDS: Record<WorkflowTriggerType, string[]> = {
  manual: ['trigger.inputs.<key>', 'trigger.user.name', 'trigger.user.email', 'trigger.alert.*', 'trigger.incident.*'],
  alert: [
    'trigger.event',
    'trigger.alert.id',
    'trigger.alert.summary',
    'trigger.alert.details',
    'trigger.alert.severity',
    'trigger.alert.status',
    'trigger.alert.source',
    'trigger.alert.url',
    'trigger.alert.dedupKey',
    'trigger.service.id',
    'trigger.service.name',
    'trigger.service.tier',
    'trigger.monitor.id',
    'trigger.monitor.name',
    'trigger.monitor.tags',
  ],
  incident: [
    'trigger.event',
    'trigger.incident.id',
    'trigger.incident.key',
    'trigger.incident.title',
    'trigger.incident.severity',
    'trigger.incident.state',
    'trigger.incident.summary',
    'trigger.incident.url',
    'trigger.incident.serviceNames',
    'trigger.incident.changes',
  ],
  monitor: ['trigger.monitor.id', 'trigger.monitor.name', 'trigger.monitor.type', 'trigger.monitor.status', 'trigger.monitor.previous', 'trigger.monitor.message', 'trigger.monitor.tags', 'trigger.monitor.url', 'trigger.service.name'],
  schedule: ['trigger.scheduledAt', 'trigger.cron', 'trigger.timezone'],
  webhook: ['trigger.body.*', 'trigger.headers.<name>', 'trigger.query.<name>'],
};

/** Always available. */
export const CONTEXT_FIELDS = ['run.id', 'run.number', 'run.url', 'workflow.id', 'workflow.name', 'inputs.<key>', 'now'];

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain English for common five-field cron expressions; null when it is not a common shape. */
export function describeCron(expr: string | undefined): string | null {
  const parts = (expr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const num = (s: string) => /^\d+$/.test(s);
  if (mon !== '*') return null;
  const every = /^\*\/(\d+)$/.exec(min);
  if (every && hour === '*' && dom === '*' && dow === '*') return `Every ${every[1]} minutes`;
  if (min === '*' && hour === '*' && dom === '*' && dow === '*') return 'Every minute';
  if (num(min) && hour === '*' && dom === '*' && dow === '*') return `Every hour at :${min.padStart(2, '0')}`;
  if (!num(min) || !num(hour)) return null;
  const time = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `Every day at ${time}`;
  if (dom === '*') {
    if (dow === '1-5') return `Weekdays at ${time}`;
    if (dow === '0,6' || dow === '6,0') return `Weekends at ${time}`;
    const days = dow.split(',').map((d) => (num(d) ? DOW[Number(d) % 7] : null));
    if (days.every(Boolean)) return `${days.map((d) => `${d}s`).join(', ')} at ${time}`;
    return null;
  }
  if (num(dom) && dow === '*') return `Day ${dom} of every month at ${time}`;
  return null;
}

export function describeTrigger(t: WorkflowTrigger): string {
  const list = (xs: string[] | undefined, noun: string) => (xs?.length ? `${xs.length} ${noun}${xs.length === 1 ? '' : 's'}` : undefined);
  switch (t.type) {
    case 'manual':
      return t.inputs?.length ? `Manual · ${t.inputs.length} input${t.inputs.length === 1 ? '' : 's'}` : 'Manual';
    case 'alert':
      return [`Alert ${(t.events?.length ? t.events : ['created']).join(' / ')}`, t.severities?.length ? t.severities.join(', ') : undefined, list(t.serviceIds, 'service')].filter(Boolean).join(' · ');
    case 'incident':
      return [`Incident ${(t.events?.length ? t.events : ['declared']).join(' / ')}`, t.severities?.length ? t.severities.join(', ') : undefined].filter(Boolean).join(' · ');
    case 'monitor':
      return [`Monitor ${t.states?.length ? `→ ${t.states.join(' / ')}` : 'state change'}`, t.monitorIds?.length ? `${t.monitorIds.length} monitor${t.monitorIds.length === 1 ? '' : 's'}` : t.monitorTags?.length ? t.monitorTags.join(', ') : undefined]
        .filter(Boolean)
        .join(' · ');
    case 'schedule':
      return `${describeCron(t.cron) ?? `Schedule · ${t.cron ?? ''}`}${t.timezone && t.timezone !== 'UTC' ? ` (${t.timezone})` : ' UTC'}`;
    case 'webhook':
      return 'Webhook';
  }
}

// ------------------------------------------------------------------ validation

export const WORKFLOW_LIMITS = {
  maxSteps: 200,
  maxDepth: 8,
  maxForEachItems: 1000,
  maxConcurrency: 20,
  maxRetries: 10,
  maxBackoffSec: 3600,
  maxTimeoutSec: 3600,
  maxApprovalSec: 7 * 86400,
  maxWaitSec: 7 * 86400,
  maxScriptSec: 5,
  maxInputs: 30,
};

export interface ValidationIssue {
  /** Step id, or "trigger" / "settings". */
  target: string;
  message: string;
  level: 'error' | 'warning';
}

const STEP_ID = /^[a-z][a-z0-9_]{0,39}$/;
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const CRON_FIELD = /^[\d*/,\-A-Za-z?]+$/;

export interface ValidateOptions {
  /** Script steps are admin-only. */
  allowScripts?: boolean;
  /** Ids of existing connections with their kind (checked when given). */
  connections?: Map<string, ConnectionKind>;
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && v !== null && Object.keys(v).length === 0);
}

function checkNumber(v: unknown, min: number, max: number): string | null {
  if (typeof v === 'string' && v.includes('{{')) return templateError(v);
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n)) return 'must be a number';
  if (n < min || n > max) return `must be between ${min} and ${max}`;
  return null;
}

/** Problems that block saving (errors) or deserve a look (warnings). */
export function validateWorkflow(def: WorkflowDefinition, opts: ValidateOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const err = (target: string, message: string) => issues.push({ target, message, level: 'error' });
  const warn = (target: string, message: string) => issues.push({ target, message, level: 'warning' });
  if (!def || typeof def !== 'object') return [{ target: 'trigger', message: 'The definition must be an object', level: 'error' }];
  const t = def.trigger;
  if (!t || !WORKFLOW_TRIGGER_TYPES.includes(t.type)) err('trigger', 'Choose a trigger');
  else {
    const subset = (xs: string[] | undefined, allowed: readonly string[], what: string) => {
      for (const x of xs ?? []) if (!allowed.includes(x)) err('trigger', `Unknown ${what} "${x}"`);
    };
    if (t.type === 'alert') {
      subset(t.events, ALERT_TRIGGER_EVENTS, 'alert event');
      subset(t.severities, ALERT_SEVERITIES, 'severity');
    }
    if (t.type === 'incident') {
      subset(t.events, INCIDENT_TRIGGER_EVENTS, 'incident event');
      subset(t.severities, INCIDENT_SEVERITY_LEVELS, 'severity');
    }
    if (t.type === 'monitor') subset(t.states, MONITOR_TRIGGER_STATES, 'monitor state');
    if (t.type === 'schedule') {
      const parts = (t.cron ?? '').trim().split(/\s+/).filter(Boolean);
      if (!parts.length) err('trigger', 'A schedule needs a cron expression');
      else if (parts.length < 5 || parts.length > 6 || !parts.every((p) => CRON_FIELD.test(p))) err('trigger', 'The cron expression needs five fields, e.g. "0 9 * * 1-5"');
    }
    if (t.condition?.trim()) {
      const e = expressionError(t.condition);
      if (e) err('trigger', `Condition: ${e}`);
    }
    const keys = new Set<string>();
    if ((t.inputs?.length ?? 0) > WORKFLOW_LIMITS.maxInputs) err('trigger', `At most ${WORKFLOW_LIMITS.maxInputs} inputs`);
    for (const f of t.inputs ?? []) {
      if (!INPUT_KEY.test(f.key ?? '')) err('trigger', `Input key "${f.key ?? ''}" must start with a letter and use letters, digits or _`);
      else if (keys.has(f.key)) err('trigger', `Input "${f.key}" is defined twice`);
      keys.add(f.key);
      if (!INPUT_FIELD_TYPES.includes(f.type)) err('trigger', `Input "${f.key}" has an unknown type`);
      if (f.type === 'select' && !f.options?.length) err('trigger', `Input "${f.key}" needs choices`);
    }
  }

  const s = def.settings;
  if (s?.maxConcurrentRuns !== undefined && (!Number.isInteger(s.maxConcurrentRuns) || s.maxConcurrentRuns < 1 || s.maxConcurrentRuns > 50)) err('settings', 'Concurrent runs must be between 1 and 50');

  if (!Array.isArray(def.steps)) {
    err('trigger', 'Steps must be a list');
    return issues;
  }
  if (!def.steps.length) warn('trigger', 'The workflow has no steps yet');
  const ids = new Set<string>();
  let count = 0;
  const checkTemplateValue = (id: string, label: string, v: unknown) => {
    if (typeof v === 'string') {
      const e = templateError(v);
      if (e) err(id, `${label}: ${e}`);
    } else if (Array.isArray(v)) v.forEach((x, i) => checkTemplateValue(id, `${label} #${i + 1}`, x));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) checkTemplateValue(id, `${label}.${k}`, x);
  };
  const checkExpr = (id: string, label: string, src: string | undefined, template = false) => {
    if (!src?.trim()) return err(id, `${label} is required`);
    const e = template || src.includes('{{') ? templateError(src) : expressionError(src);
    if (e) err(id, `${label}: ${e}`);
  };

  const visit = (steps: WorkflowStep[], depth: number) => {
    if (!Array.isArray(steps)) return;
    if (depth > WORKFLOW_LIMITS.maxDepth) {
      err(steps[0]?.id ?? 'trigger', `Branches are nested more than ${WORKFLOW_LIMITS.maxDepth} levels deep`);
      return;
    }
    for (const step of steps) {
      count++;
      const id = typeof step?.id === 'string' ? step.id : '';
      if (!STEP_ID.test(id)) err(id || 'trigger', `Step id "${id}" must start with a lowercase letter and use a-z, 0-9 or _ (max 40)`);
      else if (ids.has(id)) err(id, `Step id "${id}" is used twice`);
      ids.add(id);
      if (!STEP_KINDS.includes(step.kind)) {
        err(id, `Unknown step kind "${String((step as { kind?: unknown }).kind)}"`);
        continue;
      }
      if (step.timeoutSec !== undefined && step.kind !== 'approval' && step.kind !== 'script') {
        const e = checkNumber(step.timeoutSec, 0.1, WORKFLOW_LIMITS.maxTimeoutSec);
        if (e) err(id, `Timeout ${e}`);
      }
      if (step.retry) {
        if (step.kind !== 'action' && step.kind !== 'script') err(id, 'Only actions and scripts can retry');
        if (!Number.isInteger(step.retry.attempts) || step.retry.attempts < 0 || step.retry.attempts > WORKFLOW_LIMITS.maxRetries) err(id, `Retries must be between 0 and ${WORKFLOW_LIMITS.maxRetries}`);
        const e = checkNumber(step.retry.backoffSec, 0, WORKFLOW_LIMITS.maxBackoffSec);
        if (e) err(id, `Retry delay ${e}`);
        if (step.retry.factor !== undefined && (!(step.retry.factor >= 1) || step.retry.factor > 10)) err(id, 'Retry factor must be between 1 and 10');
      }
      if (step.onError && !['fail', 'continue', 'branch'].includes(step.onError)) err(id, 'Unknown error handling');
      if (step.onError === 'branch' && !step.errorSteps?.length) warn(id, 'The error branch is empty');
      switch (step.kind) {
        case 'action': {
          const a = ACTION_MAP[step.action];
          if (!a) {
            err(id, `Unknown action "${step.action}"`);
            break;
          }
          const inputs = step.inputs && typeof step.inputs === 'object' ? step.inputs : {};
          for (const f of a.fields) {
            // Missing inputs fall back to the field default, as in the engine.
            const v = inputs[f.key] === undefined ? f.default : inputs[f.key];
            if (f.required && isEmpty(v)) err(id, `${f.label} is required`);
            if (isEmpty(v)) continue;
            if (f.type === 'number') {
              const e = checkNumber(v, -1e12, 1e12);
              if (e) err(id, `${f.label} ${e}`);
            } else if (f.type === 'select' && f.options && typeof v === 'string' && !v.includes('{{') && !f.options.some((o) => o.value === v)) err(id, `${f.label} must be one of ${f.options.map((o) => o.value).join(', ')}`);
            checkTemplateValue(id, f.label, v);
          }
          if (a.connection && !a.connectionOptional && !step.connectionId) err(id, `Choose a ${CONNECTION_INFO[a.connection].label} connection`);
          if (step.connectionId && opts.connections) {
            const kind = opts.connections.get(step.connectionId);
            if (!kind) err(id, 'The connection no longer exists');
            else if (a.connection && kind !== a.connection) err(id, `The connection must be a ${CONNECTION_INFO[a.connection].label} connection`);
          }
          break;
        }
        case 'if':
          checkExpr(id, 'Condition', step.condition);
          break;
        case 'switch':
          checkExpr(id, 'Value', step.value);
          if (!step.cases?.length) err(id, 'Add at least one case');
          break;
        case 'foreach': {
          checkExpr(id, 'Items', step.items);
          const c = step.concurrency ?? 1;
          if (!Number.isInteger(c) || c < 1 || c > WORKFLOW_LIMITS.maxConcurrency) err(id, `Concurrency must be between 1 and ${WORKFLOW_LIMITS.maxConcurrency}`);
          if (!step.steps?.length) warn(id, 'The loop body is empty');
          break;
        }
        case 'parallel':
          if (!step.branches?.length) err(id, 'Add at least one branch');
          break;
        case 'wait':
          if (step.until?.trim()) checkExpr(id, 'Until', step.until, true);
          else {
            const e = checkNumber(step.seconds, 0, WORKFLOW_LIMITS.maxWaitSec);
            if (e) err(id, `Duration ${e}`);
          }
          break;
        case 'approval': {
          if (!step.message?.trim()) err(id, 'The approval needs a message');
          else checkTemplateValue(id, 'Message', step.message);
          if (step.title) checkTemplateValue(id, 'Title', step.title);
          const e = checkNumber(step.timeoutSec ?? 3600, 1, WORKFLOW_LIMITS.maxApprovalSec);
          if (e) err(id, `Timeout ${e}`);
          if (step.onTimeout && !['reject', 'approve'].includes(step.onTimeout)) err(id, 'Unknown timeout behaviour');
          break;
        }
        case 'script': {
          if (!opts.allowScripts) err(id, 'Only admins can add or change script steps');
          if (!step.code?.trim()) err(id, 'The script is empty');
          else if (step.code.length > 20_000) err(id, 'The script is longer than 20,000 characters');
          const e = checkNumber(step.timeoutSec ?? 1, 0.01, WORKFLOW_LIMITS.maxScriptSec);
          if (e) err(id, `Time limit ${e}`);
          break;
        }
        case 'stop':
          if (!['succeeded', 'failed', 'cancelled'].includes(step.status)) err(id, 'Choose how the run ends');
          if (step.message) checkTemplateValue(id, 'Message', step.message);
          break;
      }
      for (const c of childLists(step)) visit(c.steps, depth + 1);
    }
  };
  visit(def.steps, 0);
  if (count > WORKFLOW_LIMITS.maxSteps) err('trigger', `A workflow can have at most ${WORKFLOW_LIMITS.maxSteps} steps`);

  // References to steps that don't exist are almost always typos.
  const refsOf = (step: WorkflowStep): string[] => {
    const refs: string[] = [];
    const exprRefs = (src?: string) => {
      if (!src) return;
      if (src.includes('{{')) templateRefs(src, refs);
      else {
        try {
          expressionRefs(parseExpression(src), refs);
        } catch {
          // reported above
        }
      }
    };
    if (step.kind === 'action') templateRefs(step.inputs, refs);
    if (step.kind === 'if') exprRefs(step.condition);
    if (step.kind === 'switch') exprRefs(step.value);
    if (step.kind === 'foreach') exprRefs(step.items);
    if (step.kind === 'approval') templateRefs([step.message, step.title], refs);
    if (step.kind === 'wait') templateRefs([step.until, step.seconds], refs);
    if (step.kind === 'stop') templateRefs(step.message, refs);
    return refs;
  };
  walkSteps(def.steps, (step) => {
    for (const ref of refsOf(step)) {
      const m = /^steps\.([^.]+)/.exec(ref);
      if (m && !ids.has(m[1]!)) err(step.id, `Unknown step "${m[1]}" in steps.${m[1]}`);
      if (m && m[1] === step.id) err(step.id, 'A step cannot read its own output');
    }
  });
  return issues;
}

export const hasErrors = (issues: ValidationIssue[]) => issues.some((i) => i.level === 'error');

/** Values of a manual-run form checked against the trigger inputs; returns the cleaned values or throws a message. */
export function coerceInputs(fields: InputField[] | undefined, raw: Record<string, unknown> | undefined): { values: Record<string, unknown>; errors: string[] } {
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const f of fields ?? []) {
    let v = raw?.[f.key];
    if (v === undefined || v === null || v === '') v = f.default ?? undefined;
    if (v === undefined || v === null || v === '') {
      if (f.required) errors.push(`${f.label || f.key} is required`);
      continue;
    }
    if (f.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) errors.push(`${f.label || f.key} must be a number`);
      else values[f.key] = n;
    } else if (f.type === 'boolean') values[f.key] = v === true || v === 'true' || v === 1 || v === '1';
    else {
      const s = String(v).slice(0, 10_000);
      if (f.type === 'select' && f.options?.length && !f.options.includes(s)) errors.push(`${f.label || f.key} must be one of ${f.options.join(', ')}`);
      else values[f.key] = s;
    }
  }
  return { values, errors };
}

export function emptyDefinition(type: WorkflowTriggerType = 'manual'): WorkflowDefinition {
  const trigger: WorkflowTrigger = { type };
  if (type === 'alert') trigger.events = ['created'];
  if (type === 'incident') trigger.events = ['declared'];
  if (type === 'monitor') trigger.states = ['down'];
  if (type === 'schedule') Object.assign(trigger, { cron: '0 9 * * 1-5', timezone: 'UTC' });
  if (type === 'manual') trigger.inputs = [];
  return { trigger, steps: [], settings: { maxConcurrentRuns: 5 } };
}
