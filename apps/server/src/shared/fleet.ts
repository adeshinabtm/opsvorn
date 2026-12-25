// Fleet automation: the inventory of everything that sends data to Opsvorn, remote configuration,
// staged rollouts, SDK remote config, health and drift. Shared by the server and the web app, so
// nothing here may use Node APIs.

// ------------------------------------------------------------------------------ inventory

export const FLEET_KINDS = ['collector', 'agent', 'runner', 'sdk', 'shipper'] as const;
export type FleetKind = (typeof FLEET_KINDS)[number];

export const FLEET_KIND_LABELS: Record<FleetKind, string> = {
  collector: 'Collector',
  agent: 'OpAMP agent',
  runner: 'Runner',
  sdk: 'SDK',
  shipper: 'Shipper',
};

/** How Opsvorn learned about the sender. */
export type FleetSource = 'opamp' | 'runner' | 'telemetry' | 'host';

export const FLEET_SOURCE_LABELS: Record<FleetSource, string> = {
  opamp: 'OpAMP',
  runner: 'Runner poll',
  telemetry: 'Telemetry',
  host: 'Host report',
};

export const FLEET_HEALTH = ['healthy', 'degraded', 'unhealthy', 'silent', 'disconnected', 'unknown'] as const;
export type FleetHealth = (typeof FLEET_HEALTH)[number];

export const FLEET_HEALTH_LABELS: Record<FleetHealth, string> = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  unhealthy: 'Unhealthy',
  silent: 'Silent',
  disconnected: 'Disconnected',
  unknown: 'Unknown',
};

/**
 * Where an agent stands with its remote configuration:
 * - unmanaged: Opsvorn has not assigned it a configuration
 * - unsupported: it cannot receive one (no OpAMP remote config, or an SDK that never polled)
 * - pending: offered, not acknowledged yet
 * - applying / applied / failed: as reported by the agent
 * - drifted: it runs something other than what Opsvorn assigned (or its effective config changed
 *   after it applied ours)
 */
export const FLEET_CONFIG_STATES = ['unmanaged', 'unsupported', 'pending', 'applying', 'applied', 'failed', 'drifted'] as const;
export type FleetConfigState = (typeof FLEET_CONFIG_STATES)[number];

export const FLEET_CONFIG_STATE_LABELS: Record<FleetConfigState, string> = {
  unmanaged: 'Unmanaged',
  unsupported: 'Not configurable',
  pending: 'Pending',
  applying: 'Applying',
  applied: 'Applied',
  failed: 'Failed',
  drifted: 'Drifted',
};

export type FleetRemoteStatus = 'unset' | 'applied' | 'applying' | 'failed';

export interface FleetComponentHealth {
  healthy: boolean;
  status: string;
  lastError: string;
}

export interface FleetHealthReport {
  status?: string;
  lastError?: string;
  /** Epoch ms. */
  startedAt?: number | null;
  components?: Record<string, FleetComponentHealth>;
}

export interface FleetPackageStatus {
  version: string;
  offeredVersion: string;
  status: string;
  error: string;
}

/** Telemetry attributed to the sender over the last hour. */
export interface FleetSignals {
  spans?: number;
  logs?: number;
  metrics?: number;
  /** Runner check results. */
  checks?: number;
}

export interface FleetConfigRef {
  id: string;
  name: string;
  version: number;
}

