// Identity and governance shared by the server and the web app: the permission catalog, how the
// built-in roles map onto it, which API areas each permission opens, and the SSO presets.
import { ROLE_RANK, type Role } from './types';

export type PermissionGroup = 'Workspace' | 'Monitoring' | 'Alerts & incidents' | 'On-call' | 'Telemetry' | 'Security' | 'Integrations' | 'Administration';

export interface PermissionDef {
  id: string;
  group: PermissionGroup;
  label: string;
  description: string;
  /** Lowest built-in role that has the permission. */
  minRole: Role;
  /** Grants access to sensitive data or security configuration (highlighted in the UI). */
  sensitive?: boolean;
}

export const PERMISSIONS: PermissionDef[] = [
  { id: 'workspace.read', group: 'Workspace', label: 'Use the workspace', description: 'Overview, search, the live event stream and system status', minRole: 'viewer' },
  { id: 'profile.write', group: 'Workspace', label: 'Edit own notification settings', description: 'Personal contact methods and notification rules', minRole: 'viewer' },

  { id: 'monitors.read', group: 'Monitoring', label: 'View monitors', description: 'Monitors, check results, synthetics, certificates, load tests, SLOs and maintenance', minRole: 'viewer' },
  { id: 'monitors.write', group: 'Monitoring', label: 'Manage monitors', description: 'Create, edit, pause and delete monitors, SLOs and maintenance windows', minRole: 'responder' },
  { id: 'monitors.scripts', group: 'Monitoring', label: 'Save scripted checks', description: 'Browser monitors and bots that run custom code', minRole: 'admin', sensitive: true },

  { id: 'alerts.read', group: 'Alerts & incidents', label: 'View alerts', description: 'Alerts, their timelines and notifications', minRole: 'viewer' },
  { id: 'alerts.ack', group: 'Alerts & incidents', label: 'Respond to alerts', description: 'Acknowledge, resolve, escalate and open alerts', minRole: 'responder' },
  { id: 'incidents.read', group: 'Alerts & incidents', label: 'View incidents', description: 'Incidents, cases, timelines and postmortems', minRole: 'viewer' },
  { id: 'incidents.declare', group: 'Alerts & incidents', label: 'Declare incidents', description: 'Open new incidents and cases', minRole: 'responder' },
  { id: 'incidents.manage', group: 'Alerts & incidents', label: 'Run incidents', description: 'Update status, roles, tasks, timelines and postmortems', minRole: 'responder' },

  { id: 'oncall.read', group: 'On-call', label: 'View on-call', description: 'Schedules, escalation policies, services and status pages', minRole: 'viewer' },
  { id: 'oncall.write', group: 'On-call', label: 'Manage on-call', description: 'Edit schedules, overrides, escalation policies and services', minRole: 'admin' },
  { id: 'statuspages.write', group: 'On-call', label: 'Publish status pages', description: 'Edit status pages and post public updates', minRole: 'admin' },

  { id: 'telemetry.read', group: 'Telemetry', label: 'Query telemetry', description: 'Metrics, traces, RUM, infrastructure, events, dashboards and notebooks', minRole: 'viewer' },
  { id: 'logs.read', group: 'Telemetry', label: 'Search logs', description: 'Log search, patterns and live tail', minRole: 'viewer' },
  { id: 'logs.read.sensitive', group: 'Telemetry', label: 'See sensitive log data', description: 'Values masked by sensitive data rules', minRole: 'admin', sensitive: true },
  { id: 'dashboards.write', group: 'Telemetry', label: 'Edit dashboards', description: 'Create and edit dashboards and notebooks', minRole: 'responder' },
  { id: 'telemetry.write', group: 'Telemetry', label: 'Configure telemetry', description: 'Ingest keys, pipelines, indexes, scrape targets and cloud accounts', minRole: 'admin' },

  { id: 'security.read', group: 'Security', label: 'View security signals', description: 'Security signals, findings and vulnerabilities', minRole: 'viewer' },
  { id: 'security.write', group: 'Security', label: 'Manage security rules', description: 'Detection rules, suppressions and triage', minRole: 'admin', sensitive: true },

  { id: 'integrations.write', group: 'Integrations', label: 'Manage integrations', description: 'Notification channels, integrations and workflow connections', minRole: 'admin' },
  { id: 'workflows.write', group: 'Integrations', label: 'Build workflows', description: 'Create, edit and delete workflows and restore their versions', minRole: 'responder' },
  { id: 'workflows.run', group: 'Integrations', label: 'Run workflows', description: 'Run workflows and runbooks, cancel and re-run runs', minRole: 'responder' },
  { id: 'apps.write', group: 'Integrations', label: 'Build apps', description: 'Create, edit, publish and share internal apps in the App builder', minRole: 'responder' },
  { id: 'apps.run', group: 'Integrations', label: 'Use apps', description: 'Open internal apps and run their queries and actions (each action also needs its own permission)', minRole: 'viewer' },

  { id: 'users.read', group: 'Administration', label: 'See people and teams', description: 'The member directory, teams and roles', minRole: 'viewer' },
  { id: 'users.write', group: 'Administration', label: 'Manage people', description: 'Invite, edit, deactivate and remove members', minRole: 'admin', sensitive: true },
  { id: 'teams.write', group: 'Administration', label: 'Manage all teams', description: 'Create teams and manage any team (team admins manage their own)', minRole: 'admin' },
  { id: 'roles.write', group: 'Administration', label: 'Manage roles', description: 'Create custom roles and change permissions', minRole: 'admin', sensitive: true },
  { id: 'service_accounts.write', group: 'Administration', label: 'Manage service accounts', description: 'Non-human accounts and their API keys', minRole: 'admin', sensitive: true },
  { id: 'api_keys.write', group: 'Administration', label: 'Create personal API keys', description: 'Keys that act as yourself, capped at your own access', minRole: 'viewer' },
  { id: 'api_keys.manage', group: 'Administration', label: 'Manage all API keys', description: "See and revoke everyone's API keys", minRole: 'admin', sensitive: true },
  { id: 'settings.read', group: 'Administration', label: 'View settings', description: 'Organization, email and SMS delivery settings', minRole: 'admin' },
  { id: 'settings.write', group: 'Administration', label: 'Change settings', description: 'Organization, email and SMS delivery settings', minRole: 'admin', sensitive: true },
  { id: 'sso.write', group: 'Administration', label: 'Manage authentication', description: 'Single sign-on, SCIM provisioning, 2FA and session policy', minRole: 'admin', sensitive: true },
  { id: 'audit.read', group: 'Administration', label: 'Read the audit trail', description: 'Search and export audit events', minRole: 'admin', sensitive: true },
  { id: 'audit.manage', group: 'Administration', label: 'Configure audit streaming', description: 'Audit destinations and retention', minRole: 'admin', sensitive: true },
  { id: 'billing.read', group: 'Administration', label: 'View usage', description: 'Seats, ingest volume and usage per team', minRole: 'admin' },
];

