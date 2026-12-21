// Game servers: Steam (Source A2S_INFO over UDP) and Minecraft (Java status ping over TCP, Bedrock RakNet ping over UDP).
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { CheckOutcome } from '../../shared/types';
import { exchange, noReply } from './udp';
import { CheckError, cleanHost, fail, num, runProtocol, UdpConn, type ProtoCtx } from './util';
import { readVarint, varint } from './web';

type Cfg = Record<string, unknown>;

function minPlayers(c: Cfg, players: number): void {
  const min = num(c.minPlayers);
  if (min !== undefined && players < min) fail(`${players} player(s) online, fewer than the minimum of ${min}`);
}

// ---- Steam / Source

export const A2S_INFO = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x54]), Buffer.from('Source Engine Query\0', 'latin1')]);

export interface SteamInfo {
  protocol: number;
  name: string;
  map: string;
  folder: string;
  game: string;
  appId: number;
  players: number;
  maxPlayers: number;
  bots: number;
  serverType: string;
  environment: string;
  visibility: number;
  vac: boolean;
  version: string;
}

export function parseA2sInfo(m: Buffer): SteamInfo {
  let i = 5;
  const u8 = () => {
    if (i >= m.length) throw new CheckError('Truncated A2S_INFO reply');
    return m[i++]!;
  };
  const s = () => {
    const z = m.indexOf(0, i);
    if (z < 0) throw new CheckError('Truncated A2S_INFO reply');
    const v = m.toString('utf8', i, z);
    i = z + 1;
    return v;
  };
  const protocol = u8();
  const name = s();
  const map = s();
  const folder = s();
  const game = s();
  if (i + 2 > m.length) throw new CheckError('Truncated A2S_INFO reply');
  const appId = m.readUInt16LE(i);
  i += 2;
  const players = u8();
  const maxPlayers = u8();
  const bots = u8();
  const serverType = String.fromCharCode(u8());
  const environment = String.fromCharCode(u8());
  const visibility = u8();
  const vac = u8() === 1;
  if (appId === 2400) i += 3;
  const version = i < m.length ? s() : '';
  return { protocol, name, map, folder, game, appId, players, maxPlayers, bots, serverType, environment, visibility, vac, version };
}

const SERVER_TYPES: Record<string, string> = { d: 'dedicated', l: 'listen', p: 'SourceTV' };
const ENVIRONMENTS: Record<string, string> = { l: 'Linux', w: 'Windows', m: 'macOS', o: 'macOS' };

export function steamCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('steam', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await UdpConn.open(p, host, num(c.port) ?? 27015);
    const isHeader = (m: Buffer) => m.length >= 5 && m.readInt32LE(0) === -1;
    let reply: Buffer;
    try {
      p.sent('A2S_INFO');
      reply = await exchange(p, conn, A2S_INFO, (m) => isHeader(m) || (m.length >= 4 && m.readInt32LE(0) === -2));
      if (reply.readInt32LE(0) === -2) fail('The server answered with a split packet, which is not supported');
      if (reply[4] === 0x41) {
        p.received('challenge');
        p.sent('A2S_INFO with challenge');
        reply = await exchange(p, conn, Buffer.concat([A2S_INFO, reply.subarray(5, 9)]), (m) => isHeader(m) && m[4] !== 0x41);
      }
    } catch (err) {
      if (err instanceof CheckError && err.message.startsWith('Timeout')) fail(`No reply from ${host} within ${p.timeoutMs}ms (is the query port open?)`);
      noReply(err, 'Steam queries');
    }
    if (reply[4] === 0x6d) fail('The server answered in the obsolete GoldSource format');
    if (reply[4] !== 0x49) fail(`Unexpected reply type 0x${reply[4]!.toString(16)}`);
    const info = parseA2sInfo(reply);
    p.received(`A2S_INFO ${info.name}`);
    p.fact('Name', info.name, 'name');
    p.fact('Game', `${info.game}${info.appId ? ` (app ${info.appId})` : ''}`);
    p.result.game = info.game;
    p.fact('Map', info.map, 'map');
    p.fact('Players', `${info.players}/${info.maxPlayers}${info.bots ? ` (${info.bots} bots)` : ''}`);
    p.result.players = info.players;
    p.result.maxPlayers = info.maxPlayers;
    p.result.bots = info.bots;
    p.fact('Version', info.version, 'version');
    p.fact('Server', `${SERVER_TYPES[info.serverType] ?? info.serverType} on ${ENVIRONMENTS[info.environment] ?? info.environment}${info.visibility ? ', password protected' : ''}`);
    p.fact('VAC', info.vac ? 'secured' : 'not secured');
    p.result.vac = info.vac;
    minPlayers(c, info.players);
    return `${info.name} · ${info.map} · ${info.players}/${info.maxPlayers} players`;
  });
}

// ---- Minecraft

const MC_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');

export function mcPacket(id: number, body: Buffer): Buffer {
  const inner = Buffer.concat([varint(id), body]);
  return Buffer.concat([varint(inner.length), inner]);
}

export const mcString = (s: string) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([varint(b.length), b]);
};

export function mcPacketSize(b: Buffer): number {
  const [len, next] = readVarint(b, 0);
  if (next < 0) {
    if (b.length >= 5) throw new CheckError('Malformed Minecraft packet');
    return 0;
  }
  return next + len;
}

interface ChatComponent {
  text?: string;
  translate?: string;
  extra?: Array<ChatComponent | string>;
}