export interface FleetAgent {
  id: string;
  key: string;
  kind: FleetKind;
  source: FleetSource;
  instanceUid: string | null;
  name: string;
  version: string | null;
  host: string | null;
  os: string | null;
  arch: string | null;
  env: string | null;
  service: string | null;
  tags: Record<string, string>;
  attributes: Record<string, string>;
  capabilities: string[];
  health: FleetHealth;
  healthReport: FleetHealthReport;
  healthChangedAt: string | null;
  configState: FleetConfigState;
  config: FleetConfigRef | null;
  desiredHash: string | null;
  remoteHash: string | null;
  remoteStatus: FleetRemoteStatus | null;
  remoteError: string | null;
  effectiveConfigHash: string | null;
  packages: Record<string, FleetPackageStatus>;
  signals: FleetSignals;
  lastDataAt: string | null;
  targetVersion: string | null;
  versionLag: VersionLag | null;
  pendingRestart: boolean;
  /** Opsvorn re-sends the assigned configuration on the next poll (used to undo drift). */
  pendingResend: boolean;
  connected: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface FleetAgentList {
  agents: FleetAgent[];
  facets: { envs: string[]; versions: string[]; configs: FleetConfigRef[] };
}

export interface FleetEvent {
  id: number;
  at: string;
  agentId: string | null;
  agentName: string | null;
  rolloutId: string | null;
  type: string;
  message: string;
  actor: string | null;
  meta: Record<string, unknown>;
}

export interface FleetAgentDetail {
  agent: FleetAgent;
  effectiveConfig: string | null;
  /** The configuration Opsvorn wants it to run, rendered for this agent. */
  desiredConfig: string | null;
  events: FleetEvent[];
  rollouts: Array<{ id: string; name: string; status: FleetRolloutStatus; targetStatus: FleetTargetStatus; batch: number }>;
}

// ------------------------------------------------------------------------------ selectors

/** Which agents a configuration, rollout or alert rule applies to. Empty fields match everything. */
export interface FleetSelector {
  kinds?: FleetKind[];
  envs?: string[];
  /** Every pair must match a tag or attribute. */
  tags?: Record<string, string>;
  /** Glob patterns (`*` wildcard). */
  hosts?: string[];
  names?: string[];
  services?: string[];
  /** A comparison such as `<1.5.0`, `>=0.110`, `=1.4.0` or a wildcard like `1.4.*`. */
  version?: string;
}

export interface SelectorSubject {
  kind: string;
  name: string;
  env: string | null;
  host: string | null;
  service: string | null;
  version: string | null;
  tags: Record<string, string>;
  attributes?: Record<string, string>;
}

export function globMatch(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p || p === '*') return true;
  const re = new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(value.toLowerCase());
}

export function matchesVersion(expr: string, version: string | null): boolean {
  const e = expr.trim();
  if (!e) return true;
  if (!version) return false;
  const m = /^(<=|>=|==|!=|<|>|=)?\s*(.+)$/.exec(e);
  if (!m) return false;
  const op = m[1] ?? '=';
  const want = m[2]!.trim();
  if (want.includes('*')) {
    const hit = globMatch(want.replace(/^v/, ''), version.replace(/^v/, ''));
    return op === '!=' ? !hit : hit;
  }
  const c = compareVersions(version, want);
  switch (op) {
    case '<':
      return c < 0;
    case '<=':
      return c <= 0;
    case '>':
      return c > 0;
    case '>=':
      return c >= 0;
    case '!=':
      return c !== 0;
    default:
      return c === 0;
  }
}

export function matchesSelector(a: SelectorSubject, s: FleetSelector | null | undefined): boolean {
  if (!s) return true;
  if (s.kinds?.length && !s.kinds.includes(a.kind as FleetKind)) return false;
  if (s.envs?.length && !s.envs.some((e) => e === (a.env ?? '') || (e === '*' && a.env))) return false;
  if (s.hosts?.length && !s.hosts.some((h) => globMatch(h, a.host ?? ''))) return false;
  if (s.names?.length && !s.names.some((n) => globMatch(n, a.name))) return false;
  if (s.services?.length && !s.services.some((n) => globMatch(n, a.service ?? ''))) return false;
  if (s.version && !matchesVersion(s.version, a.version)) return false;
  for (const [k, v] of Object.entries(s.tags ?? {})) {
    const have = a.tags[k] ?? a.attributes?.[k];
    if (have === undefined || !globMatch(v, have)) return false;
  }
  return true;
}

/** "collector, env prod, tag role=gateway" style summary; "all agents" when empty. */
export function describeSelector(s: FleetSelector | null | undefined): string {
  if (!s) return 'All agents';
  const parts: string[] = [];
  if (s.kinds?.length) parts.push(s.kinds.map((k) => FLEET_KIND_LABELS[k] ?? k).join(' or '));
  if (s.envs?.length) parts.push(`env ${s.envs.join(', ')}`);
  if (s.services?.length) parts.push(`service ${s.services.join(', ')}`);
  if (s.hosts?.length) parts.push(`host ${s.hosts.join(', ')}`);
  if (s.names?.length) parts.push(`name ${s.names.join(', ')}`);
  for (const [k, v] of Object.entries(s.tags ?? {})) parts.push(`${k}=${v}`);
  if (s.version) parts.push(`version ${s.version}`);
  return parts.length ? parts.join(' · ') : 'All agents';
}

