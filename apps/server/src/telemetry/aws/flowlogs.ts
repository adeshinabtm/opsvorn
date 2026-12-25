// VPC flow log records (default version 2 format, or a custom format given by the delivery's
// opsvorn_flowlog_format attribute) → logs with network attributes.
import type { LogInput } from '../types';

/** Fields of the default (version 2) flow log format. */
export const DEFAULT_FLOWLOG_FIELDS = ['version', 'account-id', 'interface-id', 'srcaddr', 'dstaddr', 'srcport', 'dstport', 'protocol', 'packets', 'bytes', 'start', 'end', 'action', 'log-status'];

const PROTOCOLS: Record<string, string> = { '1': 'icmp', '6': 'tcp', '17': 'udp', '47': 'gre', '50': 'esp', '51': 'ah', '58': 'icmpv6', '132': 'sctp' };
const NUMERIC = new Set(['srcport', 'dstport', 'packets', 'bytes', 'start', 'end', 'version', 'tcp-flags', 'pkt-src-aws-service', 'traffic-path']);

/** "${version} ${vpc-id} …" (the LogFormat of the flow log) → field names. */
export function parseFlowLogFormat(format: string | null | undefined): string[] | null {
  if (!format || !format.trim()) return null;
  const fields = format
    .trim()
    .split(/\s+/)
    .map((f) => f.replace(/^\$\{/, '').replace(/\}$/, '').trim())
    .filter(Boolean);
  return fields.length >= 2 && fields.every((f) => /^[a-z0-9-]+$/.test(f)) ? fields : null;
}

/** True when a line looks like a default-format flow log record. */
export function looksLikeFlowLog(line: string): boolean {
  const t = line.trim().split(' ');
  return (
    t.length === 14 &&
    /^\d$/.test(t[0]!) &&
    (/^\d{12}$/.test(t[1]!) || t[1] === 'unknown' || t[1] === '-') &&
    (t[2]!.startsWith('eni-') || t[2] === '-') &&
    /^(ACCEPT|REJECT|-)$/.test(t[12]!) &&
    /^(OK|NODATA|SKIPDATA)$/.test(t[13]!)
  );
}

/**
 * One flow log record → LogInput (null when the line does not match the format). `fields`
 * defaults to the version 2 format.
 */
export function flowLogRecord(line: string, timestamp: number, fields: string[] = DEFAULT_FLOWLOG_FIELDS): LogInput | null {
  const values = line.trim().split(/\s+/);
  if (values.length !== fields.length) return null;
  const rec: Record<string, string | number> = {};
  fields.forEach((f, i) => {
    const v = values[i]!;
    if (v === '-') return;
    const key = f.replace(/-/g, '_');
    rec[key] = NUMERIC.has(f) && /^\d+$/.test(v) ? Number(v) : v;
  });
  const network: Record<string, unknown> = {};
  const client: Record<string, unknown> = {};
  const destination: Record<string, unknown> = {};
  if (rec.srcaddr !== undefined) client.ip = rec.srcaddr;
  if (rec.srcport !== undefined) client.port = rec.srcport;
  if (rec.dstaddr !== undefined) destination.ip = rec.dstaddr;
  if (rec.dstport !== undefined) destination.port = rec.dstport;
  if (Object.keys(client).length) network.client = client;
  if (Object.keys(destination).length) network.destination = destination;
  if (rec.protocol !== undefined) network.protocol = PROTOCOLS[String(rec.protocol)] ?? String(rec.protocol);
  if (rec.bytes !== undefined) network.bytes = rec.bytes;
  if (rec.packets !== undefined) network.packets = rec.packets;
  const start = typeof rec.start === 'number' && rec.start > 1e9 ? rec.start * 1000 : null;
  const tags: Record<string, string> = {};
  if (typeof rec.account_id === 'string' && /^\d{12}$/.test(rec.account_id)) tags.aws_account = rec.account_id;
  if (typeof rec.region === 'string') tags.region = rec.region;
  if (typeof rec.vpc_id === 'string') tags.vpc_id = rec.vpc_id;
  return {
    timestamp: start ?? timestamp,
    status: rec.log_status === 'NODATA' || rec.log_status === 'SKIPDATA' ? 'debug' : 'info',
    message: line.trim(),
    service: 'vpc',
    source: 'vpc',
    attributes: { network, aws: { vpc: { flowlog: rec } } },
    tags,
  };
}
