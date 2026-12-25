import type { CodeRepoDetail, CodeScanSummary } from '@shared/codesec';
import { Activity, ArrowLeft, Bug, FolderGit2, GitBranch, GitPullRequest, KeyRound, RefreshCw, Route, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, TagInput, useTagDraft } from '../../components/form';
import { Badge, Button, ButtonLink, ExternalA } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatMs, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { useCodeRepo, useDeleteRepo, useRefreshContext, useUpdateRepo } from './api';
import { ScanGateBadge, scanTitle } from './Overview';
import { CodeSecHeader, MetaChip, SeverityCounts, shortSha } from './util';

export default function RepoDetail() {
  const { id } = useParams();
  const q = useCodeRepo(id);
  useDocumentTitle(q.data ? `${q.data.name} · Code security` : 'Repository · Code security');
  if (q.isLoading)
    return (
      <>
        <CodeSecHeader tab="repos" />
        <LoadingState />
      </>
    );
  if (q.error && (q.error as { status?: number }).status === 404) return <NotFound />;
  if (q.error || !q.data)
    return (
      <>
        <CodeSecHeader tab="repos" />
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  return <RepoBody r={q.data} />;
}

function RepoBody({ r }: { r: CodeRepoDetail }) {
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const del = useDeleteRepo();
  const highPlus = r.open.critical + r.open.high;
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${r.name}?`,
      message: 'This removes the repository with every scan, finding and triage decision. A later scan starts again from scratch.',
      confirmLabel: 'Delete repository',
      danger: true,
      typeToConfirm: r.name,
    });
    if (ok) del.mutate(r.id, { onSuccess: () => navigate('/code-security/repos') });
  };
  return (
    <>
      <CodeSecHeader tab="repos" />
      <Link to="/code-security/repos" className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
        <ArrowLeft className="size-3.5" />
        Repositories
      </Link>
      <div className="mb-5 flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-zinc-50">
            <FolderGit2 className="size-5 text-zinc-500" />
            {r.name}
          </h2>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <MetaChip label="default">{r.defaultBranch}</MetaChip>
            {r.lastCommit && <MetaChip label="last scanned">{shortSha(r.lastCommit)}</MetaChip>}
            {r.team && <MetaChip label="team" mono={false}>{r.team}</MetaChip>}
            {r.url && /^https?:\/\//i.test(r.url) && (
              <ExternalA href={r.url} className="text-xs">
                {r.url.replace(/^https?:\/\//, '')}
              </ExternalA>
            )}
            <span className="text-xs text-zinc-500">
              Last scan <RelativeTime value={r.lastScanAt} />
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ButtonLink to={`/code-security/findings?repo=${r.id}`} size="sm" variant="primary" icon={<Bug />}>
            View findings
          </ButtonLink>
          {isAdmin && (
            <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={() => void remove()} loading={del.isPending} aria-label={`Delete ${r.name}`}>
              Delete
            </Button>
          )}
        </div>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Open findings" value={formatNumber(r.openTotal)} sub={<SeverityCounts counts={r.open} />} icon={<Bug />} to={`/code-security/findings?repo=${r.id}`} />
        <Stat
          label="Critical and high"
          value={formatNumber(highPlus)}
          tone={r.open.critical ? 'rose' : highPlus ? 'amber' : 'neutral'}
          to={`/code-security/findings?repo=${r.id}&severity=critical,high`}
        />
        <Stat label="Leaked secrets" value={formatNumber(r.secrets)} tone={r.secrets ? 'amber' : 'neutral'} icon={<KeyRound />} to={`/code-security/secrets?repo=${r.id}`} />
        <Stat
          label="Reachable in production"
          value={formatNumber(r.reachable)}
          tone={r.reachable ? 'rose' : 'neutral'}
          icon={<Activity />}
          to={`/code-security/findings?repo=${r.id}&reachable=true`}
          sub={r.services.length ? r.services.join(', ') : 'No services mapped'}
        />
        <Stat label="Route handlers" value={formatNumber(r.routes)} icon={<Route />} sub="Matched against APM traffic" />
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-4">
          <SectionCard title="Pull requests" icon={<GitPullRequest />} bodyClassName="p-0">
            {!r.pulls.length ? (
              <EmptyState compact title="No pull request scans" description="Run opsvorn-scan with --pr in CI to gate pull requests on new findings." />
            ) : (
              <Table>
                <THead>
                  <TH>Pull request</TH>
                  <TH>Gate</TH>
                  <TH>New findings</TH>
                  <TH className="text-right">Scanned</TH>
                </THead>
                <tbody>
                  {r.pulls.map((p) => (
                    <TR key={p.pr}>
                      <TD>
                        <span className="font-medium text-zinc-100">#{p.pr}</span> <span className="text-zinc-300">{p.title}</span>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-500">
                          {p.branch} · {shortSha(p.commit)}
                        </div>
                      </TD>
                      <TD>
                        {p.gate ? (
                          <Badge tone={p.gate.status === 'passed' ? 'emerald' : 'rose'} title={p.gate.summary}>
                            {p.gate.status === 'passed' ? 'Passed' : 'Failed'}
                          </Badge>
                        ) : (
                          <span className="text-xs text-zinc-600">—</span>
                        )}
                      </TD>
                      <TD>
                        {p.newFindings ? (
                          <Link to={`/code-security/findings?repo=${r.id}&branch=${encodeURIComponent(p.branch)}`} className="tabular text-rose-300 hover:underline">
                            {p.newFindings} new
                          </Link>
                        ) : (
                          <span className="text-xs text-zinc-500">None</span>
                        )}
                      </TD>
                      <TD className="text-right text-xs text-zinc-500">
                        <RelativeTime value={p.lastScanAt} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>

          <SectionCard title="Branches" icon={<GitBranch />} bodyClassName="p-0">
            {!r.branches.length ? (
              <EmptyState compact title="No branches scanned" />
            ) : (
              <Table>
                <THead>
                  <TH>Branch</TH>
                  <TH>Open</TH>
                  <TH>Commit</TH>
                  <TH className="text-right">Scanned</TH>
                </THead>
                <tbody>
                  {r.branches.map((b) => (
                    <TR key={b.branch}>
                      <TD>
                        <Link
                          to={`/code-security/findings?repo=${r.id}&branch=${encodeURIComponent(b.branch)}`}
                          className="font-mono text-[13px] text-zinc-200 hover:text-accent-200"
                        >
                          {b.branch}
                        </Link>
                        {b.isDefault && (
                          <Badge tone="accent" className="ml-2">
                            default
                          </Badge>
                        )}
                      </TD>
                      <TD className="tabular">{b.open}</TD>
                      <TD className="font-mono text-xs text-zinc-400">{shortSha(b.lastCommit)}</TD>
                      <TD className="text-right text-xs text-zinc-500">
                        <RelativeTime value={b.lastScanAt} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>

          <SectionCard title="Recent scans" bodyClassName="p-0">
            <ScansTable scans={r.scans} />
          </SectionCard>
        </div>
        <div className="min-w-0 space-y-4">
          <RuntimeMapping r={r} />
          <RepoSettings r={r} />
        </div>
      </div>
    </>
  );
}

export function ScansTable({ scans, showRepo }: { scans: CodeScanSummary[]; showRepo?: boolean }) {
  const navigate = useNavigate();
  if (!scans.length) return <EmptyState compact title="No scans yet" />;
  return (
    <Table>
      <THead>
        <TH>Scan</TH>
        <TH>Commit</TH>
        <TH>Result</TH>
        <TH>Findings</TH>
        <TH className="text-right">When</TH>
      </THead>
      <tbody>
        {scans.map((s) => (
          <TR key={s.id} onClick={() => navigate(`/code-security/scans/${s.id}`)}>
            <TD>
              <Link to={`/code-security/scans/${s.id}`} onClick={(e) => e.stopPropagation()} className="font-medium text-zinc-100 hover:text-accent-200">
                {showRepo ? `${s.repo} · ` : ''}
                {scanTitle(s)}
              </Link>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                {s.kind === 'sarif' ? 'SARIF import' : s.kind === 'history' ? 'Git history (secrets)' : s.stats.engine === 'fallback' ? 'SAST, reduced fidelity' : 'SAST and secrets'}
                {s.stats.files ? ` · ${pluralize(s.stats.files, 'file')}` : ''}
                {s.stats.durationMs !== undefined ? ` · ${formatMs(s.stats.durationMs)}` : ''}
              </div>
            </TD>
            <TD className="font-mono text-xs text-zinc-400">{shortSha(s.commit)}</TD>
            <TD>
              <ScanGateBadge s={s} />
              {s.status === 'completed' && !s.gate && <Badge tone="neutral">Done</Badge>}
            </TD>
            <TD className="text-xs whitespace-nowrap">
              <span className="tabular text-zinc-300">{s.counts.total ?? 0}</span>
              {s.counts.new ? <span className="text-rose-300"> · {s.counts.new} new</span> : null}
              {s.counts.fixed ? <span className="text-emerald-300"> · {s.counts.fixed} fixed</span> : null}
            </TD>
            <TD className="text-right text-xs text-zinc-500">
              <RelativeTime value={s.finishedAt ?? s.createdAt} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function RuntimeMapping({ r }: { r: CodeRepoDetail }) {
  const typing = useTagDraft();
  const canEdit = useCan('responder');
  const [services, setServices] = useState(r.services);
  useEffect(() => setServices(r.services), [r.services]);
  const update = useUpdateRepo(r.id);
  const refresh = useRefreshContext(r.id);
  const dirty = services.join('\n') !== r.services.join('\n');
  const suggestions = r.autoServices.filter((s) => !services.includes(s));
  return (
    <SectionCard
      title="Runtime context"
      icon={<Activity />}
      description={
        r.contextAt ? (
          <>
            Matched with APM traffic <RelativeTime value={r.contextAt} />
          </>
        ) : (
          'Not matched with APM traffic yet'
        )
      }
      actions={
        canEdit && (
          <Button size="xs" variant="ghost" icon={<RefreshCw />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
            Refresh
          </Button>
        )
      }
      bodyClassName="space-y-3 p-4"
    >
      <p className="text-xs leading-relaxed text-zinc-500">
        Findings in code that serves production traffic rank first and can page. Opsvorn matches route handlers in this repository with the APM resources of these services.
      </p>
      <Field label="Telemetry services" hint={r.autoServices.length ? `Detected: ${r.autoServices.join(', ')}` : 'None detected from service definitions or span tags.'}>
        {canEdit ? (
          <TagInput value={services} onChange={setServices} placeholder="checkout-api…" suggestions={suggestions} />
        ) : (
          <span className="text-[13px] text-zinc-300">{r.services.join(', ') || 'None'}</span>
        )}
      </Field>
      {canEdit && (
        <div className="flex justify-end gap-2">
          {suggestions.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setServices([...new Set([...services, ...r.autoServices])])}>
              Add detected
            </Button>
          )}
          <Button size="sm" variant="primary" icon={<Save />} disabled={!dirty && !typing} loading={update.isPending} onClick={() => update.mutate({ services })}>
            Save services
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

function RepoSettings({ r }: { r: CodeRepoDetail }) {
  const canEdit = useCan('responder');
  const update = useUpdateRepo(r.id);
  const [draft, setDraft] = useState({ defaultBranch: r.defaultBranch, team: r.team ?? '', url: r.url ?? '' });
  useEffect(() => setDraft({ defaultBranch: r.defaultBranch, team: r.team ?? '', url: r.url ?? '' }), [r.defaultBranch, r.team, r.url]);
  const dirty = draft.defaultBranch !== r.defaultBranch || draft.team !== (r.team ?? '') || draft.url !== (r.url ?? '');
  return (
    <SectionCard title="Repository" bodyClassName="space-y-3 p-4">
      <Field label="Default branch" htmlFor="repo-branch" hint="Totals, SLAs and alerts use findings on this branch.">
        <Input id="repo-branch" mono value={draft.defaultBranch} disabled={!canEdit} onChange={(e) => setDraft({ ...draft, defaultBranch: e.target.value })} />
      </Field>
      <Field label="Team" htmlFor="repo-team">
        <Input id="repo-team" value={draft.team} disabled={!canEdit} placeholder="payments" onChange={(e) => setDraft({ ...draft, team: e.target.value })} />
      </Field>
      <Field label="URL" htmlFor="repo-url">
        <Input id="repo-url" value={draft.url} disabled={!canEdit} placeholder="https://github.com/acme/checkout" onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
      </Field>
      {canEdit && (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="primary"
            icon={<Save />}
            disabled={!dirty || !draft.defaultBranch.trim()}
            loading={update.isPending}
            onClick={() => update.mutate({ defaultBranch: draft.defaultBranch.trim(), team: draft.team.trim() || null, url: draft.url.trim() || null })}
          >
            Save
          </Button>
        </div>
      )}
    </SectionCard>
  );
}
