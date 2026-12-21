// Shapes of the error tracking API (/api/v1/errors). Dates arrive as ISO strings; series as epoch ms.

export type IssueStatus = 'unresolved' | 'resolved' | 'ignored' | 'archived';
export type IssueTab = IssueStatus | 'all';
export type IssuePriority = 'high' | 'medium' | 'low';
export type IssueSort = 'last_seen' | 'first_seen' | 'events' | 'users' | 'priority' | 'trend';
export type ResolveMode = 'now' | 'next_release' | 'in_version';
export type ErrorSourceKind = 'apm' | 'rum' | 'logs' | 'mobile' | 'sdk';
export const ERROR_SOURCES: ErrorSourceKind[] = ['apm', 'rum', 'logs', 'mobile', 'sdk'];
export const ERROR_LEVELS = ['fatal', 'error', 'warning', 'info'] as const;
export type AlertTrigger = 'new_issue' | 'regression' | 'spike' | 'users' | 'frequency';

export interface IssueLink {
  kind: string;
  id: string;
  url: string;
  title?: string;
}

export interface IssueSummary {
  id: string;
  shortId: number;
  title: string;
  culprit: string | null;
  errorType: string | null;
  message: string | null;
  service: string;
  platform: string | null;
  level: string;
  status: IssueStatus;
  priority: IssuePriority;
  priorityManual: boolean;
  sources: string[];
  envs: string[];
  assignee: string | null;
  assigneeName: string | null;
  count: number;
  userCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  firstRelease: string | null;
  lastRelease: string | null;
  regressedAt: string | null;
  regressedInRelease: string | null;
  resolveMode: ResolveMode | null;
  resolvedInRelease: string | null;
  resolvedAt: string | null;
  ignoreUntil: { count?: number; users?: number; until?: string; baseCount: number; baseUsers: number } | null;
  links: IssueLink[];
  handled: boolean | null;
  isNew: boolean;
  isRegressed: boolean;
  mergedIntoId: string | null;
}

export interface IssueListItem extends IssueSummary {
  windowCount: number;
  spark: number[];
}

export interface IssueList {
  issues: IssueListItem[];
  total: number;
  counts: Record<IssueTab, number>;
  /** The tab listed: the requested one, else unresolved (all when the search filters on status). */
  status: IssueTab;
  from: number;
  to: number;
  step: number;
}

export interface ErrorOverview {
  from: number;
  to: number;
  step: number;
  series: number[];
  events: number;
  issues: number;
  newIssues: number;
  regressed: number;
  unresolved: number;
}

export interface FacetValue {
  value: string;
  count: number;
}

export interface IssueFacets {
  services: FacetValue[];
  envs: FacetValue[];
  releases: FacetValue[];
  sources: FacetValue[];
  teams: string[];
}

export interface Assignees {
  users: Array<{ id: string; name: string; email: string }>;
  teams: string[];
}

export interface ErrorFrame {
  function: string | null;
  module: string | null;
  file: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
  normalized: string;
  contextLine?: string;
  preContext?: string[];
  postContext?: string[];
  mapped?: { file: string | null; line: number | null; column: number | null; function: string | null };
}

