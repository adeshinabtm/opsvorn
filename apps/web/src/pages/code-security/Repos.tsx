import type { CodeRepoSummary } from '@shared/codesec';
import { Activity, FolderGit2, KeyRound, SearchX, Terminal } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useCodeRepos } from './api';
import { CodeSecHeader, SeverityBar, SeverityCounts, shortSha } from './util';

export default function Repos() {
  useDocumentTitle('Repositories · Code security');
  const navigate = useNavigate();
  const repos = useCodeRepos();
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const all = repos.data ?? [];
    return needle ? all.filter((r) => r.name.toLowerCase().includes(needle) || r.services.some((s) => s.toLowerCase().includes(needle)) || r.team?.toLowerCase().includes(needle)) : all;
  }, [repos.data, q]);
  return (
    <>
      <CodeSecHeader tab="repos" />
      {repos.isLoading ? (
        <LoadingState />
      ) : repos.error ? (
        <ErrorState error={repos.error} onRetry={() => void repos.refetch()} />
      ) : !repos.data?.length ? (
        <Card>
          <EmptyState
            icon={<FolderGit2 />}
            title="No repositories yet"
            description="A repository appears the first time opsvorn-scan or a SARIF upload reports on it."
            action={
              <ButtonLink to="/code-security/setup" size="sm" variant="primary" icon={<Terminal />}>
                Set up scanning
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-2">
            <SearchInput value={q} onChange={setQ} placeholder="Filter by name, service or team…" />
            <span className="text-xs text-zinc-500">
              {list.length} of {repos.data.length}
            </span>
          </div>
          <Card className="overflow-hidden">
            {!list.length ? (
              <EmptyState icon={<SearchX />} title="No repositories match" compact />
            ) : (
              <Table>
                <THead>
                  <TH>Repository</TH>
                  <TH>Open findings</TH>
                  <TH className="w-40" />
                  <TH>Secrets</TH>
                  <TH>In production</TH>
                  <TH>Services</TH>
                  <TH className="text-right">Last scan</TH>
                </THead>
                <tbody>
                  {list.map((r) => (
                    <RepoRow key={r.id} r={r} onOpen={() => navigate(`/code-security/repos/${r.id}`)} />
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function RepoRow({ r, onOpen }: { r: CodeRepoSummary; onOpen: () => void }) {
  return (
    <TR onClick={onOpen}>
      <TD>
        <div className="flex items-center gap-2">
          <FolderGit2 className="size-4 shrink-0 text-zinc-500" />
          <Link to={`/code-security/repos/${r.id}`} onClick={(e) => e.stopPropagation()} className="font-medium text-zinc-100 hover:text-accent-200">
            {r.name}
          </Link>
          {r.team && <Badge tone="neutral">{r.team}</Badge>}
        </div>
        <div className="mt-0.5 pl-6 text-[11px] text-zinc-500">
          <span className="font-mono">{r.defaultBranch}</span>
          {r.lastCommit && <span className="font-mono"> · {shortSha(r.lastCommit)}</span>}
        </div>
      </TD>
      <TD>
        <div className="flex items-center gap-3">
          <span className="tabular w-8 text-[13px] font-medium text-zinc-100">{r.openTotal}</span>
          <SeverityCounts counts={r.open} />
        </div>
      </TD>
      <TD>
        <SeverityBar counts={r.open} />
      </TD>
      <TD>
        {r.secrets ? (
          <Badge tone="amber" icon={<KeyRound />}>
            {r.secrets}
          </Badge>
        ) : (
          <span className="text-xs text-zinc-600">—</span>
        )}
      </TD>
      <TD>
        {r.reachable ? (
          <Badge tone="violet" icon={<Activity />}>
            {r.reachable} reachable
          </Badge>
        ) : (
          <span className="text-xs text-zinc-600">—</span>
        )}
      </TD>
      <TD>
        {r.services.length ? (
          <span className="flex flex-wrap gap-1">
            {r.services.slice(0, 3).map((s) => (
              <span key={s} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[11px] text-zinc-300">
                {s}
              </span>
            ))}
            {r.services.length > 3 && <span className="text-[11px] text-zinc-500">+{r.services.length - 3}</span>}
          </span>
        ) : (
          <span className="text-xs text-zinc-600">Not mapped</span>
        )}
      </TD>
      <TD className="text-right text-xs text-zinc-500">
        {r.lastScanStatus === 'failed' ? <Badge tone="orange">Failed</Badge> : null} <RelativeTime value={r.lastScanAt} />
      </TD>
    </TR>
  );
}
