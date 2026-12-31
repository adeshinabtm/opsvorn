/**
 * Platform demo data: Acme rolled out teams, single sign-on and SCIM two weeks ago.
 *
 *   Teams      Platform, Payments, Checkout and Search own the core services, schedules, escalation
 *              policies, monitors and SLOs (`team:<handle>` tags on observability monitors and
 *              dashboards add more); Support AI was pushed by the identity provider as a SCIM group.
 *   SSO        "Acme SSO", a small OpenID Connect provider started here on 127.0.0.1. It shows a
 *              person picker instead of a password form: Gladys West gets an account on her first
 *              sign-in, Hedy Lamarr (a contractor domain) is turned away.
 *   SCIM       three people and a group provisioned by the identity provider; one was offboarded.
 *   Access     two custom roles; three service accounts with scoped, expiring, IP-restricted keys.
 *   2FA        Mary Jackson signs in with a password and an authenticator code (secret below).
 *   Audit      two weeks of sign-ins, a password-guessing burst, Terraform applies, a key rotation
 *              and an export; a webhook stream to a local SIEM receiver and a paused syslog stream.
 *
 * Everything happened through the real API (rewritten to its time and author afterwards), except
 * the sign-in history, sessions and the authenticator, which are written directly.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, inArray, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { TOTP_PURPOSE } from '../src/api/auth';
import { rows, type Deps } from '../src/api/helpers';
import { seal } from '../src/auth/seal';
import { hashRecoveryCode } from '../src/auth/totp';
import {
  apiKeys,
  auditLog,
  auditStreams,
  customRoles,
  dashboards,
  escalationPolicies,
  monitors,
  schedules,
  scimTokens,
  services,
  sessions,
  slos,
  ssoIdentities,
  ssoProviders,
  statusPages,
  teamMembers,
  teamResources,
  teams,
  userMfa,
  users,
} from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { callbackUrl, signInWithProfile, type SsoProviderRow } from '../src/platform/oidc';
import { scimRoutes } from '../src/platform/scim';
import { rolePermissions } from '../src/shared/platform';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

type Json = Record<string, unknown>;

/** What the seed needs from `pnpm demo` (the platform dev server provides the same). */
export type PlatformKit = Pick<DemoKit, 'ctx' | 'api' | 'baseUrl' | 'log'> & { story: Pick<DemoKit['story'], 'people' | 'services'> };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const PROVIDER = 'Acme SSO';
const CLIENT_ID = 'opsvorn-demo';
const CLIENT_SECRET = 'acme-sso-demo-client-secret';
const KID = 'acme-sso-1';
/** Mary Jackson's authenticator secret (base32), printed in the banner so anyone can add it to an app. */
export const MARY_TOTP_SECRET = 'OPSVORNDEMOMARYJACKSONTOTPSECRET22';
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  firefoxWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  chromeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  python: 'python-requests/2.32.3',
  terraform: 'Terraform/1.9.8 terraform-provider-opsvorn/0.6.1',
  scim: 'AcmeSSO-SCIM/2.3',
};

/** Someone in the audit trail: where they usually sign in from. */
interface Person {
  id: string;
  name: string;
  email: string;
  ip: string;
  ua: string;
}

