// The subset of semver plugins need: x.y.z versions (optional prerelease) and npm-style ranges
// (^, ~, comparators, x-ranges, hyphen ranges and ||) for the manifest's `opsvorn` field.

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-.]+)?$/;

export function parseVersion(v: string): SemVer | null {
  const m = VERSION_RE.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] };
}

export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && parseVersion(v) !== null;

function comparePre(a: string[], b: string[]): number {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d) return Math.sign(d);
    } else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function cmp(a: SemVer, b: SemVer): number {
  return Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch) || comparePre(a.prerelease, b.prerelease);
}

/** Compares two version strings (invalid versions sort first). */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  return cmp(x, y);
}

type Op = '>' | '>=' | '<' | '<=' | '=';
interface Comparator {
  op: Op;
  v: SemVer;
}

const v3 = (major: number, minor: number, patch: number): SemVer => ({ major, minor, patch, prerelease: [] });

/** A partial version: missing or x/* parts are null. */
function partial(s: string): [number | null, number | null, number | null, string[]] | null {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-.]+))?$/.exec(s);
  if (!m) return null;
  const n = (p?: string) => (p === undefined || /^[xX*]$/.test(p) ? null : Number(p));
  const major = n(m[1]);
  const minor = major === null ? null : n(m[2]);
  const patch = minor === null ? null : n(m[3]);
  return [major, minor, patch, m[4] ? m[4].split('.') : []];
}

function expand(token: string): Comparator[] | null {
  if (token === '*' || token === '' || /^[xX]$/.test(token)) return [];
  const op = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(token)!;
  const p = partial(op[2]!.trim());
  if (!p) return null;
  const [major, minor, patch, pre] = p;
  const full = (a: number, b: number, c: number): SemVer => ({ major: a, minor: b, patch: c, prerelease: pre });
  switch (op[1]) {
    case '^': {
      if (major === null) return [];
      const lo = full(major, minor ?? 0, patch ?? 0);
      const hi = major > 0 || minor === null ? v3(major + 1, 0, 0) : minor > 0 || patch === null ? v3(0, minor + 1, 0) : v3(0, minor, patch + 1);
      return [
        { op: '>=', v: lo },
        { op: '<', v: hi },
      ];
    }
    case '~': {
      if (major === null) return [];
      const lo = full(major, minor ?? 0, patch ?? 0);
      const hi = minor === null ? v3(major + 1, 0, 0) : v3(major, minor + 1, 0);
      return [
        { op: '>=', v: lo },
        { op: '<', v: hi },
      ];
    }
    case '>':
    case '<=': {
      if (major === null) return op[1] === '>' ? [{ op: '<', v: v3(0, 0, 0) }] : [];
      if (minor === null) return [{ op: op[1] === '>' ? '>=' : '<', v: v3(major + 1, 0, 0) }];
      if (patch === null) return [{ op: op[1] === '>' ? '>=' : '<', v: v3(major, minor + 1, 0) }];
      return [{ op: op[1], v: full(major, minor, patch) }];
    }
    case '>=':
    case '<': {
      if (major === null) return op[1] === '<' ? [{ op: '<', v: v3(0, 0, 0) }] : [];
      return [{ op: op[1], v: full(major, minor ?? 0, patch ?? 0) }];
    }
    default: {
      if (major === null) return [];
      if (minor === null)
        return [
          { op: '>=', v: v3(major, 0, 0) },
          { op: '<', v: v3(major + 1, 0, 0) },
        ];
      if (patch === null)
        return [
          { op: '>=', v: v3(major, minor, 0) },
          { op: '<', v: v3(major, minor + 1, 0) },
        ];
      return [{ op: '=', v: full(major, minor, patch) }];
    }
  }
}

function parseRange(range: string): Comparator[][] | null {
  const sets: Comparator[][] = [];
  for (const alt of range.split('||')) {
    let s = alt.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(s);
    if (hyphen) s = `>=${hyphen[1]} <=${hyphen[2]}`;
    const tokens = s.replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
    const set: Comparator[] = [];
    for (const t of tokens.length ? tokens : ['*']) {
      const c = expand(t);
      if (!c) return null;
      set.push(...c);
    }
    sets.push(set);
  }
  return sets;
}

export const isRange = (r: unknown): r is string => typeof r === 'string' && r.length <= 200 && parseRange(r) !== null;

function test(c: Comparator, v: SemVer): boolean {
  const d = cmp(v, c.v);
  switch (c.op) {
    case '>':
      return d > 0;
    case '>=':
      return d >= 0;
    case '<':
      return d < 0;
    case '<=':
      return d <= 0;
    default:
      return d === 0;
  }
}

/** Whether a version satisfies a range. Prereleases only match comparators on the same x.y.z. */
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  const sets = parseRange(range);
  if (!v || !sets) return false;
  return sets.some(
    (set) =>
      set.every((c) => test(c, v)) &&
      (!v.prerelease.length || set.some((c) => c.v.prerelease.length && c.v.major === v.major && c.v.minor === v.minor && c.v.patch === v.patch)),
  );
}

/** The kind of change between two versions, for auto-update channels. */
export function diffKind(from: string, to: string): 'major' | 'minor' | 'patch' | 'none' {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b || cmp(b, a) <= 0) return 'none';
  if (b.major !== a.major) return 'major';
  if (b.minor !== a.minor) return 'minor';
  return 'patch';
}