// ------------------------------------------------------------------------------ versions

function parseVersion(v: string): { nums: number[]; pre: string } {
  const s = v.trim().replace(/^v/i, '');
  const [core, ...rest] = s.split(/[-+]/);
  const nums = (core ?? '').split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
  return { nums, pre: s.includes('-') ? (rest[0] ?? '') : '' };
}

/** Compares dotted versions numerically; a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < n; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
}

/** How far a version is behind its target. `minors` is 99 when a whole major version behind. */
export interface VersionLag {
  behind: boolean;
  minors: number;
  label: string;
}

const versionsText = (n: number, part: 'major' | 'minor') => `${n} ${part} version${n === 1 ? '' : 's'}`;

export function versionLag(current: string | null, target: string | null): VersionLag | null {
  if (!current || !target) return null;
  if (compareVersions(current, target) >= 0) return { behind: false, minors: 0, label: 'Up to date' };
  const c = parseVersion(current).nums;
  const t = parseVersion(target).nums;
  if ((c[0] ?? 0) < (t[0] ?? 0)) return { behind: true, minors: 99, label: `${versionsText((t[0] ?? 0) - (c[0] ?? 0), 'major')} behind` };
  const minors = Math.max(0, (t[1] ?? 0) - (c[1] ?? 0));
  return { behind: true, minors, label: minors ? `${versionsText(minors, 'minor')} behind` : 'Patch behind' };
}

/** Upgrade targets are per kind, and per SDK (name and language) or shipper product. */
export function targetKey(a: { kind: string; attributes: Record<string, string> }): string {
  if (a.kind === 'sdk') return `sdk:${a.attributes['telemetry.sdk.name'] || 'unknown'}/${a.attributes['telemetry.sdk.language'] || 'unknown'}`;
  if (a.kind === 'shipper') return `shipper:${a.attributes['shipper'] || 'unknown'}`;
  return a.kind;
}

