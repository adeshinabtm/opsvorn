// Directory and container checks: LDAP (bind + root DSE) and Docker (Engine API container inspect).
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import type tls from 'node:tls';
import type { CheckOutcome } from '../../shared/types';
import { boolean, children, decodeInteger, integer, octets, readTlv, sequence, tlv, tlvLength, type Tlv } from './ber';
import { CheckError, cleanHost, fail, num, runProtocol, str, type Conn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;

// ---- LDAP

const LDAP_RESULTS: Record<number, string> = {
  0: 'success',
  1: 'operationsError',
  2: 'protocolError',
  3: 'timeLimitExceeded',
  4: 'sizeLimitExceeded',
  7: 'authMethodNotSupported',
  8: 'strongerAuthRequired',
  10: 'referral',
  11: 'adminLimitExceeded',
  13: 'confidentialityRequired',
  32: 'noSuchObject',
  34: 'invalidDNSyntax',
  48: 'inappropriateAuthentication',
  49: 'invalidCredentials',
  50: 'insufficientAccessRights',
  51: 'busy',
  52: 'unavailable',
  53: 'unwillingToPerform',
  80: 'other',
};
const STARTTLS_OID = '1.3.6.1.4.1.1466.20037';
const WHOAMI_OID = '1.3.6.1.4.1.4203.1.11.3';
const ROOT_DSE_ATTRS = ['vendorName', 'vendorVersion', 'namingContexts', 'defaultNamingContext', 'supportedLDAPVersion', 'dnsHostName', 'serverName', 'supportedSASLMechanisms'];

export const ldapMessage = (id: number, op: Buffer) => sequence(integer(id), op);
export const ldapBind = (dn: string, password: string) => tlv(0x60, [integer(3), octets(dn), octets(password, 0x80)]);
export const ldapExtended = (oid: string) => tlv(0x77, [octets(oid, 0x80)]);
export function ldapSearch(base: string, attrs: string[]): Buffer {
  return tlv(0x63, [octets(base), integer(0, 0x0a), integer(0, 0x0a), integer(1), integer(10), boolean(false), octets('objectClass', 0x87), sequence(...attrs.map((a) => octets(a)))]);
}

export interface LdapResult {
  code: number;
  matchedDn: string;
  message: string;
  rest: Tlv[];
}

export function ldapResult(op: Tlv): LdapResult {
  const [code, matched, message, ...rest] = children(op.value);
  return { code: code ? decodeInteger(code.value) : 2, matchedDn: matched?.value.toString('utf8') ?? '', message: message?.value.toString('utf8') ?? '', rest };
}

const resultName = (code: number) => `${LDAP_RESULTS[code] ?? 'result'} (${code})`;

export function ldapCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('ldap', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const sec = c.security === 'starttls' || c.security === 'ldaps' ? c.security : 'none';
    const port = num(c.port) ?? (sec === 'ldaps' ? 636 : 389);
    const ignoreTls = c.ignoreTls === true;
    const bindDn = str(c.bindDn).trim();
    const password = str(c.password);
    if (bindDn && !password) fail('A password is required with a bind DN (an empty password is an unauthenticated bind that many servers accept)');
    const conn = await p.connect({ host, port, tls: sec === 'ldaps', ignoreTls });
    let id = 0;
    const call = async (op: Buffer, shown: string): Promise<Tlv[]> => {
      const msgId = ++id;
      conn.write(ldapMessage(msgId, op));
      p.sent(shown);
      const out: Tlv[] = [];
      for (;;) {
        const msg = children(readTlv(await conn.frame(tlvLength)).value);
        const rid = msg[0] ? decodeInteger(msg[0].value) : -1;
        const body = msg[1];
        if (!body) fail('Malformed LDAP message');
        if (rid === 0 && body.tag === 0x78) {
          const r = ldapResult(body);
          fail(`Server notice of disconnection: ${r.message || resultName(r.code)}`);
        }
        if (rid !== msgId) continue;
        out.push(body);
        if (body.tag !== 0x64 && body.tag !== 0x73) return out;
      }
    };
    const done = (ops: Tlv[], what: string, tag: number): LdapResult => {
      const last = ops[ops.length - 1]!;
      if (last.tag !== tag) fail(`Unexpected LDAP response to ${what} (tag 0x${last.tag.toString(16)})`);
      const r = ldapResult(last);
      p.received(`${what}: ${resultName(r.code)}${r.message ? ` "${r.message}"` : ''}`);
      return r;
    };

    if (sec === 'starttls') {
      const r = done(await call(ldapExtended(STARTTLS_OID), 'ExtendedRequest StartTLS'), 'StartTLS', 0x78);
      if (r.code !== 0) fail(`StartTLS refused: ${resultName(r.code)}${r.message ? ` ${r.message}` : ''}`);
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
    }

    const bind = done(await call(ldapBind(bindDn, password), `BindRequest ${bindDn ? `"${bindDn}" (simple)` : '(anonymous)'}`), 'Bind', 0x61);
    p.result.resultCode = bind.code;
    if (bind.code !== 0) fail(`Bind failed: ${resultName(bind.code)}${bind.message ? ` — ${bind.message}` : ''}`);

    let boundAs = bindDn || 'anonymous';
    try {
      const who = done(await call(ldapExtended(WHOAMI_OID), 'ExtendedRequest WhoAmI'), 'WhoAmI', 0x78);
      const value = who.rest.find((t) => t.tag === 0x8b)?.value.toString('utf8');
      if (who.code === 0) boundAs = value ? value.replace(/^dn:/, '') : 'anonymous';
    } catch (err) {
      if (!(err instanceof CheckError) || err.message.startsWith('Timeout') || err.message.startsWith('Connection closed')) throw err;
    }
    p.fact('Bound as', boundAs, 'boundAs');

    const dse = await call(ldapSearch('', ROOT_DSE_ATTRS), 'SearchRequest root DSE');
    const dseDone = done(dse, 'Search root DSE', 0x65);
    const attrs: Record<string, string[]> = {};
    for (const entry of dse.filter((t) => t.tag === 0x64)) {
      const [, list] = children(entry.value);
      for (const a of list ? children(list.value) : []) {
        const [type, vals] = children(a.value);
        if (type && vals) attrs[type.value.toString('utf8').toLowerCase()] = children(vals.value).map((v) => v.value.toString('utf8'));
      }
    }
    if (dseDone.code !== 0 && !Object.keys(attrs).length) p.note(`· root DSE not readable: ${resultName(dseDone.code)}`);
    const one = (k: string) => attrs[k.toLowerCase()]?.[0];
    const vendor = one('vendorName') ?? (attrs.dnshostname || attrs.defaultnamingcontext ? 'Active Directory' : undefined);
    p.fact('Vendor', vendor, 'vendor');
    p.fact('Version', one('vendorVersion'), 'version');
    p.fact('Naming contexts', attrs.namingcontexts, 'namingContexts');
    p.fact('LDAP versions', attrs.supportedldapversion);
    p.fact('Host', one('dnsHostName'));
    p.fact('SASL mechanisms', attrs.supportedsaslmechanisms);

    const baseDn = str(c.baseDn).trim();
    if (baseDn) {
      const ops = await call(ldapSearch(baseDn, ['1.1']), `SearchRequest base "${baseDn}"`);
      const r = done(ops, 'Search base', 0x65);
      const found = ops.some((t) => t.tag === 0x64);
      if (r.code === 32) fail(`Entry ${baseDn} does not exist${r.matchedDn ? ` (closest: ${r.matchedDn})` : ''}`);
      if (r.code !== 0) fail(`Search of ${baseDn} failed: ${resultName(r.code)}${r.message ? ` — ${r.message}` : ''}`);
      if (!found) fail(`Entry ${baseDn} is not visible to ${boundAs}`);
      p.fact('Entry', `${baseDn} exists`);
    }
    try {
      conn.write(ldapMessage(++id, Buffer.from([0x42, 0x00])));
      p.sent('UnbindRequest');
    } catch {
      // closed already
    }
    return `Bound as ${boundAs}${vendor ? ` · ${vendor}` : ''}${sec !== 'none' ? ' over TLS' : ''}`;
  });
}

