// Incident management types shared by the server (api/incidents.ts, engine/incidents.ts) and the web
// UI (@shared/incidents), plus the pure rules both sides rely on: how the internal state relates to the
// public status-page status, rule matching, the postmortem template and the analytics math.
//
// Conventions: API timestamps are ISO strings; durations are milliseconds.

import type { IncidentImpact, IncidentStatus } from './types';

export type { IncidentImpact, IncidentStatus };

// ------------------------------------------------------------------ severity, state, status

export const INCIDENT_SEVERITIES = ['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4', 'SEV-5', 'unknown'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const SEVERITY_META: Record<IncidentSeverity, { label: string; description: string; rank: number }> = {
  'SEV-1': { label: 'SEV-1', description: 'Critical: full outage, data loss or a security breach affecting many customers', rank: 1 },
  'SEV-2': { label: 'SEV-2', description: 'Major: core functionality is badly degraded for many customers', rank: 2 },
  'SEV-3': { label: 'SEV-3', description: 'Moderate: partial degradation, or a workaround exists', rank: 3 },
  'SEV-4': { label: 'SEV-4', description: 'Minor: limited impact on a small number of customers', rank: 4 },
  'SEV-5': { label: 'SEV-5', description: 'Low: cosmetic or internal-only issue', rank: 5 },
  unknown: { label: 'Unknown', description: 'Severity not assessed yet', rank: 6 },
};

/** Incident severity suggested for an incident declared from an alert of the given severity. */
export function severityFromAlert(sev: string): IncidentSeverity {
  if (sev === 'critical') return 'SEV-2';
  if (sev === 'high') return 'SEV-3';
  if (sev === 'warning') return 'SEV-4';
  if (sev === 'info') return 'SEV-5';
  return 'unknown';
}

export const INCIDENT_STATES = ['active', 'stable', 'resolved'] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];

export const STATE_META: Record<IncidentState, { label: string; description: string; rank: number }> = {
  active: { label: 'Active', description: 'Impact is ongoing and responders are working on it', rank: 0 },
  stable: { label: 'Stable', description: 'Impact is mitigated; the team is monitoring or finishing the fix', rank: 1 },
  resolved: { label: 'Resolved', description: 'The incident is over', rank: 2 },
};

export const INCIDENT_STATUSES: IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
export const INCIDENT_IMPACTS: IncidentImpact[] = ['none', 'minor', 'major', 'critical'];

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
};

/** Public update posted when a published incident changes status and nobody wrote a message. */
export const DEFAULT_PUBLIC_MESSAGES: Record<IncidentStatus, string> = {
  investigating: 'We are investigating reports of a problem and will share an update soon.',
  identified: 'We have identified the cause of the problem and are working on a fix.',
  monitoring: 'A fix has been put in place and we are monitoring the results.',
  resolved: 'This incident has been resolved. Thank you for your patience.',
};

/** Human id shown everywhere: INC-42. */
export const incidentKey = (n: number) => `INC-${n}`;

/** Parses "INC-42", "inc-42" or "42" into the incident number. */
export function parseIncidentNumber(ref: string): number | null {
  const m = /^(?:inc-)?(\d{1,9})$/i.exec(ref.trim());
  return m ? Number(m[1]) : null;
}

/**
 * The lifecycle fields an incident carries. `state` is internal (what responders track); `status` is the
 * public status-page status. They are linked by one invariant — status is "resolved" exactly when state
 * is "resolved", which is exactly when resolvedAt is set — and two nudges from public updates:
 *
 * - Setting the state to resolved also resolves the public status; re-opening (to active or stable) moves
 *   a resolved public status back to investigating (active) or monitoring (stable). Switching between
 *   active and stable leaves the public status alone, because that's a customer-facing message.
 * - Posting a public "resolved" update resolves the incident, "monitoring" on an active incident marks
 *   it stable, and any non-resolved update on a resolved incident re-opens it.
 */
