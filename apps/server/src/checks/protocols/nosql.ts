// Key-value and document stores: Redis (RESP) and MongoDB (OP_MSG + BSON, SCRAM auth).
import { createHash } from 'node:crypto';
import type { CheckOutcome } from '../../shared/types';
import { ScramClient } from './scram';
import { CheckError, cleanHost, compareValue, fail, num, printable, runProtocol, str, type Conn, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;
const MASK = '••••••••';

// ---- Redis

export class RespError {
  constructor(readonly message: string) {}
}
export type Resp = string | number | null | RespError | Resp[];

export function respCommand(args: string[]): Buffer {
  let out = `*${args.length}\r\n`;
  for (const a of args) out += `$${Buffer.byteLength(a, 'utf8')}\r\n${a}\r\n`;
  return Buffer.from(out, 'utf8');
}

export async function readResp(conn: Conn, depth = 0): Promise<Resp> {
  const line = await conn.line(1024 * 1024);
  const kind = line[0];
  const rest = line.slice(1);
  const bulk = async () => {
    const n = Number(rest);
    if (!Number.isInteger(n) || n < 0) return null;
    return (await conn.read(n + 2)).subarray(0, n).toString('utf8');
  };
  const many = async (n: number) => {
    if (depth > 8) fail('Redis reply nested too deeply');
    const out: Resp[] = [];
    for (let i = 0; i < n; i++) out.push(await readResp(conn, depth + 1));
    return out;
  };
  switch (kind) {
    case '+':
      return rest;
    case '-':
      return new RespError(rest);
    case ':':
    case ',':
      return Number(rest);
    case '(':
      return rest;
    case '#':
      return rest === 't' ? 1 : 0;
    case '_':
      return null;
    case '$':
      return bulk();
    case '=':
      return ((await bulk()) ?? '').replace(/^[a-z]{3}:/, '');
    case '!':
      return new RespError((await bulk()) ?? '');
    case '*':
    case '~':
    case '>':
      return Number(rest) < 0 ? null : many(Number(rest));
    case '%':
      return many(Number(rest) * 2);
    default:
      fail(`Unexpected Redis reply: ${printable(line, 80)} (is this a Redis server?)`);
  }
}

export function parseInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of text.split(/\r?\n/)) {
    const i = l.indexOf(':');
    if (i > 0 && !l.startsWith('#')) out[l.slice(0, i)] = l.slice(i + 1).trim();
  }
  return out;
}

const LENGTH_BY_TYPE: Record<string, string> = { list: 'LLEN', set: 'SCARD', zset: 'ZCARD', hash: 'HLEN', stream: 'XLEN' };

export function redisCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('redis', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await p.connect({ host, port: num(c.port) ?? 6379, tls: c.tls === true, ignoreTls: c.ignoreTls === true });
    const cmd = async (args: string[], shown?: string): Promise<Resp> => {
      conn.write(respCommand(args));
      p.sent(shown ?? args.join(' '));
      const reply = await readResp(conn);
      p.received(reply instanceof RespError ? `-${reply.message}` : typeof reply === 'string' ? printable(reply.split('\n')[0] ?? '', 120) : Array.isArray(reply) ? `(${reply.length} items)` : String(reply));
      return reply;
    };
    const username = str(c.username);
    const password = str(c.password);
    if (password) {
      const r = await cmd(username ? ['AUTH', username, password] : ['AUTH', password], `AUTH ${username ? `${username} ` : ''}${MASK}`);
      if (r instanceof RespError) fail(`Authentication failed: ${r.message}`);
    }
    const db = num(c.database);
    if (db) {
      const r = await cmd(['SELECT', String(db)]);
      if (r instanceof RespError) fail(`SELECT ${db} failed: ${r.message}`);
    }
    const pong = await cmd(['PING']);
    if (pong instanceof RespError) fail(pong.message.startsWith('NOAUTH') ? 'Authentication required (set a password)' : `PING failed: ${pong.message}`);
    if (pong !== 'PONG') fail(`Unexpected PING reply ${printable(String(pong), 60)}`);

    const infoReply = await cmd(['INFO']);
    const info = typeof infoReply === 'string' ? parseInfo(infoReply) : {};
    const product = info.valkey_version ? 'Valkey' : info.dragonfly_version ? 'Dragonfly' : info.redis_version ? 'Redis' : 'Redis-compatible';
    const version = info.valkey_version ?? info.dragonfly_version ?? info.redis_version;
    p.fact('Server', version ? `${product} ${version}` : product);
    p.result.version = version ?? null;
    p.fact('Role', info.role === 'slave' ? 'replica' : info.role, 'role');
    p.fact('Clients', info.connected_clients ? Number(info.connected_clients) : undefined, 'connectedClients');
    p.fact('Memory', info.used_memory_human, 'usedMemory');
    p.fact('Uptime (s)', info.uptime_in_seconds ? Number(info.uptime_in_seconds) : undefined, 'uptimeSeconds');
    if (info.master_link_status) p.fact('Replication link', info.master_link_status);
    if (info.loading === '1') fail('Server is still loading the dataset');
    if (info.role === 'slave' && info.master_link_status === 'down') fail('Replica has lost its link to the primary');

    const key = str(c.key);
    let value: unknown;
    if (key) {
      const got = await cmd(['GET', key]);
      if (got instanceof RespError) {
        if (!got.message.startsWith('WRONGTYPE')) fail(`GET ${key} failed: ${got.message}`);
        const type = await cmd(['TYPE', key]);
        const lenCmd = typeof type === 'string' ? LENGTH_BY_TYPE[type] : undefined;
        if (!lenCmd) fail(`Key ${key} holds a ${String(type)}, which has no value or length`);
        const len = await cmd([lenCmd, key]);
        if (len instanceof RespError) fail(`${lenCmd} ${key} failed: ${len.message}`);
        value = len;
        p.fact(`Length of ${key}`, len);
      } else {
        value = typeof got === 'string' && got.trim() !== '' && Number.isFinite(Number(got)) ? Number(got) : got;
        p.fact(`Value of ${key}`, got === null ? '(nil)' : got);
      }
      p.result.value = value ?? null;
    }
    try {
      conn.write(respCommand(['QUIT']));
    } catch {
      // closed
    }
    if (key) {
      const problem = compareValue(value, str(c.condition, 'exists'), c.expected);
      if (problem) fail(key && value === null ? `Key ${key} does not exist` : problem);
    }
    return `PONG from ${version ? `${product} ${version}` : product}${info.role ? ` (${info.role === 'slave' ? 'replica' : info.role})` : ''}${key ? ` · ${key} = ${printable(String(value), 60)}` : ''}`;
  });
}

