// Case management and incident collaboration integrations: types and pure helpers shared by the
// server and the web app (no Node imports here).

// ------------------------------------------------------------------ priorities and statuses

export const CASE_PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'] as const;
export type CasePriority = (typeof CASE_PRIORITIES)[number];

export const PRIORITY_META: Record<CasePriority, { label: string; description: string; rank: number }> = {
  P1: { label: 'Critical', description: 'Customer-facing breakage or a security risk; drop everything', rank: 1 },
  P2: { label: 'High', description: 'Significant degradation or risk; work on it today', rank: 2 },
  P3: { label: 'Medium', description: 'Needs a fix soon; plan it this week', rank: 3 },
  P4: { label: 'Low', description: 'Minor issue or cleanup', rank: 4 },
  P5: { label: 'Info', description: 'Tracking only', rank: 5 },
};

/** Case priority suggested for an alert of the given severity (critical → P1 … info → P4). */
export function priorityFromAlert(severity: string): CasePriority {
  if (severity === 'critical') return 'P1';
  if (severity === 'high') return 'P2';
  if (severity === 'warning') return 'P3';
  return 'P4';
}

/** Statuses fall in three categories: to do, in progress and done (closed). */
export const STATUS_CATEGORIES = ['open', 'active', 'done'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

export const CATEGORY_META: Record<StatusCategory, { label: string; description: string }> = {
  open: { label: 'To do', description: 'Not started; the response SLA is running' },
  active: { label: 'In progress', description: 'Someone is working on it' },
  done: { label: 'Done', description: 'Closed: the resolution SLA stops' },
};

export const STATUS_COLORS = ['slate', 'sky', 'violet', 'amber', 'orange', 'rose', 'emerald'] as const;
export type StatusColor = (typeof STATUS_COLORS)[number];

export interface CaseStatusDef {
  /** Stable key stored on cases (lowercase letters, digits and underscores). */
  key: string;
  name: string;
  category: StatusCategory;
  color: StatusColor;
}

/** Built-in statuses every project keeps (they can be renamed and recolored, not removed). */
export const BUILTIN_STATUS_KEYS = ['open', 'in_progress', 'closed'] as const;

export const DEFAULT_STATUSES: CaseStatusDef[] = [
  { key: 'open', name: 'Open', category: 'open', color: 'slate' },
  { key: 'in_progress', name: 'In progress', category: 'active', color: 'sky' },
  { key: 'closed', name: 'Closed', category: 'done', color: 'emerald' },
];

export const statusKeyFromName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);

/** Project statuses in board order, with the built-ins always present. */
export function normalizeStatuses(list: CaseStatusDef[] | null | undefined): CaseStatusDef[] {
  const out: CaseStatusDef[] = [];
  const seen = new Set<string>();
  for (const s of list ?? []) {
    if (!s?.key || seen.has(s.key)) continue;
    seen.add(s.key);
    const builtin = DEFAULT_STATUSES.find((d) => d.key === s.key);
    out.push({
      key: s.key,
      name: s.name?.trim() || builtin?.name || s.key,
      category: builtin ? builtin.category : STATUS_CATEGORIES.includes(s.category) ? s.category : 'active',
      color: STATUS_COLORS.includes(s.color) ? s.color : (builtin?.color ?? 'slate'),
    });
  }
  for (const d of DEFAULT_STATUSES) {
    if (seen.has(d.key)) continue;
    // Missing built-ins go back in their natural place: open first, closed last.
    if (d.key === 'open') out.unshift({ ...d });
    else if (d.key === 'closed') out.push({ ...d });
    else {
      const firstDone = out.findIndex((s) => s.category === 'done');
      out.splice(firstDone < 0 ? out.length : firstDone, 0, { ...d });
    }
  }
  return out;
}

export function statusDef(statuses: CaseStatusDef[], key: string): CaseStatusDef {
  return statuses.find((s) => s.key === key) ?? { key, name: key.replace(/_/g, ' '), category: 'active', color: 'slate' };
}

/** The status a category maps to by default (the first of that category). */
export function firstStatusOf(statuses: CaseStatusDef[], category: StatusCategory): CaseStatusDef {
  return statuses.find((s) => s.category === category) ?? DEFAULT_STATUSES.find((s) => s.category === category)!;
}

