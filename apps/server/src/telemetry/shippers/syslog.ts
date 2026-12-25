// Syslog message parsing: RFC 5424, RFC 3164 (BSD) and the variants real senders produce
// (missing PRI, ISO timestamps in BSD messages, missing hostname, TAG[PID]:, Cisco sequence
// numbers and %FAC-SEV-MNEMONIC, BOM, structured data escapes, NILVALUE). Never throws: anything
// unparseable ends up in `message`.
import type { LogInput, LogStatus } from '../types';
import { mergeJsonMessage, setAttr } from './common';

export interface SdElement {
  id: string;
  params: Record<string, string>;
}

export interface CiscoInfo {
  sequence?: string;
  facility?: string;
  severity?: number;
  mnemonic?: string;
}

export interface SyslogMessage {
  /** rfc5424 when a VERSION field was present; rfc3164 for BSD-style and bare messages. */
  format: 'rfc5424' | 'rfc3164';
  facility: number;
  severity: number;
  /** False when the message had no PRI (it then defaults to user.notice, PRI 13). */
  hasPri: boolean;
  /** Epoch milliseconds, null when the message carried no (trustworthy) timestamp. */
  timestamp: number | null;
  hostname: string | null;
  appName: string | null;
  procId: string | null;
  msgId: string | null;
  sd: SdElement[];
  message: string;
  cisco: CiscoInfo | null;
  /** Device time the sender marked as unsynchronized (Cisco "*"): kept, but not used. */
  deviceTime: string | null;
}

export interface SyslogParseOptions {
  /** Heroku/Logplex style: RFC 5424 frames that never carry STRUCTURED-DATA. */
  noStructuredData?: boolean;
}

export const FACILITY_NAMES = [
  'kern',
  'user',
  'mail',
  'daemon',
  'auth',
  'syslog',
  'lpr',
  'news',
  'uucp',
  'cron',
  'authpriv',
  'ftp',
  'ntp',
  'audit',
  'alert',
  'clock',
  'local0',
  'local1',
  'local2',
  'local3',
  'local4',
  'local5',
  'local6',
  'local7',
] as const;

const SEVERITY_STATUS: LogStatus[] = ['critical', 'critical', 'critical', 'error', 'warn', 'info', 'info', 'debug'];

export function severityStatus(severity: number): LogStatus {
  return SEVERITY_STATUS[severity] ?? 'info';
}

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const DAY = 86_400_000;
const VERSION_RE = /([1-9]\d{0,2}) (?=-(?: |$)|\d{4}-\d\d-\d\dT)/y;
const ISO_RE = /(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:[.,](\d{1,9}))?(Z|[+-]\d\d:?\d\d)?/y;
const BSD_RE =
  /([A-Za-z]{3}) +(\d{1,2})(?: (\d{4}))? (\d{1,2}):(\d\d):(\d\d)(?:\.(\d{1,9}))?(?: (UTC|GMT|Z|[ECMPA][SD]T|CES?T|BST|IST|JST|AES?T|AEDT|MSK|HKT|SGT|KST|EES?T|WES?T|NZST|NZDT))?(?: ((?:19|20)\d\d)(?= ))?/y;
/** Offsets in minutes of the zone names BSD_RE accepts; ambiguous ones (IST, AET) mean local time. */
const ZONE_OFFSETS: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  WET: 0,
  BST: 60,
  WEST: 60,
  CET: 60,
  CEST: 120,
  EET: 120,
  EEST: 180,
  MSK: 180,
  HKT: 480,
  SGT: 480,
  JST: 540,
  KST: 540,
  AEST: 600,
  AEDT: 660,
  NZST: 720,
  NZDT: 780,
  ADT: -180,
  AST: -240,
  EDT: -240,
  EST: -300,
  CDT: -300,
  CST: -360,
  MDT: -360,
  MST: -420,
  PDT: -420,
  PST: -480,
};
const SEQ_RE = /0*(\d{1,10}): /y;
const ORIGIN_HOST_RE = /([A-Za-z0-9][\w.-]{0,253}): (?=[*.]?[A-Za-z]{3} +\d)/y;
const TAG_RE = /([^\s[\]:%][^\s[\]:]{0,127})(?:\[([^\]\s]{0,64})\])?(:?)(?= |$)/y;
const HOST_RE = /^[A-Za-z0-9_][\w.:-]{0,254}$/;
const CISCO_RE = /^%([A-Z][A-Z0-9_]*)-([0-7])-([A-Z0-9_]+)\b/;

