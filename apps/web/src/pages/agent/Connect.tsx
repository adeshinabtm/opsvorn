import { type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { Cable, Check, KeyRound, Plus, Trash2 } from 'lucide-react';
import { CodeBlock, Tabs } from '../../components/data';
import { Field, FormGrid, Input, TagInput, Toggle } from '../../components/form';
import { Button, ButtonLink, Card, CardBody, CardHeader, IconButton, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { intakeApi, useTelemetrySetup } from '../data-sources/api';
import {
  type AgentLogFile, type AgentSetup, type AgentSystem, APPLICATION_SETTINGS, EVENT_EXAMPLE, KEY_PLACEHOLDER, linuxCommand, linuxUninstall, logFileProblem, nodeCommand,
  scrapeProblem, windowsCommand,
} from './install';

const SYSTEMS: Array<{ value: AgentSystem | 'kubernetes'; label: string }> = [
  { value: 'linux', label: 'Linux' },
  { value: 'kubernetes', label: 'Kubernetes' },
  { value: 'windows', label: 'Windows' },
  { value: 'node', label: 'macOS and others' },
];

const link = 'text-accent-300 hover:text-accent-200';
const mono = 'font-mono text-zinc-300';

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-relaxed text-zinc-500">{children}</p>;
}

function LogFiles({ system, value, onChange }: { system: AgentSystem; value: AgentLogFile[]; onChange: (files: AgentLogFile[]) => void }) {
  const update = (at: number, change: Partial<AgentLogFile>) => onChange(value.map((file, i) => (i === at ? { ...file, ...change } : file)));
  return (
    <Field
      label="Log files"
      hint={
        <>
          New lines are sent as they are written. <code className={mono}>*</code> matches any part of a name. Lines of known services, such as nginx or PostgreSQL, are
          split into fields once you add their <Link className={link} to="/integrations">integration</Link>.
        </>
      }
    >
      <div className="space-y-2">
        {value.map((file, i) => {
          const problem = logFileProblem(file, system);
          return (
            <div key={i}>
              <div className="flex items-center gap-2">
                <Input className="w-32 shrink-0 sm:w-40" inputSize="sm" aria-label={`Service of log file ${i + 1}`} placeholder="Service" value={file.service} onChange={(e) => update(i, { service: e.target.value })} />
                <Input
                  className="min-w-0 flex-1"
                  inputSize="sm"
                  mono
                  aria-label={`Path of log file ${i + 1}`}
                  aria-invalid={Boolean(problem)}
                  placeholder={system === 'windows' ? 'C:\\inetpub\\logs\\LogFiles\\*\\*.log' : '/var/log/nginx/*.log'}
                  value={file.path}
                  onChange={(e) => update(i, { path: e.target.value })}
                />
                <IconButton size="sm" label={`Remove log file ${i + 1}`} onClick={() => onChange(value.filter((_, at) => at !== i))}>
                  <Trash2 />
                </IconButton>
              </div>
              {problem && <p className="mt-1 text-xs text-red-400">{problem}</p>}
            </div>
          );
        })}
        <Button size="sm" icon={<Plus />} disabled={value.length >= 50} onClick={() => onChange([...value, { service: '', path: '' }])}>
          Add log file
        </Button>
      </div>
    </Field>
  );
}

/** Builds the command for one kind of machine, then waits for the host it was run on. */
export function ConnectHost({ hosts }: { hosts: string[] | undefined }) {
  const admin = useCan('admin');
  const setup = useTelemetrySetup();
  const [system, setSystem] = useState<(typeof SYSTEMS)[number]['value']>('linux');
  const [env, setEnv] = useState('production');
  const [tags, setTags] = useState<string[]>([]);
  const [logs, setLogs] = useState<AgentLogFile[]>([]);
  const [journal, setJournal] = useState(false);
  const [docker, setDocker] = useState(false);
  const [scrape, setScrape] = useState('');
  const key = useAction(() => intakeApi.createIngestKey('Opsvorn Agent'), { invalidate: ['ingest-keys'] });
  const [known, setKnown] = useState<string[]>();
  if (hosts && !known) setKnown(hosts);
  const arrived = known && hosts?.filter((name) => !known.includes(name));

  const s: AgentSetup = { url: setup.data?.baseUrl || window.location.origin, key: key.data?.token ?? KEY_PLACEHOLDER, env, tags, logs, journal, docker, scrape };

  return (
    <Card>
      <CardHeader title="Connect a host" icon={<Cable />} description="One small process per machine. It only makes outbound HTTPS requests and needs no cloud credentials." />
      <CardBody className="space-y-4">
        <Tabs tabs={SYSTEMS} value={system} onChange={setSystem} />
        {system === 'kubernetes' ? (
          <div className="space-y-3 text-[13px] leading-relaxed text-zinc-300">
            <p>
              A cluster needs a collector on every node instead. It reports nodes, pods, containers and events, collects the output of all containers and receives
              OpenTelemetry from your workloads.
            </p>
            <ButtonLink variant="primary" to="/data-sources?source=kubernetes-helm">
              Set up a cluster
            </ButtonLink>
          </div>
        ) : (
          <>
            <FormGrid>
              <Field label="Environment" htmlFor="agent-env">
                <Input id="agent-env" inputSize="sm" value={env} onChange={(e) => setEnv(e.target.value)} placeholder="production" />
              </Field>
              <Field label="Tags" hint="On everything this host sends">
                <TagInput value={tags} onChange={setTags} placeholder="role:web, team:shop" max={20} />
              </Field>
            </FormGrid>
            <LogFiles system={system} value={logs} onChange={setLogs} />
            <Field label="Prometheus endpoints" htmlFor="agent-scrape" hint="Exporters and applications the agent can reach, separated by commas. It reads each one every 30 seconds." error={scrapeProblem(scrape)}>
              <Input id="agent-scrape" inputSize="sm" mono value={scrape} onChange={(e) => setScrape(e.target.value)} placeholder="payments=http://localhost:9102/metrics" />
            </Field>
            {system === 'linux' && (
              <div className="space-y-3">
                <Toggle checked={journal} onChange={setJournal} label="Collect the system journal" description="Everything systemd services print, and who signed in." />
                <Toggle checked={docker} onChange={setDocker} label="Receive telemetry from Docker containers" description="Listens on the address of Docker’s network as well." />
              </div>
            )}

            <div className="space-y-2">
              {admin && !key.data && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button size="sm" variant="primary" icon={<KeyRound />} loading={key.isPending} onClick={() => key.mutate()}>
                    Create ingest key
                  </Button>
                  <Hint>
                    It can only send data. Or paste one of your{' '}
                    <Link className={link} to="/data-sources/keys">
                      existing keys
                    </Link>
                    .
                  </Hint>
                </div>
              )}
              {!admin && (
                <Hint>
                  Ask an administrator for an ingest key and put it in place of <code className={mono}>{KEY_PLACEHOLDER}</code>.
                </Hint>
              )}
              {key.data && <p className="text-xs text-amber-300">The command now contains a new key, which is shown only once. You can run it on as many hosts as you like.</p>}
              {system === 'linux' && <CodeBlock label="Run on each host" code={linuxCommand(s)} />}
              {system === 'windows' && <CodeBlock label="Run in PowerShell as administrator" code={windowsCommand(s)} />}
              {system === 'node' && <CodeBlock label="Run in a terminal" code={nodeCommand(s)} />}
            </div>
            {system === 'linux' && (
              <Hint>
                Works on Linux with systemd: Ubuntu 20.04, Debian 10, Amazon Linux 2023, RHEL 8 and newer. The cloud and region are detected. Run it again to update the agent
                or change a setting; settings you leave out stay as they are.
              </Hint>
            )}
            {system === 'windows' && (
              <Hint>
                Needs Node.js 20.19 or newer. The agent starts with Windows. On a cloud machine, also add <code className={mono}>OPSVORN_CLOUD_PROVIDER=azure</code>,{' '}
                <code className={mono}>aws</code> or <code className={mono}>gcp</code> to agent.env.
              </Hint>
            )}
            {system === 'node' && (
              <Hint>
                Runs anywhere with Node.js 20.19 or newer, until you close it: try it on your own computer, or start it from the process manager of a container or a system
                without systemd.
              </Hint>
            )}

            {arrived?.length ? (
              <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-zinc-200">
                <Check className="size-4 text-emerald-400" />
                {arrived.length === 1 ? (
                  <Link className={link} to={`/infrastructure/hosts/${encodeURIComponent(arrived[0]!)}`}>
                    {arrived[0]}
                  </Link>
                ) : (
                  <span>{pluralize(arrived.length, 'new host')}</span>
                )}
                {arrived.length === 1 ? 'is reporting.' : 'are reporting.'}
              </p>
            ) : (
              key.data && (
                <p role="status" className="flex items-center gap-2 text-[13px] text-zinc-400">
                  <Spinner className="size-4" />
                  Waiting for the first report of a new host…
                </p>
              )
            )}
            {system === 'linux' && (
              <details className="text-xs text-zinc-500">
                <summary className="cursor-pointer hover:text-zinc-300">Settings, messages and removal</summary>
                <div className="mt-2 space-y-2 leading-relaxed">
                  <p>
                    Settings are in <code className={mono}>/etc/opsvorn-agent/agent.env</code>, readable by root only. Messages of the agent are in{' '}
                    <code className={mono}>journalctl -u opsvorn-agent</code>. To remove the agent with everything it wrote:
                  </p>
                  <CodeBlock code={linuxUninstall(s.url)} />
                </div>
              </details>
            )}
          </>
        )}
      </CardBody>
    </Card>
  );
}