// ------------------------------------------------------------------ SLAs

export interface SlaTarget {
  /** Minutes from creation until someone must start on it (status leaves "to do", or a reply). */
  responseMins: number | null;
  /** Minutes from creation until it must be closed. */
  resolveMins: number | null;
}
export type SlaPolicy = Record<CasePriority, SlaTarget>;

export const DEFAULT_SLAS: SlaPolicy = {
  P1: { responseMins: 15, resolveMins: 4 * 60 },
  P2: { responseMins: 60, resolveMins: 24 * 60 },
  P3: { responseMins: 4 * 60, resolveMins: 3 * 24 * 60 },
  P4: { responseMins: 24 * 60, resolveMins: 14 * 24 * 60 },
  P5: { responseMins: null, resolveMins: null },
};

export function normalizeSlas(policy: Partial<Record<string, Partial<SlaTarget>>> | null | undefined): SlaPolicy {
  const out = {} as SlaPolicy;
  for (const p of CASE_PRIORITIES) {
    const t = policy?.[p];
    const pick = (v: unknown, def: number | null) => (v === null ? null : typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : def);
    out[p] = t ? { responseMins: pick(t.responseMins, null), resolveMins: pick(t.resolveMins, null) } : { ...DEFAULT_SLAS[p] };
  }
  return out;
}

/**
 * - none: no target for this priority
 * - running: not met yet, still within the target
 * - at_risk: running with less than a quarter of the target left
 * - breached: past the target and not met yet
 * - met: met in time
 * - missed: met, but late
 */
export type SlaState = 'none' | 'running' | 'at_risk' | 'breached' | 'met' | 'missed';

export interface SlaClock {
  state: SlaState;
  dueAt: string | null;
  /** Time left until the due date (negative once overdue); null when met or without a target. */
  remainingMs: number | null;
  targetMins: number | null;
  metAt: string | null;
}

const AT_RISK_SHARE = 0.25;

export function slaClock(createdAt: number, targetMins: number | null, metAt: number | null, now: number): SlaClock {
  if (!targetMins) return { state: 'none', dueAt: null, remainingMs: null, targetMins: null, metAt: metAt ? new Date(metAt).toISOString() : null };
  const due = createdAt + targetMins * 60_000;
  const base = { dueAt: new Date(due).toISOString(), targetMins, metAt: metAt ? new Date(metAt).toISOString() : null };
  if (metAt) return { ...base, state: metAt <= due ? 'met' : 'missed', remainingMs: null };
  const remaining = due - now;
  if (remaining < 0) return { ...base, state: 'breached', remainingMs: remaining };
  return { ...base, state: remaining < targetMins * 60_000 * AT_RISK_SHARE ? 'at_risk' : 'running', remainingMs: remaining };
}

export interface CaseSla {
  response: SlaClock;
  resolution: SlaClock;
  /** The most urgent of the two running clocks, for badges and sorting. */
  overall: SlaState;
  /** Due date of the next running clock (to sort by urgency). */
  nextDueAt: string | null;
}

const SLA_URGENCY: Record<SlaState, number> = { breached: 0, at_risk: 1, running: 2, missed: 3, met: 4, none: 5 };

export function caseSla(
  c: { createdAt: string | Date; respondedAt: string | Date | null; closedAt: string | Date | null; priority: string },
  policy: SlaPolicy,
  now = Date.now(),
): CaseSla {
  const t = policy[c.priority as CasePriority] ?? { responseMins: null, resolveMins: null };
  const ms = (v: string | Date | null) => (v ? new Date(v).getTime() : null);
  const created = ms(c.createdAt)!;
  const closed = ms(c.closedAt);
  // Closing a case also counts as responding to it.
  const responded = ms(c.respondedAt) ?? closed;
  const response = slaClock(created, t.responseMins, responded, now);
  const resolution = slaClock(created, t.resolveMins, closed, now);
  const overall = [response.state, resolution.state].sort((a, b) => SLA_URGENCY[a] - SLA_URGENCY[b])[0]!;
  const running = [response, resolution].filter((x) => x.state === 'running' || x.state === 'at_risk' || x.state === 'breached');
  const nextDueAt = running.map((x) => x.dueAt!).sort()[0] ?? null;
  return { response, resolution, overall, nextDueAt };
}

