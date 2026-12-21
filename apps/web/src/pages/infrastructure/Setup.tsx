import { Cable, MapPin, Server, ServerCog } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock } from '../../components/data';
import { Modal } from '../../components/overlay';
import { ButtonLink } from '../../components/ui';

function Step({ n, icon, title, last, children }: { n: number; icon: ReactNode; title: ReactNode; last?: boolean; children: ReactNode }) {
  return (
    <li className="relative flex gap-3.5">
      <div className="flex flex-col items-center">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-700/70 bg-zinc-900 text-zinc-300 [&_svg]:size-4">{icon}</div>
        {!last && <div className="mt-1 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={last ? 'min-w-0 flex-1' : 'min-w-0 flex-1 pb-6'}>
        <h3 className="text-[13px] font-semibold text-zinc-100">
          <span className="mr-1.5 text-zinc-500 tabular">{n}.</span>
          {title}
        </h3>
        <div className="mt-1.5 space-y-2.5 text-xs leading-relaxed text-zinc-400">{children}</div>
      </div>
    </li>
  );
}

/** On narrow screens the first line would scroll under the copy button, so the code starts below it. */
const codeBelowCopy = 'max-sm:[&>pre]:pt-9';

/** How to get hosts into the inventory: the runner's built-in agent, the server itself, or any metrics source. */
export function SetupGuide() {
  const origin = typeof window === 'undefined' ? 'https://vigil.example.com' : window.location.origin;
  return (
    <ol>
      <Step n={1} icon={<MapPin />} title="Run the Opsvorn agent on a host">
        <p>
          The private-location runner includes a host agent that reports CPU, memory, load and disk usage every 15 seconds, plus network and disk I/O on Linux. Create a
          location under{' '}
          <Link to="/locations" className="text-accent-300 hover:text-accent-200">
            Locations
          </Link>{' '}
          to get a runner token, then start the runner on each host:
        </p>
        <CodeBlock className={codeBelowCopy} code={`VIGIL_URL=${origin} \\\nVIGIL_RUNNER_TOKEN=vgr_... \\\nVIGIL_HOST_TAGS=env:prod,role:web \\\npnpm runner`} />
        <p>
          The host appears here within a minute. Set <code className="font-mono text-zinc-300">VIGIL_RUNNER_HOST_METRICS=false</code> to run
          synthetic checks only.
        </p>
      </Step>
      <Step n={2} icon={<ServerCog />} title="The Opsvorn server reports itself">
        <p>
          The server collects the same metrics about the machine it runs on. It is on by default; configure it with environment variables:
        </p>
        <CodeBlock
          className={codeBelowCopy}
          code={`VIGIL_HOST_METRICS=true        # false to turn it off\nVIGIL_HOSTNAME=vigil-1         # defaults to the OS host name\nVIGIL_HOST_TAGS=env:prod,team:sre`}
        />
      </Step>
      <Step n={3} last icon={<Cable />} title="Or send metrics you already collect">
        <p>
          Any metric with a <code className="font-mono text-zinc-300">host</code> adds that host to the inventory: the OpenTelemetry Collector
          (hostmetrics receiver over OTLP/HTTP), the Datadog Agent pointed at Opsvorn, or the metrics API. See{' '}
          <Link to="/data-sources" className="text-accent-300 hover:text-accent-200">
            Data sources
          </Link>{' '}
          for endpoints and keys.
        </p>
      </Step>
    </ol>
  );
}

export function SetupModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Server />}
      title="Add hosts"
      description="Hosts appear automatically once they send metrics."
      footer={
        <ButtonLink to="/locations" variant="primary" onClick={onClose}>
          Create a private location
        </ButtonLink>
      }
    >
      <SetupGuide />
    </Modal>
  );
}
