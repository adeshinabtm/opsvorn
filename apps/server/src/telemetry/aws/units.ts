// CloudWatch and OpenTelemetry (UCUM) units → Opsvorn metric units.

const CLOUDWATCH_UNITS: Record<string, string | null> = {
  seconds: 'second',
  microseconds: 'microsecond',
  milliseconds: 'millisecond',
  bytes: 'byte',
  kilobytes: 'kibibyte',
  megabytes: 'mebibyte',
  gigabytes: 'gibibyte',
  terabytes: 'tebibyte',
  bits: 'bit',
  kilobits: 'kilobit',
  megabits: 'megabit',
  gigabits: 'gigabit',
  terabits: 'terabit',
  percent: 'percent',
  count: null,
  none: null,
};

const UCUM_UNITS: Record<string, string | null> = {
  s: 'second',
  us: 'microsecond',
  ms: 'millisecond',
  by: 'byte',
  kby: 'kibibyte',
  mby: 'mebibyte',
  gby: 'gibibyte',
  tby: 'tebibyte',
  bit: 'bit',
  kbit: 'kilobit',
  mbit: 'megabit',
  gbit: 'gigabit',
  tbit: 'terabit',
  '%': 'percent',
  '1': null,
  '{count}': null,
};

function one(raw: string): string | null | undefined {
  const s = raw.trim().toLowerCase();
  if (s in CLOUDWATCH_UNITS) return CLOUDWATCH_UNITS[s];
  if (s in UCUM_UNITS) return UCUM_UNITS[s];
  return undefined;
}

/**
 * Maps a CloudWatch unit ("Bytes/Second", "Milliseconds") or the UCUM unit of an OpenTelemetry
 * metric stream ("By/s", "ms", "{Count}") to an Opsvorn unit; unknown units map to null.
 */
export function awsUnit(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const [num, den, ...rest] = raw.split('/');
  if (rest.length) return null;
  const n = one(num!);
  if (n === undefined) return null;
  if (den === undefined) return n;
  const d = den.trim().toLowerCase();
  if (d !== 'second' && d !== 's') return null;
  return n ? `${n}/second` : null;
}