/** Compact "3h 12m" / "2d 4h" text for SLA timers. */
export function formatSlaDuration(ms: number): string {
  const abs = Math.abs(ms);
  const m = Math.floor(abs / 60_000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

// ------------------------------------------------------------------ sources and links

export const CASE_SOURCE_KINDS = ['manual', 'alert', 'signal', 'finding', 'incident', 'rule', 'api', 'jira', 'servicenow', 'slack'] as const;
export type CaseSourceKind = (typeof CASE_SOURCE_KINDS)[number];

export interface CaseSource {
  kind: CaseSourceKind;
  /** Id of the originating entity (alert id, signal id, finding id ...). */
  ref?: string;
  title?: string;
  url?: string;
  /** Automation rule that created the case. */
  ruleId?: string;
  /** Grouping key of automation: repeat alerts with the same service and dedup key join the open case. */
  group?: string;
}

export const CASE_LINK_KINDS = ['alert', 'incident', 'monitor', 'service', 'signal', 'finding', 'notebook', 'case', 'url'] as const;
export type CaseLinkKind = (typeof CASE_LINK_KINDS)[number];

export const LINK_KIND_META: Record<CaseLinkKind, { label: string; plural: string }> = {
  alert: { label: 'Alert', plural: 'Alerts' },
  incident: { label: 'Incident', plural: 'Incidents' },
  monitor: { label: 'Monitor', plural: 'Monitors' },
  service: { label: 'Service', plural: 'Services' },
  signal: { label: 'Security signal', plural: 'Security signals' },
  finding: { label: 'Finding', plural: 'Findings' },
  notebook: { label: 'Notebook', plural: 'Notebooks' },
  case: { label: 'Case', plural: 'Related cases' },
  url: { label: 'Link', plural: 'Links' },
};

/** Where a linked entity lives in the web app (url links keep their own address). */
export function linkPath(kind: CaseLinkKind, ref: string): string | null {
  switch (kind) {
    case 'alert':
      return `/alerts/${ref}`;
    case 'incident':
      return `/incidents/${/^\d+$/.test(ref) ? `INC-${ref}` : ref}`;
    case 'monitor':
      return `/monitors/${ref}`;
    case 'service':
      return `/services/${ref}`;
    case 'signal':
      // Anything else is a reference to another tool's signal.
      return /^[0-9a-f-]{36}$/i.test(ref) ? `/security/signals/${ref}` : null;
    case 'finding':
      return `/security/findings/${ref}`;
    case 'notebook':
      return `/notebooks/${ref}`;
    case 'case':
      return `/cases/${ref}`;
    default:
      return null;
  }
}

// ------------------------------------------------------------------ automation rules

export const RULE_TRIGGERS = ['alert', 'created', 'labeled', 'links_resolved', 'sla_breached'] as const;
export type RuleTrigger = (typeof RULE_TRIGGERS)[number];

export const TRIGGER_META: Record<RuleTrigger, { label: string; description: string }> = {
  alert: { label: 'An alert fires', description: 'Opens a case in this project for each matching alert' },
  created: { label: 'A case is created', description: 'Any case in this project, by hand, through the API or by another rule' },
  labeled: { label: 'A label is added', description: 'When a case gets one of the labels below' },
  links_resolved: { label: 'Linked alerts and incidents resolve', description: 'Once every linked alert and incident is resolved' },
  sla_breached: { label: 'An SLA is breached', description: 'The response or resolution target of an open case passes' },
};

export interface CaseRuleConditions {
  /** Case priority, or for alerts the priority their severity maps to. Empty: any. */
  priorities?: CasePriority[];
  /** Alert service, or any service linked to the case. Empty: any. */
  serviceIds?: string[];
  /** Case has any of these labels. Empty: any. */
  labels?: string[];
  /** Case-insensitive text the alert summary or case title must contain. */
  text?: string;
  /** How the case was created. Empty: any. */
  sources?: CaseSourceKind[];
}

export interface CaseRuleActions {
  priority?: CasePriority;
  /** null unassigns. */
  assigneeId?: string | null;
  team?: string | null;
  addLabels?: string[];
  /** Status key to move the case to (for example "closed"). */
  status?: string;
  comment?: string;
  watcherIds?: string[];
  notifyChannelIds?: string[];
}

export interface CaseRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: RuleTrigger;
  conditions: CaseRuleConditions;
  actions: CaseRuleActions;
  fired?: number;
  lastFiredAt?: string | null;
}

export interface RuleSubject {
  priority: CasePriority;
  serviceIds: string[];
  labels: string[];
  text: string;
  source: CaseSourceKind;
  /** For "labeled": labels that were just added. */
  addedLabels?: string[];
}

const norm = (s: string) => s.trim().toLowerCase();

/** Whether a rule's conditions hold for a subject (empty conditions match everything). */
export function ruleMatches(c: CaseRuleConditions, s: RuleSubject, trigger?: RuleTrigger): boolean {
  if (c.priorities?.length && !c.priorities.includes(s.priority)) return false;
  if (c.serviceIds?.length && !c.serviceIds.some((id) => s.serviceIds.includes(id))) return false;
  if (c.labels?.length) {
    const pool = (trigger === 'labeled' ? (s.addedLabels ?? []) : s.labels).map(norm);
    if (!c.labels.some((l) => pool.includes(norm(l)))) return false;
  }
  if (c.text?.trim() && !s.text.toLowerCase().includes(norm(c.text))) return false;
  if (c.sources?.length && !c.sources.includes(s.source)) return false;
  return true;
}

/** Human summary of a rule for lists ("When an alert fires on P3 · checkout → assign Grace, add label payments"). */
export function describeConditions(c: CaseRuleConditions, names: { service?: (id: string) => string } = {}): string[] {
  const out: string[] = [];
  if (c.priorities?.length) out.push(`priority ${c.priorities.join(' or ')}`);
  if (c.serviceIds?.length) out.push(`service ${c.serviceIds.map((id) => names.service?.(id) ?? id).join(' or ')}`);
  if (c.labels?.length) out.push(`label ${c.labels.join(' or ')}`);
  if (c.text?.trim()) out.push(`text contains "${c.text.trim()}"`);
  if (c.sources?.length) out.push(`source ${c.sources.join(' or ')}`);
  return out;
}

// ------------------------------------------------------------------ labels, mentions and keys

export function normalizeLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9:._/-]/g, '')
    .slice(0, 60);
}

