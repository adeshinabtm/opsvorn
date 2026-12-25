import { clsx } from 'clsx';
import { FlaskConical, ShieldOff, Snowflake, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { CiTestRun, CiTestSummary } from '@shared/devtools';
import { DescriptionList, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatPct, relativeTime, pluralize } from '../../lib/format';
import { useDebounced } from '../../lib/hooks';
import { DurationBar, useParam } from '../apm/util';
import { fmtSpan } from '../delivery/parts';
import { useQuarantine, useTest, useTestFailures, useTests, type TestView } from './api';
import { runPath, TEST_STATUS } from './parts';

type View = TestView | 'failures';
const VIEWS: Array<{ value: View; label: string }> = [
  { value: 'flaky', label: 'Flaky' },
  { value: 'failures', label: 'Recent failures' },
  { value: 'failing', label: 'Failing now' },
  { value: 'slowest', label: 'Slowest' },
  { value: 'all', label: 'All tests' },
];

const shortSha = (sha: string | null) => (sha ? sha.slice(0, 7) : '—');

function RateCell({ rate, color }: { rate: number; color: string }) {
  if (rate <= 0) return <span className="text-xs text-zinc-600">0%</span>;
  return <DurationBar value={rate} max={1} color={color} label={formatPct(rate * 100, 1)} className="w-28" />;
}

function TestName({ t }: { t: Pick<CiTestSummary, 'name' | 'suite' | 'file'> }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate text-[13px] text-zinc-100" title={t.name}>
        {t.name}
      </span>
      <span className="truncate font-mono text-[11px] text-zinc-500" title={t.file ?? t.suite}>
        {t.suite}
        {t.file && t.file !== t.suite ? ` · ${t.file}` : ''}
      </span>
    </div>
  );
}

