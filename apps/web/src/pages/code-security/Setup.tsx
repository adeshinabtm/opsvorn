import { Download, KeyRound, Terminal, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { CodeBlock, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { ButtonLink, buttonClass } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { CLI_URL } from './api';
import { CodeSecHeader, useParam, WRAP_AT_SPACES } from './util';

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="relative pl-10">
      <span aria-hidden className="absolute top-0 left-0 grid size-7 place-items-center rounded-full border border-zinc-700 bg-zinc-900 text-xs font-semibold text-zinc-300">
        {n}
      </span>
      <h3 className="pt-1 text-[14px] font-medium text-zinc-100">{title}</h3>
      <div className="mt-2 space-y-3 text-[13px] leading-relaxed text-zinc-400">{children}</div>
    </li>
  );
}

const githubActions = (origin: string) => `# .github/workflows/opsvorn-code-security.yml
name: Code security
on:
  push:
    branches: [main]
  pull_request:

jobs:
  opsvorn-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # full history for the secrets scan and the PR baseline
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Scan and gate
        env:
          OPSVORN_URL: ${origin}
          OPSVORN_API_KEY: \${{ secrets.OPSVORN_API_KEY }}
        run: |
          curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \\
            -o opsvorn-scan.mjs "$OPSVORN_URL${CLI_URL}"
          node opsvorn-scan.mjs --history 200 --comment opsvorn-comment.md
`;

const gitlabCi = (origin: string) => `# .gitlab-ci.yml
opsvorn-scan:
  stage: test
  image: node:20
  variables:
    GIT_DEPTH: 0                  # full history for the secrets scan and the MR baseline
    OPSVORN_URL: ${origin}
    # OPSVORN_API_KEY: set as a masked CI/CD variable
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - >
      curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY"
      -o opsvorn-scan.mjs "$OPSVORN_URL${CLI_URL}"
    - node opsvorn-scan.mjs --history 200 --format markdown --comment opsvorn-comment.md
  artifacts:
    when: always
    paths: [opsvorn-comment.md]
`;

const otherCi = (origin: string) => `# Any CI system: Jenkins, CircleCI, Buildkite, Azure Pipelines…
export OPSVORN_URL=${origin}
export OPSVORN_API_KEY=…   # from your secret store
curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \\
  -o opsvorn-scan.mjs "$OPSVORN_URL${CLI_URL}"
node opsvorn-scan.mjs \\
  --repo acme/checkout --branch "$BRANCH" --commit "$COMMIT_SHA" \\
  --pr "$PR_NUMBER" --base-branch main
`;

const EXIT_CODES: Array<[string, string]> = [
  ['0', 'The gate passed, or --no-fail was set.'],
  ['1', 'The gate failed: new findings at a failing severity, or a new secret.'],
  ['2', 'Usage error, such as an unknown flag or a missing --url or API key.'],
  ['3', 'The upload failed or the server returned an error.'],
];

