import { repositoryWebUrl } from '../../shared/devtools';

export interface RepoRef {
  /** Lowercased `owner/name` path (GitLab keeps every group: `group/sub/name`). */
  repo: string;
  /** Browsable https URL. */
  url: string;
  host: string;
}

/**
 * Normalizes a repository remote or web URL (https, ssh://, scp-like `git@host:owner/repo.git`,
 * GitLab `/-/…` pages, Azure DevOps `_git`) to a stable key and a browsable URL.
 */
export function normalizeRepo(input: string | null | undefined): RepoRef | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  if (!raw.includes('/')) return null;
  let base = repositoryWebUrl(raw);
  if (!base) {
    // A bare "owner/name" (Datadog's git.repository_url is sometimes just the path).
    if (/^[\w.-]+\/[\w./-]+$/.test(raw) && !raw.includes('://')) base = `https://github.com/${raw.replace(/\.git$/i, '')}`;
    else return null;
  }
  const u = new URL(base);
  const host = u.hostname.toLowerCase();
  let parts = u.pathname.split('/').filter(Boolean);
  const dash = parts.indexOf('-');
  if (dash > 0) parts = parts.slice(0, dash);
  if (host === 'github.com' || host === 'bitbucket.org') parts = parts.slice(0, 2);
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
    const git = parts.indexOf('_git');
    if (git > 0 && parts[git + 1]) parts = [...parts.slice(0, git), parts[git + 1]!];
  }
  if (parts.length < 2) return null;
  const path = parts.join('/');
  const webPath = host === 'dev.azure.com' && parts.length >= 3 ? `${parts.slice(0, -1).join('/')}/_git/${parts[parts.length - 1]}` : path;
  return { repo: path.toLowerCase(), url: `${u.protocol}//${u.host.toLowerCase()}/${webPath}`, host };
}

export const repoKey = (input: string | null | undefined): string | null => normalizeRepo(input)?.repo ?? null;

/** URL of a commit on the provider. */
export function commitUrl(repoUrl: string | null | undefined, sha: string | null | undefined, provider?: string | null): string | null {
  if (!repoUrl || !sha) return null;
  const base = repoUrl.replace(/\/+$/, '');
  if (provider === 'gitlab' || base.includes('gitlab')) return `${base}/-/commit/${sha}`;
  if (provider === 'bitbucket' || base.includes('bitbucket')) return `${base}/commits/${sha}`;
  return `${base}/commit/${sha}`;
}