export function flattenMotd(d: unknown): string {
  if (typeof d === 'string') return d;
  if (!d || typeof d !== 'object') return '';
  if (Array.isArray(d)) return d.map(flattenMotd).join('');
  const c = d as ChatComponent;
  return `${c.text ?? c.translate ?? ''}${(c.extra ?? []).map(flattenMotd).join('')}`;
}

export const stripFormatting = (s: string) => s.replace(/§./g, '').replace(/\s+/g, ' ').trim();

interface JavaStatus {
  version?: { name?: string; protocol?: number };
  players?: { online?: number; max?: number; sample?: Array<{ name?: string }> };
  description?: unknown;
}

async function javaPing(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('minecraft', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const port = num(c.port) ?? 25565;
    const conn = await p.connect({ host, port });
    const port16 = Buffer.alloc(2);
    port16.writeUInt16BE(port);
    conn.write(Buffer.concat([mcPacket(0x00, Buffer.concat([varint(-1 >>> 0), mcString(host), port16, varint(1)])), mcPacket(0x00, Buffer.alloc(0))]));
    p.sent('Handshake (status) + Status Request');
    const res = await conn.frame(mcPacketSize);
    let [, at] = readVarint(res, 0);
    const [id, afterId] = readVarint(res, at);
    if (id !== 0x00) fail(`Unexpected packet 0x${id.toString(16)} (is this a Minecraft Java server?)`);
    const [jsonLen, jsonAt] = readVarint(res, afterId);
    at = jsonAt;
    let status: JavaStatus;
    try {
      status = JSON.parse(res.toString('utf8', at, at + jsonLen)) as JavaStatus;
    } catch {
      fail('The status response is not valid JSON');
    }
    p.received(`Status Response (${jsonLen} bytes)`);
    const t0 = performance.now();
    const payload = randomBytes(8);
    conn.write(mcPacket(0x01, payload));
    p.sent('Ping');
    try {
      const pong = await conn.frame(mcPacketSize);
      const [, pongAt] = readVarint(pong, 0);
      const [pongId, dataAt] = readVarint(pong, pongAt);
      if (pongId === 0x01 && pong.subarray(dataAt, dataAt + 8).equals(payload)) {
        p.received('Pong');
        p.fact('Ping (ms)', Math.round(performance.now() - t0));
      }
    } catch (err) {
      if (!(err instanceof CheckError)) throw err;
      p.note('· no pong (some servers close after the status response)');
    }
    const version = status.version?.name ?? '';
    const online = status.players?.online ?? 0;
    const max = status.players?.max ?? 0;
    const motd = stripFormatting(flattenMotd(status.description));
    p.fact('Version', version, 'version');
    p.fact('Protocol', status.version?.protocol, 'protocol');
    p.fact('Players', `${online}/${max}`);
    p.result.players = online;
    p.result.maxPlayers = max;
    const sample = (status.players?.sample ?? []).map((s) => s.name).filter(Boolean);
    if (sample.length) p.fact('Online now', sample.slice(0, 12).join(', '));
    p.fact('MOTD', motd, 'motd');
    minPlayers(c, online);
    return `${motd || 'Minecraft server'} · ${version} · ${online}/${max} players`.slice(0, 200);
  });
}

export function bedrockPing(guid: Buffer): Buffer {
  const time = Buffer.alloc(8);
  time.writeBigInt64BE(BigInt(Date.now()));
  return Buffer.concat([Buffer.from([0x01]), time, MC_MAGIC, guid]);
}

export function parseBedrockPong(m: Buffer): { edition: string; motd: string; protocol: number; version: string; players: number; maxPlayers: number; subMotd: string; gameMode: string } {
  if (m[0] !== 0x1c || m.length < 35) throw new CheckError('Unexpected RakNet reply');
  const len = m.readUInt16BE(33);
  const parts = m.toString('utf8', 35, 35 + len).split(';');
  return {
    edition: parts[0] ?? '',
    motd: parts[1] ?? '',
    protocol: Number(parts[2]) || 0,
    version: parts[3] ?? '',
    players: Number(parts[4]) || 0,
    maxPlayers: Number(parts[5]) || 0,
    subMotd: parts[7] ?? '',
    gameMode: parts[8] ?? '',
  };
}

function bedrock(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('minecraft', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await UdpConn.open(p, host, num(c.port) ?? 19132);
    let reply: Buffer;
    try {
      p.sent('Unconnected Ping');
      reply = await exchange(p, conn, bedrockPing(randomBytes(8)), (m) => m[0] === 0x1c);
    } catch (err) {
      if (err instanceof CheckError && err.message.startsWith('Timeout')) fail(`No reply from ${host} within ${p.timeoutMs}ms`);
      noReply(err, 'Bedrock pings');
    }
    const info = parseBedrockPong(reply);
    p.received(`Unconnected Pong ${info.edition}`);
    const motd = stripFormatting(info.motd);
    p.fact('Edition', info.edition === 'MCEE' ? 'Education' : 'Bedrock');
    p.fact('Version', info.version, 'version');
    p.fact('Protocol', info.protocol, 'protocol');
    p.fact('Players', `${info.players}/${info.maxPlayers}`);
    p.result.players = info.players;
    p.result.maxPlayers = info.maxPlayers;
    p.fact('MOTD', motd, 'motd');
    p.fact('Game mode', info.gameMode);
    minPlayers(c, info.players);
    return `${motd || 'Bedrock server'} · ${info.version} · ${info.players}/${info.maxPlayers} players`.slice(0, 200);
  });
}

export function minecraftCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return c.edition === 'bedrock' ? bedrock(c, ctx) : javaPing(c, ctx);
}
