import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  DEFAULT_ROLLOUT_STRATEGY,
  FLEET_CONFIG_KIND_AGENTS,
  FLEET_ROLLOUT_STATUS_LABELS,
  type FleetRollout,
  type FleetRolloutStrategy,
  type FleetSelector,
} from '@shared/fleet';
import { clsx } from 'clsx';
import { CircleAlert, LoaderCircle, Rocket } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { KEY, planRollout, useCreateRollout, useFleetConfigs, useFleetRollouts, type RolloutInput } from './api';
import { cleanSelector, FleetHeader, formatSeconds, HealthDot, RolloutProgress, RolloutStatusBadge, SelectorEditor, SelectorSummary, useParam, useSetParams } from './util';

const STATUS_FILTERS = ['all', 'active', 'completed', 'rolled_back'] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

export const strategyText = (s: FleetRolloutStrategy) =>
  [
    s.canary > 0 && s.batches > 1 ? `canary ${s.canary}${s.canaryUnit === 'percent' ? '%' : ''}` : null,
    `${s.batches} batch${s.batches === 1 ? '' : 'es'}`,
    `${formatSeconds(s.waitSeconds)} health wait`,
    s.autoRollback ? 'auto\u2011rollback' : null,
  ]
    .filter(Boolean)
    .join(' · ');

export default function RolloutsPage() {
  useDocumentTitle('Fleet rollouts');
  const canEdit = useCan('responder');
  const [status, setStatus] = useParam('status', 'all');
  const [isNew, setNew] = useParam('new');
  const setParams = useSetParams();
  const filter = (STATUS_FILTERS as readonly string[]).includes(status) ? (status as StatusFilter) : 'all';
  const q = useFleetRollouts(filter === 'all' ? {} : { status: filter });
  const navigate = useNavigate();
  return (
    <div>
      <FleetHeader
        tab="rollouts"
        actions={
          canEdit && (
            <Button size="sm" variant="primary" icon={<Rocket />} onClick={() => setNew('1')}>
              New rollout
            </Button>
          )
        }
      />
      <SegmentedControl
        className="mb-4"
        value={filter}
        onChange={(v) => setStatus(v)}
        options={STATUS_FILTERS.map((s) => ({ value: s, label: s === 'all' ? 'All' : s === 'active' ? 'In progress' : FLEET_ROLLOUT_STATUS_LABELS[s] }))}
      />
      <QueryState query={q}>
        {(rollouts) =>
          rollouts.length ? (
            <Card>
              <Table>
                <THead>
                  <TH>Rollout</TH>
                  <TH>Status</TH>
                  <TH>Progress</TH>
                  <TH>Strategy</TH>
                  <TH className="text-right">Started</TH>
                </THead>
                <tbody>
                  {rollouts.map((r) => (
                    <RolloutRow key={r.id} r={r} onOpen={() => navigate(`/fleet/rollouts/${r.id}`)} />
                  ))}
                </tbody>
              </Table>
            </Card>
          ) : (
            <EmptyState
              icon={<Rocket />}
              title={filter === 'all' ? 'No rollouts yet' : 'No rollouts here'}
              description="A rollout ships one configuration version to its agents in batches: a canary first, then the rest, pausing and rolling back by itself when agents reject it or go quiet."
              action={
                canEdit &&
                filter === 'all' && (
                  <Button variant="primary" icon={<Rocket />} onClick={() => setNew('1')}>
                    New rollout
                  </Button>
                )
              }
            />
          )
        }
      </QueryState>
      {isNew && canEdit && <NewRolloutModal onClose={() => setParams({ new: null, config: null })} />}
    </div>
  );
}

function RolloutRow({ r, onOpen }: { r: FleetRollout; onOpen: () => void }) {
  return (
    <TR onClick={onOpen}>
      <TD className="max-w-96">
        <div className="truncate font-medium text-zinc-100">{r.name}</div>
        <div className="mt-0.5 truncate text-xs text-zinc-500">
          {r.config.name} {r.fromVersion ? `v${r.fromVersion} → ` : ''}v{r.config.version}
          {Object.keys(r.selector).length > 0 && (
            <>
              {' · '}
              <SelectorSummary selector={r.selector} className="text-zinc-500" />
            </>
          )}
        </div>
      </TD>
      <TD className="max-w-72">
        <RolloutStatusBadge status={r.status} />
        {r.pausedReason && r.status === 'paused' && <div className="mt-1 line-clamp-2 text-[11px] text-amber-300/90">{r.pausedReason}</div>}
      </TD>
      <TD className="w-64">
        <RolloutProgress rollout={r} />
      </TD>
      <TD className="text-xs text-zinc-400">{strategyText(r.strategy)}</TD>
      <TD className="text-right text-xs text-zinc-400">
        <RelativeTime value={r.createdAt} />
      </TD>
    </TR>
  );
}

