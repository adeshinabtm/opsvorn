// Search providers for security, data and platform areas: synthetic test suites, maintenance windows,
// Cloud SIEM detection rules and signals, application vulnerabilities, catalog entities, monitored
// databases, cloud accounts, data jobs and datasets, ingest pipelines, Kubernetes clusters and code
// repositories. Like providers-areas.ts, each reads its table with plain SQL and returns nothing
// while the table is absent.
import { sql } from 'drizzle-orm';
import { nextOccurrence, windowActiveUntil } from '../engine/maintenance';
import { badge, clip, joinParts, load, owners, SEVERITY_BOOST, SEVERITY_TONE, strings, tagList, whereOf, type AreaUuidSource } from './area-kit';
import { toDate } from './db';
import { countToken, tableProvider } from './providers';
import { ownersFromTags } from './teams';
import type { BadgeTone, SearchProvider } from './types';

const STATUS_TONE: Record<string, BadgeTone> = {
  ok: 'ok',
  success: 'ok',
  pending: 'neutral',
  degraded: 'warn',
  running: 'info',
  paused: 'neutral',
  disabled: 'neutral',
  error: 'error',
  failed: 'error',
  aborted: 'warn',
};

const statusBadges = (status: string | null | undefined, enabled = true) =>
  !enabled ? [badge('disabled')] : status ? [badge(status, STATUS_TONE[status] ?? 'neutral')] : [];

// ---------------------------------------------------------------------------------- synthetic suites

interface SuiteRow {
  id: string;
  name: string;
  description: string | null;
  updated_at: unknown;
}

