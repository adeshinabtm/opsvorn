import {
  FLEET_CONFIG_STATE_LABELS,
  FLEET_CONFIG_STATES,
  FLEET_HEALTH,
  FLEET_HEALTH_LABELS,
  FLEET_KIND_LABELS,
  FLEET_KINDS,
  type FleetAgent,
  type FleetConfigState,
  type FleetHealth,
  type FleetKind,
} from '@shared/fleet';
import { ListTree, Radar } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { AgentDrawer } from './AgentDrawer';
import { useDiscover, useFleetAgents, useFleetOverview } from './api';
import { ConfigStateBadge, FleetHeader, HealthBadge, KindIcon, SignalsCell, useParam, useSetParams, VersionCell } from './util';

const isKind = (v: string): v is FleetKind => (FLEET_KINDS as readonly string[]).includes(v);
const isHealth = (v: string): v is FleetHealth => (FLEET_HEALTH as readonly string[]).includes(v);
const isConfigState = (v: string): v is FleetConfigState => (FLEET_CONFIG_STATES as readonly string[]).includes(v);

export default function InventoryPage() {
  useDocumentTitle('Fleet inventory');
  const canEdit = useCan('responder');
  const discover = useDiscover();
  const [kind, setKind] = useParam('kind', 'all');
  const [health, setHealth] = useParam('health');
  const [configState, setConfigState] = useParam('configState');
  const [env, setEnv] = useParam('env');
  const [config, setConfig] = useParam('config');
  const [qParam, setQParam] = useParam('q');
  const [agentId, setAgentId] = useParam('agent');
  const setParams = useSetParams();
  const [text, setText] = useState(qParam);
  const debounced = useDebounced(text, 250);
  useEffect(() => {
    if (debounced !== qParam) setQParam(debounced);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the typed text drives the URL
  }, [debounced]);
  const q = useFleetAgents({
    kind: isKind(kind) ? kind : undefined,
    health: isHealth(health) ? health : undefined,
    configState: isConfigState(configState) ? configState : undefined,
    env: env || undefined,
    config: config || undefined,
    q: qParam || undefined,
  });
  const overview = useFleetOverview().data;
  const filtering = Boolean(health || configState || env || config || qParam);
  const clear = (all = false) => {
    setText('');
    setParams({ health: null, configState: null, env: null, config: null, q: null, ...(all ? { kind: null } : {}) });
  };
  return (
    <div>
      <FleetHeader
        tab="inventory"
        actions={
          canEdit && (
            <Button size="sm" variant="secondary" icon={<Radar />} loading={discover.isPending} onClick={() => discover.mutate(undefined)}>
              Run discovery
            </Button>
          )
        }
      />
      <SegmentedControl
        className="mb-4"
        value={kind}
        onChange={setKind}
        options={[
          { value: 'all', label: 'All', count: overview?.total },
          ...FLEET_KINDS.map((k) => ({ value: k, label: `${FLEET_KIND_LABELS[k]}s`, icon: <KindIcon kind={k} />, count: overview?.byKind[k].total })),
        ]}
      />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
          <SearchInput value={text} onChange={setText} placeholder="Search name, host, service, version…" className="sm:w-72" />
          <Select
            inputSize="sm"
            className="w-36"
            aria-label="Health"
            value={health}
            onChange={(e) => setHealth(e.target.value)}
            placeholder="Any health"
            options={FLEET_HEALTH.map((h) => ({ value: h, label: `${FLEET_HEALTH_LABELS[h]}${overview ? ` (${overview.health[h]})` : ''}` }))}
          />
          <Select
            inputSize="sm"
            className="w-44"
            aria-label="Configuration state"
            value={configState}
            onChange={(e) => setConfigState(e.target.value)}
            placeholder="Any config state"
            options={FLEET_CONFIG_STATES.map((s) => ({ value: s, label: `${FLEET_CONFIG_STATE_LABELS[s]}${overview ? ` (${overview.configStates[s] ?? 0})` : ''}` }))}
          />
          {(q.data?.facets.envs.length ?? 0) > 0 && (
            <Select
              inputSize="sm"
              className="w-36"
              aria-label="Environment"
              value={env}
              onChange={(e) => setEnv(e.target.value)}
              placeholder="Any env"
              options={q.data!.facets.envs.map((e) => ({ value: e, label: e }))}
            />
          )}
          {(q.data?.facets.configs.length ?? 0) > 0 && (
            <Select
              inputSize="sm"
              className="w-48"
              aria-label="Configuration"
              value={config}
              onChange={(e) => setConfig(e.target.value)}
              placeholder="Any configuration"
              options={q.data!.facets.configs.map((c) => ({ value: c.id, label: c.name }))}
            />
          )}
          {filtering && (
            <Button size="sm" variant="ghost" onClick={() => clear()}>
              Clear
            </Button>
          )}
          {q.data && <span className="tabular ml-auto text-xs text-zinc-500">{pluralize(q.data.agents.length, 'sender')}</span>}
        </div>
        <QueryState query={q}>
          {(data) =>
            data.agents.length ? (
              <Table>
                <THead>
                  <TH>Sender</TH>
                  <TH>Health</TH>
                  <TH priority={2}>Version</TH>
                  <TH>Configuration</TH>
                  <TH priority={3}>Env</TH>
                  <TH>Telemetry (1h)</TH>
                  <TH className="text-right">Last seen</TH>
                </THead>
                <tbody>
                  {data.agents.map((a) => (
                    <AgentRow key={a.id} a={a} selected={a.id === agentId} onOpen={() => setAgentId(a.id)} />
                  ))}
                </tbody>
              </Table>
            ) : filtering || kind !== 'all' ? (
              <EmptyState
                compact
                icon={<ListTree />}
                title="No senders match these filters"
                action={
                  <Button size="sm" onClick={() => clear(true)}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState
                compact
                icon={<ListTree />}
                title="The inventory is empty"
                description="Collectors appear when their OpAMP extension connects; SDK services, runners and log shippers when discovery finds their data."
                action={
                  <ButtonLink size="sm" to="/fleet/setup" variant="primary">
                    Connect a collector
                  </ButtonLink>
                }
              />
            )
          }
        </QueryState>
      </Card>
      <AgentDrawer id={agentId || null} onClose={() => setAgentId(null)} />
    </div>
  );
}

function AgentRow({ a, selected, onOpen }: { a: FleetAgent; selected: boolean; onOpen: () => void }) {
  const sub = [a.host, a.kind === 'sdk' ? a.attributes['telemetry.sdk.language'] : a.service].filter(Boolean).join(' · ');
  return (
    <TR onClick={onOpen} selected={selected}>
      <TD className="max-w-80">
        <div className="flex items-center gap-2.5">
          <KindIcon kind={a.kind} className="size-4" />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-zinc-100">{a.name}</span>
              {a.pendingRestart && <Badge tone="sky">Restarting</Badge>}
            </div>
            {sub && <div className="truncate text-xs text-zinc-500">{sub}</div>}
          </div>
        </div>
      </TD>
      <TD>
        <HealthBadge health={a.health} title={a.healthReport.lastError || undefined} />
      </TD>
      <TD priority={2}>
        <VersionCell agent={a} />
      </TD>
      <TD className="max-w-64">
        <div className="flex items-center gap-1.5">
          {a.config && (
            <span className="truncate text-xs text-zinc-300" title={`${a.config.name} v${a.config.version}`}>
              {a.config.name} <span className="text-zinc-500">v{a.config.version}</span>
            </span>
          )}
          {(a.config || a.configState !== 'unsupported') && <ConfigStateBadge state={a.configState} title={a.remoteError ?? undefined} />}
          {!a.config && a.configState === 'unsupported' && <span className="text-xs text-zinc-600">—</span>}
        </div>
      </TD>
      <TD priority={3} className="text-xs text-zinc-400">{a.env ?? <span className="text-zinc-600">—</span>}</TD>
      <TD>
        <SignalsCell agent={a} />
      </TD>
      <TD className="text-right text-xs text-zinc-400">
        <RelativeTime value={a.lastSeenAt} />
      </TD>
    </TR>
  );
}
