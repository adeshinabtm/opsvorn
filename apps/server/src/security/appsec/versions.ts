// Version ordering per package ecosystem and evaluation of OSV "affected" ranges, used for offline
// matching (imported OSV dumps) and to pick the fixed version to upgrade to.

export type Compare = (a: string, b: string) => number;

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);

// ------------------------------------------------------------------------------------------ semver

interface SemverParts {
  release: number[];
  pre: string[];
}

function semverParts(raw: string): SemverParts {
  let v = raw.trim().replace(/^[=v]+/i, '');
  const plus = v.indexOf('+');
  if (plus >= 0) v = v.slice(0, plus);
  const dash = v.search(/-/);
  const main = dash >= 0 ? v.slice(0, dash) : v;
  const pre = dash >= 0 ? v.slice(dash + 1).split('.').filter(Boolean) : [];
  const release = main.split('.').map((p) => {
    const m = /^\d+/.exec(p);
    return m ? Number(m[0]) : 0;
  });
  while (release.length < 3) release.push(0);
  return { release, pre };
}

function compareIdentifiers(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return sign(Number(a) - Number(b));
  if (an) return -1;
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semantic Versioning 2.0 precedence; tolerates a "v" prefix, missing parts and extra release parts (NuGet). */
export function compareSemver(a: string, b: string): number {
  const pa = semverParts(a);
  const pb = semverParts(b);
  const len = Math.max(pa.release.length, pb.release.length);
  for (let i = 0; i < len; i++) {
    const d = (pa.release[i] ?? 0) - (pb.release[i] ?? 0);
    if (d) return sign(d);
  }
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length ? -1 : pb.pre.length ? 1 : 0;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    if (pa.pre[i] === undefined) return -1;
    if (pb.pre[i] === undefined) return 1;
    const d = compareIdentifiers(pa.pre[i]!, pb.pre[i]!);
    if (d) return d;
  }
  return 0;
}

// ------------------------------------------------------------------------------------------ PEP 440

interface Pep440 {
  epoch: number;
  release: number[];
  /** [phase, n]: phase a=0, b=1, rc=2; null = final release */
  pre: [number, number] | null;
  post: number | null;
  dev: number | null;
}

const PEP_RE =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+[a-z0-9.]+)?$/;

function parsePep440(raw: string): Pep440 | null {
  const m = PEP_RE.exec(raw.trim().toLowerCase());
  if (!m) return null;
  const release = m[2]!.split('.').map(Number);
  while (release.length > 1 && release[release.length - 1] === 0) release.pop();
  const phase = m[3];
  const pre: [number, number] | null = phase
    ? [phase.startsWith('a') ? 0 : phase.startsWith('b') ? 1 : 2, Number(m[4] || 0)]
    : null;
  const post = m[5] !== undefined ? Number(m[5]) : m[6] ? Number(m[7] || 0) : null;
  const dev = m[8] ? Number(m[9] || 0) : null;
  return { epoch: Number(m[1] || 0), release, pre, post, dev };
}

/** PEP 440 ordering for PyPI ("1.0.dev1" < "1.0a1" < "1.0" < "1.0.post1"); unparsable versions fall back to semver-ish order. */
export function comparePep440(a: string, b: string): number {
  const pa = parsePep440(a);
  const pb = parsePep440(b);
  if (!pa || !pb) return compareGeneric(a, b);
  if (pa.epoch !== pb.epoch) return sign(pa.epoch - pb.epoch);
  for (let i = 0; i < Math.max(pa.release.length, pb.release.length); i++) {
    const d = (pa.release[i] ?? 0) - (pb.release[i] ?? 0);
    if (d) return sign(d);
  }
  // A dev release without pre/post sorts before any pre-release of the same version.
  const preKey = (p: Pep440): number[] => (p.pre ? [p.pre[0], p.pre[1]] : p.dev !== null && p.post === null ? [-1, 0] : [3, 0]);
  const ka = preKey(pa);
  const kb = preKey(pb);
  if (ka[0] !== kb[0]) return sign(ka[0]! - kb[0]!);
  if (ka[1] !== kb[1]) return sign(ka[1]! - kb[1]!);
  const postA = pa.post ?? -1;
  const postB = pb.post ?? -1;
  if (postA !== postB) return sign(postA - postB);
  const devA = pa.dev ?? Number.POSITIVE_INFINITY;
  const devB = pb.dev ?? Number.POSITIVE_INFINITY;
  return devA === devB ? 0 : devA < devB ? -1 : 1;
}