export interface Lifecycle {
  state: IncidentState;
  status: IncidentStatus;
  resolvedAt: Date | null;
  stabilizedAt: Date | null;
  customerImpact: boolean;
  impactEndedAt: Date | null;
}

/** State for incidents created before incident management existed (derived from the public status). */
export function stateFromStatus(status: string): IncidentState {
  if (status === 'resolved') return 'resolved';
  if (status === 'monitoring') return 'stable';
  return 'active';
}

/** Field changes for moving an incident to `next` (no-op when already there). */
export function transitionState(cur: Lifecycle, next: IncidentState, now: Date): Partial<Lifecycle> {
  if (next === cur.state) return {};
  if (next === 'resolved') {
    return {
      state: 'resolved',
      status: 'resolved',
      resolvedAt: now,
      stabilizedAt: cur.stabilizedAt ?? now,
      ...(cur.customerImpact && !cur.impactEndedAt ? { impactEndedAt: now } : {}),
    };
  }
  if (next === 'stable') {
    return {
      state: 'stable',
      status: cur.status === 'resolved' ? 'monitoring' : cur.status,
      resolvedAt: null,
      stabilizedAt: cur.state === 'active' ? now : (cur.stabilizedAt ?? now),
    };
  }
  // Re-activating an incident whose customer impact ended automatically when it was resolved means the
  // impact is ongoing again.
  const impactReopens =
    cur.state === 'resolved' && cur.customerImpact && cur.impactEndedAt !== null && cur.impactEndedAt.getTime() === cur.resolvedAt?.getTime();
  return {
    state: 'active',
    status: cur.status === 'resolved' ? 'investigating' : cur.status,
    resolvedAt: null,
    stabilizedAt: null,
    ...(impactReopens ? { impactEndedAt: null } : {}),
  };
}

/** Field changes for a public status update. */
export function transitionStatus(cur: Lifecycle, status: IncidentStatus, now: Date): Partial<Lifecycle> {
  if (status === 'resolved') {
    return cur.state === 'resolved' ? { status, resolvedAt: cur.resolvedAt ?? now } : transitionState(cur, 'resolved', now);
  }
  if (cur.state === 'resolved') return { ...transitionState(cur, status === 'monitoring' ? 'stable' : 'active', now), status };
  if (status === 'monitoring' && cur.state === 'active') return { ...transitionState(cur, 'stable', now), status };
  return { status };
}

// ------------------------------------------------------------------ tags

const TAG_RE = /^[a-z0-9][a-z0-9_.\-/]*(?::[^\s,]+)?$/;

/** Lowercases and trims a `key:value` tag; returns null when it isn't a valid tag. */
export function normalizeTag(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  return t.length <= 100 && TAG_RE.test(t) ? t : null;
}

/** `key:value` matches exactly; `key` or `key:*` matches any value of that key. */
export function tagMatches(pattern: string, tags: string[]): boolean {
  const p = pattern.toLowerCase();
  const key = p.endsWith(':*') ? p.slice(0, -2) : p.includes(':') ? null : p;
  return tags.some((t) => (key === null ? t === p : t === key || t.startsWith(`${key}:`)));
}

// ------------------------------------------------------------------ roles and rules (settings)

export interface IncidentRoleDef {
  key: string;
  name: string;
  description: string;
  builtin: boolean;
}

/** Always available; the commander is a dedicated field on the incident. Admins add custom roles. */
export const BUILTIN_ROLES: IncidentRoleDef[] = [
  { key: 'communications_lead', name: 'Communications lead', description: 'Keeps stakeholders and the status page up to date', builtin: true },
  { key: 'operations_lead', name: 'Operations lead', description: 'Drives the technical investigation and mitigation', builtin: true },
];

export const roleKeyFromName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);

export interface IncidentRuleMatch {
  /** Empty = any severity. */
  severities: IncidentSeverity[];
  /** Any of these services (empty = any). */
  serviceIds: string[];
  /** Any of these tag patterns (empty = any). */
  tags: string[];
  /** Private incidents only match rules that opt in, so they don't leak into shared channels. */
  includePrivate: boolean;
}