function TestsTable({ tests, view, onOpen }: { tests: CiTestSummary[]; view: TestView; onOpen: (id: string) => void }) {
  const maxDur = Math.max(1, ...tests.map((t) => t.avgDurationMs ?? 0));
  return (
    <Table>
      <THead>
        <TH>Test</TH>
        <TH>Repository</TH>
        <TH>Last</TH>
        <TH>Flake rate</TH>
        <TH>Failure rate</TH>
        <TH>{view === 'slowest' ? 'Average duration' : 'Avg'}</TH>
        <TH className="text-right">Runs</TH>
        <TH className="text-right">Last seen</TH>
      </THead>
      <tbody>
        {tests.map((t) => (
          <TR key={t.id} onClick={() => onOpen(t.id)}>
            <TD className="max-w-96">
              <div className="flex min-w-0 items-center gap-2">
                <TestName t={t} />
                {t.newFlaky && (
                  <Badge tone="amber" icon={<Snowflake />} title={t.flakySince ? `Flaky since ${formatDateTime(t.flakySince)}` : undefined}>
                    New flaky
                  </Badge>
                )}
                {t.quarantined && (
                  <Badge tone="violet" icon={<ShieldOff />}>
                    Quarantined
                  </Badge>
                )}
              </div>
            </TD>
            <TD className="max-w-44 truncate font-mono text-xs text-zinc-400">{t.repo}</TD>
            <TD>
              <Badge tone={TEST_STATUS[t.lastStatus].tone}>{TEST_STATUS[t.lastStatus].label}</Badge>
            </TD>
            <TD>
              <RateCell rate={t.flakeRate} color="#fbbf24" />
            </TD>
            <TD>
              <RateCell rate={t.failureRate} color="#fb7185" />
            </TD>
            <TD>{t.avgDurationMs !== null ? view === 'slowest' ? <DurationBar value={t.avgDurationMs} max={maxDur} label={fmtSpan(t.avgDurationMs)} className="w-36" /> : <span className="tabular text-xs text-zinc-300">{fmtSpan(t.avgDurationMs)}</span> : '—'}</TD>
            <TD className="tabular text-right text-xs text-zinc-300">
              {t.runs}
              {t.flakes > 0 && <div className="text-[11px] text-amber-300/80">{t.flakes} flaky</div>}
            </TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-500" title={formatDateTime(t.lastSeenAt)}>
              {relativeTime(t.lastSeenAt)}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function ErrorText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" onClick={(e) => (e.stopPropagation(), setOpen(!open))} className="w-full cursor-pointer text-left" title={open ? 'Collapse' : 'Show the full error'}>
      <pre className={clsx('overflow-x-auto font-mono text-[11px] whitespace-pre-wrap text-rose-200/90', !open && 'line-clamp-1')}>{open ? text : text.split('\n')[0]}</pre>
    </button>
  );
}

function FailuresTable({ failures, onOpen }: { failures: CiTestRun[]; onOpen: (id: string) => void }) {
  return (
    <Table>
      <THead>
        <TH>Test</TH>
        <TH>Error</TH>
        <TH>Branch</TH>
        <TH>Run</TH>
        <TH className="text-right">When</TH>
      </THead>
      <tbody>
        {failures.map((f) => (
          <TR key={f.id} onClick={() => onOpen(f.testId)}>
            <TD className="max-w-80">
              <div className="flex min-w-0 items-center gap-2">
                <TestName t={f} />
                {f.flaky && <Badge tone="amber">Flaky</Badge>}
              </div>
            </TD>
            <TD className="max-w-96">{f.error ? <ErrorText text={f.error} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
            <TD className="max-w-36 truncate font-mono text-xs text-zinc-400">
              {f.branch ?? '—'} <span className="text-zinc-600">{shortSha(f.sha)}</span>
            </TD>
            <TD className="max-w-48 text-xs">
              {f.runId ? (
                <Link to={runPath(f.runId)} onClick={(e) => e.stopPropagation()} className="block truncate text-sky-300 hover:underline">
                  {f.pipeline ?? 'Run'}
                  {f.jobName ? ` · ${f.jobName}` : ''}
                </Link>
              ) : (
                <span className="text-zinc-600">Uploaded report</span>
              )}
            </TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-500" title={formatDateTime(f.ts)}>
              {relativeTime(f.ts)}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function TestDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const q = useTest(id);
  const canQuarantine = useCan('responder');
  const quarantine = useQuarantine();
  const d = q.data;
  const t = d?.test;
  const history = d?.history ?? [];
  const strip = [...history].reverse().slice(-60);
  return (
    <Drawer open={Boolean(id)} onClose={onClose} size="lg" title={t?.name ?? 'Test'} description={t ? `${t.suite} · ${t.repo}` : undefined}>
      {q.isLoading ? (
        <LoadingState />
      ) : q.error || !t ? (
        <ErrorState error={q.error ?? new Error('Test not found')} onRetry={() => void q.refetch()} />
      ) : (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={TEST_STATUS[t.lastStatus].tone}>Last: {TEST_STATUS[t.lastStatus].label}</Badge>
            {t.flakes > 0 && (
              <Badge tone="amber" icon={<Snowflake />}>
                {formatPct(t.flakeRate * 100, 1)} flaky
              </Badge>
            )}
            {t.newFlaky && <Badge tone="amber">New flaky</Badge>}
            {t.quarantined && (
              <Badge tone="violet" icon={<ShieldOff />}>
                Quarantined
              </Badge>
            )}
          </div>
          <Card className="flex flex-col gap-3 p-4">
            <Toggle
              checked={t.quarantined}
              disabled={!canQuarantine || quarantine.isPending}
              onChange={(v) => quarantine.mutate({ id: t.id, quarantined: v })}
              label="Quarantine this test"
              description="Marks the failure as known: the test leaves the Failing now view but keeps its history here. Opsvorn does not change your CI; read the flag from GET /api/v1/ci/tests to skip it in your test runner."
            />
          </Card>
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Last {pluralize(strip.length, 'result')} (oldest first)</span>
            <div className="flex flex-wrap gap-[3px]">
              {strip.map((h) => (
                <span key={h.id} className={clsx('h-4 w-2 rounded-[2px]', h.flaky && 'ring-1 ring-amber-300/80')} style={{ background: TEST_STATUS[h.status].color }} title={`${TEST_STATUS[h.status].label}${h.flaky ? ' (flaky: passed on retry)' : ''} · ${formatDateTime(h.ts)}`} />
              ))}
            </div>
          </div>
          <DescriptionList
            items={[
              ['File', t.file ? <span className="font-mono text-xs">{t.file}</span> : '—'],
              ['Service', t.service ?? '—'],
              ['Runs in window', `${t.runs} (${t.failures} failed, ${t.flakes} flaky)`],
              ['Failure rate', formatPct(t.failureRate * 100, 1)],
              ['Average duration', fmtSpan(t.avgDurationMs)],
              t.flakySince && ['Flaky since', formatDateTime(t.flakySince)],
              t.lastFlakeAt && ['Last flake', relativeTime(t.lastFlakeAt)],
            ]}
          />
          <div className="flex flex-col gap-2">
            <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">History</span>
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Result</TH>
                  <TH>Branch</TH>
                  <TH className="text-right">Duration</TH>
                  <TH className="text-right">When</TH>
                </THead>
                <tbody>
                  {history.slice(0, 100).map((h) => (
                    <TR key={h.id}>
                      <TD>
                        <div className="flex flex-col gap-1">
                          <span className="flex items-center gap-1.5">
                            <Badge tone={TEST_STATUS[h.status].tone}>{TEST_STATUS[h.status].label}</Badge>
                            {h.flaky && <Badge tone="amber">Flaky</Badge>}
                            {h.runId && (
                              <Link to={runPath(h.runId)} className="text-xs text-sky-300 hover:underline">
                                run
                              </Link>
                            )}
                          </span>
                          {h.error && <ErrorText text={h.error} />}
                        </div>
                      </TD>
                      <TD className="font-mono text-xs text-zinc-400">
                        {h.branch ?? '—'} <span className="text-zinc-600">{shortSha(h.sha)}</span>
                      </TD>
                      <TD className="tabular text-right text-xs text-zinc-300">{fmtSpan(h.durationMs)}</TD>
                      <TD className="text-right text-xs whitespace-nowrap text-zinc-500" title={formatDateTime(h.ts)}>
                        {relativeTime(h.ts)}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          </div>
        </div>
      )}
    </Drawer>
  );
}

export function TestsTab({ repo }: { repo: string[] }) {
  const [viewRaw, setView] = useParam('view', 'flaky');
  const view = (VIEWS.some((v) => v.value === viewRaw) ? viewRaw : 'flaky') as View;
  const [test, setTest] = useParam('test');
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const isFailures = view === 'failures';
  const tests = useTests({ repo, view: isFailures ? 'all' : view, q: dq, limit: 200 }, !isFailures);
  const failures = useTestFailures({ repo, limit: 100 }, isFailures);
  const active = isFailures ? failures : tests;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl options={VIEWS} value={view} onChange={(v) => setView(v)} size="sm" />
        {!isFailures && <SearchInput value={q} onChange={setQ} placeholder="Search test, suite, file…" className="sm:w-72" />}
      </div>
      <Card className="overflow-hidden">
        {active.isLoading ? (
          <LoadingState />
        ) : active.error ? (
          <ErrorState error={active.error} onRetry={() => void active.refetch()} />
        ) : isFailures ? (
          failures.data?.length ? (
            <FailuresTable failures={failures.data} onOpen={setTest} />
          ) : (
            <EmptyState compact icon={<FlaskConical />} title="No failed tests" description="Failed test results from uploaded JUnit reports show here." />
          )
        ) : tests.data?.length ? (
          <TestsTable tests={tests.data} view={view as TestView} onOpen={setTest} />
        ) : (
          <EmptyState
            compact
            icon={view === 'flaky' ? <Snowflake /> : view === 'failing' ? <TriangleAlert /> : <FlaskConical />}
            title={view === 'flaky' ? 'No flaky tests in the last 30 days' : view === 'failing' ? 'No failing tests' : dq ? 'No tests match' : 'No test results yet'}
            description={
              view === 'flaky'
                ? 'A test is flaky when it fails and then passes on a retry of the same commit.'
                : 'Upload JUnit XML from your CI jobs (POST /intake/v1/ci/junit) or with the Opsvorn GitHub Action (event: junit).'
            }
          />
        )}
      </Card>
      <TestDrawer id={test || null} onClose={() => setTest(null)} />
    </div>
  );
}
