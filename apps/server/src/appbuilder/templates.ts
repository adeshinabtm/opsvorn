// Starter apps. Each one is an ordinary definition (lint-clean, so it can be published as is)
// built from the same components and providers users have in the editor.
import type { AppComponent, AppDefinition, AppEventAction, AppQuery, AppTableColumn, AppTemplateInfo } from '../shared/appbuilder';

type Box = [x: number, y: number, w: number, h: number];

function c(id: string, type: string, [x, y, w, h]: Box, props: Record<string, unknown>, extra: Partial<AppComponent> = {}): AppComponent {
  return { id, type, layout: { x, y, w, h }, props, ...extra };
}

const on = (event: string, ...actions: AppEventAction[]) => ({ events: [{ event, actions }] });
const run = (query: string, more: Partial<Extract<AppEventAction, { type: 'run' }>> = {}): AppEventAction => ({ type: 'run', query, ...more });
const refresh = (...queries: string[]): AppEventAction => ({ type: 'refresh', queries });
const toast = (message: string, tone: 'info' | 'success' | 'warning' | 'danger' = 'success'): AppEventAction => ({ type: 'toast', message, tone });
const col = (key: string, label: string, format?: AppTableColumn['format'], template?: string): AppTableColumn => ({
  key,
  label,
  ...(format ? { format } : {}),
  ...(template ? { template } : {}),
});

function q(id: string, provider: string, inputs: Record<string, unknown>, trigger: AppQuery['trigger'], extra: Partial<AppQuery> = {}): AppQuery {
  return { id, provider, inputs, trigger, ...extra };
}

interface Template {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  build(): AppDefinition;
}

const alertTriage: Template = {
  id: 'alert-triage',
  name: 'Alert triage console',
  description: 'Filter open alerts, then acknowledge, escalate or resolve several at once. Offered on alert pages.',
  icon: 'Siren',
  category: 'On-call',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 12, 2], { content: '## Alert triage\nOpen alerts across your services. Select rows to act on several at once.' }),
      c('contextBanner', 'text', [0, 2, 12, 1], { content: "{{ 'Opened from alert #' + context.alert.id + ': ' + context.alert.summary }}", markdown: false, tone: 'info' }, { hidden: '{{ !context.alert }}' }),
      c('statusFilter', 'select', [0, 3, 3, 2], { label: 'Status', options: "{{ ['open', 'triggered', 'acknowledged', 'resolved', 'all'] }}", defaultValue: 'open' }),
      c('severityFilter', 'select', [3, 3, 3, 2], {
        label: 'Severity',
        options: "{{ [{value: '', label: 'Any severity'}, {value: 'critical', label: 'Critical'}, {value: 'high', label: 'High'}, {value: 'warning', label: 'Warning'}, {value: 'info', label: 'Info'}] }}",
        defaultValue: '',
      }),
      c('search', 'textInput', [6, 3, 4, 2], { label: 'Search', placeholder: 'Text in the summary' }),
      c('refreshButton', 'button', [10, 3, 2, 2], { label: 'Refresh', variant: 'secondary' }, on('click', refresh('alerts'))),
      c('matchingStat', 'stat', [0, 5, 3, 3], { label: 'Matching alerts', value: '{{ alerts.data.length }}' }),
      c('criticalStat', 'stat', [3, 5, 3, 3], { label: 'Critical', value: "{{ alerts.data.count(a => a.severity == 'critical') }}", critAbove: '{{ 0 }}' }),
      c('unackedStat', 'stat', [6, 5, 3, 3], { label: 'Not acknowledged', value: "{{ alerts.data.count(a => a.status == 'triggered') }}", warnAbove: '{{ 0 }}' }),
      c('servicesStat', 'stat', [9, 5, 3, 3], { label: 'Services affected', value: "{{ alerts.data.pluck('serviceName').compact().unique().length }}" }),
      c(
        'alertsTable',
        'table',
        [0, 8, 12, 9],
        {
          data: '{{ alerts.data }}',
          columns: [
            col('id', '#'),
            col('severity', 'Severity', 'badge'),
            col('status', 'Status', 'badge'),
            col('summary', 'Summary'),
            col('serviceName', 'Service'),
            col('createdAt', 'Opened', 'relative'),
            col('acknowledgedBy', 'Acknowledged by'),
          ],
          rowKey: 'id',
          pageSize: 12,
          selection: 'multi',
          rowActions: [{ value: 'open', label: 'Open' }],
          emptyText: 'No alerts match',
        },
        on('rowAction', { type: 'openUrl', url: '{{ event.row.url }}', when: "{{ event.action == 'open' }}" }),
      ),
      c(
        'ackButton',
        'button',
        [0, 17, 3, 1],
        { label: "{{ alertsTable.selectedRows.length ? 'Acknowledge ' + alertsTable.selectedRows.length : 'Acknowledge' }}", disabled: '{{ !alertsTable.selectedRows.length && !context.alert }}' },
        on('click', run('ack')),
      ),
      c(
        'escalateButton',
        'button',
        [3, 17, 3, 1],
        { label: 'Escalate', variant: 'secondary', tooltip: 'Moves the alert to the next escalation step', disabled: '{{ alertsTable.selectedRows.length != 1 && !context.alert }}' },
        on('click', run('escalate')),
      ),
      c(
        'resolveButton',
        'button',
        [6, 17, 3, 1],
        { label: 'Resolve…', variant: 'danger', disabled: '{{ !alertsTable.selectedRows.length && !context.alert }}' },
        on('click', { type: 'openModal', modal: 'resolveModal' }),
      ),
      c('resolveModal', 'modal', [0, 18, 6, 6], { title: 'Resolve alerts', size: 'md' }),
      c('resolveSummary', 'text', [0, 0, 12, 1], { content: "{{ 'Resolving ' + (alertsTable.selectedRows.length || 1) + ' alert(s); paging stops for them.' }}", markdown: false }, { parent: 'resolveModal' }),
      c('resolveNote', 'textarea', [0, 1, 12, 3], { label: 'Resolution note', placeholder: 'What fixed it?' }, { parent: 'resolveModal' }),
      c(
        'confirmResolve',
        'button',
        [8, 4, 4, 1],
        { label: 'Resolve', variant: 'danger' },
        { parent: 'resolveModal', ...on('click', run('resolve', { onSuccess: [{ type: 'closeModal', modal: 'resolveModal' }, { type: 'setValue', component: 'resolveNote', value: '' }] })) },
      ),
    ],
    queries: [
      q('alerts', 'opsvorn.alerts.list', { status: "{{ statusFilter.value || 'open' }}", severity: '{{ severityFilter.value }}', q: '{{ search.value }}', limit: 200 }, 'change', {
        description: 'Alerts matching the filters',
      }),
      q('ack', 'opsvorn.alert.ack', { alertIds: "{{ alertsTable.selectedRows.pluck('id') }}" }, 'manual', {
        description: 'Acknowledges the selected alerts (or the alert the app was opened from)',
        onSuccess: [toast('Acknowledged'), refresh('alerts')],
      }),
      q('escalate', 'opsvorn.alert.escalate', { alertId: '{{ alertsTable.selectedRow.id }}' }, 'manual', {
        confirm: { required: true, title: 'Escalate alert', message: 'Escalate alert #{{ alertsTable.selectedRow.id ?? context.alert.id }} to the next step of its escalation policy?' },
        onSuccess: [toast('Escalated'), refresh('alerts')],
      }),
      q('resolve', 'opsvorn.alert.resolve', { alertIds: "{{ alertsTable.selectedRows.pluck('id') }}", note: '{{ resolveNote.value }}' }, 'manual', {
        onSuccess: [toast('Resolved'), refresh('alerts')],
      }),
    ],
    state: [],
    settings: { maxWidth: 'wide', launch: { alerts: true } },
  }),
};

