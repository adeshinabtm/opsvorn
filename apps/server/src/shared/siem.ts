// Cloud SIEM: detection rules over logs, security signals, MITRE ATT&CK coverage and threat intel.
// Shared by the server (security/siem) and the web UI (pages/security); keep it free of Node APIs.
import type { LogEntry } from './logs';

export const SIEM_SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;
export type SiemSeverity = (typeof SIEM_SEVERITIES)[number];
export const SIEM_SEVERITY_RANK: Record<SiemSeverity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export const SIEM_RULE_TYPES = ['threshold', 'new_value', 'anomaly', 'impossible_travel', 'sequence', 'threat_intel'] as const;
export type SiemRuleType = (typeof SIEM_RULE_TYPES)[number];

export const SIEM_RULE_TYPE_META: Record<SiemRuleType, { label: string; description: string }> = {
  threshold: { label: 'Threshold', description: 'Count or distinct values of a log query, grouped by fields, over a rolling window.' },
  new_value: { label: 'New value', description: 'The first time a value appears for a group (a new country for a user), after a learning period.' },
  anomaly: { label: 'Anomaly', description: 'Volume (or the sum of a field) far above its own baseline for the same group.' },
  impossible_travel: { label: 'Impossible travel', description: 'Two logins by the same user from places too far apart for the time between them.' },
  sequence: { label: 'Sequence', description: 'Step A then step B (then C) by the same entity within a time limit.' },
  threat_intel: { label: 'Threat intel', description: 'Log fields that match an indicator (IP, network or domain) on a threat intel list.' },
};

export const SIGNAL_STATUSES = ['open', 'under_review', 'archived'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];
export const SIGNAL_STATUS_LABELS: Record<SignalStatus, string> = { open: 'Open', under_review: 'Under review', archived: 'Archived' };

export const ARCHIVE_REASONS = ['true_positive_benign', 'false_positive', 'testing', 'resolved', 'duplicate', 'other'] as const;
export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];
export const ARCHIVE_REASON_LABELS: Record<ArchiveReason, string> = {
  true_positive_benign: 'Expected activity',
  false_positive: 'False positive',
  testing: 'Testing or maintenance',
  resolved: 'Threat contained',
  duplicate: 'Duplicate',
  other: 'Other',
};

export const ENTITY_TYPES = ['user', 'ip', 'host', 'service', 'resource'] as const;
export type SiemEntityType = (typeof ENTITY_TYPES)[number];
export const ENTITY_TYPE_LABELS: Record<SiemEntityType, string> = { user: 'User', ip: 'IP address', host: 'Host', service: 'Service', resource: 'Resource' };

export interface SiemEntity {
  type: SiemEntityType;
  value: string;
}

/**
 * Where entities are found in logs, per source convention. The first field that has a value wins,
 * so standard attributes come first. Investigations search every field of the type.
 */
export const ENTITY_FIELDS: Record<SiemEntityType, string[]> = {
  user: [
    '@usr.email',
    '@usr.name',
    '@usr.id',
    '@userIdentity.userName',
    '@userIdentity.arn',
    '@actor.alternateId',
    '@user.username',
  ],
  ip: ['@network.client.ip', '@sourceIPAddress', '@client.ipAddress', '@sourceIPs', '@http.client_ip'],
  host: ['host'],
  service: ['service'],
  resource: ['@requestParameters.bucketName', '@objectRef.name', '@target.id'],
};

export type ThresholdOperator = '>' | '>=';

export interface SiemSeverityCase {
  /** Raises the signal to `severity` once the measured value reaches this threshold. */
  threshold: number;
  severity: SiemSeverity;
}

export interface ThresholdDefinition {
  query: string;
  /** Up to three fields; one signal per distinct group. */
  groupBy: string[];
  measure: 'count' | 'cardinality';
  /** Field counted by `cardinality`. */
  field?: string;
  operator: ThresholdOperator;
  threshold: number;
  windowMinutes: number;
  cases?: SiemSeverityCase[];
}

export interface NewValueDefinition {
  query: string;
  /** The value that is learned (a country, an IP, an API key id…). */
  field: string;
  /** Values are learned per group (per user, per account…); empty = globally. */
  groupBy: string[];
  /** Values a group shows during its first days (per user, per account…) are learned without a signal. */
  learningDays: number;
  /** Values unseen for this many days are forgotten (and signal again when they come back). */
  forgetDays: number;
}