// ---- Docker

interface DockerResponse {
  status: number;
  body: string;
}

function dockerGet(p: Probe, endpoint: string, path: string, ignoreTls: boolean): Promise<DockerResponse> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let opts: http.RequestOptions;
    let mod: typeof http | typeof https = http;
    let socketPath: string | undefined;
    if (endpoint.startsWith('unix://') || endpoint.startsWith('/')) {
      socketPath = endpoint.replace(/^unix:\/\//, '');
      opts = { socketPath, path, method: 'GET', headers: { host: 'docker', accept: 'application/json' } };
    } else {
      let u: URL;
      try {
        u = new URL(endpoint);
      } catch {
        return reject(new CheckError(`Invalid Docker endpoint ${endpoint}`));
      }
      const secure = u.protocol === 'https:';
      mod = secure ? https : http;
      opts = {
        host: cleanHost(u.hostname),
        port: Number(u.port) || (secure ? 2376 : 2375),
        path: `${u.pathname.replace(/\/$/, '')}${path}`,
        method: 'GET',
        headers: { accept: 'application/json' },
        agent: false,
        ...(secure ? { rejectUnauthorized: false } : {}),
      };
    }
    const req = mod.request(opts, (res) => {
      p.mark('ttfb', t0);
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > 4 * 1024 * 1024) req.destroy(new CheckError('Docker response too large'));
        else chunks.push(d);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('socket', (s) => {
      s.once('connect', () => p.mark('connect', t0));
      s.once('secureConnect', () => {
        try {
          p.checkTls(s as tls.TLSSocket, ignoreTls);
        } catch (err) {
          req.destroy(err as Error);
        }
      });
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (socketPath && err.code === 'ENOENT') reject(new CheckError(`Docker socket not found at ${socketPath}`));
      else if (socketPath && err.code === 'EACCES') reject(new CheckError(`Permission denied on ${socketPath} (the Opsvorn process needs access to the Docker socket)`));
      else reject(err);
    });
    const timer = setTimeout(() => req.destroy(p.timeoutError()), p.remaining());
    req.on('close', () => clearTimeout(timer));
    p.track({ close: () => req.destroy() });
    req.end();
  });
}