interface IdpPerson {
  sub: string;
  name: string;
  given: string;
  family: string;
  email: string;
  groups: string[];
  note: string;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ------------------------------------------------------------------ the demo identity provider

const AVATAR_COLORS = ['#7c3aed', '#0891b2', '#059669', '#d97706', '#db2777', '#2563eb', '#64748b'];

function pickerPage(params: URLSearchParams, people: IdpPerson[]): string {
  const hint = (params.get('login_hint') ?? '').toLowerCase();
  const hidden = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'login_hint']
    .filter((k) => params.has(k))
    .map((k) => `<input type="hidden" name="${k}" value="${esc(params.get(k)!)}">`)
    .join('');
  const items = people
    .map((p, i) => {
      const initials = `${p.given[0] ?? ''}${p.family[0] ?? ''}`.toUpperCase();
      const groups = p.groups.map((g) => `<span class="group">${esc(g)}</span>`).join('');
      const suggested = hint && hint === p.email.toLowerCase();
      return `<li><button type="submit" name="person" value="${esc(p.sub)}" class="person${suggested ? ' suggested' : ''}">
<span class="avatar" style="background:${AVATAR_COLORS[i % AVATAR_COLORS.length]}">${esc(initials)}</span>
<span class="who"><span class="name">${esc(p.name)}${suggested ? '<span class="badge">Suggested</span>' : ''}</span><span class="email">${esc(p.email)}</span>
<span class="groups">${groups}</span><span class="note">${esc(p.note)}</span></span></button></li>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Acme SSO · Sign in</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#eef0f4;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111827;padding:32px 16px}
.card{width:100%;max-width:480px;background:#fff;border-radius:14px;box-shadow:0 1px 2px rgba(16,24,40,.06),0 12px 32px rgba(16,24,40,.10);padding:28px 28px 20px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px;letter-spacing:.2px}
.logo{width:30px;height:30px;border-radius:8px;background:linear-gradient(135deg,#1d4ed8,#7c3aed);color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px}
h1{font-size:20px;margin:22px 0 2px}
.lead{margin:0 0 18px;color:#6b7280}
ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.person{width:100%;display:flex;gap:12px;align-items:flex-start;text-align:left;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;cursor:pointer;font:inherit;color:inherit}
.person:hover,.person:focus-visible{background:#f8fafc;border-color:#a5b4fc;outline:none}
.person.suggested{border-color:#6366f1;box-shadow:0 0 0 3px rgba(99,102,241,.15)}
.avatar{flex:none;width:36px;height:36px;border-radius:50%;color:#fff;font-weight:600;font-size:13px;display:flex;align-items:center;justify-content:center}
.who{display:flex;flex-direction:column;min-width:0}
.name{font-weight:600;display:flex;align-items:center;gap:6px}
.badge{font-size:11px;font-weight:600;color:#4338ca;background:#eef2ff;border-radius:999px;padding:0 7px}
.email{color:#4b5563;font-size:13px}
.groups{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.group{font-size:11px;color:#374151;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:999px;padding:0 7px}
.note{color:#6b7280;font-size:12px;margin-top:4px}
.foot{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:18px;padding-top:14px;border-top:1px solid #f1f5f9;color:#6b7280;font-size:12px}
.cancel{flex:none;background:none;border:1px solid #d1d5db;border-radius:8px;padding:6px 14px;font:inherit;font-size:13px;color:#374151;cursor:pointer}
.cancel:hover{background:#f9fafb}
code{font-size:12px}
</style></head>
<body><main class="card">
<div class="brand"><span class="logo">A</span>Acme SSO</div>
<h1>Choose an account</h1>
<p class="lead">to continue to <b>Opsvorn</b></p>
<form method="post" action="/oidc/authorize">${hidden}
<ul>
${items}
</ul>
<div class="foot"><span>Demo identity provider for local testing. No password: every sign-in counts as multi-factor.</span><button type="submit" name="cancel" value="1" class="cancel">Cancel</button></div>
</form>
</main></body></html>`;
}

function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme SSO</title></head>
<body style="font:14px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#eef0f4;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<main style="background:#fff;border-radius:14px;padding:28px;max-width:440px;box-shadow:0 12px 32px rgba(16,24,40,.1)"><h1 style="font-size:18px;margin:0 0 8px">Acme SSO cannot continue</h1><p style="margin:0;color:#4b5563">${esc(message)}</p></main>
</body></html>`;
}

interface DemoIdp {
  issuer: string;
  server: http.Server;
}

/** A minimal OpenID Connect provider (discovery, JWKS, authorization code with PKCE, RS256 ID tokens). */
async function startIdp(redirectUri: string, people: IdpPerson[]): Promise<DemoIdp> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Json), kid: KID, use: 'sig', alg: 'RS256' };
  const grants = new Map<string, { person: IdpPerson; nonce: string; challenge: string; redirectUri: string; exp: number }>();
  let issuer = '';

  const signJwt = (payload: Json) => {
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
    const body = b64url(JSON.stringify(payload));
    return `${head}.${body}.${b64url(crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey))}`;
  };
  const send = (res: http.ServerResponse, status: number, type: string, body: string) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };
  const json = (res: http.ServerResponse, status: number, body: unknown) => send(res, status, 'application/json', JSON.stringify(body));
  const html = (res: http.ServerResponse, status: number, body: string) => send(res, status, 'text/html; charset=utf-8', body);
  const problemWith = (params: URLSearchParams) => {
    if (params.get('client_id') !== CLIENT_ID) return `Unknown client "${params.get('client_id') ?? ''}". This demo provider only knows Opsvorn (${CLIENT_ID}).`;
    if (params.get('redirect_uri') !== redirectUri) return `The redirect URI must be ${redirectUri}.`;
    if (params.get('response_type') !== 'code') return 'Only the authorization code flow is supported.';
    if (!params.get('code_challenge') || params.get('code_challenge_method') !== 'S256') return 'PKCE with S256 is required.';
    return null;
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/oidc/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        scopes_supported: ['openid', 'email', 'profile', 'groups'],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'given_name', 'family_name', 'groups', 'amr'],
      });
    }
    if (req.method === 'GET' && url.pathname === '/oidc/jwks') return json(res, 200, { keys: [jwk] });
    if (url.pathname === '/oidc/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      const params = req.method === 'POST' ? new URLSearchParams(await readBody(req)) : url.searchParams;
      const problem = problemWith(params);
      if (problem) return html(res, 400, errorPage(problem));
      if (req.method === 'GET') return html(res, 200, pickerPage(params, people));
      const back = new URL(params.get('redirect_uri')!);
      if (params.get('cancel')) {
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', 'the sign-in was cancelled');
      } else {
        const person = people.find((p) => p.sub === params.get('person'));
        if (!person) return html(res, 400, errorPage('Pick a person to sign in as.'));
        const code = b64url(crypto.randomBytes(24));
        grants.set(code, { person, nonce: params.get('nonce') ?? '', challenge: params.get('code_challenge')!, redirectUri: params.get('redirect_uri')!, exp: Date.now() + 2 * MIN });
        back.searchParams.set('code', code);
      }
      const state = params.get('state');
      if (state) back.searchParams.set('state', state);
      res.writeHead(302, { location: back.toString(), 'cache-control': 'no-store' });
      return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/oidc/token') {
      const form = new URLSearchParams(await readBody(req));
      let clientId = form.get('client_id');
      let secret = form.get('client_secret');
      const basic = /^basic\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (basic) {
        const raw = Buffer.from(basic, 'base64').toString('utf8');
        const colon = raw.indexOf(':');
        try {
          clientId = decodeURIComponent(raw.slice(0, colon));
          secret = decodeURIComponent(raw.slice(colon + 1));
        } catch {
          clientId = null;
        }
      }
      if (clientId !== CLIENT_ID || secret !== CLIENT_SECRET) return json(res, 401, { error: 'invalid_client', error_description: 'Unknown client or wrong client secret' });
      if (form.get('grant_type') !== 'authorization_code') return json(res, 400, { error: 'unsupported_grant_type' });
      const code = form.get('code') ?? '';
      const grant = grants.get(code);
      grants.delete(code);
      if (!grant || grant.exp < Date.now()) return json(res, 400, { error: 'invalid_grant', error_description: 'The code is unknown, used or expired' });
      if (form.get('redirect_uri') !== grant.redirectUri) return json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri does not match the authorization request' });
      if (b64url(crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest()) !== grant.challenge) {
        return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      const iat = Math.floor(Date.now() / 1000);
      const p = grant.person;
      const idToken = signJwt({
        iss: issuer,
        sub: p.sub,
        aud: CLIENT_ID,
        iat,
        exp: iat + 300,
        auth_time: iat,
        nonce: grant.nonce,
        email: p.email,
        email_verified: true,
        name: p.name,
        given_name: p.given,
        family_name: p.family,
        groups: p.groups,
        amr: ['pwd', 'mfa'],
      });
      return json(res, 200, { access_token: b64url(crypto.randomBytes(24)), token_type: 'Bearer', expires_in: 300, scope: 'openid email profile groups', id_token: idToken });
    }
    return json(res, 404, { error: 'not_found' });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
      else res.end();
    });
  });
  const port = await listen(server);
  issuer = `http://127.0.0.1:${port}/oidc`;
  return { issuer, server };
}