export function targetKeyLabel(key: string): string {
  const i = key.indexOf(':');
  const kind = i < 0 ? key : key.slice(0, i);
  // Opsvorn's own SDKs still announce themselves as `opsvorn`.
  const sub = (i < 0 ? '' : key.slice(i + 1)).replace(/^opsvorn\//, 'opsvorn/');
  const base = FLEET_KIND_LABELS[kind as FleetKind] ?? kind;
  return sub ? `${base} · ${sub}` : base;
}

export interface FleetTargetVersion {
  key: string;
  label: string;
  version: string | null;
  notes: string;
  updatedAt: string | null;
  /** Versions running now: version -> agents. */
  running: Array<{ version: string; count: number; behind: boolean }>;
  agents: number;
  behind: number;
  commands: Array<{ label: string; command: string }>;
}

// ------------------------------------------------------------------------------ configurations

/** Kinds a configuration template can be written for. */
export const FLEET_CONFIG_KINDS = ['collector', 'runner', 'sdk'] as const;
export type FleetConfigKind = (typeof FLEET_CONFIG_KINDS)[number];

export const FLEET_CONFIG_KIND_LABELS: Record<FleetConfigKind, string> = {
  collector: 'OpenTelemetry Collector',
  runner: 'Runner settings',
  sdk: 'SDK settings',
};

/** Agent kinds each configuration kind can be applied to. */
export const FLEET_CONFIG_KIND_AGENTS: Record<FleetConfigKind, FleetKind[]> = {
  collector: ['collector', 'agent'],
  runner: ['runner'],
  sdk: ['sdk'],
};

export interface FleetConfigIssue {
  level: 'error' | 'warning';
  message: string;
  /** 1-based line in the template, when known. */
  line?: number;
  path?: string;
}

export interface FleetValidation {
  valid: boolean;
  issues: FleetConfigIssue[];
  /** Variables the template uses. */
  variables: string[];
}

export interface FleetConfigSummary {
  id: string;
  name: string;
  description: string;
  kind: FleetConfigKind;
  selector: FleetSelector;
  variables: Record<string, string>;
  priority: number;
  currentVersion: number;
  deployedVersion: number | null;
  deployedAt: string | null;
  /** Agents the selector matches now. */
  matching: number;
  /** Matching agents by their state for this configuration. */
  states: Partial<Record<FleetConfigState, number>>;
  activeRollout: { id: string; name: string; status: FleetRolloutStatus } | null;
  createdAt: string;
  updatedAt: string;
}

export interface FleetConfigVersion {
  version: number;
  hash: string;
  message: string;
  valid: boolean;
  issues: FleetConfigIssue[];
  createdBy: string | null;
  createdAt: string;
  body?: string;
  variables?: Record<string, string>;
}

export interface FleetConfigDetail {
  config: FleetConfigSummary;
  body: string;
  versions: FleetConfigVersion[];
}

/** Starting points for a new configuration of each kind (valid as they are). */
export const FLEET_CONFIG_STARTERS: Record<FleetConfigKind, { body: string; variables: Record<string, string> }> = {
  collector: {
    body: `# OpenTelemetry Collector managed by Opsvorn over OpAMP.
# Variables come from the configuration; agent.host, agent.env and friends from each agent.
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
  resource:
    attributes:
      - key: deployment.environment
        value: "{{ env }}"
        action: upsert
      - key: collector.host
        value: "{{ agent.host }}"
        action: upsert
  batch: {}
exporters:
  otlphttp/opsvorn:
    endpoint: "{{ opsvorn_url }}"
    headers:
      # The key stays on the host: the collector expands the environment variable.
      authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, resource, batch]
      exporters: [otlphttp/opsvorn]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, resource, batch]
      exporters: [otlphttp/opsvorn]
    logs:
      receivers: [otlp]
      processors: [memory_limiter, resource, batch]
      exporters: [otlphttp/opsvorn]
`,
    variables: { opsvorn_url: 'https://opsvorn.example.com', env: 'production' },
  },
  sdk: {
    body: `# Read by Opsvorn SDKs from GET /v1/fleet/sdk-config (polled about once a minute).
sampling_rate: 0.25
log_level: info
toggles:
  capture_sql: true
  capture_headers: false
`,
    variables: {},
  },
  runner: {
    body: `# Settings for Opsvorn private-location runners.
concurrency: 8
poll_interval_seconds: 5
log_level: info
browser: true
labels:
  region: "{{ region }}"
`,
    variables: { region: 'eu-west' },
  },
};

/** The SDK settings schema (YAML keys of an `sdk` template). */
export interface FleetSdkSettings {
  sampling_rate?: number;
  log_level?: 'debug' | 'info' | 'warn' | 'error';
  toggles?: Record<string, boolean>;
}

/** GET /v1/fleet/sdk-config */
export interface FleetSdkConfigResponse {
  service: string;
  env: string;
  samplingRate: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  toggles: Record<string, boolean>;
  config: FleetConfigRef | null;
  etag: string;
}

// ------------------------------------------------------------------------------ rollouts

export const FLEET_ROLLOUT_STATUSES = ['running', 'paused', 'completed', 'rolled_back'] as const;
export type FleetRolloutStatus = (typeof FLEET_ROLLOUT_STATUSES)[number];

export const FLEET_ROLLOUT_STATUS_LABELS: Record<FleetRolloutStatus, string> = {
  running: 'Running',
  paused: 'Paused',
  completed: 'Completed',
  rolled_back: 'Rolled back',
};

export const FLEET_TARGET_STATUSES = ['pending', 'applying', 'verifying', 'succeeded', 'failed', 'rolled_back', 'skipped'] as const;
export type FleetTargetStatus = (typeof FLEET_TARGET_STATUSES)[number];

export const FLEET_TARGET_STATUS_LABELS: Record<FleetTargetStatus, string> = {
  pending: 'Waiting',
  applying: 'Applying',
  verifying: 'Health wait',
  succeeded: 'Succeeded',
  failed: 'Failed',
  rolled_back: 'Rolled back',
  skipped: 'Skipped',
};

export interface FleetRolloutStrategy {
  /** Size of the first (canary) batch; 0 for none. */
  canary: number;
  canaryUnit: 'agents' | 'percent';
  /** Total number of batches, the canary included. */
  batches: number;
  /** Health wait after every agent of a batch applied the configuration. */
  waitSeconds: number;
  /** How long an agent gets to apply the configuration before it counts as failed. */
  applyTimeoutSeconds: number;
  /** Failed agents tolerated before the rollout pauses. */
  maxFailures: number;
  /** Put failed agents back on their previous configuration automatically. */
  autoRollback: boolean;
  /** An agent that sent data before the change must keep sending it. */
  requireData: boolean;
}

export const DEFAULT_ROLLOUT_STRATEGY: FleetRolloutStrategy = {
  canary: 1,
  canaryUnit: 'agents',
  batches: 3,
  waitSeconds: 60,
  applyTimeoutSeconds: 300,
  maxFailures: 0,
  autoRollback: true,
  requireData: true,
};

/** Splits `n` agents into batch sizes: the canary first, the rest spread evenly. */
export function planBatches(n: number, s: Pick<FleetRolloutStrategy, 'canary' | 'canaryUnit' | 'batches'>): number[] {
  if (n <= 0) return [];
  const total = Math.max(1, Math.floor(s.batches));
  let canary = s.canaryUnit === 'percent' ? Math.ceil((n * Math.min(100, Math.max(0, s.canary))) / 100) : Math.floor(s.canary);
  canary = Math.min(Math.max(0, canary), n);
  const sizes: number[] = [];
  let rest = n;
  let slots = total;
  if (canary > 0 && total > 1 && canary < n) {
    sizes.push(canary);
    rest -= canary;
    slots -= 1;
  }
  slots = Math.min(slots, rest);
  for (let i = 0; i < slots; i++) {
    const size = Math.ceil(rest / (slots - i));
    sizes.push(size);
    rest -= size;
  }
  return sizes;
}

export interface FleetRolloutBatch {
  index: number;
  size: number;
  state: 'waiting' | 'running' | 'done' | 'failed';
  counts: Partial<Record<FleetTargetStatus, number>>;
}

export interface FleetRollout {
  id: string;
  name: string;
  config: FleetConfigRef & { kind: FleetConfigKind };
  fromVersion: number | null;
  selector: FleetSelector;
  strategy: FleetRolloutStrategy;
  status: FleetRolloutStatus;
  currentBatch: number;
  batches: FleetRolloutBatch[];
  total: number;
  counts: Partial<Record<FleetTargetStatus, number>>;
  pausedReason: string | null;
  createdBy: string | null;
  createdAt: string;
  batchStartedAt: string | null;
  finishedAt: string | null;
}

export interface FleetRolloutTarget {
  agentId: string;
  name: string;
  kind: FleetKind;
  host: string | null;
  health: FleetHealth;
  batch: number;
  status: FleetTargetStatus;
  error: string | null;
  previousVersion: number | null;
  startedAt: string | null;
  appliedAt: string | null;
  finishedAt: string | null;
}

export interface FleetRolloutDetail {
  rollout: FleetRollout;
  targets: FleetRolloutTarget[];
  events: FleetEvent[];
}

/** A dry run of a rollout: who would get the version, in which batch, and who is left out. */
export interface FleetRolloutPlan {
  config: FleetConfigRef & { kind: FleetConfigKind };
  version: number;
  valid: boolean;
  strategy: FleetRolloutStrategy;
  batches: Array<{ index: number; agents: Array<{ id: string; name: string; kind: FleetKind; health: FleetHealth }> }>;
  excluded: Array<{ id: string; name: string; reason: string }>;
  total: number;
  /** A rollout of this configuration already in progress (a new one can't start). */
  blockedBy: { id: string; name: string; status: FleetRolloutStatus } | null;
}

// ------------------------------------------------------------------------------ alert rules

export const FLEET_RULE_TYPES = ['unhealthy', 'silent', 'version_drift', 'config_drift', 'config_failed'] as const;
export type FleetRuleType = (typeof FLEET_RULE_TYPES)[number];

export const FLEET_RULE_TYPE_LABELS: Record<FleetRuleType, string> = {
  unhealthy: 'Unhealthy',
  silent: 'Silent',
  version_drift: 'Version drift',
  config_drift: 'Config drift',
  config_failed: 'Config rejected',
};

/** What `threshold` means for each rule type. */
export const FLEET_RULE_THRESHOLDS: Record<FleetRuleType, { label: string; unit: string; default: number }> = {
  unhealthy: { label: 'Unhealthy for at least', unit: 'minutes', default: 5 },
  silent: { label: 'No heartbeat or data for', unit: 'minutes', default: 10 },
  version_drift: { label: 'Behind the target by at least', unit: 'minor versions', default: 2 },
  config_drift: { label: 'Drifted for at least', unit: 'minutes', default: 15 },
  config_failed: { label: 'Rejected for at least', unit: 'minutes', default: 0 },
};

export interface FleetAlertRule {
  id: string;
  name: string;
  type: FleetRuleType;
  selector: FleetSelector;
  threshold: number;
  /** page: create an alert on the service (escalates); notify: post to channels only. */
  action: 'page' | 'notify';
  serviceId: string | null;
  channelIds: string[];
  severity: 'critical' | 'high' | 'warning' | 'info';
  enabled: boolean;
  /** Agents violating the rule now. */
  violations: Array<{ agentId: string; name: string; since: string; fired: boolean; message: string }>;
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------------------------ overview

export interface FleetOverview {
  total: number;
  /** Per kind: `problems` are unhealthy, degraded or silent senders (as on the overview's "Need attention"); `configIssues` drifted or rejected configurations. */
  byKind: Record<FleetKind, { total: number; healthy: number; problems: number; configIssues: number; outdated: number }>;
  health: Record<FleetHealth, number>;
  configStates: Partial<Record<FleetConfigState, number>>;
  versions: Array<{ key: string; label: string; target: string | null; running: Array<{ version: string; count: number; behind: boolean }> }>;
  signals: Required<FleetSignals> & { sending: number; quiet: number };
  rollouts: FleetRollout[];
  violations: number;
  events: FleetEvent[];
}

// ------------------------------------------------------------------------------ line diff

export interface DiffLine {
  op: 'eq' | 'add' | 'del';
  text: string;
  /** 1-based line numbers in the old and new text. */
  a?: number;
  b?: number;
}

/** A line diff (longest common subsequence after trimming the common head and tail). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.length ? before.replace(/\r\n/g, '\n').split('\n') : [];
  const b = after.length ? after.replace(/\r\n/g, '\n').split('\n') : [];
  const out: DiffLine[] = [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    out.push({ op: 'eq', text: a[head]!, a: head + 1, b: head + 1 });
    head++;
  }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ma = a.slice(head, a.length - tail);
  const mb = b.slice(head, b.length - tail);
  if (ma.length * mb.length > 4_000_000) {
    ma.forEach((text, i) => out.push({ op: 'del', text, a: head + i + 1 }));
    mb.forEach((text, i) => out.push({ op: 'add', text, b: head + i + 1 }));
  } else {
    const w = mb.length + 1;
    const lcs = new Uint32Array((ma.length + 1) * w);
    for (let i = ma.length - 1; i >= 0; i--) {
      for (let j = mb.length - 1; j >= 0; j--) {
        lcs[i * w + j] = ma[i] === mb[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < ma.length || j < mb.length) {
      if (i < ma.length && j < mb.length && ma[i] === mb[j]) {
        out.push({ op: 'eq', text: ma[i]!, a: head + i + 1, b: head + j + 1 });
        i++;
        j++;
      } else if (i < ma.length && (j >= mb.length || lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) {
        out.push({ op: 'del', text: ma[i]!, a: head + i + 1 });
        i++;
      } else {
        out.push({ op: 'add', text: mb[j]!, b: head + j + 1 });
        j++;
      }
    }
  }
  for (let k = tail; k > 0; k--) out.push({ op: 'eq', text: a[a.length - k]!, a: a.length - k + 1, b: b.length - k + 1 });
  return out;
}