// ---- BSON (just enough for commands and replies)

export type BsonValue = number | bigint | string | boolean | null | Buffer | Date | BsonValue[] | { [k: string]: BsonValue };

function cstring(s: string): Buffer {
  return Buffer.from(`${s}\0`, 'utf8');
}

export function bsonEncode(doc: Record<string, BsonValue>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(doc)) {
    if (v === undefined) continue;
    const name = cstring(k);
    if (v === null) parts.push(Buffer.from([0x0a]), name);
    else if (typeof v === 'boolean') parts.push(Buffer.from([0x08]), name, Buffer.from([v ? 1 : 0]));
    else if (typeof v === 'bigint') {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(v);
      parts.push(Buffer.from([0x12]), name, b);
    } else if (typeof v === 'number') {
      if (Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff) {
        const b = Buffer.alloc(4);
        b.writeInt32LE(v);
        parts.push(Buffer.from([0x10]), name, b);
      } else {
        const b = Buffer.alloc(8);
        b.writeDoubleLE(v);
        parts.push(Buffer.from([0x01]), name, b);
      }
    } else if (typeof v === 'string') {
      const s = Buffer.from(v, 'utf8');
      const len = Buffer.alloc(4);
      len.writeInt32LE(s.length + 1);
      parts.push(Buffer.from([0x02]), name, len, s, Buffer.from([0]));
    } else if (Buffer.isBuffer(v)) {
      const len = Buffer.alloc(4);
      len.writeInt32LE(v.length);
      parts.push(Buffer.from([0x05]), name, len, Buffer.from([0]), v);
    } else if (v instanceof Date) {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(BigInt(v.getTime()));
      parts.push(Buffer.from([0x09]), name, b);
    } else if (Array.isArray(v)) {
      parts.push(Buffer.from([0x04]), name, bsonEncode(Object.fromEntries(v.map((x, i) => [String(i), x]))));
    } else parts.push(Buffer.from([0x03]), name, bsonEncode(v));
  }
  const body = Buffer.concat(parts);
  const out = Buffer.alloc(body.length + 5);
  out.writeInt32LE(out.length);
  body.copy(out, 4);
  return out;
}

