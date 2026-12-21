import {
  FLEET_CONFIG_KIND_AGENTS,
  FLEET_KIND_LABELS,
  FLEET_SOURCE_LABELS,
  lineDiff,
  type FleetAgent,
  type FleetAgentDetail,
  type FleetConfigKind,
} from '@shared/fleet';
import { clsx } from 'clsx';
import { CircleAlert, FileCode2, Pencil, Power, RefreshCw, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CodeBlock, CopyField, DescriptionList, QueryState, RelativeTime, Tabs } from '../../components/data';
import { Field, KeyValueEditor, SegmentedControl, Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAssignConfig, useFleetAgent, useFleetConfigs, useRemoveAgent, useResendConfig, useRestartAgent, useUpdateAgentTags } from './api';
import {
  ConfigStateBadge,
  DiffView,
  EventList,
  HealthBadge,
  HealthDot,
  KindIcon,
  RolloutStatusBadge,
  shortHash,
  SignalsCell,
  TargetStatusBadge,
  VersionCell,
} from './util';

type DrawerTab = 'details' | 'config' | 'activity';

/** Everything about one sender: description, health, configuration and history. */
export function AgentDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const q = useFleetAgent(id);
  const canEdit = useCan('responder');
  const restart = useRestartAgent();
  const remove = useRemoveAgent(onClose);
  const a = q.data?.agent;
  const canRestart = Boolean(a?.capabilities.includes('AcceptsRestartCommand') && a.connected);
  const footer =
    a && canEdit ? (
      <div className="flex w-full items-center gap-2">
        <Button
          size="sm"
          variant="danger"
          icon={<Trash2 />}
          loading={remove.isPending}
          onClick={async () => {
            const ok = await confirmDialog({
              title: `Remove ${a.name}?`,
              message: a.connected
                ? 'It is still connected, so it registers again on its next poll. Remove senders that were decommissioned.'
                : 'Its history goes with it. If it connects again it shows up as a new sender.',
              confirmLabel: 'Remove',
              danger: true,
            });
            if (ok) remove.mutate(a.id);
          }}
        >
          Remove
        </Button>
        <span className="flex-1" />
        {a.source === 'opamp' && (
          <Button
            size="sm"
            variant="secondary"
            icon={<Power />}
            disabled={!canRestart || a.pendingRestart}
            title={canRestart ? undefined : a.connected ? "This agent doesn't accept restart commands" : 'Disconnected'}
            loading={restart.isPending}
            onClick={async () => {
              const ok = await confirmDialog({ title: `Restart ${a.name}?`, message: 'Opsvorn sends the restart command on its next poll. Data in flight may be dropped.', confirmLabel: 'Restart' });
              if (ok) restart.mutate(a.id);
            }}
          >
            {a.pendingRestart ? 'Restart pending' : 'Restart'}
          </Button>
        )}
      </div>
    ) : undefined;
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="xl"
      title={
        a ? (
          <span className="flex items-center gap-2">
            <KindIcon kind={a.kind} className="size-4" />
            {a.name}
          </span>
        ) : (
          'Sender'
        )
      }
      description={a ? [FLEET_KIND_LABELS[a.kind], a.host, a.env].filter(Boolean).join(' · ') : undefined}
      footer={footer}
    >
      <QueryState query={q}>{(d) => <AgentBody key={d.agent.id} d={d} canEdit={canEdit} />}</QueryState>
    </Drawer>
  );
}

function AgentBody({ d, canEdit }: { d: FleetAgentDetail; canEdit: boolean }) {
  const a = d.agent;
  const [tab, setTab] = useState<DrawerTab>('details');
  const problem = a.healthReport.lastError || (a.configState === 'failed' && a.remoteError) || null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <HealthBadge health={a.health} />
        <ConfigStateBadge state={a.configState} title={a.remoteError ?? undefined} />
        {a.source === 'opamp' && <Badge tone={a.connected ? 'emerald' : 'slate'}>{a.connected ? 'Connected' : 'Disconnected'}</Badge>}
        {a.pendingRestart && <Badge tone="sky">Restart pending</Badge>}
        {a.pendingResend && <Badge tone="sky">Re-send pending</Badge>}
        {a.versionLag?.behind && <Badge tone="amber">{a.versionLag.label}</Badge>}
      </div>
      {problem && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span className="break-words">{problem}</span>
        </div>
      )}
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'details', label: 'Details' },
          { value: 'config', label: 'Configuration' },
          { value: 'activity', label: 'Activity', count: d.events.length || null },
        ]}
      />
      {tab === 'details' && <DetailsTab a={a} canEdit={canEdit} />}
      {tab === 'config' && <ConfigTab d={d} canEdit={canEdit} />}
      {tab === 'activity' && <ActivityTab d={d} />}
    </div>
  );
}