const incidentCommander: Template = {
  id: 'incident-commander',
  name: 'Incident commander panel',
  description: 'One screen for the incident commander: facts, who is on call, status updates, timeline notes and paging more responders. Offered on incident pages.',
  icon: 'ShieldAlert',
  category: 'Incidents',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 8, 2], { content: "{{ incident.data ? '## ' + incident.data.key + ' · ' + incident.data.title : '## Incident commander' }}" }),
      c('incidentPicker', 'select', [8, 0, 4, 2], {
        label: 'Incident',
        options: "{{ incidents.data.map(i => ({value: i.id, label: i.key + ' · ' + i.title})) }}",
        defaultValue: "{{ context.incident.id ?? incidents.data[0].id ?? '' }}",
        placeholder: 'Choose an open incident',
      }),
      c('severityBadge', 'statusBadge', [0, 2, 2, 1], { value: "{{ incident.data.severity ?? 'unknown' }}", mapping: { 'SEV-1': 'danger', 'SEV-2': 'danger', 'SEV-3': 'warning', 'SEV-4': 'info', 'SEV-5': 'info' } }),
      c('incidentStatus', 'statusBadge', [2, 2, 2, 1], {
        value: "{{ incident.data.status ?? 'unknown' }}",
        mapping: { investigating: 'danger', identified: 'warning', monitoring: 'info', resolved: 'success' },
      }),
      c('openIncident', 'button', [10, 2, 2, 1], { label: 'Open incident', variant: 'ghost', disabled: '{{ !incident.data }}' }, on('click', { type: 'openUrl', url: '{{ incident.data.url }}' })),
      c('facts', 'keyValue', [0, 3, 6, 6], {
        data: "{{ incident.data ? [{label: 'Commander', value: incident.data.commander.name ?? 'Nobody'}, {label: 'State', value: incident.data.state}, {label: 'Services', value: incident.data.services.pluck('name').join(', ')}, {label: 'Linked alerts', value: incident.data.alertCount}, {label: 'Responders', value: incident.data.responderCount}, {label: 'Declared', value: incident.data.declaredAt.ago()}] : [] }}",
      }),
      c('onCallNow', 'onCall', [6, 3, 6, 6], { data: '{{ oncall.data }}' }),
      c('updates', 'list', [0, 9, 6, 8], {
        data: '{{ incident.data.updates }}',
        title: "{{ item.status.capitalize() + ': ' + item.message }}",
        subtitle: "{{ item.createdAt.ago() + (item.author ? ' · ' + item.author : '') }}",
        emptyText: 'No status updates yet',
      }),
      c('statusForm', 'form', [6, 9, 6, 8], { title: 'Post a status update', submitLabel: 'Post update', disabled: '{{ !incident.data }}' }, on('submit', run('postStatus'))),
      c(
        'newStatus',
        'select',
        [0, 0, 12, 2],
        { label: 'Status', options: "{{ ['investigating', 'identified', 'monitoring', 'resolved'] }}", defaultValue: "{{ incident.data.status ?? 'investigating' }}", required: true },
        { parent: 'statusForm' },
      ),
      c('statusMessage', 'textarea', [0, 2, 12, 3], { label: 'Message', placeholder: 'What changed? Customers may see this.', required: true }, { parent: 'statusForm' }),
      c('noteInput', 'textInput', [0, 17, 6, 2], { label: 'Timeline note', placeholder: 'Add a note to the timeline' }, on('submit', run('addNote'))),
      c('addNoteButton', 'button', [6, 17, 2, 2], { label: 'Add note', variant: 'secondary', disabled: '{{ !noteInput.value || !incident.data }}' }, on('click', run('addNote'))),
      c('pageButton', 'button', [9, 17, 3, 2], { label: 'Page responders…', variant: 'danger', disabled: '{{ !incident.data }}' }, on('click', { type: 'openModal', modal: 'pageModal' })),
      c('pageModal', 'modal', [0, 19, 6, 9], { title: 'Page more responders', size: 'md' }),
      c('pagePolicies', 'multiselect', [0, 0, 12, 2], { label: 'Escalation policies', options: '{{ policies.data }}', valueKey: 'id', labelKey: 'name' }, { parent: 'pageModal' }),
      c('pageUsers', 'multiselect', [0, 2, 12, 2], { label: 'People', options: '{{ people.data }}', valueKey: 'id', labelKey: 'name' }, { parent: 'pageModal' }),
      c('pageMessage', 'textarea', [0, 4, 12, 3], { label: 'Message', defaultValue: "{{ 'Help needed on ' + (incident.data.key ?? 'the incident') + ': ' + (incident.data.title ?? '') }}" }, { parent: 'pageModal' }),
      c(
        'sendPage',
        'button',
        [8, 7, 4, 1],
        { label: 'Page now', variant: 'danger', disabled: '{{ !pagePolicies.value.length && !pageUsers.value.length }}' },
        { parent: 'pageModal', ...on('click', run('pageResponders', { onSuccess: [{ type: 'closeModal', modal: 'pageModal' }] })) },
      ),
    ],
    queries: [
      q('incidents', 'opsvorn.incidents.list', { status: 'open', limit: 100 }, 'load'),
      q('incident', 'opsvorn.incident.get', { incident: '{{ incidentPicker.value }}' }, 'change'),
      q('oncall', 'opsvorn.oncall.now', {}, 'interval', { intervalSeconds: 60 }),
      q('policies', 'opsvorn.policies.list', {}, 'load'),
      q('people', 'opsvorn.users.list', { limit: 500 }, 'load'),
      q('postStatus', 'opsvorn.incident.status', { incident: '{{ incident.data.id }}', status: '{{ newStatus.value }}', message: '{{ statusMessage.value }}' }, 'manual', {
        onSuccess: [toast('Status update posted'), { type: 'resetForm', form: 'statusForm' }, refresh('incident')],
      }),
      q('addNote', 'opsvorn.incident.note', { incident: '{{ incident.data.id }}', body: '{{ noteInput.value }}' }, 'manual', {
        onSuccess: [toast('Note added'), { type: 'setValue', component: 'noteInput', value: '' }],
      }),
      q('pageResponders', 'opsvorn.incident.page', { incident: '{{ incident.data.id }}', policyIds: '{{ pagePolicies.value }}', userIds: '{{ pageUsers.value }}', message: '{{ pageMessage.value }}' }, 'manual', {
        confirm: { required: true, title: 'Page responders', message: 'Page {{ pagePolicies.value.length }} escalation policies and {{ pageUsers.value.length }} people about {{ incident.data.key }} now?' },
        onSuccess: [toast('Responders paged')],
      }),
    ],
    state: [],
    settings: { maxWidth: 'wide', launch: { incidents: true } },
  }),
};

