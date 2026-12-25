// OpAMP (Open Agent Management Protocol) messages, hand-encoded. Field numbers follow
// opamp-spec proto/opamp/v1/opamp.proto and anyvalue.proto (checked against the spec's main
// branch, December 2026). Only the messages Opsvorn's server needs are modelled; unknown fields are
// skipped, so newer agents keep working.
import { ProtoError, ProtoReader, WireType } from '../telemetry/intake/protobuf';

export const AgentCapabilities = {
  ReportsStatus: 0x1,
  AcceptsRemoteConfig: 0x2,
  ReportsEffectiveConfig: 0x4,
  AcceptsPackages: 0x8,
  ReportsPackageStatuses: 0x10,
  ReportsOwnTraces: 0x20,
  ReportsOwnMetrics: 0x40,
  ReportsOwnLogs: 0x80,
  AcceptsOpAMPConnectionSettings: 0x100,
  AcceptsOtherConnectionSettings: 0x200,
  AcceptsRestartCommand: 0x400,
  ReportsHealth: 0x800,
  ReportsRemoteConfig: 0x1000,
  ReportsHeartbeat: 0x2000,
  ReportsAvailableComponents: 0x4000,
  ReportsConnectionSettingsStatus: 0x8000,
  ReportsCommandStatus: 0x10000,
} as const;

export const ServerCapabilities = {
  AcceptsStatus: 0x1,
  OffersRemoteConfig: 0x2,
  AcceptsEffectiveConfig: 0x4,
  OffersPackages: 0x8,
  AcceptsPackagesStatus: 0x10,
  OffersConnectionSettings: 0x20,
  AcceptsConnectionSettingsRequest: 0x40,
} as const;

export const ServerToAgentFlags = { ReportFullState: 0x1, ReportAvailableComponents: 0x2 } as const;
export const AgentToServerFlags = { RequestInstanceUid: 0x1 } as const;
export const RemoteConfigStatuses = { UNSET: 0, APPLIED: 1, APPLYING: 2, FAILED: 3 } as const;
export const CommandType = { Restart: 0 } as const;
export const ServerErrorResponseType = { Unknown: 0, BadRequest: 1, Unavailable: 2 } as const;
export const PACKAGE_STATUS_NAMES = ['installed', 'install_pending', 'installing', 'install_failed', 'downloading', 'uninstalling', 'uninstall_failed'];

/** Capability bit names, for display. */
export function capabilityNames(bits: number): string[] {
  return Object.entries(AgentCapabilities)
    .filter(([, bit]) => (bits & bit) !== 0)
    .map(([name]) => name);
}

// ------------------------------------------------------------------------------ model

/** AnyValue decoded to plain JSON; bytes become base64 strings. */
export type AnyValue = string | number | boolean | null | AnyValue[] | { [key: string]: AnyValue };

export interface KeyValue {
  key: string;
  value: AnyValue;
}

export interface AgentDescription {
  identifyingAttributes: KeyValue[];
  nonIdentifyingAttributes: KeyValue[];
}

export interface ComponentHealth {
  healthy: boolean;
  startTimeUnixNano: bigint;
  lastError: string;
  status: string;
  statusTimeUnixNano: bigint;
  componentHealthMap: Record<string, ComponentHealth>;
}

export interface AgentConfigFile {
  body: Uint8Array;
  contentType: string;
}

export type AgentConfigMap = Record<string, AgentConfigFile>;

export interface RemoteConfigStatus {
  lastRemoteConfigHash: Uint8Array;
  status: number;
  errorMessage: string;
}

export interface PackageStatus {
  name: string;
  agentHasVersion: string;
  agentHasHash: Uint8Array;
  serverOfferedVersion: string;
  serverOfferedHash: Uint8Array;
  status: number;
  errorMessage: string;
}

export interface PackageStatuses {
  packages: Record<string, PackageStatus>;
  serverProvidedAllPackagesHash: Uint8Array;
  errorMessage: string;
}

export interface AgentToServer {
  instanceUid: Uint8Array;
  sequenceNum: number;
  agentDescription?: AgentDescription;
  capabilities: number;
  health?: ComponentHealth;
  /** EffectiveConfig.config_map. */
  effectiveConfig?: AgentConfigMap;
  remoteConfigStatus?: RemoteConfigStatus;
  packageStatuses?: PackageStatuses;
  agentDisconnect?: boolean;
  flags: number;
  customCapabilities?: string[];
}

export interface AgentRemoteConfig {
  config: AgentConfigMap;
  configHash: Uint8Array;
}

