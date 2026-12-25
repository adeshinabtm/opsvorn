import { GitBranch, Terminal, Workflow } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, SegmentedControl, Select } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, Card } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useBatches, useSuites } from './api';
import { BatchStatusBadge, BatchTitle, CiMetaLine, CountsBar, Duration, SourceBadge, SyntheticsNav } from './common';

type SourceFilter = 'all' | 'ci' | 'manual' | 'api';

export default function SyntheticBatches() {
  useDocumentTitle('CI batches');
  const navigate = useNavigate();
  const [source, setSource] = useState<SourceFilter>('all');
  const [status, setStatus] = useState('');
  const [suiteId, setSuiteId] = useState('');
  const [branch, setBranch] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [setup, setSetup] = useState(false);
  const debouncedBranch = useDebounced(branch.trim(), 300);
  const suites = useSuites();
  const before = pages[pages.length - 1];
  const batches = useBatches({
    source: source === 'all' ? undefined : source,
    status: status || undefined,
    suiteId: suiteId || undefined,
    branch: debouncedBranch || undefined,
    before,
  });
  const resetPages = () => setPages([]);

  return (
    <div>
      <PageHeader
        title="CI batches"
        icon={<Workflow />}
        description="Every run started from a pipeline, a suite or Run now: what ran, on which commit, and what blocked the merge."
        actions={
          <Button icon={<Terminal />} onClick={() => setSetup(true)}>
            Run from CI
          </Button>
        }
      />
      <SyntheticsNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SegmentedControl
          value={source}
          onChange={(v) => {
            setSource(v);
            resetPages();
          }}
          options={[
            { value: 'all', label: 'All' },
            { value: 'ci', label: 'CI' },
            { value: 'manual', label: 'Manual' },
            { value: 'api', label: 'API' },
          ]}
        />
        <Select
          inputSize="sm"
          className="w-36"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            resetPages();
          }}
          options={[
            { value: '', label: 'Any status' },
            { value: 'running', label: 'Running' },
            { value: 'passed', label: 'Passed' },
            { value: 'failed', label: 'Failed' },
            { value: 'cancelled', label: 'Cancelled' },
          ]}
        />
        <Select
          inputSize="sm"
          className="w-44"
          value={suiteId}
          onChange={(e) => {
            setSuiteId(e.target.value);
            resetPages();
          }}
          options={[{ value: '', label: 'Any suite' }, ...(suites.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
        />
        <Input
          inputSize="sm"
          className="w-52"
          leading={<GitBranch className="size-3.5" />}
          placeholder="Branch"
          value={branch}
          onChange={(e) => {
            setBranch(e.target.value);
            resetPages();
          }}
        />
      </div>
      <QueryState query={batches}>
        {(page) =>
          page.items.length === 0 && !before ? (
            <Card>
              <EmptyState
                icon={<Workflow />}
                title={source === 'all' && !status && !suiteId && !debouncedBranch ? 'No batches yet' : 'No batches match'}
                description="Run tests from a pipeline with the synthetics CLI, run a suite, or use Run now on a test. Each run shows up here with its commit and results."
                action={
                  <Button icon={<Terminal />} onClick={() => setSetup(true)}>
                    Run from CI
                  </Button>
                }
              />
            </Card>
          ) : (
            <>
              <Card className="overflow-hidden">
                <Table>
                  <THead>
                    <TH className="w-28">Status</TH>
                    <TH>Batch</TH>
                    <TH className="w-44 xl:w-56">Results</TH>
                    <TH className="w-24 text-right">Duration</TH>
                    <TH className="w-32 text-right">Started</TH>
                  </THead>
                  <tbody>
                    {page.items.map((b) => (
                      <TR key={b.id} onClick={() => navigate(`/synthetics/ci/${b.id}`)}>
                        <TD>
                          <BatchStatusBadge status={b.status} />
                        </TD>
                        <TD className="max-w-0">
                          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <SourceBadge source={b.source} />
                            <BatchTitle batch={b} className="text-[13px] font-medium text-zinc-100" />
                          </div>
                          <CiMetaLine metadata={b.metadata} className="mt-1" />
                        </TD>
                        <TD>
                          <div className="tabular flex items-baseline justify-between gap-2 text-xs">
                            <span className="text-zinc-300">
                              {b.counts.passed}/{b.counts.total} passed
                            </span>
                            <span className="truncate text-zinc-500">
                              {[
                                b.counts.blockingFailed && `${b.counts.blockingFailed} failed`,
                                b.counts.nonBlockingFailed && `${b.counts.nonBlockingFailed} non-blocking`,
                                b.counts.flaky && `${b.counts.flaky} flaky`,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>
                          <CountsBar counts={b.counts} className="mt-1.5" />
                        </TD>
                        <TD className="text-right text-xs">
                          <Duration ms={b.durationMs} />
                        </TD>
                        <TD className="text-right text-xs text-zinc-400">
                          <RelativeTime value={b.createdAt} />
                          {b.createdBy && <div className="truncate text-[11px] text-zinc-600">{b.createdBy}</div>}
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </Card>
              {(pages.length > 0 || page.next) && (
                <div className="mt-3 flex justify-end gap-2">
                  <Button size="sm" disabled={!pages.length} onClick={() => setPages((p) => p.slice(0, -1))}>
                    Newer
                  </Button>
                  <Button size="sm" disabled={!page.next} onClick={() => page.next && setPages((p) => [...p, page.next!])}>
                    Older
                  </Button>
                </div>
              )}
            </>
          )
        }
      </QueryState>
      <CiSetupModal open={setup} onClose={() => setSetup(false)} />
    </div>
  );
}

const GITHUB = `# .github/workflows/synthetics.yml
name: Synthetic tests
on: [pull_request]
jobs:
  synthetics:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      # The CLI is one dependency-free file (apps/server/scripts/synthetics-ci.ts
      # in the Opsvorn repository); vendor it into your repo.
      - run: npx -y tsx scripts/synthetics-ci.ts run --suite "Smoke" --start-url "$PREVIEW_URL" --junit reports/synthetics.xml
        env:
          OPSVORN_URL: https://opsvorn.example.com
          OPSVORN_API_KEY: \${{ secrets.OPSVORN_API_KEY }}
          PREVIEW_URL: https://pr-\${{ github.event.number }}.preview.example.com`;

const GITLAB = `# .gitlab-ci.yml
synthetics:
  image: node:20
  stage: test
  script:
    - npx -y tsx scripts/synthetics-ci.ts run --tags "checkout -wip" --junit synthetics.xml
  variables:
    OPSVORN_URL: https://opsvorn.example.com
  artifacts:
    when: always
    reports:
      junit: synthetics.xml`;

const CURL = `# Start a batch (any CI): tests by key, tag query or suite
curl -s -X POST "$OPSVORN_URL/api/v1/synthetics/ci/batches" \\
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \\
  -d '{"suite":"Smoke","metadata":{"branch":"main","commit":"'$GIT_SHA'"},
       "overrides":{"startUrl":"https://staging.example.com"}}'

# Wait for it (long-polls up to 30 s per call) and fetch JUnit
curl -s "$OPSVORN_URL/api/v1/synthetics/ci/batches/$BATCH_ID?wait=30" -H "Authorization: Bearer $OPSVORN_API_KEY"
curl -s "$OPSVORN_URL/api/v1/synthetics/ci/batches/$BATCH_ID/junit" -H "Authorization: Bearer $OPSVORN_API_KEY" -o synthetics.xml`;

export function CiSetupModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<'github' | 'gitlab' | 'curl'>('github');
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Terminal />}
      title="Run synthetic tests from CI"
      description="Block merges on failing journeys, point tests at preview deployments, and get JUnit reports. Create a responder API key under Settings, then add a step to your pipeline."
    >
      <div className="space-y-3">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          options={[
            { value: 'github', label: 'GitHub Actions' },
            { value: 'gitlab', label: 'GitLab CI' },
            { value: 'curl', label: 'Any CI (HTTP API)' },
          ]}
        />
        <CodeBlock code={tab === 'github' ? GITHUB : tab === 'gitlab' ? GITLAB : CURL} />
        <ul className="list-disc space-y-1 pl-5 text-xs text-zinc-400">
          <li>
            Select tests with <code className="text-zinc-300">--suite</code>, a tag query (<code className="text-zinc-300">--tags "checkout env:prod -wip"</code>) or{' '}
            <code className="text-zinc-300">--test &lt;key&gt;</code>.
          </li>
          <li>
            Non-blocking tests report failures without failing the pipeline; <code className="text-zinc-300">--retries 1</code> marks tests that pass on retry as flaky.
          </li>
          <li>
            Keep tests as code with <code className="text-zinc-300">pull</code> and <code className="text-zinc-300">push</code> (YAML). See docs/synthetics.md.
          </li>
        </ul>
      </div>
    </Modal>
  );
}
