import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ROLE_RANK } from '@shared/types';
import { api } from './api';
import type { AuthUser, Role } from './types';

export const SESSION_KEY = ['auth'] as const;

export function useSession() {
  return useQuery({ queryKey: SESSION_KEY, queryFn: api.status, staleTime: 5 * 60_000, retry: 1 });
}

export const UserContext = createContext<AuthUser | null>(null);

/** The signed-in user. Only valid inside the authenticated app shell. */
export function useUser(): AuthUser {
  const user = useContext(UserContext);
  if (!user) throw new Error('useUser() used outside of an authenticated route');
  return user;
}

export function hasRole(user: Pick<AuthUser, 'role'> | null | undefined, role: Role): boolean {
  return Boolean(user && ROLE_RANK[user.role] >= ROLE_RANK[role]);
}

/** Whether the current user has at least `role`. */
export function useCan(role: Role): boolean {
  return hasRole(useContext(UserContext), role);
}

/** The workspace runs on opsvorn.com, so nobody in it can change the server's settings. */
export const useHosted = () => Boolean(useSession().data?.hosted);

export const ROLES: Role[] = ['viewer', 'responder', 'admin', 'owner'];

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  viewer: 'Read-only access to monitors, alerts and schedules',
  responder: 'Manage monitors, acknowledge and resolve alerts, run incidents',
  admin: 'Configure services, policies, schedules, channels and users',
  owner: 'Full access including managing other owners',
};
