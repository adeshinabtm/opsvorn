// Minimal ASN.1 BER encoding/decoding for LDAP and SNMP (definite lengths, single-byte tags).
import { CheckError } from './util';

export interface Tlv {
  tag: number;
  value: Buffer;
  /** Bytes consumed including the header. */
  size: number;
}

export function encodeLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, value: Buffer | Buffer[]): Buffer {
  const v = Array.isArray(value) ? Buffer.concat(value) : value;
  return Buffer.concat([Buffer.from([tag]), encodeLength(v.length), v]);
}

export const sequence = (...parts: Buffer[]) => tlv(0x30, parts);

export function integer(n: number | bigint, tag = 0x02): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  for (;;) {
    bytes.unshift(Number(v & 0xffn));
    const rest = v >> 8n;
    const signBit = (bytes[0]! & 0x80) !== 0;
    if ((rest === 0n && !signBit) || (rest === -1n && signBit)) break;
    v = rest;
  }
  return tlv(tag, Buffer.from(bytes));
}

export const octets = (s: string | Buffer, tag = 0x04) => tlv(tag, typeof s === 'string' ? Buffer.from(s, 'utf8') : s);
export const boolean = (b: boolean) => tlv(0x01, Buffer.from([b ? 0xff : 0x00]));
export const nul = () => Buffer.from([0x05, 0x00]);

export function oid(dotted: string): Buffer {
  const parts = dotted.replace(/^\./, '').split('.').map(Number);
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0)) throw new CheckError(`Invalid OID ${dotted}`);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/** Total length of the TLV at the start of `buf` once its header is complete, else 0. */
export function tlvLength(buf: Buffer): number {
  if (buf.length < 2) return 0;
  const first = buf[1]!;
  if (first < 0x80) return 2 + first;
  const n = first & 0x7f;
  if (n === 0 || n > 4) throw new CheckError('Unsupported BER length');
  if (buf.length < 2 + n) return 0;
  let len = 0;
  for (let i = 0; i < n; i++) len = len * 256 + buf[2 + i]!;
  return 2 + n + len;
}

export function readTlv(buf: Buffer, offset = 0): Tlv {
  const rest = buf.subarray(offset);
  const total = tlvLength(rest);
  if (!total || total > rest.length) throw new CheckError('Truncated BER element');
  const header = rest[1]! < 0x80 ? 2 : 2 + (rest[1]! & 0x7f);
  return { tag: rest[0]!, value: rest.subarray(header, total), size: total };
}

export function children(value: Buffer): Tlv[] {
  const out: Tlv[] = [];
  for (let off = 0; off < value.length; ) {
    const t = readTlv(value, off);
    out.push(t);
    off += t.size;
  }
  return out;
}

export function decodeInteger(b: Buffer): number {
  if (!b.length) return 0;
  let v = BigInt.asIntN(b.length * 8, BigInt(`0x${b.toString('hex')}`));
  if (b.length > 8) v = 0n;
  return Number(v);
}

export function decodeUnsigned(b: Buffer): bigint {
  return b.length ? BigInt(`0x${b.toString('hex')}`) : 0n;
}

export function decodeOid(b: Buffer): string {
  if (!b.length) return '';
  const parts = [Math.min(2, Math.floor(b[0]! / 40)), b[0]! - Math.min(2, Math.floor(b[0]! / 40)) * 40];
  let v = 0;
  for (const byte of b.subarray(1)) {
    v = v * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}
