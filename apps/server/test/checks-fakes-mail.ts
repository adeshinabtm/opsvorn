// Fakes for the line-based mail and file protocols, LDAP, SSH, the Docker Engine API and Minecraft Java.
import { createHash, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { children, decodeInteger, integer, octets, readTlv, sequence, tlv, tlvLength } from '../src/checks/protocols/ber';
import { mcPacket, mcPacketSize, mcString } from '../src/checks/protocols/games';
import { ldapMessage } from '../src/checks/protocols/infra';
import { pki, serve, type Fake, type Wire } from './checks-fakes';

const crlf = (lines: string[]) => lines.map((l) => `${l}\r\n`).join('');

// ---- SMTP

export interface SmtpFakeOptions {
  /** Offer STARTTLS on the plaintext port. */
  starttls?: boolean;
  /** Serve TLS from the first byte (SMTPS / port 465 style). */
  implicitTls?: boolean;
  user?: string;
  password?: string;
  authMechanisms?: string[];
  /** Refuse service with a 554 banner. */
  refuse?: boolean;
}

export function fakeSmtp(o: SmtpFakeOptions = {}): Promise<Fake> {
  return serve(
    async (w) => {
      if (o.refuse) {
        w.write('554 5.3.2 mail.test No SMTP service here\r\n');
        return;
      }
      w.write('220 mail.test ESMTP Fake\r\n');
      let secure = o.implicitTls === true;
      for (;;) {
        const line = await w.line();
        const [verb = '', ...rest] = line.split(' ');
        switch (verb.toUpperCase()) {
          case 'EHLO': {
            const ext = [`mail.test greets ${rest.join(' ')}`, 'PIPELINING', 'SIZE 35882577', '8BITMIME'];
            if (o.starttls && !secure) ext.push('STARTTLS');
            if (o.user !== undefined || o.authMechanisms) ext.push(`AUTH ${(o.authMechanisms ?? ['PLAIN', 'LOGIN']).join(' ')}`);
            ext.push('SMTPUTF8');
            w.write(ext.map((e, i) => `250${i === ext.length - 1 ? ' ' : '-'}${e}\r\n`).join(''));
            break;
          }
          case 'HELO':
            w.write('250 mail.test\r\n');
            break;
          case 'STARTTLS':
            if (!o.starttls || secure) {
              w.write('454 4.7.0 TLS not available\r\n');
              break;
            }
            w.write('220 2.0.0 Ready to start TLS\r\n');
            await w.startTls(pki().server);
            secure = true;
            break;
          case 'AUTH': {
            const mech = (rest[0] ?? '').toUpperCase();
            let user = '';
            let pass = '';
            if (mech === 'PLAIN') {
              let token = rest[1];
              if (!token) {
                w.write('334 \r\n');
                token = await w.line();
              }
              [, user = '', pass = ''] = Buffer.from(token, 'base64').toString('utf8').split('\0');
            } else if (mech === 'LOGIN') {
              w.write('334 VXNlcm5hbWU6\r\n');
              user = Buffer.from(await w.line(), 'base64').toString('utf8');
              w.write('334 UGFzc3dvcmQ6\r\n');
              pass = Buffer.from(await w.line(), 'base64').toString('utf8');
            } else {
              w.write('504 5.5.4 Unrecognized authentication type\r\n');
              break;
            }
            w.write(o.user !== undefined && user === o.user && pass === (o.password ?? '') ? '235 2.7.0 Authentication successful\r\n' : '535 5.7.8 Authentication credentials invalid\r\n');
            break;
          }
          case 'QUIT':
            w.write('221 2.0.0 Bye\r\n');
            return;
          default:
            w.write('502 5.5.2 Command not recognized\r\n');
        }
      }
    },
    { tls: o.implicitTls ? pki().server : undefined },
  );
}

// ---- IMAP

export interface ImapFakeOptions {
  starttls?: boolean;
  implicitTls?: boolean;
  user?: string;
  password?: string;
  /** Advertise LOGINDISABLED until TLS is up. */
  loginDisabledPlain?: boolean;
  mailboxes?: Record<string, number>;
  greeting?: string;
}

function imapArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  for (let m = re.exec(s); m; m = re.exec(s)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]!);
  return out;
}

