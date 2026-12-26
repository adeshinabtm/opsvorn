import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, QueryState, SectionCard, Tabs } from '../../components/data';
import { Badge } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useTelemetrySetup } from '../data-sources/api';
import { useWorkloadOverview } from './api';
import { Code } from './common';

type Way = 'linux' | 'docker' | 'kubernetes';
const WAYS: { value: Way; label: string }[] = [
  { value: 'linux', label: 'Linux' },
  { value: 'docker', label: 'Docker' },
  { value: 'kubernetes', label: 'Kubernetes' },
];

const DAY = 24 * 60 * 60_000;
const IMAGE = 'ghcr.io/adeshinabtm/opsvorn';

const commands = (url: string): Record<Way, string> => ({
  linux: `# Settings you leave out keep the value the agent already has
curl -fsSL ${url}/install/agent.sh | sudo env OPSVORN_WORKLOAD_SECURITY=true sh`,
  docker: `docker run -d --name opsvorn-agent --restart unless-stopped \\
  --user 0 --pid host --network host --no-healthcheck \\
  --cap-add SYS_PTRACE --security-opt apparmor=unconfined \\
  -v /:/host:ro -v opsvorn-agent:/state \\
  -e OPSVORN_URL=${url} \\
  -e OPSVORN_INGEST_KEY=vgi_your_ingest_key \\
  -e OPSVORN_WORKLOAD_SECURITY=true \\
  -e OPSVORN_HOST_ROOT=/host \\
  -e OPSVORN_STATE_DIR=/state \\
  ${IMAGE} node dist/agent/opsvorn-agent.mjs`,
  kubernetes: `# kubectl create namespace opsvorn-agent
# kubectl -n opsvorn-agent create secret generic opsvorn-agent --from-literal=key=vgi_your_ingest_key
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: opsvorn-agent
  namespace: opsvorn-agent
spec:
  selector:
    matchLabels: { app: opsvorn-agent }
  template:
    metadata:
      labels: { app: opsvorn-agent }
    spec:
      hostPID: true
      hostNetwork: true
      tolerations: [{ operator: Exists }]
      containers:
        - name: agent
          image: ${IMAGE}
          args: [node, dist/agent/opsvorn-agent.mjs]
          securityContext:
            runAsUser: 0
            capabilities: { add: [SYS_PTRACE] }
            appArmorProfile: { type: Unconfined }
          env:
            - { name: OPSVORN_URL, value: "${url}" }
            - { name: OPSVORN_WORKLOAD_SECURITY, value: "true" }
            - { name: OPSVORN_HOST_ROOT, value: /host }
            - { name: OPSVORN_STATE_DIR, value: /state }
            - name: OPSVORN_HOSTNAME
              valueFrom: { fieldRef: { fieldPath: spec.nodeName } }
            - name: OPSVORN_INGEST_KEY
              valueFrom: { secretKeyRef: { name: opsvorn-agent, key: key } }
          volumeMounts:
            - { name: host, mountPath: /host, readOnly: true }
            - { name: state, mountPath: /state }
      volumes:
        - name: host
          hostPath: { path: / }
        - name: state
          hostPath: { path: /var/lib/opsvorn-agent, type: DirectoryOrCreate }`,
});

const AUDIT = `# /etc/audit/rules.d/opsvorn.rules, then: sudo augenrules --load
-a always,exit -F arch=b64 -S execve,execveat -F key=opsvorn-exec
-a always,exit -F arch=b32 -S execve,execveat -F key=opsvorn-exec`;

const falco = (url: string) => `# /etc/falco/falco.yaml
json_output: true
http_output:
  enabled: true
  url: ${url}/v1/input/vgi_your_ingest_key`;

export default function Setup() {
  useDocumentTitle('Set up workload protection');
  const url = (useTelemetrySetup().data?.baseUrl || window.location.origin).replace(/\/+$/, '');
  const [way, setWay] = useState<Way>('linux');
  // One answer per visit is enough here; the overview follows the clock.
  const [now] = useState(() => Date.now());
  const overview = useWorkloadOverview(now - DAY, now);
  const machines = overview.data?.hosts.length ?? 0;

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <Step n={1} title="Switch it on in the agent" done={machines > 0}>
        <p>
          The <Link to="/agent" className="text-accent-300 hover:underline">Opsvorn Agent</Link> watches Linux machines. It may then read every process and file of the machine, but it
          changes nothing and stops nothing.
        </p>
        <Tabs tabs={WAYS} value={way} onChange={setWay} />
        <CodeBlock code={commands(url)[way]} label={way === 'kubernetes' ? 'opsvorn-agent.yaml' : 'Shell'} />
      </Step>
      <Step n={2} title="Check that machines report">
        <QueryState query={overview}>
          {(o) =>
            o.hosts.length ? (
              <p>
                {pluralize(o.hosts.length, 'machine')} reported in the last 24 hours, with {pluralize(o.events.programs, 'program start')} and {pluralize(o.events.files, 'file change')}.{' '}
                <Link to="/workload-security" className="text-accent-300 hover:underline">
                  See them
                </Link>
              </p>
            ) : (
              <p>No machine has reported in the last 24 hours. The first report arrives within ten seconds of starting the agent.</p>
            )
          }
        </QueryState>
      </Step>
      <SectionCard title="Go further" bodyClassName="flex flex-col gap-5 p-4 text-[13px] text-zinc-400">
        <Section title="See programs that run for an instant">
          <p>
            By itself the agent looks at the running programs ten times a second, so it can miss one that ends sooner. With these two rules the kernel’s audit log tells it about every
            program. The agent finds the log on its own.
          </p>
          <CodeBlock code={AUDIT} label="Audit rules" />
        </Section>
        <Section title="Watch your own files">
          <p>
            Accounts, sudo rights, SSH keys, scheduled tasks, services, shared libraries and system programs are watched from the start. Add your own files to{' '}
            <Code>OPSVORN_WATCH_FILES</Code>, for example <Code>/srv/shop/config/*.yml</Code>. Only checksums, sizes and rights leave the machine, never what is in a file.
          </p>
        </Section>
        <Section title="Bring Falco along">
          <p>If Falco already watches system calls, let it post its alerts here. Warnings and worse open a signal, like the agent’s own findings.</p>
          <CodeBlock code={falco(url)} label="Falco" />
        </Section>
      </SectionCard>
      <SectionCard title="Good to know" bodyClassName="p-4 text-[13px]">
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
          <Fact title="Rules decide what matters">
            Every event is a log you can search. Detection rules turn the ones that matter into signals, and serious signals page whoever is on call. You can{' '}
            <Link to="/security/rules?q=workload" className="text-accent-300 hover:underline">
              change them or add your own
            </Link>
            .
          </Fact>
          <Fact title="Secrets stay on the machine">
            Passwords, tokens and keys in command lines are replaced before anything is sent. Your{' '}
            <Link to="/sensitive-data" className="text-accent-300 hover:underline">
              sensitive data rules
            </Link>{' '}
            apply to the rest.
          </Fact>
          <Fact title="Busy machines stay fast">
            The agent uses a twentieth of one processor at most for this. The same event is told once in ten minutes, and at most 20 events a second are sent. What was left out is
            counted in the next report.
          </Fact>
          <Fact title="It reports, it does not block">
            The agent tells you within seconds what happened. It never ends a program or undoes a change; a{' '}
            <Link to="/workflows" className="text-accent-300 hover:underline">
              workflow
            </Link>{' '}
            can act on a signal if you want that.
          </Fact>
        </dl>
      </SectionCard>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-zinc-200">{title}</h3>
      {children}
    </section>
  );
}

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
