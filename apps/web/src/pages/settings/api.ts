// Client for organization-wide identity settings: single sign-on, SCIM provisioning, the security
// policy, audit streams and retention, and the access review.
import { useQuery } from '@tanstack/react-query';
import type { GroupMapping, SecurityPolicy, SsoPreset, SsoPresetInfo } from '@shared/platform';
import { http } from '../../lib/api';
import type { Role } from '../../lib/types';

export type AssignableRole = Exclude<Role, 'owner'>;

export interface OidcProviderConfig {
  issuer: string;
  clientId: string;
  scopes: string;
  emailClaim: string;
  nameClaim: string;
  groupsClaim: string;
  allowedDomains: string[];
  jitProvisioning: boolean;
  defaultRole: AssignableRole;
  groupMappings: GroupMapping[];
  syncRoles: boolean;
  hasSecret: boolean;
}

export interface SsoProvider {
  id: string;
  kind: 'oidc' | string;
  name: string;
  preset: SsoPreset;
  enabled: boolean;
  config: OidcProviderConfig;
  redirectUri: string;
  loginUrl: string;
  identityCount: number;
  lastLoginAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SsoProviderInput {
  name: string;
  preset: SsoPreset;
  enabled: boolean;
  issuer: string;
  clientId: string;
  /** Omit (or send empty) to keep the stored secret, null to remove it. */
  clientSecret?: string | null;
  scopes?: string;
  emailClaim?: string;
  nameClaim?: string;
  groupsClaim?: string;
  allowedDomains?: string[];
  jitProvisioning?: boolean;
  defaultRole?: AssignableRole;
  groupMappings?: GroupMapping[];
  syncRoles?: boolean;
}

export type SsoTestResult =
  | { ok: true; issuer: string; authorizationEndpoint: string; tokenEndpoint: string; keys: number; algorithms: string[]; pkce: boolean }
  | { ok: false; error: string };

export interface SsoIdentity {
  subject: string;
  email: string | null;
  groups: string[];
  lastLoginAt: string | null;
  createdAt: string;
  userId: string;
  userName: string | null;
}

export interface ScimToken {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  requestCount: number;
  createdAt: string;
  createdByName: string | null;
}

export interface ScimView {
  settings: { defaultRole: AssignableRole; deprovision: 'deactivate' | 'delete' };
  endpoint: string;
  stats: { users: number; groups: number; lastRequestAt: string | null };
}

export interface PolicyView {
  policy: SecurityPolicy;
  owners: Array<{ id: string; name: string; email: string; hasPassword: boolean; mfaEnabled: boolean }>;
  providers: { enabled: number };
  stats: { members: number; withPassword: number; mfaEnabled: number; ssoLinked: number; activeSessions: number };
}

export interface StreamFilter {
  actions: string[];
  entityTypes: string[];
}

export interface AuditStream {
  id: string;
  name: string;
  kind: 'webhook' | 'syslog';
  enabled: boolean;
  config: { url?: string; hasSecret?: boolean; host?: string; port?: number; protocol?: 'udp' | 'tcp' | 'tls' };
  filter: StreamFilter;
  cursor: number;
  /** Events written since the stream's cursor. */
  lag: number;
  deliveredCount: number;
  failures: number;
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AuditStreamInput =
  | { kind: 'webhook'; name: string; enabled: boolean; config: { url: string; secret?: string | null }; filter: StreamFilter; startFrom: 'now' | 'beginning' }
  | { kind: 'syslog'; name: string; enabled: boolean; config: { host: string; port: number; protocol: 'udp' | 'tcp' | 'tls' }; filter: StreamFilter; startFrom: 'now' | 'beginning' };

export interface AuditStreamPatch {
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  filter?: StreamFilter;
  resetCursor?: 'now' | 'beginning';
}

export interface AuditSettingsView {
  settings: { retentionDays: number };
  maxRetentionDays: number;
  stats: { events: number; oldest: string | null };
}

export interface AccessReview {
  generatedAt: string;
  seats: {
    total: number;
    people: number;
    serviceAccounts: number;
    deactivated: number;
    activeLast30d: number;
    byRole: Record<string, number>;
    bySource: Record<string, number>;
    mfaEnabled: number;
    ssoLinked: number;
  };
  apiKeys: { total: number; scoped: number; team: number; serviceAccount: number; expiringSoon: number; expired: number; unused30d: number; ipRestricted: number };
  /** `sso` and `mfa` overlap (an SSO sign-in can carry MFA); `weak` has neither. */
  sessions: { active: number; sso: number; mfa: number; weak: number; people: number };
  teams: { total: number; scim: number; empty: number };
  audit: { total: number; days: Array<{ day: string; count: number }> };
}

export const settingsApi = {
  ssoProviders: () => http.get<{ providers: SsoProvider[]; presets: SsoPresetInfo[]; redirectUri: string }>('/sso/providers'),
  createSsoProvider: (body: SsoProviderInput) => http.post<SsoProvider>('/sso/providers', body),
  updateSsoProvider: (id: string, body: Partial<SsoProviderInput>) => http.patch<SsoProvider>(`/sso/providers/${id}`, body),
  deleteSsoProvider: (id: string) => http.del(`/sso/providers/${id}`),
  testIssuer: (issuer: string) => http.post<SsoTestResult>('/sso/test', { issuer }),
  testSsoProvider: (id: string) => http.post<SsoTestResult>(`/sso/providers/${id}/test`),
  ssoIdentities: (id: string) => http.get<SsoIdentity[]>(`/sso/providers/${id}/identities`),

  scimTokens: () => http.get<ScimToken[]>('/scim/tokens'),
  createScimToken: (name: string) => http.post<ScimToken & { token: string }>('/scim/tokens', { name }),
  deleteScimToken: (id: string) => http.del(`/scim/tokens/${id}`),
  scimSettings: () => http.get<ScimView>('/scim/settings'),
  saveScimSettings: (body: ScimView['settings']) => http.put<ScimView>('/scim/settings', body),

  policy: () => http.get<PolicyView>('/security-policy'),
  savePolicy: (body: Partial<SecurityPolicy>) => http.put<PolicyView>('/security-policy', body),
  revokeAllSessions: () => http.post<{ revoked: number }>('/security-policy/revoke-sessions'),

  auditStreams: () => http.get<AuditStream[]>('/audit/streams'),
  createAuditStream: (body: AuditStreamInput) => http.post<AuditStream>('/audit/streams', body),
  updateAuditStream: (id: string, body: AuditStreamPatch) => http.patch<AuditStream>(`/audit/streams/${id}`, body),
  deleteAuditStream: (id: string) => http.del(`/audit/streams/${id}`),
  testAuditStream: (id: string) => http.post<{ ok: boolean; ms: number; error?: string }>(`/audit/streams/${id}/test`),
  auditSettings: () => http.get<AuditSettingsView>('/audit/settings'),
  saveAuditSettings: (retentionDays: number) => http.put<AuditSettingsView>('/audit/settings', { retentionDays }),

  accessReview: () => http.get<AccessReview>('/access-review'),
};

export const useSsoProviders = () => useQuery({ queryKey: ['sso-providers'], queryFn: settingsApi.ssoProviders });
export const useScimTokens = () => useQuery({ queryKey: ['scim', 'tokens'], queryFn: settingsApi.scimTokens });
export const useScimSettings = () => useQuery({ queryKey: ['scim', 'settings'], queryFn: settingsApi.scimSettings });
export const useSecurityPolicy = () => useQuery({ queryKey: ['security-policy'], queryFn: settingsApi.policy });
export const useAuditStreams = () => useQuery({ queryKey: ['audit-streams'], queryFn: settingsApi.auditStreams, refetchInterval: 30_000 });
export const useAuditSettings = () => useQuery({ queryKey: ['audit-settings'], queryFn: settingsApi.auditSettings });
export const useAccessReview = () => useQuery({ queryKey: ['access-review'], queryFn: settingsApi.accessReview });
