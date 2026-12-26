import type { SyntheticBatch, SyntheticRunSummary } from '@shared/synthetics';
import { clsx } from 'clsx';
import { Camera, Download, ExternalLink, GitCommitHorizontal, Layers, Square, Terminal, Waypoints, Workflow } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, DescriptionList, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, buttonClass, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { artifactUrl, syntheticsApi, useBatch, type BatchDetail } from './api';
import { OverridesCard } from './overrides';
import { batchTitle, BatchStatusBadge, ciLinks, CiMetaLine, CountsBar, DeviceIcon, deviceLabel, prLabel, providerLabel, repoLabel, RunStatusBadge, SourceBadge, SuiteChip, TestTypeIcon } from './common';
import { isMobileTestType } from './mobile';

export default function SyntheticBatchPage() {
  const { id } = useParams();
  const batch = useBatch(id);
  if ((batch.error as { status?: number } | null)?.status === 404) return <NotFound />;
  return <QueryState query={batch}>{(data) => <BatchView data={data} />}</QueryState>;
}

/** Failures first (blocking, then non-blocking), then running, then the rest. */
function rank(r: SyntheticRunSummary): number {
  if ((r.status === 'failed' || r.status === 'error') && r.blocking) return 0;
  if (r.status === 'failed' || r.status === 'error') return 1;
  if (r.status === 'running' || r.status === 'queued') return 2;
  if (r.flaky) return 3;
  return 4;
}

type RunFilter = 'all' | 'failed' | 'flaky';