export interface IncidentRuleActions {
  channelIds: string[];
  /** Escalation policies paged (through the alert pipeline) when the rule fires. */
  pagePolicyIds: string[];
  /** Also post state and severity changes to the channels after the rule fired. */
  notifyStateChanges: boolean;
}

export interface IncidentRule {
  id: string;
  name: string;
  enabled: boolean;
  match: IncidentRuleMatch;
  actions: IncidentRuleActions;
}

export interface RuleSubject {
  severity: IncidentSeverity;
  serviceIds: string[];
  tags: string[];
  private: boolean;
}

export function ruleMatches(rule: IncidentRule, s: RuleSubject): boolean {
  const m = rule.match;
  if (!rule.enabled) return false;
  if (s.private && !m.includePrivate) return false;
  if (m.severities.length && !m.severities.includes(s.severity)) return false;
  if (m.serviceIds.length && !m.serviceIds.some((id) => s.serviceIds.includes(id))) return false;
  if (m.tags.length && !m.tags.some((p) => tagMatches(p, s.tags))) return false;
  return true;
}

export interface IncidentSettings {
  /** Built-in roles first, then custom roles. */
  roles: IncidentRoleDef[];
  rules: IncidentRule[];
}

// ------------------------------------------------------------------ timeline

export const TIMELINE_TYPES = [
  'declared',
  'state',
  'severity',
  'role',
  'field',
  'status_update',
  'alert_linked',
  'alert_unlinked',
  'alert',
  'monitor_linked',
  'monitor_unlinked',
  'monitor',
  'paged',
  'responder',
  'notified',
  'rule',
  'task',
  'postmortem',
  'note',
  'link',
] as const;
export type TimelineType = (typeof TIMELINE_TYPES)[number];

/** Filter groups for the timeline UI. */
export const TIMELINE_GROUPS: Record<'notes' | 'changes' | 'alerts' | 'paging' | 'updates' | 'tasks', TimelineType[]> = {
  notes: ['note', 'link'],
  changes: ['declared', 'state', 'severity', 'role', 'field', 'postmortem'],
  alerts: ['alert_linked', 'alert_unlinked', 'alert', 'monitor_linked', 'monitor_unlinked', 'monitor'],
  paging: ['paged', 'responder', 'notified', 'rule'],
  updates: ['status_update'],
  tasks: ['task'],
};

