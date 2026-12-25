import { Cable, Cpu, Server, ShipWheel } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Modal } from '../../components/overlay';
import { ButtonLink } from '../../components/ui';

function Way({ icon, title, last, children }: { icon: ReactNode; title: ReactNode; last?: boolean; children: ReactNode }) {
  return (
    <li className="relative flex gap-3.5">
      <div className="flex flex-col items-center">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-700/70 bg-zinc-900 text-zinc-300 [&_svg]:size-4">{icon}</div>
        {!last && <div className="mt-1 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={last ? 'min-w-0 flex-1' : 'min-w-0 flex-1 pb-6'}>
        <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
        <div className="mt-1.5 space-y-2.5 text-xs leading-relaxed text-zinc-400">{children}</div>
      </div>
    </li>
  );
}

const link = 'text-accent-300 hover:text-accent-200';

/** How to get hosts into the inventory: the agent, the Kubernetes collector, or any metrics source. */
export function SetupGuide() {
  return (
    <ul>
      <Way icon={<Cpu />} title="Install the Opsvorn Agent">
        <p>
          One command per machine. It reports CPU, memory, load, disks and network every 15 seconds, and can collect log files. The host appears here within a
          minute.
        </p>
        <ButtonLink size="sm" to="/agent">
          Get the command
        </ButtonLink>
      </Way>
      <Way icon={<ShipWheel />} title="Or connect a Kubernetes cluster">
        <p>
          The{' '}
          <Link to="/data-sources?source=kubernetes-helm" className={link}>
            cluster collector
          </Link>{' '}
          reports every node, pod and container.
        </p>
      </Way>
      <Way last icon={<Cable />} title="Or send metrics you already collect">
        <p>
          Any metric with a <code className="font-mono text-zinc-300">host</code> adds that host to the inventory: an OpenTelemetry Collector with the hostmetrics
          receiver, Prometheus with node_exporter, a cloud account, or the metrics API. See{' '}
          <Link to="/data-sources" className={link}>
            Data sources
          </Link>{' '}
          for endpoints and keys.
        </p>
      </Way>
    </ul>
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
        <ButtonLink to="/agent" variant="primary" onClick={onClose}>
          Install the Opsvorn Agent
        </ButtonLink>
      }
    >
      <SetupGuide />
    </Modal>
  );
}