export function fakeImap(o: ImapFakeOptions = {}): Promise<Fake> {
  const mailboxes = o.mailboxes ?? { INBOX: 3 };
  return serve(
    async (w) => {
      w.write(`${o.greeting ?? '* OK [CAPABILITY IMAP4rev1] Fake IMAP ready'}\r\n`);
      if (/^\*\s+BYE/i.test(o.greeting ?? '')) return;
      let secure = o.implicitTls === true;
      let authed = false;
      for (;;) {
        const line = await w.line();
        const m = /^(\S+)\s+(\S+)\s*(.*)$/.exec(line);
        if (!m) {
          w.write('* BAD Error in IMAP command\r\n');
          continue;
        }
        const [, tag, verbRaw = '', rest = ''] = m;
        switch (verbRaw.toUpperCase()) {
          case 'CAPABILITY': {
            const caps = ['IMAP4rev1', 'LITERAL+', 'IDLE', 'NAMESPACE', 'AUTH=PLAIN'];
            if (o.starttls && !secure) caps.push('STARTTLS');
            if (o.loginDisabledPlain && !secure) caps.push('LOGINDISABLED');
            w.write(crlf([`* CAPABILITY ${caps.join(' ')}`, `${tag} OK Pre-login capabilities listed`]));
            break;
          }
          case 'STARTTLS':
            if (!o.starttls || secure) {
              w.write(`${tag} BAD STARTTLS not available\r\n`);
              break;
            }
            w.write(`${tag} OK Begin TLS negotiation now\r\n`);
            await w.startTls(pki().server);
            secure = true;
            break;
          case 'LOGIN': {
            const [user = '', pass = ''] = imapArgs(rest);
            authed = o.user !== undefined && user === o.user && pass === (o.password ?? '');
            w.write(authed ? `${tag} OK Logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Authentication failed.\r\n`);
            break;
          }
          case 'EXAMINE':
          case 'SELECT': {
            const [box = ''] = imapArgs(rest);
            if (!authed) w.write(`${tag} BAD Not authenticated\r\n`);
            else if (mailboxes[box] === undefined) w.write(`${tag} NO [NONEXISTENT] Mailbox doesn't exist: ${box}\r\n`);
            else w.write(crlf([`* ${mailboxes[box]} EXISTS`, '* 0 RECENT', '* OK [UIDVALIDITY 1700000000] UIDs valid', `${tag} OK [READ-ONLY] Examine completed`]));
            break;
          }
          case 'LOGOUT':
            w.write(crlf(['* BYE Logging out', `${tag} OK Logout completed.`]));
            return;
          default:
            w.write(`${tag} BAD Unknown command\r\n`);
        }
      }
    },
    { tls: o.implicitTls ? pki().server : undefined },
  );
}

// ---- POP3

export interface Pop3FakeOptions {
  stls?: boolean;
  implicitTls?: boolean;
  user?: string;
  password?: string;
  messages?: number;
  bytes?: number;
}

export function fakePop3(o: Pop3FakeOptions = {}): Promise<Fake> {
  return serve(
    async (w) => {
      w.write('+OK Fake POP3 ready.\r\n');
      let secure = o.implicitTls === true;
      let user = '';
      let authed = false;
      for (;;) {
        const line = await w.line();
        const sp = line.indexOf(' ');
        const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
        const arg = sp < 0 ? '' : line.slice(sp + 1);
        switch (verb) {
          case 'CAPA':
            w.write(crlf(['+OK Capability list follows', 'TOP', 'UIDL', 'RESP-CODES', 'AUTH-RESP-CODE', 'USER', 'SASL PLAIN', ...(o.stls && !secure ? ['STLS'] : []), '.']));
            break;
          case 'STLS':
            if (!o.stls || secure) {
              w.write('-ERR STLS not available\r\n');
              break;
            }
            w.write('+OK Begin TLS negotiation\r\n');
            await w.startTls(pki().server);
            secure = true;
            break;
          case 'USER':
            user = arg;
            w.write('+OK\r\n');
            break;
          case 'PASS':
            authed = o.user !== undefined && user === o.user && arg === (o.password ?? '');
            w.write(authed ? '+OK Logged in.\r\n' : '-ERR [AUTH] Authentication failed.\r\n');
            break;
          case 'STAT':
            w.write(authed ? `+OK ${o.messages ?? 3} ${o.bytes ?? 4096}\r\n` : '-ERR Unknown AUTHORIZATION state command\r\n');
            break;
          case 'QUIT':
            w.write('+OK Logging out.\r\n');
            return;
          default:
            w.write('-ERR Unknown command\r\n');
        }
      }
    },
    { tls: o.implicitTls ? pki().server : undefined },
  );
}