export interface ServerErrorResponse {
  type: number;
  errorMessage: string;
  retryAfterNanoseconds?: bigint;
}

export interface ServerToAgent {
  instanceUid: Uint8Array;
  errorResponse?: ServerErrorResponse;
  remoteConfig?: AgentRemoteConfig;
  flags: number;
  capabilities: number;
  agentIdentification?: { newInstanceUid: Uint8Array };
  command?: { type: number };
}

// ------------------------------------------------------------------------------ writer

/** A protobuf writer with the scalar types OpAMP needs (fixed64 and double included). */
export class PbWriter {
  private chunks: Uint8Array[] = [];

  private varint(n: number | bigint): void {
    let v = BigInt.asUintN(64, BigInt(n));
    const out: number[] = [];
    while (v >= 0x80n) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    this.chunks.push(Uint8Array.from(out));
  }

  private tag(field: number, wire: number): void {
    this.varint((field << 3) | wire);
  }

  /** Varint field; zero is skipped (proto3 default) unless `always`. */
  uint(field: number, n: number | bigint, always = false): this {
    if (!always && (n === 0 || n === 0n)) return this;
    this.tag(field, WireType.VARINT);
    this.varint(n);
    return this;
  }

  int64(field: number, n: number): this {
    return this.uint(field, BigInt(Math.trunc(n)));
  }

  bool(field: number, v: boolean): this {
    return v ? this.uint(field, 1) : this;
  }

  fixed64(field: number, v: bigint): this {
    if (v === 0n) return this;
    this.tag(field, WireType.I64);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
    this.chunks.push(b);
    return this;
  }

  double(field: number, v: number): this {
    this.tag(field, WireType.I64);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, true);
    this.chunks.push(b);
    return this;
  }

  bytes(field: number, data: Uint8Array, always = false): this {
    if (!always && data.length === 0) return this;
    this.tag(field, WireType.LEN);
    this.varint(data.length);
    this.chunks.push(data);
    return this;
  }

  string(field: number, s: string, always = false): this {
    return this.bytes(field, Buffer.from(s, 'utf8'), always);
  }

  /** Sub-message; always written, so an empty message still marks the field as present. */
  message(field: number, w: PbWriter): this {
    return this.bytes(field, w.finish(), true);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

// ------------------------------------------------------------------------------ AnyValue

function writeAnyValue(v: AnyValue): PbWriter {
  const w = new PbWriter();
  if (typeof v === 'string') w.string(1, v, true);
  else if (typeof v === 'boolean') w.uint(2, v ? 1 : 0, true);
  else if (typeof v === 'number') {
    if (Number.isSafeInteger(v)) w.uint(3, BigInt(v), true);
    else w.double(4, v);
  } else if (Array.isArray(v)) {
    const arr = new PbWriter();
    for (const item of v) arr.message(1, writeAnyValue(item));
    w.message(5, arr);
  } else if (v && typeof v === 'object') {
    const list = new PbWriter();
    for (const [key, value] of Object.entries(v)) list.message(1, writeKeyValue({ key, value }));
    w.message(6, list);
  }
  return w;
}

function writeKeyValue(kv: KeyValue): PbWriter {
  return new PbWriter().string(1, kv.key, true).message(2, writeAnyValue(kv.value));
}

const MAX_DEPTH = 16;

function readAnyValue(r: ProtoReader, depth: number): AnyValue {
  if (depth > MAX_DEPTH) throw new ProtoError('AnyValue nested too deeply');
  let out: AnyValue = null;
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) out = r.string();
    else if (field === 2 && wire === WireType.VARINT) out = r.bool();
    else if (field === 3 && wire === WireType.VARINT) out = r.int64();
    else if (field === 4 && wire === WireType.I64) out = r.double();
    else if (field === 5 && wire === WireType.LEN) {
      const arr: AnyValue[] = [];
      const sub = r.message();
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.LEN) arr.push(readAnyValue(sub.message(), depth + 1));
        else sub.skip(wt, f);
      }
      out = arr;
    } else if (field === 6 && wire === WireType.LEN) {
      const obj: Record<string, AnyValue> = {};
      const sub = r.message();
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.LEN) {
          const kv = readKeyValue(sub.message(), depth + 1);
          obj[kv.key] = kv.value;
        } else sub.skip(wt, f);
      }
      out = obj;
    } else if (field === 7 && wire === WireType.LEN) out = Buffer.from(r.bytes()).toString('base64');
    else r.skip(wire, field);
  }
  return out;
}

