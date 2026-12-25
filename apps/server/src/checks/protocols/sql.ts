// SQL databases: PostgreSQL (node-postgres), MySQL/MariaDB (wire protocol) and SQL Server (TDS pre-login).
import { createHash, publicEncrypt, constants as cryptoConstants } from 'node:crypto';
import tls from 'node:tls';
import pg from 'pg';
import type { CheckOutcome } from '../../shared/types';
import { cleanHost, compareValue, fail, num, printable, runProtocol, str, withDeadline, type Conn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;

function jsonValue(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `\\x${v.toString('hex')}`;
  if (typeof v === 'bigint') return v.toString();
  return v;
}

// ---- PostgreSQL

export function postgresCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('postgres', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const port = num(c.port) ?? 5432;
    const mode = c.ssl === 'require' || c.ssl === 'verify' ? c.ssl : 'disable';
    const user = str(c.username, 'postgres');
    const database = str(c.database, user);
    const query = str(c.query, 'SELECT 1').trim();
    const budget = Math.max(100, Math.floor(p.remaining()));
    const client = new pg.Client({
      host,
      port,
      user,
      database,
      password: str(c.password),
      ssl: mode === 'disable' ? false : mode === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true },
      connectionTimeoutMillis: budget,
      statement_timeout: budget,
      query_timeout: budget,
      application_name: 'opsvorn-check',
    });
    const params: Record<string, string> = {};
    client.connection.on('parameterStatus', (m: { parameterName: string; parameterValue: string }) => (params[m.parameterName] = m.parameterValue));
    client.on('error', () => {});
    p.track({ close: () => void client.end().catch(() => {}) });
    p.sent(`StartupMessage user=${user} database=${database}${mode !== 'disable' ? ' (after SSLRequest)' : ''}`);
    try {
      await withDeadline(p, client.connect());
    } catch (err) {
      throw pgError(err);
    }
    p.mark('connect');
    const stream = client.connection.stream;
    if (stream instanceof tls.TLSSocket) p.checkTls(stream, mode !== 'verify');
    p.received(`ReadyForQuery (server ${params.server_version ?? '?'})`);
    const version = params.server_version ?? '';
    p.fact('Server version', version, 'version');
    if (params.in_hot_standby === 'on') p.fact('Role', 'hot standby (read-only)');
    else if (params.in_hot_standby === 'off') p.fact('Role', 'primary');
    p.sent(`Query ${printable(query, 120)}`);
    let res: pg.QueryArrayResult | pg.QueryArrayResult[];
    try {
      res = (await withDeadline(p, client.query({ text: query, rowMode: 'array' }))) as pg.QueryArrayResult | pg.QueryArrayResult[];
    } catch (err) {
      throw pgError(err);
    }
    const last = Array.isArray(res) ? res[res.length - 1]! : res;
    const value = jsonValue(last.rows[0]?.[0]);
    const rows = last.rowCount ?? last.rows.length;
    p.received(`${last.command ?? 'OK'} ${rows} row(s)`);
    p.fact('Rows', rows, 'rows');
    p.fact('First value', value === undefined ? '' : value === null ? 'NULL' : value);
    p.result.value = value ?? null;
    await client.end().catch(() => {});
    const problem = compareValue(value, str(c.condition, 'exists'), c.expected);
    if (problem) fail(problem);
    return `${query.split(/\s+/)[0]?.toUpperCase() ?? 'Query'} returned ${value === undefined ? `${rows} row(s)` : JSON.stringify(value)}`.slice(0, 200);
  });
}

function pgError(err: unknown): Error {
  const e = err as Error & { code?: string; severity?: string };
  if (e?.severity && e.code) return new Error(`${e.message} (SQLSTATE ${e.code})`);
  if (e?.message === 'timeout expired' || e?.message === 'Connection terminated due to connection timeout') return new Error('Timeout while connecting');
  if (e?.message === 'Query read timeout') return new Error('Timeout while running the query');
  return e;
}

// ---- MySQL / MariaDB

const CAP = {
  LONG_PASSWORD: 0x1,
  LONG_FLAG: 0x4,
  CONNECT_WITH_DB: 0x8,
  PROTOCOL_41: 0x200,
  SSL: 0x800,
  TRANSACTIONS: 0x2000,
  SECURE_CONNECTION: 0x8000,
  MULTI_RESULTS: 0x20000,
  PLUGIN_AUTH: 0x80000,
  PLUGIN_AUTH_LENENC: 0x200000,
};

export const mysqlPacketSize = (b: Buffer) => (b.length >= 4 ? 4 + b.readUIntLE(0, 3) : 0);