const maintenance: Template = {
  id: 'maintenance-window',
  name: 'Maintenance window scheduler',
  description: 'Pick monitors, set a duration and start a maintenance window that suppresses their alerts; pause, resume or check monitors too.',
  icon: 'CalendarClock',
  category: 'Monitors',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 12, 2], { content: '## Maintenance windows\nSilence monitors before planned work: select them, set a duration and start the window. Their alerts are suppressed until it ends.' }),
      c('search', 'textInput', [0, 2, 4, 2], { label: 'Search monitors', placeholder: 'Name' }),
      c('statusFilter', 'select', [4, 2, 3, 2], {
        label: 'Status',
        options: "{{ [{value: '', label: 'Any status'}, {value: 'up', label: 'Up'}, {value: 'down', label: 'Down'}, {value: 'degraded', label: 'Degraded'}, {value: 'paused', label: 'Paused'}, {value: 'maintenance', label: 'In maintenance'}] }}",
        defaultValue: '',
      }),
      c(
        'monitorsTable',
        'table',
        [0, 4, 8, 11],
        {
          data: '{{ monitors.data }}',
          columns: [col('name', 'Monitor'), col('type', 'Type'), col('status', 'Status', 'badge'), col('serviceName', 'Service'), col('latencyMs', 'Latency', 'duration'), col('lastCheckAt', 'Last check', 'relative')],
          rowKey: 'id',
          pageSize: 10,
          selection: 'multi',
          emptyText: 'No monitors match',
        },
      ),
      c('windowForm', 'form', [8, 4, 4, 11], { title: 'Schedule a window', submitLabel: 'Start maintenance', disabled: '{{ !monitorsTable.selectedRows.length }}' }, on('submit', run('createWindow'))),
      c('selectedCount', 'text', [0, 0, 12, 1], { content: "{{ monitorsTable.selectedRows.length + ' monitor(s) selected' }}", markdown: false, tone: 'muted' }, { parent: 'windowForm' }),
      c('windowTitle', 'textInput', [0, 1, 12, 2], { label: 'Title', defaultValue: 'Planned maintenance', required: true }, { parent: 'windowForm' }),
      c('windowMinutes', 'numberInput', [0, 3, 12, 2], { label: 'Duration (minutes)', defaultValue: '{{ 60 }}', min: '{{ 5 }}', max: '{{ 10080 }}', step: 15, required: true }, { parent: 'windowForm' }),
      c('windowNotes', 'textarea', [0, 5, 12, 3], { label: 'Description', placeholder: 'What is being done, and who to contact' }, { parent: 'windowForm' }),
      c('pauseButton', 'button', [0, 15, 2, 1], { label: 'Pause', variant: 'secondary', disabled: '{{ !monitorsTable.selectedRows.length }}' }, on('click', run('pauseMonitors'))),
      c('resumeButton', 'button', [2, 15, 2, 1], { label: 'Resume', variant: 'secondary', disabled: '{{ !monitorsTable.selectedRows.length }}' }, on('click', run('resumeMonitors'))),
      c('checkButton', 'button', [4, 15, 2, 1], { label: 'Check now', variant: 'ghost', disabled: '{{ monitorsTable.selectedRows.length != 1 }}' }, on('click', run('checkNow'))),
    ],
    queries: [
      q('monitors', 'opsvorn.monitors.list', { q: '{{ search.value }}', status: '{{ statusFilter.value }}', limit: 200 }, 'change'),
      q(
        'createWindow',
        'opsvorn.maintenance.create',
        { monitorIds: "{{ monitorsTable.selectedRows.pluck('id') }}", minutes: '{{ windowMinutes.value }}', title: '{{ windowTitle.value }}', description: '{{ windowNotes.value }}' },
        'manual',
        {
          confirm: { required: true, title: 'Start maintenance', message: 'Suppress alerts from {{ monitorsTable.selectedRows.length }} monitor(s) for {{ windowMinutes.value }} minutes?' },
          onSuccess: [toast('Maintenance window started'), { type: 'resetForm', form: 'windowForm' }, refresh('monitors')],
        },
      ),
      q('pauseMonitors', 'opsvorn.monitor.pause', { monitorIds: "{{ monitorsTable.selectedRows.pluck('id') }}" }, 'manual', {
        confirm: { required: true, title: 'Pause monitors', message: 'Stop checking {{ monitorsTable.selectedRows.length }} monitor(s) until they are resumed?' },
        onSuccess: [toast('Paused'), refresh('monitors')],
      }),
      q('resumeMonitors', 'opsvorn.monitor.resume', { monitorIds: "{{ monitorsTable.selectedRows.pluck('id') }}" }, 'manual', { onSuccess: [toast('Resumed'), refresh('monitors')] }),
      q('checkNow', 'opsvorn.monitor.check', { monitorId: '{{ monitorsTable.selectedRow.id }}', wait: true }, 'manual', {
        timeoutMs: 60_000,
        onSuccess: [toast('Check finished', 'info'), refresh('monitors')],
      }),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const overrideRequest: Template = {
  id: 'oncall-override',
  name: 'On-call override request',
  description: 'Ask to join or take over an on-call schedule; an admin approves the request before the override is created.',
  icon: 'CalendarClock',
  category: 'On-call',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 8, 2], { content: '## Request on-call cover\nAsk to join a schedule or replace someone on it. An admin approves the request before the override is created.' }),
      c('onCallNow', 'onCall', [8, 0, 4, 10], { data: '{{ oncall.data }}' }),
      c('requestForm', 'form', [0, 2, 8, 13], { title: 'Cover request', submitLabel: 'Request approval' }, on('submit', run('requestOverride'))),
      c('scheduleSelect', 'select', [0, 0, 12, 2], { label: 'Schedule', options: '{{ schedules.data }}', valueKey: 'id', labelKey: 'name', required: true }, { parent: 'requestForm' }),
      c(
        'overrideType',
        'select',
        [0, 2, 6, 2],
        { label: 'Type', options: "{{ [{value: 'add', label: 'Add me alongside'}, {value: 'replace', label: 'Replace someone'}] }}", defaultValue: 'add' },
        { parent: 'requestForm' },
      ),
      c(
        'coveredUser',
        'select',
        [6, 2, 6, 2],
        { label: 'Replaces', options: '{{ people.data }}', valueKey: 'id', labelKey: 'name', disabled: "{{ overrideType.value != 'replace' }}" },
        { parent: 'requestForm' },
      ),
      c('startAt', 'textInput', [0, 4, 6, 2], { label: 'Starts', placeholder: 'ISO time; empty means now' }, { parent: 'requestForm' }),
      c('hours', 'numberInput', [6, 4, 6, 2], { label: 'Hours', defaultValue: '{{ 8 }}', min: '{{ 1 }}', max: '{{ 336 }}', required: true }, { parent: 'requestForm' }),
      c('reason', 'textarea', [0, 6, 12, 3], { label: 'Reason', placeholder: 'Swap with Sam for the conference', required: true }, { parent: 'requestForm' }),
      c(
        'approvalsLink',
        'button',
        [0, 15, 3, 1],
        { label: 'My requests', variant: 'ghost' },
        on('click', { type: 'navigate', path: '/app-builder/approvals' }),
      ),
    ],
    queries: [
      q('oncall', 'opsvorn.oncall.now', {}, 'interval', { intervalSeconds: 60 }),
      q('schedules', 'opsvorn.schedules.list', {}, 'load'),
      q('people', 'opsvorn.users.list', { limit: 500 }, 'load'),
      q(
        'requestOverride',
        'opsvorn.oncall.override',
        {
          scheduleId: '{{ scheduleSelect.value }}',
          type: '{{ overrideType.value }}',
          userId: '{{ currentUser.id }}',
          replacesUserId: "{{ overrideType.value == 'replace' ? coveredUser.value : '' }}",
          startAt: '{{ startAt.value }}',
          minutes: '{{ hours.value * 60 }}',
          note: '{{ reason.value }}',
        },
        'manual',
        {
          approval: {
            required: true,
            minRole: 'admin',
            expiresMinutes: 240,
            message:
              "{{ currentUser.name + ' asks to ' + (overrideType.value == 'replace' ? 'replace ' + (coveredUser.selectedOption.name ?? 'someone') : 'join') + ' on ' + (scheduleSelect.selectedOption.name ?? 'a schedule') + ' for ' + hours.value + ' h: ' + reason.value }}",
          },
          onSuccess: [toast('Override created'), refresh('oncall')],
        },
      ),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const podRestarter: Template = {
  id: 'k8s-pod-restarter',
  name: 'Kubernetes pod restarter',
  description: 'List pods in a namespace, spot crash loops and restart one (delete it so its controller replaces it) after typing its name.',
  icon: 'Container',
  category: 'Kubernetes',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 12, 2], {
        content: '## Restart pods\nDelete a pod so its controller replaces it. Choose a Kubernetes connection for the **pods** and **restartPod** queries first (Workflows → Connections).',
      }),
      c('namespace', 'textInput', [0, 2, 3, 2], { label: 'Namespace', placeholder: 'Connection default; * for all' }),
      c('selector', 'textInput', [3, 2, 4, 2], { label: 'Label selector', placeholder: 'app=checkout' }),
      c('unhealthyOnly', 'toggle', [7, 2, 3, 2], { label: 'Only unhealthy pods' }),
      c('refreshButton', 'button', [10, 2, 2, 2], { label: 'Refresh', variant: 'secondary' }, on('click', refresh('pods'))),
      c('podsStat', 'stat', [0, 4, 4, 3], { label: 'Pods', value: '{{ pods.data.length }}' }),
      c('notRunningStat', 'stat', [4, 4, 4, 3], { label: 'Not running', value: "{{ pods.data.count(p => p.phase != 'Running' && p.phase != 'Succeeded') }}", warnAbove: '{{ 0 }}' }),
      c('restartsStat', 'stat', [8, 4, 4, 3], { label: 'Container restarts', value: "{{ pods.data.sumBy('restarts') }}", warnAbove: '{{ 10 }}' }),
      c('podsTable', 'table', [0, 7, 12, 9], {
        data: "{{ unhealthyOnly.value ? pods.data.filter(p => p.phase != 'Running' || p.restarts > 0) : pods.data }}",
        columns: [
          col('name', 'Pod'),
          col('namespace', 'Namespace'),
          col('status', 'Status', 'badge'),
          col('ready', 'Ready'),
          col('restarts', 'Restarts', 'number'),
          col('node', 'Node'),
          col('owner', 'Owner'),
          col('createdAt', 'Age', 'relative'),
        ],
        rowKey: 'name',
        pageSize: 12,
        selection: 'single',
        emptyText: 'No pods (choose a connection for the pods query)',
      }),
      c('podDetails', 'keyValue', [0, 16, 8, 5], {
        data: "{{ podsTable.selectedRow ? [{label: 'Pod', value: podsTable.selectedRow.namespace + '/' + podsTable.selectedRow.name}, {label: 'Images', value: podsTable.selectedRow.images.join(', ')}, {label: 'IP', value: podsTable.selectedRow.ip}, {label: 'Started', value: podsTable.selectedRow.startedAt}] : [] }}",
        columns: 1,
      }),
      c(
        'restartButton',
        'button',
        [8, 16, 4, 1],
        { label: "{{ podsTable.selectedRow ? 'Restart ' + podsTable.selectedRow.name : 'Select a pod' }}", variant: 'danger', disabled: '{{ !podsTable.selectedRow }}' },
        on('click', run('restartPod')),
      ),
    ],
    queries: [
      q('pods', 'k8s.pods', { namespace: '{{ namespace.value }}', labelSelector: '{{ selector.value }}', limit: 500 }, 'change', { connectionId: null }),
      q('restartPod', 'k8s.delete_pod', { name: '{{ podsTable.selectedRow.name }}', namespace: '{{ podsTable.selectedRow.namespace }}' }, 'manual', {
        connectionId: null,
        requiresRole: 'responder',
        confirm: {
          required: true,
          title: 'Restart pod',
          message: "Delete {{ podsTable.selectedRow.namespace }}/{{ podsTable.selectedRow.name }}? Its controller ({{ podsTable.selectedRow.owner ?? 'none' }}) creates a replacement.",
          typeToConfirm: '{{ podsTable.selectedRow.name }}',
        },
        onSuccess: [toast('Pod deleted; its replacement is starting'), refresh('pods')],
      }),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const flagToggler: Template = {
  id: 'feature-flags',
  name: 'Feature flag toggler',
  description: 'Search flags, see what each environment serves and flip one with a comment that lands in the audit log and the change timeline.',
  icon: 'ToggleRight',
  category: 'Release',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 8, 2], { content: '## Feature flags\nFlip a flag in one environment, with a comment for the audit log and the change timeline.' }),
      c('env', 'select', [8, 0, 4, 2], { label: 'Environment', options: "{{ ['production', 'staging', 'development'] }}", defaultValue: 'production' }),
      c('search', 'textInput', [0, 2, 4, 2], { label: 'Search', placeholder: 'Key or name' }),
      c('flagsTable', 'table', [0, 4, 8, 10], {
        data: '{{ flags.data }}',
        columns: [
          col('key', 'Key'),
          col('name', 'Name'),
          col('enabled', 'On', 'boolean'),
          col('serving', 'Serving'),
          col('evaluations24h', 'Evaluations (24 h)', 'number'),
          col('updatedAt', 'Changed', 'relative'),
        ],
        rowKey: 'key',
        pageSize: 10,
        selection: 'single',
        emptyText: 'No flags match',
      }),
      c('flagPanel', 'container', [8, 4, 4, 10], {
        title: "{{ flagsTable.selectedRow.name ?? 'Select a flag' }}",
        description: "{{ flagsTable.selectedRow.description ?? '' }}",
      }),
      c('flagState', 'statusBadge', [0, 0, 6, 1], { value: "{{ flagsTable.selectedRow ? (flagsTable.selectedRow.enabled ? 'on' : 'off') : 'none' }}", mapping: { on: 'success', off: 'muted', none: 'muted' } }, { parent: 'flagPanel' }),
      c('comment', 'textarea', [0, 1, 12, 3], { label: 'Comment', placeholder: 'Why are you changing it?' }, { parent: 'flagPanel' }),
      c(
        'toggleButton',
        'button',
        [0, 4, 12, 1],
        {
          label: "{{ flagsTable.selectedRow ? (flagsTable.selectedRow.enabled ? 'Turn off in ' : 'Turn on in ') + env.value : 'Select a flag' }}",
          variant: 'primary',
          disabled: '{{ !flagsTable.selectedRow }}',
        },
        { parent: 'flagPanel', ...on('click', run('toggleFlag')) },
      ),
      c('changesList', 'list', [0, 14, 12, 6], {
        data: '{{ changes.data }}',
        title: '{{ item.title }}',
        subtitle: "{{ (item.author ?? item.source) + ' · ' + item.time.ago() }}",
        badge: '{{ item.env }}',
        emptyText: 'No flag changes in the last 7 days',
      }),
    ],
    queries: [
      q('flags', 'opsvorn.flags.list', { env: '{{ env.value }}', q: '{{ search.value }}' }, 'change'),
      q(
        'toggleFlag',
        'opsvorn.flag.toggle',
        { flag: '{{ flagsTable.selectedRow.key }}', env: '{{ env.value }}', enabled: "{{ flagsTable.selectedRow.enabled ? 'false' : 'true' }}", comment: '{{ comment.value }}' },
        'manual',
        {
          confirm: { required: true, title: 'Change flag', message: "Turn {{ flagsTable.selectedRow.enabled ? 'off' : 'on' }} {{ flagsTable.selectedRow.key }} in {{ env.value }}?" },
          onSuccess: [toast('Flag updated'), { type: 'setValue', component: 'comment', value: '' }, refresh('flags', 'changes')],
        },
      ),
      q('changes', 'opsvorn.changes.list', { kinds: ['feature_flag'], range: '7d', limit: 20 }, 'load'),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const COST_TRANSFORM = `// Shape the cost response for the charts and the table.
const label = (s) => s.label || '(none)';
const rows = data.series.map((s) => ({
  name: label(s),
  cost: Math.round(s.total * 100) / 100,
  previous: Math.round(s.previous * 100) / 100,
  change: s.previous ? Math.round(((s.total - s.previous) / s.previous) * 1000) / 10 : null,
}));
const trend = data.series.map((s) => ({ label: label(s), points: s.values.map((v, i) => [data.buckets[i], v]) }));
// Changes are percentages (12.5 means +12.5 %), the unit of the percent format.
const change = data.previousTotal ? Math.round(((data.total - data.previousTotal) / data.previousTotal) * 1000) / 10 : null;
return { ...data, rows, trend, change };`;

const costByTeam: Template = {
  id: 'cost-by-team',
  name: 'Cost by team viewer',
  description: 'Cloud spend grouped by team (or service, provider, account, region) with the change against the previous period.',
  icon: 'Wallet',
  category: 'Cost',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 12, 2], { content: '## Cloud cost by team\nSpend grouped by team (or any other dimension), compared with the previous period of the same length.' }),
      c('groupBySelect', 'select', [0, 2, 3, 2], {
        label: 'Group by',
        options:
          "{{ [{value: 'team', label: 'Team'}, {value: 'service', label: 'Service'}, {value: 'opsvorn_service', label: 'On-call service'}, {value: 'provider', label: 'Provider'}, {value: 'account', label: 'Account'}, {value: 'region', label: 'Region'}] }}",
        defaultValue: 'team',
      }),
      c('period', 'dateRange', [3, 2, 3, 2], { label: 'Period', defaultRange: '30d' }),
      c('metric', 'select', [6, 2, 3, 2], { label: 'Cost', options: "{{ ['effective', 'billed', 'list'] }}", defaultValue: 'effective' }),
      c('totalStat', 'stat', [0, 4, 3, 3], { label: 'Total', value: '{{ cost.data.total }}', format: 'currency' }),
      c('previousStat', 'stat', [3, 4, 3, 3], { label: 'Previous period', value: '{{ cost.data.previousTotal }}', format: 'currency' }),
      c('changeStat', 'stat', [6, 4, 3, 3], { label: 'Change', value: '{{ cost.data.change }}', format: 'percent', decimals: 1, warnAbove: '{{ 10 }}', critAbove: '{{ 25 }}' }),
      c('groupsStat', 'stat', [9, 4, 3, 3], { label: 'Groups', value: '{{ cost.data.rows.length }}' }),
      c('byGroup', 'barChart', [0, 7, 7, 8], { title: 'Cost by group', data: '{{ cost.data.rows }}', xKey: 'name', yKeys: 'cost,previous', format: 'currency' }),
      c('share', 'pieChart', [7, 7, 5, 8], { title: 'Share of spend', data: '{{ cost.data.rows }}', labelKey: 'name', valueKey: 'cost', format: 'currency' }),
      c('trend', 'timeseries', [0, 15, 12, 7], { title: 'Daily cost', series: '{{ cost.data.trend }}', chartType: 'area', stacked: true, format: 'currency' }),
      c('groupsTable', 'table', [0, 22, 12, 7], {
        data: '{{ cost.data.rows }}',
        columns: [col('name', 'Group'), col('cost', 'Cost', 'currency'), col('previous', 'Previous period', 'currency'), col('change', 'Change', 'percent')],
        rowKey: 'name',
        selection: 'none',
        pageSize: 12,
        emptyText: 'No cost data for this period',
      }),
    ],
    queries: [
      q(
        'cost',
        'cost.query',
        { from: '{{ period.from.slice(0, 10) }}', to: '{{ period.to.slice(0, 10) }}', groupBy: '{{ groupBySelect.value }}', metric: '{{ metric.value }}', granularity: 'day', limit: 12 },
        'change',
        { transform: COST_TRANSFORM },
      ),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const drainNode: Template = {
  id: 'k8s-drain-node',
  name: 'Runbook: drain a node',
  description: 'Step-by-step node maintenance: cordon, drain (after typing the node name), run a follow-up runbook and uncordon, with a change event recorded.',
  icon: 'ServerCog',
  category: 'Kubernetes',
  build: () => ({
    version: 1,
    components: [
      c('heading', 'text', [0, 0, 12, 3], {
        content:
          '## Runbook: drain a node\n1. Select the node. 2. **Cordon** it so nothing new lands there. 3. **Drain** it: its pods are evicted and rescheduled. 4. Run the follow-up runbook, then **uncordon** once the node is healthy.\n\nChoose a Kubernetes connection for the node queries first.',
      }),
      c(
        'nodesTable',
        'table',
        [0, 3, 8, 10],
        {
          data: '{{ nodes.data }}',
          columns: [
            col('name', 'Node'),
            col('status', 'Status', 'badge'),
            col('roles', 'Roles', undefined, "{{ row.roles.join(', ') }}"),
            col('version', 'Kubelet'),
            col('internalIp', 'IP'),
            col('cpu', 'CPU'),
            col('memory', 'Memory'),
            col('problems', 'Problems', undefined, "{{ row.problems.join(', ') }}"),
          ],
          rowKey: 'name',
          pageSize: 10,
          selection: 'single',
          emptyText: 'No nodes (choose a connection for the nodes query)',
        },
        on('selectionChange', { ...run('nodePods'), when: '{{ nodesTable.selectedRow }}' }),
      ),
      c('nodePanel', 'container', [8, 3, 4, 13], { title: "{{ nodesTable.selectedRow.name ?? 'Select a node' }}" }),
      c(
        'nodeStatus',
        'statusBadge',
        [0, 0, 12, 1],
        { value: "{{ nodesTable.selectedRow.status ?? 'unknown' }}", mapping: { Ready: 'success', 'Ready,SchedulingDisabled': 'warning', NotReady: 'danger', 'NotReady,SchedulingDisabled': 'danger' } },
        { parent: 'nodePanel' },
      ),
      c('podCount', 'stat', [0, 1, 12, 3], { label: 'Pods on the node', value: '{{ nodePods.data.length }}' }, { parent: 'nodePanel' }),
      c(
        'cordonButton',
        'button',
        [0, 4, 12, 1],
        { label: '1. Cordon', variant: 'secondary', disabled: '{{ !nodesTable.selectedRow || nodesTable.selectedRow.unschedulable }}' },
        { parent: 'nodePanel', ...on('click', run('cordon')) },
      ),
      c('drainButton', 'button', [0, 5, 12, 1], { label: '2. Drain', variant: 'danger', disabled: '{{ !nodesTable.selectedRow }}' }, { parent: 'nodePanel', ...on('click', run('drain')) }),
      c('runbookSelect', 'select', [0, 6, 12, 2], { label: 'Follow-up runbook', options: '{{ runbooks.data }}', valueKey: 'id', labelKey: 'name', placeholder: 'Optional' }, { parent: 'nodePanel' }),
      c(
        'runbookButton',
        'button',
        [0, 8, 12, 1],
        { label: '3. Run runbook', variant: 'secondary', disabled: '{{ !runbookSelect.value || !nodesTable.selectedRow }}' },
        { parent: 'nodePanel', ...on('click', run('runRunbook')) },
      ),
      c(
        'uncordonButton',
        'button',
        [0, 9, 12, 1],
        { label: '4. Uncordon', variant: 'ghost', disabled: '{{ !nodesTable.selectedRow.unschedulable }}' },
        { parent: 'nodePanel', ...on('click', run('uncordon')) },
      ),
      c('podsOnNode', 'table', [0, 16, 12, 7], {
        data: '{{ nodePods.data }}',
        columns: [col('name', 'Pod'), col('namespace', 'Namespace'), col('status', 'Status', 'badge'), col('restarts', 'Restarts', 'number'), col('owner', 'Owner')],
        rowKey: 'name',
        selection: 'none',
        pageSize: 10,
        emptyText: 'Select a node to see its pods',
      }),
    ],
    queries: [
      q('nodes', 'k8s.nodes', {}, 'load', { connectionId: null }),
      q('nodePods', 'k8s.pods', { namespace: '*', node: '{{ nodesTable.selectedRow.name }}', limit: 500 }, 'manual', { connectionId: null }),
      q('cordon', 'k8s.cordon', { node: '{{ nodesTable.selectedRow.name }}', uncordon: false }, 'manual', {
        connectionId: null,
        confirm: { required: true, title: 'Cordon node', message: 'Mark {{ nodesTable.selectedRow.name }} unschedulable? Running pods stay where they are.' },
        onSuccess: [toast('Node cordoned'), refresh('nodes')],
      }),
      q('drain', 'k8s.drain', { node: '{{ nodesTable.selectedRow.name }}', deleteEmptyDirData: true }, 'manual', {
        connectionId: null,
        requiresRole: 'responder',
        timeoutMs: 60_000,
        confirm: {
          required: true,
          title: 'Drain node',
          message: 'Evict the {{ nodePods.data.length }} pods on {{ nodesTable.selectedRow.name }}? DaemonSet pods stay; the node is cordoned first.',
          typeToConfirm: '{{ nodesTable.selectedRow.name }}',
        },
        onSuccess: [toast('Node drained'), run('recordDrain'), refresh('nodes', 'nodePods')],
      }),
      q(
        'recordDrain',
        'opsvorn.changes.record',
        { kind: 'infrastructure', title: "{{ 'Drained node ' + nodesTable.selectedRow.name }}", text: "{{ 'Drained from the ' + app.name + ' app by ' + currentUser.name }}", alertType: 'warning' },
        'manual',
      ),
      q('uncordon', 'k8s.cordon', { node: '{{ nodesTable.selectedRow.name }}', uncordon: true }, 'manual', {
        connectionId: null,
        confirm: { required: true, title: 'Uncordon node', message: 'Let new pods schedule on {{ nodesTable.selectedRow.name }} again?' },
        onSuccess: [toast('Node uncordoned'), refresh('nodes')],
      }),
      q('runbooks', 'opsvorn.workflows.list', { runbooks: true }, 'load'),
      q('runRunbook', 'opsvorn.workflow.run', { workflow: '{{ runbookSelect.value }}', inputs: '{{ {node: nodesTable.selectedRow.name} }}', withContext: true }, 'manual', {
        confirm: { required: true, title: 'Run runbook', message: 'Run {{ runbookSelect.selectedOption.name }} for {{ nodesTable.selectedRow.name }}?' },
        onSuccess: [toast('Runbook started', 'info')],
      }),
    ],
    state: [],
    settings: { maxWidth: 'wide' },
  }),
};

const TEMPLATES: Template[] = [alertTriage, incidentCommander, maintenance, overrideRequest, podRestarter, flagToggler, costByTeam, drainNode];

function infoOf(t: Template): AppTemplateInfo {
  const def = t.build();
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    icon: t.icon,
    category: t.category,
    components: def.components.length,
    queries: def.queries.length,
    providers: [...new Set(def.queries.map((x) => x.provider))].sort(),
  };
}

export const listTemplates = (): AppTemplateInfo[] => TEMPLATES.map(infoOf);

/** A fresh copy of a template (null when the id is unknown). */
export function templateDefinition(id: string): { info: AppTemplateInfo; definition: AppDefinition } | null {
  const t = TEMPLATES.find((x) => x.id === id);
  return t ? { info: infoOf(t), definition: t.build() } : null;
}