// ---- FTP

export interface FtpFakeOptions {
  /** Offer and accept AUTH TLS (explicit FTPS). */
  authTls?: boolean;
  /** Implicit FTPS. */
  implicitTls?: boolean;
  user?: string;
  password?: string;
  anonymous?: boolean;
  banner?: string;
}

export function fakeFtp(o: FtpFakeOptions = {}): Promise<Fake> {
  return serve(
    async (w) => {
      w.write(`${o.banner ?? '220 (vsFTPd 3.0.5)'}\r\n`);
      if (!o.banner?.startsWith('220') && o.banner) return;
      let user = '';
      let authed = false;
      for (;;) {
        const line = await w.line();
        const sp = line.indexOf(' ');
        const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
        const arg = sp < 0 ? '' : line.slice(sp + 1);
        switch (verb) {
          case 'FEAT':
            w.write(crlf(['211-Features:', ...(o.authTls ? [' AUTH TLS', ' PBSZ', ' PROT'] : []), ' EPRT', ' EPSV', ' MDTM', ' PASV', ' REST STREAM', ' SIZE', ' TVFS', ' UTF8', '211 End']));
            break;
          case 'AUTH':
            if (!o.authTls || arg.toUpperCase() !== 'TLS') {
              w.write('530 Please login with USER and PASS.\r\n');
              break;
            }
            w.write('234 Proceed with negotiation.\r\n');
            await w.startTls(pki().server);
            break;
          case 'USER':
            user = arg;
            w.write('331 Please specify the password.\r\n');
            break;
          case 'PASS':
            authed = (o.user !== undefined && user === o.user && arg === (o.password ?? '')) || (o.anonymous === true && user === 'anonymous');
            w.write(authed ? '230 Login successful.\r\n' : '530 Login incorrect.\r\n');
            break;
          case 'SYST':
            w.write('215 UNIX Type: L8\r\n');
            break;
          case 'PWD':
            w.write(authed ? '257 "/home/vigil" is the current directory\r\n' : '530 Please login with USER and PASS.\r\n');
            break;
          case 'PBSZ':
          case 'PROT':
            w.write('200 OK\r\n');
            break;
          case 'QUIT':
            w.write('221 Goodbye.\r\n');
            return;
          default:
            w.write('500 Unknown command.\r\n');
        }
      }
    },
    { tls: o.implicitTls ? pki().server : undefined },
  );
}

// ---- LDAP

const STARTTLS_OID = '1.3.6.1.4.1.1466.20037';
const WHOAMI_OID = '1.3.6.1.4.1.4203.1.11.3';

export interface LdapFakeOptions {
  starttls?: boolean;
  /** Serve LDAPS (TLS from the first byte). */
  ldaps?: boolean;
  /** Bind DN to password. */
  binds?: Record<string, string>;
  allowAnonymous?: boolean;
  /** Entries by DN; hidden entries are only visible to authenticated binds. */
  entries?: Record<string, { hidden?: boolean }>;
  vendor?: string;
  version?: string;
  noWhoAmI?: boolean;
}

