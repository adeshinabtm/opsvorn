// Search providers for product areas added after the base set: cases, workflows and runbooks, RPA
// bots, load tests, chaos experiments, feature flags, cloud security findings and TLS certificates
// (security, data and platform areas are in providers-platform.ts; network devices, cloud resources
// and fleet agents in providers-infra.ts).
// Each one reads its table with plain SQL and returns nothing while the table is absent, so the
// palette keeps working on databases that predate an area.
import { sql } from 'drizzle-orm';
import { CERT_STATUS_LABELS, type CertStatus } from '../shared/certs';
import { badge, clip, joinParts, load, owners, SEVERITY_BOOST, SEVERITY_TONE, strings, whereOf, type AreaUuidSource } from './area-kit';
import { toDate } from './db';
import { INFRA_PROVIDERS, INFRA_UUID_SOURCES } from './providers-infra';
import { PLATFORM_PROVIDERS, PLATFORM_UUID_SOURCES } from './providers-platform';
import { countToken, tableProvider } from './providers';
import { registerSearchProvider } from './registry';
import { ownersFromTags } from './teams';
import type { BadgeTone, SearchProvider } from './types';

export type { AreaUuidSource } from './area-kit';

// --------------------------------------------------------------------------------------------- cases

interface CaseRow {
  id: string;
  key: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  team: string | null;
  labels: unknown;
  project: string;
  closed_at: unknown;
  updated_at: unknown;
}