// ------------------------------------------------------------------------------------------ RubyGems / Maven / generic

function segments(v: string): Array<number | string> {
  return (v.toLowerCase().match(/\d+|[a-z]+/g) ?? []).map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

/** RubyGems: letters mark a pre-release ("1.0.0.rc1" < "1.0.0"); trailing zero segments are ignored. */
export function compareRubyGems(a: string, b: string): number {
  const sa = segments(a);
  const sb = segments(b);
  const trim = (s: Array<number | string>) => {
    while (s.length && s[s.length - 1] === 0) s.pop();
    return s;
  };
  trim(sa);
  trim(sb);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i];
    const y = sb[i];
    if (x === undefined) return typeof y === 'string' ? 1 : -1;
    if (y === undefined) return typeof x === 'string' ? -1 : 1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return sign(x - y);
    } else if (typeof x === 'string' && typeof y === 'string') {
      if (x !== y) return x < y ? -1 : 1;
    } else return typeof x === 'string' ? -1 : 1;
  }
  return 0;
}

const MAVEN_QUALIFIERS: Record<string, number> = { alpha: 1, a: 1, beta: 2, b: 2, milestone: 3, m: 3, rc: 4, cr: 4, snapshot: 5, '': 6, ga: 6, final: 6, release: 6, sp: 7 };

/** Maven ordering (simplified ComparableVersion): alpha < beta < milestone < rc < snapshot < release < sp. */
export function compareMaven(a: string, b: string): number {
  const sa = segments(a);
  const sb = segments(b);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i] ?? (typeof sb[i] === 'number' ? 0 : '');
    const y = sb[i] ?? (typeof sa[i] === 'number' ? 0 : '');
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return sign(x - y);
      continue;
    }
    if (typeof x === 'number') return 1;
    if (typeof y === 'number') return -1;
    const qx = MAVEN_QUALIFIERS[x] ?? 6.5;
    const qy = MAVEN_QUALIFIERS[y] ?? 6.5;
    if (qx !== qy) return sign(qx - qy);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Tokenized fallback: numbers numerically, words lexically, words before numbers. */
export function compareGeneric(a: string, b: string): number {
  return compareRubyGems(a.replace(/^v/i, ''), b.replace(/^v/i, ''));
}

export function comparatorFor(ecosystem: string): Compare {
  switch (ecosystem.split(':')[0]) {
    case 'PyPI':
      return comparePep440;
    case 'RubyGems':
      return compareRubyGems;
    case 'Maven':
      return compareMaven;
    case 'npm':
    case 'crates.io':
    case 'Go':
    case 'NuGet':
    case 'Packagist':
    case 'Pub':
    case 'Hex':
      return compareSemver;
    default:
      return compareGeneric;
  }
}

/** Package name as matched against OSV: PyPI names are PEP 503 normalized, case-insensitive ecosystems lowercased. */
export function normalizeName(ecosystem: string, name: string): string {
  const eco = ecosystem.split(':')[0];
  const n = name.trim();
  if (eco === 'PyPI') return n.toLowerCase().replace(/[-_.]+/g, '-');
  if (eco === 'npm' || eco === 'NuGet' || eco === 'Packagist' || eco === 'crates.io') return n.toLowerCase();
  return n;
}

/** Version as stored and sent to OSV (Go versions drop the "v" prefix and "+incompatible"). */
export function normalizeVersion(ecosystem: string, version: string): string {
  let v = version.trim();
  if (ecosystem === 'Go') v = v.replace(/^v/, '').replace(/\+incompatible$/, '');
  return v;
}

// ------------------------------------------------------------------------------------------ OSV ranges

export interface OsvEvent {
  introduced?: string;
  fixed?: string;
  last_affected?: string;
  limit?: string;
}

