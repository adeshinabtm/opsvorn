import { useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, SectionCard, Tabs } from '../../components/data';
import { Badge } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useGateRules } from './api';

const cli = (indent = '') =>
  [
    'curl -fsSLO "$OPSVORN_URL/api/v1/gitops/cli/opsvornctl.mjs"',
    'node opsvornctl.mjs junit --allow-empty',
    'node opsvornctl.mjs coverage --allow-empty',
    'node opsvornctl.mjs gate',
  ]
    .map((l) => indent + l)
    .join('\n');

const snippets = (origin: string) => ({
  github: `# .github/workflows/ci.yml, after the step that runs the tests
      - name: Quality gate
        if: \${{ !cancelled() }}
        env:
          OPSVORN_URL: ${origin}
          OPSVORN_TOKEN: \${{ secrets.OPSVORN_TOKEN }}
        run: |
${cli('          ')}`,
  gitlab: `# .gitlab-ci.yml. The jobs that run the tests keep their reports for it:
#   artifacts: { when: always, paths: [reports/, coverage/] }
quality-gate:
  stage: .post
  when: always
  image: node:24
  variables:
    OPSVORN_URL: ${origin} # OPSVORN_TOKEN is a masked variable of the project
  script:
${cli('    - ')}`,
  other: `# Needs Node.js 18 or newer, and OPSVORN_TOKEN from the secrets of your CI system
export OPSVORN_URL=${origin}
${cli()}`,
});

const TABS = [
  { value: 'github', label: 'GitHub Actions' },
  { value: 'gitlab', label: 'GitLab CI' },
  { value: 'other', label: 'Any other' },
] as const;
type Ci = (typeof TABS)[number]['value'];

export default function Setup() {
  useDocumentTitle('Set up quality gates');
  const rules = useGateRules();
  const [ci, setCi] = useState<Ci>('github');
  const origin = window.location.origin;

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <Step n={1} title="Say what must be true" done={Boolean(rules.data?.length)}>
        <p>
          <Link to="/quality/rules" className="text-accent-300 hover:underline">
            Add rules
          </Link>{' '}
          for tests, coverage, vulnerabilities, API and browser tests, error budgets and more. A new rule can warn only, so nobody is blocked while you try it out.
        </p>
      </Step>
      <Step n={2} title="Ask before you ship">
        <p>
          Create an{' '}
          <Link to="/profile" className="text-accent-300 hover:underline">
            API key
          </Link>{' '}
          with the role Responder and store it in your CI system as <Code>OPSVORN_TOKEN</Code>. Then add this after your tests. It sends the test results and coverage it finds, checks the commit and fails the job when a rule is broken.
        </p>
        <Tabs tabs={[...TABS]} value={ci} onChange={(v) => setCi(v as Ci)} />
        <CodeBlock code={snippets(origin)[ci]} />
        <p>
          A pull request is compared with the commit it goes into. If the job makes a shallow clone, the command fetches the one commit it needs. Reports of several jobs add up, so a big build can send from every job and check once at the end.
        </p>
      </Step>
      <Step n={3} title="Watch what you ship">
        <p>
          Rules for “After deploying” start by themselves when Opsvorn hears about a deployment, from{' '}
          <Link to="/data-sources/devtools" className="text-accent-300 hover:underline">
            your code host or deployment tool
          </Link>
          . To let a pipeline wait for the result, for example before it goes on to the next region:
        </p>
        <CodeBlock code={`node opsvornctl.mjs gate --stage deployment --service checkout-api --env prod --version "$VERSION"`} />
        <p>The command ends with an error as soon as the new version breaks a rule. A rule can also start a workflow that rolls back.</p>
      </Step>
    </div>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: React.ReactNode }) {
  return (
    <SectionCard title={`${n}. ${title}`} actions={done && <Badge tone="emerald">Done</Badge>} bodyClassName="flex flex-col gap-3 p-4 text-[13px] text-zinc-400">
      {children}
    </SectionCard>
  );
}

const Code = ({ children }: { children: string }) => <code className="rounded bg-zinc-800/70 px-1 py-0.5 font-mono text-xs text-zinc-200">{children}</code>;