export interface Breadcrumb {
  ts?: string;
  type?: string;
  category?: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

export interface ErrorEvent {
  id: string;
  eventId: string | null;
  issueId: string;
  fingerprint: string;
  ts: string;
  receivedAt: string;
  source: string;
  service: string;
  env: string;
  release: string | null;
  platform: string | null;
  level: string;
  errorType: string | null;
  message: string | null;
  culprit: string | null;
  handled: boolean | null;
  user: { id?: string; email?: string; username?: string } | null;
  sessionId: string | null;
  traceId: string | null;
  spanId: string | null;
  url: string | null;
  tags: Record<string, string>;
  frames: ErrorFrame[];
  causes: Array<{ type: string; message: string; frames: ErrorFrame[] }>;
  breadcrumbs: Breadcrumb[];
  context: Record<string, unknown>;
  request: { method?: string | null; url?: string | null; headers?: Record<string, unknown> | null } | null;
  resource: string | null;
}

export type EventListItem = Pick<
  ErrorEvent,
  'id' | 'eventId' | 'ts' | 'source' | 'env' | 'release' | 'level' | 'message' | 'culprit' | 'handled' | 'user' | 'traceId' | 'sessionId' | 'url' | 'tags' | 'platform'
>;

export interface ActivityItem {
  id: string;
  issueId: string;
  ts: string;
  kind: string;
  userId: string | null;
  actor: string;
  text: string;
  data: Record<string, unknown>;
  editedAt: string | null;
}

export interface SuspectCommit {
  sha: string;
  message?: string;
  author?: string;
  files?: string[];
  url?: string;
  ts?: string;
  release: string;
  matched: Array<{ file: string; frame: number; line: number | null }>;
  score: number;
}

export interface OwnershipRule {
  id: string;
  position: number;
  kind: string;
  pattern: string;
  owners: string[];
  source: string;
  enabled: boolean;
  createdAt?: string;
}

export interface IssueDetail {
  issue: IssueSummary & { sample: Record<string, unknown>; fingerprint: string };
  fingerprints: Array<{ fingerprint: string; own: boolean; origin: { id: string; shortId: number; title: string } | null; count: number; lastSeenAt: number | null }>;
  merged: Array<{ id: string; shortId: number; title: string }>;
  latestEvent: ErrorEvent | null;
  sourceLinks: Array<string | null>;
  stats24h: Array<{ ts: number; count: number }>;
  stats30d: Array<{ ts: number; count: number }>;
  envs: Array<{ env: string; count: number }>;
  releases: Array<{ release: string; count: number; firstSeenAt: number; lastSeenAt: number }>;
  tags: Array<{ key: string; total: number; values: Array<{ value: string; count: number; pct: number }> }>;
  activity: ActivityItem[];
  owners: { assignee: string | null; owners: string[]; rule: OwnershipRule | null; reason: 'rule' | 'codeowners' | 'service' | null; names: Record<string, string> } | null;
  suspectCommits: SuspectCommit[];
  alerts: Array<{ ruleId: string; ruleName: string; trigger: AlertTrigger; open: boolean; firedAt: string; resolvedAt: string | null; alertId: number | null; serviceId: string | null; lastValue: number | null }>;
  links: { apm: string | null; rum: string[]; traces: string[]; logs: string | null; replays: string[] };
}

export interface EventPage {
  event: ErrorEvent;
  prev: string | null;
  next: string | null;
  sourceLinks: Array<string | null>;
}

export interface AffectedUser {
  userKey: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** E-mail, else username, else the user key's value. */
  display: string;
  id: string | null;
  email: string | null;
  username: string | null;
}

export interface SimilarIssue {
  issue: IssueSummary;
  score: number;
  /** Shared-frame similarity, null when either issue has no frames. */
  frames: number | null;
  message: number;
}

export interface Writeup {
  flavor: 'github' | 'jira' | 'markdown';
  title: string;
  body: string;
  url: string;
  newIssueUrl: string | null;
}

export interface IssuePatch {
  status?: IssueStatus;
  resolve?: { mode: ResolveMode; version?: string | null } | null;
  ignore?: { count?: number; users?: number; minutes?: number; until?: string } | null;
  assignee?: string | null;
  priority?: IssuePriority;
}

export interface SavedFilter {
  id: string;
  name: string;
  query: string;
  sort: IssueSort;
  createdBy: string | null;
  createdAt: string;
}

export interface FingerprintRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  matchers: Array<{ field: string; pattern: string }>;
  fingerprint: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AlertFilters {
  services?: string[];
  envs?: string[];
  teams?: string[];
  sources?: string[];
  levels?: string[];
  query?: string;
}

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AlertTrigger;
  threshold: number | null;
  windowMinutes: number;
  filters: AlertFilters;
  page: boolean;
  serviceId: string | null;
  severity: string;
  channelIds: string[];
  frequencyMinutes: number;
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AlertRuleInput = Pick<AlertRule, 'name' | 'enabled' | 'trigger' | 'threshold' | 'windowMinutes' | 'filters' | 'page' | 'serviceId' | 'severity' | 'channelIds' | 'frequencyMinutes'>;

export interface AlertPreviewHit {
  issueId: string;
  shortId: number;
  title: string;
  service: string;
  value: number;
  reason: string;
}

export interface ErrorProject {
  id: number;
  name: string;
  service: string;
  env: string | null;
  platform: string | null;
  publicKey: string;
  dsn: string;
  active: boolean;
  ingestKeyId: string | null;
  ingestKeyName: string | null;
  eventCount: number;
  lastEventAt: number | null;
  createdAt: number;
}

export interface ErrorWebhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  hasSecret: boolean;
  lastStatus: number | null;
  lastError: string | null;
  lastDeliveryAt: string | null;
  createdAt: string;
}

export interface SourceMapItem {
  id: string;
  service: string;
  release: string;
  file: string;
  size: number;
  createdAt: string;
}

export interface ReleaseHealth {
  service: string;
  version: string;
  firstSeenAt: string;
  lastSeenAt: string;
  deployedAt: string | null;
  envs: string[];
  commitCount: number;
  events: number;
  newIssues: number;
  regressedIssues: number;
  errorsPerHour: number;
  sessions: number;
  erroredSessions: number;
  crashedSessions: number;
  crashFreeSessions: number | null;
  crashFreeUsers: number | null;
  adoption: number | null;
  users: number;
}

export interface ReleaseCommit {
  sha: string;
  message?: string;
  author?: string;
  files?: string[];
  url?: string;
  ts?: string;
}

export interface ReleaseDetail {
  release: { service: string; version: string; firstSeenAt: string; lastSeenAt: string; deployedAt: string | null; envs: string[]; commits: ReleaseCommit[]; repoUrl: string | null };
  health: ReleaseHealth;
  previous: ReleaseHealth | null;
  newIssues: Array<IssueSummary & { releaseCount: number }>;
  regressedIssues: Array<IssueSummary & { releaseCount: number }>;
  topIssues: Array<IssueSummary & { releaseCount: number }>;
  series: { step: number; points: Array<{ ts: number; events: number; sessions: number; crashed: number }> };
}

export interface ReleaseCompare {
  a: ReleaseHealth;
  b: ReleaseHealth;
  delta: { events: number; errorsPerHour: number | null; crashFreeSessions: number | null; crashFreeUsers: number | null; newIssues: number };
  onlyInA: Array<IssueSummary & { releaseCount: number }>;
  onlyInB: Array<IssueSummary & { releaseCount: number }>;
  shared: number;
}

export interface ErrorSources {
  builtIn: Array<{ kind: string; issues: number }>;
  registered: Array<{ name: string; kind: string; description?: string; mode: 'push' | 'pull' }>;
}
