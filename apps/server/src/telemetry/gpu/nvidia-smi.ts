// Parsers for the nvidia-smi CSV the Opsvorn Agent (or tools/opsvorn-gpu) posts. Contract (team
// hostagent, do not change): the body is the stdout of
//   nvidia-smi --query-gpu=<NVIDIA_SMI_GPU_FIELDS> --format=csv,noheader,nounits
//   nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits
// Values may be "[N/A]", "[Not Supported]", "[Unknown Error]", "[GPU requires reset]"; spacing
// varies by driver, and older drivers may omit trailing fields.

export const NVIDIA_SMI_GPU_FIELDS = [
  'timestamp',
  'uuid',
  'index',
  'name',
  'pci.bus_id',
  'driver_version',
  'utilization.gpu',
  'utilization.memory',
  'memory.total',
  'memory.used',
  'temperature.gpu',
  'power.draw',
  'power.limit',
  'clocks.sm',
  'clocks.mem',
  'pstate',
  'clocks_throttle_reasons.active',
  'ecc.errors.uncorrected.volatile.total',
] as const;

export const NVIDIA_SMI_APPS_FIELDS = ['gpu_uuid', 'pid', 'process_name', 'used_memory'] as const;

export const NVIDIA_SMI_GPU_COMMAND = `nvidia-smi --query-gpu=${NVIDIA_SMI_GPU_FIELDS.join(',')} --format=csv,noheader,nounits`;
export const NVIDIA_SMI_APPS_COMMAND = `nvidia-smi --query-compute-apps=${NVIDIA_SMI_APPS_FIELDS.join(',')} --format=csv,noheader,nounits`;

export interface SmiGpuRow {
  uuid: string;
  index: number | null;
  name: string;
  pciBusId: string | null;
  driverVersion: string | null;
  util: number | null;
  memUtil: number | null;
  memTotalMiB: number | null;
  memUsedMiB: number | null;
  temp: number | null;
  powerDraw: number | null;
  powerLimit: number | null;
  smClock: number | null;
  memClock: number | null;
  pstate: string | null;
  throttleMask: number | null;
  eccDbe: number | null;
  /** "reset-required", "lost", "unknown-error" when nvidia-smi reports them. */
  conditions: string[];
}

export interface SmiAppRow {
  gpuUuid: string;
  pid: number;
  name: string;
  usedMemoryMiB: number | null;
}

export interface SmiParseResult<T> {
  rows: T[];
  warnings: string[];
}

const MAX_WARNINGS = 20;
const MAX_ROWS = 4096;

/** "[N/A]", "N/A", "[Not Supported]"… → null; other bracketed values are conditions. */
function cell(raw: string | undefined): { value: string | null; condition: string | null } {
  if (raw === undefined) return { value: null, condition: null };
  const v = raw.trim();
  if (!v) return { value: null, condition: null };
  const bare = v.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (bare === 'n/a' || bare === 'not supported' || bare === 'not available' || bare === 'insufficient permissions' || bare === 'unknown') {
    return { value: null, condition: null };
  }
  if (bare.includes('requires reset')) return { value: null, condition: 'reset-required' };
  if (bare.includes('is lost')) return { value: null, condition: 'lost' };
  if (bare === 'unknown error') return { value: null, condition: 'unknown-error' };
  if (v.startsWith('[') && v.endsWith(']')) return { value: null, condition: null };
  return { value: v, condition: null };
}

function num(raw: string | null): number | null {
  if (raw === null) return null;
  const m = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function hexMask(raw: string | null): number | null {
  if (raw === null) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'not active' || v === 'active') return v === 'active' ? 1 : 0;
  const m = /^0x([0-9a-f]+)$/.exec(v);
  if (m) return parseInt(m[1].slice(-12), 16);
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}