export function ApplicationTelemetry() {
  return (
    <Card>
      <CardHeader title="Send application telemetry" description="Applications on the same host can send to the agent, so they don’t need a key." />
      <CardBody className="space-y-4">
        <div className="space-y-2">
          <CodeBlock label="OpenTelemetry settings of the application" code={APPLICATION_SETTINGS} />
          <Hint>
            The agent forwards traces, metrics and logs. See how to{' '}
            <Link className={link} to="/data-sources">
              instrument your language
            </Link>
            .
          </Hint>
          <Hint>
            In a Docker container, use <code className={mono}>http://host.docker.internal:4318</code> and start it with{' '}
            <code className={mono}>--add-host host.docker.internal:host-gateway</code>. To collect what containers print, set Docker’s log driver to{' '}
            <code className={mono}>journald</code> and collect the system journal.
          </Hint>
        </div>
        <CodeBlock label="Record a deployment or another event" code={EVENT_EXAMPLE} />
      </CardBody>
    </Card>
  );
}

const RECEIVERS: Array<{ what: string; port: string; guide: string; setting?: string }> = [
  { what: 'OpenTelemetry over HTTP', port: '4318', guide: 'otel-sdk' },
  { what: 'OpenTelemetry over gRPC', port: '4317', guide: 'otlp-grpc' },
  { what: 'StatsD and DogStatsD', port: '8125/udp', guide: 'statsd' },
  { what: 'Traces from compatible libraries', port: '8126', guide: 'datadog-tracers' },
  { what: 'Syslog', port: '514', guide: 'syslog', setting: 'OPSVORN_SYSLOG_PORT' },
  { what: 'Graphite', port: '2003', guide: 'graphite', setting: 'OPSVORN_GRAPHITE_PORT' },
  { what: 'NetFlow, IPFIX and sFlow', port: '2055/udp', guide: '/network/settings#collectors', setting: 'OPSVORN_NETFLOW_PORT' },
  { what: 'SNMP traps', port: '162/udp', guide: '/network/settings#collectors', setting: 'OPSVORN_TRAPS_PORT' },
];

/** What else can send to an agent that is already installed. */
export function AgentReceivers() {
  return (
    <Card>
      <CardHeader title="What the agent receives" description="It forwards all of this over HTTPS with its own key." />
      <CardBody className="space-y-3">
        <ul className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
          {RECEIVERS.map(({ what, port, guide, setting }) => (
            <li key={what} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2">
              <Link className={`${link} min-w-0 flex-1 text-[13px]`} to={guide.startsWith('/') ? guide : `/data-sources?source=${guide}`}>
                {what}
              </Link>
              <span className="font-mono text-[11px] text-zinc-400">{setting ? `${setting}=${port.replace('/udp', '')}` : `port ${port}`}</span>
            </li>
          ))}
        </ul>
        <Hint>
          Ports without a setting are open from the start, to programs on the same machine only. Turn on the others by running the install command with their setting. Add{' '}
          <code className={mono}>OPSVORN_LISTEN_HOST=0.0.0.0</code> to receive from other machines, and admit only those in the firewall.
        </Hint>
      </CardBody>
    </Card>
  );
}
