import type { CodeScanSummary, GateResult } from '@shared/codesec';
import { clsx } from 'clsx';
import { ArrowLeft, CircleCheck, CircleX, FileCode2, GitPullRequest, Loader2, ShieldAlert, TriangleAlert, Upload } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { formatBytes, formatMs, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { useCodeFindings, useCodeScan, useScanGate } from './api';
import { scanTitle } from './Overview';
import { CODE_SEV_META, CodeSecHeader, CodeSeverityBadge, FindingStateBadge, MetaChip, Pager, PathLine, SEVERITY_DESC, shortSha, usePage, useParam } from './util';

const PAGE_SIZE = 50;

export default function ScanDetail() {
  const { id } = useParams();
  const q = useCodeScan(id);
  useDocumentTitle(q.data ? `${q.data.repo} ${scanTitle(q.data)} · Code security` : 'Scan · Code security');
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
  return <ScanBody s={q.data} />;
}

function ScanBody({ s }: { s: CodeScanSummary }) {
  const done = s.status === 'completed';
  const languages = Object.entries(s.stats.languages ?? {}).sort((a, b) => b[1] - a[1]);
  const skipped = Object.entries(s.stats.skippedReasons ?? {}).filter(([, n]) => n > 0);
  return (
    <>
      <CodeSecHeader tab="repos" />
      <Link to={`/code-security/repos/${s.repoId}`} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
        <ArrowLeft className="size-3.5" />
        {s.repo}
      </Link>
      <div className="mb-5">
        <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-zinc-50">
          {s.pr ? <GitPullRequest className="size-5 text-zinc-500" /> : s.kind === 'sarif' ? <Upload className="size-5 text-zinc-500" /> : <FileCode2 className="size-5 text-zinc-500" />}
          {scanTitle(s)}
          {s.prTitle && <span className="truncate font-normal text-zinc-400">{s.prTitle}</span>}
        </h2>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <StatusBadge s={s} />
          <MetaChip label="branch">{s.branch}</MetaChip>
          {s.commit && <MetaChip label="commit">{shortSha(s.commit)}</MetaChip>}
          {s.baseBranch && <MetaChip label="base">{s.baseBranch}</MetaChip>}
          {s.stats.baseline && (
            <MetaChip label="compared with">
              {s.stats.baseline.branch}@{shortSha(s.stats.baseline.commit)}
            </MetaChip>
          )}
          <MetaChip label="tool" mono={false}>
            {s.tool}
          </MetaChip>
          <MetaChip label="via" mono={false}>
            {s.source}
          </MetaChip>
          <span className="text-xs text-zinc-500">
            <RelativeTime value={s.finishedAt ?? s.createdAt} />
          </span>
        </div>
      </div>

      {s.status === 'failed' && (
        <div className="mb-4 flex items-start gap-3 rounded-lg border border-orange-500/30 bg-orange-500/[0.07] px-4 py-3 text-[13px] text-orange-200">
          <CircleX className="mt-0.5 size-4 shrink-0" />
          <div>
            <div className="font-medium">The scan failed</div>
            <p className="mt-0.5 text-xs whitespace-pre-line text-orange-200/80">{s.error ?? 'Unknown error'}</p>
          </div>
        </div>
      )}
      {(s.status === 'queued' || s.status === 'running') && (
        <Card className="mb-4 flex items-center gap-3 px-4 py-3 text-[13px] text-zinc-300">
          <Loader2 className="size-4 animate-spin text-accent-300" />
          {s.status === 'queued' ? 'Waiting for the scanner…' : 'Scanning…'} This page updates on its own.
        </Card>
      )}
      {s.stats.reducedFidelity && (
        <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-4 py-3 text-xs text-amber-200">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          TypeScript was not available to the scanner, so the token engine analysed JavaScript and TypeScript with reduced fidelity. Taint flows across helpers may be missed.
        </div>
      )}
      {s.stats.truncated ? (
        <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-4 py-3 text-xs text-amber-200">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          {pluralize(s.stats.truncated, 'finding')} over the per-scan cap were dropped, so this scan did not close findings that are missing from it.
        </div>
      ) : null}

      {done && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Findings" value={formatNumber(s.counts.total ?? 0)} sub={<SeverityLine counts={s.counts.bySeverity} />} />
          <Stat label="New" value={formatNumber(s.counts.new ?? 0)} tone={s.counts.new ? 'rose' : 'neutral'} sub="Not in the baseline" />
          <Stat label="Fixed" value={formatNumber(s.counts.fixed ?? 0)} tone={s.counts.fixed ? 'emerald' : 'neutral'} sub="Gone since the baseline" />
          <Stat label="Secrets" value={formatNumber(s.counts.secrets ?? 0)} tone={s.counts.secrets ? 'amber' : 'neutral'} />
          {s.kind === 'sarif' ? (
            <Stat label="Results read" value={formatNumber(s.stats.results ?? 0)} sub={s.stats.skipped ? `${formatNumber(s.stats.skipped)} skipped` : undefined} />
          ) : (
            <Stat
              label={s.kind === 'history' ? 'Commits' : 'Files'}
              value={formatNumber(s.kind === 'history' ? (s.stats.commits ?? 0) : (s.stats.files ?? 0))}
              sub={s.stats.bytes ? formatBytes(s.stats.bytes) : undefined}
            />
          )}
          <Stat
            label="Duration"
            value={s.stats.durationMs !== undefined ? formatMs(s.stats.durationMs) : '—'}
            sub={s.stats.rules ? pluralize(s.stats.rules, 'rule') : undefined}
          />
        </div>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-4">
          {done && <ScanFindings s={s} />}
        </div>
        <div className="min-w-0 space-y-4">
          {done && <GateCard s={s} />}
          {(languages.length > 0 || skipped.length > 0) && (
            <SectionCard title="Coverage" bodyClassName="space-y-3 p-4 text-xs">
              {languages.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {languages.map(([l, n]) => (
                    <span key={l} className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">
                      {l} <span className="tabular text-zinc-500">{formatNumber(n)}</span>
                    </span>
                  ))}
                </div>
              )}
              {skipped.length > 0 && (
                <div className="text-zinc-500">
                  Skipped: {skipped.map(([why, n]) => `${formatNumber(n)} ${why}`).join(', ')}
                </div>
              )}
              {s.stats.routes ? <div className="text-zinc-500">{formatNumber(s.stats.routes)} route handlers found for runtime context.</div> : null}
            </SectionCard>
          )}
        </div>
      </div>
    </>
  );
}

function StatusBadge({ s }: { s: CodeScanSummary }) {
  if (s.status === 'failed') return <Badge tone="orange">Failed</Badge>;
  if (s.status === 'queued') return <Badge tone="sky">Queued</Badge>;
  if (s.status === 'running') return <Badge tone="sky">Running</Badge>;
  return <Badge tone="emerald">Completed</Badge>;
}

const SHORT_SEV: Record<(typeof SEVERITY_DESC)[number], string> = { critical: 'crit', high: 'high', medium: 'med', low: 'low', info: 'info' };

function SeverityLine({ counts }: { counts?: Partial<Record<(typeof SEVERITY_DESC)[number], number>> }) {
  if (!counts) return null;
  const shown = SEVERITY_DESC.filter((k) => counts[k]);
  if (!shown.length) return <>None</>;
  return (
    <span className="tabular">
      {shown.map((k, i) => (
        <span key={k} className={CODE_SEV_META[k].text} title={`${counts[k]} ${k}`}>
          {i > 0 && <span className="text-zinc-600"> · </span>}
          {counts[k]} {shown.length > 2 ? SHORT_SEV[k] : k}
        </span>
      ))}
    </span>
  );
}

function ScanFindings({ s }: { s: CodeScanSummary }) {
  const navigate = useNavigate();
  const [which, setWhich] = useParam('show', s.stats.baseline ? 'new' : 'all');
  const [page, setPage] = usePage();
  const onlyNew = which === 'new';
  const q = useCodeFindings({ scan: s.id, onlyNew, state: 'all', limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, sort: 'severity' });
  const items = q.data?.items ?? [];
  return (
    <SectionCard
      title="Findings in this scan"
      bodyClassName="p-0"
      actions={
        <SegmentedControl
          size="sm"
          options={[
            { value: 'new', label: 'New', count: s.counts.new ?? 0 },
            { value: 'all', label: 'All', count: s.counts.total ?? 0 },
          ]}
          value={onlyNew ? 'new' : 'all'}
          onChange={(v) => setWhich(v)}
        />
      }
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !items.length ? (
        <EmptyState compact icon={<CircleCheck />} title={onlyNew ? 'No new findings' : 'No findings'} description={onlyNew ? 'Nothing new compared with the baseline.' : undefined} />
      ) : (
        <>
          <Table>
            <THead>
              <TH className="w-24">Severity</TH>
              <TH>Finding</TH>
              <TH>State</TH>
            </THead>
            <tbody className={clsx(q.isPlaceholderData && 'opacity-60')}>
              {items.map((f) => (
                <TR key={f.id} onClick={() => navigate(`/code-security/findings/${f.id}`)}>
                  <TD>
                    <CodeSeverityBadge severity={f.severity} />
                  </TD>
                  <TD className="max-w-0 min-w-72">
                    <div className="flex items-center gap-1.5">
                      <Link to={`/code-security/findings/${f.id}`} onClick={(e) => e.stopPropagation()} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                        {f.title}
                      </Link>
                      {f.isNew && <Badge tone="accent">New</Badge>}
                    </div>
                    <PathLine path={f.path} line={f.line} className="mt-0.5 block text-[11px]" />
                  </TD>
                  <TD>
                    <FindingStateBadge state={f.state} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          <Pager page={page} pageSize={PAGE_SIZE} total={q.data?.total ?? 0} onPage={setPage} />
        </>
      )}
    </SectionCard>
  );
}

function GateCard({ s }: { s: CodeScanSummary }) {
  const q = useScanGate(s.id, s.status === 'completed');
  const g = q.data;
  return (
    <SectionCard title="CI gate" icon={<ShieldAlert />} bodyClassName="space-y-3 p-4">
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : g ? (
        <GateBody g={g} />
      ) : null}
    </SectionCard>
  );
}

function GateBody({ g }: { g: GateResult }) {
  const passed = g.status === 'passed';
  const pending = g.status === 'pending';
  return (
    <>
      <div
        className={clsx(
          'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px]',
          pending ? 'border-zinc-700 bg-zinc-900 text-zinc-300' : passed ? 'border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-200' : 'border-rose-500/30 bg-rose-500/[0.07] text-rose-200',
        )}
      >
        {passed ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : pending ? <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" /> : <CircleX className="mt-0.5 size-4 shrink-0" />}
        <div>
          <div className="font-medium">{pending ? 'Waiting for results' : passed ? 'Gate passed' : 'Gate failed'}</div>
          <div className="mt-0.5 text-xs opacity-80">{g.summary}</div>
        </div>
      </div>
      <div className="text-xs text-zinc-500">
        Policy: fail on {g.policy.failOn.length ? g.policy.failOn.join(', ') : 'nothing'}
        {g.policy.failOnSecrets ? ' and secrets' : ''}, {g.policy.onlyNew ? 'new findings only' : 'every finding'}
        {g.policy.productionOnly ? ', production-reachable code only' : ''}.
      </div>
      {g.violations.length > 0 && (
        <ul className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
          {g.violations.slice(0, 20).map((v) => (
            <li key={v.id}>
              <Link to={`/code-security/findings/${v.id}`} className="block px-3 py-2 hover:bg-zinc-800/30">
                <div className="flex items-center gap-2">
                  <CodeSeverityBadge severity={v.severity} />
                  <span className="truncate text-[13px] text-zinc-200">{v.title}</span>
                </div>
                <PathLine path={v.path} line={v.line} className="mt-0.5 block text-[11px]" />
              </Link>
            </li>
          ))}
          {g.violations.length > 20 && <li className="px-3 py-2 text-xs text-zinc-500">+{g.violations.length - 20} more</li>}
        </ul>
      )}
      <details className="group">
        <summary className="cursor-pointer text-xs text-zinc-400 select-none hover:text-zinc-200">Pull request comment (markdown)</summary>
        <div className="mt-2 max-h-80 overflow-y-auto rounded-lg">
          <CodeBlock code={g.comment} wrap />
        </div>
      </details>
      <details className="group">
        <summary className="cursor-pointer text-xs text-zinc-400 select-none hover:text-zinc-200">GitHub check run (JSON)</summary>
        <div className="mt-2 max-h-80 overflow-y-auto rounded-lg">
          <CodeBlock code={JSON.stringify(g.checkRun, null, 2)} />
        </div>
      </details>
    </>
  );
}
