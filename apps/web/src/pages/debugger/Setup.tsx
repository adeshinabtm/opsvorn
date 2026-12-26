import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, QueryState, RelativeTime, SectionCard, Tabs } from '../../components/data';
import { Badge } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDebuggerServices } from './api';

const SNIPPETS = {
  node: `# Node.js 18.19 or newer, with the Opsvorn SDK
OPSVORN_DEBUGGER=1 node -r @opsvorn/sdk-node/register server.js`,
  python: `# Python 3.12 or newer, with the Opsvorn SDK
OPSVORN_DEBUGGER=1 opsvorn-run gunicorn shop.wsgi`,
  kubernetes: `# In the container of your service, next to the settings of the SDK
env:
  - name: OPSVORN_DEBUGGER
    value: "1"`,
};
type Way = keyof typeof SNIPPETS;

const TABS: { value: Way; label: string }[] = [
  { value: 'node', label: 'Node.js' },
  { value: 'python', label: 'Python' },
  { value: 'kubernetes', label: 'Kubernetes' },
];

const LANGUAGE: Record<string, string> = { nodejs: 'Node.js', python: 'Python' };

export default function Setup() {
  useDocumentTitle('Set up the live debugger');
  const services = useDebuggerServices();
  const [way, setWay] = useState<Way>('node');
  const connected = services.data?.some((s) => s.instances > 0) ?? false;

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <Step n={1} title="Switch it on in your service" done={connected}>
        <p>
          The debugger is part of the SDK for{' '}
          <Guide id="sdk-node">Node.js</Guide> and <Guide id="sdk-python">Python</Guide>. It stays off until you set <Code>OPSVORN_DEBUGGER</Code> and restart the
          service once. After that, points come and go without a restart.
        </p>
        <Tabs tabs={TABS} value={way} onChange={setWay} />
        <CodeBlock code={SNIPPETS[way]} />
      </Step>

      <Step n={2} title="See your processes arrive" done={connected}>
        <QueryState query={services}>
          {(list) =>
            list.length ? (
              <ul className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
                {list.map((s) => (
                  <li key={s.service} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2.5">
                    <Link to={`/debugger?${new URLSearchParams({ service: s.service })}`} className="font-medium text-zinc-100 hover:underline">
                      {s.service}
                    </Link>
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
                      {[s.languages.map((l) => LANGUAGE[l] ?? l).join(', '), s.envs.join(', '), s.versions.slice(0, 3).join(', ')].filter(Boolean).join(' · ')}
                      {s.instances > 0 ? (
                        <Badge tone="emerald">{pluralize(s.instances, 'process', 'processes')}</Badge>
                      ) : (
                        <Badge tone="slate">
                          Last seen <RelativeTime value={s.lastSeenAt} />
                        </Badge>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p>None yet. A process shows up here within a few seconds of its start.</p>
            )
          }
        </QueryState>
      </Step>

      <Step n={3} title="Add your first point">
        <p>
          <Link to="/debugger?new=log" className="text-accent-300 hover:underline">
            Add a log point
          </Link>{' '}
          with a service, a file, a line and a message such as <Code>{'Total is {order.total} for {customer.tier}'}</Code>. You can also start from an error: its stack
          trace has a link next to each line of your code.
        </p>
      </Step>

      <SectionCard title="What it costs and what it can see" bodyClassName="p-4">
        <dl className="grid gap-x-8 gap-y-4 text-[13px] sm:grid-cols-2">
          <Fact title="Your service hardly notices">
            Writing a message takes microseconds, recording all variables a millisecond at most. Nothing is sent while a line runs. A line that runs very often is
            looked at only some of the time, and the page says so.
          </Fact>
          <Fact title="It only reads">
            Expressions compare and calculate with values. They can’t call your functions, run getters or change anything.
          </Fact>
          <Fact title="Secrets stay in the process">
            Variables and fields with names such as password, token or authorization are left out before anything is sent. Add your own names with{' '}
            <Code>OPSVORN_DEBUGGER_REDACTED_NAMES</Code>. Your{' '}
            <Link to="/sensitive-data" className="text-accent-300 hover:underline">
              sensitive data rules
            </Link>{' '}
            apply to the rest.
          </Fact>
          <Fact title="Points end by themselves">
            Each one runs for the time you choose, a week at most. A service can have 20 at once, and the newest 500 records of each are kept for 14 days.
          </Fact>
        </dl>
      </SectionCard>
    </div>
  );
}

const Guide = ({ id, children }: { id: string; children: ReactNode }) => (
  <Link to={`/data-sources?source=${id}`} className="text-accent-300 hover:underline">
    {children}
  </Link>
);

const Code = ({ children }: { children: string }) => <code className="rounded bg-zinc-800/70 px-1 py-0.5 font-mono text-xs text-zinc-200">{children}</code>;

function Fact({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <dt className="font-medium text-zinc-200">{title}</dt>
      <dd className="mt-1 text-zinc-400">{children}</dd>
    </div>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: ReactNode }) {
  return (
    <SectionCard title={`${n}. ${title}`} actions={done && <Badge tone="emerald">Done</Badge>} bodyClassName="flex flex-col gap-3 p-4 text-[13px] text-zinc-400">
      {children}
    </SectionCard>
  );
}
