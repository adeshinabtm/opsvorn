import { GitBranch, Link2 } from 'lucide-react';
import { useState } from 'react';
import type { DevtoolsFacets } from '@shared/devtools';
import { Field, Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize, relativeTime } from '../../lib/format';
import { useMapRepo } from './api';

/** Default service name for a repository: its last path segment. */
const guessService = (repo: string) => repo.split('/').filter(Boolean).at(-1) ?? repo;

function MapRepoModal({ repo, services, onClose }: { repo: string | null; services: string[]; onClose: () => void }) {
  const [service, setService] = useState('');
  const map = useMapRepo(onClose);
  const value = service || (repo ? guessService(repo) : '');
  return (
    <Modal
      open={Boolean(repo)}
      onClose={onClose}
      icon={<Link2 />}
      title="Map repository to a service"
      description={
        <>
          Deployments of <span className="font-mono text-zinc-300">{repo}</span> will count towards this service, and every integration that reported them gets a rule so future deploys map
          automatically.
        </>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={map.isPending} disabled={!value.trim()} onClick={() => repo && map.mutate({ repo, service: value.trim() })}>
            Map repository
          </Button>
        </>
      }
    >
      <Field label="Service" hint="Use the service name from your traces, logs and metrics (the service tag) so deploys line up with APM.">
        <Input value={value} onChange={(e) => setService(e.target.value)} list="devtools-map-services" autoFocus placeholder="checkout" />
        <datalist id="devtools-map-services">
          {services.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </Field>
    </Modal>
  );
}

/** Callout listing repositories whose deployments have no service, with a fix-it. */
export function UnmappedRepos({ facets }: { facets: DevtoolsFacets }) {
  const isAdmin = useCan('admin');
  const [repo, setRepo] = useState<string | null>(null);
  const repos = facets.unmappedRepos;
  if (!repos.length) return null;
  return (
    <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.05] p-4" data-testid="unmapped-repos">
      <div className="flex items-start gap-3">
        <GitBranch className="mt-0.5 size-4 shrink-0 text-amber-300" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-amber-100">
            {pluralize(repos.length, 'repository', 'repositories')} {repos.length === 1 ? 'sends' : 'send'} deployments without a service
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            Map each repository to the service it deploys so its deploys count in DORA metrics, appear on the service page and mark APM charts.
            {!isAdmin && ' Ask an admin to map them.'}
          </p>
          <ul className="mt-2.5 flex flex-col gap-1.5">
            {repos.slice(0, 8).map((r) => (
              <li key={r.repo} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="font-mono text-zinc-200">{r.repo}</span>
                <span className="text-zinc-500">
                  {pluralize(r.deployments, 'deployment')}, last {relativeTime(r.lastAt)}
                </span>
                {isAdmin && (
                  <Button size="sm" variant="secondary" className="h-6" onClick={() => setRepo(r.repo)}>
                    Map to service
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <MapRepoModal key={repo ?? ''} repo={repo} services={facets.services} onClose={() => setRepo(null)} />
    </div>
  );
}