const suiteProvider = tableProvider<SuiteRow>({
  type: 'synthetic_suite',
  label: 'Test suites',
  icon: 'list-checks',
  weight: 0.7,
  changeToken: countToken('synthetic_suites'),
  description: 'Synthetic and end-to-end test suites run together in CI or on a schedule',
  load(ctx, o) {
    return load<SuiteRow>(
      ctx,
      'synthetic_suites',
      () => sql`select id::text as id, name, description, updated_at from synthetic_suites
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(description, '')`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((s) => ({
      id: s.id,
      title: s.name,
      subtitle: joinParts('Test suite', clip(s.description, 100)),
      url: `/synthetics/suites?suite=${s.id}`,
      keywords: ['suite', 'synthetics', 'e2e', 'tests'],
      updatedAt: toDate(s.updated_at),
    }));
  },
});

// ------------------------------------------------------------------------------- maintenance windows

interface MaintenanceRow {
  id: string;
  title: string;
  description: string | null;
  strategy: string;
  starts_at: unknown;
  ends_at: unknown;
  cron: string | null;
  duration_minutes: number | null;
  timezone: string;
  active: boolean;
  created_at: unknown;
}

const maintenanceProvider = tableProvider<MaintenanceRow>({
  type: 'maintenance_window',
  label: 'Maintenance windows',
  icon: 'wrench',
  weight: 0.65,
  changeToken: countToken('maintenance_windows'),
  // The table has no updated_at, so edits are only seen by full reloads.
  incremental: false,
  description: 'Planned maintenance that pauses monitors and paging',
  load(ctx, o) {
    return load<MaintenanceRow>(
      ctx,
      'maintenance_windows',
      () => sql`select id::text as id, title, description, strategy, starts_at, ends_at, cron, duration_minutes, timezone, active, created_at from maintenance_windows
        ${whereOf(o, sql`created_at`, [sql`title`, sql`coalesce(description, '')`])}
        order by created_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    const now = new Date();
    return rows.map((m) => {
      const w = {
        strategy: m.strategy,
        active: m.active,
        startsAt: toDate(m.starts_at),
        endsAt: toDate(m.ends_at),
        cron: m.cron,
        durationMinutes: m.duration_minutes,
        timezone: m.timezone,
      };
      const live = windowActiveUntil(w, now) !== null;
      const upcoming = !live && m.active && nextOccurrence(w, now) !== null;
      const status = !m.active ? badge('paused') : live ? badge('in progress', 'info') : upcoming ? badge('scheduled') : badge('ended');
      return {
        id: m.id,
        title: m.title,
        subtitle: joinParts('Maintenance', m.strategy === 'recurring' && m.cron ? `cron ${m.cron}` : m.strategy, clip(m.description, 80)),
        url: '/maintenance',
        keywords: ['maintenance', 'downtime', 'window', m.strategy],
        updatedAt: toDate(m.created_at),
        badges: [status],
        boost: live ? 0.02 : upcoming ? 0 : -0.03,
      };
    });
  },
});

// ------------------------------------------------------------------------- Cloud SIEM rules & signals

interface RuleRow {
  id: string;
  key: string;
  name: string;
  type: string;
  enabled: boolean;
  severity: string;
  tactic: string | null;
  technique: string | null;
  description: string | null;
  tags: unknown;
  pack: string | null;
  updated_at: unknown;
}

const detectionRuleProvider = tableProvider<RuleRow>({
  type: 'detection_rule',
  label: 'Detection rules',
  icon: 'radar',
  weight: 0.7,
  changeToken: countToken('siem_rules'),
  description: 'Cloud SIEM detection rules',
  load(ctx, o) {
    return load<RuleRow>(
      ctx,
      'siem_rules',
      () => sql`select id::text as id, key, name, type, enabled, severity, tactic, technique, description, tags, pack, updated_at from siem_rules
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`key`, sql`coalesce(tactic, '')`, sql`coalesce(technique, '')`, sql`coalesce(description, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((r) => ({
      id: r.id,
      title: r.name,
      subtitle: joinParts('Detection rule', r.type.replace(/_/g, ' '), r.tactic, r.technique),
      url: `/security/rules/${r.id}`,
      keywords: [r.key, r.type, r.severity, r.pack ?? '', 'siem', 'detection', ...strings(r.tags)],
      updatedAt: toDate(r.updated_at),
      badges: r.enabled ? [badge(r.severity, SEVERITY_TONE[r.severity] ?? 'neutral')] : [badge('disabled')],
      owners: owners(r.tags),
      boost: r.enabled ? 0 : -0.03,
    }));
  },
});

interface SignalRow {
  id: string;
  rule_name: string;
  title: string;
  message: string | null;
  severity: string;
  status: string;
  tactic: string | null;
  technique: string | null;
  count: number;
  last_seen: unknown;
  updated_at: unknown;
}

const SIGNAL_TONE: Record<string, BadgeTone> = { open: 'error', under_review: 'warn', archived: 'neutral' };

const signalProvider = tableProvider<SignalRow>({
  type: 'security_signal',
  label: 'Security signals',
  icon: 'shield-x',
  weight: 0.8,
  changeToken: countToken('siem_signals'),
  maxDocs: 5000,
  description: 'Threats detected by Cloud SIEM rules',
  load(ctx, o) {
    return load<SignalRow>(
      ctx,
      'siem_signals',
      () => sql`select id::text as id, rule_name, title, message, severity, status, tactic, technique, count, last_seen, updated_at from siem_signals
        ${whereOf(o, sql`updated_at`, [sql`title`, sql`rule_name`, sql`coalesce(message, '')`, sql`coalesce(tactic, '')`, sql`coalesce(technique, '')`])}
        order by (status = 'archived'), last_seen desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((s) => {
      const open = s.status !== 'archived';
      return {
        id: s.id,
        title: clip(s.title, 120),
        subtitle: joinParts('Signal', s.rule_name, s.tactic, s.count > 1 && `${s.count} matches`),
        url: `/security/signals/${s.id}`,
        keywords: [s.rule_name, s.severity, s.technique ?? '', clip(s.message, 200), 'siem', 'threat', 'security'],
        updatedAt: toDate(s.last_seen) ?? toDate(s.updated_at),
        badges: [badge(s.status.replace(/_/g, ' '), SIGNAL_TONE[s.status] ?? 'neutral'), badge(s.severity, SEVERITY_TONE[s.severity] ?? 'neutral')],
        boost: open ? (SEVERITY_BOOST[s.severity] ?? 0) : -0.05,
      };
    });
  },
});

// ------------------------------------------------------------------------------------ vulnerabilities

interface VulnRow {
  id: string;
  aliases: unknown;
  summary: string | null;
  severity: string;
  cvss_score: number | null;
  withdrawn: unknown;
  modified: unknown;
  fetched_at: unknown;
}

const vulnerabilityProvider = tableProvider<VulnRow>({
  type: 'vulnerability',
  label: 'Vulnerabilities',
  icon: 'bug',
  weight: 0.7,
  changeToken: countToken('appsec_vulns'),
  maxDocs: 5000,
  description: 'Known vulnerabilities (CVE, GHSA) in the libraries your services use',
  load(ctx, o) {
    return load<VulnRow>(
      ctx,
      'appsec_vulns',
      () => sql`select id, aliases, summary, severity, cvss_score, withdrawn, modified, fetched_at from appsec_vulns
        ${whereOf(o, sql`fetched_at`, [sql`id`, sql`aliases::text`, sql`coalesce(summary, '')`])}
        order by (withdrawn is not null), cvss_score desc nulls last, fetched_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((v) => {
      const aliases = strings(v.aliases);
      const cve = [v.id, ...aliases].find((a) => /^CVE-/i.test(a));
      const withdrawn = !!toDate(v.withdrawn);
      return {
        id: v.id,
        title: cve && cve !== v.id ? `${cve} (${v.id})` : v.id,
        subtitle: joinParts('Vulnerability', clip(v.summary, 110), v.cvss_score != null && `CVSS ${v.cvss_score.toFixed(1)}`),
        url: `/app-security/vulnerabilities/${encodeURIComponent(v.id)}`,
        keywords: [...aliases, v.severity, 'cve', 'vulnerability', 'library'],
        updatedAt: toDate(v.modified) ?? toDate(v.fetched_at),
        badges: withdrawn ? [badge('withdrawn')] : [badge(v.severity, SEVERITY_TONE[v.severity] ?? 'neutral')],
        boost: withdrawn ? -0.05 : (SEVERITY_BOOST[v.severity] ?? 0),
      };
    });
  },
});

// ---------------------------------------------------------------------------------- catalog entities

interface EntityRow {
  id: string;
  kind: string;
  name: string;
  title: string | null;
  description: string | null;
  owner: string | null;
  tier: string | null;
  lifecycle: string | null;
  system: string | null;
  type: string | null;
  tags: unknown;
  updated_at: unknown;
}

const catalogProvider = tableProvider<EntityRow>({
  type: 'catalog_entity',
  label: 'Catalog',
  icon: 'boxes',
  weight: 0.85,
  changeToken: countToken('catalog_entities'),
  description: 'Software catalog: components, APIs, systems, resources and domains',
  load(ctx, o) {
    return load<EntityRow>(
      ctx,
      'catalog_entities',
      () => sql`select id::text as id, kind, name, title, description, owner, tier, lifecycle, system, type, tags, updated_at from catalog_entities
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(title, '')`, sql`coalesce(description, '')`, sql`coalesce(owner, '')`, sql`coalesce(system, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((e) => ({
      id: e.id,
      title: e.title || e.name,
      subtitle: joinParts(e.kind.charAt(0).toUpperCase() + e.kind.slice(1), e.type, e.system && `in ${e.system}`, e.owner && `owned by ${e.owner}`),
      url: `/catalog/${encodeURIComponent(e.kind)}/${encodeURIComponent(e.name)}`,
      keywords: [e.name, e.kind, e.tier ?? '', e.lifecycle ?? '', clip(e.description, 200), 'catalog', ...strings(e.tags)],
      updatedAt: toDate(e.updated_at),
      badges: e.lifecycle && e.lifecycle !== 'production' ? [badge(e.lifecycle, e.lifecycle === 'deprecated' ? 'warn' : 'neutral')] : [],
      owners: owners(e.tags, e.owner),
      boost: e.lifecycle === 'deprecated' ? -0.03 : 0,
    }));
  },
});

// ----------------------------------------------------------------------------------------- databases

interface DbRow {
  id: string;
  name: string;
  engine: string;
  host: string | null;
  port: number | null;
  database: string | null;
  env: string | null;
  tags: unknown;
  enabled: boolean;
  status: string;
  updated_at: unknown;
}

const databaseProvider = tableProvider<DbRow>({
  type: 'database',
  label: 'Databases',
  icon: 'database-zap',
  weight: 0.8,
  changeToken: countToken('dbm_instances'),
  description: 'Database instances monitored by Database Monitoring',
  load(ctx, o) {
    return load<DbRow>(
      ctx,
      'dbm_instances',
      () => sql`select id::text as id, name, engine, host, port, database, env, tags, enabled, status, updated_at from dbm_instances
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`engine`, sql`coalesce(host, '')`, sql`coalesce(database, '')`, sql`coalesce(env, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((d) => ({
      id: d.id,
      title: d.name,
      subtitle: joinParts(d.engine, d.host && (d.port ? `${d.host}:${d.port}` : d.host), d.database, d.env),
      url: `/databases/instances/${d.id}`,
      keywords: [d.engine, d.host ?? '', d.database ?? '', d.env ?? '', 'database', 'dbm', ...tagList(d.tags)],
      updatedAt: toDate(d.updated_at),
      badges: statusBadges(d.status, d.enabled),
      owners: ownersFromTags((d.tags ?? {}) as Record<string, string>),
      boost: d.status === 'error' && d.enabled ? 0.02 : 0,
    }));
  },
});

// ------------------------------------------------------------------------------------ cloud accounts

interface AccountRow {
  id: string;
  provider: string;
  name: string;
  external_id: string | null;
  enabled: boolean;
  status: string;
  tags: unknown;
  updated_at: unknown;
}

const PROVIDER_NAMES: Record<string, string> = { aws: 'AWS', gcp: 'Google Cloud', azure: 'Azure' };

const cloudAccountProvider = tableProvider<AccountRow>({
  type: 'cloud_account',
  label: 'Cloud accounts',
  icon: 'cloud',
  weight: 0.7,
  changeToken: countToken('cloud_accounts'),
  description: 'Connected AWS, Google Cloud, Azure and other cloud accounts',
  load(ctx, o) {
    // Never select `secrets`.
    return load<AccountRow>(
      ctx,
      'cloud_accounts',
      () => sql`select id::text as id, provider, name, external_id, enabled, status, tags, updated_at from cloud_accounts
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`provider`, sql`coalesce(external_id, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((a) => ({
      id: a.id,
      title: a.name,
      subtitle: joinParts(`${PROVIDER_NAMES[a.provider] ?? a.provider} account`, a.external_id),
      url: `/data-sources/cloud/${encodeURIComponent(a.provider)}`,
      keywords: [a.provider, a.external_id ?? '', 'cloud', 'account', 'integration', ...tagList(a.tags)],
      updatedAt: toDate(a.updated_at),
      badges: statusBadges(a.status, a.enabled),
      owners: ownersFromTags((a.tags ?? {}) as Record<string, string>),
    }));
  },
});

// ------------------------------------------------------------------------------ data jobs & datasets

interface JobRow {
  id: string;
  namespace: string;
  name: string;
  integration: string | null;
  job_type: string | null;
  owner: string | null;
  schedule: string | null;
  tags: unknown;
  last_state: string | null;
  last_run_at: unknown;
  updated_at: unknown;
}

const dataJobProvider = tableProvider<JobRow>({
  type: 'data_job',
  label: 'Data jobs',
  icon: 'workflow',
  weight: 0.7,
  changeToken: countToken('dataobs_jobs'),
  maxDocs: 5000,
  description: 'Pipelines and jobs reported by Airflow, dbt, Spark and OpenLineage',
  load(ctx, o) {
    return load<JobRow>(
      ctx,
      'dataobs_jobs',
      () => sql`select id::text as id, namespace, name, integration, job_type, owner, schedule, tags, last_state, last_run_at, updated_at from dataobs_jobs
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`namespace`, sql`coalesce(integration, '')`, sql`coalesce(owner, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((j) => ({
      id: j.id,
      title: j.name,
      subtitle: joinParts('Data job', j.integration, j.namespace, j.schedule),
      url: `/data-observability/jobs/${j.id}`,
      keywords: [j.namespace, j.integration ?? '', j.job_type ?? '', 'pipeline', 'etl', 'job', ...strings(j.tags)],
      updatedAt: toDate(j.last_run_at) ?? toDate(j.updated_at),
      badges: j.last_state && j.last_state !== 'other' ? [badge(j.last_state, STATUS_TONE[j.last_state] ?? 'neutral')] : [],
      owners: owners(j.tags, j.owner),
      boost: j.last_state === 'failed' ? 0.02 : 0,
    }));
  },
});

interface DatasetRow {
  id: string;
  namespace: string;
  name: string;
  platform: string | null;
  description: string | null;
  owner: string | null;
  tags: unknown;
  updated_at: unknown;
}

const datasetProvider = tableProvider<DatasetRow>({
  type: 'dataset',
  label: 'Datasets',
  icon: 'table',
  weight: 0.7,
  changeToken: countToken('dataobs_datasets'),
  maxDocs: 5000,
  description: 'Tables and files tracked by Data Observability',
  load(ctx, o) {
    return load<DatasetRow>(
      ctx,
      'dataobs_datasets',
      () => sql`select id::text as id, namespace, name, platform, description, owner, tags, updated_at from dataobs_datasets
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`namespace`, sql`coalesce(platform, '')`, sql`coalesce(description, '')`, sql`coalesce(owner, '')`, sql`tags::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((d) => ({
      id: d.id,
      title: d.name,
      subtitle: joinParts('Dataset', d.platform, d.namespace, clip(d.description, 80)),
      url: `/data-observability/datasets/${d.id}`,
      keywords: [d.namespace, d.platform ?? '', 'table', 'dataset', 'data', ...strings(d.tags)],
      updatedAt: toDate(d.updated_at),
      owners: owners(d.tags, d.owner),
    }));
  },
});

// ------------------------------------------------------------------------------------------ pipelines

interface PipelineRow {
  id: string;
  name: string;
  description: string | null;
  signal: string;
  enabled: boolean;
  updated_at: unknown;
}

const pipelineProvider = tableProvider<PipelineRow>({
  type: 'pipeline',
  label: 'Pipelines',
  icon: 'funnel',
  weight: 0.65,
  changeToken: countToken('ingest_pipelines'),
  description: 'Ingest pipelines that parse, enrich, sample and route telemetry',
  load(ctx, o) {
    return load<PipelineRow>(
      ctx,
      'ingest_pipelines',
      () => sql`select id::text as id, name, description, signal, enabled, updated_at from ingest_pipelines
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(description, '')`, sql`signal`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((p) => ({
      id: p.id,
      title: p.name,
      subtitle: joinParts(`${p.signal.charAt(0).toUpperCase()}${p.signal.slice(1)} pipeline`, clip(p.description, 100)),
      url: `/pipelines/${p.id}`,
      keywords: [p.signal, 'pipeline', 'processor', 'ingest'],
      updatedAt: toDate(p.updated_at),
      badges: p.enabled ? [] : [badge('disabled')],
      boost: p.enabled ? 0 : -0.03,
    }));
  },
});

// ------------------------------------------------------------------------------- Kubernetes clusters

interface ClusterRow {
  name: string;
  provider: string | null;
  distribution: string | null;
  version: string | null;
  last_seen_at: unknown;
}

const STALE_CLUSTER_MS = 15 * 60_000;

const clusterProvider = tableProvider<ClusterRow>({
  type: 'kubernetes_cluster',
  label: 'Kubernetes clusters',
  icon: 'ship-wheel',
  weight: 0.8,
  changeToken: countToken('k8s_clusters'),
  description: 'Kubernetes clusters reporting through the cluster agent or OpenTelemetry',
  load(ctx, o) {
    return load<ClusterRow>(
      ctx,
      'k8s_clusters',
      () => sql`select name, provider, distribution, version, last_seen_at from k8s_clusters
        ${whereOf(o, sql`last_seen_at`, [sql`name`, sql`coalesce(provider, '')`, sql`coalesce(distribution, '')`])}
        order by last_seen_at desc nulls last limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    const now = Date.now();
    return rows.map((c) => {
      const seen = toDate(c.last_seen_at);
      const stale = !seen || now - seen.getTime() > STALE_CLUSTER_MS;
      return {
        id: c.name,
        title: c.name,
        subtitle: joinParts('Kubernetes cluster', c.distribution ?? c.provider, c.version),
        url: `/infrastructure/kubernetes?cluster=${encodeURIComponent(c.name)}`,
        keywords: [c.provider ?? '', c.distribution ?? '', 'kubernetes', 'k8s', 'cluster'],
        updatedAt: seen,
        badges: stale ? [badge('not reporting', 'warn')] : [],
        boost: stale ? -0.02 : 0,
      };
    });
  },
});

// ---------------------------------------------------------------------------------- code repositories

interface RepoRow {
  id: string;
  name: string;
  url: string | null;
  default_branch: string | null;
  services: unknown;
  team: string | null;
  updated_at: unknown;
}

const repoProvider = tableProvider<RepoRow>({
  type: 'code_repo',
  label: 'Repositories',
  icon: 'git-branch',
  weight: 0.7,
  changeToken: countToken('codesec_repos'),
  description: 'Source repositories scanned by Code Security',
  load(ctx, o) {
    return load<RepoRow>(
      ctx,
      'codesec_repos',
      () => sql`select id::text as id, name, url, default_branch, services, team, updated_at from codesec_repos
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(url, '')`, sql`coalesce(team, '')`, sql`services::text`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((r) => {
      const services = strings(r.services);
      return {
        id: r.id,
        title: r.name,
        subtitle: joinParts('Repository', r.default_branch, services.length > 0 && `${services.slice(0, 3).join(', ')}${services.length > 3 ? '…' : ''}`),
        url: `/code-security/repos/${r.id}`,
        keywords: [r.url ?? '', ...services, 'repo', 'repository', 'git', 'code'],
        updatedAt: toDate(r.updated_at),
        owners: r.team ? ownersFromTags({ team: r.team }) : undefined,
      };
    });
  },
});

// -------------------------------------------------------------------------------------- registration

export const PLATFORM_UUID_SOURCES: AreaUuidSource[] = [
  {
    type: 'synthetic_suite',
    table: 'synthetic_suites',
    label: 'Test suite',
    icon: 'list-checks',
    select: (id) => sql`select 'synthetic_suite' as type, id::text as id, name as title, null as extra from synthetic_suites where id = ${id}::uuid`,
    url: (r) => `/synthetics/suites?suite=${r.id}`,
  },
  {
    type: 'maintenance_window',
    table: 'maintenance_windows',
    label: 'Maintenance window',
    icon: 'wrench',
    select: (id) => sql`select 'maintenance_window' as type, id::text as id, title, null as extra from maintenance_windows where id = ${id}::uuid`,
    url: () => '/maintenance',
  },
  {
    type: 'detection_rule',
    table: 'siem_rules',
    label: 'Detection rule',
    icon: 'radar',
    select: (id) => sql`select 'detection_rule' as type, id::text as id, name as title, null as extra from siem_rules where id = ${id}::uuid`,
    url: (r) => `/security/rules/${r.id}`,
  },
  {
    type: 'security_signal',
    table: 'siem_signals',
    label: 'Security signal',
    icon: 'shield-x',
    select: (id) => sql`select 'security_signal' as type, id::text as id, title, null as extra from siem_signals where id = ${id}::uuid`,
    url: (r) => `/security/signals/${r.id}`,
  },
  {
    type: 'catalog_entity',
    table: 'catalog_entities',
    label: 'Catalog entity',
    icon: 'boxes',
    select: (id) =>
      sql`select 'catalog_entity' as type, id::text as id, coalesce(nullif(title, ''), name) as title, kind || '/' || name as extra from catalog_entities where id = ${id}::uuid`,
    url: (r) => `/catalog/${(r.extra ?? '').split('/').map(encodeURIComponent).join('/')}`,
  },
  {
    type: 'database',
    table: 'dbm_instances',
    label: 'Database',
    icon: 'database-zap',
    select: (id) => sql`select 'database' as type, id::text as id, name as title, null as extra from dbm_instances where id = ${id}::uuid`,
    url: (r) => `/databases/instances/${r.id}`,
  },
  {
    type: 'cloud_account',
    table: 'cloud_accounts',
    label: 'Cloud account',
    icon: 'cloud',
    select: (id) => sql`select 'cloud_account' as type, id::text as id, name as title, provider as extra from cloud_accounts where id = ${id}::uuid`,
    url: (r) => `/data-sources/cloud/${encodeURIComponent(r.extra ?? '')}`,
  },
  {
    type: 'data_job',
    table: 'dataobs_jobs',
    label: 'Data job',
    icon: 'workflow',
    select: (id) => sql`select 'data_job' as type, id::text as id, name as title, null as extra from dataobs_jobs where id = ${id}::uuid`,
    url: (r) => `/data-observability/jobs/${r.id}`,
  },
  {
    type: 'dataset',
    table: 'dataobs_datasets',
    label: 'Dataset',
    icon: 'table',
    select: (id) => sql`select 'dataset' as type, id::text as id, name as title, null as extra from dataobs_datasets where id = ${id}::uuid`,
    url: (r) => `/data-observability/datasets/${r.id}`,
  },
  {
    type: 'pipeline',
    table: 'ingest_pipelines',
    label: 'Pipeline',
    icon: 'funnel',
    select: (id) => sql`select 'pipeline' as type, id::text as id, name as title, null as extra from ingest_pipelines where id = ${id}::uuid`,
    url: (r) => `/pipelines/${r.id}`,
  },
  {
    type: 'code_repo',
    table: 'codesec_repos',
    label: 'Repository',
    icon: 'git-branch',
    select: (id) => sql`select 'code_repo' as type, id::text as id, name as title, null as extra from codesec_repos where id = ${id}::uuid`,
    url: (r) => `/code-security/repos/${r.id}`,
  },
];

export const PLATFORM_PROVIDERS: SearchProvider[] = [
  catalogProvider,
  databaseProvider,
  clusterProvider,
  signalProvider,
  detectionRuleProvider,
  vulnerabilityProvider,
  suiteProvider,
  maintenanceProvider,
  cloudAccountProvider,
  dataJobProvider,
  datasetProvider,
  pipelineProvider,
  repoProvider,
];
