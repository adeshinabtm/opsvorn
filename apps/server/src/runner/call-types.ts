// The calls a private location answers (runner/calls.ts on the server, runner/answer.ts on the
// runner). Everything here travels as JSON.
import type { RunOutcome } from '../checks';
import type { CertScanResult } from '../shared/certs';
import type { DeviceTestResult } from '../shared/network';
import type { MonitorType } from '../shared/types';
import type { ScanOptions, ScanTarget } from '../telemetry/certs/scanner';
import type { ConnParams } from '../telemetry/dataobs/connect';
import type { AgentProbe, Snapshot } from '../telemetry/network/read';
import type { SnmpTarget } from '../telemetry/network/snmp';
import type { TracerouteResult } from '../telemetry/network/traceroute';

export interface Calls {
  check: { input: { type: MonitorType; config: Record<string, unknown>; timeoutMs: number }; output: RunOutcome };
  /** One read of telemetry/dbm/source.ts, by name, on a connection the runner keeps open. */
  database: { input: { connection: string; read: string; args: unknown[] }; output: unknown };
  /** One statement in its own READ ONLY transaction. */
  warehouse: { input: { connection: ConnParams; timeoutMs: number; sql: string; params: unknown[] }; output: { rows: Record<string, unknown>[] } | { unreachable: string } };
  'snmp.read': { input: { target: SnmpTarget; profile: string }; output: Snapshot };
  'snmp.test': { input: { target: SnmpTarget; profile: string }; output: DeviceTestResult };
  'snmp.scan': { input: { targets: SnmpTarget[] }; output: (AgentProbe | null)[] };
  traceroute: { input: { target: string; maxHops: number }; output: TracerouteResult };
  certificate: { input: { target: ScanTarget; options: ScanOptions }; output: CertScanResult };
}

export type CallKind = keyof Calls;

export interface RunnerCall {
  id: string;
  kind: CallKind;
  input: Calls[CallKind]['input'];
  timeoutMs: number;
}
