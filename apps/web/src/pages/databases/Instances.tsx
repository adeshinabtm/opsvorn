import { clsx } from 'clsx';
import { Database, Pencil, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { DbmInstance } from '@shared/dbm';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { LocationTag } from '../../components/location';
import { Badge, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Sparkline } from '../apm/util';
import { dbmApi, useDbmInstances } from './api';
import { InstanceForm } from './InstanceForm';
import {
  AddDatabaseButton,
  Ago,
  caption,
  ConnUse,
  DbmNav,
  formatMs,
  formatPct1,
  formatRate,
  instancePath,
  InstanceStatusBadge,
  NoInstances,
  RoleBadge,
  useDbmLink,
} from './util';

export default function Instances() {
  useDocumentTitle('Instances · Database Monitoring');
  const instances = useDbmInstances();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const editId = params.get('edit');
  const adding = params.get('add') === '1';
  const editing = editId ? (instances.data?.find((i) => i.id === editId) ?? null) : null;
  const closeForm = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('add');
        next.delete('edit');
        return next;
      },
      { replace: true },
    );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = instances.data ?? [];
    if (!q) return all;
    return all.filter((i) =>
      [i.name, i.host, i.database, i.env, i.serviceName, i.version, ...Object.entries(i.tags).map(([k, v]) => `${k}:${v}`)].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [instances.data, search]);

  return (
    <>
      <PageHeader
        icon={<Database />}
        title="Instances"
        description="PostgreSQL servers Opsvorn collects from. Each one is polled directly with a read-only role; no agent to install."
        actions={<AddDatabaseButton />}
      />
      <DbmNav />
      <QueryState query={instances}>
        {(list) =>
          list.length ? (
            <>
              <div className="mb-3 flex items-center gap-3">
                <SearchInput value={search} onChange={setSearch} placeholder="Filter by name, host, service or tag…" className="sm:w-80" />
                <span className="ml-auto text-xs text-zinc-500">
                  {shown.length === list.length ? `${list.length} instance${list.length === 1 ? '' : 's'}` : `${shown.length} of ${list.length}`}
                </span>
              </div>
              <Card className="overflow-hidden">
                {shown.length ? (
                  <InstanceTable instances={shown} />
                ) : (
                  <EmptyState compact title="No matching instances" description="Try another name, host, service or tag." />
                )}
              </Card>
            </>
          ) : (
            <Card>
              <NoInstances />
            </Card>
          )
        }
      </QueryState>
      <InstanceForm open={adding || !!editing} instance={editing} onClose={closeForm} />
    </>
  );
}

function InstanceTable({ instances }: { instances: DbmInstance[] }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <Table className="[&>table]:min-w-[58rem]">
      <THead>
        <TH>Instance</TH>
        <TH>Status</TH>
        <TH>Queries / s</TH>
        <TH className="text-right">Avg latency</TH>
        <TH>Connections</TH>
        <TH className="text-right">Cache hit</TH>
        <TH className="text-right">Recs</TH>
        <TH className="text-right">Collected</TH>
        <TH className="w-0" />
      </THead>
      <tbody>
        {instances.map((i) => (
          <TR key={i.id} onClick={() => navigate(link(instancePath(i.id)))}>
            <TD className="w-full max-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="truncate font-medium text-zinc-100">{i.name}</span>
                <RoleBadge instance={i} />
                {i.env && <Badge tone="slate">{i.env}</Badge>}
              </div>
              <div className="truncate text-xs text-zinc-500">
                {caption(
                  <span className="font-mono">
                    {i.host}:{i.port}/{i.database}
                  </span>,
                  i.locationId && <LocationTag id={i.locationId} />,
                  i.version && `PostgreSQL ${i.version}`,
                  i.serviceName,
                  ...Object.entries(i.tags)
                    .slice(0, 3)
                    .map(([k, v]) => `${k}:${v}`),
                )}
              </div>
              {i.lastError && i.status !== 'ok' && (
                <div className={clsx('mt-0.5 truncate text-xs', i.status === 'degraded' ? 'text-amber-300/90' : 'text-rose-300/90')} title={i.lastError}>
                  {i.lastError}
                </div>
              )}
            </TD>
            <TD>
              <InstanceStatusBadge status={i.status} />
            </TD>
            <TD>
              <div className="flex items-center gap-2">
                {i.summary?.qps != null ? <Sparkline points={i.summary.qpsSpark} width={72} height={20} /> : <span className="w-[72px]" />}
                <span className="tabular text-zinc-200">{formatRate(i.summary?.qps, '')}</span>
              </div>
            </TD>
            <TD className="tabular text-right text-zinc-200">{formatMs(i.summary?.meanMs)}</TD>
            <TD>
              <ConnUse connections={i.summary?.connections} max={i.summary?.maxConnections} />
            </TD>
            <TD className={clsx('tabular text-right', i.summary?.cacheHitPct != null && i.summary.cacheHitPct < 95 ? 'text-amber-300' : 'text-zinc-200')}>
              {formatPct1(i.summary?.cacheHitPct)}
            </TD>
            <TD className="tabular text-right">
              {i.summary?.openRecommendations ? <span className="text-amber-300">{i.summary.openRecommendations}</span> : <span className="text-zinc-600">0</span>}
            </TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-500">
              <Ago ts={i.lastCollectedAt} fallback={i.status === 'paused' ? 'paused' : 'never'} />
            </TD>
            <TD onClick={(e) => e.stopPropagation()}>
              <RowActions instance={i} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function RowActions({ instance }: { instance: DbmInstance }) {
  const responder = useCan('responder');
  const admin = useCan('admin');
  const [, setParams] = useSearchParams();
  const collect = useAction(() => dbmApi.collect(instance.id), {
    invalidate: [['dbm']],
    onSuccess: (r) => (r.ok ? toast.success(`Collected from ${instance.name}`) : toast.error(r.error ?? 'Collection failed')),
  });
  const edit = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('edit', instance.id);
        return next;
      },
      { replace: true },
    );
  return (
    <div className="flex items-center justify-end gap-0.5">
      {responder && instance.enabled && (
        <IconButton size="sm" label="Collect now" disabled={collect.isPending} onClick={() => collect.mutate()}>
          <RefreshCw className={clsx(collect.isPending && 'animate-spin')} />
        </IconButton>
      )}
      {admin && (
        <IconButton size="sm" label="Edit" onClick={edit}>
          <Pencil />
        </IconButton>
      )}
    </div>
  );
}
