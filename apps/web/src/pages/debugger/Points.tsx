import { Bug, Plus, ScanLine } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { Probe } from '@shared/debugger';
import { EmptyState, QueryState, RelativeTime, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDebuggerServices, useProbes, type ProbeList } from './api';
import { KIND_LABEL, Place, ProbeStatus, processesText } from './common';
import { draftFromParams, EMPTY_POINT, PointEditor, type PointDraft } from './Editor';

const isNamed = (p: Probe) => p.name !== `${p.file}:${p.line}`;

export default function Points() {
  useDocumentTitle('Live debugger');
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<PointDraft | null>(null);
  const tab: ProbeList = params.get('show') === 'ended' ? 'ended' : 'active';
  const only = params.get('service') ?? '';
  const linked = params.has('new') ? draftFromParams(params) : null;
  const service = linked ? '' : only;
  const services = useDebuggerServices();
  const probes = useProbes(tab, service || undefined);

  const change = (next: Record<string, string>) =>
    setParams(
      (p) => {
        for (const [k, v] of Object.entries(next)) {
          if (v) p.set(k, v);
          else p.delete(k);
        }
        return p;
      },
      { replace: true },
    );
  const editing = canEdit ? (draft ?? linked) : null;
  const close = () => {
    setDraft(null);
    if (linked) setParams({}, { replace: true });
  };
  const add = () => setDraft({ ...EMPTY_POINT, service: service || (services.data?.length === 1 ? services.data[0]!.service : '') });
  const names = [...new Set([...(services.data ?? []).map((s) => s.service), ...(service ? [service] : [])])].sort();

  return (
    <>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <Tabs
          tabs={[
            { value: 'active', label: 'Running' },
            { value: 'ended', label: 'Ended' },
          ]}
          value={tab}
          onChange={(v) => change({ show: v === 'ended' ? 'ended' : '' })}
        />
        <div className="flex flex-wrap items-center gap-2">
          {names.length > 1 && (
            <Select
              className="w-48"
              aria-label="Service"
              value={service}
              onChange={(e) => change({ service: e.target.value })}
              options={[{ value: '', label: 'All services' }, ...names.map((n) => ({ value: n, label: n }))]}
            />
          )}
          {canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={add}>
              Add a point
            </Button>
          )}
        </div>
      </div>
      <Card>
        <QueryState query={probes}>
          {(list) =>
            list.length ? (
              <Table>
                <THead>
                  <TH>Point</TH>
                  <TH>Service</TH>
                  <TH>Status</TH>
                  <TH className="text-right" priority={2}>
                    Runs seen
                  </TH>
                  <TH priority={3}>Last record</TH>
                  <TH priority={2}>{tab === 'active' ? 'Ends' : 'Ended'}</TH>
                  <TH priority={3}>Added by</TH>
                </THead>
                <tbody>
                  {list.map((p) => (
                    <TR key={p.id} onClick={() => void navigate(`/debugger/points/${p.id}`)}>
                      <TD>
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span className="mt-0.5 text-zinc-500 [&_svg]:size-4" title={KIND_LABEL[p.kind]}>
                            {p.kind === 'log' ? <Bug /> : <ScanLine />}
                          </span>
                          <div className="min-w-0">
                            {isNamed(p) && <div className="text-zinc-100">{p.name}</div>}
                            <Place file={p.file} line={p.line} />
                            <div className="mt-0.5 line-clamp-1 font-mono text-[11px] text-zinc-500">{p.kind === 'log' ? p.message : p.metric?.name}</div>
                          </div>
                        </div>
                      </TD>
                      <TD>
                        <div className="text-zinc-200">{p.service}</div>
                        <div className="text-xs text-zinc-500">{p.env ?? 'All environments'}</div>
                      </TD>
                      <TD>
                        <ProbeStatus probe={p} />
                        {tab === 'active' && Object.keys(p.states).length > 0 && <div className="mt-1 text-xs text-zinc-500">{processesText(p)}</div>}
                      </TD>
                      <TD className="text-right tabular-nums" priority={2}>
                        {formatNumber(p.hits)}
                      </TD>
                      <TD priority={3}>
                        <RelativeTime value={p.lastSnapshotAt} />
                      </TD>
                      <TD priority={2}>
                        <RelativeTime value={p.expired || p.enabled ? p.expiresAt : p.updatedAt} />
                      </TD>
                      <TD priority={3} className="text-zinc-400">
                        {p.createdBy?.name ?? '—'}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : tab === 'ended' ? (
              <EmptyState compact icon={<Bug />} title="No ended points" description="Points stay here for 30 days after they end, their records for 14 days." />
            ) : services.data && !services.data.length ? (
              <EmptyState
                icon={<Bug />}
                title="Switch the debugger on in a service"
                description="Set one environment variable where you already use the Opsvorn SDK for Node.js or Python. Then ask your running processes what they see, line by line."
                action={
                  <ButtonLink to="/debugger/setup" variant="primary">
                    Set it up
                  </ButtonLink>
                }
              />
            ) : (
              <EmptyState
                icon={<Bug />}
                title="Nothing is being watched"
                description="Add a point to a line of code to see what its variables hold in production. It removes itself after the time you choose."
                action={
                  canEdit && (
                    <Button variant="primary" icon={<Plus />} onClick={add}>
                      Add a point
                    </Button>
                  )
                }
              />
            )
          }
        </QueryState>
      </Card>
      {editing && <PointEditor key={editing.file + editing.line} initial={editing} onClose={close} />}
    </>
  );
}