/** Receives the audit webhook stream (a stand-in for a SIEM) and answers 204. */
async function startReceiver(): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(204).end());
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/opsvorn/audit`, server };
}

/** The SCIM API on its own Fastify instance (the demo seeds before Opsvorn listens). */
async function scimClient(ctx: Ctx, token: string) {
  const app = Fastify({ logger: false });
  await app.register(async (scope) => scimRoutes(scope, { ctx } as unknown as Deps), { prefix: '/scim/v2' });
  await app.ready();
  const call = async (method: 'POST' | 'PATCH', url: string, doc: Json): Promise<Json> => {
    const res = await app.inject({
      method,
      url: `/scim/v2${url}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json', 'user-agent': UA.scim },
      remoteAddress: '198.51.100.77',
      payload: JSON.stringify(doc),
    });
    if (res.statusCode >= 400) throw new Error(`SCIM ${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as Json;
  };
  return { call, close: () => app.close() };
}

// ------------------------------------------------------------------ seed

export const seed: DemoSeed = (kit) => seedPlatform(kit, { password: 'opsvorn-demo' });

export async function seedPlatform(kit: PlatformKit, opts: { password: string }): Promise<DemoPillar> {
  const servers: http.Server[] = [];
  const stop = async () => {
    await Promise.all(servers.splice(0).map(closeServer));
  };
  try {
    return await seedAll(kit, opts, servers, stop);
  } catch (err) {
    await stop();
    throw err;
  }
}

async function seedAll(kit: PlatformKit, opts: { password: string }, servers: http.Server[], stop: () => Promise<void>): Promise<DemoPillar> {
  const { ctx, api, story } = kit;
  const db = ctx.db;
  const now = Date.now();
  const today = now - (now % DAY);
  /** `daysAgo` days before today, at hh:mm UTC. */
  const at = (daysAgo: number, h: number, m = 0) => today - daysAgo * DAY + h * HOUR + m * MIN;
  const rand = mulberry32(1815);
  const jitter = (minutes: number) => Math.round((rand() * 2 - 1) * minutes * MIN);
  const iso = (ms: number) => new Date(ms).toISOString();

  // ---------------------------------------------------------------- people
  const core = await db.select().from(users).where(inArray(users.id, Object.values(story.people).map((p) => p.id)));
  const person = (key: keyof PlatformKit['story']['people'], ip: string, ua: string): Person => {
    const u = core.find((c) => c.id === story.people[key].id);
    if (!u) throw new Error(`the demo user "${key}" is missing`);
    return { id: u.id, name: u.name, email: u.email, ip, ua };
  };
  const ada = person('ada', '192.0.2.55', UA.chromeMac);
  const grace = person('grace', '203.0.113.10', UA.chromeMac);
  const alan = person('alan', '198.51.100.24', UA.firefoxLinux);
  const katherine = person('katherine', '203.0.113.42', UA.edgeWin);
  const known: Person[] = [ada, grace, alan, katherine];

  const subOf = (email: string) => `00u${crypto.createHash('sha256').update(email).digest('hex').slice(0, 17)}`;
  const idpPerson = (name: string, email: string, groups: string[], note: string): IdpPerson => {
    const [given = name, ...rest] = name.split(' ');
    return { sub: subOf(email), name, given, family: rest.join(' '), email, groups, note };
  };
  const christineIdp = idpPerson('Christine Darden', 'christine@example.com', ['storefront-eng', 'search-eng'], 'Joined through single sign-on 12 days ago');
  const idpPeople: IdpPerson[] = [
    idpPerson(ada.name, ada.email, ['opsvorn-admins', 'sre'], 'Owner and break-glass account'),
    idpPerson(grace.name, grace.email, ['opsvorn-admins', 'sre'], 'Admin who runs the access review'),
    idpPerson(alan.name, alan.email, ['storefront-eng', 'search-eng'], 'Leads Checkout and Search'),
    idpPerson(katherine.name, katherine.email, ['payments-eng', 'sre'], 'Leads Payments'),
    christineIdp,
    idpPerson('Gladys West', 'gladys@example.com', ['payments-eng'], 'New hire: her Opsvorn account is created when she first signs in'),
    idpPerson('Hedy Lamarr', 'hedy@contractor.example', ['contractors'], 'Contractor: Opsvorn only accepts example.com addresses'),
  ];
  const idpOf = (p: Person) => idpPeople.find((i) => i.email === p.email)!;

  const idp = await startIdp(callbackUrl(ctx), idpPeople);
  servers.push(idp.server);

  const lines = (recoveryCode?: string) => [
    `Identity:     "Continue with ${PROVIDER}" on ${kit.baseUrl}/login opens a demo identity provider: pick`,
    '              anyone (Gladys West gets an account on first sign-in, Hedy Lamarr is turned away)',
    '              Teams, custom roles, service accounts and keys: /users; SSO, SCIM and 2FA policy:',
    `              /settings?tab=authentication; two weeks of sign-ins and changes: ${kit.baseUrl}/audit`,
    ...(recoveryCode
      ? [`2FA:          mary@example.com / ${opts.password} with the authenticator secret ${MARY_TOTP_SECRET}`, `              (or the recovery code ${recoveryCode})`]
      : []),
  ];

  // Already seeded (a database that outlived a demo): point the provider at this run's IdP.
  const [existing] = await db.select({ id: ssoProviders.id }).from(ssoProviders).where(eq(ssoProviders.name, PROVIDER));
  if (existing) {
    await api('PATCH', `/sso/providers/${existing.id}`, { issuer: idp.issuer });
    return { lines: lines(), stop };
  }

  const receiver = await startReceiver();
  servers.push(receiver.server);

  const maxAuditId = async () => Number(rows<{ m: unknown }>(await db.execute(sql`select coalesce(max(id), 0) as m from audit_log`))[0]?.m ?? 0);
  const coreMax = await maxAuditId();

  /** Runs `fn` through the API, then moves the audit rows it wrote to `start` (and to `actor`). */
  const during = async <T>(start: number, actor: Person | null, fn: () => Promise<T>, spacingMs = 20_000): Promise<T> => {
    const before = await maxAuditId();
    const out = await fn();
    const who = actor ? sql`, user_id = ${actor.id}, ip = ${actor.ip}, user_agent = ${actor.ua}, via = 'session'` : sql``;
    await db.execute(sql`
      update audit_log a set created_at = ${iso(start)}::timestamptz + ((o.rn - 1)::float8 * ${spacingMs / 1000}::float8) * interval '1 second' ${who}
      from (select id, row_number() over (order by id) as rn from audit_log where id > ${before}) o
      where a.id = o.id`);
    return out;
  };

  // ---------------------------------------------------------------- the rollout, 15 days ago
  const ROLLOUT = at(15, 14, 2);
  const TEAM_SPACING = 35_000;
  const teamDefs: Array<{ handle: string; name: string; color: string; description: string; members: Array<[Person, 'admin' | 'member']> }> = [
    {
      handle: 'platform',
      name: 'Platform',
      color: 'violet',
      description: 'SRE and shared infrastructure: databases, caches, DNS, certificates and the public status page.',
      members: [
        [ada, 'admin'],
        [grace, 'admin'],
        [katherine, 'member'],
      ],
    },
    {
      handle: 'payments',
      name: 'Payments',
      color: 'emerald',
      description: 'The payments gateway, the Stripe integration and payouts.',
      members: [
        [katherine, 'admin'],
        [grace, 'member'],
      ],
    },
    { handle: 'checkout', name: 'Checkout', color: 'sky', description: 'Storefront, cart and checkout flows.', members: [[alan, 'admin']] },
    { handle: 'search', name: 'Search', color: 'amber', description: 'The search API, indexing and relevance.', members: [[alan, 'admin']] },
  ];
  const teamIds: Record<string, string> = {};
  const createdTeams: Array<[string, number]> = [];
  await during(
    ROLLOUT,
    ada,
    async () => {
      for (const def of teamDefs) {
        const [found] = await db.select({ id: teams.id }).from(teams).where(eq(teams.handle, def.handle));
        if (found) {
          teamIds[def.handle] = found.id;
          continue;
        }
        const team = await api<{ id: string }>('POST', '/teams', {
          name: def.name,
          handle: def.handle,
          description: def.description,
          color: def.color,
          members: def.members.map(([p, role]) => ({ userId: p.id, role })),
        });
        teamIds[def.handle] = team.id;
        createdTeams.push([team.id, ROLLOUT + createdTeams.length * TEAM_SPACING]);
        // The API adds whoever creates a team as its admin; Ada set these up for other people.
        if (!def.members.some(([p]) => p.id === ada.id)) {
          await db.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, ada.id)));
          await db.execute(
            sql`update audit_log set meta = jsonb_set(meta, '{members}', to_jsonb(${def.members.length}::int)) where action = 'create' and entity_type = 'team' and entity_id = ${team.id}`,
          );
        }
      }
    },
    TEAM_SPACING,
  );

  // Ownership: services, schedules, policies, SLOs, the status page, and the monitors and dashboards
  // without a team: tag (tagged ones belong to their team automatically).
  const untagged = (tags: string[] | null) => !(tags ?? []).some((t) => t.toLowerCase().startsWith('team:'));
  const scheduleList = await db.select({ id: schedules.id, name: schedules.name }).from(schedules);
  const policyList = await db.select({ id: escalationPolicies.id, name: escalationPolicies.name }).from(escalationPolicies);
  const sloList = await db.select({ id: slos.id, name: slos.name }).from(slos);
  const serviceList = await db.select({ id: services.id, name: services.name }).from(services);
  const monitorList = await db.select({ id: monitors.id, name: monitors.name, tags: monitors.tags }).from(monitors);
  const dashboardList = await db.select({ id: dashboards.id, title: dashboards.title, tags: dashboards.tags }).from(dashboards);
  const [statusPage] = await db.select({ id: statusPages.id }).from(statusPages).where(eq(statusPages.slug, 'acme'));
  const idOf = (list: Array<{ id: string; name: string }>, name: string) => list.find((x) => x.name === name)?.id;
  const owned: Record<string, Array<[string, string | undefined]>> = {
    platform: [
      ['service', idOf(serviceList, 'Infrastructure')],
      ['schedule', idOf(scheduleList, 'Platform primary')],
      ['escalation_policy', idOf(policyList, 'Platform default')],
      ['status_page', statusPage?.id],
    ],
    payments: [
      ['service', story.services.payments],
      ['schedule', idOf(scheduleList, 'Payments primary')],
      ['escalation_policy', idOf(policyList, 'Payments critical')],
      ['slo', idOf(sloList, 'Payments availability')],
    ],
    checkout: [
      ['service', story.services.checkout],
      ['service', idOf(serviceList, 'Storefront')],
      ['slo', idOf(sloList, 'Checkout availability')],
      ['slo', idOf(sloList, 'Storefront availability')],
    ],
    search: [['service', story.services.search]],
  };
  const monitorOwners: Array<[RegExp, string]> = [
    [/payment|stripe/i, 'payments'],
    [/search/i, 'search'],
    [/storefront|checkout|cart/i, 'checkout'],
    [/redis|cache|dns|tls|certificate|resolver|backup|database/i, 'platform'],
  ];
  for (const m of monitorList) {
    const owner = untagged(m.tags) ? monitorOwners.find(([re]) => re.test(m.name))?.[1] : undefined;
    if (owner) owned[owner]!.push(['monitor', m.id]);
  }
  for (const d of dashboardList) if (untagged(d.tags)) owned[/payment|stripe/i.test(d.title) ? 'payments' : 'platform']!.push(['dashboard', d.id]);
  await during(
    ROLLOUT + 5 * MIN,
    ada,
    async () => {
      for (const [handle, list] of Object.entries(owned)) {
        for (const [type, id] of list) if (id && teamIds[handle]) await api('POST', `/teams/${teamIds[handle]}/resources`, { type, id }).catch(() => undefined);
      }
    },
    5_000,
  );

  const commander = await during(ROLLOUT + 24 * MIN, ada, () =>
    api<{ id: string }>('POST', '/roles', {
      name: 'Incident commander',
      description: 'Responder access plus schedules, escalation policies and status page updates, for whoever runs a major incident.',
      permissions: [...new Set([...rolePermissions('responder'), 'oncall.write', 'statuspages.write'])],
    }),
  );

  const provider = await during(ROLLOUT + 31 * MIN, ada, () =>
    api<{ id: string }>('POST', '/sso/providers', {
      name: PROVIDER,
      preset: 'generic',
      enabled: true,
      issuer: idp.issuer,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      scopes: 'openid email profile groups',
      groupsClaim: 'groups',
      allowedDomains: ['example.com'],
      jitProvisioning: true,
      defaultRole: 'responder',
      groupMappings: [
        { group: 'opsvorn-admins', role: 'admin' },
        { group: 'sre', teamId: teamIds.platform },
        { group: 'payments-eng', teamId: teamIds.payments, role: 'responder' },
        { group: 'storefront-eng', teamId: teamIds.checkout, role: 'responder' },
        { group: 'search-eng', teamId: teamIds.search, role: 'responder' },
      ],
      syncRoles: false,
    }),
  );
  const [providerRow] = (await db.select().from(ssoProviders).where(eq(ssoProviders.id, provider.id))) as SsoProviderRow[];
  const ssoLink = (p: IdpPerson) => signInWithProfile(ctx, providerRow!, { subject: p.sub, email: p.email, name: p.name, groups: p.groups });
  for (const p of known) await ssoLink(idpOf(p));

  await during(ROLLOUT + 44 * MIN, ada, () => api('PUT', '/security-policy', { breakGlassUserIds: [ada.id], sessionMaxHours: 336 }));
  const scimToken = await during(ROLLOUT + 50 * MIN, ada, () => api<{ id: string; token: string }>('POST', '/scim/tokens', { name: 'Acme SSO provisioning' }));
  const jenkins = await during(
    ROLLOUT + 58 * MIN,
    ada,
    async () => {
      const account = await api<{ id: string }>('POST', '/service-accounts', {
        name: 'Legacy Jenkins',
        description: 'Deploy jobs on jenkins.acme.internal, moving to GitHub Actions.',
        role: 'responder',
      });
      const key = await api<{ apiKey: { id: string } }>('POST', '/api-keys', { name: 'jenkins-prod deploy hook', role: 'responder', userId: account.id });
      return { id: account.id, keyId: key.apiKey.id };
    },
    25_000,
  );

  // ---------------------------------------------------------------- SCIM provisioning
  const SCIM_AT = ROLLOUT + 98 * MIN;
  const scim = await scimClient(ctx, scimToken.token);
  let provisioned: { dorothy: string; annie: string; evelyn: string; supportAi: string };
  try {
    provisioned = await during(
      SCIM_AT,
      null,
      async () => {
        const user = async (given: string, family: string, email: string, externalId: string, timezone: string) =>
          String(
            (
              await scim.call('POST', '/Users', {
                schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
                userName: email,
                name: { givenName: given, familyName: family },
                emails: [{ value: email, type: 'work', primary: true }],
                externalId,
                timezone,
                active: true,
              })
            ).id,
          );
        const dorothy = await user('Dorothy', 'Vaughan', 'dorothy@example.com', '00u2dvaughan8x1', 'America/New_York');
        const annie = await user('Annie', 'Easley', 'annie@example.com', '00u2aeasley4k7', 'America/Chicago');
        const evelyn = await user('Evelyn', 'Boyd Granville', 'evelyn@example.com', '00u2egranville9q', 'America/Los_Angeles');
        const group = await scim.call('POST', '/Groups', {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
          displayName: 'Support AI',
          externalId: '00g3supportai5c',
          members: [{ value: dorothy }, { value: evelyn }],
        });
        return { dorothy, annie, evelyn, supportAi: String(group.id) };
      },
      4_000,
    );
    // Evelyn left: the identity provider deactivated her four days ago.
    await during(at(4, 11, 20), null, () =>
      scim.call('PATCH', `/Users/${provisioned.evelyn}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: false } }] }),
    );
  } finally {
    await scim.close();
  }

  // ---------------------------------------------------------------- the two weeks after
  const aiService = idOf(serviceList, 'AI assistants');
  if (aiService) {
    await during(at(14, 8, 52), ada, () => api('POST', `/teams/${provisioned.supportAi}/resources`, { type: 'service', id: aiService }).catch(() => undefined));
  }
  await during(at(14, 9, 20), alan, () => api('PUT', `/teams/${teamIds.search}/members/${provisioned.dorothy}`, { role: 'member' }));

  const ACCOUNTS_AT = at(14, 10, 2);
  const accounts = await during(
    ACCOUNTS_AT,
    grace,
    async () => {
      const terraform = await api<{ id: string }>('POST', '/service-accounts', {
        name: 'Terraform (CI)',
        description: 'Applies acme/infra on merge to main: monitors, schedules and escalation policies as code.',
        role: 'admin',
        teamIds: [teamIds.platform],
      });
      const terraformKey = await api<{ apiKey: { id: string } }>('POST', '/api-keys', {
        name: 'GitHub Actions (acme/infra)',
        role: 'admin',
        userId: terraform.id,
        scopes: ['workspace.read', 'monitors.read', 'monitors.write', 'oncall.read', 'oncall.write', 'dashboards.write'],
        expiresInDays: 90,
        ipAllowlist: ['10.42.0.0/16', '203.0.113.0/28'],
      });
      const backstage = await api<{ id: string }>('POST', '/service-accounts', {
        name: 'Backstage catalog sync',
        description: 'Reads services, owners and who is on call for the developer portal.',
        role: 'viewer',
      });
      const backstageKey = await api<{ apiKey: { id: string } }>('POST', '/api-keys', {
        name: 'backstage-prod',
        role: 'viewer',
        userId: backstage.id,
        scopes: ['workspace.read', 'monitors.read', 'oncall.read', 'users.read'],
        expiresInDays: 365,
      });
      return { terraform: terraform.id, terraformKey: terraformKey.apiKey.id, backstage: backstage.id, backstageKey: backstageKey.apiKey.id };
    },
    40_000,
  );

  // A personal read-only key for Ada's dashboard, and a short-lived team key for the payments migration.
  const GRAFANA_AT = at(11, 10, 5);
  const grafanaKey = await during(GRAFANA_AT, ada, () =>
    api<{ apiKey: { id: string } }>('POST', '/api-keys', {
      name: 'Metrics dashboard (read-only)',
      role: 'viewer',
      scopes: ['workspace.read', 'monitors.read', 'telemetry.read'],
      expiresInDays: 365,
    }),
  );
  const PAYMENTS_KEY_AT = at(6, 15, 10);
  const paymentsKey = await during(PAYMENTS_KEY_AT, ada, () =>
    api<{ apiKey: { id: string } }>('POST', '/api-keys', {
      name: 'payments-migration (Buildkite)',
      role: 'responder',
      teamId: teamIds.payments,
      scopes: ['workspace.read', 'monitors.read', 'monitors.write', 'oncall.read'],
      expiresInDays: 14,
    }),
  );

  const STREAMS_AT = at(13, 11, 4);
  const streams = await during(
    STREAMS_AT,
    grace,
    async () => {
      const siem = await api<{ id: string }>('POST', '/audit/streams', {
        kind: 'webhook',
        name: 'SIEM forwarder',
        enabled: true,
        config: { url: receiver.url, secret: 'siem-demo-signing-secret' },
        filter: { actions: [], entityTypes: [] },
        startFrom: 'beginning',
      });
      const splunk = await api<{ id: string }>('POST', '/audit/streams', {
        kind: 'syslog',
        name: 'Security SIEM (syslog over TLS)',
        enabled: false,
        config: { host: 'splunk.acme.internal', port: 6514, protocol: 'tls' },
        filter: { actions: [], entityTypes: ['user', 'api_key', 'service_account', 'role', 'sso_provider', 'scim_token', 'scim_settings', 'security_policy', 'audit_stream', 'audit_settings'] },
        startFrom: 'now',
      });
      return { siem: siem.id, splunk: splunk.id };
    },
    8 * MIN,
  );

  const MARY_AT = at(12, 10, 15);
  const maryId = await during(MARY_AT, grace, async () => {
    const res = await api<{ user: { id: string } }>('POST', '/users', {
      name: 'Mary Jackson',
      email: 'mary@example.com',
      role: 'responder',
      customRoleId: commander.id,
      timezone: 'America/New_York',
      password: opts.password,
      description: 'Incident commander for storefront and checkout incidents.',
      teamIds: [teamIds.checkout],
    });
    return res.user.id;
  });
  const mary: Person = { id: maryId, name: 'Mary Jackson', email: 'mary@example.com', ip: '198.51.100.90', ua: UA.chromeWin };

  const CHRISTINE_AT = at(12, 13, 2);
  const christineUser = (await ssoLink(christineIdp)).user;
  const christine: Person = { id: christineUser.id, name: christineUser.name, email: christineUser.email, ip: '198.51.100.61', ua: UA.safariMac };

  const AUDITOR_AT = at(10, 9, 30);
  const auditor = await during(
    AUDITOR_AT,
    grace,
    async () => {
      const role = await api<{ id: string }>('POST', '/roles', {
        name: 'Compliance auditor',
        description: 'Read-only access plus the audit trail, settings and usage, for SOC 2 evidence.',
        permissions: [...new Set([...rolePermissions('viewer').filter((p) => p !== 'api_keys.write'), 'audit.read', 'settings.read', 'billing.read'])],
      });
      await api('PATCH', `/users/${provisioned.annie}`, { customRoleId: role.id }).catch((err: unknown) => kit.log(`platform demo: could not give Annie the auditor role (${String(err)})`));
      return role;
    },
    3 * MIN,
  );

  await during(at(8, 16, 10), grace, () => api('POST', `/service-accounts/${jenkins.id}/deactivate`));
  const ROTATED_AT = at(7, 10, 30);
  await during(ROTATED_AT, grace, () => api('POST', `/api-keys/${accounts.terraformKey}/rotate`, { graceMinutes: 60 }));

  // ---------------------------------------------------------------- sign-ins and automation
  type AuditInsert = typeof auditLog.$inferInsert;
  const history: AuditInsert[] = [];
  const latest = new Map<string, { at: number; sso: boolean; ip: string; ua: string }>();
  const add = (time: number, who: Person | null, action: string, entityType: string, entityId: string | null, meta: Json | null, extra: Partial<AuditInsert> = {}) => {
    if (time > now - 2 * MIN) return false;
    history.push({ userId: who?.id ?? null, action, entityType, entityId, meta, createdAt: new Date(time), ip: who?.ip ?? null, userAgent: who?.ua ?? null, via: who ? 'session' : null, ...extra });
    return true;
  };
  const signedIn = (p: Person, time: number, sso: boolean, ip = p.ip, ua = p.ua) => {
    const prev = latest.get(p.id);
    if (!prev || prev.at < time) latest.set(p.id, { at: time, sso, ip, ua });
  };
  const ssoLogin = (p: Person, time: number, ip = p.ip, ua = p.ua) => {
    if (add(time, { ...p, ip, ua }, 'login', 'user', p.id, { method: 'sso', provider: PROVIDER })) signedIn(p, time, true, ip, ua);
  };
  const passwordLogin = (p: Person, time: number, mfa?: 'totp', ip = p.ip, ua = p.ua) => {
    if (add(time, { ...p, ip, ua }, 'login', 'user', p.id, { method: 'password', ...(mfa ? { mfa } : {}) })) signedIn(p, time, false, ip, ua);
  };

  // Rollout day: passwords in the morning, Acme SSO from the afternoon.
  passwordLogin(alan, at(15, 8, 7));
  passwordLogin(ada, at(15, 9, 12));
  passwordLogin(grace, at(15, 13, 31));
  ssoLogin(ada, ROLLOUT + 36 * MIN);
  ssoLogin(grace, ROLLOUT + 71 * MIN);
  ssoLogin(katherine, ROLLOUT + 79 * MIN);
  ssoLogin(alan, ROLLOUT + 86 * MIN);

  add(CHRISTINE_AT, christine, 'create', 'user', christine.id, { name: christine.name, email: christine.email, role: christineUser.role, source: 'sso', provider: PROVIDER });
  ssoLogin(christine, CHRISTINE_AT);
  passwordLogin(mary, at(12, 10, 41));

  for (let d = 14; d >= 0; d--) {
    const dow = new Date(at(d, 12)).getUTCDay();
    if (dow >= 1 && dow <= 5) {
      if (rand() > 0.2) ssoLogin(alan, at(d, 8, 10) + jitter(20));
      if (rand() > 0.15) ssoLogin(grace, at(d, 13, 50) + jitter(25));
      if (d !== 3 && rand() > 0.2) ssoLogin(katherine, at(d, 15, 5) + jitter(20));
      if (d < 12 && rand() > 0.25) ssoLogin(christine, at(d, 13, 0) + jitter(30));
      if (d < 12 && d !== 9 && d !== 5 && rand() > 0.3) passwordLogin(mary, at(d, 14, 20) + jitter(30), d < 9 ? 'totp' : undefined);
      if (rand() < 0.3) add(at(d, 18, 30) + jitter(20), grace, 'logout', 'user', grace.id, null);
    }
    if (d % 3 === 1) ssoLogin(ada, at(d, 9, 30) + jitter(20));
  }
  // Ada on her phone and on a home computer (both sessions are still open).
  ssoLogin(ada, at(2, 7, 45), '198.51.100.201', UA.iphone);
  passwordLogin(ada, at(6, 19, 2), undefined, '203.0.113.77', UA.firefoxWin);

  // Mary turns on two-factor authentication, and once mistypes a code.
  passwordLogin(mary, at(9, 16, 18));
  add(at(9, 16, 21), mary, 'mfa_enable', 'user', mary.id, null);
  add(at(5, 9, 2), mary, 'login_failed', 'user', mary.id, { reason: 'wrong_mfa_code' });
  passwordLogin(mary, at(5, 9, 3), 'totp');

  // A contractor tries the company sign-in.
  add(
    at(9, 17, 5),
    null,
    'login_failed',
    'user',
    null,
    { method: 'sso', provider: PROVIDER, reason: `hedy@contractor.example cannot sign in with ${PROVIDER}: only example.com addresses are allowed` },
    { ip: '198.51.100.140', userAgent: UA.chromeWin },
  );

  // Three days ago: someone guesses Katherine's password; Grace signs her out everywhere.
  for (let i = 0; i < 7; i++) {
    add(
      at(3, 2, 41) + i * 62_000 + Math.round(rand() * 15_000),
      null,
      'login_failed',
      'user',
      katherine.id,
      { reason: 'wrong_password' },
      { userId: katherine.id, ip: '192.0.2.250', userAgent: UA.python, via: 'session' },
    );
  }
  add(at(3, 8, 55), grace, 'sessions_revoke', 'user', katherine.id, { name: katherine.name, revoked: 2 });
  ssoLogin(katherine, at(3, 9, 10));

  add(at(6, 16, 45), grace, 'export', 'audit_log', null, {
    format: 'csv',
    rows: 412,
    filter: { action: ['login', 'login_failed', 'sessions_revoke'], entityType: ['user'], from: iso(at(13, 0)), to: iso(at(6, 0)) },
  });

  // Nightly Terraform applies with the service account key.
  const terraform: Person = { id: accounts.terraform, name: 'Terraform (CI)', email: '', ip: '203.0.113.6', ua: UA.terraform };
  const monitorId = (name: string) => monitorList.find((m) => m.name === name)?.id;
  const changes = (
    [
      ['monitor', monitorId('Checkout API health'), { fields: ['timeoutMs'] }],
      ['monitor', monitorId('Payments gateway'), { fields: ['description', 'tags'] }],
      ['monitor', monitorId('Search API'), { fields: ['intervalSeconds'] }],
      ['schedule', idOf(scheduleList, 'Platform primary'), { fields: ['layers'] }],
      ['escalation_policy', idOf(policyList, 'Payments critical'), null],
    ] as Array<[string, string | undefined, Json | null]>
  ).filter((c): c is [string, string, Json | null] => Boolean(c[1]));
  let terraformUsed = 0;
  for (let d = 13; d >= 0 && changes.length; d--) {
    if (rand() < 0.3) continue;
    let t = at(d, 2, 10) + Math.round(rand() * 8 * MIN);
    for (let i = 0, n = 1 + Math.floor(rand() * 2); i < n; i++) {
      const [type, id, meta] = changes[Math.floor(rand() * changes.length)]!;
      if (add(t, terraform, 'update', type, id, meta, { via: 'api_key' })) terraformUsed = t;
      t += 2_000 + Math.round(rand() * 3_000);
    }
  }

  for (let i = 0; i < history.length; i += 200) await db.insert(auditLog).values(history.slice(i, i + 200));

  // ---------------------------------------------------------------- sessions, 2FA, last sign-ins
  const SESSION_MS = 336 * HOUR;
  const openSessions: Array<typeof sessions.$inferInsert> = [
    {
      userId: ada.id,
      method: 'sso',
      providerId: provider.id,
      mfa: true,
      ip: '198.51.100.201',
      userAgent: UA.iphone,
      createdAt: new Date(at(2, 7, 45)),
      lastSeenAt: new Date(now - 3 * HOUR),
      expiresAt: new Date(at(2, 7, 45) + SESSION_MS),
    },
    {
      userId: ada.id,
      method: 'password',
      mfa: false,
      ip: '203.0.113.77',
      userAgent: UA.firefoxWin,
      createdAt: new Date(at(6, 19, 2)),
      lastSeenAt: new Date(at(5, 8, 40)),
      expiresAt: new Date(at(6, 19, 2) + SESSION_MS),
    },
  ];
  for (const p of [grace, alan, katherine, christine, mary]) {
    const last = latest.get(p.id);
    if (!last || last.at + SESSION_MS < now) continue;
    openSessions.push({
      userId: p.id,
      method: last.sso ? 'sso' : 'password',
      providerId: last.sso ? provider.id : null,
      mfa: last.sso || p === mary,
      ip: last.ip,
      userAgent: last.ua,
      createdAt: new Date(last.at),
      lastSeenAt: new Date(Math.min(now - 2 * MIN, last.at + Math.round(rand() * 5 * HOUR))),
      expiresAt: new Date(last.at + SESSION_MS),
    });
  }
  await db.insert(sessions).values(openSessions);
  for (const p of [grace, alan, katherine, christine, mary]) {
    const last = latest.get(p.id);
    if (last) await db.update(users).set({ lastLoginAt: new Date(last.at) }).where(eq(users.id, p.id));
  }
  for (const p of [ada, grace, alan, katherine, christine]) {
    const ssoTimes = history.filter((h) => h.userId === p.id && h.action === 'login' && (h.meta as Json | null)?.method === 'sso').map((h) => (h.createdAt as Date).getTime());
    if (ssoTimes.length) {
      await db
        .update(ssoIdentities)
        .set({ lastLoginAt: new Date(Math.max(...ssoTimes)), createdAt: new Date(Math.min(...ssoTimes)) })
        .where(and(eq(ssoIdentities.providerId, provider.id), eq(ssoIdentities.userId, p.id)));
    }
  }
  const lastSso = Math.max(...[...latest.values()].filter((l) => l.sso).map((l) => l.at));
  await db
    .update(ssoProviders)
    .set({ createdAt: new Date(ROLLOUT + 31 * MIN), updatedAt: new Date(ROLLOUT + 31 * MIN), lastLoginAt: new Date(lastSso) })
    .where(eq(ssoProviders.id, provider.id));

  const recovery = Array.from({ length: 10 }, () => {
    const chars = Array.from({ length: 8 }, () => RECOVERY_ALPHABET[Math.floor(rand() * RECOVERY_ALPHABET.length)]).join('');
    return `${chars.slice(0, 4)}-${chars.slice(4)}`;
  });
  await db
    .insert(userMfa)
    .values({
      userId: mary.id,
      secret: seal(ctx.secret, TOTP_PURPOSE, MARY_TOTP_SECRET),
      enabledAt: new Date(at(9, 16, 21)),
      recoveryCodes: recovery.map(hashRecoveryCode),
      recoveryGeneratedAt: new Date(at(9, 16, 21)),
      createdAt: new Date(at(9, 16, 20)),
    })
    .onConflictDoNothing();

  // ---------------------------------------------------------------- when things were created
  const setCreated = async (table: typeof users | typeof customRoles, id: string, time: number) => {
    await db.update(table).set({ createdAt: new Date(time) }).where(eq(table.id, id));
  };
  const CORE_AT = at(21, 9, 40);
  for (const [i, p] of known.entries()) await setCreated(users, p.id, CORE_AT + i * 3 * MIN);
  await setCreated(users, jenkins.id, ROLLOUT + 58 * MIN);
  for (const [i, id] of [provisioned.dorothy, provisioned.annie, provisioned.evelyn].entries()) await setCreated(users, id, SCIM_AT + i * 4_000);
  await setCreated(users, accounts.terraform, ACCOUNTS_AT);
  await setCreated(users, accounts.backstage, ACCOUNTS_AT + 80_000);
  await setCreated(users, mary.id, MARY_AT);
  await setCreated(users, christine.id, CHRISTINE_AT);
  await setCreated(customRoles, commander.id, ROLLOUT + 24 * MIN);
  await setCreated(customRoles, auditor.id, AUDITOR_AT);

  for (const [id, time] of createdTeams) await db.update(teams).set({ createdAt: new Date(time), updatedAt: new Date(time) }).where(eq(teams.id, id));
  await db.update(teams).set({ createdAt: new Date(SCIM_AT + 12_000), updatedAt: new Date(SCIM_AT + 12_000) }).where(eq(teams.id, provisioned.supportAi));
  await db.execute(sql`update team_members tm set created_at = greatest(t.created_at, u.created_at) from teams t, users u where tm.team_id = t.id and tm.user_id = u.id`);
  await db
    .update(teamMembers)
    .set({ createdAt: new Date(at(14, 9, 20)) })
    .where(and(eq(teamMembers.teamId, teamIds.search!), eq(teamMembers.userId, provisioned.dorothy)));
  await db.execute(sql`update team_resources r set created_at = t.created_at + interval '5 minutes' from teams t where r.team_id = t.id`);
  await db.update(teamResources).set({ createdAt: new Date(at(14, 8, 52)) }).where(eq(teamResources.teamId, provisioned.supportAi));

  const keyTimes: Array<[string, number, number | null, string | null, number | null, string | null]> = [
    // id, created, expires in days, created by, last used, last used from
    [accounts.terraformKey, ACCOUNTS_AT + 40_000, 90, grace.id, terraformUsed || null, '203.0.113.6'],
    [accounts.backstageKey, ACCOUNTS_AT + 120_000, 365, grace.id, now - 12 * MIN, '10.42.8.31'],
    [jenkins.keyId, ROLLOUT + 58 * MIN + 25_000, null, ada.id, at(9, 22, 14), '10.42.3.7'],
    [grafanaKey.apiKey.id, GRAFANA_AT, 365, ada.id, now - 3 * MIN, '10.42.9.12'],
    [paymentsKey.apiKey.id, PAYMENTS_KEY_AT, 14, ada.id, now - 47 * MIN, '10.42.17.4'],
  ];
  for (const [id, created, days, by, used, from] of keyTimes) {
    await db
      .update(apiKeys)
      .set({
        createdAt: new Date(created),
        expiresAt: days ? new Date(created + days * DAY) : null,
        createdBy: by,
        lastUsedAt: used ? new Date(used) : null,
        lastUsedIp: used ? from : null,
      })
      .where(eq(apiKeys.id, id));
  }
  await db.update(apiKeys).set({ rotatedAt: new Date(ROTATED_AT), previousKeyHash: null, previousExpiresAt: null }).where(eq(apiKeys.id, accounts.terraformKey));
  await db
    .update(scimTokens)
    .set({ createdAt: new Date(ROLLOUT + 50 * MIN), lastUsedAt: new Date(now - 23 * MIN), requestCount: 1284 })
    .where(eq(scimTokens.id, scimToken.id));
  await db.update(auditStreams).set({ createdAt: new Date(STREAMS_AT), updatedAt: new Date(STREAMS_AT) }).where(eq(auditStreams.id, streams.siem));
  await db
    .update(auditStreams)
    .set({ createdAt: new Date(STREAMS_AT + 8 * MIN), updatedAt: new Date(STREAMS_AT + 8 * MIN) })
    .where(eq(auditStreams.id, streams.splunk));

  // The core demo's setup (people, on-call, monitors, status page...) happened before the rollout.
  const coreTypes = ['user', 'contact_method', 'notification_rule', 'schedule', 'channel', 'escalation_policy', 'service', 'monitor', 'status_page', 'slo', 'integration_key', 'api_key', 'ingest_key', 'dashboard'];
  await db.execute(sql`
    update audit_log a set created_at = ${iso(CORE_AT)}::timestamptz + ((o.rn - 1)::float8 * 6) * interval '1 second'
    from (
      select id, row_number() over (order by id) as rn from audit_log
      where id <= ${coreMax} and action in ('setup', 'create', 'update', 'delete') and entity_type in (${sql.join(
        coreTypes.map((t) => sql`${t}`),
        sql`, `,
      )})
    ) o
    where a.id = o.id`);

  // Request details: the seed talks to Opsvorn in-process, so give each person their own browser.
  const everyone = [ada, grace, alan, katherine, christine, mary];
  const browsers = async () => {
    for (const p of everyone) {
      await db.update(auditLog).set({ ip: p.ip, userAgent: p.ua }).where(and(eq(auditLog.userId, p.id), eq(auditLog.userAgent, 'lightMyRequest')));
      await db.update(sessions).set({ ip: p.ip, userAgent: p.ua }).where(and(eq(sessions.userId, p.id), eq(sessions.userAgent, 'lightMyRequest')));
    }
  };
  await browsers();

  // Number the audit trail in time order, as if it had been written live.
  await db.execute(sql`with ordered as (select id, row_number() over (order by created_at, id) as rn from audit_log) update audit_log a set id = -o.rn from ordered o where a.id = o.id`);
  await db.execute(sql`update audit_log set id = -id`);
  await db.execute(sql`select setval(pg_get_serial_sequence('audit_log', 'id'), greatest((select max(id) from audit_log), 1))`);
  await db.update(auditStreams).set({ cursor: 0, deliveredCount: 0 }).where(eq(auditStreams.id, streams.siem));
  await db.update(auditStreams).set({ cursor: await maxAuditId() }).where(eq(auditStreams.id, streams.splunk));

  return {
    lines: lines(recovery[0]),
    // Later demo data is written in-process too.
    start: () => void browsers().catch((err: unknown) => kit.log(`platform demo: ${String(err)}`)),
    stop,
  };
}