export const PERMISSION_IDS = new Set(PERMISSIONS.map((p) => p.id));
export const PERMISSION_GROUPS: PermissionGroup[] = [...new Set(PERMISSIONS.map((p) => p.group))];

export const isPermission = (v: unknown): v is string => typeof v === 'string' && PERMISSION_IDS.has(v);

const BUILT_IN = new Map<Role, string[]>(
  (Object.keys(ROLE_RANK) as Role[]).map((role) => [role, PERMISSIONS.filter((p) => ROLE_RANK[p.minRole] <= ROLE_RANK[role]).map((p) => p.id)]),
);

/** Permissions of a built-in role. */
export function rolePermissions(role: Role): string[] {
  return BUILT_IN.get(role) ?? [];
}

/**
 * The highest built-in role (at most admin) whose permissions are all included in `perms`: the
 * access level a custom role or scoped API key gets on routes that still check roles. Null when
 * not even every viewer permission is included. Custom roles never reach owner.
 */
export function rankForPermissions(perms: Iterable<string>): Role | null {
  const set = perms instanceof Set ? (perms as Set<string>) : new Set(perms);
  let best: Role | null = null;
  for (const role of ['viewer', 'responder', 'admin'] as const) {
    if (rolePermissions(role).every((p) => set.has(p))) best = role;
    else break;
  }
  return best;
}

