import { clsx } from 'clsx';
import { FileCode2, GitCommitHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { shortSha, sourceLink } from '@shared/devtools';
import { useSourceLocation } from './api';

export { repositoryWebUrl, shortSha, sourceLink } from '@shared/devtools';

export interface SourceLinkProps {
  /** Repository remote (https, ssh or `git@host:owner/repo.git`); omit to look it up from `service`. */
  repoUrl?: string | null;
  sha?: string | null;
  /** Resolves the repository and commit of a service version (deployments, then span tags). */
  service?: string | null;
  env?: string | null;
  version?: string | null;
  /** File path inside the repository (a stack frame), with an optional line. */
  path?: string | null;
  line?: number | null;
  label?: ReactNode;
  className?: string;
}

/**
 * Links a commit, or a file and line at a commit, on its code host (GitHub, GitLab, Bitbucket,
 * Azure DevOps). Without a repository URL it resolves the code of `service` (and `env`/`version`)
 * from Opsvorn's deployments and span tags; when nothing is known it renders the label as text.
 */
export function SourceLink({ repoUrl, sha, service, env, version, path, line, label, className }: SourceLinkProps) {
  const lookup = useSourceLocation(repoUrl ? null : service, env, version);
  const repo = repoUrl ?? lookup.data?.repositoryUrl ?? null;
  const rev = sha ?? (repoUrl ? null : (lookup.data?.sha ?? null));
  const href = sourceLink(repo, rev, path, line);
  const file = path ? `${path.split('/').pop()}${line ? `:${line}` : ''}` : null;
  const text = label ?? file ?? (shortSha(rev) || null);
  if (!text) return <span className="text-zinc-600">—</span>;
  const Icon = path ? FileCode2 : GitCommitHorizontal;
  const inner = (
    <>
      <Icon className="size-3.5 shrink-0 opacity-70" />
      <span className="truncate">{text}</span>
    </>
  );
  const cls = clsx('inline-flex min-w-0 items-center gap-1 font-mono text-xs', className);
  if (!href) return <span className={clsx(cls, 'text-zinc-400')}>{inner}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={clsx(cls, 'text-sky-300 hover:text-sky-200 hover:underline')}
      title={path ? `${path}${line ? `:${line}` : ''}${rev ? ` @ ${shortSha(rev)}` : ''}` : (rev ?? undefined)}
      onClick={(e) => e.stopPropagation()}
    >
      {inner}
    </a>
  );
}
