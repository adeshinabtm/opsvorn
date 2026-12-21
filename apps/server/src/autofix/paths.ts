// Maps runtime file paths (stack frames, findings) to repository paths, guesses languages and checks
// denied paths.

import { type AutofixFrameMapping, type AutofixPathMapping, globMatch } from '../shared/autofix';

/** Container and bundler prefixes stripped before looking a path up in the repository. */
const KNOWN_PREFIXES: RegExp[] = [
  /^webpack-internal:\/\/\/(?:\([^)]*\)\/)?/,
  /^webpack:\/\/(?:[^/]*\/)?/,
  /^(?:app|file|vite|rollup):\/\/+/,
  /^[A-Za-z]:\//,
  /^\/(?:usr\/src|opt|srv|home\/[^/]+|var\/www|var\/task|workspace|workspaces|code|build)\/(?:app\/)?/,
  /^\/app\//,
  /^\/src\/(?=.*\/)/,
  /^(?:\.\.?\/)+/,
  /^\//,
];

export interface RepoIndex {
  paths: Set<string>;
  byBase: Map<string, string[]>;
  truncated: boolean;
}

export function repoIndex(paths: string[], truncated = false): RepoIndex {
  const byBase = new Map<string, string[]>();
  for (const p of paths) {
    const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
    const list = byBase.get(base);
    if (list) list.push(p);
    else byBase.set(base, [p]);
  }
  return { paths: new Set(paths), byBase, truncated };
}

/** A runtime path without URL origin, query, line numbers or backslashes. */
export function cleanRuntimePath(file: string): string {
  return file
    .trim()
    .replace(/\\/g, '/')
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/[?#].*$/, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/^\(|\)$/g, '');
}

export interface MappedPath {
  path: string;
  mappedBy: AutofixFrameMapping;
}

/**
 * The repository path of a runtime file: exact, then the policy's prefix rules, then known container
 * prefixes, then the longest unique path suffix.
 */
export function mapToRepo(file: string | null | undefined, index: RepoIndex, mappings: AutofixPathMapping[] = []): MappedPath | null {
  if (!file) return null;
  const raw = cleanRuntimePath(file);
  if (!raw) return null;
  if (index.paths.has(raw)) return { path: raw, mappedBy: 'exact' };
  for (const m of mappings) {
    if (!m.from || !raw.startsWith(m.from)) continue;
    const candidate = (m.to + raw.slice(m.from.length)).replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    if (index.paths.has(candidate)) return { path: candidate, mappedBy: 'rule' };
  }
  let stripped = raw;
  for (let pass = 0; pass < 4; pass++) {
    const before = stripped;
    for (const re of KNOWN_PREFIXES) stripped = stripped.replace(re, '');
    if (index.paths.has(stripped)) return { path: stripped, mappedBy: 'prefix' };
    if (stripped === before) break;
  }
  return suffixMatch(stripped, index);
}

function suffixMatch(path: string, index: RepoIndex): MappedPath | null {
  const segs = path.split('/').filter(Boolean);
  if (!segs.length) return null;
  const candidates = index.byBase.get(segs[segs.length - 1]!.toLowerCase()) ?? [];
  if (!candidates.length) return null;
  // The longest run of trailing segments that a single repository path ends with.
  for (let i = 0; i < segs.length; i++) {
    const suffix = segs.slice(i).join('/').toLowerCase();
    const hits = candidates.filter((c) => {
      const lc = c.toLowerCase();
      return lc === suffix || lc.endsWith(`/${suffix}`);
    });
    if (hits.length === 1) return { path: hits[0]!, mappedBy: 'suffix' };
    if (hits.length > 1) {
      // Several files share the suffix: prefer the shallowest when it is a clear winner.
      const depth = (p: string) => p.split('/').length;
      const sorted = [...hits].sort((a, b) => depth(a) - depth(b));
      if (segs.length - i >= 2 && depth(sorted[0]!) < depth(sorted[1]!)) return { path: sorted[0]!, mappedBy: 'suffix' };
      return null;
    }
  }
  return null;
}

const LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  rb: 'ruby',
  php: 'php',
  cs: 'csharp',
  rs: 'rust',
  sql: 'sql',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  tf: 'hcl',
  md: 'markdown',
  txt: 'text',
};

export function languageOf(path: string): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (base === 'go.mod') return 'gomod';
  if (base === 'dockerfile') return 'dockerfile';
  if (/^requirements.*\.txt$/.test(base)) return 'pip';
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';
  return LANGUAGES[ext] ?? null;
}

export const isJsLike = (path: string) => /\.(?:[cm]?[jt]sx?)$/i.test(path);

/** The denied-path globs a path matches. */
export function deniedBy(path: string, globs: string[]): string | null {
  const p = path.replace(/^\/+/, '');
  for (const g of globs) {
    if (globMatch(g, p)) return g;
    // A glob without a directory part matches the file name anywhere.
    if (!g.includes('/') && globMatch(g, p.slice(p.lastIndexOf('/') + 1))) return g;
  }
  return null;
}

/** Repository paths are relative, normalized and stay inside the repository. */
export function safeRepoPath(path: string): string | null {
  const p = path.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '' || s === '.git')) return null;
  return p;
}
