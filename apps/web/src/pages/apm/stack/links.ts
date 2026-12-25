// Links from stack frames and code origins to the source file at the deployed revision.
// Pure and import-free so the server's vitest suite can test it (apps/server/test/sdk-python-ui.test.ts).

export type RepoHost = 'github' | 'gitlab' | 'bitbucket' | 'bitbucket-server' | 'azure' | 'gitea';

export interface RepoRef {
  host: RepoHost;
  /** Browsable URL of the repository: no credentials, no `.git`, no trailing slash. */
  url: string;
  /** Display name such as `acme/shop`. */
  name: string;
}

/** Where the deployed code lives: the repository and the revision (normally a commit SHA). */
export interface SourceRef {
  repo: RepoRef;
  revision: string;
}

export const HOST_LABELS: Record<RepoHost, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  'bitbucket-server': 'Bitbucket',
  azure: 'Azure DevOps',
  gitea: 'Gitea',
};

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i;
// scp-like syntax: [user@]host:path (git@github.com:acme/shop.git)
const SCP = /^(?:[^@/\s]+@)?([a-z0-9.-]+):(?!\/\/)(\S+)$/i;

function segmentsOf(path: string): string[] | null {
  const parts = path
    .replace(/[?#].*$/, '')
    .split('/')
    .filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) return null;
  const last = parts.length - 1;
  parts[last] = parts[last]!.replace(/\.git$/i, '');
  return parts[last] ? parts : null;
}

/**
 * Normalizes a repository URL as tools record it (`https://user:token@host/org/repo.git`,
 * `git@host:org/repo.git`, `ssh://git@host:7999/proj/repo.git`, Azure DevOps SSH `v3/` paths) into a
 * browsable URL. Credentials are always dropped. Returns null for hosts it cannot link to.
 */
export function parseRepoUrl(raw: string | null | undefined): RepoRef | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 2048) return null;
  s = s.replace(/^git\+/i, '');

  let web = 'https';
  let hostname: string;
  let port = '';
  let path: string;
  const scheme = SCHEME.exec(s);
  if (scheme) {
    const proto = scheme[1]!.toLowerCase();
    if (!['https', 'http', 'ssh', 'git'].includes(proto)) return null;
    if (proto === 'http') web = 'http';
    let u: URL;
    try {
      u = new URL(`${web}://${scheme[2]}`);
    } catch {
      return null;
    }
    hostname = u.hostname;
    // ssh and git:// ports are not the web UI's port
    if (u.port && (proto === 'https' || proto === 'http')) port = `:${u.port}`;
    path = u.pathname;
  } else {
    const scp = SCP.exec(s);
    if (!scp) return null;
    hostname = scp[1]!;
    path = scp[2]!;
  }
  hostname = hostname.toLowerCase().replace(/^www\./, '');
  if (!hostname || !/^[a-z0-9.-]+$/.test(hostname)) return null;
  const parts = segmentsOf(path);
  if (!parts) return null;
  const origin = `${web}://${hostname}${port}`;

  // Azure DevOps: dev.azure.com/{org}/{project}/_git/{repo}, {org}.visualstudio.com/[collection/]{project}/_git/{repo};
  // SSH: ssh.dev.azure.com:v3/{org}/{project}/{repo} and vs-ssh.visualstudio.com:v3/{org}/{project}/{repo}
  if (hostname === 'dev.azure.com' || hostname === 'ssh.dev.azure.com' || hostname.endsWith('.visualstudio.com')) {
    if (parts[0] === 'v3' && parts.length >= 4) {
      const [, org, project, repo] = parts;
      return { host: 'azure', url: `https://dev.azure.com/${org}/${project}/_git/${repo}`, name: `${org}/${project}/${repo}` };
    }
    const git = parts.indexOf('_git');
    if (git < 1 || git + 1 >= parts.length || (hostname !== 'dev.azure.com' && hostname.endsWith('.dev.azure.com'))) return null;
    if (hostname === 'dev.azure.com' && git < 2) return null;
    const repo = parts[git + 1]!;
    const prefix = parts.slice(0, git);
    const org = hostname === 'dev.azure.com' ? prefix[0]! : hostname.split('.')[0]!;
    return { host: 'azure', url: `${origin}/${prefix.join('/')}/_git/${repo}`, name: `${org}/${prefix[prefix.length - 1]}/${repo}` };
  }

  if (hostname === 'bitbucket.org') {
    if (parts.length < 2) return null;
    const name = parts.slice(0, 2).join('/');
    return { host: 'bitbucket', url: `${origin}/${name}`, name };
  }
  // Bitbucket Server / Data Center: clone URLs are /scm/{project}/{repo}, browse URLs /projects/{P}/repos/{r}
  if (hostname.includes('bitbucket')) {
    let rest = parts;
    if (rest[0] === 'scm') rest = rest.slice(1);
    else if (rest[0] === 'projects' && rest[2] === 'repos') rest = [rest[1]!, rest[3] ?? ''];
    if (rest.length < 2 || !rest[1]) return null;
    const [project, repo] = rest;
    return { host: 'bitbucket-server', url: `${origin}/projects/${project}/repos/${repo}`, name: `${project}/${repo}` };
  }

  if (hostname.includes('gitlab')) {
    // subgroups are allowed; browse URLs continue after /-/
    const dash = parts.indexOf('-');
    const repoParts = dash >= 0 ? parts.slice(0, dash) : parts;
    if (repoParts.length < 2) return null;
    const name = repoParts.join('/');
    return { host: 'gitlab', url: `${origin}/${name}`, name };
  }

  if (hostname.includes('github')) {
    if (parts.length < 2) return null;
    const name = parts.slice(0, 2).join('/');
    return { host: 'github', url: `${origin}/${name}`, name };
  }

  if (hostname === 'codeberg.org' || hostname.includes('gitea') || hostname.includes('forgejo')) {
    if (parts.length < 2) return null;
    const name = parts.slice(0, 2).join('/');
    return { host: 'gitea', url: `${origin}/${name}`, name };
  }
  return null;
}

