import { FLEET_KINDS, FLEET_RULE_THRESHOLDS, FLEET_RULE_TYPE_LABELS, FLEET_RULE_TYPES, type FleetAlertRule, type FleetRuleType, type FleetSelector } from '@shared/fleet';
import { clsx } from 'clsx';
import { BellRing, ChevronDown, ChevronRight, Ellipsis, Megaphone, Pencil, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, RelativeTime } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { useDeleteRule, useFleetRules, useSaveRule, useToggleRule, type RuleInput } from './api';
import { cleanSelector, FleetHeader, SelectorEditor, SelectorSummary } from './util';

const SEVERITIES: Array<{ value: FleetAlertRule['severity']; label: string; tone: BadgeTone }> = [
  { value: 'critical', label: 'Critical', tone: 'rose' },
  { value: 'high', label: 'High', tone: 'orange' },
  { value: 'warning', label: 'Warning', tone: 'amber' },
  { value: 'info', label: 'Info', tone: 'sky' },
];
const severityTone = (s: FleetAlertRule['severity']) => SEVERITIES.find((x) => x.value === s)?.tone ?? 'neutral';

const RULE_HINTS: Record<FleetRuleType, string> = {
  unhealthy: 'An agent reports itself unhealthy, or a component in its pipeline does.',
  silent: 'An agent stops checking in or stops sending telemetry.',
  version_drift: 'An agent runs a version behind the upgrade target for its kind.',
  config_drift: 'An agent runs a configuration other than the one Opsvorn assigned it.',
  config_failed: 'An agent rejects the configuration Opsvorn sent it.',
};

export const ruleCondition = (r: Pick<FleetAlertRule, 'type' | 'threshold'>) => {
  const t = FLEET_RULE_THRESHOLDS[r.type];
  if (r.type === 'config_failed' && r.threshold === 0) return 'Rejects a configuration';
  if (r.type === 'version_drift') return `${t.label} ${r.threshold} ${r.threshold === 1 ? 'minor version' : t.unit}`;
  return `${t.label} ${r.threshold} ${r.threshold === 1 ? t.unit.replace(/s$/, '') : t.unit}`;
};

