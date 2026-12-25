// A small SNMP v1/v2c client over one UDP socket per address family: GET, GETNEXT, GETBULK and
// table walks, with request ids, timeouts and retransmissions.
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { waitText } from '../../lib/util';
import {
  BerError,
  compareOids,
  decodeMessage,
  encodeMessage,
  ERROR_STATUS,
  isTrapV1,
  oidUnder,
  PDU,
  SNMP_VERSION,
  V,
  type SnmpRequestPdu,
  type SnmpValue,
  type Varbind,
} from './ber';

export interface SnmpTarget {
  host: string;
  port: number;
  community: string;
  version: '1' | '2c';
  timeoutMs?: number;
  retries?: number;
  /** Deliver requests here instead (simulated agents); messages still name host:port. */
  via?: { host: string; port: number };
}

export type SnmpErrorCode = 'timeout' | 'status' | 'decode' | 'socket' | 'resolve' | 'closed';

export class SnmpError extends Error {
  constructor(
    message: string,
    readonly code: SnmpErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(pdu: SnmpRequestPdu): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout | null;
}

/** Largest GET a request carries (agents reply tooBig for large requests). */
const GET_CHUNK = 20;
const RESOLVE_TTL_MS = 60_000;

export class SnmpClient {
  private readonly sockets = new Map<'udp4' | 'udp6', Promise<dgram.Socket>>();
  private readonly pending = new Map<number, Pending>();
  private readonly resolved = new Map<string, { ip: string; family: 4 | 6; expires: number }>();
  private nextId = Math.floor(Math.random() * 0x3fffffff) + 1;
  private closed = false;
  /** Requests sent (including retransmissions). */
  sent = 0;

  private socket(family: 'udp4' | 'udp6'): Promise<dgram.Socket> {
    let s = this.sockets.get(family);
    if (!s) {
      s = new Promise<dgram.Socket>((resolve, reject) => {
        const sock = dgram.createSocket(family);
        sock.on('message', (msg) => this.onMessage(msg));
        sock.once('error', reject);
        sock.bind(0, () => {
          sock.off('error', reject);
          sock.on('error', () => {});
          sock.unref();
          resolve(sock);
        });
      });
      this.sockets.set(family, s);
      s.catch(() => this.sockets.delete(family));
    }
    return s;
  }

  private onMessage(msg: Buffer): void {
    let pdu;
    try {
      pdu = decodeMessage(msg).pdu;
    } catch {
      return;
    }
    if (isTrapV1(pdu) || (pdu.type !== PDU.response && pdu.type !== PDU.report)) return;
    const p = this.pending.get(pdu.requestId);
    if (!p) return;
    this.pending.delete(pdu.requestId);
    if (p.timer) clearTimeout(p.timer);
    p.resolve(pdu);
  }

  private async resolve(host: string): Promise<{ ip: string; family: 4 | 6 }> {
    const kind = net.isIP(host);
    if (kind) return { ip: host, family: kind as 4 | 6 };
    const hit = this.resolved.get(host);
    if (hit && hit.expires > Date.now()) return hit;
    try {
      const r = await lookup(host);
      const entry = { ip: r.address, family: (r.family === 6 ? 6 : 4) as 4 | 6, expires: Date.now() + RESOLVE_TTL_MS };
      this.resolved.set(host, entry);
      if (this.resolved.size > 1000) this.resolved.delete(this.resolved.keys().next().value!);
      return entry;
    } catch (err) {
      throw new SnmpError(`Cannot resolve ${host}: ${(err as Error).message}`, 'resolve');
    }
  }

  /** Sends one PDU and waits for its response (retransmitting on timeout). */
  async request(target: SnmpTarget, type: number, varbinds: Varbind[], bulk?: { nonRepeaters: number; maxRepetitions: number }): Promise<SnmpRequestPdu> {
    if (this.closed) throw new SnmpError('SNMP client closed', 'closed');
    const dest = target.via ?? target;
    const { ip, family } = await this.resolve(dest.host);
    const sock = await this.socket(family === 6 ? 'udp6' : 'udp4').catch((err: Error) => {
      throw new SnmpError(`Cannot open an SNMP socket: ${err.message}`, 'socket');
    });
    const requestId = this.nextId;
    this.nextId = this.nextId >= 0x7ffffffe ? 1 : this.nextId + 1;
    const message = encodeMessage({
      version: target.version === '1' ? SNMP_VERSION.v1 : SNMP_VERSION.v2c,
      community: target.community,
      pdu: { type, requestId, errorStatus: bulk?.nonRepeaters ?? 0, errorIndex: bulk?.maxRepetitions ?? 0, varbinds },
    });
    const timeoutMs = Math.max(50, target.timeoutMs ?? 2000);
    let attempts = Math.max(0, target.retries ?? 1) + 1;
    return new Promise<SnmpRequestPdu>((resolve, reject) => {
      const p: Pending = { resolve, reject, timer: null };
      const send = () => {
        attempts--;
        this.sent++;
        sock.send(message, dest.port, ip, (err) => {
          if (err && this.pending.get(requestId) === p) {
            this.pending.delete(requestId);
            if (p.timer) clearTimeout(p.timer);
            reject(new SnmpError(`Cannot send to ${target.via ? target.host : ip}:${target.port}: ${err.message}`, 'socket'));
          }
        });
        p.timer = setTimeout(() => {
          if (this.pending.get(requestId) !== p) return;
          if (attempts > 0) send();
          else {
            this.pending.delete(requestId);
            reject(new SnmpError(`No response from ${target.host}:${target.port} after ${waitText(timeoutMs)}`, 'timeout'));
          }
        }, timeoutMs);
      };
      this.pending.set(requestId, p);
      send();
    });
  }

