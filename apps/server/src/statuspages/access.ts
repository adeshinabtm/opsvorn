// Who may see a status page, and whether they also see its internal components.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hasRole, resolveUser, type AuthUser } from '../auth';
import type { Ctx } from '../engine/context';
import { sha256, signToken, verifyToken } from '../lib/crypto';
import type { PublicViewer, StatusPageAccess } from '../shared/statuspages';
import { ipInList } from './cidr';
import { pageAccess, type PageRow } from './pages';

const ACCESS_TTL_S = 7 * 86400;

export interface Viewer extends PublicViewer {
  user: AuthUser | null;
  allowed: boolean;
  /** Why access was refused: the gate the public page shows. */
  denied: StatusPageAccess | null;
  /** The page does not exist for this viewer (unpublished and not signed in). */
  hidden: boolean;
}

export const accessCookieName = (pageId: string) => `opsvorn_sp_${pageId.replace(/-/g, '').slice(0, 16)}`;

interface AccessPayload {
  p: string;
  h: string;
  exp: number;
}

const hashPrint = (hash: string | null) => sha256(hash ?? 'none').slice(0, 16);

/** Remembers a correct page password for a week; changing the password invalidates it. */
export function issueAccessCookie(ctx: Ctx, reply: FastifyReply, page: Pick<PageRow, 'id' | 'accessPasswordHash'>): void {
  const token = signToken({ p: page.id, h: hashPrint(page.accessPasswordHash), exp: Math.floor(Date.now() / 1000) + ACCESS_TTL_S }, ctx.secret);
  reply.setCookie(accessCookieName(page.id), token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: ctx.config.baseUrl.startsWith('https://'),
    maxAge: ACCESS_TTL_S,
  });
}

function hasAccessCookie(ctx: Ctx, req: FastifyRequest, page: Pick<PageRow, 'id' | 'accessPasswordHash'>): boolean {
  const raw = req.cookies?.[accessCookieName(page.id)];
  if (!raw) return false;
  const payload = verifyToken<AccessPayload>(raw, ctx.secret);
  return Boolean(payload && payload.p === page.id && payload.h === hashPrint(page.accessPasswordHash));
}

async function currentUser(ctx: Ctx, req: FastifyRequest): Promise<AuthUser | null> {
  if (req.user) return req.user;
  try {
    return await resolveUser(ctx, req);
  } catch {
    return null;
  }
}

/** `?audience=public` lets signed-in people preview the page as the public sees it. */
const wantsPublic = (req: FastifyRequest) => (req.query as Record<string, unknown> | undefined)?.audience === 'public';

export async function resolveViewer(ctx: Ctx, req: FastifyRequest, page: PageRow): Promise<Viewer> {
  const user = await currentUser(ctx, req);
  const signedIn = hasRole(user, 'viewer');
  const access = pageAccess(page);
  const base = { user, signedIn, canEdit: hasRole(user, 'admin'), pageId: signedIn ? page.id : null };
  if (!page.published && !signedIn) return { ...base, internal: false, allowed: false, denied: null, hidden: true };
  let allowed = signedIn;
  let internalAudience = signedIn;
  if (access === 'public') allowed = true;
  else if (access === 'password') allowed = signedIn || hasAccessCookie(ctx, req, page);
  else if (access === 'ip') {
    const listed = ipInList(req.ip, page.ipAllowlist);
    allowed = signedIn || listed;
    internalAudience = allowed;
  }
  return {
    ...base,
    internal: allowed && internalAudience && !wantsPublic(req),
    allowed,
    denied: allowed ? null : access,
    hidden: false,
  };
}

/** Sends the refusal for a gated page; returns true when the request was answered. */
export function denyIfNeeded(reply: FastifyReply, page: PageRow, viewer: Viewer): boolean {
  if (viewer.hidden) {
    void reply.code(404).send({ error: 'Status page not found' });
    return true;
  }
  if (viewer.allowed) return false;
  const access = viewer.denied ?? 'public';
  const code = access === 'ip' ? 403 : 401;
  const error =
    access === 'password' ? 'This status page is password protected' : access === 'sso' ? 'Sign in to view this status page' : 'This status page is not available from your network';
  void reply.code(code).header('cache-control', 'no-store').send({ error, access, title: page.title, slug: page.slug });
  return true;
}