export function normalizeLabels(labels: string[]): string[] {
  return [...new Set(labels.map(normalizeLabel).filter(Boolean))].slice(0, 30);
}

/** `@handle` mentions in a comment (handles are emails, email local parts, or names without spaces). */
export function parseMentions(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(/(^|[^\w@.])@([\w.+-]+(?:@[\w-]+(?:\.[\w-]+)+)?)/g)) out.add(m[2]!.replace(/[.]+$/, '').toLowerCase());
  return [...out];
}

export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;

export const caseKey = (projectKey: string, number: number) => `${projectKey}-${number}`;

/** Parses "OPS-12" (any case) into its project key and number. */
export function parseCaseKey(ref: string): { key: string; number: number } | null {
  const m = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})$/.exec(ref.trim());
  return m ? { key: m[1]!.toUpperCase(), number: Number(m[2]) } : null;
}

// ------------------------------------------------------------------ CSV

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(' ') : String(v);
  // Cells starting with these could run as formulas in spreadsheet apps.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// ------------------------------------------------------------------ connections (Jira, ServiceNow, Slack, Teams, video bridge)

export const CONNECTION_KINDS = ['jira', 'servicenow', 'slack', 'teams', 'bridge'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export type TicketKind = Extract<ConnectionKind, 'jira' | 'servicenow'>;
export const TICKET_KINDS: TicketKind[] = ['jira', 'servicenow'];

export const CONNECTION_META: Record<ConnectionKind, { label: string; description: string }> = {
  jira: { label: 'Jira', description: 'Two-way sync of cases and incident tickets with Jira Cloud or Data Center' },
  servicenow: { label: 'ServiceNow', description: 'Two-way sync with ServiceNow incidents (Table API)' },
  slack: { label: 'Slack', description: 'A channel per incident, pinned-message mirroring and the /opsvorn command' },
  teams: { label: 'Microsoft Teams', description: 'Incident cards posted to a Teams channel on declare and on every update' },
  bridge: { label: 'Video bridge', description: 'A meeting link for every incident (Zoom, Google Meet, Teams, Jitsi or a static bridge)' },
};

/** Severity threshold for automatic incident actions: off, any severity, or this one and worse. */
export type AutoSeverity = 'off' | 'any' | 'SEV-1' | 'SEV-2' | 'SEV-3' | 'SEV-4' | 'SEV-5';
export const AUTO_SEVERITIES: AutoSeverity[] = ['off', 'any', 'SEV-1', 'SEV-2', 'SEV-3', 'SEV-4', 'SEV-5'];

export function autoApplies(threshold: AutoSeverity | undefined, severity: string): boolean {
  if (!threshold || threshold === 'off') return false;
  if (threshold === 'any') return true;
  const rank = (s: string) => (/^SEV-([1-5])$/.exec(s) ? Number(s.slice(4)) : 99);
  return rank(severity) <= rank(threshold);
}

export const BRIDGE_PROVIDERS = ['zoom', 'meet', 'teams', 'jitsi', 'webex', 'static'] as const;
export type BridgeProvider = (typeof BRIDGE_PROVIDERS)[number];
export const BRIDGE_LABEL: Record<BridgeProvider, string> = {
  zoom: 'Zoom',
  meet: 'Google Meet',
  teams: 'Microsoft Teams',
  jitsi: 'Jitsi Meet',
  webex: 'Webex',
  static: 'Bridge',
};

/** Field descriptions for the connection forms; `secret` fields are sealed at rest and masked on read. */
export interface ConnectionField {
  key: string;
  label: string;
  type: 'text' | 'url' | 'password' | 'select' | 'boolean' | 'severity' | 'textarea';
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: Array<{ value: string; label: string }>;
  default?: string | boolean;
}

const sevField = (key: string, label: string, help: string, def: AutoSeverity = 'off'): ConnectionField => ({
  key,
  label,
  type: 'severity',
  help,
  default: def,
});

export const CONNECTION_FIELDS: Record<ConnectionKind, ConnectionField[]> = {
  jira: [
    { key: 'baseUrl', label: 'Site URL', type: 'url', required: true, placeholder: 'https://acme.atlassian.net' },
    {
      key: 'authType',
      label: 'Authentication',
      type: 'select',
      default: 'basic',
      options: [
        { value: 'basic', label: 'Email + API token (Jira Cloud)' },
        { value: 'bearer', label: 'Personal access token (Data Center)' },
      ],
    },
    { key: 'email', label: 'Account email', type: 'text', placeholder: 'opsvorn-bot@acme.com', help: 'For Jira Cloud API tokens' },
    { key: 'apiToken', label: 'API token', type: 'password', secret: true, required: true },
    { key: 'webhookSecret', label: 'Webhook secret', type: 'password', secret: true, help: 'Optional: verifies the X-Hub-Signature of Jira webhooks' },
    { key: 'projectKey', label: 'Project for incident tickets', type: 'text', placeholder: 'OPS' },
    { key: 'issueType', label: 'Issue type', type: 'text', default: 'Task', placeholder: 'Task' },
    sevField('autoIncidents', 'Create tickets for incidents', 'Opens a ticket automatically for new incidents at or above this severity'),
  ],
  servicenow: [
    { key: 'instanceUrl', label: 'Instance URL', type: 'url', required: true, placeholder: 'https://acme.service-now.com' },
    { key: 'username', label: 'Username', type: 'text', required: true, placeholder: 'opsvorn.integration' },
    { key: 'password', label: 'Password', type: 'password', secret: true, required: true },
    { key: 'webhookSecret', label: 'Webhook secret', type: 'password', secret: true, help: 'Optional: the business rule sends it in the X-Opsvorn-Token header' },
    { key: 'assignmentGroup', label: 'Assignment group', type: 'text', placeholder: 'Network Operations', help: 'sys_id or name' },
    { key: 'category', label: 'Category', type: 'text', placeholder: 'software' },
    { key: 'closeCode', label: 'Close code', type: 'text', default: 'Solution provided', help: 'Sent when Opsvorn resolves the record' },
    sevField('autoIncidents', 'Create records for incidents', 'Opens a ServiceNow incident automatically for new Opsvorn incidents at or above this severity'),
  ],
  slack: [
    { key: 'botToken', label: 'Bot token', type: 'password', secret: true, required: true, placeholder: 'xoxb-…' },
    { key: 'signingSecret', label: 'Signing secret', type: 'password', secret: true, required: true, help: 'Verifies slash commands and events' },
    sevField('autoChannel', 'Create incident channels', 'A #inc-<number>-<title> channel for new incidents at or above this severity', 'SEV-3'),
    { key: 'channelPrefix', label: 'Channel prefix', type: 'text', default: 'inc', placeholder: 'inc' },
    { key: 'announceChannel', label: 'Announcement channel', type: 'text', placeholder: 'C024BE91L or #incidents', help: 'Optional: every new incident channel is announced here' },
    { key: 'inviteUsers', label: 'Always invite', type: 'text', placeholder: 'U01ABC, U02DEF', help: 'Slack user ids added to every channel' },
    { key: 'archiveOnResolve', label: 'Archive the channel when the incident resolves', type: 'boolean', default: true },
    { key: 'apiUrl', label: 'API URL', type: 'url', default: 'https://slack.com/api', help: 'Leave as is unless you proxy Slack' },
  ],
  teams: [
    { key: 'webhookUrl', label: 'Workflow webhook URL', type: 'password', secret: true, required: true, help: 'Teams "Post to a channel when a webhook request is received" workflow' },
    sevField('autoCards', 'Post cards for incidents', 'Cards on declare and on every update for incidents at or above this severity', 'any'),
  ],
  bridge: [
    {
      key: 'provider',
      label: 'Provider',
      type: 'select',
      default: 'zoom',
      options: BRIDGE_PROVIDERS.map((p) => ({ value: p, label: BRIDGE_LABEL[p] })),
    },
    {
      key: 'urlTemplate',
      label: 'Meeting link',
      type: 'url',
      required: true,
      placeholder: 'https://meet.jit.si/acme-{{key}}-{{slug}}',
      help: 'Placeholders: {{key}} (INC-42), {{number}}, {{slug}}, {{id}}, {{severity}}. A link without placeholders is a static bridge.',
    },
    { key: 'dialIn', label: 'Dial-in', type: 'text', placeholder: '+1 555 0100, PIN 4242#', help: 'Optional phone bridge shown next to the link' },
    sevField('autoBridge', 'Open a bridge for incidents', 'Added before anyone is paged, so pages include the link', 'SEV-2'),
  ],
};

/** A connection as the API returns it: secrets masked, plus where its webhooks go. */
export interface CaseConnection {
  id: string;
  kind: ConnectionKind;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Secret fields that are set (values are never returned). */
  secretsSet: string[];
  status: 'untested' | 'ok' | 'error';
  lastError: string | null;
  checkedAt: string | null;
  identity: Record<string, unknown>;
  /** Inbound webhook address (Jira and ServiceNow) or Slack request URLs. */
  hookUrls: Array<{ label: string; url: string }>;
  createdAt: string;
}

// ------------------------------------------------------------------ project sync

export interface ProjectSync {
  /** Jira or ServiceNow connection; null turns sync off. */
  connectionId: string | null;
  /** Open a ticket for new cases at or above this priority; null: only on demand. */
  autoCreate: CasePriority | null;
  /** Jira project key / issue type for this project (default: the connection's). */
  projectKey?: string;
  issueType?: string;
  /** ServiceNow assignment group for this project (default: the connection's). */
  assignmentGroup?: string;
  /** Opsvorn status key → remote status (Jira status name, ServiceNow state value). */
  statusMap: Record<string, string>;
  /** Remote status (name or value, any case) → Opsvorn status key. */
  remoteStatusMap: Record<string, string>;
  /** Opsvorn priority → Jira priority name, or ServiceNow "urgency/impact" such as "1/2". */
  priorityMap: Partial<Record<CasePriority, string>>;
  syncComments: boolean;
  /** Extra fields merged into every created ticket (custom fields, components ...). */
  extraFields: Record<string, unknown>;
}

export const DEFAULT_JIRA_SYNC: Omit<ProjectSync, 'connectionId'> = {
  autoCreate: null,
  statusMap: { open: 'To Do', in_progress: 'In Progress', closed: 'Done' },
  remoteStatusMap: { 'to do': 'open', backlog: 'open', 'in progress': 'in_progress', 'in review': 'in_progress', done: 'closed' },
  priorityMap: { P1: 'Highest', P2: 'High', P3: 'Medium', P4: 'Low', P5: 'Lowest' },
  syncComments: true,
  extraFields: {},
};

export const DEFAULT_SERVICENOW_SYNC: Omit<ProjectSync, 'connectionId'> = {
  autoCreate: null,
  statusMap: { open: '1', in_progress: '2', closed: '6' },
  remoteStatusMap: { '1': 'open', '2': 'in_progress', '3': 'in_progress', '6': 'closed', '7': 'closed', '8': 'closed', new: 'open', 'in progress': 'in_progress', 'on hold': 'in_progress', resolved: 'closed', closed: 'closed', canceled: 'closed' },
  priorityMap: { P1: '1/1', P2: '1/2', P3: '2/2', P4: '3/2', P5: '3/3' },
  syncComments: true,
  extraFields: {},
};

export const SERVICENOW_STATES: Record<string, string> = { '1': 'New', '2': 'In Progress', '3': 'On Hold', '6': 'Resolved', '7': 'Closed', '8': 'Canceled' };

/** How a ticket's remote status reads: ServiceNow sends its incident states as numeric codes. */
export function ticketStatusLabel(kind: string, status: string | null | undefined): string {
  if (!status) return '';
  return kind === 'servicenow' ? (SERVICENOW_STATES[status] ?? status) : status;
}

export function emptySync(): ProjectSync {
  return { connectionId: null, ...DEFAULT_JIRA_SYNC, statusMap: {}, remoteStatusMap: {}, priorityMap: {} };
}

/** Opsvorn status for a remote status, through the map or, failing that, the remote status category. */
export function inboundStatus(
  sync: Pick<ProjectSync, 'remoteStatusMap'>,
  statuses: CaseStatusDef[],
  remote: { name?: string | null; value?: string | null; category?: StatusCategory | null },
): string | null {
  const map = Object.fromEntries(Object.entries(sync.remoteStatusMap ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
  for (const k of [remote.value, remote.name]) {
    const hit = k ? map[k.trim().toLowerCase()] : undefined;
    if (hit && statuses.some((s) => s.key === hit)) return hit;
  }
  if (remote.category) return firstStatusOf(statuses, remote.category).key;
  return null;
}

/** Jira status category keys → Opsvorn categories. */
export function jiraCategory(key: string | null | undefined): StatusCategory | null {
  if (key === 'new') return 'open';
  if (key === 'indeterminate') return 'active';
  if (key === 'done') return 'done';
  return null;
}

// ------------------------------------------------------------------ API shapes

export interface CaseProjectSummary {
  id: string;
  key: string;
  name: string;
  description: string;
  statuses: CaseStatusDef[];
  slas: SlaPolicy;
  rules: CaseRule[];
  sync: ProjectSync;
  notifyChannelIds: string[];
  defaultAssigneeId: string | null;
  defaultTeam: string | null;
  archived: boolean;
  counts: { open: number; active: number; done: number; breached: number };
  createdAt: string;
}

export interface UserRef {
  id: string;
  name: string;
  email?: string;
}

export interface CaseListItem {
  id: string;
  key: string;
  number: number;
  projectId: string;
  projectKey: string;
  title: string;
  status: string;
  statusName: string;
  statusColor: StatusColor;
  category: StatusCategory;
  priority: CasePriority;
  assignee: UserRef | null;
  team: string | null;
  labels: string[];
  dueAt: string | null;
  source: CaseSource;
  sla: CaseSla;
  tickets: Array<{ kind: TicketKind; key: string; url: string; status: string | null }>;
  comments: number;
  links: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface CaseLinkView {
  id: string;
  kind: CaseLinkKind;
  ref: string;
  title: string;
  url: string | null;
  /** Live status of the linked entity when known (alert/incident/monitor state). */
  status: string | null;
  createdAt: string;
}

export interface CaseComment {
  id: string;
  author: UserRef | null;
  authorName: string;
  body: string;
  source: 'opsvorn' | 'jira' | 'servicenow' | 'slack' | 'rule';
  mentions: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CaseActivity {
  id: string;
  type: string;
  body: string;
  meta: Record<string, unknown>;
  actor: UserRef | null;
  actorName: string;
  createdAt: string;
}

export interface CaseAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  uploadedBy: UserRef | null;
  createdAt: string;
}

export interface CaseTicket {
  id: string;
  connectionId: string;
  connectionName: string;
  kind: TicketKind;
  externalKey: string;
  url: string;
  status: string | null;
  syncedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface CaseDetail extends CaseListItem {
  description: string;
  project: CaseProjectSummary;
  createdBy: UserRef | null;
  respondedAt: string | null;
  linksList: CaseLinkView[];
  commentsList: CaseComment[];
  activity: CaseActivity[];
  watchers: UserRef[];
  attachments: CaseAttachment[];
  ticketsList: CaseTicket[];
  watching: boolean;
}

export interface CaseFilters {
  q?: string;
  projectId?: string;
  statuses?: string[];
  categories?: StatusCategory[];
  priorities?: CasePriority[];
  /** User ids, or "me" / "none". */
  assignees?: string[];
  teams?: string[];
  labels?: string[];
  sla?: 'breached' | 'at_risk';
  sources?: CaseSourceKind[];
  watching?: boolean;
  sort?: CaseSort;
}

export const CASE_SORTS = ['updated', 'created', 'priority', 'sla', 'due'] as const;
export type CaseSort = (typeof CASE_SORTS)[number];

export interface CaseView {
  id: string;
  name: string;
  ownerId: string;
  ownerName: string;
  shared: boolean;
  layout: 'list' | 'board';
  filters: CaseFilters;
  createdAt: string;
}

export interface CaseTemplate {
  id: string;
  projectId: string | null;
  name: string;
  title: string;
  description: string;
  priority: CasePriority;
  labels: string[];
  team: string | null;
  assigneeId: string | null;
  createdAt: string;
}

export interface CaseAnalytics {
  rangeDays: number;
  totals: { open: number; active: number; done: number; created: number; closed: number; breachedOpen: number };
  mttr: {
    overallMs: number | null;
    byPriority: Array<{ priority: CasePriority; closed: number; medianMs: number | null; meanMs: number | null }>;
    byProject: Array<{ projectId: string; key: string; name: string; closed: number; medianMs: number | null; meanMs: number | null }>;
    /** Median time to close by project × priority. */
    matrix: Array<{ projectId: string; priority: CasePriority; closed: number; medianMs: number | null }>;
  };
  sla: { response: { met: number; missed: number }; resolution: { met: number; missed: number } };
  weeks: Array<{ week: string; created: number; closed: number }>;
  byAssignee: Array<{ user: UserRef | null; open: number }>;
  labels: Array<{ label: string; count: number }>;
  sources: Array<{ source: CaseSourceKind; count: number }>;
}

/** Incident collaboration panel (Slack channel, video bridge, Teams cards, tickets). */
export interface IncidentIntegrations {
  slack: { id: string; channelId: string | null; name: string; url: string | null; status: string; error: string | null } | null;
  bridge: { id: string; url: string; provider: BridgeProvider; dialIn: string | null } | null;
  teams: Array<{ id: string; name: string; status: string; error: string | null; sentAt: string | null }>;
  tickets: CaseTicket[];
  cases: Array<{ id: string; key: string; title: string; status: string; statusName: string; category: StatusCategory }>;
  available: {
    slack: boolean;
    bridge: boolean;
    teams: boolean;
    ticketConnections: Array<{ id: string; name: string; kind: TicketKind }>;
  };
}
