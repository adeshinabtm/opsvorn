import { ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { shortSha } from '@shared/devtools';
import type { CoverageRepo } from '@shared/quality';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { ButtonLink, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { Sparkline } from '../usage/parts';
import { useCoverageRepos } from './api';
import { Change, CoverageBar } from './common';

/** Coverage moves by a few points, so the line starts a little below its lowest value instead of at zero. */
export const trend = (history: CoverageRepo['history']) => {
  const floor = Math.min(...history.map((h) => h.percent)) - 5;
  return history.map((h) => h.percent - floor);
};

export default function Coverage() {
  useDocumentTitle('Code coverage');
  const repos = useCoverageRepos();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const shown = useMemo(() => repos.data?.filter((r) => r.repo.toLowerCase().includes(q.trim().toLowerCase())) ?? [], [repos.data, q]);

  return (
    <QueryState query={repos}>
      {(all) =>
        all.length ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 basis-72 text-xs text-zinc-500">The newest report of every repository, from its default branch when there is one.</p>
              {all.length > 8 && <SearchInput value={q} onChange={setQ} placeholder="Find a repository" className="w-60" />}
            </div>
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Repository</TH>
                  <TH>Coverage</TH>
                  <TH priority={2}>Change</TH>
                  <TH priority={3}>Trend</TH>
                  <TH priority={2}>Commit</TH>
                  <TH className="text-right">Updated</TH>
                </THead>
                <tbody>
                  {shown.map((r) => (
                    <TR key={r.repo} onClick={() => navigate(`/quality/coverage/${r.latest.id}`)}>
                      <TD className="max-w-64">
                        <Link to={`/quality/coverage/${r.latest.id}`} className="focus-ring block truncate rounded text-[13px] font-medium text-zinc-100 hover:text-accent-200">
                          {r.repo}
                        </Link>
                      </TD>
                      <TD>
                        <CoverageBar of={r.latest} />
                      </TD>
                      <TD priority={2}>
                        <Change value={r.change} />
                      </TD>
                      <TD priority={3}>{r.history.length > 1 && <Sparkline values={trend(r.history)} color="#34d399" width={96} height={24} />}</TD>
                      <TD priority={2} className="font-mono text-[11px] text-zinc-500">
                        {shortSha(r.latest.sha)}
                        {r.latest.branch && <span className="ml-2">{r.latest.branch}</span>}
                      </TD>
                      <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
                        <RelativeTime value={r.latest.updatedAt} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
              {!shown.length && <EmptyState compact title="No repository matches" />}
            </Card>
          </div>
        ) : (
          <Card>
            <EmptyState
              icon={<ShieldCheck />}
              title="No coverage reports yet"
              description="Run opsvornctl coverage after your tests. It finds the reports of the usual tools and shows which changed lines no test runs."
              action={
                <ButtonLink to="/quality/setup" variant="primary" size="sm">
                  Set up CI
                </ButtonLink>
              }
            />
          </Card>
        )
      }
    </QueryState>
  );
}