export interface AnomalyDefinition {
  query: string;
  groupBy: string[];
  /** count of logs, or sum of a numeric field (bytes sent…) per bucket. */
  measure: 'count' | 'sum';
  field?: string;
  bucketMinutes: number;
  /** History the baseline is computed from. */
  baselineHours: number;
  /** Standard deviations above the baseline mean that count as anomalous. */
  sensitivity: number;
  /** Buckets below this value never signal, however unusual. */
  minValue: number;
}

export interface ImpossibleTravelDefinition {
  /** Successful authentications. */
  query: string;
  userField: string;
  ipField: string;
  /** ISO 3166 alpha-2 country code; used with a built-in table of country centroids. */
  countryField?: string;
  /** Precise coordinates win over the country centroid when present. */
  latitudeField?: string;
  longitudeField?: string;
  /** Faster than this between two logins is impossible (airliners cruise near 900 km/h). */
  maxSpeedKmh: number;
  /** Closer than this is never suspicious (geolocation is imprecise). */
  minDistanceKm: number;
  /** Ignore travel to a country the user has logged in from before. */
  baselineLocations: boolean;
}

export interface SequenceStep {
  name: string;
  query: string;
  /** Field holding the entity that links the steps (may differ per step). */
  entityField: string;
  /** Matches needed for the step to count (5 failures, then a success). */
  minCount: number;
}

export interface SequenceDefinition {
  steps: SequenceStep[];
  /** The whole sequence must happen within this many minutes. */
  withinMinutes: number;
}

export interface ThreatIntelDefinition {
  query: string;
  /** Fields holding IP addresses or domains. */
  fields: string[];
  /** Lists to match; empty = every enabled list. */
  listIds: string[];
}

export type SiemRuleDefinition =
  | ({ type: 'threshold' } & ThresholdDefinition)
  | ({ type: 'new_value' } & NewValueDefinition)
  | ({ type: 'anomaly' } & AnomalyDefinition)
  | ({ type: 'impossible_travel' } & ImpossibleTravelDefinition)
  | ({ type: 'sequence' } & SequenceDefinition)
  | ({ type: 'threat_intel' } & ThreatIntelDefinition);

export interface SiemSuppression {
  /** Logs matching this query never count (known scanners, a backup robot…). */
  query?: string;
  /**
   * New detections that share these field values with a signal created less than
   * `windowMinutes` ago are merged into it instead of opening a new signal.
   */
  fields?: string[];
  windowMinutes?: number;
}

/** auto: high and critical signals page the security service, others notify channels. */
export const SIEM_NOTIFY_MODES = ['auto', 'page', 'notify', 'none'] as const;
export type SiemNotifyMode = (typeof SIEM_NOTIFY_MODES)[number];

export interface SiemRuleInput {
  name: string;
  enabled?: boolean;
  severity: SiemSeverity;
  definition: SiemRuleDefinition;
  suppression?: SiemSuppression;
  /** Detections for the same group within this many minutes extend the open signal. */
  keepAliveMinutes?: number;
  /** A signal stops absorbing new detections after this long; a new one opens. */
  maxDurationMinutes?: number;
  tactic?: string | null;
  technique?: string | null;
  description?: string;
  triage?: string;
  tags?: string[];
  pack?: string | null;
  notify?: SiemNotifyMode;
}

export interface SiemRuleStats {
  signals24h: number;
  signals7d: number;
  open: number;
}

export interface SiemRule extends Required<Omit<SiemRuleInput, 'tactic' | 'technique' | 'pack'>> {
  id: string;
  /** Stable key of an out-of-the-box rule (null for custom rules). */
  key: string | null;
  type: SiemRuleType;
  builtin: boolean;
  /** Builtin rule changed by a user (restore-default brings the catalog version back). */
  modified: boolean;
  tactic: string | null;
  technique: string | null;
  pack: string | null;
  version: number;
  lastRunAt: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  createdAt: string;
  updatedAt: string;
  stats?: SiemRuleStats;
}