export function mysqlPacket(seq: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUIntLE(payload.length, 0, 3);
  head[3] = seq & 0xff;
  return Buffer.concat([head, payload]);
}

const sha1 = (...b: Buffer[]) => createHash('sha1').update(Buffer.concat(b)).digest();
const sha256 = (...b: Buffer[]) => createHash('sha256').update(Buffer.concat(b)).digest();
const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((v, i) => v ^ b[i % b.length]!));

export function nativePasswordToken(password: string, scramble: Buffer): Buffer {
  if (!password) return Buffer.alloc(0);
  const h1 = sha1(Buffer.from(password, 'utf8'));
  return xor(h1, sha1(scramble.subarray(0, 20), sha1(h1)));
}

export function cachingSha2Token(password: string, scramble: Buffer): Buffer {
  if (!password) return Buffer.alloc(0);
  const h1 = sha256(Buffer.from(password, 'utf8'));
  return xor(h1, sha256(sha256(h1), scramble.subarray(0, 20)));
}

export class MyReader {
  off = 0;
  constructor(readonly b: Buffer) {}
  get done() {
    return this.off >= this.b.length;
  }
  u8() {
    return this.b[this.off++] ?? 0;
  }
  u16() {
    const v = this.b.readUInt16LE(this.off);
    this.off += 2;
    return v;
  }
  u32() {
    const v = this.b.readUInt32LE(this.off);
    this.off += 4;
    return v;
  }
  bytes(n: number) {
    const v = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  cstr() {
    let end = this.b.indexOf(0, this.off);
    if (end < 0) end = this.b.length;
    const v = this.b.subarray(this.off, end).toString('utf8');
    this.off = end + 1;
    return v;
  }
  lenenc(): number | null {
    const f = this.u8();
    if (f < 0xfb) return f;
    if (f === 0xfb) return null;
    if (f === 0xfc) return this.u16();
    if (f === 0xfd) {
      const v = this.b.readUIntLE(this.off, 3);
      this.off += 3;
      return v;
    }
    const v = Number(this.b.readBigUInt64LE(this.off));
    this.off += 8;
    return v;
  }
  lenencStr(): string | null {
    const n = this.lenenc();
    return n === null ? null : this.bytes(n).toString('utf8');
  }
  rest() {
    return this.bytes(this.b.length - this.off);
  }
}

function mysqlErr(payload: Buffer): never {
  const r = new MyReader(payload);
  r.u8();
  const code = r.u16();
  let rest = r.rest().toString('utf8');
  let state = '';
  if (rest.startsWith('#')) {
    state = rest.slice(1, 6);
    rest = rest.slice(6);
  }
  fail(`MySQL error ${code}${state ? ` (${state})` : ''}: ${rest}`);
}

const lenencInt = (n: number) => (n < 0xfb ? Buffer.from([n]) : Buffer.from([0xfc, n & 0xff, n >> 8]));
const NUMERIC_TYPES = new Set([0x01, 0x02, 0x03, 0x04, 0x05, 0x08, 0x09, 0x0d]);

export function mysqlCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('mysql', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const port = num(c.port) ?? 3306;
    const useTls = c.tls === true;
    const ignoreTls = c.ignoreTls === true;
    const user = str(c.username, 'root');
    const password = str(c.password);
    const database = str(c.database);
    const query = str(c.query, 'SELECT 1').trim();
    const conn = await p.connect({ host, port });
    let seq = 0;
    const read = async () => {
      const pkt = await conn.frame(mysqlPacketSize);
      seq = (pkt[3]! + 1) & 0xff;
      return pkt.subarray(4);
    };
    const send = (payload: Buffer) => conn.write(mysqlPacket(seq++, payload));

    const hs = await read();
    if (hs[0] === 0xff) mysqlErr(hs);
    if (hs[0] !== 10) fail(`Unsupported handshake protocol ${hs[0]} (is this a MySQL server?)`);
    const r = new MyReader(hs);
    r.u8();
    const version = r.cstr();
    const connectionId = r.u32();
    const part1 = r.bytes(8);
    r.u8();
    let caps = r.u16();
    r.u8();
    r.u16();
    caps |= r.u16() << 16;
    const authLen = r.u8();
    r.bytes(10);
    const part2 = caps & CAP.SECURE_CONNECTION ? r.bytes(Math.max(13, authLen - 8)) : Buffer.alloc(0);
    let plugin = caps & CAP.PLUGIN_AUTH ? r.cstr() : 'mysql_native_password';
    let scramble: Buffer = Buffer.concat([part1, part2]).subarray(0, 20);
    p.received(`Handshake v10 ${version} (connection ${connectionId}, ${plugin})`);
    p.fact('Server version', version, 'version');
    p.result.connectionId = connectionId;
    if (!(caps & CAP.PROTOCOL_41)) fail('Server does not speak protocol 4.1 (MySQL < 4.1 is not supported)');

    let flags = CAP.LONG_PASSWORD | CAP.LONG_FLAG | CAP.PROTOCOL_41 | CAP.TRANSACTIONS | CAP.SECURE_CONNECTION | CAP.MULTI_RESULTS | CAP.PLUGIN_AUTH | CAP.PLUGIN_AUTH_LENENC;
    if (database) flags |= CAP.CONNECT_WITH_DB;
    flags &= caps;
    const head = (f: number) => {
      const b = Buffer.alloc(32);
      b.writeUInt32LE(f >>> 0, 0);
      b.writeUInt32LE(16 * 1024 * 1024, 4);
      b[8] = 45;
      return b;
    };
    if (useTls) {
      if (!(caps & CAP.SSL)) fail('The server does not support TLS');
      flags |= CAP.SSL;
      send(head(flags));
      p.sent('SSLRequest');
      await conn.startTls({ host, ignoreTls });
      p.note('· TLS established');
    }
    const token = (name: string, salt: Buffer): Buffer => {
      if (name === 'mysql_native_password') return nativePasswordToken(password, salt);
      if (name === 'caching_sha2_password') return cachingSha2Token(password, salt);
      if (name === 'mysql_clear_password' || name === 'sha256_password') {
        if (!useTls && password) fail(`${name} sends the password in clear text; enable TLS`);
        return Buffer.from(`${password}\0`, 'utf8');
      }
      fail(`Unsupported authentication plugin ${name}`);
    };
    const auth = token(plugin, scramble);
    send(
      Buffer.concat([
        head(flags),
        Buffer.from(`${user}\0`, 'utf8'),
        flags & CAP.PLUGIN_AUTH_LENENC ? lenencInt(auth.length) : Buffer.from([auth.length]),
        auth,
        database ? Buffer.from(`${database}\0`, 'utf8') : Buffer.alloc(0),
        Buffer.from(`${plugin}\0`, 'utf8'),
      ]),
    );
    p.sent(`HandshakeResponse user=${user}${database ? ` db=${database}` : ''} (${plugin})`);

    for (;;) {
      const res = await read();
      if (res[0] === 0x00) break;
      if (res[0] === 0xff) mysqlErr(res);
      if (res[0] === 0xfe) {
        const sw = new MyReader(res);
        sw.u8();
        plugin = sw.cstr();
        scramble = sw.rest().subarray(0, 20);
        p.received(`AuthSwitchRequest ${plugin}`);
        send(token(plugin, scramble));
        continue;
      }
      if (res[0] === 0x01 && plugin === 'caching_sha2_password') {
        if (res[1] === 0x03) {
          p.received('fast auth success');
          continue;
        }
        if (res[1] === 0x04) {
          p.received('full authentication required');
          if (useTls) send(Buffer.from(`${password}\0`, 'utf8'));
          else {
            send(Buffer.from([0x02]));
            const key = await read();
            if (key[0] !== 0x01) fail('Could not obtain the server RSA public key');
            const pem = key.subarray(1).toString('utf8');
            send(publicEncrypt({ key: pem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, xor(Buffer.from(`${password}\0`, 'utf8'), scramble)));
            p.sent('password (RSA encrypted)');
          }
          continue;
        }
      }
      fail(`Unexpected authentication response 0x${res[0]?.toString(16)}`);
    }
    p.received('OK (authenticated)');
    p.fact('Authentication', `${user} via ${plugin}`);
    p.result.authPlugin = plugin;

    seq = 0;
    send(Buffer.concat([Buffer.from([0x03]), Buffer.from(query, 'utf8')]));
    p.sent(`COM_QUERY ${printable(query, 120)}`);
    const first = await read();
    let value: unknown;
    let rows = 0;
    if (first[0] === 0xff) mysqlErr(first);
    if (first[0] === 0x00) {
      const ok = new MyReader(first);
      ok.u8();
      rows = ok.lenenc() ?? 0;
      p.received(`OK ${rows} affected row(s)`);
    } else {
      const columns = new MyReader(first).lenenc() ?? 0;
      const types: number[] = [];
      for (let i = 0; i < columns; i++) {
        const def = new MyReader(await read());
        for (let j = 0; j < 4; j++) def.lenencStr();
        def.lenencStr();
        def.lenencStr();
        def.lenenc();
        def.u16();
        def.u32();
        types.push(def.u8());
      }
      const eof = await read();
      if (eof[0] !== 0xfe) fail('Malformed result set');
      for (;;) {
        const row = await read();
        if (row[0] === 0xfe && row.length < 9) break;
        if (row[0] === 0xff) mysqlErr(row);
        if (rows === 0) {
          const raw = new MyReader(row).lenencStr();
          value = raw !== null && NUMERIC_TYPES.has(types[0]!) && Number.isFinite(Number(raw)) && Math.abs(Number(raw)) <= Number.MAX_SAFE_INTEGER ? Number(raw) : raw;
        }
        rows++;
      }
      p.received(`${columns} column(s), ${rows} row(s)`);
    }
    p.fact('Rows', rows, 'rows');
    p.fact('First value', value === undefined ? '' : value === null ? 'NULL' : value);
    p.result.value = value ?? null;
    seq = 0;
    try {
      send(Buffer.from([0x01]));
    } catch {
      // closed
    }
    const problem = compareValue(value, str(c.condition, 'exists'), c.expected);
    if (problem) fail(problem);
    return `${version} · query returned ${value === undefined ? `${rows} row(s)` : JSON.stringify(value)}`.slice(0, 200);
  });
}