interface ParsedTime {
  ms: number;
  end: number;
  raw: string;
}

function isoTime(s: string, i: number): ParsedTime | null {
  ISO_RE.lastIndex = i;
  const m = ISO_RE.exec(s);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, frac, off] = m;
  const ms = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;
  let t: number;
  if (off) {
    t = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +sec!, ms);
    if (off !== 'Z') {
      const sign = off[0] === '-' ? -1 : 1;
      const digits = off.slice(1).replace(':', '');
      t -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000;
    }
  } else {
    t = new Date(+y!, +mo! - 1, +d!, +h!, +mi!, +sec!, ms).getTime();
  }
  if (!Number.isFinite(t) || +mo! < 1 || +mo! > 12 || +d! < 1 || +d! > 31) return null;
  return { ms: t, end: ISO_RE.lastIndex, raw: m[0] };
}

function bsdTime(s: string, i: number, now: number): ParsedTime | null {
  BSD_RE.lastIndex = i;
  const m = BSD_RE.exec(s);
  if (!m) return null;
  const month = MONTHS[m[1]!.toLowerCase()];
  if (month === undefined) return null;
  const day = Number(m[2]);
  const [h, mi, sec] = [Number(m[4]), Number(m[5]), Number(m[6])];
  if (day < 1 || day > 31 || h > 23 || mi > 59 || sec > 60) return null;
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
  const offset = m[8] ? ZONE_OFFSETS[m[8]] : undefined;
  const at = (year: number) =>
    offset !== undefined ? Date.UTC(year, month, day, h, mi, sec, ms) - offset * 60_000 : new Date(year, month, day, h, mi, sec, ms).getTime();
  let t: number;
  const explicitYear = m[3] ?? m[9];
  if (explicitYear) t = at(Number(explicitYear));
  else {
    // BSD timestamps have no year: assume the current one, last year for "Dec 31" read on Jan 1,
    // and next year for "Jan 1" from a clock slightly ahead on Dec 31.
    const year = offset !== undefined ? new Date(now + offset * 60_000).getUTCFullYear() : new Date(now).getFullYear();
    t = at(year);
    if (t > now + DAY) t = at(year - 1);
    else if (now - t > 300 * DAY && at(year + 1) <= now + DAY) t = at(year + 1);
  }
  return Number.isFinite(t) ? { ms: t, end: BSD_RE.lastIndex, raw: m[0] } : null;
}

const nil = (v: string | null) => (v === null || v === '-' || v === '' ? null : v);

/** Next space-delimited token from i; returns it and the index after the following spaces. */
function token(s: string, i: number): [string | null, number] {
  if (i >= s.length) return [null, i];
  let j = s.indexOf(' ', i);
  if (j < 0) j = s.length;
  const tok = s.slice(i, j);
  while (j < s.length && s.charCodeAt(j) === 32) j++;
  return [tok, j];
}

const SD_STOP = new Set([32, 93, 61, 34]); // SP ] = "

function sdName(s: string, i: number): number {
  let j = i;
  while (j < s.length && !SD_STOP.has(s.charCodeAt(j))) j++;
  return j;
}