export const LINK_KINDS = ['dashboard', 'metric', 'log', 'trace', 'runbook', 'war_room', 'other'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const LINK_KIND_LABEL: Record<LinkKind, string> = {
  dashboard: 'Dashboard',
  metric: 'Metric',
  log: 'Logs',
  trace: 'Trace',
  runbook: 'Runbook',
  war_room: 'War room',
  other: 'Link',
};

/** Guesses the kind of a pinned link from Opsvorn's own URL layout. */
export function guessLinkKind(url: string): LinkKind {
  let path = url;
  try {
    path = new URL(url, 'http://x').pathname;
  } catch {
    /* keep the raw string */
  }
  if (/\/dashboards?(\/|$)/.test(path)) return 'dashboard';
  if (/\/metrics(\/|$)/.test(path)) return 'metric';
  if (/\/logs(\/|$)/.test(path)) return 'log';
  if (/\/(apm|traces?)(\/|$)/.test(path)) return 'trace';
  if (/zoom\.us|meet\.google|teams\.microsoft|slack\.com\/(archives|app_redirect)|whereby|jitsi/.test(url)) return 'war_room';
  return 'other';
}

// ------------------------------------------------------------------ API shapes

export interface UserRef {
  id: string;
  name: string;
  email: string;
}

export interface IncidentUpdate {
  id: string;
  status: IncidentStatus;
  message: string;
  createdAt: string;
  author?: string | null;
}

/** List item. Also keeps every field of the original status-page incident shape. */
export interface IncidentListItem {
  id: string;
  number: number;
  /** INC-42 */
  key: string;
  title: string;
  severity: IncidentSeverity;
  state: IncidentState;
  status: IncidentStatus;
  private: boolean;
  customerImpact: boolean;
  commander: UserRef | null;
  serviceIds: string[];
  tags: string[];
  /** Status-page publication. */
  statusPageId: string | null;
  impact: IncidentImpact;
  componentIds: string[];
  /** Legacy: the alert the incident was first declared from. */
  alertId: number | null;
  createdBy: string | null;
  declaredAt: string;
  createdAt: string;
  updatedAt: string;
  detectedAt: string | null;
  acknowledgedAt: string | null;
  stabilizedAt: string | null;
  resolvedAt: string | null;
  alertCount: number;
  openTasks: number;
  /** Public status-page updates, newest first. */
  updates: IncidentUpdate[];
}

export interface IncidentLinkedAlert {
  id: number;
  summary: string;
  status: 'triggered' | 'acknowledged' | 'resolved';
  severity: string;
  serviceId: string;
  serviceName: string;
  createdAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  linkedAt: string;
  linkedBy: UserRef | null;
}

export interface IncidentLinkedMonitor {
  id: string;
  name: string;
  type: string;
  status: string;
  linkedAt: string;
  linkedBy: UserRef | null;
}

export interface IncidentDetail extends IncidentListItem {
  publicTitle: string | null;
  summary: string;
  rootCause: string;
  impactScope: string;
  impactStartedAt: string | null;
  impactEndedAt: string | null;
  /** Role key → user. */
  roles: Record<string, UserRef>;
  declaredBy: UserRef | null;
  services: Array<{ id: string; name: string }>;
  alerts: IncidentLinkedAlert[];
  monitors: IncidentLinkedMonitor[];
  statusPage: { id: string; title: string; slug: string; url: string } | null;
  postmortem: { status: PostmortemStatus; updatedAt: string } | null;
  taskCount: number;
  responderCount: number;
  links: Array<{ id: string; url: string; title: string; kind: LinkKind }>;
}

export interface IncidentCounts {
  total: number;
  byState: Record<IncidentState, number>;
  bySeverity: Record<IncidentSeverity, number>;
}

export interface IncidentTimelineEntry {
  id: string;
  incidentId: string;
  type: TimelineType;
  /** Markdown for notes; a one-line description for system entries. */
  body: string;
  meta: Record<string, unknown>;
  system: boolean;
  starred: boolean;
  author: UserRef | null;
  /** When it happened (notes can be backdated). */
  at: string;
  updatedAt: string;
}

export interface IncidentTask {
  id: string;
  incidentId: string;
  title: string;
  description: string;
  followUp: boolean;
  assignee: UserRef | null;
  dueAt: string | null;
  done: boolean;
  doneAt: string | null;
  doneBy: UserRef | null;
  createdBy: UserRef | null;
  createdAt: string;
  updatedAt: string;
}

/** A task listed across incidents (follow-up tracking), with the incident it belongs to. */
export interface IncidentTaskWithIncident extends IncidentTask {
  incident: { id: string; key: string; title: string; severity: IncidentSeverity; state: IncidentState };
}

export interface ResponderNotification {
  id: string;
  user: UserRef | null;
  target: string;
  method: string | null;
  status: string;
  scheduledAt: string;
  sentAt: string | null;
  error: string | null;
}

export interface IncidentResponder {
  id: string;
  kind: 'policy' | 'user';
  policy: { id: string; name: string } | null;
  user: UserRef | null;
  message: string;
  requestedBy: UserRef | null;
  requestedAt: string;
  alert: {
    id: number;
    status: 'triggered' | 'acknowledged' | 'resolved';
    serviceId: string;
    serviceName: string;
    escalationStep: number;
    acknowledgedAt: string | null;
    acknowledgedBy: UserRef | null;
    resolvedAt: string | null;
  } | null;
  /** Escalation steps taken so far (from the paging alert's log). */
  steps: Array<{ at: string; message: string }>;
  notifications: ResponderNotification[];
}

export const POSTMORTEM_STATUSES = ['draft', 'in_review', 'published'] as const;
export type PostmortemStatus = (typeof POSTMORTEM_STATUSES)[number];

export const POSTMORTEM_STATUS_LABEL: Record<PostmortemStatus, string> = {
  draft: 'Draft',
  in_review: 'In review',
  published: 'Published',
};

export interface IncidentPostmortem {
  incidentId: string;
  /** False until someone generates or writes one. */
  exists: boolean;
  content: string;
  status: PostmortemStatus;
  generatedAt: string | null;
  updatedAt: string | null;
  updatedBy: UserRef | null;
}

export interface DurationStats {
  count: number;
  mean: number | null;
  median: number | null;
  p90: number | null;
}

export interface IncidentAnalytics {
  from: string;
  to: string;
  total: number;
  byState: Record<IncidentState, number>;
  customerImpact: number;
  /** detected → declared */
  mttd: DurationStats;
  /** detected (or declared, when unknown) → first acknowledgement of a page or linked alert */
  mtta: DurationStats;
  /** declared → resolved */
  mttr: DurationStats;
  bySeverity: Array<{ severity: IncidentSeverity; count: number; mttr: number | null }>;
  byService: Array<{ serviceId: string; name: string; count: number; mttr: number | null }>;
  /** Week buckets (Monday 00:00 UTC) covering the whole range, oldest first. */
  byWeek: Array<{ week: string; count: number; bySeverity: Partial<Record<IncidentSeverity, number>> }>;
  longest: Array<{ id: string; key: string; title: string; severity: IncidentSeverity; durationMs: number; ongoing: boolean }>;
  followUps: { open: number; done: number; overdue: number };
}

// ------------------------------------------------------------------ analytics math

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** Mean, median and p90 of durations (negative values are clamped to zero). */
export function durationStats(values: number[]): DurationStats {
  const v = values.filter((x) => Number.isFinite(x)).map((x) => Math.max(0, x));
  if (!v.length) return { count: 0, mean: null, median: null, p90: null };
  const sorted = [...v].sort((a, b) => a - b);
  return {
    count: v.length,
    mean: v.reduce((a, b) => a + b, 0) / v.length,
    median: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
  };
}

/** Start (Monday 00:00 UTC) of the week containing `ms`. */
export function weekStartUtc(ms: number): number {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

/** Compact duration such as "45s", "12m", "3h 05m" or "2d 4h". */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// ------------------------------------------------------------------ postmortem template

export interface PostmortemInput {
  key: string;
  title: string;
  severity: IncidentSeverity;
  state: IncidentState;
  summary: string;
  rootCause: string;
  customerImpact: boolean;
  impactScope: string;
  impactStartedAt: string | null;
  impactEndedAt: string | null;
  detectedAt: string | null;
  declaredAt: string;
  acknowledgedAt: string | null;
  stabilizedAt: string | null;
  resolvedAt: string | null;
  commander: string | null;
  roles: Array<{ role: string; user: string }>;
  services: string[];
  tags: string[];
  timeline: Array<{ at: string; type: TimelineType; body: string; author: string | null; starred: boolean }>;
  tasks: Array<{ title: string; done: boolean; followUp: boolean; assignee: string | null; dueAt: string | null }>;
}

const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const span = (a: string | null, b: string | null) => (a && b ? formatDurationMs(new Date(b).getTime() - new Date(a).getTime()) : null);
const oneLine = (s: string, max = 280) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const placeholder = (hint: string) => `_${hint}_`;

/**
 * Builds the postmortem draft. The timeline uses starred entries when there are any (all entries
 * otherwise); action items come from follow-up tasks when there are any (all tasks otherwise).
 */
export function renderPostmortem(p: PostmortemInput): string {
  const out: string[] = [];
  out.push(`# ${p.key} postmortem: ${p.title}`, '');
  const rows: Array<[string, string]> = [
    ['Severity', SEVERITY_META[p.severity].label],
    ['State', STATE_META[p.state].label],
    ['Commander', p.commander ?? 'Unassigned'],
  ];
  for (const r of p.roles) rows.push([r.role, r.user]);
  if (p.services.length) rows.push(['Services', p.services.join(', ')]);
  if (p.tags.length) rows.push(['Tags', p.tags.map((t) => `\`${t}\``).join(' ')]);
  if (p.detectedAt) rows.push(['Detected', utc(p.detectedAt)]);
  rows.push(['Declared', utc(p.declaredAt)]);
  if (p.acknowledgedAt) {
    const from = p.detectedAt && p.detectedAt <= p.acknowledgedAt ? p.detectedAt : p.declaredAt;
    const after = from <= p.acknowledgedAt ? ` (${span(from, p.acknowledgedAt)} after ${from === p.detectedAt ? 'detection' : 'declaration'})` : '';
    rows.push(['First acknowledged', `${utc(p.acknowledgedAt)}${after}`]);
  }
  if (p.stabilizedAt) rows.push(['Stabilized', utc(p.stabilizedAt)]);
  if (p.resolvedAt) rows.push(['Resolved', `${utc(p.resolvedAt)} (${span(p.declaredAt, p.resolvedAt)} after declaration)`]);
  const detectGap = span(p.detectedAt, p.declaredAt);
  if (p.detectedAt && detectGap) rows.push(['Time to declare', detectGap]);
  out.push('| | |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v.replace(/\|/g, '\\|')} |`), '');

  out.push('## Summary', '', p.summary.trim() || placeholder('What happened, in two or three sentences a customer could understand.'), '');

  out.push('## Customer impact', '');
  if (p.customerImpact) {
    out.push(p.impactScope.trim() || placeholder('Who was affected and how.'));
    const window = p.impactStartedAt
      ? `${utc(p.impactStartedAt)} → ${p.impactEndedAt ? utc(p.impactEndedAt) : 'ongoing'}${p.impactEndedAt ? ` (${span(p.impactStartedAt, p.impactEndedAt)})` : ''}`
      : null;
    if (window) out.push('', `**Impact window:** ${window}`);
  } else {
    out.push('No customer impact was recorded for this incident.');
  }
  out.push('');

  const starred = p.timeline.filter((e) => e.starred);
  const entries = (starred.length ? starred : p.timeline).slice().sort((a, b) => a.at.localeCompare(b.at));
  out.push('## Timeline', '');
  if (entries.length) {
    out.push(starred.length ? 'Key moments starred on the incident timeline. All times UTC.' : 'All times UTC.', '');
    for (const e of entries) out.push(`- **${utc(e.at)}** — ${oneLine(e.body) || e.type}${e.author ? ` (${e.author})` : ''}`);
  } else {
    out.push(placeholder('No timeline entries yet.'));
  }
  out.push('');

  out.push('## Root cause', '', p.rootCause.trim() || placeholder('The underlying cause, and why our safeguards did not catch it.'), '');

  const followUps = p.tasks.filter((t) => t.followUp);
  const items = followUps.length ? followUps : p.tasks;
  out.push('## Action items', '');
  if (items.length) {
    for (const t of items) {
      const extra = [t.assignee ? `owner: ${t.assignee}` : 'unassigned', t.dueAt ? `due ${t.dueAt.slice(0, 10)}` : null].filter(Boolean).join(', ');
      out.push(`- [${t.done ? 'x' : ' '}] ${oneLine(t.title, 200)} (${extra})`);
    }
  } else {
    out.push(placeholder('Add follow-up tasks on the incident; they are listed here.'));
  }
  out.push('');

  out.push('## Lessons learned', '', '### What went well', '', '- ', '', '### What went wrong', '', '- ', '', '### Where we got lucky', '', '- ', '');
  return out.join('\n');
}