// ---- SQL Server (TDS pre-login)

const TDS_ENCRYPTION = ['off (login packet only)', 'on', 'not supported', 'required'];
const SQL_RELEASES: Record<number, string> = { 9: '2005', 10: '2008', 11: '2012', 12: '2014', 13: '2016', 14: '2017', 15: '2019', 16: '2022', 17: '2025' };

export function tdsPrelogin(): Buffer {
  const options: Array<[number, Buffer]> = [
    [0x00, Buffer.from([1, 0, 0, 0, 0, 0])],
    [0x01, Buffer.from([0x00])],
    [0x02, Buffer.from([0x00])],
    [0x03, Buffer.alloc(4)],
    [0x04, Buffer.from([0x00])],
  ];
  const headerLen = options.length * 5 + 1;
  const parts: Buffer[] = [];
  const data: Buffer[] = [];
  let offset = headerLen;
  for (const [token, value] of options) {
    const h = Buffer.alloc(5);
    h[0] = token;
    h.writeUInt16BE(offset, 1);
    h.writeUInt16BE(value.length, 3);
    parts.push(h);
    data.push(value);
    offset += value.length;
  }
  const payload = Buffer.concat([...parts, Buffer.from([0xff]), ...data]);
  const head = Buffer.from([0x12, 0x01, 0, 0, 0, 0, 1, 0]);
  head.writeUInt16BE(payload.length + 8, 2);
  return Buffer.concat([head, payload]);
}