export function fakeLdap(o: LdapFakeOptions = {}): Promise<Fake> {
  const entries = o.entries ?? { 'dc=example,dc=org': {}, 'ou=people,dc=example,dc=org': {} };
  return serve(
    async (w) => {
      let secure = o.ldaps === true;
      let bound = '';
      for (;;) {
        const [idTlv, op] = children(readTlv(await w.frame(tlvLength)).value);
        if (!idTlv || !op) return;
        const id = decodeInteger(idTlv.value);
        const result = (tag: number, code: number, text = '', matched = '', ...extra: Buffer[]) => w.write(ldapMessage(id, tlv(tag, [integer(code, 0x0a), octets(matched), octets(text), ...extra])));
        const entry = (dn: string, attrs: Record<string, string[]>) =>
          w.write(ldapMessage(id, tlv(0x64, [octets(dn), sequence(...Object.entries(attrs).map(([k, vals]) => sequence(octets(k), tlv(0x31, vals.map((v) => octets(v))))))])));
        if (op.tag === 0x42) return;
        if (op.tag === 0x77) {
          const name = children(op.value).find((t) => t.tag === 0x80)?.value.toString('latin1');
          if (name === STARTTLS_OID && o.starttls && !secure) {
            result(0x78, 0, '', '', octets(STARTTLS_OID, 0x8a));
            await w.startTls(pki().server);
            secure = true;
          } else if (name === WHOAMI_OID && !o.noWhoAmI) result(0x78, 0, '', '', octets(bound ? `dn:${bound}` : '', 0x8b));
          else result(0x78, 2, 'unsupported extended operation');
          continue;
        }
        if (op.tag === 0x60) {
          const [, dnTlv, credTlv] = children(op.value);
          const dn = dnTlv?.value.toString('utf8') ?? '';
          const password = credTlv?.value.toString('utf8') ?? '';
          if (!dn && !password && o.allowAnonymous !== false) {
            bound = '';
            result(0x61, 0);
          } else if (dn && password && o.binds?.[dn] === password) {
            bound = dn;
            result(0x61, 0);
          } else result(0x61, 49, 'Invalid credentials');
          continue;
        }
        if (op.tag === 0x63) {
          const base = children(op.value)[0]?.value.toString('utf8') ?? '';
          if (!base) {
            entry('', {
              vendorName: [o.vendor ?? 'Vigil Fake Directory'],
              vendorVersion: [o.version ?? '2.6.7'],
              namingContexts: ['dc=example,dc=org'],
              supportedLDAPVersion: ['3'],
              supportedSASLMechanisms: ['SCRAM-SHA-256', 'EXTERNAL'],
            });
            result(0x65, 0);
          } else if (entries[base] && (!entries[base].hidden || bound)) {
            entry(base, {});
            result(0x65, 0);
          } else if (entries[base]) result(0x65, 0);
          else {
            const parent = base.split(',').slice(1).join(',');
            result(0x65, 32, 'No such object', entries[parent] ? parent : '');
          }
          continue;
        }
        result(0x65, 53, 'unwilling to perform');
      }
    },
    { tls: o.ldaps ? pki().server : undefined },
  );
}

// ---- SSH (identification + curve25519 key exchange, written independently of the client)

export interface SshFakeOptions {
  /** Lines sent before the identification string. */
  preamble?: string[];
  version?: string;
  hostKeys?: Array<'ed25519' | 'rsa'>;
  kex?: string[];
  badSignature?: boolean;
  /** Send SSH_MSG_DISCONNECT with this text after the client's KEXINIT. */
  disconnect?: string;
}

export interface SshFake extends Fake {
  fingerprints: { ed25519: string; rsa: string };
}

let sshKeys: { ed: { privateKey: KeyObject; blob: Buffer }; rsa: { privateKey: KeyObject; blob: Buffer } } | undefined;

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const sstr = (v: Buffer | string) => {
  const b = typeof v === 'string' ? Buffer.from(v, 'utf8') : v;
  return Buffer.concat([u32(b.length), b]);
};
function smpint(v: Buffer): Buffer {
  let i = 0;
  while (i < v.length && v[i] === 0) i++;
  let m = v.subarray(i);
  if (m.length && m[0]! >= 0x80) m = Buffer.concat([Buffer.from([0]), m]);
  return sstr(m);
}

function hostKeys() {
  if (!sshKeys) {
    const ed = generateKeyPairSync('ed25519');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const edRaw = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const rsaJwk = rsa.publicKey.export({ format: 'jwk' });
    sshKeys = {
      ed: { privateKey: ed.privateKey, blob: Buffer.concat([sstr('ssh-ed25519'), sstr(edRaw)]) },
      rsa: { privateKey: rsa.privateKey, blob: Buffer.concat([sstr('ssh-rsa'), smpint(Buffer.from(rsaJwk.e!, 'base64url')), smpint(Buffer.from(rsaJwk.n!, 'base64url'))]) },
    };
  }
  return sshKeys;
}