function BatchView({ data }: { data: BatchDetail }) {
  const { batch, runs } = data;
  const title = batchTitle(batch);
  useDocumentTitle(title);
  const navigate = useNavigate();
  const canRun = useCan('responder');
  const [filter, setFilter] = useState<RunFilter>(batch.counts.failed > 0 ? 'failed' : 'all');
  const cancel = useAction(() => syntheticsApi.cancelBatch(batch.id), { invalidate: [['synthetics']], success: 'Batch cancelled' });
  const sorted = useMemo(() => [...runs].sort((a, b) => rank(a) - rank(b) || a.testName.localeCompare(b.testName) || (a.locationName ?? '').localeCompare(b.locationName ?? '')), [runs]);
  const shown = sorted.filter((r) => (filter === 'failed' ? r.status === 'failed' || r.status === 'error' : filter === 'flaky' ? r.flaky : true));
  const c = batch.counts;
  const testCount = new Set(runs.map((r) => r.testId)).size;
  const running = batch.status === 'running';

  return (
    <div>
      <PageHeader
        back={{ to: '/synthetics/ci', label: 'CI batches' }}
        icon={batch.suiteName && title === batch.suiteName ? <Layers /> : <Workflow />}
        title={title}
        meta={
          <>
            <BatchStatusBadge status={batch.status} />
            <SourceBadge source={batch.source} />
            {batch.suiteName && title !== batch.suiteName && <SuiteChip name={batch.suiteName} />}
            <CiMetaLine metadata={batch.metadata} />
            <span>
              Started <RelativeTime value={batch.createdAt} />
              {batch.createdBy ? ` by ${batch.createdBy}` : ''}
            </span>
          </>
        }
        actions={
          <>
            <a href={syntheticsApi.junitUrl(batch.id)} download className={buttonClass('secondary', 'md')}>
              <span className="flex [&_svg]:size-4">
                <Download />
              </span>
              JUnit XML
            </a>
            {canRun && running && (
              <Button variant="danger" icon={<Square />} loading={cancel.isPending} onClick={() => cancel.mutate()}>
                Cancel batch
              </Button>
            )}
          </>
        }
      />

      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Runs" value={c.total} sub={`${testCount} test${testCount === 1 ? '' : 's'}`} />
        <Stat label="Passed" value={c.passed} tone={c.passed === c.total && c.total > 0 ? 'emerald' : 'neutral'} />
        <Stat label="Blocking failures" value={c.blockingFailed} tone={c.blockingFailed ? 'rose' : 'neutral'} sub={c.blockingFailed ? 'Fail the pipeline' : undefined} />
        <Stat label="Non-blocking" value={c.nonBlockingFailed} tone={c.nonBlockingFailed ? 'amber' : 'neutral'} sub="Reported only" />
        <Stat label="Flaky" value={c.flaky} tone={c.flaky ? 'amber' : 'neutral'} sub="Passed on retry" />
        <Stat label="Duration" value={batch.durationMs !== null ? formatMs(batch.durationMs) : running ? 'Running…' : '—'} sub={batch.finishedAt ? formatDateTime(batch.finishedAt) : undefined} />
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
            <h3 className="text-[13px] font-semibold text-zinc-100">Runs</h3>
            <CountsBar counts={c} className="max-w-60 flex-1" />
            <SegmentedControl
              size="sm"
              className="ml-auto"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All', count: c.total },
                { value: 'failed', label: 'Failed', count: c.failed },
                { value: 'flaky', label: 'Flaky', count: c.flaky },
              ]}
            />
          </div>
          {shown.length ? (
            <Table>
              <THead>
                <TH className="w-36">Status</TH>
                <TH>Test</TH>
                <TH className="w-44">Location</TH>
                <TH className="w-20 text-right">Duration</TH>
                <TH className="w-14" />
              </THead>
              <tbody>
                {shown.map((r) => (
                  <TR key={r.id} onClick={() => navigate(`/synthetics/runs/${r.id}`)}>
                    <TD>
                      <RunStatusBadge status={r.status} flaky={r.flaky} blocking={r.blocking} />
                    </TD>
                    <TD className="max-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <TestTypeIcon type={r.testType} className="size-3.5 shrink-0 text-zinc-500" />
                        <span className="truncate text-[13px] text-zinc-100">{r.testName}</span>
                        {!r.blocking && <Badge tone="slate">Non-blocking</Badge>}
                        {r.attempt > 1 && <Badge tone="violet">Attempt {r.attempt}</Badge>}
                      </div>
                      {r.message && r.status !== 'passed' && <div className={clsx('mt-0.5 truncate text-xs', r.status === 'failed' || r.status === 'error' ? 'text-rose-300/90' : 'text-zinc-500')}>{r.message}</div>}
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      <div className="truncate">{r.locationName}</div>
                      {r.device && (
                        <div className="mt-0.5 flex items-center gap-1 text-[11px] text-zinc-500">
                          <DeviceIcon device={r.device} className="size-3" /> {isMobileTestType(r.testType) ? r.device : deviceLabel(r.device)}
                        </div>
                      )}
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-300">{r.durationMs !== null ? formatMs(r.durationMs) : '—'}</TD>
                    <TD className="text-right">
                      {isMobileTestType(r.testType) && r.artifact && <a href={artifactUrl(r.artifact)!} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="mr-2 inline-flex text-zinc-500 hover:text-accent-300" title="Device screenshot"><Camera className="size-3.5" /></a>}
                      {r.traceId && (
                        <Link to={`/apm/traces/${r.traceId}`} onClick={(e) => e.stopPropagation()} className="inline-flex text-zinc-500 hover:text-accent-300" title="Trace">
                          <Waypoints className="size-3.5" />
                        </Link>
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <p className="px-4 py-8 text-center text-xs text-zinc-500">{filter === 'all' ? 'No runs in this batch.' : `No ${filter} runs.`}</p>
          )}
        </Card>

        <aside className="space-y-5">
          {(batch.source === 'ci' || Object.keys(batch.metadata).length > 0) && <CiCard batch={batch} />}
          <OverridesCard overrides={batch.overrides} />
          <SectionCard title="Rerun from your terminal" icon={<Terminal />}>
            <CodeBlock wrap code={rerunCommand(batch, data.runs)} />
          </SectionCard>
        </aside>
      </div>
    </div>
  );
}

function rerunCommand(b: SyntheticBatch, runs: SyntheticRunSummary[]): string {
  const parts = ['npx tsx scripts/synthetics-ci.ts run'];
  if (b.suiteName) parts.push(`--suite "${b.suiteName}"`);
  else for (const id of [...new Set(runs.map((r) => r.testId))].slice(0, 10)) parts.push(`--test ${id}`);
  if (b.overrides.startUrl) parts.push(`--start-url "${b.overrides.startUrl}"`);
  if (b.overrides.retries?.count) parts.push(`--retries ${b.overrides.retries.count}`);
  return parts.join(' \\\n  ');
}

function CiCard({ batch }: { batch: SyntheticBatch }) {
  const m = batch.metadata;
  const links = ciLinks(m);
  const pr = prLabel(m);
  const ext = (href: string | undefined, label: ReactNode) =>
    href ? (
      <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
        {label} <ExternalLink className="size-3" />
      </a>
    ) : (
      label
    );
  return (
    <SectionCard title="Pipeline" icon={<GitCommitHorizontal />}>
      {m.commitMessage && <p className="mb-3 text-xs break-words whitespace-pre-line text-zinc-300">{m.commitMessage}</p>}
      <DescriptionList
        className="text-xs"
        items={[
          m.provider && ['Provider', providerLabel(m.provider)],
          m.repository && ['Repository', ext(/^https?:/.test(m.repository) ? m.repository : undefined, repoLabel(m))],
          m.branch && ['Branch', ext(links.branch, <span className="font-mono">{m.branch}</span>)],
          m.commit && ['Commit', ext(links.commit, <span className="font-mono">{m.commit.slice(0, 10)}</span>)],
          pr && ['Pull request', ext(links.pullRequest, pr)],
          m.author && ['Author', m.author],
          m.jobName && ['Job', m.jobName],
          m.pipelineUrl && ['Pipeline', ext(links.pipeline, 'Open')],
        ]}
      />
    </SectionCard>
  );
}