/** STRUCTURED-DATA from s[i] === '['. Null when malformed (the caller treats it as message). */
export function parseStructuredData(s: string, i: number): { elements: SdElement[]; end: number } | null {
  const elements: SdElement[] = [];
  while (s.charCodeAt(i) === 91) {
    i++;
    const idEnd = sdName(s, i);
    if (idEnd === i || idEnd - i > 64) return null;
    const id = s.slice(i, idEnd);
    i = idEnd;
    const params: Record<string, string> = {};
    for (;;) {
      const c = s.charCodeAt(i);
      if (c === 93) {
        i++;
        break;
      }
      if (c !== 32) return null;
      while (s.charCodeAt(i) === 32) i++;
      if (s.charCodeAt(i) === 93) {
        i++;
        break;
      }
      const nameEnd = sdName(s, i);
      if (nameEnd === i || s.charCodeAt(nameEnd) !== 61 || s.charCodeAt(nameEnd + 1) !== 34) return null;
      const name = s.slice(i, nameEnd);
      i = nameEnd + 2;
      let value = '';
      let chunk = i;
      for (;;) {
        if (i >= s.length) return null;
        const ch = s.charCodeAt(i);
        if (ch === 92) {
          const next = s.charCodeAt(i + 1);
          // Only \" \\ and \] are escapes; any other backslash is literal (RFC 5424 6.3.3).
          if (next === 34 || next === 92 || next === 93) {
            value += s.slice(chunk, i) + s[i + 1];
            i += 2;
            chunk = i;
            continue;
          }
        } else if (ch === 34) {
          value += s.slice(chunk, i);
          i++;
          break;
        }
        i++;
      }
      if (name !== '__proto__') params[name] = value;
    }
    elements.push({ id, params });
  }
  return { elements, end: i };
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function baseMessage(): SyslogMessage {
  return {
    format: 'rfc3164',
    facility: 1,
    severity: 5,
    hasPri: false,
    timestamp: null,
    hostname: null,
    appName: null,
    procId: null,
    msgId: null,
    sd: [],
    message: '',
    cisco: null,
    deviceTime: null,
  };
}

/** Parses one syslog message (a datagram or a frame payload, without framing). */
export function parseSyslog(input: string, now = Date.now(), opts: SyslogParseOptions = {}): SyslogMessage {
  let end = input.length;
  while (end > 0) {
    const c = input.charCodeAt(end - 1);
    if (c === 10 || c === 13 || c === 0) end--;
    else break;
  }
  const s = end === input.length ? input : input.slice(0, end);
  const out = baseMessage();
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0xfeff || c === 32 || c === 9 || c === 10 || c === 13 || c === 0) i++;
    else break;
  }

  if (s.charCodeAt(i) === 60) {
    const close = s.indexOf('>', i + 1);
    if (close > i + 1 && close <= i + 4) {
      const digits = s.slice(i + 1, close);
      if (/^\d{1,3}$/.test(digits) && Number(digits) <= 191) {
        const pri = Number(digits);
        out.facility = pri >> 3;
        out.severity = pri & 7;
        out.hasPri = true;
        i = close + 1;
      }
    }
  }

  VERSION_RE.lastIndex = i;
  if (VERSION_RE.test(s)) {
    out.format = 'rfc5424';
    parse5424(s, VERSION_RE.lastIndex, out, opts);
  } else {
    parse3164(s, i, out, now);
  }
  const cisco = CISCO_RE.exec(out.message);
  if (cisco) {
    out.cisco = { ...out.cisco, facility: cisco[1], severity: Number(cisco[2]), mnemonic: cisco[3] };
  }
  return out;
}