function lines(text: string): string[] {
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

const FAILURE_LINE = /(unable to determine the device handle for gpu|gpu is lost|gpu requires reset|unknown error)/i;
const PCI_IN_LINE = /([0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])/i;

/** Parses `--query-gpu` CSV. Lines nvidia-smi prints for unreachable GPUs become lost rows. */
export function parseNvidiaSmiGpus(text: string): SmiParseResult<SmiGpuRow> {
  const rows: SmiGpuRow[] = [];
  const warnings: string[] = [];
  const warn = (msg: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(msg);
  };
  const all = lines(text);
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    if (rows.length >= MAX_ROWS) {
      warn(`only the first ${MAX_ROWS} GPUs were read`);
      break;
    }
    if (/^no devices were found/i.test(line)) continue;
    if (/^timestamp\s*,/i.test(line)) continue; // a header line from --format=csv without noheader
    const parts = line.split(',');
    if (parts.length < 4) {
      if (FAILURE_LINE.test(line)) {
        const pci = PCI_IN_LINE.exec(line)?.[1] ?? null;
        const condition = /requires reset/i.test(line) ? 'reset-required' : 'lost';
        rows.push(emptyRow(pci ? `pci:${normalizePciBusId(pci)}` : `unknown-${i}`, pci, condition));
        warn(`line ${i + 1}: ${line.slice(0, 160)}`);
      } else {
        warn(`line ${i + 1}: expected ${NVIDIA_SMI_GPU_FIELDS.length} fields, got ${parts.length}`);
      }
      continue;
    }
    if (parts.length > NVIDIA_SMI_GPU_FIELDS.length) {
      // A name containing commas: fold the extra fields back into it.
      const extra = parts.length - NVIDIA_SMI_GPU_FIELDS.length;
      parts.splice(3, extra + 1, parts.slice(3, 4 + extra).join(','));
    } else if (parts.length < NVIDIA_SMI_GPU_FIELDS.length) {
      warn(`line ${i + 1}: ${parts.length} of ${NVIDIA_SMI_GPU_FIELDS.length} fields (missing ones are treated as unknown)`);
    }
    const cells = NVIDIA_SMI_GPU_FIELDS.map((_, k) => cell(parts[k]));
    const conditions = [...new Set(cells.map((c) => c.condition).filter((c): c is string => c !== null))];
    const val = (k: number) => cells[k].value;
    const index = num(val(2));
    const pciBusId = val(4) ? normalizePciBusId(val(4)!) : null;
    let uuid = val(1);
    if (!uuid || !/^(GPU|MIG)-[0-9a-zA-Z-]+$/.test(uuid)) {
      if (!pciBusId && index === null) {
        warn(`line ${i + 1}: no GPU UUID, bus id or index; skipped`);
        continue;
      }
      uuid = pciBusId ? `pci:${pciBusId}` : `index:${index}`;
      warn(`line ${i + 1}: no GPU UUID; keyed by ${uuid}`);
    }
    rows.push({
      uuid,
      index: index === null ? null : Math.trunc(index),
      name: val(3) ?? '',
      pciBusId,
      driverVersion: val(5),
      util: pct(num(val(6))),
      memUtil: pct(num(val(7))),
      memTotalMiB: nonNeg(num(val(8))),
      memUsedMiB: nonNeg(num(val(9))),
      temp: num(val(10)),
      powerDraw: nonNeg(num(val(11))),
      powerLimit: nonNeg(num(val(12))),
      smClock: nonNeg(num(val(13))),
      memClock: nonNeg(num(val(14))),
      pstate: val(15) && /^P\d{1,2}$/i.test(val(15)!) ? val(15)!.toUpperCase() : null,
      throttleMask: hexMask(val(16)),
      eccDbe: nonNeg(num(val(17))),
      conditions,
    });
  }
  return { rows, warnings };
}