// ------------------------------------------------------------------ API areas

export interface ApiArea {
  /** Path under /api/v1; `*` matches one segment. The most specific match wins. */
  path: string;
  /** Permission needed to read (GET) and to change (other methods); null = any signed-in member. */
  read: string | null;
  write: string | null;
}

const area = (paths: string[], read: string | null, write: string | null): ApiArea[] => paths.map((path) => ({ path, read, write }));

/**
 * Which permission each API area needs. Custom roles and scoped API keys are confined to the
 * areas their permissions open, also on routes that still check a built-in role: a write needs
 * the area's write permission, a read its read permission. Areas missing from this list refuse
 * scoped API keys. Teams adding an API area: add its path here (see docs/platform.md).
 */
export const API_AREAS: ApiArea[] = [
  ...area(['/monitors', '/locations', '/maintenance', '/slos', '/synthetics', '/mobile-tests', '/certificates', '/certs', '/domains', '/load-tests', '/loadtests', '/rpa', '/bots', '/e2e', '/checks', '/artifacts', '/runner', '/chaos'], 'monitors.read', 'monitors.write'),
  ...area(['/alerts', '/correlations'], 'alerts.read', 'alerts.ack'),
  ...area(['/incidents', '/cases', '/case-projects', '/case-templates', '/postmortems'], 'incidents.read', 'incidents.manage'),
  // Saved case views belong to the member who saves them.
  ...area(['/case-views'], 'incidents.read', 'incidents.read'),
  ...area(
    ['/schedules', '/escalation-policies', '/services', '/oncall', '/on-call', '/overrides', '/integration-keys', '/service-definitions', '/service-ownership', '/routing', '/paging'],
    'oncall.read',
    'oncall.write',
  ),
  ...area(['/status-pages', '/subscribers'], 'oncall.read', 'statuspages.write'),
  ...area(['/logs'], 'logs.read', 'telemetry.write'),
  ...area(
    [
      '/metrics', '/apm', '/rum', '/replay', '/infrastructure', '/hosts', '/agent', '/cloud', '/aws', '/azure', '/gcp', '/kubernetes', '/k8s', '/events', '/telemetry', '/query',
      '/insights', '/llm', '/profiling', '/profiles', '/debugger', '/databases', '/dbm', '/network', '/cost', '/catalog', '/ci', '/quality', '/delivery', '/feature-flags', '/flags', '/tags',
      '/metadata', '/resources', '/data-sources', '/sampling', '/drains', '/data', '/lineage', '/serverless', '/instrumentation', '/devtools', '/data-streams', '/optimization', '/explorer',
      '/cloud-map', '/fleet',
      '/generated-metrics', '/gpu',
    ],
    'telemetry.read',
    'telemetry.write',
  ),
  ...area(['/mobile'], 'telemetry.read', 'telemetry.write'),
  ...area(['/errors'], 'telemetry.read', 'telemetry.write'),
  ...area(['/mobile/monitors', '/mobile/apps/*/monitors'], 'monitors.read', 'monitors.write'),
  ...area(['/dashboards', '/powerpacks', '/notebooks'], 'telemetry.read', 'dashboards.write'),
  ...area(['/analytics'], 'telemetry.read', 'telemetry.write'),
  // These analytics POSTs only read data.
  ...area(['/analytics/insights', '/analytics/funnels', '/analytics/retention', '/analytics/paths', '/analytics/experiments'], 'telemetry.read', 'telemetry.read'),
  ...area(['/ingest-keys', '/pipelines', '/scrape-targets', '/sensitive-data'], 'telemetry.read', 'telemetry.write'),
  ...area(['/security', '/app-security', '/appsec', '/code-security', '/siem', '/posture', '/workload'], 'security.read', 'security.write'),
  ...area(['/channels', '/integrations', '/providers', '/actions', '/twilio', '/workflows/connections', '/case-connections', '/packs', '/chatops', '/notify'], 'workspace.read', 'integrations.write'),
  // Installing and configuring plugins is also limited to admins by the routes.
  ...area(['/plugins'], 'workspace.read', 'settings.write'),
  ...area(['/workflows'], 'workspace.read', 'workflows.write'),
  ...area(['/workflows/runs', '/workflows/*/run'], 'workspace.read', 'workflows.run'),
  // Deciding an approval is checked against the step's approvers by the route.
  ...area(['/workflows/approvals'], 'workspace.read', 'workspace.read'),
  ...area(['/overview', '/stream', '/system', '/search', '/health', '/assistant', '/mcp'], 'workspace.read', 'workspace.read'),
  // Config as code applies each document through the regular API, so those requests check the caller's own permissions.
  ...area(['/gitops', '/openapi.json'], 'workspace.read', 'workspace.read'),
  ...area(['/auth'], null, null),
  ...area(['/contact-methods', '/notification-rules', '/users/*/contact-methods', '/users/*/notification-rules'], 'workspace.read', 'profile.write'),
  ...area(['/users'], 'users.read', 'users.write'),
  ...area(['/teams'], 'users.read', 'users.read'),
  ...area(['/roles', '/permissions'], 'users.read', 'roles.write'),
  ...area(['/service-accounts'], 'users.read', 'service_accounts.write'),
  ...area(['/api-keys'], 'api_keys.write', 'api_keys.write'),
  ...area(['/settings'], 'settings.read', 'settings.write'),
  ...area(['/admin', '/datadog-migration'], 'settings.read', 'settings.write'),
  ...area(['/security-policy', '/sso', '/scim'], 'settings.read', 'sso.write'),
  ...area(['/access-review'], 'settings.read', 'settings.read'),
  ...area(['/audit'], 'audit.read', 'audit.manage'),
  ...area(['/usage'], 'billing.read', 'billing.read'),
  ...area(['/apps'], 'apps.run', 'apps.write'),
  // Running an app's queries and actions; each action also checks its own permission.
  ...area(['/apps/*/run', '/apps/*/views', '/apps/*/favorite', '/apps/approvals', '/apps/launchers'], 'apps.run', 'apps.run'),
  // Fixes act on repositories, so starting or approving one needs workflows.run; the route also
  // checks the autofix policy's approver role.
  ...area(['/autofix'], 'workspace.read', 'workflows.run'),
  ...area(['/autofix/policy'], 'workspace.read', 'settings.write'),
  ...area(['/autofix/connections'], 'workspace.read', 'integrations.write'),
];