export function bsonDecode(buf: Buffer, start = 0, depth = 0): Record<string, BsonValue> {
  if (depth > 32) throw new CheckError('BSON nested too deeply');
  const size = buf.readInt32LE(start);
  const end = start + size - 1;
  if (size < 5 || end >= buf.length + 0 || buf[end] !== 0) throw new CheckError('Malformed BSON document');
  const out: Record<string, BsonValue> = {};
  let i = start + 4;
  const cstr = () => {
    const z = buf.indexOf(0, i);
    if (z < 0 || z > end) throw new CheckError('Malformed BSON string');
    const s = buf.toString('utf8', i, z);
    i = z + 1;
    return s;
  };
  const string = () => {
    const n = buf.readInt32LE(i);
    const s = buf.toString('utf8', i + 4, i + 4 + n - 1);
    i += 4 + n;
    return s;
  };
  while (i < end) {
    const type = buf[i++]!;
    const key = cstr();
    let v: BsonValue;
    switch (type) {
      case 0x01:
        v = buf.readDoubleLE(i);
        i += 8;
        break;
      case 0x02:
      case 0x0d:
      case 0x0e:
        v = string();
        break;
      case 0x03:
      case 0x04: {
        const doc = bsonDecode(buf, i, depth + 1);
        i += buf.readInt32LE(i);
        v = type === 0x04 ? Object.values(doc) : doc;
        break;
      }
      case 0x05: {
        const n = buf.readInt32LE(i);
        v = Buffer.from(buf.subarray(i + 5, i + 5 + n));
        i += 5 + n;
        break;
      }
      case 0x06:
      case 0x0a:
      case 0x7f:
      case 0xff:
        v = null;
        break;
      case 0x07:
        v = buf.toString('hex', i, i + 12);
        i += 12;
        break;
      case 0x08:
        v = buf[i++] === 1;
        break;
      case 0x09:
        v = new Date(Number(buf.readBigInt64LE(i)));
        i += 8;
        break;
      case 0x0b:
        v = `/${cstr()}/${cstr()}`;
        break;
      case 0x0c:
        v = string();
        i += 12;
        break;
      case 0x0f: {
        const total = buf.readInt32LE(i);
        v = buf.toString('utf8', i + 8, i + 8 + buf.readInt32LE(i + 4) - 1);
        i += total;
        break;
      }
      case 0x10:
        v = buf.readInt32LE(i);
        i += 4;
        break;
      case 0x11:
        v = { t: buf.readUInt32LE(i + 4), i: buf.readUInt32LE(i) };
        i += 8;
        break;
      case 0x12: {
        const n = buf.readBigInt64LE(i);
        v = n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
        i += 8;
        break;
      }
      case 0x13:
        v = buf.toString('hex', i, i + 16);
        i += 16;
        break;
      default:
        throw new CheckError(`Unsupported BSON type 0x${type.toString(16)}`);
    }
    out[key] = v;
  }
  return out;
}

// ---- MongoDB

export const opMsgSize = (b: Buffer) => (b.length >= 4 ? b.readInt32LE(0) : 0);

export function opMsg(requestId: number, doc: Record<string, BsonValue>): Buffer {
  const body = bsonEncode(doc);
  const head = Buffer.alloc(21);
  head.writeInt32LE(21 + body.length, 0);
  head.writeInt32LE(requestId, 4);
  head.writeInt32LE(0, 8);
  head.writeInt32LE(2013, 12);
  head.writeUInt32LE(0, 16);
  head[20] = 0;
  return Buffer.concat([head, body]);
}

export function parseOpMsg(frame: Buffer): { responseTo: number; doc: Record<string, BsonValue> } {
  const opCode = frame.readInt32LE(12);
  if (opCode === 1) {
    // OP_REPLY (legacy servers): flags(4) cursorId(8) startingFrom(4) numberReturned(4) docs
    return { responseTo: frame.readInt32LE(8), doc: bsonDecode(frame, 36) };
  }
  if (opCode !== 2013) throw new CheckError(`Unexpected MongoDB opcode ${opCode}`);
  const flags = frame.readUInt32LE(16);
  const end = flags & 1 ? frame.length - 4 : frame.length;
  let i = 20;
  while (i < end) {
    const kind = frame[i++];
    if (kind === 0) return { responseTo: frame.readInt32LE(8), doc: bsonDecode(frame, i) };
    i += frame.readInt32LE(i);
  }
  throw new CheckError('MongoDB reply has no body');
}

interface MongoReply {
  ok?: number;
  errmsg?: string;
  code?: number;
  codeName?: string;
  [k: string]: BsonValue | undefined;
}