export default function Setup() {
  useDocumentTitle('Set up · Code security');
  const [ci, setCi] = useParam('ci', 'github');
  const origin = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;
  const ciCode = ci === 'gitlab' ? gitlabCi(origin) : ci === 'other' ? otherCi(origin) : githubActions(origin);
  return (
    <>
      <CodeSecHeader tab="setup" />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-4">
          <SectionCard title="Scan a repository with opsvorn-scan" icon={<Terminal />} bodyClassName="p-5">
            <ol className="space-y-7">
              <Step n={1} title="Create an API key">
                <p>Scans upload with an API key that has the responder role. Keep it in your CI secret store, never in the repository.</p>
                <ButtonLink to="/profile?tab=api-keys" size="sm" icon={<KeyRound />}>
                  Create an API key
                </ButtonLink>
              </Step>
              <Step n={2} title="Download the CLI">
                <p>
                  <code>opsvorn-scan</code> is a single file with no dependencies. It needs Node.js 18 or later, and git for history scans and change detection.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <a href={CLI_URL} download="opsvorn-scan.mjs" className={buttonClass('secondary', 'sm')}>
                    <Download className="size-3.5" />
                    opsvorn-scan.mjs
                  </a>
                </div>
                <CodeBlock
                  code={`export OPSVORN_URL=${origin}\nexport OPSVORN_API_KEY=…\ncurl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \\\n  -o opsvorn-scan.mjs "$OPSVORN_URL${CLI_URL}"`}
                />
              </Step>
              <Step n={3} title="Run it">
                <p>
                  The CLI packs the source as a tarball, uploads it, waits for the scan and prints the gate. Repository, branch, commit and pull request are read from git
                  and from GitHub Actions or GitLab CI variables when you leave them out.
                </p>
                <CodeBlock label="Scan the current directory" code={`node opsvorn-scan.mjs --repo acme/checkout`} />
                <CodeBlock label="Gate a pull request on new findings" code={`node opsvorn-scan.mjs --repo acme/checkout --pr 482 \\\n  --base-branch main --fail-on critical,high`} />
                <CodeBlock label="Also search the last 500 commits for secrets" code={`node opsvorn-scan.mjs --history 500`} />
                <CodeBlock label="Import results from other scanners" code={`semgrep scan --sarif -o semgrep.sarif\nnode opsvorn-scan.mjs --sarif semgrep.sarif --sarif codeql.sarif`} />
                <CodeBlock label="See what would be uploaded" code={`node opsvorn-scan.mjs --dry-run --exclude 'fixtures/**'`} />
              </Step>
            </ol>
          </SectionCard>

          <SectionCard
            title="Continuous integration"
            icon={<Workflow />}
            actions={
              <SegmentedControl
                size="sm"
                options={[
                  { value: 'github', label: 'GitHub Actions' },
                  { value: 'gitlab', label: 'GitLab CI' },
                  { value: 'other', label: 'Other' },
                ]}
                value={ci === 'gitlab' || ci === 'other' ? ci : 'github'}
                onChange={(v) => setCi(v)}
              />
            }
            bodyClassName="space-y-3 p-4"
          >
            <CodeBlock code={ciCode} />
            <p className="text-xs leading-relaxed text-zinc-500">
              On pull requests the scan is compared with the base branch, so the gate only fails on findings the change introduces. On GitHub Actions the gate summary is
              added to the job summary; <code>--check-run</code> and <code>--comment</code> write a check-run payload and a pull request comment for your own reporting step.
            </p>
          </SectionCard>
        </div>

        <div className="min-w-0 space-y-4">
          <SectionCard title="Exit codes" bodyClassName="p-0">
            <Table>
              <THead>
                <TH className="w-14">Code</TH>
                <TH>Meaning</TH>
              </THead>
              <tbody>
                {EXIT_CODES.map(([code, meaning]) => (
                  <TR key={code}>
                    <TD className="font-mono text-zinc-200">{code}</TD>
                    <TD className="text-xs text-zinc-400">{meaning}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </SectionCard>
          <SectionCard title="Suppress a finding in code" bodyClassName="space-y-3 p-4 text-[13px] leading-relaxed text-zinc-400">
            <p>Add a comment on the line, or on its own line directly above. Name the rule and give a reason; the reason is kept on the finding.</p>
            <CodeBlock code={`// opsvorn-ignore[js.sql-injection]: input is an enum checked above\ndb.query(\`SELECT * FROM t ORDER BY \${column}\`);`} wrap className={WRAP_AT_SPACES} />
            <CodeBlock code={`FIXTURE_TOKEN = "…"  # opsvorn-ignore[secret.*]: revoked token used by tests`} wrap className={WRAP_AT_SPACES} />
            <p className="text-xs text-zinc-500">
              <code>opsvorn-ignore</code> without a rule list covers every rule on the line. <code>nosemgrep</code>, <code>nosec</code> and <code>NOSONAR</code> markers are honoured
              too. Suppressed findings stay visible under the Ignored state.
            </p>
          </SectionCard>
          <SectionCard title="Excluding files" bodyClassName="space-y-2 p-4 text-[13px] leading-relaxed text-zinc-400">
            <p>
              Dependencies, build output, minified bundles, binaries and files over 1 MB are skipped. Add globs with <code>--exclude</code> or for every repository under
              Settings.
            </p>
          </SectionCard>
        </div>
      </div>
    </>
  );
}
