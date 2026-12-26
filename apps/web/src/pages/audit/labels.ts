// Labels, tones and links for audit events, shared by the audit explorer and the stream filters.
import { titleCase } from '../../lib/format';
import type { BadgeTone } from '../../components/ui';

export const ENTITY_LABELS: Record<string, string> = {
  alert: 'Alert',
  api_key: 'API key',
  audit_log: 'Audit log',
  audit_settings: 'Audit retention',
  audit_stream: 'Audit stream',
  channel: 'Channel',
  cloud_account: 'Cloud account',
  contact_method: 'Contact method',
  debugger_probe: 'Live debugger point',
  dashboard: 'Dashboard',
  escalation_policy: 'Escalation policy',
  host: 'Host',
  incident: 'Incident',
  ingest_key: 'Ingest key',
  integration_key: 'Integration key',
  llm_price: 'LLM price',
  llm_settings: 'LLM settings',
  location: 'Location',
  maintenance_window: 'Maintenance window',
  monitor: 'Monitor',
  role: 'Custom role',
  schedule: 'Schedule',
  schedule_override: 'Schedule override',
  scim_settings: 'SCIM settings',
  scim_token: 'SCIM token',
  scrape_target: 'Scrape target',
  security_policy: 'Sign-in policy',
  service: 'Service',
  service_account: 'Service account',
  settings: 'Settings',
  slo: 'SLO',
  sso_provider: 'Identity provider',
  status_page: 'Status page',
  team: 'Team',
  telemetry_retention: 'Telemetry retention',
  browser_origins: 'Browser origins',
  user: 'Member',
};

export const ACTION_LABELS: Record<string, string> = {
  create: 'Created',
  update: 'Updated',
  delete: 'Deleted',
  rotate: 'Rotated',
  rotate_token: 'Rotated token',
  setup: 'Completed setup',
  pause: 'Paused',
  resume: 'Resumed',
  import: 'Imported',
  export: 'Exported',
  clone: 'Cloned',
  end: 'Ended',
  mute: 'Muted',
  unmute: 'Unmuted',
  test: 'Sent a test',
  restore_defaults: 'Restored defaults',
  password_change: 'Changed password',
  maintenance_start: 'Started maintenance',
  maintenance_end: 'Ended maintenance',
  login: 'Signed in',
  login_failed: 'Sign-in failed',
  logout: 'Signed out',
  invite: 'Sent an invitation',
  invitation_accepted: 'Accepted the invitation',
  password_forgotten: 'Asked for a new password',
  password_link: 'Sent a password link',
  password_reset: 'Chose a new password',
  mfa_enable: 'Turned on 2FA',
  mfa_disable: 'Turned off 2FA',
  mfa_reset: 'Reset 2FA',
  mfa_recovery_codes: 'New recovery codes',
  mfa_recovery_code_used: 'Used a recovery code',
  session_revoke: 'Ended a session',
  sessions_revoke: 'Ended sessions',
  sessions_revoke_all: 'Signed everyone out',
  deactivate: 'Deactivated',
  reactivate: 'Reactivated',
  add_member: 'Added a member',
  update_member: 'Changed a member’s role',
  remove_member: 'Removed a member',
  assign_resource: 'Assigned a resource',
  unassign_resource: 'Unassigned a resource',
  status_update: 'Posted an update',
  add_note: 'Added a note',
  codeowners: 'Imported CODEOWNERS',
  pull_request: 'Opened a pull request',
  rollout: 'Changed the rollout',
};

export const VIA_LABELS: Record<string, string> = {
  session: 'Web app',
  api_key: 'API key',
  scim: 'SCIM',
  system: 'System',
};

