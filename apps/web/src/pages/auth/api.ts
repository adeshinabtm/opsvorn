// Client for sign-in (password, SSO, two-factor), the signed-in member's 2FA and sessions, and
// permission checks. Extends the older types in lib/types.ts with the fields the server now sends.
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { rolePermissions } from '@shared/platform';
import { http, request } from '../../lib/api';
import { useUser } from '../../lib/auth';
import type { AuthStatus, AuthUser, Role } from '../../lib/types';

export interface SsoButton {
  id: string;
  name: string;
  preset: string;
}

export interface AuthStatusEx extends AuthStatus {
  sso?: SsoButton[];
  /** False when the organization signs in with SSO only (break-glass owners still can). */
  passwordLogin?: boolean;
  /** Whether the workspace can email links to choose a password. */
  passwordReset?: boolean;
  requireMfa?: boolean;
}

export type UserKind = 'human' | 'service';
export type UserSource = 'local' | 'sso' | 'scim';

export interface AuthUserEx extends AuthUser {
  permissions?: string[];
  customRoleId?: string | null;
  restricted?: boolean;
}

export interface TeamRef {
  id: string;
  name: string;
  handle?: string;
  color: string;
  role?: 'admin' | 'member';
}

export interface Me extends AuthUserEx {
  kind: UserKind;
  source: UserSource;
  hasPassword: boolean;
  customRoleName: string | null;
  mfaEnabled: boolean;
  teams: TeamRef[];
}

export type LoginResult =
  | { user: AuthUser; mfaRequired?: undefined; mfaEnrollmentRequired?: undefined }
  | { mfaRequired: true; challenge: string; user?: undefined; mfaEnrollmentRequired?: undefined }
  | { mfaEnrollmentRequired: true; challenge: string; user?: undefined; mfaRequired?: undefined };

export interface MfaEnrollment {
  secret: string;
  uri: string;
  /** QR code as an SVG path, one unit per module, quiet zone included (null if the URI is too long). */
  qr: { size: number; path: string } | null;
}

export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  pending: boolean;
  recoveryCodesLeft: number;
  recoveryGeneratedAt: string | null;
  required: boolean;
}

export interface SessionInfo {
  id: string;
  method: 'password' | 'sso' | 'setup' | string;
  providerName: string | null;
  mfa: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

export const authApi = {
  status: () => http.get<AuthStatusEx>('/auth/status'),
  login: (email: string, password: string) => http.post<LoginResult>('/auth/login', { email, password }),
  loginMfa: (body: { challenge: string; code?: string; recoveryCode?: string }) =>
    http.post<{ user: AuthUser; recoveryCodesLeft?: number }>('/auth/login/mfa', body),
  loginEnroll: (challenge: string) => http.post<MfaEnrollment>('/auth/login/mfa/enroll', { challenge }),
  loginActivate: (challenge: string, code: string) => http.post<{ user: AuthUser; recoveryCodes: string[] }>('/auth/login/mfa/activate', { challenge, code }),
  forgotPassword: (email: string) => http.post<{ ok: boolean }>('/auth/password/forgot', { email }),
  checkPasswordLink: (token: string) => http.post<{ email: string; name: string; invited: boolean }>('/auth/password/check', { token }),
  resetPassword: (token: string, password: string) => http.post<{ email: string }>('/auth/password/reset', { token, password }),
  me: () => http.get<Me>('/auth/me'),
  mfa: () => http.get<MfaStatus>('/auth/mfa'),
  enrollMfa: () => http.post<MfaEnrollment>('/auth/mfa/enroll'),
  activateMfa: (code: string) => http.post<{ recoveryCodes: string[] }>('/auth/mfa/activate', { code }),
  regenerateRecoveryCodes: (code: string) => http.post<{ recoveryCodes: string[] }>('/auth/mfa/recovery-codes', { code }),
  disableMfa: (code?: string) => request<{ ok: boolean }>('DELETE', '/auth/mfa', code ? { code } : {}),
  sessions: () => http.get<SessionInfo[]>('/auth/sessions'),
  revokeOtherSessions: () => http.del<{ revoked: number }>('/auth/sessions'),
  revokeSession: (id: string) => http.del<{ ok: boolean }>(`/auth/sessions/${id}`),
};

/** URL that starts single sign-on with a provider (a full-page navigation, not fetch). */
export const ssoStartUrl = (providerId: string, returnTo = '/') => `/api/v1/auth/sso/${providerId}/start?returnTo=${encodeURIComponent(returnTo)}`;

export const useMe = () => useQuery({ queryKey: ['auth-me'], queryFn: authApi.me });
export const useMfaStatus = () => useQuery({ queryKey: ['auth-mfa'], queryFn: authApi.mfa });
export const useMySessions = () => useQuery({ queryKey: ['auth-sessions'], queryFn: authApi.sessions, refetchInterval: 60_000 });

/** The signed-in principal's effective permissions (custom roles and scoped keys included). */
export function usePermissions(): ReadonlySet<string> {
  const user = useUser() as AuthUserEx;
  return useMemo(() => new Set(user.permissions ?? rolePermissions(user.role as Role)), [user]);
}

export function useHasPermission(permission: string): boolean {
  return usePermissions().has(permission);
}

/** Readable "Chrome on macOS" from a user agent string. */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return 'Unknown device';
  const browser = /HeadlessChrome/.test(ua)
    ? 'Headless Chrome'
    : /Edg\//.test(ua)
      ? 'Edge'
      : /OPR\//.test(ua)
        ? 'Opera'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : /curl\//i.test(ua)
                ? 'curl'
                : 'Browser';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${browser} on ${os}` : browser;
}
