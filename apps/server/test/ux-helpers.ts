// Shared harness for the ux (search and navigation) tests: an in-memory Opsvorn and a few accounts.
import { sql } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import { query } from '../src/search/db';
import { invalidatePersonal } from '../src/search/store';
import { hasPlatformTeams, normalizeHandle } from '../src/search/teams';

export type Json = Record<string, any>;
export type Role = 'owner' | 'admin' | 'responder' | 'viewer';

export interface Account {
  id: string;
  email: string;
  password: string;
  cookie: string;
  role: Role;
}

export interface CallOptions {
  body?: unknown;
  as?: Account;
  headers?: Record<string, string>;
}

export type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export interface Harness {
  opsvorn: Opsvorn;
  owner: Account;
  call(method: string, url: string, opts?: CallOptions): Promise<LightMyRequestResponse>;
  ok<T = Json>(method: string, url: string, opts?: CallOptions): Promise<T>;
  status(method: string, url: string, opts?: CallOptions): Promise<number>;
  addUser(name: string, role: Exclude<Role, 'owner'>): Promise<Account>;
  /** Whether team membership comes from the organization's `teams` tables rather than search preferences. */
  teamsManaged(): Promise<boolean>;
  /** Puts someone in exactly these teams, wherever membership lives; returns the normalized handles. */
  setTeams(who: Account, handles: string[]): Promise<string[]>;
}

export async function boot(): Promise<Harness> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const call = (method: string, url: string, opts: CallOptions = {}) =>
    opsvorn.app.inject({
      method: method as 'GET',
      url: url.startsWith('/api/') || !url.startsWith('/') || url.startsWith('/opensearch') ? url : `/api/v1${url}`,
      payload: opts.body as string | undefined,
      headers: { ...(opts.as ? { cookie: opts.as.cookie } : {}), ...opts.headers },
    });
  const ok = async <T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> => {
    const res = await call(method, url, opts);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as T;
  };
  const status = async (method: string, url: string, opts: CallOptions = {}) => (await call(method, url, opts)).statusCode;
  const setup = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const owner: Account = { id: setup.json().user.id, email: 'owner@example.com', password: 'owner-password', cookie: cookieOf(setup), role: 'owner' };
  const addUser = async (name: string, role: Exclude<Role, 'owner'>): Promise<Account> => {
    const email = `${name.toLowerCase()}@example.com`;
    const password = `${name.toLowerCase()}-password`;
    const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
    const res = await call('POST', '/auth/login', { body: { email, password } });
    if (res.statusCode !== 200) throw new Error(`login failed for ${email}: ${res.statusCode}`);
    return { id: user.id, email, password, cookie: cookieOf(res), role };
  };
  const teamsManaged = () => hasPlatformTeams(opsvorn.ctx);
  const setTeams = async (who: Account, handles: string[]): Promise<string[]> => {
    if (!(await teamsManaged())) return (await ok<{ teams: string[] }>('PUT', '/search/prefs', { as: who, body: { teams: handles } })).teams;
    const wanted = [...new Set(handles.map(normalizeHandle).filter((t): t is string => Boolean(t)))];
    await query(opsvorn.ctx, sql`delete from team_members where user_id = ${who.id}`);
    for (const handle of wanted) {
      await query(opsvorn.ctx, sql`insert into teams (handle, name) values (${handle}, ${handle}) on conflict (handle) do nothing`);
      await query(opsvorn.ctx, sql`insert into team_members (team_id, user_id) select id, ${who.id} from teams where handle = ${handle} on conflict do nothing`);
    }
    invalidatePersonal(opsvorn.ctx, who.id);
    return wanted;
  };
  return { opsvorn, owner, call, ok, status, addUser, teamsManaged, setTeams };
}

/** Every hit of a search response (jump hits first, then the groups). */
export function allHits(r: Json): Json[] {
  return [...(r.jump ?? []), ...(r.groups ?? []).flatMap((g: Json) => g.hits)];
}

export const titles = (r: Json, type?: string) => allHits(r).filter((h) => !type || h.type === type).map((h) => h.title as string);