/** The same fields as the rules page: names, descriptions, MITRE, tags, stable keys and content packs. */
export function siemRuleMatchesSearch(r: Pick<SiemRule, 'name' | 'key' | 'description' | 'technique' | 'tactic' | 'tags' | 'pack'>, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const hay = [
    r.name, r.key, r.description, r.technique, r.tactic, r.technique && MITRE_TECHNIQUE_NAMES[r.technique], r.tactic && MITRE_TACTIC_NAMES[r.tactic],
    r.pack, SIEM_PACKS.find((p) => p.id === r.pack)?.name, ...r.tags,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(needle);
}

export interface SiemRuleVersion {
  version: number;
  rule: SiemRuleInput;
  user: { id: string; name: string } | null;
  createdAt: string;
}

export interface SiemSignalSummary {
  id: string;
  ruleId: string | null;
  ruleName: string;
  ruleType: SiemRuleType;
  title: string;
  message: string;
  severity: SiemSeverity;
  status: SignalStatus;
  archiveReason: ArchiveReason | null;
  assignee: { id: string; name: string; email: string } | null;
  groupKey: string;
  groupValues: Record<string, string>;
  entities: SiemEntity[];
  tactic: string | null;
  technique: string | null;
  /** Detections merged into the signal. */
  count: number;
  /** Logs that matched. */
  matchCount: number;
  firstSeen: string;
  lastSeen: string;
  createdAt: string;
  alertId: number | null;
  source: string | null;
}

export interface SiemSignalEvent {
  id: string;
  kind: 'created' | 'detected' | 'status' | 'assigned' | 'comment' | 'paged' | 'notified' | 'severity';
  at: string;
  user: { id: string; name: string } | null;
  text: string;
  meta: Record<string, unknown>;
}

export interface SiemSignalDetail extends SiemSignalSummary {
  samples: LogEntry[];
  facts: Record<string, string | number>;
  events: SiemSignalEvent[];
  rule: Pick<SiemRule, 'id' | 'name' | 'type' | 'description' | 'triage' | 'enabled' | 'severity'> | null;
  related: SiemSignalSummary[];
  intel: SiemIntelMatch[];
  logsQuery: string | null;
}

export interface SiemSignalList {
  signals: SiemSignalSummary[];
  total: number;
  nextCursor: string | null;
}

export interface SiemFacetValue {
  value: string;
  label: string;
  count: number;
}

export type SiemSignalFacets = Record<'severity' | 'status' | 'rule' | 'tactic' | 'entityType' | 'assignee' | 'source', SiemFacetValue[]>;

export interface SiemHistogram {
  step: number;
  buckets: { t: number; counts: Record<SiemSeverity, number> }[];
}

/** What a rule would have done over a past range (nothing is stored). */
export interface SiemBacktestResult {
  from: number;
  to: number;
  /** Logs examined that matched the rule queries. */
  matched: number;
  signals: SiemBacktestSignal[];
  /** Detections per bucket. */
  histogram: { t: number; count: number }[];
  step: number;
  truncated: boolean;
  durationMs: number;
  warnings: string[];
}

export interface SiemBacktestSignal {
  groupKey: string;
  groupValues: Record<string, string>;
  title: string;
  severity: SiemSeverity;
  entities: SiemEntity[];
  count: number;
  matchCount: number;
  firstSeen: string;
  lastSeen: string;
  message: string;
  samples: LogEntry[];
}

export interface SiemPreviewQuery {
  name: string;
  query: string;
  count: number;
  error: string | null;
  histogram: { t: number; count: number }[];
  samples: LogEntry[];
}

export interface SiemPreviewResult {
  from: number;
  to: number;
  queries: SiemPreviewQuery[];
}

// ---------------------------------------------------------------------------------- settings

export interface SiemSettings {
  /** On-call service paged by signals (null: nobody is paged). */
  serviceId: string | null;
  /** Signals at or above this severity page the service (rules in "auto" mode). */
  pageMinSeverity: SiemSeverity;
  /** Notification channels told about signals that do not page. */
  channelIds: string[];
  notifyMinSeverity: SiemSeverity;
  /** Rules evaluate logs this many seconds old, so late logs are still seen. */
  evaluationDelaySeconds: number;
  /** Mirror the Opsvorn audit log into logs as source:opsvorn-audit. */
  auditForwarder: boolean;
  signalRetentionDays: number;
}

export const DEFAULT_SIEM_SETTINGS: SiemSettings = {
  serviceId: null,
  pageMinSeverity: 'high',
  channelIds: [],
  notifyMinSeverity: 'medium',
  evaluationDelaySeconds: 30,
  auditForwarder: true,
  signalRetentionDays: 90,
};

export interface SiemForwarderStatus {
  enabled: boolean;
  cursor: number;
  forwarded: number;
  lastRunAt: string | null;
  lastError: string | null;
}

// ---------------------------------------------------------------------------------- suppressions

export interface SiemSuppressionEntry {
  id: string;
  name: string;
  /** null: every rule. */
  ruleId: string | null;
  ruleName: string | null;
  /** Logs matching this query are ignored by the rule(s). */
  query: string;
  reason: string;
  enabled: boolean;
  expiresAt: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------------- threat intel

export const INTEL_INDICATOR_KINDS = ['ip', 'cidr', 'domain'] as const;
export type IntelIndicatorKind = (typeof INTEL_INDICATOR_KINDS)[number];

export interface SiemIntelList {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** Severity of signals raised by matches on this list. */
  severity: SiemSeverity;
  indicators: number;
  updatedAt: string;
  createdAt: string;
}

export interface SiemIntelIndicator {
  value: string;
  kind: IntelIndicatorKind;
  threat: string;
  confidence: number | null;
  description: string;
  addedAt: string;
}

export interface SiemIntelMatch {
  value: string;
  indicator: string;
  kind: IntelIndicatorKind;
  threat: string;
  listId: string;
  listName: string;
}

export interface SiemIntelImportResult {
  added: number;
  updated: number;
  skipped: number;
  errors: { line: number; message: string }[];
  total: number;
}

// ---------------------------------------------------------------------------------- investigator

export interface SiemEntitySummary {
  type: SiemEntityType;
  value: string;
  signals: number;
  open: number;
  maxSeverity: SiemSeverity;
  lastSeen: string;
}

export interface SiemEntityDetail {
  type: SiemEntityType;
  value: string;
  firstSeen: string | null;
  lastSeen: string | null;
  logCount: number;
  logsQuery: string;
  signals: SiemSignalSummary[];
  severityCounts: Record<SiemSeverity, number>;
  histogram: { t: number; count: number; signals: number }[];
  step: number;
  recentLogs: LogEntry[];
  related: { type: SiemEntityType; value: string; signals: number }[];
  intel: SiemIntelMatch[];
}

// ---------------------------------------------------------------------------------- overview & MITRE

export interface SiemOverview {
  from: number;
  to: number;
  severityCounts: Record<SiemSeverity, number>;
  statusCounts: Record<SignalStatus, number>;
  rules: { total: number; enabled: number; firing: number; failing: number };
  topRules: { id: string | null; name: string; count: number; severity: SiemSeverity }[];
  topEntities: SiemEntitySummary[];
  forwarder: SiemForwarderStatus;
}

export interface MitreTechniqueCoverage {
  id: string;
  name: string;
  rules: number;
  enabledRules: number;
  signals: number;
  ruleNames: string[];
}

export interface MitreTacticCoverage {
  id: string;
  name: string;
  techniques: MitreTechniqueCoverage[];
  rules: number;
  signals: number;
}

export interface MitreCoverage {
  from: number;
  to: number;
  tactics: MitreTacticCoverage[];
  coveredTechniques: number;
  totalTechniques: number;
}

export interface SiemContentPack {
  id: string;
  name: string;
  description: string;
  /** Search that finds the pack's logs. */
  sourceQuery: string;
  fields: { field: string; description: string }[];
  rules: number;
  enabledRules: number;
  /** Logs matching sourceQuery in the last 24 hours. */
  logs24h: number;
}

// ---------------------------------------------------------------------------------- MITRE ATT&CK

/** Enterprise ATT&CK tactics in kill-chain order. */
export const MITRE_TACTICS: { id: string; name: string }[] = [
  { id: 'TA0043', name: 'Reconnaissance' },
  { id: 'TA0042', name: 'Resource Development' },
  { id: 'TA0001', name: 'Initial Access' },
  { id: 'TA0002', name: 'Execution' },
  { id: 'TA0003', name: 'Persistence' },
  { id: 'TA0004', name: 'Privilege Escalation' },
  { id: 'TA0005', name: 'Defense Evasion' },
  { id: 'TA0006', name: 'Credential Access' },
  { id: 'TA0007', name: 'Discovery' },
  { id: 'TA0008', name: 'Lateral Movement' },
  { id: 'TA0009', name: 'Collection' },
  { id: 'TA0011', name: 'Command and Control' },
  { id: 'TA0010', name: 'Exfiltration' },
  { id: 'TA0040', name: 'Impact' },
];

/** The techniques most relevant to cloud, Kubernetes, identity and web logs, with their tactics. */
export const MITRE_TECHNIQUES: { id: string; name: string; tactics: string[] }[] = [
  { id: 'T1595', name: 'Active Scanning', tactics: ['TA0043'] },
  { id: 'T1595.002', name: 'Vulnerability Scanning', tactics: ['TA0043'] },
  { id: 'T1592', name: 'Gather Victim Host Information', tactics: ['TA0043'] },
  { id: 'T1589', name: 'Gather Victim Identity Information', tactics: ['TA0043'] },
  { id: 'T1583', name: 'Acquire Infrastructure', tactics: ['TA0042'] },
  { id: 'T1586', name: 'Compromise Accounts', tactics: ['TA0042'] },
  { id: 'T1588', name: 'Obtain Capabilities', tactics: ['TA0042'] },
  { id: 'T1190', name: 'Exploit Public-Facing Application', tactics: ['TA0001'] },
  { id: 'T1078', name: 'Valid Accounts', tactics: ['TA0001', 'TA0003', 'TA0004', 'TA0005'] },
  { id: 'T1078.003', name: 'Valid Accounts: Local Accounts', tactics: ['TA0001', 'TA0003', 'TA0004', 'TA0005'] },
  { id: 'T1078.004', name: 'Valid Accounts: Cloud Accounts', tactics: ['TA0001', 'TA0003', 'TA0004', 'TA0005'] },
  { id: 'T1133', name: 'External Remote Services', tactics: ['TA0001', 'TA0003'] },
  { id: 'T1566', name: 'Phishing', tactics: ['TA0001'] },
  { id: 'T1199', name: 'Trusted Relationship', tactics: ['TA0001'] },
  { id: 'T1059', name: 'Command and Scripting Interpreter', tactics: ['TA0002'] },
  { id: 'T1059.004', name: 'Unix Shell', tactics: ['TA0002'] },
  { id: 'T1609', name: 'Container Administration Command', tactics: ['TA0002'] },
  { id: 'T1610', name: 'Deploy Container', tactics: ['TA0002', 'TA0005'] },
  { id: 'T1053.003', name: 'Cron', tactics: ['TA0002', 'TA0003', 'TA0004'] },
  { id: 'T1053.007', name: 'Container Orchestration Job', tactics: ['TA0002', 'TA0003', 'TA0004'] },
  { id: 'T1204', name: 'User Execution', tactics: ['TA0002'] },
  { id: 'T1098', name: 'Account Manipulation', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1098.001', name: 'Additional Cloud Credentials', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1098.003', name: 'Additional Cloud Roles', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1098.004', name: 'SSH Authorized Keys', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1136', name: 'Create Account', tactics: ['TA0003'] },
  { id: 'T1136.001', name: 'Local Account', tactics: ['TA0003'] },
  { id: 'T1136.003', name: 'Create Account: Cloud Account', tactics: ['TA0003'] },
  { id: 'T1505.003', name: 'Web Shell', tactics: ['TA0003'] },
  { id: 'T1543.002', name: 'Systemd Service', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1546.004', name: 'Unix Shell Configuration Modification', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1547.006', name: 'Kernel Modules and Extensions', tactics: ['TA0003', 'TA0004'] },
  { id: 'T1554', name: 'Compromise Host Software Binary', tactics: ['TA0003'] },
  { id: 'T1574.006', name: 'Dynamic Linker Hijacking', tactics: ['TA0003', 'TA0004', 'TA0005'] },
  { id: 'T1525', name: 'Implant Internal Image', tactics: ['TA0003'] },
  { id: 'T1548', name: 'Abuse Elevation Control Mechanism', tactics: ['TA0004', 'TA0005'] },
  { id: 'T1548.001', name: 'Setuid and Setgid', tactics: ['TA0004', 'TA0005'] },
  { id: 'T1548.003', name: 'Sudo and Sudo Caching', tactics: ['TA0004', 'TA0005'] },
  { id: 'T1611', name: 'Escape to Host', tactics: ['TA0004'] },
  { id: 'T1068', name: 'Exploitation for Privilege Escalation', tactics: ['TA0004'] },
  { id: 'T1562', name: 'Impair Defenses', tactics: ['TA0005'] },
  { id: 'T1562.001', name: 'Disable or Modify Tools', tactics: ['TA0005'] },
  { id: 'T1562.007', name: 'Disable or Modify Cloud Firewall', tactics: ['TA0005'] },
  { id: 'T1562.008', name: 'Disable or Modify Cloud Logs', tactics: ['TA0005'] },
  { id: 'T1070', name: 'Indicator Removal', tactics: ['TA0005'] },
  { id: 'T1620', name: 'Reflective Code Loading', tactics: ['TA0005'] },
  { id: 'T1578', name: 'Modify Cloud Compute Infrastructure', tactics: ['TA0005'] },
  { id: 'T1556', name: 'Modify Authentication Process', tactics: ['TA0003', 'TA0005', 'TA0006'] },
  { id: 'T1556.003', name: 'Pluggable Authentication Modules', tactics: ['TA0003', 'TA0005', 'TA0006'] },
  { id: 'T1556.006', name: 'Multi-Factor Authentication', tactics: ['TA0003', 'TA0005', 'TA0006'] },
  { id: 'T1110', name: 'Brute Force', tactics: ['TA0006'] },
  { id: 'T1110.001', name: 'Password Guessing', tactics: ['TA0006'] },
  { id: 'T1110.003', name: 'Password Spraying', tactics: ['TA0006'] },
  { id: 'T1110.004', name: 'Credential Stuffing', tactics: ['TA0006'] },
  { id: 'T1621', name: 'Multi-Factor Authentication Request Generation', tactics: ['TA0006'] },
  { id: 'T1552', name: 'Unsecured Credentials', tactics: ['TA0006'] },
  { id: 'T1552.005', name: 'Cloud Instance Metadata API', tactics: ['TA0006'] },
  { id: 'T1552.007', name: 'Container API', tactics: ['TA0006'] },
  { id: 'T1528', name: 'Steal Application Access Token', tactics: ['TA0006'] },
  { id: 'T1539', name: 'Steal Web Session Cookie', tactics: ['TA0006'] },
  { id: 'T1003', name: 'OS Credential Dumping', tactics: ['TA0006'] },
  { id: 'T1580', name: 'Cloud Infrastructure Discovery', tactics: ['TA0007'] },
  { id: 'T1526', name: 'Cloud Service Discovery', tactics: ['TA0007'] },
  { id: 'T1087.004', name: 'Account Discovery: Cloud Account', tactics: ['TA0007'] },
  { id: 'T1069', name: 'Permission Groups Discovery', tactics: ['TA0007'] },
  { id: 'T1046', name: 'Network Service Discovery', tactics: ['TA0007'] },
  { id: 'T1613', name: 'Container and Resource Discovery', tactics: ['TA0007'] },
  { id: 'T1021.004', name: 'Remote Services: SSH', tactics: ['TA0008'] },
  { id: 'T1550.001', name: 'Application Access Token', tactics: ['TA0005', 'TA0008'] },
  { id: 'T1530', name: 'Data from Cloud Storage', tactics: ['TA0009'] },
  { id: 'T1213', name: 'Data from Information Repositories', tactics: ['TA0009'] },
  { id: 'T1119', name: 'Automated Collection', tactics: ['TA0009'] },
  { id: 'T1071.001', name: 'Application Layer Protocol: Web Protocols', tactics: ['TA0011'] },
  { id: 'T1090.003', name: 'Multi-hop Proxy', tactics: ['TA0011'] },
  { id: 'T1105', name: 'Ingress Tool Transfer', tactics: ['TA0011'] },
  { id: 'T1571', name: 'Non-Standard Port', tactics: ['TA0011'] },
  { id: 'T1572', name: 'Protocol Tunneling', tactics: ['TA0011'] },
  { id: 'T1537', name: 'Transfer Data to Cloud Account', tactics: ['TA0010'] },
  { id: 'T1567', name: 'Exfiltration Over Web Service', tactics: ['TA0010'] },
  { id: 'T1048', name: 'Exfiltration Over Alternative Protocol', tactics: ['TA0010'] },
  { id: 'T1041', name: 'Exfiltration Over C2 Channel', tactics: ['TA0010'] },
  { id: 'T1496', name: 'Resource Hijacking', tactics: ['TA0040'] },
  { id: 'T1485', name: 'Data Destruction', tactics: ['TA0040'] },
  { id: 'T1486', name: 'Data Encrypted for Impact', tactics: ['TA0040'] },
  { id: 'T1489', name: 'Service Stop', tactics: ['TA0040'] },
  { id: 'T1531', name: 'Account Access Removal', tactics: ['TA0040'] },
  { id: 'T1499', name: 'Endpoint Denial of Service', tactics: ['TA0040'] },
];

export const MITRE_TACTIC_NAMES: Record<string, string> = Object.fromEntries(MITRE_TACTICS.map((t) => [t.id, t.name]));
export const MITRE_TECHNIQUE_NAMES: Record<string, string> = Object.fromEntries(MITRE_TECHNIQUES.map((t) => [t.id, t.name]));

export function mitreUrl(id: string): string {
  if (id.startsWith('TA')) return `https://attack.mitre.org/tactics/${id}/`;
  return `https://attack.mitre.org/techniques/${id.replace('.', '/')}/`;
}

// ---------------------------------------------------------------------------------- content packs

/** Log sources with documented attributes; each out-of-the-box rule belongs to one pack. */
export const SIEM_PACKS: Omit<SiemContentPack, 'rules' | 'enabledRules' | 'logs24h'>[] = [
  {
    id: 'aws-cloudtrail',
    name: 'AWS CloudTrail',
    description: 'Management events from every AWS account: console logins, IAM, S3, EC2 and logging changes.',
    sourceQuery: 'source:cloudtrail',
    fields: [
      { field: '@eventName', description: 'API call, e.g. ConsoleLogin, CreateAccessKey, StopLogging' },
      { field: '@eventSource', description: 'Service endpoint, e.g. iam.amazonaws.com' },
      { field: '@userIdentity.type', description: 'Root, IAMUser, AssumedRole…' },
      { field: '@userIdentity.userName', description: 'IAM user (the entity of most rules)' },
      { field: '@userIdentity.arn', description: 'Principal ARN' },
      { field: '@sourceIPAddress', description: 'Caller IP address' },
      { field: '@errorCode', description: 'Set when the call failed (AccessDenied…)' },
      { field: '@responseElements.ConsoleLogin', description: 'Success or Failure for console logins' },
      { field: '@additionalEventData.MFAUsed', description: 'Yes or No for console logins' },
      { field: '@requestParameters.*', description: 'Call parameters (bucketName, ipPermissions…)' },
    ],
  },
  {
    id: 'kubernetes-audit',
    name: 'Kubernetes audit',
    description: 'API server audit events: exec into pods, privileged workloads, RBAC changes, secret reads.',
    sourceQuery: 'source:kubernetes.audit',
    fields: [
      { field: '@verb', description: 'get, list, create, update, patch, delete…' },
      { field: '@objectRef.resource', description: 'pods, secrets, clusterrolebindings…' },
      { field: '@objectRef.subresource', description: 'exec, attach, portforward…' },
      { field: '@objectRef.namespace', description: 'Namespace of the object' },
      { field: '@objectRef.name', description: 'Name of the object' },
      { field: '@user.username', description: 'Authenticated user or service account' },
      { field: '@sourceIPs', description: 'Client IP addresses' },
      { field: '@responseStatus.code', description: 'HTTP status of the request' },
      { field: '@requestObject.spec.containers', description: 'Pod spec (securityContext.privileged…)' },
    ],
  },
  {
    id: 'okta',
    name: 'Okta / identity provider',
    description: 'Sign-ins, MFA changes and admin actions from an Okta-style system log.',
    sourceQuery: 'source:okta',
    fields: [
      { field: '@eventType', description: 'user.session.start, user.mfa.factor.deactivate…' },
      { field: '@outcome.result', description: 'SUCCESS, FAILURE…' },
      { field: '@actor.alternateId', description: 'User login (email)' },
      { field: '@client.ipAddress', description: 'Client IP address' },
      { field: '@client.geographicalContext.country', description: 'Country name' },
      { field: '@network.client.geoip.country.iso_code', description: 'Country code (set by your pipeline)' },
    ],
  },
  {
    id: 'linux',
    name: 'Linux hosts',
    description: 'sshd, sudo and process events from hosts (auth.log / auditd style).',
    sourceQuery: 'source:(sshd OR sudo OR auditd OR workload)',
    fields: [
      { field: '@evt.name', description: 'authentication, sudo, process_start…' },
      { field: '@evt.outcome', description: 'success or failure' },
      { field: '@usr.name', description: 'Local user' },
      { field: '@network.client.ip', description: 'SSH client address' },
      { field: '@process.name', description: 'Executable name of a started process' },
      { field: '@process.command_line', description: 'Full command line' },
    ],
  },
  {
    id: 'workload',
    name: 'Programs and files',
    description: 'Programs started, important files changed, ports opened and kernel modules loaded, as the Opsvorn agent sees them, and alerts from Falco.',
    sourceQuery: 'source:(workload OR falco)',
    fields: [
      { field: '@evt.name', description: 'process_start, file_create, file_write, file_attributes, file_delete, listen, module_load' },
      { field: '@process.name', description: 'Name of the program' },
      { field: '@process.command_line', description: 'Full command line, with passwords masked' },
      { field: '@process.ancestors', description: 'Names of the programs that led to this one' },
      { field: '@usr.name', description: 'User the program runs as' },
      { field: '@usr.login', description: 'Person who signed in, also after sudo' },
      { field: '@container.id', description: 'Container the program runs in' },
      { field: '@file.path', description: 'File that changed' },
      { field: '@network.destination.ip', description: 'Other end of a connection used as input' },
    ],
  },
  {
    id: 'web',
    name: 'Web access logs',
    description: 'nginx, Apache, load balancer and CDN access logs: scanners, injection attempts, auth failures.',
    sourceQuery: 'source:(nginx OR apache OR alb OR cloudfront)',
    fields: [
      { field: '@http.method', description: 'Request method' },
      { field: '@http.url', description: 'Path and query string' },
      { field: '@http.status_code', description: 'Response status' },
      { field: '@http.useragent', description: 'User agent' },
      { field: '@network.client.ip', description: 'Client address' },
      { field: '@network.bytes_written', description: 'Response size in bytes' },
      { field: '@usr.email', description: 'Signed-in user, when the app logs it' },
    ],
  },
  {
    id: 'opsvorn',
    name: 'Opsvorn audit log',
    description: 'Changes made in your Opsvorn organization, mirrored into logs as source:opsvorn-audit by the audit forwarder.',
    sourceQuery: 'source:opsvorn-audit',
    fields: [
      { field: '@evt.name', description: 'user.create, api_key.create, monitor.delete, user.login_failed…' },
      { field: '@evt.outcome', description: 'success or failure' },
      { field: '@usr.email', description: 'Who did it' },
      { field: '@opsvorn.entity_type', description: 'Changed object type' },
      { field: '@opsvorn.entity_id', description: 'Changed object id' },
      { field: '@opsvorn.meta', description: 'Extra details recorded with the change (role…)' },
      { field: '@network.client.ip', description: 'Client address, when recorded' },
    ],
  },
  {
    id: 'threat-intel',
    name: 'Threat intel',
    description: 'Matches IP addresses and domains in any log against the indicator lists under Threat intel.',
    sourceQuery: '*',
    fields: [
      { field: '@network.client.ip', description: 'Client address (also @sourceIPAddress, @client.ipAddress, @sourceIPs)' },
      { field: '@network.destination.ip', description: 'Destination address of outbound connections' },
      { field: '@dns.question.name', description: 'Resolved domain' },
      { field: '@http.host', description: 'Requested host name' },
      { field: '@url.full', description: 'Full URL (the domain is extracted)' },
    ],
  },
];

// ---------------------------------------------------------------------------------- helpers

/** Stable key of a group: values in group-by order. */
export function groupKeyOf(values: Record<string, string>, fields: string[]): string {
  return fields.map((f) => values[f] ?? '').join(' · ');
}

export function maxSeverity(a: SiemSeverity, b: SiemSeverity): SiemSeverity {
  return SIEM_SEVERITY_RANK[a] >= SIEM_SEVERITY_RANK[b] ? a : b;
}

export function isSiemSeverity(v: unknown): v is SiemSeverity {
  return typeof v === 'string' && (SIEM_SEVERITIES as readonly string[]).includes(v);
}

/** The queries a rule runs (named a, b, c… like the rule editor shows them). */
export function ruleQueries(def: SiemRuleDefinition): { name: string; query: string }[] {
  if (def.type === 'sequence') return def.steps.map((s, i) => ({ name: s.name || String.fromCharCode(97 + i), query: s.query }));
  return [{ name: 'a', query: def.query }];
}

/** Fields a rule groups detections by (one signal per distinct combination). */
export function ruleGroupFields(def: SiemRuleDefinition): string[] {
  switch (def.type) {
    case 'threshold':
    case 'anomaly':
      return def.groupBy;
    case 'new_value':
      return [...def.groupBy, def.field];
    case 'impossible_travel':
      return [def.userField];
    case 'sequence':
      return [def.steps[def.steps.length - 1]?.entityField ?? ''];
    case 'threat_intel':
      return ['indicator'];
  }
}
