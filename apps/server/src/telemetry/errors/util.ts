// Small helpers shared by the error tracking modules.
import { createHash } from 'node:crypto';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

export function clampStr(v: unknown, max: number): string | null {
  if (v === undefined || v === null) return null;
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  const t = s.trim();
  return t ? t.slice(0, max) : null;
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Epoch ms from epoch ms, epoch seconds (Sentry floats) or an ISO date. */
export function toEpochMs(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return toEpochMs(n, fallback);
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

export const minuteOf = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;
export const hourOf = (ms: number) => Math.floor(ms / HOUR) * HOUR;

const globCache = new Map<string, RegExp>();

/** Case-insensitive glob: `*` any run of characters, `?` one character; a pattern without wildcards matches exactly. */
export function globToRegExp(pattern: string): RegExp {
  let re = globCache.get(pattern);
  if (!re) {
    const src = pattern
      .split('')
      .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('');
    re = new RegExp(`^${src}$`, 'is');
    if (globCache.size > 2000) globCache.clear();
    globCache.set(pattern, re);
  }
  return re;
}

export const globMatch = (pattern: string, value: string | null | undefined) => value !== null && value !== undefined && globToRegExp(pattern).test(value);

// ---------------------------------------------------------------- releases

/** `checkout@2.14.1` -> `2.14.1`; `v2.14.1` stays as sent. */
export function normalizeRelease(v: unknown): string | null {
  const s = clampStr(v, 200);
  if (!s) return null;
  const at = s.lastIndexOf('@');
  if (at > 0 && at < s.length - 1 && /\d/.test(s.slice(at + 1))) return s.slice(at + 1);
  return s;
}

const VERSION_RE = /^v?\d+(\.\d+)*([-+.][0-9A-Za-z.-]+)?$/;

export const looksLikeVersion = (v: string) => VERSION_RE.test(v);

function chunksOf(v: string): Array<number | string> {
  return (v.replace(/^v/i, '').match(/\d+|[^\d.+-]+/g) ?? []).map((c) => (/^\d+$/.test(c) ? Number(c) : c.toLowerCase()));
}

/**
 * Orders two releases: version-like strings compare numerically ("2.10.0" > "2.9.3", a pre-release
 * "2.0.0-rc1" < "2.0.0"); anything else falls back to the order the releases were first seen.
 */
export function compareReleases(a: string, b: string, firstSeen?: (r: string) => number | undefined): number {
  if (a === b) return 0;
  if (looksLikeVersion(a) && looksLikeVersion(b)) {
    const [coreA, preA] = splitPre(a);
    const [coreB, preB] = splitPre(b);
    const c = compareChunks(chunksOf(coreA), chunksOf(coreB));
    if (c !== 0) return c;
    if (preA && !preB) return -1;
    if (!preA && preB) return 1;
    return compareChunks(chunksOf(preA), chunksOf(preB));
  }
  const ta = firstSeen?.(a);
  const tb = firstSeen?.(b);
  if (ta !== undefined && tb !== undefined && ta !== tb) return ta < tb ? -1 : 1;
  return a < b ? -1 : 1;
}

function splitPre(v: string): [string, string] {
  const s = v.replace(/\+.*$/, '');
  const i = s.indexOf('-');
  return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : [s, ''];
}

function compareChunks(a: Array<number | string>, b: Array<number | string>): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    if (typeof x === 'number') return 1;
    if (typeof y === 'number') return -1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------- source links

/** Link to a file at a revision on GitHub, GitLab, Bitbucket or Azure DevOps (GitHub-style otherwise). */
export function sourceLink(repoUrl: string | null | undefined, ref: string | null | undefined, path: string | null | undefined, line?: number | null): string | null {
  if (!repoUrl || !path) return null;
  const repo = repoUrl.trim().replace(/\.git$/, '').replace(/\/+$/, '').replace(/^git@([^:]+):/, 'https://$1/');
  if (!/^https?:\/\//.test(repo)) return null;
  const rev = ref || 'HEAD';
  const file = repoPath(path);
  if (!file) return null;
  const n = line && line > 0 ? line : null;
  if (/gitlab/i.test(repo)) return `${repo}/-/blob/${rev}/${file}${n ? `#L${n}` : ''}`;
  if (/bitbucket/i.test(repo)) return `${repo}/src/${rev}/${file}${n ? `#lines-${n}` : ''}`;
  if (/dev\.azure\.com|visualstudio\.com/i.test(repo)) return `${repo}?path=/${file}&version=GC${rev}${n ? `&line=${n}&lineEnd=${n}&lineStartColumn=1&lineEndColumn=1` : ''}`;
  return `${repo}/blob/${rev}/${file}${n ? `#L${n}` : ''}`;
}

/** Repository-relative path of a frame file: strips URLs, webpack prefixes and common deploy roots. */
export function repoPath(file: string): string | null {
  let f = file.trim().replace(/[?#].*$/, '');
  f = f.replace(/^webpack:\/\/[^/]*\//, '').replace(/^(app|file):\/\/\/?/, '/').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  f = f.replace(/^\.\//, '').replace(/^\/(app|usr\/src\/app|srv|code|workspace|home\/[^/]+\/[^/]+)\//, '/');
  f = f.replace(/^\/+/, '');
  if (!f || f.includes('node_modules/') || f.startsWith('node:')) return null;
  return f;
}

/** Rows of `db.execute(sql…)` (node-postgres and PGlite both expose `.rows`). */
export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}

/** A number from a raw SQL value (bigints and numerics come back as strings). */
export function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
