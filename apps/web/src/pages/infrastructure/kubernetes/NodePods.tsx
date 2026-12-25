import { clsx } from 'clsx';
import { ShipWheel } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { formatAge, k8sExplorerUrl, k8sObjectUrl } from '@shared/kubernetes';
import { SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { pluralize } from '../../../lib/format';
import { useK8sObjects } from './api';
import { ObjectLink, StatusBadge, UsageCell } from './parts';

const SHOWN = 30;

/** On a host page: the Kubernetes pods scheduled on the host when it is a cluster node. Renders nothing otherwise. */
export function NodePods({ host }: { host: string }) {
  const navigate = useNavigate();
  const query = useK8sObjects({ kinds: ['Pod'], node: host, sort: 'status', limit: 200 });
  const pods = query.data?.items ?? [];
  if (!pods.length) return null;
  const cluster = pods[0]!.cluster;
  const total = query.data?.counts.total ?? pods.length;
  const unhealthy = pods.filter((p) => p.health === 'critical' || p.health === 'warning').length;
  return (
    <SectionCard
      title="Kubernetes pods"
      icon={<ShipWheel />}
      description={
        <>
          {total} on this node in cluster {cluster}
          {unhealthy > 0 && <span className="ml-1.5 text-rose-300">· {unhealthy} unhealthy</span>}
        </>
      }
      bodyClassName=""
      className="mt-4"
      actions={
        <span className="flex items-center gap-3 text-[11px]">
          <Link
            to={k8sObjectUrl({ cluster, kind: 'Node', namespace: '', name: host })}
            className="text-zinc-500 hover:text-zinc-200"
          >
            Node details
          </Link>
          <Link
            to={k8sExplorerUrl('Pod', { cluster, node: host })}
            className="text-zinc-500 hover:text-zinc-200"
          >
            Open in explorer
          </Link>
        </span>
      }
    >
      <Table>
        <THead>
          <TH>Status</TH>
          <TH>Pod</TH>
          <TH>Ready</TH>
          <TH>Restarts</TH>
          <TH>CPU</TH>
          <TH>Memory</TH>
          <TH>Age</TH>
        </THead>
        <tbody>
          {pods.slice(0, SHOWN).map((p) => (
            <TR key={p.id} onClick={() => navigate(k8sObjectUrl(p))}>
              <TD className="w-40">
                <StatusBadge status={p.status} health={p.health} />
              </TD>
              <TD className="max-w-80">
                <ObjectLink cluster={cluster} object={p} showNamespace className="max-w-full" />
              </TD>
              <TD className="tabular text-[12px]">
                {p.summary.readyContainers ?? 0}/{p.summary.totalContainers ?? 0}
              </TD>
              <TD className={clsx('tabular text-[12px]', p.recentRestarts ? 'text-amber-300' : p.restarts ? 'text-zinc-300' : 'text-zinc-600')}>{p.restarts}</TD>
              <TD className="text-[12px]">
                <UsageCell object={p} resource="cpu" />
              </TD>
              <TD className="text-[12px]">
                <UsageCell object={p} resource="memory" />
              </TD>
              <TD className="tabular text-[12px] text-zinc-400">{formatAge(p.createdAt)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {total > SHOWN && (
        <div className="border-t border-zinc-800/70 px-4 py-2.5 text-xs">
          <Link
            to={k8sExplorerUrl('Pod', { cluster, node: host })}
            className="text-accent-300 hover:text-accent-200"
          >
            All {pluralize(total, 'pod')} in the explorer
          </Link>
        </div>
      )}
    </SectionCard>
  );
}