/** POST endpoints that only read (queries, searches, exports), matched on the last path segment. */
const READ_POSTS = new Set(['query', 'search', 'explain', 'preview', 'validate', 'export', 'facets', 'autocomplete', 'timeseries', 'aggregate', 'count', 'top', 'suggest', 'evaluate', 'batch-query']);
// These POSTs take a query or dry run in the body. The same suffix on another route may perform a write.
const READ_POST_PATHS = new Set([
  '/dashboards/widget-data', '/notebooks/render', '/logs/histogram', '/logs/patterns',
  '/llm/overview', '/llm/templates', '/llm/models', '/llm/prices/match', '/insights/analyze',
  '/cost/values', '/profiles/flamegraph', '/profiles/diff', '/paging/simulate',
  '/security/rules/backtest', '/appsec/rules/test', '/code-security/gate',
  '/pipelines/test', '/sensitive-data/scan', '/fleet/rollouts/plan',
]);

const segments = (path: string) => path.split('/').filter(Boolean);

/** The most specific API area for a path relative to /api/v1 (query string allowed). */
export function findApiArea(path: string): ApiArea | null {
  const segs = segments(path.split('?')[0]!);
  let best: ApiArea | null = null;
  let bestLen = -1;
  for (const a of API_AREAS) {
    const pattern = segments(a.path);
    if (pattern.length > segs.length || pattern.length <= bestLen) continue;
    if (pattern.every((p, i) => p === '*' || p === segs[i])) {
      best = a;
      bestLen = pattern.length;
    }
  }
  return best;
}

export const isReadRequest = (method: string, path: string): boolean => {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  if (m !== 'POST') return false;
  const segs = segments(path.split('?')[0]!);
  if (segs.length === 4 && segs[0] === 'explorer' && segs[1] === 'queries' && segs[3] === 'run') return true;
  return READ_POSTS.has(segs[segs.length - 1] ?? '') || READ_POST_PATHS.has(`/${segs.join('/')}`);
};