export function parsePrelogin(payload: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer>();
  for (let i = 0; i + 5 <= payload.length && payload[i] !== 0xff; i += 5) {
    const off = payload.readUInt16BE(i + 1);
    const len = payload.readUInt16BE(i + 3);
    out.set(payload[i]!, payload.subarray(off, off + len));
  }
  return out;
}

async function tdsRead(conn: Conn, p: Probe): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (;;) {
    const pkt = await conn.frame((b) => (b.length >= 4 ? b.readUInt16BE(2) : 0));
    if (pkt.length < 8) fail('Malformed TDS packet');
    parts.push(pkt.subarray(8));
    if (pkt[1]! & 0x01) break;
    if (parts.length > 64) fail('TDS response too long');
  }
  p.received(`PRELOGIN response (${parts.reduce((n, b) => n + b.length, 0)} bytes)`);
  return Buffer.concat(parts);
}

export function mssqlCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('mssql', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await p.connect({ host, port: num(c.port) ?? 1433 });
    conn.write(tdsPrelogin());
    p.sent('PRELOGIN (version, encryption)');
    const opts = parsePrelogin(await tdsRead(conn, p));
    const v = opts.get(0x00);
    if (!v || v.length < 6) fail('No version in the pre-login response (is this SQL Server?)');
    const version = `${v[0]}.${v[1]}.${v.readUInt16BE(2)}`;
    const release = SQL_RELEASES[v[0]!];
    const encryption = TDS_ENCRYPTION[opts.get(0x01)?.[0] ?? 2] ?? 'unknown';
    p.fact('Version', `${version}${release ? ` (SQL Server ${release}${v[0] === 10 && v[1]! >= 50 ? ' R2' : ''})` : ''}`);
    p.result.version = version;
    p.fact('Encryption', encryption, 'encryption');
    const instance = opts.get(0x02);
    if (instance && instance.length > 1) p.fact('Instance', instance.toString('latin1').replace(/\0+$/, ''));
    if (c.requireEncryption === true && encryption === 'not supported') fail('The server does not support encryption');
    return `SQL Server ${version}${release ? ` (${release})` : ''}, encryption ${encryption}`;
  });
}