  /** GET: values by OID (missing objects come back as noSuchObject / noSuchInstance). */
  async get(target: SnmpTarget, oids: string[]): Promise<Map<string, SnmpValue>> {
    const out = new Map<string, SnmpValue>();
    for (let i = 0; i < oids.length; i += GET_CHUNK) {
      let batch = oids.slice(i, i + GET_CHUNK);
      while (batch.length) {
        const pdu = await this.request(
          target,
          PDU.get,
          batch.map((oid) => ({ oid, value: V.null() })),
        );
        if (pdu.errorStatus === 2 && pdu.errorIndex > 0 && pdu.errorIndex <= batch.length) {
          // v1 noSuchName: drop the offending object and ask again for the rest.
          const missing = batch[pdu.errorIndex - 1]!;
          out.set(missing, { type: 'noSuchObject' });
          batch = batch.filter((_, j) => j !== pdu.errorIndex - 1);
          continue;
        }
        if (pdu.errorStatus !== 0) throw statusError(pdu);
        for (const vb of pdu.varbinds) out.set(vb.oid, vb.value);
        break;
      }
    }
    return out;
  }

  async getNext(target: SnmpTarget, oids: string[]): Promise<SnmpRequestPdu> {
    return this.request(
      target,
      PDU.getNext,
      oids.map((oid) => ({ oid, value: V.null() })),
    );
  }

  async getBulk(target: SnmpTarget, oids: string[], maxRepetitions: number, nonRepeaters = 0): Promise<SnmpRequestPdu> {
    return this.request(
      target,
      PDU.getBulk,
      oids.map((oid) => ({ oid, value: V.null() })),
      { nonRepeaters, maxRepetitions },
    );
  }

  /** Every object under `root` (GETBULK for v2c, GETNEXT for v1). */
  async walk(target: SnmpTarget, root: string, opts: { maxRepetitions?: number; maxVarbinds?: number } = {}): Promise<Varbind[]> {
    const cols = await this.walkColumns(target, [root], opts);
    return [...(cols.get(root) ?? new Map<string, SnmpValue>())].map(([suffix, value]) => ({ oid: `${root}.${suffix}`, value }));
  }

  /**
   * Walks several table columns together: one GETBULK carries every column still in progress, so a
   * 48-port ifTable takes a handful of round trips. Returns column → (instance suffix → value).
   */
  async walkColumns(
    target: SnmpTarget,
    columns: string[],
    opts: { maxRepetitions?: number; maxVarbinds?: number } = {},
  ): Promise<Map<string, Map<string, SnmpValue>>> {
    const result = new Map<string, Map<string, SnmpValue>>(columns.map((c) => [c, new Map()]));
    const cursor = new Map<string, string>(columns.map((c) => [c, c]));
    let active = [...columns];
    let maxRep = Math.max(1, opts.maxRepetitions ?? 10);
    const limit = opts.maxVarbinds ?? 20_000;
    let total = 0;
    while (active.length && total < limit) {
      const oids = active.map((c) => cursor.get(c)!);
      let pdu: SnmpRequestPdu;
      if (target.version === '1') pdu = await this.getNext(target, oids);
      else pdu = await this.getBulk(target, oids, Math.max(1, Math.floor(maxRep)));
      if (pdu.errorStatus === 1 && target.version !== '1' && maxRep > 1) {
        maxRep = Math.floor(maxRep / 2);
        continue;
      }
      if (pdu.errorStatus === 2 && target.version === '1') {
        // noSuchName on GETNEXT: that column ran off the end of the MIB.
        const idx = pdu.errorIndex - 1;
        active = idx >= 0 && idx < active.length ? active.filter((_, j) => j !== idx) : [];
        continue;
      }
      if (pdu.errorStatus !== 0) throw statusError(pdu);
      if (!pdu.varbinds.length) break;
      const done = new Set<string>();
      pdu.varbinds.forEach((vb, i) => {
        const col = active[i % active.length]!;
        if (done.has(col)) return;
        const prev = cursor.get(col)!;
        if (vb.value.type === 'endOfMibView' || !oidUnder(vb.oid, col) || vb.oid === col || compareOids(vb.oid, prev) <= 0) {
          done.add(col);
          return;
        }
        result.get(col)!.set(vb.oid.slice(col.length + 1), vb.value);
        cursor.set(col, vb.oid);
        total++;
      });
      active = active.filter((c) => !done.has(c));
    }
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new SnmpError('SNMP client closed', 'closed'));
      this.pending.delete(id);
    }
    const socks = [...this.sockets.values()];
    this.sockets.clear();
    for (const s of socks) {
      try {
        (await s).close();
      } catch {
        // already closed or never opened
      }
    }
  }
}

function statusError(pdu: SnmpRequestPdu): SnmpError {
  const name = ERROR_STATUS[pdu.errorStatus] ?? `error ${pdu.errorStatus}`;
  return new SnmpError(`Agent returned ${name}${pdu.errorIndex ? ` (varbind ${pdu.errorIndex})` : ''}`, 'status', pdu.errorStatus);
}

export function describeSnmpError(err: unknown): string {
  if (err instanceof SnmpError) return err.message;
  if (err instanceof BerError) return `Malformed SNMP response: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}