/**
 * What an API request needs: `area` null = not in the map; `permission` null = only sign-in.
 * Declaring an incident or a case is its own permission, so responders can open one without
 * being able to run every incident.
 */
export function permissionForRequest(method: string, path: string): { area: ApiArea | null; permission: string | null } {
  const found = findApiArea(path);
  if (!found) return { area: null, permission: null };
  const clean = `/${segments(path.split('?')[0]!).join('/')}`;
  if (method.toUpperCase() === 'POST' && (clean === '/incidents' || clean === '/cases')) return { area: found, permission: 'incidents.declare' };
  return { area: found, permission: isReadRequest(method, path) ? found.read : found.write };
}

const RANKS: Role[] = ['viewer', 'responder', 'admin', 'owner'];
const PERMISSION_BY_ID = new Map(PERMISSIONS.map((p) => [p.id, p]));

/**
 * The built-in access level a restricted principal (custom role or scoped API key) gets for one
 * request on routes that check roles: its derived role, raised to what the permissions it holds
 * in that area imply. Null when the request is outside its permissions.
 */
export function roleForRequest(perms: ReadonlySet<string>, method: string, path: string, opts: { allowUnmapped: boolean }): { role: Role; denied?: undefined } | { role?: undefined; denied: string } {
  const derived = rankForPermissions(perms);
  const { area: found, permission } = permissionForRequest(method, path);
  if (!found) {
    if (!opts.allowUnmapped) return { denied: 'This API key is limited to specific permissions and cannot use this endpoint' };
    if (!derived && !perms.has('workspace.read')) return { denied: 'Your role does not include access to this part of Opsvorn' };
    return { role: derived ?? 'viewer' };
  }
  if (permission && !perms.has(permission)) {
    const def = PERMISSION_BY_ID.get(permission);
    return { denied: `Requires the "${def?.label ?? permission}" permission (${permission})` };
  }
  let rank = derived ? ROLE_RANK[derived] : 0;
  for (const p of [found.read, found.write, permission]) {
    const def = p && perms.has(p) ? PERMISSION_BY_ID.get(p) : undefined;
    if (def) rank = Math.max(rank, ROLE_RANK[def.minRole]);
  }
  return { role: RANKS[Math.min(rank, ROLE_RANK.admin)]! };
}

// ------------------------------------------------------------------ types shared with the web app

export type UserKind = 'human' | 'service';
export type UserSource = 'local' | 'sso' | 'scim';
export type TeamRole = 'admin' | 'member';

/** Entity types a team can own (`team_resources.entity_type`). */
export const TEAM_RESOURCE_TYPES = ['service', 'monitor', 'dashboard', 'schedule', 'escalation_policy', 'slo', 'status_page'] as const;
export type TeamResourceType = (typeof TEAM_RESOURCE_TYPES)[number];

export const TEAM_RESOURCE_LABELS: Record<TeamResourceType, string> = {
  service: 'Services',
  monitor: 'Monitors',
  dashboard: 'Dashboards',
  schedule: 'Schedules',
  escalation_policy: 'Escalation policies',
  slo: 'SLOs',
  status_page: 'Status pages',
};

/** Colors a team can pick (Tailwind palette names; the web app maps them to classes). */
export const TEAM_COLORS = ['sky', 'violet', 'emerald', 'amber', 'rose', 'teal', 'indigo', 'orange', 'lime', 'fuchsia', 'cyan', 'slate'] as const;
export type TeamColor = (typeof TEAM_COLORS)[number];

/** Team handles are lowercase slugs referenced elsewhere as `team:<handle>` tags. */
export const TEAM_HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function slugifyHandle(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/, '') || 'team'
  );
}

/** `team:payments` → `payments` (null when the tag is not a team reference). */
export function teamHandleOfTag(tag: string): string | null {
  const m = /^team:([a-z0-9][a-z0-9-]*)$/i.exec(tag.trim());
  return m ? m[1]!.toLowerCase() : null;
}

