// Starting points for common remediation workflows. Each template is built against the current
// setup (first notification channel, matching connections) so most need no editing.
import type { ConnectionKind, WorkflowDefinition, WorkflowTemplateInfo, WorkflowTriggerType } from '../shared/workflows';

export interface TemplateEnv {
  /** Channels to notify (the first one configured, when any). */
  channelIds: string[];
  /** A connection id per kind, when one exists. */
  connections: Partial<Record<ConnectionKind, string>>;
}

export interface TemplateResult {
  name: string;
  description: string;
  tags: string[];
  runbook: boolean;
  definition: WorkflowDefinition;
}

interface Template {
  key: string;
  name: string;
  summary: string;
  category: WorkflowTemplateInfo['category'];
  triggerType: WorkflowTriggerType;
  connections: ConnectionKind[];
  build(env: TemplateEnv): TemplateResult;
}

const conn = (env: TemplateEnv, kind: ConnectionKind) => env.connections[kind] ?? null;

const TEMPLATES: Template[] = [
  {
    key: 'restart-on-error-rate',
    name: 'Restart a deployment on high error rate',
    summary: 'When a critical alert mentions errors, confirm the error volume in logs, ask an on-call responder for approval, roll the deployment and check that errors drop.',
    category: 'Remediation',
    triggerType: 'alert',
    connections: ['kubernetes'],
    build: (env) => ({
      name: 'Restart deployment on high error rate',
      description: 'Confirms the error spike in logs, asks for approval, restarts the Kubernetes deployment of the alerting service and verifies the error volume afterwards.',
      tags: ['remediation', 'kubernetes'],
      runbook: false,
      definition: {
        trigger: { type: 'alert', events: ['created'], severities: ['critical', 'high'], condition: "trigger.alert.summary | lower | contains('error')" },
        steps: [
          {
            id: 'errors',
            kind: 'action',
            name: 'Count errors in the last 15 minutes',
            action: 'opsvorn.query',
            inputs: { source: 'logs', query: 'service:{{trigger.service.name | lower}} status:error', windowMinutes: 15, reducer: 'sum' },
            onError: 'continue',
          },
          {
            id: 'worth_it',
            kind: 'if',
            name: 'Enough errors to act?',
            condition: '(steps.errors.output.value ?? 0) >= 20',
            then: [
              {
                id: 'approve',
                kind: 'approval',
                name: 'Ask before restarting',
                title: 'Restart {{trigger.service.name}}?',
                message:
                  'Alert #{{trigger.alert.id}}: {{trigger.alert.summary}}\n{{steps.errors.output.value}} error log lines in the last 15 minutes. Approve to run a rollout restart of deployment {{trigger.service.name | lower}}.',
                approverIds: [],
                channelIds: env.channelIds,
                timeoutSec: 900,
                onTimeout: 'reject',
              },
              {
                id: 'restart',
                kind: 'action',
                name: 'Rollout restart',
                action: 'k8s.restart',
                connectionId: conn(env, 'kubernetes'),
                inputs: { kind: 'deployment', name: '{{trigger.service.name | lower}}', namespace: '' },
                retry: { attempts: 2, backoffSec: 10 },
              },
              { id: 'settle', kind: 'wait', name: 'Let the new pods settle', seconds: 120 },
              {
                id: 'after',
                kind: 'action',
                name: 'Count errors since the restart',
                action: 'opsvorn.query',
                inputs: { source: 'logs', query: 'service:{{trigger.service.name | lower}} status:error', windowMinutes: 2, reducer: 'sum' },
                onError: 'continue',
              },
              {
                id: 'note',
                kind: 'action',
                name: 'Record the result on the alert',
                action: 'opsvorn.alert.note',
                inputs: {
                  alertId: '{{trigger.alert.id}}',
                  message:
                    'Workflow run #{{run.number}} restarted deployment {{trigger.service.name | lower}} (approved by {{steps.approve.output.decidedBy}}). Errors: {{steps.errors.output.value}} in the 15 minutes before, {{steps.after.output.value ?? "unknown"}} in the 2 minutes after.',
                },
              },
            ],
            else: [
              {
                id: 'skip_note',
                kind: 'action',
                action: 'opsvorn.alert.note',
                name: 'Explain why nothing was restarted',
                inputs: { alertId: '{{trigger.alert.id}}', message: 'Workflow run #{{run.number}}: only {{steps.errors.output.value ?? 0}} error log lines in 15 minutes, so no restart was proposed.' },
              },
            ],
          },
        ],
        settings: { maxConcurrentRuns: 2, notifyOnFailure: env.channelIds },
      },
    }),
  },
  {
    key: 'alert-enrichment',
    name: 'Enrich new alerts with logs and recent deploys',
    summary: 'Gather the top error messages, recent deploys and flag changes, and who is on call, then add them to the alert as a note so the responder starts with context.',
    category: 'Context',
    triggerType: 'alert',
    connections: [],
    build: () => ({
      name: 'Enrich new alerts',
      description: 'Adds the top error log messages, the latest deploys and flag changes of the service, and the current on-call to every new critical or high alert.',
      tags: ['context', 'triage'],
      runbook: false,
      definition: {
        trigger: { type: 'alert', events: ['created'], severities: ['critical', 'high'] },
        steps: [
          {
            id: 'gather',
            kind: 'parallel',
            name: 'Gather context',
            branches: [
              {
                name: 'Error logs',
                steps: [
                  {
                    id: 'logs',
                    kind: 'action',
                    action: 'opsvorn.logs.search',
                    inputs: { query: 'service:{{trigger.service.name | lower}} status:error', windowMinutes: 30, limit: 100 },
                    onError: 'continue',
                  },
                ],
              },
              {
                name: 'Recent changes',
                steps: [
                  {
                    id: 'changes',
                    kind: 'action',
                    action: 'opsvorn.changes.recent',
                    inputs: { service: '{{trigger.service.name | lower}}', kinds: ['deployment', 'feature_flag', 'config'], windowMinutes: 240, limit: 5 },
                    onError: 'continue',
                  },
                ],
              },
              { name: 'On call', steps: [{ id: 'oncall', kind: 'action', action: 'opsvorn.oncall', inputs: {}, onError: 'continue' }] },
            ],
          },
          {
            id: 'note',
            kind: 'action',
            name: 'Add the context to the alert',
            action: 'opsvorn.alert.note',
            inputs: {
              alertId: '{{trigger.alert.id}}',
              message:
                "Context gathered by run #{{run.number}}:\n• {{steps.logs.output.count ?? 0}} error log lines in 30 min. Most frequent: {{steps.logs.output.top | pluck('message') | first | default('none')}}\n• Changes in the last 4 h: {{steps.changes.output.changes | pluck('title') | join('; ') | default('none')}}\n• {{steps.oncall.output.text | default('On-call unknown')}}",
            },
          },
        ],
        settings: { maxConcurrentRuns: 10 },
      },
    }),
  },
  {
    key: 'auto-declare-tier1',
    name: 'Declare an incident for critical alerts on tier-1 services',
    summary: 'Critical alerts on services marked as critical tier open an incident right away, link the alert and tell the incident channel.',
    category: 'Incident response',
    triggerType: 'alert',
    connections: [],
    build: (env) => ({
      name: 'Auto-declare for tier-1 critical alerts',
      description: 'Declares a SEV-1 incident for critical alerts on tier-1 (critical tier) services and links the alert.',
      tags: ['incident', 'tier-1'],
      runbook: false,
      definition: {
        trigger: { type: 'alert', events: ['created'], severities: ['critical'], condition: "trigger.service.tier == 'critical'" },
        steps: [
          {
            id: 'declare',
            kind: 'action',
            name: 'Declare the incident',
            action: 'opsvorn.incident.declare',
            inputs: {
              title: '{{trigger.service.name}}: {{trigger.alert.summary}}',
              severity: 'SEV-1',
              summary: 'Declared automatically from alert #{{trigger.alert.id}} on {{trigger.service.name}} (tier-1).',
              serviceIds: ['{{trigger.service.id}}'],
              alertIds: ['{{trigger.alert.id}}'],
              notifyChannelIds: env.channelIds,
            },
          },
          {
            id: 'timeline',
            kind: 'action',
            name: 'Note how it started',
            action: 'opsvorn.incident.note',
            inputs: { incident: '{{steps.declare.output.incidentId}}', body: 'Opened by workflow run #{{run.number}} from alert #{{trigger.alert.id}}.', url: '{{trigger.alert.url}}', starred: true },
          },
        ],
        settings: { maxConcurrentRuns: 5 },
      },
    }),
  },
  {
    key: 'flag-rollback',
    name: 'Roll back a feature flag',
    summary: 'A runbook responders run from an alert: find the latest flag change of the service, ask for approval and turn the flag off through your flag service API.',
    category: 'Remediation',
    triggerType: 'manual',
    connections: ['http'],
    build: (env) => ({
      name: 'Roll back the latest feature flag',
      description: 'Finds the most recent feature flag change of a service, asks for approval, turns the flag off through the flag service and records the rollback as a change event.',
      tags: ['remediation', 'feature-flags'],
      runbook: true,
      definition: {
        trigger: {
          type: 'manual',
          inputs: [
            { key: 'service', label: 'Service', type: 'string', required: true, help: 'Telemetry service name (as in change events), for example checkout.' },
            { key: 'flag', label: 'Flag key', type: 'string', help: 'Leave empty to use the most recent flag change.' },
            { key: 'reason', label: 'Reason', type: 'text' },
          ],
        },
        steps: [
          {
            id: 'changes',
            kind: 'action',
            name: 'Find recent flag changes',
            action: 'opsvorn.changes.recent',
            inputs: { service: '{{inputs.service}}', kinds: ['feature_flag'], windowMinutes: 1440, limit: 5 },
          },
          {
            id: 'pick',
            kind: 'action',
            name: 'Choose the flag',
            action: 'util.set',
            inputs: { values: { flag: "{{inputs.flag || (steps.changes.output.changes[0].tags.flag ?? '')}}" } },
          },
          {
            id: 'found',
            kind: 'if',
            name: 'Is there a flag to roll back?',
            condition: "steps.pick.output.flag != ''",
            then: [
              {
                id: 'approve',
                kind: 'approval',
                name: 'Ask before turning it off',
                title: 'Turn off {{steps.pick.output.flag}}?',
                message: '{{trigger.user.name}} wants to turn off feature flag {{steps.pick.output.flag}} for {{inputs.service}}. Reason: {{inputs.reason | default("none given")}}',
                approverIds: [],
                channelIds: env.channelIds,
                timeoutSec: 1800,
                onTimeout: 'reject',
              },
              {
                id: 'rollback',
                kind: 'action',
                name: 'Turn the flag off',
                action: 'http.request',
                connectionId: conn(env, 'http'),
                inputs: { method: 'PATCH', url: '/flags/{{steps.pick.output.flag | urlencode}}', body: { enabled: false, reason: '{{inputs.reason}}', actor: 'opsvorn-workflow' }, expectStatus: '2xx' },
                retry: { attempts: 2, backoffSec: 3 },
              },
              {
                id: 'record',
                kind: 'action',
                name: 'Record the change',
                action: 'opsvorn.changes.record',
                inputs: {
                  kind: 'feature_flag',
                  title: 'Rolled back {{steps.pick.output.flag}}',
                  text: 'Turned off by workflow run #{{run.number}}, approved by {{steps.approve.output.decidedBy}}.',
                  service: '{{inputs.service}}',
                  tags: { flag: '{{steps.pick.output.flag}}' },
                },
              },
            ],
            else: [{ id: 'nothing', kind: 'stop', status: 'succeeded', message: 'No feature flag changes in the last 24 hours.' }],
          },
        ],
        settings: { maxConcurrentRuns: 1 },
      },
    }),
  },
  {
    key: 'oncall-summary',
    name: 'Daily on-call summary',
    summary: 'Every weekday morning, post who is on call with the open alerts and active incidents to a channel.',
    category: 'Reporting',
    triggerType: 'schedule',
    connections: [],
    build: (env) => ({
      name: 'Daily on-call summary',
      description: 'Posts who is on call, open alerts and active incidents every weekday at 09:00.',
      tags: ['on-call', 'reporting'],
      runbook: false,
      definition: {
        trigger: { type: 'schedule', cron: '0 9 * * 1-5', timezone: 'UTC' },
        steps: [
          { id: 'oncall', kind: 'action', name: 'Who is on call', action: 'opsvorn.oncall', inputs: {} },
          {
            id: 'post',
            kind: 'action',
            name: 'Post the summary',
            action: 'opsvorn.notify',
            inputs: { channelIds: env.channelIds, title: 'On call today', text: '{{steps.oncall.output.text}}', url: '/schedules' },
          },
        ],
        settings: { maxConcurrentRuns: 1 },
      },
    }),
  },
];

const EMPTY_ENV: TemplateEnv = { channelIds: [], connections: {} };

export function listTemplates(): WorkflowTemplateInfo[] {
  return TEMPLATES.map((t) => {
    const built = t.build(EMPTY_ENV);
    return { key: t.key, name: t.name, summary: t.summary, category: t.category, triggerType: t.triggerType, connections: t.connections, tags: built.tags, runbook: built.runbook, definition: built.definition };
  });
}

export function buildTemplate(key: string, env: TemplateEnv): TemplateResult | null {
  const t = TEMPLATES.find((x) => x.key === key);
  return t ? t.build(env) : null;
}