const REVISION = /^[\w.\-/]{1,200}$/;
const isSha = (rev: string) => /^[0-9a-f]{7,64}$/i.test(rev);

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Link to `path` (relative to the repository root) at the revision, highlighting `line` when given. */
export function fileUrl(source: SourceRef, path: string, line?: number | null): string | null {
  const { repo, revision } = source;
  const clean = cleanRelative(path);
  if (!clean || !REVISION.test(revision)) return null;
  const n = typeof line === 'number' && Number.isFinite(line) && line > 0 ? Math.floor(line) : null;
  const rev = encodeURIComponent(revision);
  const p = encodePath(clean);
  switch (repo.host) {
    case 'github':
      return `${repo.url}/blob/${rev}/${p}${n ? `#L${n}` : ''}`;
    case 'gitlab':
      return `${repo.url}/-/blob/${rev}/${p}${n ? `#L${n}` : ''}`;
    case 'bitbucket':
      return `${repo.url}/src/${rev}/${p}${n ? `#lines-${n}` : ''}`;
    case 'bitbucket-server':
      return `${repo.url}/browse/${p}?at=${rev}${n ? `#${n}` : ''}`;
    case 'gitea':
      return `${repo.url}/src/commit/${rev}/${p}${n ? `#L${n}` : ''}`;
    case 'azure': {
      const version = `${isSha(revision) ? 'GC' : 'GT'}${rev}`;
      const lines = n ? `&line=${n}&lineEnd=${n + 1}&lineStartColumn=1&lineEndColumn=1&lineStyle=plain` : '';
      return `${repo.url}?path=${encodeURIComponent(`/${clean}`)}&version=${version}${lines}&_a=contents`;
    }
  }
}

/** Link to the revision itself (the deployed commit). */
export function revisionUrl(source: SourceRef): string | null {
  const { repo, revision } = source;
  if (!REVISION.test(revision)) return null;
  const rev = encodeURIComponent(revision);
  const sha = isSha(revision);
  switch (repo.host) {
    case 'github':
    case 'gitea':
      return `${repo.url}/${sha ? 'commit' : 'tree'}/${rev}`;
    case 'gitlab':
      return `${repo.url}/-/${sha ? 'commit' : 'tree'}/${rev}`;
    case 'bitbucket':
      return sha ? `${repo.url}/commits/${rev}` : `${repo.url}/src/${rev}`;
    case 'bitbucket-server':
      return sha ? `${repo.url}/commits/${rev}` : `${repo.url}/browse?at=${rev}`;
    case 'azure':
      return sha ? `${repo.url}/commit/${rev}` : `${repo.url}?version=GT${rev}`;
  }
}

export const shortRevision = (revision: string) => (isSha(revision) ? revision.slice(0, 7) : revision);

function attr(attrs: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!attrs) return null;
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

const URL_KEYS = ['vcs.repository.url.full', 'git.repository_url', '_dd.git.repository_url'];
const REVISION_KEYS = ['vcs.ref.head.revision', 'git.commit.sha', '_dd.git.commit.sha'];