function readKeyValue(r: ProtoReader, depth = 0): KeyValue {
  let key = '';
  let value: AnyValue = null;
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) key = r.string();
    else if (field === 2 && wire === WireType.LEN) value = readAnyValue(r.message(), depth + 1);
    else r.skip(wire, field);
  }
  return { key, value };
}

// ------------------------------------------------------------------------------ shared pieces

const copy = (b: Uint8Array): Uint8Array => Uint8Array.from(b);

function readMapEntry<T>(r: ProtoReader, readValue: (sub: ProtoReader) => T): [string, T | undefined] {
  let key = '';
  let value: T | undefined;
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) key = r.string();
    else if (field === 2 && wire === WireType.LEN) value = readValue(r.message());
    else r.skip(wire, field);
  }
  return [key, value];
}

function writeConfigMap(map: AgentConfigMap): PbWriter {
  const w = new PbWriter();
  for (const [key, file] of Object.entries(map)) {
    const f = new PbWriter().bytes(1, file.body).string(2, file.contentType);
    w.message(1, new PbWriter().string(1, key, true).message(2, f));
  }
  return w;
}

function readConfigMap(r: ProtoReader): AgentConfigMap {
  const map: AgentConfigMap = {};
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) {
      const [key, file] = readMapEntry(r.message(), (sub) => {
        const out: AgentConfigFile = { body: new Uint8Array(), contentType: '' };
        while (!sub.done) {
          const [f, wt] = sub.tag();
          if (f === 1 && wt === WireType.LEN) out.body = copy(sub.bytes());
          else if (f === 2 && wt === WireType.LEN) out.contentType = sub.string();
          else sub.skip(wt, f);
        }
        return out;
      });
      map[key] = file ?? { body: new Uint8Array(), contentType: '' };
    } else r.skip(wire, field);
  }
  return map;
}

function writeHealth(h: ComponentHealth, depth = 0): PbWriter {
  const w = new PbWriter()
    .bool(1, h.healthy)
    .fixed64(2, h.startTimeUnixNano)
    .string(3, h.lastError)
    .string(4, h.status)
    .fixed64(5, h.statusTimeUnixNano);
  if (depth < MAX_DEPTH) {
    for (const [key, sub] of Object.entries(h.componentHealthMap)) w.message(6, new PbWriter().string(1, key, true).message(2, writeHealth(sub, depth + 1)));
  }
  return w;
}

function readHealth(r: ProtoReader, depth = 0): ComponentHealth {
  if (depth > MAX_DEPTH) throw new ProtoError('ComponentHealth nested too deeply');
  const h: ComponentHealth = { healthy: false, startTimeUnixNano: 0n, lastError: '', status: '', statusTimeUnixNano: 0n, componentHealthMap: {} };
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.VARINT) h.healthy = r.bool();
    else if (field === 2 && wire === WireType.I64) h.startTimeUnixNano = r.fixed64();
    else if (field === 3 && wire === WireType.LEN) h.lastError = r.string();
    else if (field === 4 && wire === WireType.LEN) h.status = r.string();
    else if (field === 5 && wire === WireType.I64) h.statusTimeUnixNano = r.fixed64();
    else if (field === 6 && wire === WireType.LEN) {
      const [key, sub] = readMapEntry(r.message(), (m) => readHealth(m, depth + 1));
      if (sub) h.componentHealthMap[key] = sub;
    } else r.skip(wire, field);
  }
  return h;
}

// ------------------------------------------------------------------------------ AgentToServer

export function encodeAgentToServer(m: AgentToServer): Buffer {
  const w = new PbWriter().bytes(1, m.instanceUid).uint(2, m.sequenceNum);
  if (m.agentDescription) {
    const d = new PbWriter();
    for (const kv of m.agentDescription.identifyingAttributes) d.message(1, writeKeyValue(kv));
    for (const kv of m.agentDescription.nonIdentifyingAttributes) d.message(2, writeKeyValue(kv));
    w.message(3, d);
  }
  w.uint(4, m.capabilities);
  if (m.health) w.message(5, writeHealth(m.health));
  if (m.effectiveConfig) w.message(6, new PbWriter().message(1, writeConfigMap(m.effectiveConfig)));
  if (m.remoteConfigStatus) {
    const s = m.remoteConfigStatus;
    w.message(7, new PbWriter().bytes(1, s.lastRemoteConfigHash).uint(2, s.status).string(3, s.errorMessage));
  }
  if (m.packageStatuses) {
    const ps = new PbWriter();
    for (const [key, p] of Object.entries(m.packageStatuses.packages)) {
      const pw = new PbWriter()
        .string(1, p.name)
        .string(2, p.agentHasVersion)
        .bytes(3, p.agentHasHash)
        .string(4, p.serverOfferedVersion)
        .bytes(5, p.serverOfferedHash)
        .uint(6, p.status)
        .string(7, p.errorMessage);
      ps.message(1, new PbWriter().string(1, key, true).message(2, pw));
    }
    ps.bytes(2, m.packageStatuses.serverProvidedAllPackagesHash).string(3, m.packageStatuses.errorMessage);
    w.message(8, ps);
  }
  if (m.agentDisconnect) w.message(9, new PbWriter());
  w.uint(10, m.flags);
  if (m.customCapabilities?.length) {
    const c = new PbWriter();
    for (const cap of m.customCapabilities) c.string(1, cap, true);
    w.message(12, c);
  }
  return w.finish();
}