function emptyRow(uuid: string, pciBusId: string | null, condition: string): SmiGpuRow {
  return {
    uuid,
    index: null,
    name: '',
    pciBusId: pciBusId ? normalizePciBusId(pciBusId) : null,
    driverVersion: null,
    util: null,
    memUtil: null,
    memTotalMiB: null,
    memUsedMiB: null,
    temp: null,
    powerDraw: null,
    powerLimit: null,
    smClock: null,
    memClock: null,
    pstate: null,
    throttleMask: null,
    eccDbe: null,
    conditions: [condition],
  };
}

const pct = (n: number | null) => (n === null ? null : Math.min(100, Math.max(0, n)));
const nonNeg = (n: number | null) => (n === null || n < 0 ? null : n);

/** Parses `--query-compute-apps` CSV. Process names may contain commas. */
export function parseNvidiaSmiApps(text: string): SmiParseResult<SmiAppRow> {
  const rows: SmiAppRow[] = [];
  const warnings: string[] = [];
  const warn = (msg: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(msg);
  };
  const all = lines(text);
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    if (/^no running (compute )?processes found/i.test(line) || /^gpu_uuid\s*,/i.test(line)) continue;
    if (rows.length >= MAX_ROWS) {
      warn(`only the first ${MAX_ROWS} processes were read`);
      break;
    }
    const parts = line.split(',');
    if (parts.length < 2) {
      warn(`line ${i + 1}: expected 4 fields, got ${parts.length}`);
      continue;
    }
    const uuid = cell(parts[0]).value;
    const pid = num(cell(parts[1]).value);
    if (!uuid || pid === null) {
      warn(`line ${i + 1}: missing GPU UUID or pid`);
      continue;
    }
    let name = '';
    let mem: number | null = null;
    if (parts.length >= 4) {
      name = parts.slice(2, -1).join(',').trim();
      mem = nonNeg(num(cell(parts[parts.length - 1]).value));
    } else if (parts.length === 3) {
      name = parts[2].trim();
    }
    rows.push({ gpuUuid: uuid, pid: Math.trunc(pid), name: cell(name).value ?? '', usedMemoryMiB: mem });
  }
  return { rows, warnings };
}

/** "00000000:3B:00.0" and "PCI:0000:3b:00" → "3b:00" (bus:device), the part every tool prints. */
export function pciKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /([0-9a-f]{2}):([0-9a-f]{2})(?:\.[0-9a-f])?\s*\)?\s*$/i.exec(raw.trim());
  return m ? `${m[1]}:${m[2]}`.toLowerCase() : null;
}

/** Canonical "0000:3b:00.0" form (lower case, 4-digit domain). */
export function normalizePciBusId(raw: string): string {
  const m = /^(?:pci:)?([0-9a-f]{4,8}):([0-9a-f]{2}):([0-9a-f]{2})(?:\.([0-9a-f]))?$/i.exec(raw.trim());
  if (!m) return raw.trim().toLowerCase();
  return `${m[1].slice(-4)}:${m[2]}:${m[3]}.${m[4] ?? '0'}`.toLowerCase();
}

/** Basename of a process path ("/usr/bin/python3" → python3), as a metric tag. */
export function processTag(name: string): string {
  const base = name.trim().split(/[\\/]/).pop() ?? '';
  return (base.split(/\s+/)[0] || 'unknown').slice(0, 100);
}

// ---------------------------------------------------------------- kernel log XIDs

const XID_LINE = /NVRM: Xid \((PCI:[0-9a-f:.]+)\)\s*:\s*(\d+)\s*,?\s*(.*)$/i;

export interface KernelXid {
  pci: string;
  code: number;
  message: string;
}

/** Finds "NVRM: Xid (PCI:0000:3b:00): 79, pid=…, GPU has fallen off the bus." kernel lines. */
export function parseKernelXid(line: string): KernelXid | null {
  if (!line.includes('Xid')) return null;
  const m = XID_LINE.exec(line);
  if (!m) return null;
  const code = Number(m[2]);
  if (!Number.isInteger(code) || code <= 0 || code > 10_000) return null;
  return { pci: m[1], code, message: m[3].trim().slice(0, 300) };
}