export interface OsvAffected {
  package?: { ecosystem?: string; name?: string; purl?: string };
  ranges?: Array<{ type?: string; events?: OsvEvent[] }>;
  versions?: string[];
  database_specific?: Record<string, unknown>;
  ecosystem_specific?: Record<string, unknown>;
}

const eventVersion = (e: OsvEvent) => e.introduced ?? e.fixed ?? e.last_affected ?? e.limit ?? '';

function sortedEvents(events: OsvEvent[], cmp: Compare): OsvEvent[] {
  return [...events].sort((x, y) => {
    const vx = eventVersion(x);
    const vy = eventVersion(y);
    if (x.introduced === '0') return y.introduced === '0' ? 0 : -1;
    if (y.introduced === '0') return 1;
    return cmp(vx, vy);
  });
}

function rangeAffects(events: OsvEvent[], version: string, cmp: Compare): boolean {
  let affected = false;
  for (const e of sortedEvents(events, cmp)) {
    if (e.introduced !== undefined) {
      if (e.introduced === '0' || cmp(version, e.introduced) >= 0) affected = true;
    } else if (e.fixed !== undefined) {
      if (cmp(version, e.fixed) >= 0) affected = false;
    } else if (e.last_affected !== undefined) {
      if (cmp(version, e.last_affected) > 0) affected = false;
    } else if (e.limit !== undefined) {
      if (e.limit !== '*' && cmp(version, e.limit) >= 0) affected = false;
    }
  }
  return affected;
}

/** True when the package version falls inside one of the entry's SEMVER/ECOSYSTEM ranges or explicit versions. */
export function isAffected(ecosystem: string, version: string, affected: OsvAffected): boolean {
  const cmp = comparatorFor(ecosystem);
  const v = normalizeVersion(ecosystem, version);
  if (affected.versions?.some((x) => x === v || cmp(normalizeVersion(ecosystem, x), v) === 0)) return true;
  for (const r of affected.ranges ?? []) {
    if (r.type === 'GIT' || !r.events?.length) continue;
    if (rangeAffects(r.events, v, cmp)) return true;
  }
  return false;
}

/** The lowest fixed version above `version` among the entry's ranges (null when no fix is published). */
export function fixedVersionFor(ecosystem: string, version: string, affected: OsvAffected): string | null {
  const cmp = comparatorFor(ecosystem);
  const v = normalizeVersion(ecosystem, version);
  let best: string | null = null;
  for (const r of affected.ranges ?? []) {
    if (r.type === 'GIT') continue;
    for (const e of r.events ?? []) {
      if (e.fixed === undefined || cmp(e.fixed, v) <= 0) continue;
      if (best === null || cmp(e.fixed, best) < 0) best = e.fixed;
    }
  }
  return best;
}

/** Human-readable affected ranges ("< 4.17.21", ">= 2.0.0, < 2.3.1"). */
export function describeRanges(affected: OsvAffected): string[] {
  const out: string[] = [];
  for (const r of affected.ranges ?? []) {
    if (r.type === 'GIT') continue;
    let lower: string | null = null;
    for (const e of r.events ?? []) {
      if (e.introduced !== undefined) lower = e.introduced === '0' ? '' : `>= ${e.introduced}`;
      else if (e.fixed !== undefined || e.last_affected !== undefined) {
        const upper = e.fixed !== undefined ? `< ${e.fixed}` : `<= ${e.last_affected}`;
        out.push([lower, upper].filter(Boolean).join(', '));
        lower = null;
      }
    }
    if (lower !== null) out.push(lower || 'all versions');
  }
  if (affected.versions?.length && !out.length) out.push(affected.versions.slice(0, 5).join(', ') + (affected.versions.length > 5 ? ', …' : ''));
  return out;
}

/** The largest of several versions (for "upgrade to" when one package has several vulnerabilities). */
export function maxVersion(ecosystem: string, versions: string[]): string | null {
  const cmp = comparatorFor(ecosystem);
  return versions.reduce<string | null>((best, v) => (best === null || cmp(v, best) > 0 ? v : best), null);
}