export default function RulesPage() {
  useDocumentTitle('Fleet alert rules');
  const canEdit = useCan('responder');
  const q = useFleetRules();
  const [editing, setEditing] = useState<FleetAlertRule | 'new' | null>(null);
  return (
    <div>
      <FleetHeader
        tab="rules"
        actions={
          canEdit && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New rule
            </Button>
          )
        }
      />
      <QueryState query={q}>
        {(rules) =>
          rules.length ? (
            <div className="flex flex-col gap-3">
              {rules.map((r) => (
                <RuleCard key={r.id} rule={r} canEdit={canEdit} onEdit={() => setEditing(r)} />
              ))}
            </div>
          ) : (
            <EmptyState
              icon={<ShieldAlert />}
              title="No fleet alert rules"
              description="Page the on-call or post to a channel when collectors, runners or SDKs go unhealthy or silent, fall behind the upgrade target, drift from their configuration or reject a new one."
              action={
                canEdit && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                    New rule
                  </Button>
                )
              }
            />
          )
        }
      </QueryState>
      {editing && <RuleModal rule={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RuleCard({ rule: r, canEdit, onEdit }: { rule: FleetAlertRule; canEdit: boolean; onEdit: () => void }) {
  const toggle = useToggleRule();
  const del = useDeleteRule();
  const services = useServices().data ?? [];
  const channels = useChannels().data ?? [];
  const [open, setOpen] = useState(false);
  const fired = r.violations.filter((v) => v.fired).length;
  const service = services.find((s) => s.id === r.serviceId);
  const channelNames = r.channelIds.map((id) => channels.find((c) => c.id === id)?.name).filter(Boolean);
  const remove = async () => {
    if (await confirmDialog({ title: `Delete ${r.name}?`, message: 'Alerts it already raised stay open; it stops watching the fleet.', confirmLabel: 'Delete rule', danger: true })) del.mutate(r.id);
  };
  return (
    <Card className={clsx('px-4 py-3', !r.enabled && 'opacity-70')}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-zinc-100">{r.name}</span>
            <Badge tone="neutral">{FLEET_RULE_TYPE_LABELS[r.type]}</Badge>
            <Badge tone={severityTone(r.severity)}>{SEVERITIES.find((s) => s.value === r.severity)?.label}</Badge>
            {!r.enabled && <Badge tone="slate">Off</Badge>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
            <span>{ruleCondition(r)}</span>
            <span>
              on <SelectorSummary selector={r.selector} />
            </span>
            <span className="inline-flex items-center gap-1.5">
              {r.action === 'page' ? <BellRing className="size-3.5 text-rose-300" /> : <Megaphone className="size-3.5 text-sky-300" />}
              {r.action === 'page' ? (
                <>
                  Pages{' '}
                  {service ? (
                    <Link to={`/services/${service.id}`} className="text-zinc-200 hover:underline">
                      {service.name}
                    </Link>
                  ) : (
                    'a service'
                  )}
                </>
              ) : (
                'Notifies'
              )}
              {channelNames.length > 0 && <span className="text-zinc-500">{r.action === 'page' ? ' and posts to ' : ' '}{channelNames.join(', ')}</span>}
              {r.action === 'notify' && !channelNames.length && <span className="text-zinc-500"> nobody yet (no channel)</span>}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          disabled={!r.violations.length}
          className={clsx(
            'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs tabular transition-colors',
            r.violations.length ? 'text-rose-200 hover:bg-rose-500/10' : 'text-emerald-300/80',
          )}
        >
          {r.violations.length ? (
            <>
              {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              {r.violations.length} agent{r.violations.length === 1 ? '' : 's'} {fired ? `· ${fired} alerting` : 'pending'}
            </>
          ) : (
            'All clear'
          )}
        </button>
        {canEdit && (
          <div className="flex shrink-0 items-center gap-1">
            <Toggle size="sm" checked={r.enabled} onChange={(enabled) => toggle.mutate({ id: r.id, enabled })} />
            <Menu
              trigger={({ toggle: t }) => (
                <IconButton label={`Actions for ${r.name}`} size="sm" onClick={t}>
                  <Ellipsis />
                </IconButton>
              )}
              items={[
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove() },
              ]}
            />
          </div>
        )}
      </div>
      {open && r.violations.length > 0 && (
        <ul className="mt-3 flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
          {r.violations.map((v) => (
            <li key={v.agentId} className="flex items-center gap-3 px-3 py-2 text-xs">
              <span className={clsx('size-1.5 shrink-0 rounded-full', v.fired ? 'bg-rose-400' : 'bg-amber-400')} />
              <Link to={`/fleet/inventory?agent=${v.agentId}`} className="shrink-0 font-medium text-zinc-200 hover:underline">
                {v.name}
              </Link>
              <span className="min-w-0 flex-1 truncate text-zinc-400" title={v.message}>
                {v.message}
              </span>
              <span className="shrink-0 text-zinc-500">
                {v.fired ? 'alerting' : 'pending'} · since <RelativeTime value={v.since} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** `preset` fills in a new rule. */
export function RuleModal({ rule, preset, onClose }: { rule: FleetAlertRule | null; preset?: Partial<RuleInput>; onClose: () => void }) {
  const services = useServices().data ?? [];
  const channels = useChannels().data ?? [];
  const [name, setName] = useState(rule?.name ?? preset?.name ?? '');
  const [type, setType] = useState<FleetRuleType>(rule?.type ?? preset?.type ?? 'silent');
  const [threshold, setThreshold] = useState<number | null>(rule?.threshold ?? preset?.threshold ?? FLEET_RULE_THRESHOLDS.silent.default);
  const [selector, setSelector] = useState<FleetSelector>(rule?.selector ?? preset?.selector ?? {});
  const [action, setAction] = useState<'page' | 'notify'>(rule?.action ?? 'page');
  const [serviceId, setServiceId] = useState(rule?.serviceId ?? '');
  const [channelIds, setChannelIds] = useState<string[]>(rule?.channelIds ?? []);
  const [severity, setSeverity] = useState<FleetAlertRule['severity']>(rule?.severity ?? 'high');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const save = useSaveRule(() => onClose());
  const t = FLEET_RULE_THRESHOLDS[type];
  const pickType = (v: FleetRuleType) => {
    setType(v);
    if (!rule) setThreshold(FLEET_RULE_THRESHOLDS[v].default);
  };
  const body: RuleInput = {
    name: name.trim() || `${FLEET_RULE_TYPE_LABELS[type]} agents`,
    type,
    threshold: threshold ?? t.default,
    selector: cleanSelector(selector),
    action,
    serviceId: action === 'page' ? serviceId || null : null,
    channelIds,
    severity,
    enabled,
  };
  const missing = action === 'page' ? (serviceId ? null : 'Choose the service to page') : channelIds.length ? null : 'Choose at least one channel to notify';
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<ShieldAlert />}
      title={rule ? `Edit ${rule.name}` : 'New fleet alert rule'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(missing)} title={missing ?? undefined} loading={save.isPending} onClick={() => save.mutate({ id: rule?.id, body })}>
            {rule ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="When">
          <Select value={type} onChange={(e) => pickType(e.target.value as FleetRuleType)} options={FLEET_RULE_TYPES.map((v) => ({ value: v, label: FLEET_RULE_TYPE_LABELS[v] }))} />
          <p className="mt-1.5 text-xs text-zinc-500">{RULE_HINTS[type]}</p>
        </Field>
        <FormGrid>
          <Field label={t.label}>
            <NumberInput value={threshold} onChange={setThreshold} min={0} max={100_000} suffix={t.unit} />
          </Field>
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${FLEET_RULE_TYPE_LABELS[type]} agents`} />
          </Field>
        </FormGrid>
        <Field label="Agents" hint="Leave empty to watch the whole fleet">
          <SelectorEditor value={selector} onChange={setSelector} kinds={FLEET_KINDS} />
        </Field>
        <Field label="Then">
          <SegmentedControl
            value={action}
            onChange={setAction}
            options={[
              { value: 'page', label: 'Page a service', icon: <BellRing /> },
              { value: 'notify', label: 'Notify channels', icon: <Megaphone /> },
            ]}
          />
        </Field>
        <FormGrid>
          {action === 'page' && (
            <Field label="Service" required hint="The alert escalates with its policy">
              <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Choose a service" options={services.map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
          )}
          <Field label="Severity">
            <Select value={severity} onChange={(e) => setSeverity(e.target.value as FleetAlertRule['severity'])} options={SEVERITIES.map(({ value, label }) => ({ value, label }))} />
          </Field>
        </FormGrid>
        <Field label={action === 'page' ? 'Also post to' : 'Channels'} required={action === 'notify'}>
          <MultiSelect value={channelIds} onChange={setChannelIds} placeholder="Choose channels" emptyText="No channels yet" options={channels.map((c) => ({ value: c.id, label: c.name, hint: c.type }))} />
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="On" description="Rules that are off keep their settings but raise nothing." />
      </div>
    </Modal>
  );
}