export function mongodbCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('mongodb', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await p.connect({ host, port: num(c.port) ?? 27017, tls: c.tls === true, ignoreTls: c.ignoreTls === true });
    let requestId = 0;
    const run = async (doc: Record<string, BsonValue>, shown: string, allowError = false): Promise<MongoReply> => {
      const id = ++requestId;
      conn.write(opMsg(id, doc));
      p.sent(shown);
      for (;;) {
        const frame = await conn.frame(opMsgSize);
        const reply = parseOpMsg(frame);
        if (reply.responseTo !== id) continue;
        const r = reply.doc as MongoReply;
        if (r.ok !== 1) {
          p.received(`error ${r.codeName ?? r.code ?? ''}: ${r.errmsg ?? 'command failed'}`);
          if (!allowError) fail(`${String(r.errmsg ?? 'Command failed')}${r.codeName ? ` (${r.codeName})` : r.code ? ` (code ${r.code})` : ''}`);
        } else p.received('ok');
        return r;
      }
    };
    const username = str(c.username);
    const password = str(c.password);
    const authSource = str(c.authSource, 'admin');
    const helloDoc: Record<string, BsonValue> = {
      client: { application: { name: 'Opsvorn' }, driver: { name: 'opsvorn', version: '1' }, os: { type: process.platform } },
      $db: 'admin',
    };
    if (username) helloDoc.saslSupportedMechs = `${authSource}.${username}`;
    let hello = await run({ hello: 1, ...helloDoc }, 'hello', true);
    if (hello.ok !== 1 && hello.code === 59) hello = await run({ isMaster: 1, ...helloDoc }, 'isMaster (legacy)', true);
    if (hello.ok !== 1) fail(`Handshake failed: ${String(hello.errmsg ?? 'unknown error')}`);
    const mongos = hello.msg === 'isdbgrid';
    const primary = hello.isWritablePrimary === true || hello.ismaster === true;
    const setName = typeof hello.setName === 'string' ? hello.setName : undefined;
    p.fact('Topology', mongos ? 'mongos router' : setName ? `replica set ${setName}` : 'standalone');
    p.fact('Role', mongos ? 'router' : primary ? 'primary' : hello.secondary === true ? 'secondary' : hello.arbiterOnly === true ? 'arbiter' : 'other');
    p.result.primary = primary;
    p.result.secondary = hello.secondary === true;
    p.result.setName = setName ?? null;
    p.result.maxWireVersion = hello.maxWireVersion ?? null;

    if (username) {
      const mechs = Array.isArray(hello.saslSupportedMechs) ? (hello.saslSupportedMechs as string[]) : [];
      const mechanism = mechs.includes('SCRAM-SHA-256') || !mechs.includes('SCRAM-SHA-1') ? 'SCRAM-SHA-256' : 'SCRAM-SHA-1';
      const secret = mechanism === 'SCRAM-SHA-1' ? createHash('md5').update(`${username}:mongo:${password}`).digest('hex') : password;
      const scram = new ScramClient(mechanism === 'SCRAM-SHA-1' ? 'sha1' : 'sha256', username, secret);
      const start = await run({ saslStart: 1, mechanism, payload: Buffer.from(scram.first()), autoAuthorize: 1, options: { skipEmptyExchange: true }, $db: authSource }, `saslStart ${mechanism} (${username})`, true);
      if (start.ok !== 1) fail(start.code === 18 ? `Authentication failed for ${username}` : `Authentication failed: ${String(start.errmsg)}`);
      const conversationId = start.conversationId ?? 1;
      const serverFirst = Buffer.isBuffer(start.payload) ? start.payload.toString('utf8') : '';
      const next = await run({ saslContinue: 1, conversationId, payload: Buffer.from(scram.final(serverFirst)), $db: authSource }, 'saslContinue (proof)', true);
      if (next.ok !== 1) fail(next.code === 18 ? `Authentication failed for ${username} (wrong password?)` : `Authentication failed: ${String(next.errmsg)}`);
      scram.verify(Buffer.isBuffer(next.payload) ? next.payload.toString('utf8') : '');
      if (next.done !== true) {
        const last = await run({ saslContinue: 1, conversationId, payload: Buffer.alloc(0), $db: authSource }, 'saslContinue', true);
        if (last.ok !== 1) fail(`Authentication failed: ${String(last.errmsg)}`);
      }
      p.fact('Authenticated', `${username} via ${mechanism}`);
    }

    const build = await run({ buildInfo: 1, $db: 'admin' }, 'buildInfo', true);
    const version = typeof build.version === 'string' ? build.version : undefined;
    p.fact('Version', version, 'version');
    await run({ ping: 1, $db: 'admin' }, 'ping');
    if (c.requirePrimary === true && !primary && !mongos) fail(`Node is not the primary${setName ? ` of ${setName}` : ''}${typeof hello.primary === 'string' ? ` (primary is ${hello.primary})` : ''}`);
    return `MongoDB ${version ?? ''} ${mongos ? 'router' : primary ? 'primary' : hello.secondary === true ? 'secondary' : 'node'}${setName ? ` of ${setName}` : ''} answered ping`.replace(/\s+/g, ' ');
  });
}