function parse5424(s: string, i: number, out: SyslogMessage, opts: SyslogParseOptions) {
  let tok: string | null;
  [tok, i] = token(s, i);
  if (tok && tok !== '-') out.timestamp = isoTime(tok, 0)?.ms ?? null;
  [tok, i] = token(s, i);
  out.hostname = nil(tok);
  [tok, i] = token(s, i);
  out.appName = nil(tok);
  [tok, i] = token(s, i);
  out.procId = nil(tok);
  // MSGID is followed by a single SP: keep any further spaces as part of what follows.
  if (i < s.length) {
    let j = s.indexOf(' ', i);
    if (j < 0) j = s.length;
    out.msgId = nil(s.slice(i, j));
    i = j < s.length ? j + 1 : j;
  }
  if (!opts.noStructuredData) {
    if (s.charCodeAt(i) === 45 && (i + 1 === s.length || s.charCodeAt(i + 1) === 32)) {
      i += 1;
    } else if (s.charCodeAt(i) === 91) {
      const sd = parseStructuredData(s, i);
      if (sd) {
        out.sd = sd.elements;
        i = sd.end;
      }
    }
    if (s.charCodeAt(i) === 32) i++;
    // rsyslog's built-in RFC 5424 format keeps the space that followed the tag of the original message.
    if (s.charCodeAt(i) === 32 && s.charCodeAt(i + 1) !== 32) i++;
  }
  out.message = stripBom(s.slice(i));
}

function parse3164(s: string, i: number, out: SyslogMessage, now: number) {
  const skipSpaces = () => {
    while (s.charCodeAt(i) === 32) i++;
  };
  const cisco: CiscoInfo = {};
  // Cisco IOS: "<189>123: [host: ]*Mar  1 18:46:11.123 UTC: %SYS-5-CONFIG_I: ..."
  SEQ_RE.lastIndex = i;
  let seq = SEQ_RE.exec(s);
  if (seq) {
    cisco.sequence = seq[1];
    i = SEQ_RE.lastIndex;
    ORIGIN_HOST_RE.lastIndex = i;
    const origin = ORIGIN_HOST_RE.exec(s);
    if (origin) {
      out.hostname = origin[1]!;
      i = ORIGIN_HOST_RE.lastIndex;
    }
  }
  const timeAt = (): ParsedTime | null => {
    let unsynced = false;
    let j = i;
    if (s[j] === '*') {
      unsynced = true;
      j++;
    } else if (s[j] === '.') j++;
    const t = isoTime(s, j) ?? bsdTime(s, j, now);
    if (!t) return null;
    i = t.end;
    if (s[i] === ':') i++;
    skipSpaces();
    if (unsynced) {
      out.deviceTime = t.raw;
      return { ...t, ms: Number.NaN };
    }
    return t;
  };
  let time = timeAt();
  if (time && !out.hostname) {
    const [tok, next] = token(s, i);
    if (tok && next > i + tok.length && HOST_RE.test(tok) && !tok.endsWith(':') && !tok.startsWith('%')) {
      out.hostname = tok;
      i = next;
      // Cisco ASA with a host name: "asa01 : %ASA-6-302013: ..."
      if (s[i] === ':' && s[i + 1] === ' ') i += 2;
    }
  }
  if (!seq) {
    // Relays that prefix a device message: "<189>Mar  1 18:46:11 sw1 123: *Mar  1 18:46:11.123: %LINK-..."
    SEQ_RE.lastIndex = i;
    seq = SEQ_RE.exec(s);
    if (seq) {
      const save = i;
      i = SEQ_RE.lastIndex;
      const device = timeAt();
      if (device || s[i] === '%') {
        cisco.sequence = seq[1];
        time ??= device;
      } else i = save;
    }
  }
  if (time && Number.isFinite(time.ms)) out.timestamp = time.ms;
  if (s[i] !== '%') {
    TAG_RE.lastIndex = i;
    const tag = TAG_RE.exec(s);
    if (tag && (tag[2] !== undefined || tag[3] === ':')) {
      out.appName = tag[1]!;
      if (tag[2]) out.procId = tag[2];
      i = TAG_RE.lastIndex;
    }
  }
  skipSpaces();
  out.message = stripBom(s.slice(i));
  if (cisco.sequence !== undefined) out.cisco = cisco;
}

/**
 * Splits a UDP datagram that packs several messages. Only a newline followed by a PRI starts a
 * new message, so multi-line messages (stack traces) stay whole.
 */
