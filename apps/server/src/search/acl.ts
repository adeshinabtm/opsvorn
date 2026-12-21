// Permission checks shared by the index and the direct provider queries.
import { ROLE_RANK, type Role } from '../shared/types';
import type { IndexDoc, SearchUser } from './types';

export const isAdmin = (u: Pick<SearchUser, 'role'>) => (ROLE_RANK[u.role] ?? 0) >= ROLE_RANK.admin;

export const roleAtLeast = (u: Pick<SearchUser, 'role'>, min: Role | undefined) => !min || (ROLE_RANK[u.role] ?? 0) >= ROLE_RANK[min];

/**
 * Documents with an `acl` are visible to its users and members of its teams. Admins also see every
 * team-shared document, but never one shared with users only (someone's private saved view).
 */
export function aclAllows(doc: Pick<IndexDoc, 'acl'>, user: SearchUser, teams: Iterable<string>): boolean {
  const acl = doc.acl;
  if (!acl) return true;
  if (acl.users?.includes(user.id)) return true;
  if (acl.teams?.length) {
    if (isAdmin(user)) return true;
    const mine = teams instanceof Set ? (teams as Set<string>) : new Set(teams);
    return acl.teams.some((t) => mine.has(t));
  }
  return false;
}