/**
 * The repository and revision from resource attributes (OpenTelemetry `vcs.*`, as Opsvorn SDKs send
 * them, or Datadog's `git.*` tags), falling back to span attributes.
 */
export function sourceOf(resource: Record<string, unknown> | null | undefined, attributes?: Record<string, unknown> | null): SourceRef | null {
  const url = attr(resource, URL_KEYS) ?? attr(attributes, URL_KEYS);
  const revision = attr(resource, REVISION_KEYS) ?? attr(attributes, REVISION_KEYS);
  if (!url || !revision || !REVISION.test(revision)) return null;
  const repo = parseRepoUrl(url);
  return repo ? { repo, revision } : null;
}

// ------------------------------------------------------------------------------------------ paths

/** A clean repository-relative path (forward slashes, no leading `./` or `/`), or null. */
export function cleanRelative(path: string | null | undefined): string | null {
  if (typeof path !== 'string') return null;
  const p = path.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!p || p.length > 1024 || /^[a-z]:/i.test(p)) return null;
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '')) return null;
  return p;
}

/** A frame file as a forward-slash path: `file://` URLs decoded, bundler prefixes dropped. */
export function normalizeFile(file: string | null | undefined): string | null {
  if (typeof file !== 'string') return null;
  let f = file.trim();
  if (!f || f.startsWith('<') || f.length > 2048) return null; // <frozen ...>, <string>, <stdin>
  if (/^file:\/\//i.test(f)) {
    try {
      f = decodeURIComponent(new URL(f).pathname);
    } catch {
      return null;
    }
  }
  f = f.replace(/^webpack(-internal)?:\/\/\/?[^/]*\//, '').replace(/\\/g, '/');
  if (/^\/[a-z]:\//i.test(f)) f = f.slice(1); // /C:/app/x.py from a file:// URL
  if (/^[a-z][a-z0-9+.-]*:(?!\/)/i.test(f) || /^[a-z][a-z0-9+.-]+:\/\//i.test(f)) return null; // node:fs, https://cdn/x.js
  return f;
}

const isAbsolute = (f: string) => f.startsWith('/') || /^[a-z]:\//i.test(f);

/**
 * Directories that correspond to the repository root, learned from frames that carry both an
 * absolute `file` and a repository-relative `path` (`/srv/app/shop/views.py` + `shop/views.py`
 * gives `/srv/app/`). Longest first.
 */
export function rootsFrom(pairs: Iterable<{ file?: string | null; path?: string | null }>): string[] {
  const roots = new Set<string>();
  for (const { file, path } of pairs) {
    const f = normalizeFile(file);
    const p = cleanRelative(path);
    if (!f || !p || !isAbsolute(f) || !f.endsWith(`/${p}`)) continue;
    roots.add(f.slice(0, f.length - p.length));
  }
  return [...roots].sort((a, b) => b.length - a.length);
}

// Where images usually put the checkout (Docker WORKDIR conventions, AWS Lambda, Azure App Service).
const DEPLOY_ROOTS = ['/usr/src/app/', '/home/site/wwwroot/', '/var/task/', '/workspace/', '/srv/app/', '/opt/app/', '/app/', '/code/'];

/**
 * The repository-relative path of a frame's file: its own `path` when the SDK knew the root, else
 * the file with a known root removed (`roots`), else the part after the repository's directory
 * name (`/home/ci/build/shop/api/views.py` in repo `acme/shop` gives `api/views.py`), else the part
 * after a conventional deploy directory such as `/app/`. Whether the frame is in-app is the
 * caller's concern.
 */
export function repoPath(file: string | null | undefined, path: string | null | undefined, roots: readonly string[] = [], repoName?: string | null): string | null {
  const own = cleanRelative(path);
  if (own) return own;
  const f = normalizeFile(file);
  if (!f) return null;
  if (!isAbsolute(f)) return cleanRelative(f);
  for (const root of roots) if (f.startsWith(root) && f.length > root.length) return cleanRelative(f.slice(root.length));
  const name = repoName?.split('/').pop();
  if (name) {
    const marker = `/${name}/`;
    const at = f.indexOf(marker);
    if (at >= 0) {
      const rel = cleanRelative(f.slice(at + marker.length));
      if (rel) return rel;
    }
  }
  for (const root of DEPLOY_ROOTS) if (f.startsWith(root) && f.length > root.length) return cleanRelative(f.slice(root.length));
  return null;
}