export function splitDatagram(text: string): string[] {
  if (text.indexOf('\n<') < 0) return [text];
  const out: string[] = [];
  let start = 0;
  const re = /\r?\n(?=<\d{1,3}>)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > start) out.push(text.slice(start, m.index));
    start = m.index + m[0].length;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

export interface SyslogLogOptions {
  /** Sender address, used as host when the message has none. */
  sender?: string | null;
  /** Receive time for messages without a timestamp. */
  now?: number;
  /**
   * Device timestamps before this (the log retention) are replaced by the receive time, keeping the
   * original in syslog.device_time: devices with wrong clocks would otherwise lose every message.
   */
  minTimestamp?: number;
  /** Overrides applied last (e.g. a Heroku drain's service). */
  service?: string | null;
  env?: string | null;
  source?: string;
  tags?: Record<string, string>;
}

const isOwnElement = (id: string) => /^opsvorn(@|$)/.test(id);

/** The SD element that carries Opsvorn settings: `[opsvorn key="vgi_..." env="prod"]` or `opsvorn@<n>`. */
export function opsvornElement(msg: SyslogMessage): SdElement | null {
  return msg.sd.find((e) => isOwnElement(e.id)) ?? null;
}

/** Maps a parsed message to a log record (the `opsvorn` SD element, which may hold a key, is dropped). */
export function syslogToLog(msg: SyslogMessage, opts: SyslogLogOptions = {}): LogInput {
  const now = opts.now ?? Date.now();
  const attributes: Record<string, unknown> = {};
  const facility = FACILITY_NAMES[msg.facility] ?? String(msg.facility);
  setAttr(attributes, 'syslog.facility', facility);
  attributes['syslog.severity'] = msg.severity;
  setAttr(attributes, 'syslog.procid', msg.procId);
  setAttr(attributes, 'syslog.msgid', msg.msgId);
  if (opts.sender) attributes['syslog.sender'] = opts.sender;
  if (msg.deviceTime) attributes['syslog.device_time'] = msg.deviceTime;
  const tags: Record<string, string> = { facility, ...opts.tags };
  let env: string | null = null;
  let service: string | null = msg.appName;
  for (const el of msg.sd) {
    if (isOwnElement(el.id)) {
      if (el.params.env) env = el.params.env;
      if (el.params.service) service = el.params.service;
      for (const part of (el.params.tags ?? '').split(',')) {
        const t = part.trim();
        if (!t) continue;
        const c = t.indexOf(':');
        if (c > 0) tags[t.slice(0, c)] = t.slice(c + 1);
        else tags[t] = '';
      }
      continue;
    }
    for (const [k, v] of Object.entries(el.params)) setAttr(attributes, `syslog.sd.${el.id}.${k}`, v);
    if (Object.keys(el.params).length === 0) attributes[`syslog.sd.${el.id}`] = true;
  }
  if (msg.cisco) {
    setAttr(attributes, 'cisco.sequence', msg.cisco.sequence);
    setAttr(attributes, 'cisco.facility', msg.cisco.facility);
    if (msg.cisco.severity !== undefined) attributes['cisco.severity'] = msg.cisco.severity;
    setAttr(attributes, 'cisco.mnemonic', msg.cisco.mnemonic);
  }
  let timestamp = msg.timestamp ?? now;
  if (opts.minTimestamp !== undefined && timestamp < opts.minTimestamp) {
    attributes['syslog.device_time'] ??= new Date(timestamp).toISOString();
    timestamp = now;
  }
  const log: LogInput = {
    timestamp,
    status: severityStatus(msg.severity),
    message: msg.message,
    service: opts.service ?? service,
    host: msg.hostname ?? opts.sender ?? null,
    source: opts.source ?? 'syslog',
    env: opts.env ?? env,
    attributes,
    tags,
  };
  if (msg.message.length > 1 && msg.message.charCodeAt(0) === 123) mergeJsonMessage(log, { hasTimestamp: msg.timestamp !== null });
  return log;
}