const fingerprint = (blob: Buffer) => `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;

function sshPkt(payload: Buffer): Buffer {
  let pad = 8 - ((payload.length + 5) % 8);
  if (pad < 4) pad += 8;
  return Buffer.concat([u32(payload.length + pad + 1), Buffer.from([pad]), payload, Buffer.alloc(pad)]);
}

function sshNames(payload: Buffer, count: number, start: number): string[][] {
  const out: string[][] = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    const n = payload.readUInt32BE(at);
    out.push(payload.toString('latin1', at + 4, at + 4 + n).split(',').filter(Boolean));
    at += 4 + n;
  }
  return out;
}

export async function fakeSsh(o: SshFakeOptions = {}): Promise<SshFake> {
  const keys = hostKeys();
  const kinds = o.hostKeys ?? ['ed25519'];
  const algs = kinds.flatMap((k) => (k === 'ed25519' ? ['ssh-ed25519'] : ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']));
  const kexAlgs = o.kex ?? ['curve25519-sha256', 'curve25519-sha256@libssh.org'];
  const version = o.version ?? 'SSH-2.0-OpenSSH_9.6p1 FakeSSH';
  const fake = await serve(async (w) => {
    const readPayload = async () => {
      const p = await w.frame((b) => (b.length >= 4 ? 4 + b.readUInt32BE(0) : 0));
      return p.subarray(5, p.length - p[4]!);
    };
    w.write(crlf([...(o.preamble ?? []), version]));
    const serverInit = Buffer.concat([
      Buffer.from([20]),
      randomBytes(16),
      ...[kexAlgs, algs, ['aes128-ctr', 'aes256-gcm@openssh.com'], ['aes128-ctr', 'aes256-gcm@openssh.com'], ['hmac-sha2-256'], ['hmac-sha2-256'], ['none'], ['none'], [], []].map((l) => sstr(l.join(','))),
      Buffer.from([0]),
      u32(0),
    ]);
    w.write(sshPkt(serverInit));
    const clientVersion = await w.line();
    const clientInit = await readPayload();
    if (o.disconnect) {
      w.write(sshPkt(Buffer.concat([Buffer.from([1]), u32(2), sstr(o.disconnect), sstr('')])));
      return;
    }
    const [clientKex = [], clientHostKeys = []] = sshNames(clientInit, 2, 17);
    const kex = clientKex.find((k) => kexAlgs.includes(k));
    const alg = clientHostKeys.find((k) => algs.includes(k));
    if (!kex || !alg) {
      w.write(sshPkt(Buffer.concat([Buffer.from([1]), u32(3), sstr('no matching key exchange or host key algorithm'), sstr('')])));
      return;
    }
    const init = await readPayload();
    if (init[0] !== 30) return;
    const qc = init.subarray(5, 5 + init.readUInt32BE(1));
    const eph = generateKeyPairSync('x25519');
    const qs = Buffer.from(eph.publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: qc.toString('base64url') }, format: 'jwk' }) });
    const key = alg === 'ssh-ed25519' ? keys.ed : keys.rsa;
    const h = createHash('sha256')
      .update(Buffer.concat([sstr(clientVersion), sstr(version), sstr(clientInit), sstr(serverInit), sstr(key.blob), sstr(qc), sstr(qs), smpint(shared)]))
      .digest();
    const sig = alg === 'ssh-ed25519' ? sign(null, h, key.privateKey) : sign(alg === 'rsa-sha2-512' ? 'sha512' : alg === 'rsa-sha2-256' ? 'sha256' : 'sha1', h, key.privateKey);
    if (o.badSignature) sig[10] = sig[10]! ^ 0xff;
    w.write(sshPkt(Buffer.concat([Buffer.from([31]), sstr(key.blob), sstr(qs), sstr(Buffer.concat([sstr(alg), sstr(sig)]))])));
    await w.closed();
  });
  return { ...fake, fingerprints: { ed25519: fingerprint(keys.ed.blob), rsa: fingerprint(keys.rsa.blob) } };
}

// ---- Docker Engine API

export interface ContainerOptions {
  name?: string;
  image?: string;
  status?: 'running' | 'exited' | 'paused' | 'restarting' | 'created';
  health?: 'healthy' | 'unhealthy' | 'starting';
  failingStreak?: number;
  lastOutput?: string;
  exitCode?: number;
  oomKilled?: boolean;
  restarts?: number;
  error?: string;
}

/** A container inspect document shaped like `GET /containers/{id}/json`. */
export function container(o: ContainerOptions = {}): Record<string, unknown> {
  const status = o.status ?? 'running';
  const now = Date.now();
  return {
    Id: randomBytes(32).toString('hex'),
    Name: `/${o.name ?? 'app'}`,
    RestartCount: o.restarts ?? 0,
    Config: { Image: o.image ?? 'nginx:1.27' },
    State: {
      Status: status,
      Running: status === 'running' || status === 'paused' || status === 'restarting',
      Paused: status === 'paused',
      Restarting: status === 'restarting',
      OOMKilled: o.oomKilled === true,
      Dead: false,
      ExitCode: o.exitCode ?? 0,
      Error: o.error ?? '',
      StartedAt: status === 'created' ? '0001-01-01T00:00:00Z' : new Date(now - 3_600_000).toISOString(),
      FinishedAt: status === 'exited' ? new Date(now - 60_000).toISOString() : '0001-01-01T00:00:00Z',
      ...(o.health
        ? {
            Health: {
              Status: o.health,
              FailingStreak: o.failingStreak ?? 0,
              Log: [{ Start: new Date(now - 5_000).toISOString(), End: new Date(now - 4_900).toISOString(), ExitCode: o.health === 'healthy' ? 0 : 1, Output: o.lastOutput ?? (o.health === 'healthy' ? 'ok' : 'curl: (7) Failed to connect to localhost port 8080') }],
            },
          }
        : {}),
    },
  };
}

export interface DockerFake {
  /** `unix:///…` for socket fakes, else `http://127.0.0.1:port`. */
  endpoint: string;
  requests: string[];
  close(): Promise<void>;
}