export interface SecurityPolicy {
  /** Members must set up TOTP two-factor authentication to sign in with a password. */
  requireMfa: boolean;
  /** Password sign-in is disabled except for the break-glass owners. */
  enforceSso: boolean;
  breakGlassUserIds: string[];
  /** Sign out after this many minutes without activity (0 = never). */
  sessionIdleMinutes: number;
  /** Sessions end this many hours after sign-in, whatever the activity. */
  sessionMaxHours: number;
  /** New members (invites, SSO, SCIM) must use one of these email domains (empty = any). */
  allowedEmailDomains: string[];
}

export const DEFAULT_SECURITY_POLICY: SecurityPolicy = {
  requireMfa: false,
  enforceSso: false,
  breakGlassUserIds: [],
  sessionIdleMinutes: 0,
  sessionMaxHours: 720,
  allowedEmailDomains: [],
};

export function emailDomainAllowed(email: string, domains: string[]): boolean {
  if (!domains.length) return true;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return domains.some((d) => domain === d.toLowerCase());
}

// ------------------------------------------------------------------ single sign-on presets

export type SsoPreset = 'okta' | 'entra' | 'google' | 'auth0' | 'keycloak' | 'generic';

export interface SsoPresetInfo {
  id: SsoPreset;
  name: string;
  /** Issuer template; `{placeholders}` are filled in by the admin. */
  issuer: string;
  issuerHint: string;
  scopes: string;
  groupsClaim: string;
  help: string;
}

export const SSO_PRESETS: SsoPresetInfo[] = [
  {
    id: 'okta',
    name: 'Okta',
    issuer: 'https://{your-org}.okta.com/oauth2/default',
    issuerHint: 'Your Okta authorization server, e.g. https://acme.okta.com/oauth2/default',
    scopes: 'openid email profile groups',
    groupsClaim: 'groups',
    help: 'Create an OIDC Web Application, add the redirect URI below and a "groups" claim (filter: Matches regex .*) to the authorization server.',
  },
  {
    id: 'entra',
    name: 'Microsoft Entra ID',
    issuer: 'https://login.microsoftonline.com/{tenant-id}/v2.0',
    issuerHint: 'https://login.microsoftonline.com/<tenant id>/v2.0',
    scopes: 'openid email profile',
    groupsClaim: 'groups',
    help: 'Register a web app with the redirect URI below, create a client secret and add the "groups" optional claim (group IDs are sent; map them by object ID).',
  },
  {
    id: 'google',
    name: 'Google Workspace',
    issuer: 'https://accounts.google.com',
    issuerHint: 'Always https://accounts.google.com',
    scopes: 'openid email profile',
    groupsClaim: 'groups',
    help: 'Create an OAuth client (Web application) in Google Cloud with the redirect URI below. Google does not send groups: restrict sign-in with allowed domains.',
  },
  {
    id: 'auth0',
    name: 'Auth0',
    issuer: 'https://{tenant}.auth0.com/',
    issuerHint: 'Your tenant domain with a trailing slash, e.g. https://acme.us.auth0.com/',
    scopes: 'openid email profile',
    groupsClaim: 'https://opsvorn/groups',
    help: 'Create a Regular Web Application. To send groups or roles, add an Action that sets a namespaced claim such as https://opsvorn/groups on the ID token.',
  },
  {
    id: 'keycloak',
    name: 'Keycloak',
    issuer: 'https://{host}/realms/{realm}',
    issuerHint: 'e.g. https://sso.acme.com/realms/acme',
    scopes: 'openid email profile',
    groupsClaim: 'groups',
    help: 'Create a confidential OpenID Connect client with the redirect URI below and a "Group Membership" mapper (full group path off) named groups.',
  },
  {
    id: 'generic',
    name: 'OpenID Connect',
    issuer: '',
    issuerHint: 'The issuer URL; Opsvorn reads /.well-known/openid-configuration from it',
    scopes: 'openid email profile',
    groupsClaim: 'groups',
    help: 'Any OpenID Connect provider that supports the authorization code flow with PKCE.',
  },
];

export interface GroupMapping {
  /** Group name or ID as sent in the groups claim (or a SCIM group). */
  group: string;
  teamId?: string | null;
  role?: Role | null;
}