interface ContainerInspect {
  Name?: string;
  RestartCount?: number;
  Config?: { Image?: string };
  State?: {
    Status?: string;
    Running?: boolean;
    Paused?: boolean;
    Restarting?: boolean;
    OOMKilled?: boolean;
    ExitCode?: number;
    StartedAt?: string;
    FinishedAt?: string;
    Error?: string;
    Health?: { Status?: string; FailingStreak?: number; Log?: Array<{ ExitCode?: number; Output?: string }> };
  };
}

export function dockerCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('docker', c, ctx, async (p) => {
    const container = str(c.container).trim();
    if (!container) fail('Container is required');
    const endpoint = str(c.endpoint, 'unix:///var/run/docker.sock').trim();
    const path = `/containers/${encodeURIComponent(container)}/json`;
    p.sent(`GET ${path}`);
    const res = await dockerGet(p, endpoint, path, c.ignoreTls === true);
    p.received(`HTTP ${res.status}`);
    if (res.status === 404) fail(`No such container: ${container}`);
    if (res.status !== 200) {
      let message = res.body.slice(0, 200);
      try {
        message = (JSON.parse(res.body) as { message?: string }).message ?? message;
      } catch {
        // not JSON
      }
      fail(`Docker API returned ${res.status}: ${message}`);
    }
    let info: ContainerInspect;
    try {
      info = JSON.parse(res.body) as ContainerInspect;
    } catch {
      fail('Docker API returned invalid JSON (is this a Docker endpoint?)');
    }
    const s = info.State ?? {};
    const state = s.Status ?? (s.Running ? 'running' : 'unknown');
    const health = s.Health?.Status;
    p.fact('Container', (info.Name ?? container).replace(/^\//, ''));
    p.fact('State', state, 'state');
    p.fact('Health', health ?? 'no health check', undefined);
    p.result.health = health ?? null;
    p.fact('Image', info.Config?.Image, 'image');
    p.fact('Restarts', info.RestartCount ?? 0, 'restartCount');
    p.fact('Started', s.StartedAt && !s.StartedAt.startsWith('0001') ? s.StartedAt : undefined, 'startedAt');
    p.result.exitCode = s.ExitCode ?? null;
    if (s.OOMKilled) p.fact('OOM killed', 'yes');
    if (s.Restarting) fail(`Container is restarting (exit code ${s.ExitCode ?? '?'}, ${info.RestartCount ?? 0} restarts)`);
    if (s.Paused) fail('Container is paused');
    if (!s.Running) fail(`Container is ${state}${s.ExitCode ? ` (exit code ${s.ExitCode}${s.OOMKilled ? ', OOM killed' : ''})` : ''}${s.Error ? `: ${s.Error}` : ''}`);
    if (health && c.requireHealthy !== false && health !== 'healthy') {
      const last = s.Health?.Log?.[s.Health.Log.length - 1]?.Output?.trim();
      fail(`Health check ${health}${s.Health?.FailingStreak ? ` (${s.Health.FailingStreak} failures in a row)` : ''}${last ? `: ${last.slice(0, 160)}` : ''}`);
    }
    return `${state}${health ? `, ${health}` : ''}${info.Config?.Image ? ` · ${info.Config.Image}` : ''}`;
  });
}
