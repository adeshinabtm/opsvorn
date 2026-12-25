// Client for members, teams, roles and permissions, service accounts and API keys.
import { useQuery } from '@tanstack/react-query';
import type { GroupMapping, PermissionDef, PermissionGroup, TeamResourceType } from '@shared/platform';
import { http } from '../../lib/api';
import type { Role } from '../../lib/types';
import type { TeamRef, UserKind, UserSource } from '../auth/api';

export type { GroupMapping };

export interface Member {
  id: string;
  email: string;
  name: string;
  role: Role;
  timezone: string;
  createdAt: string;
  kind: UserKind;
  source: UserSource;
  customRoleId: string | null;
  deactivatedAt: string | null;
  description: string | null;
  customRoleName: string | null;
  teams: TeamRef[];
  /** Only for people who can manage members. */
  mfaEnabled?: boolean;
  lastLoginAt?: string | null;
  hasPassword?: boolean;
}

export interface MemberInput {
  name: string;
  email: string;
  role: Role;
  customRoleId?: string | null;
  timezone?: string;
  password?: string;
  /** Emails a link to choose a password. */
  invite?: boolean;
  description?: string;
  teamIds?: string[];
}

/** A link that lets someone choose a password, or the sign-in page when they use single sign-on. */
export interface AccessLink {
  url: string;
  expiresAt: string | null;
  emailed: boolean;
  /** Why it wasn't emailed. */
  error?: string;
}

export interface OnCallRefs {
  schedules: Array<{ id: string; name: string }>;
  escalationPolicies: Array<{ id: string; name: string }>;
}

export interface ApiKeyEx {
  id: string;
  name: string;
  prefix: string;
  role: Role;
  /** Null means every permission of `role`. */
  scopes: string[] | null;
  userId: string;
  teamId: string | null;
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  expiresAt: string | null;
  ipAllowlist: string[];
  rotatedAt: string | null;
  /** While set, the token from before the last rotation still works. */
  previousExpiresAt: string | null;
  userName: string | null;
  userKind: UserKind | null;
  teamName: string | null;
  createdByName: string | null;
}

export interface ApiKeyInput {
  name: string;
  role: Role;
  scopes?: string[] | null;
  teamId?: string | null;
  userId?: string;
  expiresInDays?: number;
  expiresAt?: string | null;
  ipAllowlist?: string[];
}

export interface PermissionCatalog {
  permissions: PermissionDef[];
  groups: PermissionGroup[];
  builtIn: Record<Role, string[]>;
  mine: string[];
}

export interface RoleInfo {
  id: string;
  name: string;
  description: string | null;
  builtIn: boolean;
  permissions: string[];
  memberCount: number;
  /** Access level used where the server still checks built-in roles. */
  baseRole: Role | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ServiceAccount {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
  customRoleId: string | null;
  deactivatedAt: string | null;
  description: string | null;
  customRoleName: string | null;
  keyCount: number;
  lastUsedAt: string | null;
  nextKeyExpiry: string | null;
  teams: Array<{ id: string; name: string; color: string }>;
}

export interface ServiceAccountInput {
  name: string;
  description?: string;
  role: Role;
  customRoleId?: string | null;
  teamIds?: string[];
}

export interface Team {
  id: string;
  handle: string;
  name: string;
  description: string | null;
  color: string;
  externalId: string | null;
  source: 'local' | 'scim' | string;
  createdAt: string;
  updatedAt: string;
  memberCount: number;
  members: Array<{ id: string; name: string; role: 'admin' | 'member' }>;
  resourceCount: number;
  apiKeyCount: number;
  myRole: 'admin' | 'member' | null;
}

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  kind: UserKind;
  userRole: Role;
  deactivatedAt: string | null;
  role: 'admin' | 'member';
  source: string;
  joinedAt: string;
}

export interface TeamResource {
  type: TeamResourceType;
  id: string;
  name: string;
  /** Assigned explicitly, or matched by a `team:<handle>` tag. */
  via: 'assigned' | 'tag';
}

export interface TeamDetail extends Omit<Team, 'members' | 'memberCount' | 'resourceCount'> {
  members: TeamMember[];
  resources: TeamResource[];
  canManage: boolean;
}

export interface TeamInput {
  name: string;
  handle?: string;
  description?: string;
  color?: string;
  members?: Array<{ userId: string; role: 'admin' | 'member' }>;
}

export interface AssignableResource {
  id: string;
  name: string;
  team: { id: string; name: string } | null;
  mine: boolean;
}