/** Past tense of the verbs that open an action name, such as "create" in "create_task". */
const VERBS: Record<string, string> = {
  accept: 'Accepted',
  ack: 'Acknowledged',
  acknowledge: 'Acknowledged',
  add: 'Added',
  allow: 'Allowed',
  announce: 'Announced',
  apply: 'Applied',
  approve: 'Approved',
  archive: 'Archived',
  assign: 'Assigned',
  cancel: 'Canceled',
  check: 'Checked',
  clear: 'Cleared',
  collect: 'Collected',
  commit: 'Committed',
  config: 'Configured',
  create: 'Created',
  decline: 'Declined',
  delete: 'Deleted',
  detect: 'Detected',
  disable: 'Turned off',
  discard: 'Discarded',
  discover: 'Discovered',
  disengage: 'Released',
  dismiss: 'Dismissed',
  duplicate: 'Duplicated',
  enable: 'Turned on',
  engage: 'Engaged',
  escalate: 'Escalated',
  evaluate: 'Evaluated',
  expire: 'Expired',
  finish: 'Finished',
  halt: 'Halted',
  install: 'Installed',
  lift: 'Lifted',
  link: 'Linked',
  load: 'Loaded',
  map: 'Mapped',
  mark: 'Marked',
  merge: 'Merged',
  notify: 'Notified',
  open: 'Opened',
  page: 'Paged',
  pin: 'Pinned',
  poll: 'Polled',
  post: 'Posted',
  publish: 'Published',
  put: 'Saved',
  quarantine: 'Quarantined',
  query: 'Ran a query',
  recover: 'Recovered',
  refresh: 'Refreshed',
  reindex: 'Reindexed',
  reject: 'Rejected',
  release: 'Released',
  remove: 'Removed',
  rename: 'Renamed',
  reopen: 'Reopened',
  reorder: 'Reordered',
  replace: 'Replaced',
  request: 'Requested',
  rerun: 'Ran again',
  rescan: 'Rescanned',
  resend: 'Resent',
  reset: 'Reset',
  resolve: 'Resolved',
  restart: 'Restarted',
  restore: 'Restored',
  retry: 'Retried',
  revert: 'Reverted',
  revoke: 'Revoked',
  rollback: 'Rolled back',
  run: 'Ran',
  sample: 'Sampled',
  scan: 'Scanned',
  send: 'Sent',
  set: 'Set',
  settings: 'Changed settings',
  share: 'Shared',
  skip: 'Skipped',
  snapshot: 'Took a snapshot',
  star: 'Starred',
  start: 'Started',
  stop: 'Stopped',
  sync: 'Synced',
  toggle: 'Switched',
  uninstall: 'Uninstalled',
  unmanage: 'Stopped managing',
  unmerge: 'Unmerged',
  unquarantine: 'Released from quarantine',
  unshare: 'Stopped sharing',
  unstar: 'Unstarred',
  upgrade: 'Upgraded',
  upload: 'Uploaded',
  upsert: 'Saved',
  verify: 'Verified',
};

const WORDS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  app: 'app',
  appsec: 'app security',
  cert: 'certificate',
  ci: 'CI',
  cloudmap: 'cloud map',
  codesec: 'code security',
  ct: 'transparency log',
  dataobs: 'data quality',
  dbm: 'database',
  devtools: 'delivery',
  fleet: 'agent',
  gitops: 'config as code',
  gpu: 'GPU',
  iac: 'infrastructure code',
  intel: 'threat intelligence',
  k8s: 'Kubernetes',
  llm: 'LLM',
  mfa: '2FA',
  oncall: 'on-call',
  osv: 'vulnerability feed',
  posture: 'cloud security',
  rpa: 'automation',
  rum: 'browser app',
  sarif: 'SARIF',
  sbom: 'SBOM',
  scim: 'SCIM',
  sdk: 'SDK',
  sds: 'sensitive data',
  sns: 'SNS',
  siem: 'SIEM',
  slo: 'SLO',
  sso: 'SSO',
};