// ---------------------------------------------------------------------------------- new rollout

/** Picks a configuration version, narrows the agents, sets the strategy and shows the plan before it starts. */
export function NewRolloutModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const configs = useFleetConfigs().data ?? [];
  const [configParam] = useParam('config');
  const [configId, setConfigId] = useState(configParam);
  const config = configs.find((c) => c.id === configId) ?? (configId ? undefined : configs[0]);
  const [version, setVersion] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [narrow, setNarrow] = useState(false);
  const [selector, setSelector] = useState<FleetSelector>({});
  const [strategy, setStrategy] = useState<FleetRolloutStrategy>(DEFAULT_ROLLOUT_STRATEGY);
  const setS = <K extends keyof FleetRolloutStrategy>(k: K, v: FleetRolloutStrategy[K]) => setStrategy((s) => ({ ...s, [k]: v }));
  const chosenVersion = version ?? config?.currentVersion ?? null;
  const input: RolloutInput | null = config
    ? { configId: config.id, version: chosenVersion ?? undefined, name: name.trim() || undefined, selector: narrow ? cleanSelector(selector) : undefined, strategy }
    : null;
  const key = useDebounced(JSON.stringify(input), 300);
  const plan = useQuery({
    queryKey: [KEY, 'plan', key],
    queryFn: () => planRollout(JSON.parse(key) as RolloutInput),
    enabled: Boolean(input) && key !== 'null',
    placeholderData: keepPreviousData,
  });
  const create = useCreateRollout((d) => navigate(`/fleet/rollouts/${d.rollout.id}`));
  const p = plan.data;
  const stale = key !== JSON.stringify(input) || plan.isFetching;
  const blocked = !p || !p.valid || Boolean(p.blockedBy) || p.total === 0;
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Rocket />}
      title="New rollout"
      description="Ship a configuration version in stages. Every batch waits for the agents to apply it and stay healthy before the next one starts."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Rocket />} disabled={blocked || stale} loading={create.isPending} onClick={() => input && create.mutate(input)}>
            {p && p.total ? `Start rollout to ${p.total} agent${p.total === 1 ? '' : 's'}` : 'Start rollout'}
          </Button>
        </>
      }
    >
      {configs.length === 0 ? (
        <EmptyState
          compact
          title="No configurations yet"
          description="Create a configuration first; a rollout ships one of its versions."
          action={
            <ButtonLink size="sm" variant="primary" to="/fleet/configs">
              Configurations
            </ButtonLink>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-4">
            <FormGrid>
              <Field label="Configuration" required>
                <Select
                  value={config?.id ?? ''}
                  onChange={(e) => {
                    setConfigId(e.target.value);
                    setVersion(null);
                  }}
                  options={configs.map((c) => ({ value: c.id, label: c.name }))}
                />
              </Field>
              <Field label="Version">
                <Select
                  value={chosenVersion ? String(chosenVersion) : ''}
                  onChange={(e) => setVersion(Number(e.target.value))}
                  options={
                    config
                      ? Array.from({ length: config.currentVersion }, (_, i) => config.currentVersion - i).map((v) => ({
                          value: String(v),
                          label: `v${v}${v === config.currentVersion ? ' · latest' : ''}${v === config.deployedVersion ? ' · deployed' : ''}`,
                        }))
                      : []
                  }
                />
              </Field>
            </FormGrid>
            <Field label="Name" hint="Defaults to the configuration and version">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={config ? `${config.name} v${chosenVersion}` : 'Rollout name'} />
            </Field>
            <div className="rounded-lg border border-zinc-800 p-3">
              <Toggle
                checked={narrow}
                onChange={setNarrow}
                label="Only some of its agents"
                description={config ? <>The configuration applies to: <SelectorSummary selector={config.selector} /></> : undefined}
              />
              {narrow && config && (
                <div className="mt-4">
                  <SelectorEditor value={selector} onChange={setSelector} kinds={FLEET_CONFIG_KIND_AGENTS[config.kind]} />
                </div>
              )}
            </div>
            <div className="flex flex-col gap-4 rounded-lg border border-zinc-800 p-3">
              <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Strategy</h3>
              <FormGrid>
                <Field label="Canary" hint="The first batch; 0 for none">
                  <div className="flex items-center gap-2">
                    <NumberInput value={strategy.canary} onChange={(n) => setS('canary', n ?? 0)} min={0} max={strategy.canaryUnit === 'percent' ? 100 : 100_000} className="w-24" />
                    <SegmentedControl
                      size="sm"
                      value={strategy.canaryUnit}
                      onChange={(v) => setS('canaryUnit', v)}
                      options={[
                        { value: 'agents', label: 'agents' },
                        { value: 'percent', label: '%' },
                      ]}
                    />
                  </div>
                </Field>
                <Field label="Batches" hint="The canary included">
                  <NumberInput value={strategy.batches} onChange={(n) => setS('batches', Math.max(1, n ?? 1))} min={1} max={100} />
                </Field>
                <Field label="Health wait" hint="After a batch applied it">
                  <NumberInput value={strategy.waitSeconds} onChange={(n) => setS('waitSeconds', n ?? 0)} min={0} max={86_400} suffix="s" />
                </Field>
                <Field label="Apply timeout" hint="Then the agent counts as failed">
                  <NumberInput value={strategy.applyTimeoutSeconds} onChange={(n) => setS('applyTimeoutSeconds', Math.max(10, n ?? 10))} min={10} max={86_400} suffix="s" />
                </Field>
                <Field label="Failures tolerated" hint="Before the rollout pauses">
                  <NumberInput value={strategy.maxFailures} onChange={(n) => setS('maxFailures', n ?? 0)} min={0} max={100_000} />
                </Field>
              </FormGrid>
              <Toggle checked={strategy.autoRollback} onChange={(v) => setS('autoRollback', v)} label="Roll failed agents back" description="Put an agent that rejects the version or turns unhealthy back on its previous configuration." />
              <Toggle checked={strategy.requireData} onChange={(v) => setS('requireData', v)} label="Require data to keep flowing" description="An agent that sent telemetry before the change has to keep sending it through the health wait." />
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Plan</h3>
              {stale && <LoaderCircle className="size-3.5 animate-spin text-zinc-500" />}
            </div>
            {plan.error ? (
              <p className="text-xs text-rose-300">{plan.error instanceof Error ? plan.error.message : 'Could not plan the rollout'}</p>
            ) : !p ? (
              <p className="text-xs text-zinc-500">Pick a configuration.</p>
            ) : (
              <div className={clsx('flex flex-col gap-3 transition-opacity', stale && 'opacity-60')}>
                {p.blockedBy && (
                  <Callout>
                    <Link to={`/fleet/rollouts/${p.blockedBy.id}`} className="underline">
                      {p.blockedBy.name}
                    </Link>{' '}
                    is still {FLEET_ROLLOUT_STATUS_LABELS[p.blockedBy.status].toLowerCase()}. One rollout per configuration at a time.
                  </Callout>
                )}
                {!p.valid && <Callout>v{p.version} has errors. Fix them in the editor before rolling it out.</Callout>}
                {p.total === 0 && !p.blockedBy && p.valid && <Callout>No agent can take this version right now.</Callout>}
                {p.batches.map((b) => (
                  <div key={b.index} className="rounded-lg border border-zinc-800">
                    <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5 text-xs">
                      <span className="font-medium text-zinc-200">Batch {b.index + 1}</span>
                      {b.index === 0 && p.batches.length > 1 && p.strategy.canary > 0 && <span className="text-accent-300">canary</span>}
                      <span className="ml-auto text-zinc-500">
                        {b.agents.length} agent{b.agents.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <ul className="flex flex-wrap gap-1.5 px-3 py-2">
                      {b.agents.slice(0, 24).map((a) => (
                        <li key={a.id} className="inline-flex items-center gap-1.5 rounded bg-zinc-800/60 px-1.5 py-0.5 text-[11px] text-zinc-300">
                          <HealthDot health={a.health} className="size-1.5" />
                          {a.name}
                        </li>
                      ))}
                      {b.agents.length > 24 && <li className="text-[11px] text-zinc-500">+{b.agents.length - 24} more</li>}
                    </ul>
                  </div>
                ))}
                {p.excluded.length > 0 && (
                  <details className="rounded-lg border border-zinc-800 px-3 py-2 text-xs">
                    <summary className="cursor-pointer text-zinc-400">
                      {p.excluded.length} matching agent{p.excluded.length === 1 ? '' : 's'} left out
                    </summary>
                    <ul className="mt-2 flex flex-col gap-1">
                      {p.excluded.map((e) => (
                        <li key={e.id} className="flex gap-2">
                          <span className="shrink-0 text-zinc-300">{e.name}</span>
                          <span className="text-zinc-500">{e.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function Callout({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
      <CircleAlert className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