export const usersApi = {
  directory: () => http.get<Member[]>('/users/directory'),
  createMember: (body: MemberInput) => http.post<{ user: Member; invite?: AccessLink }>('/users', body),
  sendPasswordLink: (id: string) => http.post<AccessLink>(`/users/${id}/password-link`),
  updateMember: (id: string, body: Partial<Omit<MemberInput, 'email' | 'teamIds'>>) => http.patch<Member>(`/users/${id}`, body),
  deactivate: (id: string) => http.post<Member>(`/users/${id}/deactivate`),
  reactivate: (id: string) => http.post<Member>(`/users/${id}/reactivate`),
  references: (id: string) => http.get<OnCallRefs>(`/users/${id}/references`),
  removeMember: (id: string) => http.del(`/users/${id}`),
  revokeSessions: (id: string) => http.del<{ revoked: number }>(`/users/${id}/sessions`),
  resetMfa: (id: string) => http.del(`/users/${id}/mfa`),

  apiKeys: (q: { userId?: string; teamId?: string } = {}) => http.get<ApiKeyEx[]>('/api-keys', q),
  createApiKey: (body: ApiKeyInput) => http.post<{ apiKey: ApiKeyEx; token: string }>('/api-keys', body),
  updateApiKey: (id: string, body: Partial<Pick<ApiKeyInput, 'name' | 'role' | 'scopes' | 'expiresAt' | 'ipAllowlist'>>) => http.patch<ApiKeyEx>(`/api-keys/${id}`, body),
  rotateApiKey: (id: string, graceMinutes: number) => http.post<{ apiKey: ApiKeyEx; token: string }>(`/api-keys/${id}/rotate`, { graceMinutes }),
  deleteApiKey: (id: string) => http.del(`/api-keys/${id}`),

  permissions: () => http.get<PermissionCatalog>('/permissions'),
  roles: () => http.get<RoleInfo[]>('/roles'),
  createRole: (body: { name: string; description?: string; permissions: string[] }) => http.post<RoleInfo>('/roles', body),
  updateRole: (id: string, body: { name?: string; description?: string; permissions?: string[] }) => http.patch<RoleInfo>(`/roles/${id}`, body),
  deleteRole: (id: string) => http.del(`/roles/${id}`),

  serviceAccounts: () => http.get<ServiceAccount[]>('/service-accounts'),
  createServiceAccount: (body: ServiceAccountInput) => http.post<ServiceAccount>('/service-accounts', body),
  updateServiceAccount: (id: string, body: Partial<ServiceAccountInput>) => http.patch<ServiceAccount>(`/service-accounts/${id}`, body),
  deactivateServiceAccount: (id: string) => http.post<ServiceAccount>(`/service-accounts/${id}/deactivate`),
  reactivateServiceAccount: (id: string) => http.post<ServiceAccount>(`/service-accounts/${id}/reactivate`),
  deleteServiceAccount: (id: string) => http.del(`/service-accounts/${id}`),

  teams: () => http.get<Team[]>('/teams'),
  team: (id: string) => http.get<TeamDetail>(`/teams/${id}`),
  createTeam: (body: TeamInput) => http.post<Team>('/teams', body),
  updateTeam: (id: string, body: Partial<Omit<TeamInput, 'members'>>) => http.patch<Team>(`/teams/${id}`, body),
  deleteTeam: (id: string) => http.del(`/teams/${id}`),
  setTeamMember: (teamId: string, userId: string, role: 'admin' | 'member') => http.put<unknown>(`/teams/${teamId}/members/${userId}`, { role }),
  removeTeamMember: (teamId: string, userId: string) => http.del(`/teams/${teamId}/members/${userId}`),
  assignResource: (teamId: string, type: TeamResourceType, id: string) => http.post<unknown>(`/teams/${teamId}/resources`, { type, id }),
  unassignResource: (teamId: string, type: TeamResourceType, id: string) => http.del(`/teams/${teamId}/resources/${type}/${encodeURIComponent(id)}`),
  assignable: (teamId: string, type: TeamResourceType, q?: string) => http.get<AssignableResource[]>(`/teams/${teamId}/assignable`, { type, q }),
};

export const useDirectory = () => useQuery({ queryKey: ['users', 'directory'], queryFn: usersApi.directory });
export const useAllApiKeys = (q: { userId?: string; teamId?: string } = {}) => useQuery({ queryKey: ['api-keys', q], queryFn: () => usersApi.apiKeys(q) });
export const usePermissionCatalog = () => useQuery({ queryKey: ['permissions'], queryFn: usersApi.permissions, staleTime: 5 * 60_000 });
export const useRoles = () => useQuery({ queryKey: ['roles'], queryFn: usersApi.roles });
export const useServiceAccounts = () => useQuery({ queryKey: ['service-accounts'], queryFn: usersApi.serviceAccounts });
export const useTeams = () => useQuery({ queryKey: ['teams'], queryFn: usersApi.teams });
export const useTeam = (id: string | null) => useQuery({ queryKey: ['teams', id], queryFn: () => usersApi.team(id!), enabled: Boolean(id) });