const testDir = path.dirname(fileURLToPath(import.meta.url));

export async function fakeDocker(o: { containers: Record<string, Record<string, unknown>>; unix?: boolean; status?: number }): Promise<DockerFake> {
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json', 'api-version': '1.45', server: 'Docker/26.1.0 (linux)' });
      res.end(JSON.stringify(body));
    };
    if (o.status) return send(o.status, { message: 'client version 1.99 is too new' });
    const m = /^(?:\/v[\d.]+)?\/containers\/([^/]+)\/json$/.exec(req.url ?? '');
    if (!m) return send(404, { message: 'page not found' });
    const name = decodeURIComponent(m[1]!);
    const found = o.containers[name];
    if (!found) return send(404, { message: `No such container: ${name}` });
    send(200, found);
  });
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  let endpoint: string;
  let socketPath: string | undefined;
  if (o.unix) {
    socketPath = path.join(testDir, `.sock-${randomBytes(4).toString('hex')}`);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    endpoint = `unix://${socketPath}`;
  } else {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  }
  return {
    endpoint,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => {
          if (socketPath) {
            try {
              unlinkSync(socketPath);
            } catch {
              // already gone
            }
          }
          resolve();
        });
      }),
  };
}

// ---- Minecraft Java Edition (server list ping)

export interface MinecraftFakeOptions {
  version?: string;
  protocol?: number;
  online?: number;
  max?: number;
  motd?: unknown;
  sample?: string[];
  noPong?: boolean;
  /** Reply with this raw text instead of JSON. */
  raw?: string;
}

export function fakeMinecraftJava(o: MinecraftFakeOptions = {}): Promise<Fake> {
  return serve(async (w: Wire) => {
    await w.frame(mcPacketSize);
    await w.frame(mcPacketSize);
    const status = {
      version: { name: o.version ?? '1.21.1', protocol: o.protocol ?? 767 },
      players: { online: o.online ?? 7, max: o.max ?? 20, sample: (o.sample ?? ['alex', 'steve']).map((name, i) => ({ name, id: `00000000-0000-4000-8000-00000000000${i}` })) },
      description: o.motd ?? { text: '§6Vigil', extra: [{ text: ' test realm' }] },
    };
    w.write(mcPacket(0, mcString(o.raw ?? JSON.stringify(status))));
    if (o.noPong) return;
    w.write(await w.frame(mcPacketSize));
  });
}