export function decodeAgentToServer(buf: Uint8Array): AgentToServer {
  const r = new ProtoReader(buf);
  const m: AgentToServer = { instanceUid: new Uint8Array(), sequenceNum: 0, capabilities: 0, flags: 0 };
  while (!r.done) {
    const [field, wire] = r.tag();
    if (wire === WireType.LEN) {
      switch (field) {
        case 1:
          m.instanceUid = copy(r.bytes());
          continue;
        case 3: {
          const d: AgentDescription = { identifyingAttributes: [], nonIdentifyingAttributes: [] };
          const sub = r.message();
          while (!sub.done) {
            const [f, wt] = sub.tag();
            if (f === 1 && wt === WireType.LEN) d.identifyingAttributes.push(readKeyValue(sub.message()));
            else if (f === 2 && wt === WireType.LEN) d.nonIdentifyingAttributes.push(readKeyValue(sub.message()));
            else sub.skip(wt, f);
          }
          m.agentDescription = d;
          continue;
        }
        case 5:
          m.health = readHealth(r.message());
          continue;
        case 6: {
          const sub = r.message();
          m.effectiveConfig = {};
          while (!sub.done) {
            const [f, wt] = sub.tag();
            if (f === 1 && wt === WireType.LEN) m.effectiveConfig = readConfigMap(sub.message());
            else sub.skip(wt, f);
          }
          continue;
        }
        case 7: {
          const s: RemoteConfigStatus = { lastRemoteConfigHash: new Uint8Array(), status: 0, errorMessage: '' };
          const sub = r.message();
          while (!sub.done) {
            const [f, wt] = sub.tag();
            if (f === 1 && wt === WireType.LEN) s.lastRemoteConfigHash = copy(sub.bytes());
            else if (f === 2 && wt === WireType.VARINT) s.status = sub.uint32();
            else if (f === 3 && wt === WireType.LEN) s.errorMessage = sub.string();
            else sub.skip(wt, f);
          }
          m.remoteConfigStatus = s;
          continue;
        }
        case 8: {
          const ps: PackageStatuses = { packages: {}, serverProvidedAllPackagesHash: new Uint8Array(), errorMessage: '' };
          const sub = r.message();
          while (!sub.done) {
            const [f, wt] = sub.tag();
            if (f === 1 && wt === WireType.LEN) {
              const [key, p] = readMapEntry(sub.message(), (pr) => {
                const out: PackageStatus = { name: '', agentHasVersion: '', agentHasHash: new Uint8Array(), serverOfferedVersion: '', serverOfferedHash: new Uint8Array(), status: 0, errorMessage: '' };
                while (!pr.done) {
                  const [pf, pw] = pr.tag();
                  if (pf === 1 && pw === WireType.LEN) out.name = pr.string();
                  else if (pf === 2 && pw === WireType.LEN) out.agentHasVersion = pr.string();
                  else if (pf === 3 && pw === WireType.LEN) out.agentHasHash = copy(pr.bytes());
                  else if (pf === 4 && pw === WireType.LEN) out.serverOfferedVersion = pr.string();
                  else if (pf === 5 && pw === WireType.LEN) out.serverOfferedHash = copy(pr.bytes());
                  else if (pf === 6 && pw === WireType.VARINT) out.status = pr.uint32();
                  else if (pf === 7 && pw === WireType.LEN) out.errorMessage = pr.string();
                  else pr.skip(pw, pf);
                }
                return out;
              });
              if (p) ps.packages[key] = p;
            } else if (f === 2 && wt === WireType.LEN) ps.serverProvidedAllPackagesHash = copy(sub.bytes());
            else if (f === 3 && wt === WireType.LEN) ps.errorMessage = sub.string();
            else sub.skip(wt, f);
          }
          m.packageStatuses = ps;
          continue;
        }
        case 9:
          r.skip(wire, field);
          m.agentDisconnect = true;
          continue;
        case 12: {
          const caps: string[] = [];
          const sub = r.message();
          while (!sub.done) {
            const [f, wt] = sub.tag();
            if (f === 1 && wt === WireType.LEN) caps.push(sub.string());
            else sub.skip(wt, f);
          }
          m.customCapabilities = caps;
          continue;
        }
      }
    } else if (wire === WireType.VARINT) {
      if (field === 2) {
        m.sequenceNum = r.uint64();
        continue;
      }
      if (field === 4) {
        m.capabilities = r.uint64();
        continue;
      }
      if (field === 10) {
        m.flags = r.uint64();
        continue;
      }
    }
    r.skip(wire, field);
  }
  return m;
}

