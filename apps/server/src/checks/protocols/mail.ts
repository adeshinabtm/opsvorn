// Line-based text protocols: SMTP, IMAP, POP3 and FTP (with STARTTLS-style upgrades and optional login).
import type { CheckOutcome } from '../../shared/types';
import { cleanHost, fail, num, printable, runProtocol, str, type Conn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;
type Security = 'none' | 'starttls' | 'tls';

interface CodedReply {
  code: number;
  lines: string[];
}

/** Reads an SMTP/FTP style reply: `250-first`, `250-more`, `250 last` (FTP may put free text in between). */
async function codedReply(conn: Conn, p: Probe, ftp = false): Promise<CodedReply> {
  const lines: string[] = [];
  let code = 0;
  for (;;) {
    const line = await conn.line();
    p.received(line);
    const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
    if (!m) {
      if (ftp && code) {
        lines.push(line.trim());
        continue;
      }
      fail(`Unexpected reply: ${printable(line)}`);
    }
    if (!code) code = Number(m[1]);
    lines.push(m[3]!.trim());
    if (Number(m[1]) === code && m[2] !== '-') return { code, lines };
  }
}

async function command(conn: Conn, p: Probe, cmd: string, shown = cmd, ftp = false): Promise<CodedReply> {
  conn.write(`${cmd}\r\n`);
  p.sent(shown);
  return codedReply(conn, p, ftp);
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

function security(c: Cfg, def: Security): Security {
  return c.security === 'tls' || c.security === 'starttls' || c.security === 'none' ? c.security : def;
}

// ---- SMTP

export function smtpCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('smtp', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const sec = security(c, 'starttls');
    const port = num(c.port) ?? (sec === 'tls' ? 465 : sec === 'starttls' ? 587 : 25);
    const ignoreTls = c.ignoreTls === true;
    const conn = await p.connect({ host, port, tls: sec === 'tls', ignoreTls });
    const banner = await codedReply(conn, p);
    p.fact('Banner', banner.lines.join(' '), 'banner');
    if (banner.code !== 220) fail(`Server refused the connection: ${banner.code} ${banner.lines.join(' ')}`);
    const name = str(c.ehloName, 'opsvorn.com');
    const ehlo = async () => {
      const r = await command(conn, p, `EHLO ${name}`);
      if (r.code !== 250) {
        const helo = await command(conn, p, `HELO ${name}`);
        if (helo.code !== 250) fail(`EHLO/HELO rejected: ${helo.code} ${helo.lines.join(' ')}`);
        return [] as string[];
      }
      return r.lines.slice(1).map((l) => l.trim());
    };
    let ext = await ehlo();
    if (sec === 'starttls') {
      if (!ext.some((e) => /^STARTTLS\b/i.test(e))) fail('STARTTLS is not offered by the server');
      const r = await command(conn, p, 'STARTTLS');
      if (r.code !== 220) fail(`STARTTLS failed: ${r.code} ${r.lines.join(' ')}`);
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
      ext = await ehlo();
    }
    p.fact('Extensions', ext.map((e) => e.split(' ')[0]).join(', '), undefined);
    p.result.extensions = ext;
    const authLine = ext.find((e) => /^AUTH[ =]/i.test(e));
    const mechanisms = authLine ? authLine.slice(5).trim().toUpperCase().split(/\s+/) : [];
    if (mechanisms.length) p.fact('AUTH mechanisms', mechanisms.join(' '));
    const user = str(c.username);
    if (user) {
      const pass = str(c.password);
      let r: CodedReply;
      if (mechanisms.includes('PLAIN') || !mechanisms.includes('LOGIN')) {
        r = await command(conn, p, `AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, 'AUTH PLAIN ••••••••');
      } else {
        r = await command(conn, p, 'AUTH LOGIN');
        if (r.code === 334) r = await command(conn, p, b64(user), b64(user));
        if (r.code === 334) r = await command(conn, p, b64(pass), '••••••••');
      }
      p.fact('Authentication', r.code === 235 ? `accepted for ${user}` : `${r.code} ${r.lines.join(' ')}`, 'auth');
      if (r.code !== 235) fail(`Authentication failed: ${r.code} ${r.lines.join(' ')}`);
    }
    try {
      await command(conn, p, 'QUIT');
    } catch {
      // servers may close right away
    }
    return `${banner.code} ${banner.lines[0]?.split(' ')[0] ?? ''} ready${sec !== 'none' ? ' over TLS' : ''}${user ? ', authenticated' : ''}`.replace('  ', ' ');
  });
}

// ---- IMAP

export function imapQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function imapCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('imap', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const sec = security(c, 'tls');
    const port = num(c.port) ?? (sec === 'tls' ? 993 : 143);
    const ignoreTls = c.ignoreTls === true;
    const conn = await p.connect({ host, port, tls: sec === 'tls', ignoreTls });
    const greeting = await conn.line();
    p.received(greeting);
    p.fact('Greeting', greeting.replace(/^\*\s+/, ''), 'greeting');
    if (/^\*\s+BYE/i.test(greeting)) fail(`Server refused: ${greeting}`);
    if (!/^\*\s+(OK|PREAUTH)/i.test(greeting)) fail(`Unexpected greeting: ${printable(greeting)}`);
    let n = 0;
    const cmd = async (text: string, shown = text) => {
      const tag = `v${++n}`;
      conn.write(`${tag} ${text}\r\n`);
      p.sent(`${tag} ${shown}`);
      const untagged: string[] = [];
      for (;;) {
        const line = await conn.line();
        p.received(line);
        if (line.startsWith(`${tag} `)) {
          const [, status = '', rest = ''] = /^\S+\s+(\S+)\s*(.*)$/.exec(line) ?? [];
          return { ok: status.toUpperCase() === 'OK', status: status.toUpperCase(), text: rest, untagged };
        }
        untagged.push(line);
      }
    };
    const capabilities = async () => {
      const r = await cmd('CAPABILITY');
      const line = r.untagged.find((l) => /^\*\s+CAPABILITY\s/i.test(l)) ?? '';
      return line.replace(/^\*\s+CAPABILITY\s+/i, '').split(/\s+/).filter(Boolean);
    };
    let caps = await capabilities();
    if (sec === 'starttls') {
      if (!caps.some((x) => x.toUpperCase() === 'STARTTLS')) fail('STARTTLS is not offered by the server');
      const r = await cmd('STARTTLS');
      if (!r.ok) fail(`STARTTLS failed: ${r.status} ${r.text}`);
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
      caps = await capabilities();
    }
    p.fact('Capabilities', caps.join(' '), undefined);
    p.result.capabilities = caps;
    const user = str(c.username);
    if (user) {
      if (caps.some((x) => x.toUpperCase() === 'LOGINDISABLED')) fail('The server disables LOGIN on this connection (use TLS)');
      const r = await cmd(`LOGIN ${imapQuote(user)} ${imapQuote(str(c.password))}`, `LOGIN ${imapQuote(user)} ••••••••`);
      if (!r.ok) fail(`Login failed: ${r.status} ${r.text}`);
      p.fact('Login', `accepted for ${user}`);
      const mailbox = str(c.mailbox);
      if (mailbox) {
        const ex = await cmd(`EXAMINE ${imapQuote(mailbox)}`);
        if (!ex.ok) fail(`EXAMINE ${mailbox} failed: ${ex.status} ${ex.text}`);
        const exists = ex.untagged.map((l) => /^\*\s+(\d+)\s+EXISTS/i.exec(l)?.[1]).find(Boolean);
        p.fact(`${mailbox} messages`, exists ?? '0');
        p.result.messages = Number(exists ?? 0);
      }
    }
    try {
      await cmd('LOGOUT');
    } catch {
      // closed by the server
    }
    return `IMAP ready${sec !== 'none' ? ' over TLS' : ''}${user ? ', logged in' : ''} in ${p.elapsed()}ms`;
  });
}

// ---- POP3

export function pop3Check(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('pop3', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const sec = security(c, 'tls');
    const port = num(c.port) ?? (sec === 'tls' ? 995 : 110);
    const ignoreTls = c.ignoreTls === true;
    const conn = await p.connect({ host, port, tls: sec === 'tls', ignoreTls });
    const greeting = await conn.line();
    p.received(greeting);
    p.fact('Greeting', greeting.replace(/^\+OK\s*/i, ''), 'greeting');
    if (!/^\+OK/i.test(greeting)) fail(`Server refused: ${printable(greeting)}`);
    const cmd = async (text: string, shown = text) => {
      conn.write(`${text}\r\n`);
      p.sent(shown);
      const line = await conn.line();
      p.received(line);
      return { ok: /^\+OK/i.test(line), text: line.replace(/^[+-]\S+\s*/, '') };
    };
    const capa = async () => {
      const r = await cmd('CAPA');
      if (!r.ok) return [] as string[];
      const out: string[] = [];
      for (;;) {
        const line = await conn.line();
        if (line === '.') break;
        out.push(line.replace(/^\.\./, '.'));
      }
      p.received(`(${out.length} capabilities)`);
      return out;
    };
    let caps = await capa();
    if (sec === 'starttls') {
      if (!caps.some((x) => /^STLS$/i.test(x))) fail('STLS is not offered by the server');
      const r = await cmd('STLS');
      if (!r.ok) fail(`STLS failed: ${r.text}`);
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
      caps = await capa();
    }
    p.fact('Capabilities', caps.join(', '), undefined);
    p.result.capabilities = caps;
    const user = str(c.username);
    if (user) {
      const u = await cmd(`USER ${user}`);
      if (!u.ok) fail(`USER rejected: ${u.text}`);
      const pw = await cmd(`PASS ${str(c.password)}`, 'PASS ••••••••');
      if (!pw.ok) fail(`Login failed: ${pw.text}`);
      p.fact('Login', `accepted for ${user}`);
      const stat = await cmd('STAT');
      const m = /^(\d+)\s+(\d+)/.exec(stat.text);
      if (stat.ok && m) {
        p.fact('Mailbox', `${m[1]} message(s), ${m[2]} bytes`);
        p.result.messages = Number(m[1]);
        p.result.sizeBytes = Number(m[2]);
      }
    }
    try {
      await cmd('QUIT');
    } catch {
      // closed by the server
    }
    return `POP3 ready${sec !== 'none' ? ' over TLS' : ''}${user ? ', logged in' : ''} in ${p.elapsed()}ms`;
  });
}

// ---- FTP

export function ftpCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('ftp', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const sec = c.security === 'explicit' || c.security === 'implicit' ? c.security : 'none';
    const port = num(c.port) ?? (sec === 'implicit' ? 990 : 21);
    const ignoreTls = c.ignoreTls === true;
    const conn = await p.connect({ host, port, tls: sec === 'implicit', ignoreTls });
    const banner = await codedReply(conn, p, true);
    p.fact('Banner', banner.lines.join(' '), 'banner');
    if (banner.code !== 220) fail(`Server not ready: ${banner.code} ${banner.lines.join(' ')}`);
    const feat = await command(conn, p, 'FEAT', 'FEAT', true);
    const features = feat.code === 211 ? feat.lines.slice(1, -1).map((l) => l.trim()).filter(Boolean) : [];
    if (sec === 'explicit') {
      const r = await command(conn, p, 'AUTH TLS', 'AUTH TLS', true);
      if (r.code !== 234) fail(`AUTH TLS refused: ${r.code} ${r.lines.join(' ')}`);
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
    }
    p.fact('Features', features.join(', '), undefined);
    p.result.features = features;
    const user = str(c.username);
    if (user) {
      let r = await command(conn, p, `USER ${user}`, `USER ${user}`, true);
      if (r.code === 331 || r.code === 332) r = await command(conn, p, `PASS ${str(c.password)}`, 'PASS ••••••••', true);
      if (r.code !== 230 && r.code !== 202) fail(`Login failed: ${r.code} ${r.lines.join(' ')}`);
      p.fact('Login', `accepted for ${user}`);
      const syst = await command(conn, p, 'SYST', 'SYST', true);
      if (syst.code === 215) p.fact('System', syst.lines.join(' '), 'system');
      const pwd = await command(conn, p, 'PWD', 'PWD', true);
      const dir = /"((?:[^"]|"")*)"/.exec(pwd.lines.join(' '))?.[1]?.replace(/""/g, '"');
      if (pwd.code === 257 && dir) p.fact('Working directory', dir, 'cwd');
    }
    try {
      await command(conn, p, 'QUIT', 'QUIT', true);
    } catch {
      // closed by the server
    }
    return `FTP ready${sec !== 'none' ? ' over TLS' : ''}${user ? ', logged in' : ''} in ${p.elapsed()}ms`;
  });
}