const caseProvider = tableProvider<CaseRow>({
  type: 'case',
  label: 'Cases',
  icon: 'ticket',
  weight: 0.95,
  changeToken: countToken('cases'),
  description: 'Case management: tracked work items, tickets and follow-ups',
  load(ctx, o) {
    const key = sql`(p.key || '-' || c.number::text)`;
    return load<CaseRow>(
      ctx,
      'cases',
      () => sql`select c.id::text as id, ${key} as key, c.title, c.description, c.status, c.priority, c.team, c.labels,
          p.name as project, c.closed_at, c.updated_at
        from cases c join case_projects p on p.id = c.project_id
        ${whereOf(o, sql`c.updated_at`, [sql`c.title`, sql`coalesce(c.description, '')`, key, sql`c.labels::text`, sql`coalesce(c.team, '')`])}
        order by c.updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((c) => ({
      id: c.id,
      title: `${c.key} ${c.title}`,
      subtitle: joinParts(c.project, c.priority, c.team ? `@${c.team}` : null, clip(c.description, 80)),
      url: `/cases/${c.key}`,
      keywords: [c.key, c.status, c.priority, ...strings(c.labels)],
      updatedAt: toDate(c.updated_at),
      badges: [badge(c.status.replace(/[_-]+/g, ' '), c.closed_at ? 'neutral' : 'info')],
      owners: owners(c.labels, c.team),
      boost: c.closed_at ? 0 : 0.02,
    }));
  },
});

// ----------------------------------------------------------------------------------------- workflows

interface WorkflowRow {
  id: string;
  name: string;
  description: string | null;
  team: string | null;
  tags: unknown;
  enabled: boolean;
  runbook: boolean;
  trigger_type: string;
  updated_at: unknown;
}

const workflowProvider = tableProvider<WorkflowRow>({
  type: 'workflow',
  label: 'Workflows & runbooks',
  icon: 'workflow',
  weight: 0.9,
  changeToken: countToken('workflows'),
  description: 'Workflow automations and runbooks',
  load(ctx, o) {
    return load<WorkflowRow>(
      ctx,
      'workflows',
      () => sql`select id::text as id, name, description, team, tags, enabled, runbook, trigger_type, updated_at from workflows
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(description, '')`, sql`tags::text`, sql`trigger_type`, sql`coalesce(team, '')`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((w) => ({
      id: w.id,
      title: w.name,
      subtitle: joinParts(w.runbook ? 'Runbook' : 'Workflow', `${w.trigger_type.replace(/[_-]+/g, ' ')} trigger`, w.team ? `@${w.team}` : null),
      url: w.runbook ? `/workflows/runbooks/${w.id}` : `/workflows/${w.id}`,
      keywords: [...strings(w.tags), w.trigger_type, w.runbook ? 'runbook' : 'workflow', clip(w.description, 200)],
      updatedAt: toDate(w.updated_at),
      badges: [...(w.runbook ? [badge('Runbook', 'info')] : []), ...(w.enabled ? [] : [badge('Disabled')])],
      owners: owners(w.tags, w.team),
    }));
  },
});

// ------------------------------------------------------------------------------------------ RPA bots

interface BotRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  owner_team: string | null;
  tags: unknown;
  enabled: boolean;
  published_version: number | null;
  updated_at: unknown;
}

const rpaBotProvider = tableProvider<BotRow>({
  type: 'rpa_bot',
  label: 'RPA bots',
  icon: 'bot',
  weight: 0.85,
  changeToken: countToken('rpa_bots'),
  description: 'Robotic process automation bots',
  load(ctx, o) {
    return load<BotRow>(
      ctx,
      'rpa_bots',
      () => sql`select id::text as id, slug, name, description, owner_team, tags, enabled, published_version, updated_at from rpa_bots
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`slug`, sql`coalesce(description, '')`, sql`tags::text`, sql`coalesce(owner_team, '')`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((b) => ({
      id: b.id,
      title: b.name,
      subtitle: joinParts('RPA bot', b.slug, b.owner_team ? `@${b.owner_team}` : null),
      url: `/rpa/bots/${b.id}`,
      keywords: [b.slug, 'rpa', ...strings(b.tags), clip(b.description, 200)],
      updatedAt: toDate(b.updated_at),
      badges: b.published_version === null ? [badge('Draft', 'warn')] : b.enabled ? undefined : [badge('Disabled')],
      owners: owners(b.tags, b.owner_team),
    }));
  },
});

// ---------------------------------------------------------------------------------------- load tests

interface LoadTestRow {
  id: string;
  name: string;
  description: string | null;
  tags: unknown;
  kind: string;
  apm_service: string | null;
  schedule: { enabled?: boolean; cron?: string } | null;
  updated_at: unknown;
}

const loadTestProvider = tableProvider<LoadTestRow>({
  type: 'load_test',
  label: 'Load tests',
  icon: 'gauge',
  weight: 0.85,
  changeToken: countToken('load_tests'),
  description: 'Load and performance tests',
  load(ctx, o) {
    // Never selects `config` or `secrets`.
    return load<LoadTestRow>(
      ctx,
      'load_tests',
      () => sql`select id::text as id, name, description, tags, kind, apm_service, schedule, updated_at from load_tests
        ${whereOf(o, sql`updated_at`, [sql`name`, sql`coalesce(description, '')`, sql`tags::text`, sql`kind`, sql`coalesce(apm_service, '')`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((t) => ({
      id: t.id,
      title: t.name,
      subtitle: joinParts(t.kind === 'script' ? 'k6 script load test' : 'Load test', t.apm_service, t.schedule?.enabled ? `Scheduled ${t.schedule.cron ?? ''}`.trim() : null),
      url: `/load-tests/${t.id}`,
      keywords: [t.kind, 'load test', 'performance', ...strings(t.tags), clip(t.description, 200)],
      updatedAt: toDate(t.updated_at),
      owners: owners(t.tags),
    }));
  },
});

// ---------------------------------------------------------------------------------- chaos experiments

interface ChaosRow {
  id: string;
  name: string;
  hypothesis: string | null;
  team: string | null;
  environment: string | null;
  tags: unknown;
  last_status: string | null;
  last_verdict: string | null;
  updated_at: unknown;
}

const VERDICT_TONE: Record<string, BadgeTone> = { held: 'ok', completed: 'ok', failed: 'error', halted: 'warn', inconclusive: 'warn', running: 'info', queued: 'info' };
const VERDICT_LABEL: Record<string, string> = { held: 'Hypothesis held', failed: 'Failed', inconclusive: 'Inconclusive' };

const chaosProvider = tableProvider<ChaosRow>({
  type: 'chaos_experiment',
  label: 'Chaos experiments',
  icon: 'flask-conical',
  weight: 0.8,
  changeToken: countToken('chaos_experiments'),
  description: 'Chaos engineering experiments',
  load(ctx, o) {
    return load<ChaosRow>(
      ctx,
      'chaos_experiments',
      () => sql`select id::text as id, name, hypothesis, team, environment, tags, last_status, last_verdict,
          greatest(updated_at, coalesce(last_run_at, updated_at)) as updated_at
        from chaos_experiments
        ${whereOf(o, sql`greatest(updated_at, coalesce(last_run_at, updated_at))`, [sql`name`, sql`coalesce(hypothesis, '')`, sql`tags::text`, sql`coalesce(team, '')`, sql`coalesce(environment, '')`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((e) => {
      const verdict = e.last_verdict ?? e.last_status;
      return {
        id: e.id,
        title: e.name,
        subtitle: joinParts('Chaos experiment', e.environment, e.team ? `@${e.team}` : null, clip(e.hypothesis, 80)),
        url: `/chaos/experiments/${e.id}`,
        keywords: ['chaos', ...strings(e.tags), clip(e.hypothesis, 200)],
        updatedAt: toDate(e.updated_at),
        badges: verdict ? [badge(VERDICT_LABEL[verdict] ?? verdict.replace(/[_-]+/g, ' '), VERDICT_TONE[verdict] ?? 'neutral')] : undefined,
        owners: owners(e.tags, e.team),
      };
    });
  },
});

// ------------------------------------------------------------------------------------- feature flags

interface FlagRow {
  id: string;
  key: string;
  name: string | null;
  description: string | null;
  type: string;
  tags: unknown;
  temporary: boolean;
  updated_at: unknown;
}

const flagProvider = tableProvider<FlagRow>({
  type: 'feature_flag',
  label: 'Feature flags',
  icon: 'toggle-right',
  weight: 0.9,
  changeToken: countToken('feature_flags'),
  description: 'Feature flags and experiments',
  load(ctx, o) {
    return load<FlagRow>(
      ctx,
      'feature_flags',
      () => sql`select id::text as id, key, name, description, type, tags, temporary, updated_at from feature_flags
        ${whereOf(o, sql`updated_at`, [sql`key`, sql`coalesce(name, '')`, sql`coalesce(description, '')`, sql`tags::text`], [sql`archived_at is null`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((f) => ({
      id: f.id,
      title: f.name || f.key,
      subtitle: joinParts(f.name && f.name !== f.key ? f.key : null, `${f.type} flag`, clip(f.description, 80)),
      url: `/feature-flags/${encodeURIComponent(f.key)}`,
      keywords: [f.key, f.type, 'flag', ...strings(f.tags)],
      updatedAt: toDate(f.updated_at),
      badges: f.temporary ? [badge('Temporary', 'info')] : undefined,
      owners: owners(f.tags),
    }));
  },
});

// -------------------------------------------------------------------------- cloud security findings

interface FindingRow {
  id: string;
  rule_id: string;
  resource_id: string;
  provider: string;
  resource_type: string;
  region: string | null;
  severity: string;
  message: string | null;
  service: string | null;
  owner: string | null;
  last_seen_at: unknown;
}

const findingProvider = tableProvider<FindingRow>({
  type: 'cloud_finding',
  label: 'Cloud security findings',
  icon: 'shield-alert',
  weight: 0.75,
  changeToken: countToken('posture_findings'),
  maxDocs: 5000,
  description: 'Open misconfigurations found by cloud security posture scans',
  load(ctx, o) {
    return load<FindingRow>(
      ctx,
      'posture_findings',
      () => sql`select id::text as id, rule_id, resource_id, provider, resource_type, region, severity, message, service, owner, last_seen_at
        from posture_findings
        ${whereOf(
          o,
          sql`last_seen_at`,
          [sql`rule_id`, sql`resource_id`, sql`resource_type`, sql`coalesce(message, '')`, sql`coalesce(service, '')`],
          [sql`status = 'fail'`, sql`(muted_until is null or muted_until < now())`, sql`muted_at is null`],
        )}
        order by risk_score desc nulls last, last_seen_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((f) => ({
      id: f.id,
      title: clip(f.message || f.rule_id, 120),
      subtitle: joinParts(f.provider.toUpperCase(), f.resource_type, f.resource_id, f.region),
      url: `/cloud-security/findings/${f.id}`,
      keywords: [f.rule_id, f.resource_id, f.resource_type, f.provider, f.severity, f.service ?? '', 'misconfiguration', 'posture'],
      updatedAt: toDate(f.last_seen_at),
      badges: [badge(f.severity, SEVERITY_TONE[f.severity] ?? 'neutral')],
      owners: f.owner ? ownersFromTags({ team: f.owner }) : undefined,
      boost: SEVERITY_BOOST[f.severity] ?? 0,
    }));
  },
});

// ------------------------------------------------------------------------------------ certificates

interface CertRow {
  id: string;
  host: string;
  port: number;
  label: string | null;
  subject: string | null;
  issuer: string | null;
  status: string;
  not_after: unknown;
  tags: unknown;
  enabled: boolean;
  updated_at: unknown;
}

const CERT_TONE: Record<string, BadgeTone> = { ok: 'ok', warning: 'warn', critical: 'error', error: 'error', pending: 'neutral' };

const certificateProvider = tableProvider<CertRow>({
  type: 'certificate',
  label: 'Certificates',
  icon: 'lock',
  weight: 0.85,
  changeToken: countToken('cert_endpoints'),
  description: 'TLS endpoints and their certificates',
  load(ctx, o) {
    return load<CertRow>(
      ctx,
      'cert_endpoints',
      () => sql`select id::text as id, host, port, label, subject, issuer, status, not_after, tags, enabled, updated_at from cert_endpoints
        ${whereOf(o, sql`updated_at`, [sql`host`, sql`coalesce(label, '')`, sql`coalesce(subject, '')`, sql`coalesce(issuer, '')`, sql`tags::text`], [sql`orphaned = false`])}
        order by updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((c) => {
      const endpoint = c.port === 443 ? c.host : `${c.host}:${c.port}`;
      const expires = toDate(c.not_after);
      return {
        id: c.id,
        title: c.label || endpoint,
        subtitle: joinParts(c.label ? endpoint : null, c.issuer ? `Issued by ${clip(c.issuer, 60)}` : null, expires ? `Expires ${expires.toISOString().slice(0, 10)}` : null),
        url: `/certificates/${c.id}`,
        keywords: [c.host, 'tls', 'ssl', 'certificate', c.subject ?? '', ...strings(c.tags)],
        updatedAt: toDate(c.updated_at),
        badges: c.enabled ? [badge(CERT_STATUS_LABELS[c.status as CertStatus] ?? c.status, CERT_TONE[c.status] ?? 'neutral')] : [badge('Paused')],
        owners: owners(c.tags),
        boost: c.status === 'critical' ? 0.04 : c.status === 'warning' ? 0.02 : 0,
      };
    });
  },
});

export const AREA_UUID_SOURCES: AreaUuidSource[] = [
  {
    type: 'case',
    table: 'cases',
    label: 'Case',
    icon: 'ticket',
    select: (id) =>
      sql`select 'case' as type, c.id::text as id, c.title, p.key || '-' || c.number::text as extra
        from cases c join case_projects p on p.id = c.project_id where c.id = ${id}::uuid`,
    url: (r) => `/cases/${r.extra ?? ''}`,
  },
  {
    type: 'workflow',
    table: 'workflows',
    label: 'Workflow',
    icon: 'workflow',
    select: (id) => sql`select 'workflow' as type, id::text as id, name as title, runbook::text as extra from workflows where id = ${id}::uuid`,
    url: (r) => (r.extra === 'true' ? `/workflows/runbooks/${r.id}` : `/workflows/${r.id}`),
  },
  {
    type: 'rpa_bot',
    table: 'rpa_bots',
    label: 'RPA bot',
    icon: 'bot',
    select: (id) => sql`select 'rpa_bot' as type, id::text as id, name as title, null as extra from rpa_bots where id = ${id}::uuid`,
    url: (r) => `/rpa/bots/${r.id}`,
  },
  {
    type: 'load_test',
    table: 'load_tests',
    label: 'Load test',
    icon: 'gauge',
    select: (id) => sql`select 'load_test' as type, id::text as id, name as title, null as extra from load_tests where id = ${id}::uuid`,
    url: (r) => `/load-tests/${r.id}`,
  },
  {
    type: 'chaos_experiment',
    table: 'chaos_experiments',
    label: 'Chaos experiment',
    icon: 'flask-conical',
    select: (id) => sql`select 'chaos_experiment' as type, id::text as id, name as title, null as extra from chaos_experiments where id = ${id}::uuid`,
    url: (r) => `/chaos/experiments/${r.id}`,
  },
  {
    type: 'feature_flag',
    table: 'feature_flags',
    label: 'Feature flag',
    icon: 'toggle-right',
    select: (id) => sql`select 'feature_flag' as type, id::text as id, coalesce(nullif(name, ''), key) as title, key as extra from feature_flags where id = ${id}::uuid`,
    url: (r) => `/feature-flags/${encodeURIComponent(r.extra ?? '')}`,
  },
  {
    type: 'cloud_finding',
    table: 'posture_findings',
    label: 'Cloud security finding',
    icon: 'shield-alert',
    select: (id) => sql`select 'cloud_finding' as type, id::text as id, left(coalesce(message, rule_id), 200) as title, null as extra from posture_findings where id = ${id}::uuid`,
    url: (r) => `/cloud-security/findings/${r.id}`,
  },
  {
    type: 'certificate',
    table: 'cert_endpoints',
    label: 'Certificate',
    icon: 'lock',
    select: (id) => sql`select 'certificate' as type, id::text as id, coalesce(nullif(label, ''), host) as title, null as extra from cert_endpoints where id = ${id}::uuid`,
    url: (r) => `/certificates/${r.id}`,
  },
  ...PLATFORM_UUID_SOURCES,
  ...INFRA_UUID_SOURCES,
];

export const AREA_PROVIDERS: SearchProvider[] = [
  caseProvider,
  workflowProvider,
  rpaBotProvider,
  loadTestProvider,
  chaosProvider,
  flagProvider,
  findingProvider,
  certificateProvider,
  ...PLATFORM_PROVIDERS,
  ...INFRA_PROVIDERS,
];

let registered = false;

export function registerAreaProviders(): void {
  if (registered) return;
  registered = true;
  for (const p of AREA_PROVIDERS) registerSearchProvider(p);
}