// ------------------------------------------------------------------------------ ServerToAgent

export function encodeServerToAgent(m: ServerToAgent): Buffer {
  const w = new PbWriter().bytes(1, m.instanceUid);
  if (m.errorResponse) {
    const e = new PbWriter().uint(1, m.errorResponse.type).string(2, m.errorResponse.errorMessage);
    if (m.errorResponse.retryAfterNanoseconds !== undefined) e.message(3, new PbWriter().uint(1, m.errorResponse.retryAfterNanoseconds));
    w.message(2, e);
  }
  if (m.remoteConfig) w.message(3, new PbWriter().message(1, writeConfigMap(m.remoteConfig.config)).bytes(2, m.remoteConfig.configHash));
  w.uint(6, m.flags).uint(7, m.capabilities);
  if (m.agentIdentification) w.message(8, new PbWriter().bytes(1, m.agentIdentification.newInstanceUid));
  if (m.command) w.message(9, new PbWriter().uint(1, m.command.type));
  return w.finish();
}

export function decodeServerToAgent(buf: Uint8Array): ServerToAgent {
  const r = new ProtoReader(buf);
  const m: ServerToAgent = { instanceUid: new Uint8Array(), flags: 0, capabilities: 0 };
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === WireType.LEN) m.instanceUid = copy(r.bytes());
    else if (field === 2 && wire === WireType.LEN) {
      const e: ServerErrorResponse = { type: 0, errorMessage: '' };
      const sub = r.message();
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.VARINT) e.type = sub.uint32();
        else if (f === 2 && wt === WireType.LEN) e.errorMessage = sub.string();
        else if (f === 3 && wt === WireType.LEN) {
          const ri = sub.message();
          while (!ri.done) {
            const [rf, rw] = ri.tag();
            if (rf === 1 && rw === WireType.VARINT) e.retryAfterNanoseconds = ri.int64Big();
            else ri.skip(rw, rf);
          }
        } else sub.skip(wt, f);
      }
      m.errorResponse = e;
    } else if (field === 3 && wire === WireType.LEN) {
      const rc: AgentRemoteConfig = { config: {}, configHash: new Uint8Array() };
      const sub = r.message();
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.LEN) rc.config = readConfigMap(sub.message());
        else if (f === 2 && wt === WireType.LEN) rc.configHash = copy(sub.bytes());
        else sub.skip(wt, f);
      }
      m.remoteConfig = rc;
    } else if (field === 6 && wire === WireType.VARINT) m.flags = r.uint64();
    else if (field === 7 && wire === WireType.VARINT) m.capabilities = r.uint64();
    else if (field === 8 && wire === WireType.LEN) {
      const sub = r.message();
      const id: { newInstanceUid: Uint8Array } = { newInstanceUid: new Uint8Array() };
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.LEN) id.newInstanceUid = copy(sub.bytes());
        else sub.skip(wt, f);
      }
      m.agentIdentification = id;
    } else if (field === 9 && wire === WireType.LEN) {
      const sub = r.message();
      const cmd = { type: 0 };
      while (!sub.done) {
        const [f, wt] = sub.tag();
        if (f === 1 && wt === WireType.VARINT) cmd.type = sub.uint32();
        else sub.skip(wt, f);
      }
      m.command = cmd;
    } else r.skip(wire, field);
  }
  return m;
}

// ------------------------------------------------------------------------------ helpers

/** Flattens OTLP-style attributes to strings (nested values as JSON). */
export function flattenAttributes(kvs: KeyValue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { key, value } of kvs) {
    if (!key || value === null) continue;
    out[key] = typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return out;
}

export function toKeyValues(attrs: Record<string, AnyValue>): KeyValue[] {
  return Object.entries(attrs).map(([key, value]) => ({ key, value }));
}
