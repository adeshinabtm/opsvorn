// Software catalog: entity model, facts, scorecards and API shapes shared by the server and web.
// Entities are addressed by ref "kind:name" (service:checkout, system:commerce, team:payments).
// Services merge what Opsvorn already knows (service definitions, APM, logs, RUM, on-call services)
// with definitions written in the UI, through the API, or synced from git (Backstage
// catalog-info.yaml and Datadog service.datadog.yaml / entity.datadog.yaml).
import type { ServiceContact, ServiceLink, ServiceTier } from './insights';

export const ENTITY_KINDS = ['service', 'system', 'api', 'datastore', 'queue', 'team'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const ENTITY_KIND_LABELS: Record<EntityKind, { one: string; many: string }> = {
  service: { one: 'Service', many: 'Services' },
  system: { one: 'System', many: 'Systems' },
  api: { one: 'API', many: 'APIs' },
  datastore: { one: 'Datastore', many: 'Datastores' },
  queue: { one: 'Queue', many: 'Queues' },
  team: { one: 'Team', many: 'Teams' },
};

export function isEntityKind(k: string): k is EntityKind {
  return (ENTITY_KINDS as readonly string[]).includes(k);
}

/** Declared relationships between entities (targets are refs). */
export const RELATION_TYPES = ['dependsOn', 'providesApi', 'consumesApi', 'partOf'] as const;
export type RelationType = (typeof RELATION_TYPES)[number];
export const RELATION_LABELS: Record<RelationType, string> = {
  dependsOn: 'Depends on',
  providesApi: 'Provides API',
  consumesApi: 'Consumes API',
  partOf: 'Part of',
};

/** Where an entity was found. */
export const ENTITY_SOURCES = ['definition', 'git', 'apm', 'logs', 'rum', 'oncall'] as const;
export type EntitySource = (typeof ENTITY_SOURCES)[number];
export const ENTITY_SOURCE_LABELS: Record<EntitySource, string> = {
  definition: 'Definition',
  git: 'Git',
  apm: 'APM',
  logs: 'Logs',
  rum: 'RUM',
  oncall: 'On-call',
};

/** Who owns an entity's definition: edited in the UI, pushed through the API, or synced from git. */
export type ManagedBy = 'ui' | 'api' | 'git';

export const LEVELS = [0, 1, 2, 3] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_LABELS: Record<Level, string> = { 0: 'None', 1: 'Bronze', 2: 'Silver', 3: 'Gold' };

export interface EntityRelation {
  type: RelationType;
  /** Ref of the related entity, e.g. "service:payments". */
  target: string;
}

export interface EntityConflict {
  field: string;
  local: unknown;
  remote: unknown;
  at: number;
}

/** Fields of an entity that can be edited, defined in files, and merged with git. */
export interface EntityFields {
  title: string | null;
  description: string;
  owner: string | null;
  tier: ServiceTier | null;
  lifecycle: string | null;
  oncallServiceId: string | null;
  system: string | null;
  type: string | null;
  languages: string[];
  runbookUrl: string | null;
  repoUrl: string | null;
  docsUrl: string | null;
  chatChannel: string | null;
  links: ServiceLink[];
  contacts: ServiceContact[];
  tags: string[];
  relations: EntityRelation[];
  spec: Record<string, unknown>;
}

export const ENTITY_FIELDS = [
  'title',
  'description',
  'owner',
  'tier',
  'lifecycle',
  'oncallServiceId',
  'system',
  'type',
  'languages',
  'runbookUrl',
  'repoUrl',
  'docsUrl',
  'chatChannel',
  'links',
  'contacts',
  'tags',
  'relations',
  'spec',
] as const satisfies readonly (keyof EntityFields)[];
export type EntityField = (typeof ENTITY_FIELDS)[number];

export const ENTITY_FIELD_LABELS: Record<EntityField, string> = {
  title: 'Title',
  description: 'Description',
  owner: 'Owner',
  tier: 'Tier',
  lifecycle: 'Lifecycle',
  oncallServiceId: 'On-call service',
  system: 'System',
  type: 'Type',
  languages: 'Languages',
  runbookUrl: 'Runbook',
  repoUrl: 'Repository',
  docsUrl: 'Docs',
  chatChannel: 'Chat channel',
  links: 'Links',
  contacts: 'Contacts',
  tags: 'Tags',
  relations: 'Relations',
  spec: 'Spec',
};

/** Undefined keeps a field; null clears it. */
export type EntityInput = { [K in EntityField]?: EntityFields[K] | null };

export interface EntityHealthSummary {
  requests: number;
  /** Percent (0–100), like APM. */
  errorRate: number;
  p95: number | null;
  lastSeen: number | null;
}

export interface EntityScore {
  level: Level;
  /** Passed / evaluated rules, 0..1. */
  score: number;
  passed: number;
  total: number;
}

export interface CatalogEntity extends EntityFields {
  ref: string;
  kind: EntityKind;
  name: string;
  oncallServiceName: string | null;
  /** The on-call service was matched by name rather than set explicitly. */
  oncallInferred: boolean;
  sources: EntitySource[];
  /** Null for entities only discovered from telemetry or on-call (no definition yet). */
  managedBy: ManagedBy | null;
  git: { sourceId: string; sourceName: string; repo: string; branch: string; path: string; url: string } | null;
  conflicts: EntityConflict[];
  createdAt: number | null;
  updatedAt: number | null;
}

export interface CatalogListRow extends CatalogEntity {
  score: EntityScore | null;
  health: EntityHealthSummary | null;
}

export interface RelatedEntity {
  ref: string;
  kind: EntityKind;
  name: string;
  title: string | null;
  relation: RelationType | 'ownedBy';
  /** "out": this entity declares it; "in": the other entity points here. */
  direction: 'out' | 'in';
  inCatalog: boolean;
  level: Level | null;
}

export interface EntityDetail extends CatalogListRow {
  oncallNow: {
    serviceId: string;
    serviceName: string;
    policyName: string | null;
    users: { id: string; name: string }[];
    schedules: { id: string; name: string; users: string[] }[];
    openAlerts: number;
  } | null;
  related: RelatedEntity[];
}

export interface FacetValue {
  value: string;
  count: number;
}

export interface CatalogListResponse {
  entities: CatalogListRow[];
  /** Matching entities before the limit. */
  total: number;
  kinds: Record<EntityKind, number>;
  facets: {
    owner: FacetValue[];
    tier: FacetValue[];
    lang: FacetValue[];
    lifecycle: FacetValue[];
    source: FacetValue[];
    level: FacetValue[];
    system: FacetValue[];
  };
  evaluatedAt: number | null;
}

// ---------------------------------------------------------------- search

export const SEARCH_KEYS = ['kind', 'owner', 'team', 'tier', 'lang', 'language', 'lifecycle', 'tag', 'source', 'level', 'system', 'type', 'has', 'missing', 'managed'] as const;
export type SearchKey = (typeof SEARCH_KEYS)[number];

export interface CatalogQuery {
  filters: { key: SearchKey; value: string; negate: boolean }[];
  text: string[];
}

/** Parses "owner:payments tier:critical -lang:go has:oncall checkout" (quotes allowed in values). */
export function parseCatalogQuery(q: string): CatalogQuery {
  const out: CatalogQuery = { filters: [], text: [] };
  const re = /(-?)([A-Za-z]+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/g;
  for (const m of (q ?? '').slice(0, 1000).matchAll(re)) {
    const key = m[2]?.toLowerCase();
    if (key && (SEARCH_KEYS as readonly string[]).includes(key)) {
      const value = m[4] ?? m[3];
      out.filters.push({ key: key as SearchKey, value, negate: m[1] === '-' });
    } else {
      const text = m[5] ?? m[0];
      if (text.trim()) out.text.push(text.trim().toLowerCase());
    }
  }
  return out;
}

/** Adds, replaces or removes one key:value filter in a query string (facet clicks). */
export function toggleQueryFilter(q: string, key: SearchKey, value: string): string {
  const token = `${key}:${/\s/.test(value) ? `"${value}"` : value}`;
  const parts = (q.match(/-?[A-Za-z]+:"[^"]*"|"[^"]*"|\S+/g) ?? []).filter(Boolean);
  const has = parts.includes(token);
  const next = has ? parts.filter((p) => p !== token) : [...parts, token];
  return next.join(' ');
}

// ---------------------------------------------------------------- facts

export interface EntityFacts {
  kind: EntityKind;
  name: string;
  title: string | null;
  description: string;
  owner: string | null;
  tier: string | null;
  lifecycle: string | null;
  system: string | null;
  type: string | null;
  language: string | null;
  languages: string[];
  tags: string[];
  runbook: string | null;
  repo: string | null;
  docs: string | null;
  chat: string | null;
  sources: EntitySource[];
  oncall: { service: string | null; policy: string | null; people: number; inferred: boolean };
  /** Last 24 hours of APM; null when the service sent no traces in 7 days. */
  apm: { requests: number; rps: number; errorRate: number; p95: number | null; p99: number | null; lastSeenHours: number } | null;
  /** Last 24 hours. */
  logs: { count: number; withTrace: number; errors: number };
  rum: { apps: number };
  monitors: { count: number; paging: number; latency: number; errors: number; failing: number };
  slos: { count: number; breaching: number };
  alerts: { open: number; critical: number; staleCritical: number };
  incidents: { open: number; last30d: number };
  dashboards: { count: number };
  deploys: { last30d: number; lastAt: number | null };
  dependencies: { upstream: number; downstream: number; declared: number };
}

/** Fact paths for the rule editor: [path, type, description]. */
export const FACT_DOCS: [string, string, string][] = [
  ['kind', 'string', 'service, system, api, datastore, queue or team'],
  ['name', 'string', 'Entity name'],
  ['title', 'string', 'Display name'],
  ['description', 'string', 'Description'],
  ['owner', 'string', 'Owning team'],
  ['tier', 'string', 'critical, high, medium or low'],
  ['lifecycle', 'string', 'e.g. production, beta, deprecated'],
  ['system', 'string', 'System the entity is part of'],
  ['type', 'string', 'e.g. web, grpc, worker, postgres'],
  ['language', 'string', 'Primary language'],
  ['languages', 'list', 'All languages'],
  ['tags', 'list', 'Tags such as "env:prod"'],
  ['runbook', 'string', 'Runbook URL'],
  ['repo', 'string', 'Repository URL'],
  ['docs', 'string', 'Docs URL'],
  ['chat', 'string', 'Chat channel'],
  ['sources', 'list', 'definition, git, apm, logs, rum, oncall'],
  ['oncall', 'object', 'On-call routing'],
  ['oncall.service', 'string', 'On-call service paged for the entity'],
  ['oncall.policy', 'string', 'Escalation policy of that service'],
  ['oncall.people', 'number', 'People on call right now'],
  ['oncall.inferred', 'boolean', 'Matched by name instead of set'],
  ['apm', 'object', 'APM over 24h; none without traces in 7 days'],
  ['apm.requests', 'number', 'Requests in 24h'],
  ['apm.rps', 'number', 'Requests per second'],
  ['apm.errorRate', 'number', 'Error rate in percent (0–100)'],
  ['apm.p95', 'number', 'p95 latency in ms'],
  ['apm.p99', 'number', 'p99 latency in ms'],
  ['apm.lastSeenHours', 'number', 'Hours since the last trace'],
  ['logs.count', 'number', 'Log lines in 24h'],
  ['logs.withTrace', 'number', 'Log lines with a trace id in 24h'],
  ['logs.errors', 'number', 'Error log lines in 24h'],
  ['rum.apps', 'number', 'RUM applications reporting the service'],
  ['monitors.count', 'number', 'Monitors watching the entity'],
  ['monitors.paging', 'number', 'Monitors that page on-call'],
  ['monitors.latency', 'number', 'Latency monitors'],
  ['monitors.errors', 'number', 'Error monitors'],
  ['monitors.failing', 'number', 'Monitors currently down'],
  ['slos.count', 'number', 'SLOs'],
  ['slos.breaching', 'number', 'SLOs with an exhausted error budget'],
  ['alerts.open', 'number', 'Open alerts'],
  ['alerts.critical', 'number', 'Open critical alerts'],
  ['alerts.staleCritical', 'number', 'Critical alerts open for over 7 days'],
  ['incidents.open', 'number', 'Open incidents'],
  ['incidents.last30d', 'number', 'Incidents in 30 days'],
  ['dashboards.count', 'number', 'Dashboards about the entity'],
  ['deploys.last30d', 'number', 'Deployments in 30 days'],
  ['deploys.lastAt', 'number', 'Last deployment (epoch ms)'],
  ['dependencies.upstream', 'number', 'Observed callers'],
  ['dependencies.downstream', 'number', 'Observed dependencies'],
  ['dependencies.declared', 'number', 'Declared relations'],
];
export const FACT_PATHS: string[] = FACT_DOCS.map(([p]) => p);

// ---------------------------------------------------------------- scorecards

export interface ScorecardRule {
  id: string;
  key: string;
  name: string;
  description: string;
  scorecard: string;
  level: Exclude<Level, 0>;
  builtin: boolean;
  expression: string;
  enabled: boolean;
  kinds: EntityKind[];
  createdAt: number;
  updatedAt: number;
  /** Outcomes across entities at the last evaluation. */
  stats: { pass: number; fail: number; error: number };
}

export interface ScorecardRuleInput {
  name: string;
  description?: string;
  scorecard: string;
  level: 1 | 2 | 3;
  expression: string;
  enabled?: boolean;
  kinds?: EntityKind[];
}

export interface RuleResult {
  ruleId: string;
  key: string;
  name: string;
  description: string;
  scorecard: string;
  level: Exclude<Level, 0>;
  outcome: 'pass' | 'fail' | 'error';
  message: string | null;
  improve: ImproveLink | null;
}

export interface EntityScorecard {
  ref: string;
  score: EntityScore | null;
  rules: RuleResult[];
  evaluatedAt: number | null;
  history: { day: string; level: number; score: number }[];
  facts: EntityFacts | null;
}

export interface TeamRollup {
  owner: string;
  entities: number;
  avgScore: number;
  /** Entities per level: [none, bronze, silver, gold]. */
  levels: [number, number, number, number];
  failing: { key: string; name: string; count: number }[];
}

export interface ScorecardsOverview {
  rules: ScorecardRule[];
  scorecards: string[];
  levels: [number, number, number, number];
  avgScore: number;
  entities: { ref: string; kind: EntityKind; name: string; owner: string | null; score: EntityScore }[];
  teams: TeamRollup[];
  trend: { day: string; avgScore: number; levels: [number, number, number, number] }[];
  evaluatedAt: number | null;
}

export interface RulePreview {
  validation: { ok: boolean; error: string | null; position: number | null; unknownPaths: string[] };
  pass: number;
  fail: number;
  error: number;
  sample: { ref: string; outcome: 'pass' | 'fail' | 'error'; message: string | null }[];
}

export interface ImproveLink {
  label: string;
  href: string;
}

export function entityRef(kind: string, name: string): string {
  return `${kind}:${name}`;
}

export function parseEntityRef(ref: string, defaultKind: EntityKind = 'service'): { kind: EntityKind; name: string } | null {
  const s = ref.trim();
  const i = s.indexOf(':');
  if (i > 0 && isEntityKind(s.slice(0, i).toLowerCase())) {
    const name = s.slice(i + 1).trim();
    return name ? { kind: s.slice(0, i).toLowerCase() as EntityKind, name } : null;
  }
  return s ? { kind: defaultKind, name: s } : null;
}

export function entityPath(kind: string, name: string, tab?: string): string {
  return `/catalog/${kind}/${encodeURIComponent(name)}${tab ? `/${tab}` : ''}`;
}

/** Where to fix a failing built-in rule. */
export function improveLink(key: string, e: { kind: string; name: string; oncallServiceId?: string | null }): ImproveLink | null {
  const edit = { label: 'Edit definition', href: `${entityPath(e.kind, e.name)}?edit=1` };
  const svcQuery = `service:${/\s/.test(e.name) ? `"${e.name}"` : e.name}`;
  const apmMonitor = (measure: { agg: string; field?: string }) =>
    `/monitors/new?type=apm&def=${encodeURIComponent(JSON.stringify({ queries: [{ name: 'a', source: 'spans', query: svcQuery, measure, entryOnly: true }] }))}${
      e.oncallServiceId ? `&serviceId=${e.oncallServiceId}` : ''
    }`;
  switch (key) {
    case 'has-owner':
    case 'has-tier':
    case 'has-runbook':
    case 'has-docs':
    case 'has-repo':
    case 'has-oncall':
      return edit;
    case 'latency-error-monitors':
      return { label: 'Create an error-rate monitor', href: apmMonitor({ agg: 'error_rate' }) };
    case 'paging-monitors':
      return { label: 'Create a paging monitor', href: apmMonitor({ agg: 'p95', field: '@duration' }) };
    case 'has-slo':
      return { label: 'Create an SLO', href: '/slos' };
    case 'tracing-enabled':
      return { label: 'Set up tracing', href: '/data-sources' };
    case 'has-dashboards':
      return { label: 'Create a dashboard', href: '/dashboards' };
    case 'logs-correlated':
      return { label: 'Inject trace ids into logs', href: `/logs?q=${encodeURIComponent(svcQuery)}` };
    case 'deploys-tracked':
      return { label: 'Send deployment events', href: '/events' };
    case 'no-stale-critical-alerts':
      return { label: 'Review open alerts', href: '/alerts' };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- health, graph, changes

export interface EntityHealth {
  ref: string;
  from: number;
  to: number;
  apm: {
    totals: { requests: number; errors: number; errorRate: number; p50: number | null; p95: number | null; p99: number | null };
    requests: [number, number | null][];
    errorRate: [number, number | null][];
    p95: [number, number | null][];
  } | null;
  monitors: { id: string; name: string; type: string; status: string; paging: boolean; enabled: boolean }[];
  slos: { id: string; name: string; target: number; sli: number | null; budgetRemaining: number | null }[];
  alerts: { id: number; summary: string; severity: string; status: string; createdAt: number }[];
  incidents: { id: string; number: number; title: string; severity: string; state: string; createdAt: number }[];
  dashboards: { id: string; title: string }[];
}

export interface GraphNode {
  ref: string;
  kind: EntityKind;
  name: string;
  title: string | null;
  owner: string | null;
  inCatalog: boolean;
  level: Level | null;
  rps: number | null;
  errorRate: number | null;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: 'calls' | RelationType;
  /** Seen in traces over the last day. */
  observed: boolean;
  /** Declared in the entity definition. */
  declared: boolean;
  rps: number | null;
  errorRate: number | null;
}

export interface EntityGraph {
  root: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface EntityChange {
  id: string;
  ts: number;
  kind: string;
  title: string;
  source: string;
  version: string | null;
  url: string | null;
  author: string | null;
}

export interface EntityChanges {
  events: EntityChange[];
  versions: { version: string; env: string; firstSeen: number; lastSeen: number }[];
}

// ---------------------------------------------------------------- definitions and git

export const DEFINITION_FORMATS = ['backstage', 'datadog-v2', 'datadog-v3', 'opsvorn'] as const;
export type DefinitionFormat = (typeof DEFINITION_FORMATS)[number];
export const DEFINITION_FORMAT_LABELS: Record<DefinitionFormat, string> = {
  backstage: 'Backstage',
  'datadog-v2': 'Datadog v2',
  'datadog-v3': 'Datadog v3',
  opsvorn: 'Opsvorn',
};

export interface DefinitionImportItem {
  ref: string;
  kind: EntityKind;
  name: string;
  format: DefinitionFormat;
  action: 'create' | 'update' | 'unchanged' | 'skipped';
  /** Fields that would change (update). */
  changes: string[];
  warnings: string[];
}

export interface DefinitionImportResult {
  dryRun: boolean;
  items: DefinitionImportItem[];
  warnings: string[];
  errors: string[];
}

export interface GitSource {
  id: string;
  name: string;
  repo: string;
  branch: string;
  path: string;
  apiUrl: string;
  hasToken: boolean;
  intervalMinutes: number;
  enabled: boolean;
  lastSyncAt: number | null;
  lastStatus: 'ok' | 'error' | 'never';
  lastError: string | null;
  lastCommit: string | null;
  lastStats: Record<string, number>;
  entities: number;
  conflicts: number;
  createdAt: number;
  updatedAt: number;
}

export interface GitSyncResult {
  status: 'ok' | 'error' | 'unchanged';
  commit: string | null;
  files: number;
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
  conflicts: number;
  warnings: string[];
  error: string | null;
}

// ---------------------------------------------------------------- gaps and actions

export interface CatalogGap {
  ref: string;
  kind: EntityKind;
  name: string;
  detail: string;
}

export interface CatalogGaps {
  /** Seen in telemetry without an owner. */
  unowned: CatalogGap[];
  /** Owned but nobody gets paged. */
  noOncall: CatalogGap[];
  /** On-call services that no telemetry service maps to. */
  orphanOncall: CatalogGap[];
  /** Defined services without telemetry for 7 days. */
  silent: CatalogGap[];
  /** Calls seen in traces that the caller does not declare, and declared dependencies never seen. */
  drift: { source: string; target: string; kind: 'undeclared' | 'unobserved'; rps: number | null }[];
  /** Fields changed both in the UI and in git. */
  conflicts: CatalogGap[];
}

export interface CreateServiceResult {
  ref: string;
  oncallServiceId: string | null;
  oncallServiceName: string | null;
  escalationPolicyId: string | null;
  escalationPolicyName: string | null;
  monitorIds: string[];
  monitors: { id: string; name: string }[];
  definition: string;
}