const humanCapability = (c: string) => c.replace(/([a-z])([A-Z])/g, '$1 $2');
/** Collector component statuses arrive as StatusOK, StatusRecoverableError and so on. */
const humanStatus = (s: string) =>
  s
    .replace(/^Status(?=[A-Z])/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(' ')
    .map((w, i) => (i === 0 || w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(' ');
const SOURCE_PHRASES: Partial<Record<FleetAgent['source'], string>> = {
  opamp: 'reports over OpAMP',
  runner: 'reports through its runner polls',
  telemetry: 'found in its telemetry',
  host: 'found in host reports',
};
const FORWARDERS = new Set<FleetAgent['kind']>(['collector', 'agent']);

function DetailsTab({ a, canEdit }: { a: FleetAgent; canEdit: boolean }) {
  const startedAt = a.healthReport.startedAt ? new Date(a.healthReport.startedAt).toISOString() : null;
  const components = Object.entries(a.healthReport.components ?? {});
  const attributes = Object.entries(a.attributes).sort(([x], [y]) => x.localeCompare(y));
  return (
    <div className="flex flex-col gap-5">
      <DescriptionList
        items={[
          ['Kind', `${FLEET_KIND_LABELS[a.kind]} · ${SOURCE_PHRASES[a.source] ?? `reported via ${FLEET_SOURCE_LABELS[a.source] ?? a.source}`}`],
          ['Version', <VersionCell key="v" agent={a} />],
          a.targetVersion && ['Upgrade target', <span key="t" className="font-mono text-xs">{a.targetVersion}</span>],
          a.host && ['Host', a.host],
          (a.os || a.arch) && ['Platform', [a.os, a.arch].filter(Boolean).join(' / ')],
          a.env && ['Environment', a.env],
          a.service && ['Service', a.service],
          a.instanceUid && ['Instance UID', <CopyField key="uid" value={a.instanceUid} />],
          ['Telemetry this hour', <SignalsCell key="s" agent={a} />],
          (a.lastDataAt || !FORWARDERS.has(a.kind)) && ['Last data', <RelativeTime key="d" value={a.lastDataAt} fallback="Never" />],
          startedAt && ['Process started', <RelativeTime key="st" value={startedAt} />],
          ['Last seen', <RelativeTime key="ls" value={a.lastSeenAt} />],
          ['First seen', <RelativeTime key="fs" value={a.firstSeenAt} />],
        ]}
      />
      {components.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Components</h3>
          <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
            {components.map(([name, c]) => (
              <li key={name} className="flex items-start gap-2.5 px-3 py-2">
                <HealthDot health={c.healthy ? 'healthy' : 'unhealthy'} className="mt-1.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-mono text-xs text-zinc-200">{name}</span>
                    {c.status && <span className="text-[11px] text-zinc-500">{humanStatus(c.status)}</span>}
                  </div>
                  {c.lastError && <p className="mt-0.5 text-xs break-words text-rose-300">{c.lastError}</p>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <TagsSection a={a} canEdit={canEdit} />
      {attributes.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Reported attributes</h3>
          <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 font-mono text-[11px]">
            {attributes.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="truncate text-zinc-500" title={k}>
                  {k}
                </dt>
                <dd className="truncate text-zinc-300" title={v}>
                  {v}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {a.capabilities.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Capabilities</h3>
          <div className="flex flex-wrap gap-1">
            {a.capabilities.map((c) => (
              <Badge key={c} tone="neutral">
                {humanCapability(c)}
              </Badge>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function TagsSection({ a, canEdit }: { a: FleetAgent; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const [tags, setTags] = useState(a.tags);
  const save = useUpdateAgentTags();
  const entries = Object.entries(a.tags);
  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Tags</h3>
        {canEdit && !editing && (
          <Button
            size="xs"
            variant="ghost"
            icon={<Pencil />}
            onClick={() => {
              setTags(a.tags);
              setEditing(true);
            }}
          >
            Edit
          </Button>
        )}
      </div>
      {editing ? (
        <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-3">
          <KeyValueEditor value={tags} onChange={setTags} keyPlaceholder="role" valuePlaceholder="gateway" addLabel="Add a tag" />
          <p className="text-[11px] text-zinc-500">Selectors match tags and reported attributes. Tags set here stay when the agent reports again.</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate({ id: a.id, tags }, { onSuccess: () => setEditing(false) })}>
              Save tags
            </Button>
          </div>
        </div>
      ) : entries.length ? (
        <div className="flex flex-wrap gap-1">
          {entries.map(([k, v]) => (
            <Badge key={k} tone="accent">
              {k}={v}
            </Badge>
          ))}
        </div>
      ) : (
        <p className="text-xs text-zinc-500">No tags. Tags let selectors pick this sender out, e.g. role=gateway.</p>
      )}
    </section>
  );
}

function ConfigTab({ d, canEdit }: { d: FleetAgentDetail; canEdit: boolean }) {
  const a = d.agent;
  const configurable = a.capabilities.includes('AcceptsRemoteConfig');
  const kinds = (Object.entries(FLEET_CONFIG_KIND_AGENTS) as Array<[FleetConfigKind, string[]]>).filter(([, ks]) => ks.includes(a.kind)).map(([k]) => k);
  const effective = d.effectiveConfig;
  const desired = d.desiredConfig;
  const [view, setView] = useState<'diff' | 'effective' | 'desired'>(effective && desired ? 'diff' : desired ? 'desired' : 'effective');
  const diff = useMemo(() => (effective !== null && desired !== null ? lineDiff(effective, desired) : []), [effective, desired]);
  return (
    <div className="flex flex-col gap-5">
      {configurable && kinds.length > 0 ? (
        <AssignForm key={`${a.config?.id ?? ''}:${a.config?.version ?? ''}`} a={a} kinds={kinds} canEdit={canEdit} />
      ) : (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5 text-xs text-zinc-400">
          {a.kind === 'shipper'
            ? 'Log shippers are configured on their hosts; Opsvorn tracks their version and the data they send.'
            : a.source === 'opamp'
              ? "This agent doesn't accept remote configuration. Enable it in its OpAMP extension (capabilities: accepts_remote_config)."
              : 'Opsvorn learned about this sender from its telemetry. It can be configured once it polls Opsvorn for settings.'}
        </p>
      )}
      <DescriptionList
        items={[
          ['State', <ConfigStateBadge key="s" state={a.configState} />],
          a.config && [
            'Assigned',
            <Link key="c" to={`/fleet/configs/${a.config.id}`} className="text-accent-300 hover:text-accent-200">
              {a.config.name} v{a.config.version}
            </Link>,
          ],
          a.desiredHash && ['Desired hash', <span key="dh" className="font-mono text-xs">{shortHash(a.desiredHash)}</span>],
          a.effectiveConfigHash && [
            'Running hash',
            <span key="eh" className={clsx('font-mono text-xs', a.desiredHash && a.effectiveConfigHash !== a.desiredHash && 'text-amber-300')}>
              {shortHash(a.effectiveConfigHash)}
            </span>,
          ],
          a.remoteError && ['Last error', <span key="re" className="text-xs break-words text-rose-300">{a.remoteError}</span>],
        ]}
      />
      {(effective !== null || desired !== null) && (
        <section className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Running configuration</h3>
            <SegmentedControl
              size="sm"
              className="ml-auto"
              value={view}
              onChange={setView}
              options={[
                ...(effective !== null && desired !== null ? [{ value: 'diff' as const, label: 'Running → desired' }] : []),
                ...(effective !== null ? [{ value: 'effective' as const, label: 'Running' }] : []),
                ...(desired !== null ? [{ value: 'desired' as const, label: 'Desired' }] : []),
              ]}
            />
          </div>
          {view === 'diff' && effective !== null && desired !== null ? (
            <DiffView lines={diff} empty="The agent runs exactly what Opsvorn wants it to run." />
          ) : view === 'desired' && desired !== null ? (
            <CodeBlock code={desired} />
          ) : effective !== null ? (
            <CodeBlock code={effective} />
          ) : null}
          <p className="text-[11px] text-zinc-500">
            {effective !== null ? 'Running is the effective configuration the agent last reported. ' : 'The agent has not reported its effective configuration. '}
            {desired !== null ? 'Desired is the assigned version rendered for this agent.' : ''}
          </p>
        </section>
      )}
    </div>
  );
}

function AssignForm({ a, kinds, canEdit }: { a: FleetAgent; kinds: FleetConfigKind[]; canEdit: boolean }) {
  const configs = (useFleetConfigs().data ?? []).filter((c) => kinds.includes(c.kind));
  const [configId, setConfigId] = useState(a.config?.id ?? '');
  const [version, setVersion] = useState(a.config ? String(a.config.version) : '');
  const assign = useAssignConfig();
  const resend = useResendConfig();
  const chosen = configs.find((c) => c.id === configId);
  const changed = configId !== (a.config?.id ?? '') || (configId && version !== String(a.config?.version ?? ''));
  // A drifted agent already has this version; sending it again puts the hand edits right.
  const canResend = !changed && !!a.config && a.configState === 'drifted' && a.source === 'opamp';
  const versions = chosen ? Array.from({ length: chosen.currentVersion }, (_, i) => chosen.currentVersion - i) : [];
  return (
    <div className="rounded-lg border border-zinc-800 p-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px_auto] sm:items-end">
        <Field label="Configuration" hint={a.config ? undefined : 'Not managed by Opsvorn; it keeps its local configuration.'}>
          <Select
            inputSize="sm"
            value={configId}
            disabled={!canEdit}
            onChange={(e) => {
              setConfigId(e.target.value);
              const c = configs.find((x) => x.id === e.target.value);
              setVersion(c ? String(c.deployedVersion ?? c.currentVersion) : '');
            }}
            placeholder="Not managed"
            options={configs.map((c) => ({ value: c.id, label: c.name }))}
          />
        </Field>
        <Field label="Version">
          <Select
            inputSize="sm"
            value={version}
            disabled={!canEdit || !chosen}
            onChange={(e) => setVersion(e.target.value)}
            options={versions.map((v) => ({ value: String(v), label: `v${v}${v === chosen?.deployedVersion ? ' · deployed' : v === chosen?.currentVersion ? ' · latest' : ''}` }))}
          />
        </Field>
        {canEdit && canResend ? (
          <Button size="sm" variant="primary" icon={<RefreshCw />} disabled={a.pendingResend} loading={resend.isPending} onClick={() => resend.mutate(a.id)}>
            {a.pendingResend ? 'Re-send pending' : `Re-send v${a.config!.version}`}
          </Button>
        ) : canEdit && (
          <Button
            size="sm"
            variant="primary"
            icon={<FileCode2 />}
            disabled={!changed}
            loading={assign.isPending}
            onClick={async () => {
              if (!configId) {
                const ok = await confirmDialog({
                  title: `Stop managing ${a.name}?`,
                  message: 'Opsvorn sends an empty remote configuration; the agent falls back to its local configuration file.',
                  confirmLabel: 'Stop managing',
                });
                if (!ok) return;
              }
              assign.mutate({ agentId: a.id, configId: configId || null, version: configId && version ? Number(version) : undefined });
            }}
          >
            {configId ? 'Assign' : 'Unassign'}
          </Button>
        )}
      </div>
      <p className="mt-2 text-[11px] text-zinc-500">
        {canResend
          ? `${a.name} runs a configuration that differs from the v${a.config!.version} it applied. Re-sending v${a.config!.version} puts it back; if it still differs afterwards, the changes come from the host.`
          : 'Assigning applies to this agent only and right away. Use a rollout to change many agents in stages with automatic rollback.'}
      </p>
    </div>
  );
}

function ActivityTab({ d }: { d: FleetAgentDetail }) {
  return (
    <div className="flex flex-col gap-5">
      {d.rollouts.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Rollouts</h3>
          <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
            {d.rollouts.map((r) => (
              <li key={r.id}>
                <Link to={`/fleet/rollouts/${r.id}`} className="flex flex-wrap items-center gap-2 px-3 py-2 hover:bg-zinc-800/40">
                  <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{r.name}</span>
                  <span className="text-[11px] text-zinc-500">batch {r.batch + 1}</span>
                  <TargetStatusBadge status={r.targetStatus} />
                  <RolloutStatusBadge status={r.status} />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h3 className="mb-3 text-xs font-semibold tracking-wide text-zinc-400 uppercase">Events</h3>
        <EventList events={d.events} />
      </section>
    </div>
  );
}