const spell = (words: string[]): string => {
  const text = words.map((w) => WORDS[w] ?? w).join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** "workflow.run" reads "Ran": the area is dropped because the target names the kind of thing. */
export function actionLabel(action: string): string {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const tail = action.slice(action.lastIndexOf('.') + 1);
  if (ACTION_LABELS[tail]) return ACTION_LABELS[tail];
  const words = tail.split('_');
  const past = (verb: string | undefined) => (verb ? (VERBS[verb] ?? ACTION_LABELS[verb]) : undefined);
  const phrase = (verb: string, noun: string[]) => [verb, ...noun.map((w) => WORDS[w] ?? w)].join(' ');
  if (words[0] === 'bulk') return phrase(past(words[1]) ?? spell(words.slice(1)), ['in', 'bulk']);
  const first = past(words[0]);
  if (first) return phrase(first, words.slice(1));
  // "experiment_start" names the thing first.
  const last = past(words.at(-1));
  return last ? phrase(last, words.slice(0, -1)) : spell(words);
}

export const entityLabel = (type: string): string => ENTITY_LABELS[type] ?? spell(type.split(/[_.]/));

export const viaLabel = (via: string | null): string => VIA_LABELS[via ?? 'system'] ?? titleCase(via ?? 'system');

export function actionTone(action: string): BadgeTone {
  if (action === 'login_failed' || action === 'delete' || action.endsWith('_delete')) return 'rose';
  if (['create', 'setup', 'resume', 'reactivate', 'mfa_enable', 'add_member', 'assign_resource'].includes(action)) return 'emerald';
  if (['deactivate', 'mfa_disable', 'mfa_reset', 'sessions_revoke_all', 'remove_member', 'unassign_resource', 'pause'].includes(action)) return 'amber';
  if (action === 'update' || action === 'update_member' || action === 'import') return 'sky';
  if (action === 'export') return 'violet';
  if (action.includes('token') || action.includes('password') || action.startsWith('rotate') || action.startsWith('mfa_')) return 'amber';
  return 'neutral';
}

export interface AuditLinkable {
  action: string;
  entityType: string;
  entityId: string | null;
  meta: Record<string, unknown> | null;
  userId?: string | null;
  userName?: string | null;
  entityName?: string | null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Where the target of an event lives in the app (null when it no longer exists or has no page). */
export function entityLink(e: AuditLinkable): string | null {
  const id = e.entityId;
  const meta = e.meta ?? {};
  if (e.action === 'delete') return null;
  switch (e.entityType) {
    case 'monitor':
      return id ? `/monitors/${id}` : '/monitors';
    case 'alert':
      return id ? `/alerts/${id}` : '/alerts';
    case 'service':
      return id ? `/services/${id}` : null;
    case 'escalation_policy':
      return id ? `/escalation-policies/${id}` : null;
    case 'schedule':
      return id ? `/schedules/${id}` : null;
    case 'schedule_override':
      return str(meta.scheduleId) ? `/schedules/${str(meta.scheduleId)}` : null;
    case 'integration_key':
      return str(meta.serviceId) ? `/services/${str(meta.serviceId)}` : null;
    case 'slo':
      return id ? `/slos/${id}` : null;
    case 'status_page':
      return id ? `/status-pages/${id}` : null;
    case 'incident':
      return id ? `/incidents/${id}` : '/incidents';
    case 'dashboard':
      return id ? `/dashboards/${id}` : '/dashboards';
    case 'maintenance_window':
      return '/maintenance';
    case 'channel':
      return '/channels';
    case 'location':
      return '/locations';
    case 'user':
      return id ? `/users?member=${id}` : '/users';
    case 'team':
      return id ? `/users?tab=teams&team=${id}` : '/users?tab=teams';
    case 'role':
      return '/users?tab=roles';
    case 'service_account':
      return id ? `/users?tab=service-accounts&account=${id}` : '/users?tab=service-accounts';
    case 'api_key':
      return '/users?tab=api-keys';
    case 'sso_provider':
    case 'scim_token':
    case 'scim_settings':
    case 'security_policy':
      return '/settings?tab=authentication';
    case 'audit_stream':
    case 'audit_settings':
      return '/settings?tab=audit';
    case 'settings':
      return id?.startsWith('incident_') ? '/incidents/settings' : '/settings';
    default:
      return null;
  }
}

/** Human-readable name for the target: recorded with the event, else its current name. */
export function entityName(e: AuditLinkable): string | null {
  const meta = e.meta ?? {};
  const self = e.entityType === 'user' && e.entityId && e.entityId === e.userId ? str(e.userName) : undefined;
  return str(meta.name) ?? str(meta.title) ?? str(meta.slug) ?? str(meta.email) ?? self ?? str(e.entityName) ?? null;
}

/** Who acted when no member did: the SCIM token for provisioning, otherwise Opsvorn itself. */
export function systemActor(e: AuditLinkable & { via?: string | null }): string {
  const token = str(e.meta?.scimToken);
  if (e.via === 'scim') return token ? `SCIM · ${token}` : 'SCIM provisioning';
  return 'System';
}
