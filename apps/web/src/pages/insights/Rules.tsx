import { clsx } from 'clsx';
import { BellRing, Pencil, Plus, Settings2, SlidersHorizontal, Trash2, VolumeX, Wand2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import {
  DEFAULT_INSIGHT_SETTINGS,
  INSIGHT_KINDS,
  INSIGHT_SEVERITIES,
  type InsightKind,
  type InsightRule,
  type InsightRuleInput,
  type InsightSettings,
  type InsightSeverity,
} from '@shared/insights';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { SEVERITY_META } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { useApmServices } from '../apm/api';
import { useParam } from '../apm/util';
import { insightsApi, useCreateMute, useDeleteMute, useInsightMutes, useInsightRules, useInsightSettings } from './api';
import { KindIcon, kindLabel } from './parts';

type Tab = 'rules' | 'mutes' | 'settings';
const HOUR = 3_600_000;

export default function InsightRules() {
  useDocumentTitle('Insight rules');
  const [tabParam, setTab] = useParam('tab', 'rules');
  const tab = (['rules', 'mutes', 'settings'] as string[]).includes(tabParam) ? (tabParam as Tab) : 'rules';
  const rules = useInsightRules();
  const mutes = useInsightMutes();
  return (
    <>
      <PageHeader
        back={{ to: '/insights', label: 'Insights' }}
        icon={<SlidersHorizontal />}
        title="Insight rules"
        description="Choose which insights page the on-call team, silence known noise, and tune how long insights are kept."
      />
      <Tabs<Tab>
        className="mb-4"
        value={tab}
        onChange={(v) => setTab(v)}
        tabs={[
          { value: 'rules', label: 'Paging rules', icon: <BellRing />, count: rules.data?.length },
          { value: 'mutes', label: 'Mutes', icon: <VolumeX />, count: mutes.data?.length },
          { value: 'settings', label: 'Settings', icon: <Settings2 /> },
        ]}
      />
      {tab === 'rules' && <RulesTab />}
      {tab === 'mutes' && <MutesTab />}
      {tab === 'settings' && <SettingsTab />}
    </>
  );
}

// ------------------------------------------------------------------------------------------ rules

const kindOptions = INSIGHT_KINDS.map((k) => ({ value: k, label: kindLabel(k), icon: <KindIcon kind={k} className="size-3.5 text-zinc-500" /> }));

function KindsCell({ kinds }: { kinds: InsightKind[] }) {
  if (!kinds.length) return <span className="text-zinc-400">All types</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {kinds.map((k) => (
        <Badge key={k} tone="neutral" icon={<KindIcon kind={k} />}>
          {kindLabel(k)}
        </Badge>
      ))}
    </span>
  );
}

function ScopeCell({ service, env }: { service: string; env: string | null }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className={clsx('font-mono text-xs', service === '*' ? 'text-zinc-400' : 'text-zinc-200')}>{service === '*' ? 'every service' : service}</span>
      {env && <span className="font-mono text-[11px] text-zinc-500">env:{env}</span>}
    </span>
  );
}

function RulesTab() {
  const rules = useInsightRules();
  const isAdmin = useCan('admin');
  const [editing, setEditing] = useState<InsightRule | 'new' | null>(null);
  const createDefault = useAction(() => insightsApi.defaultRule(), { invalidate: ['insights'], success: 'Default rule enabled' });
  const update = useAction(({ id, patch }: { id: string; patch: Partial<InsightRuleInput> }) => insightsApi.updateRule(id, patch), { invalidate: ['insights'] });
  const remove = useAction((id: string) => insightsApi.deleteRule(id), { invalidate: ['insights'], success: 'Rule deleted' });
  if (rules.isLoading) return <LoadingState />;
  if (rules.error) return <ErrorState error={rules.error} onRetry={() => rules.refetch()} />;
  const list = rules.data ?? [];
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-zinc-500">
          Insights never page anyone on their own. A rule pages an on-call service when a matching insight opens: the owner of the affected service (from its
          service definition) or a fixed service. One alert is raised per story, so a cascade of anomalies pages once.
        </p>
        {isAdmin && list.length > 0 && (
          <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            New rule
          </Button>
        )}
      </div>
      <Card className="overflow-hidden">
        {list.length === 0 ? (
          <EmptyState
            icon={<BellRing />}
            title="No paging rules yet"
            description="Insights are listed but nobody is paged. Start with the default rule: page the owning team of any service when a critical insight opens."
            action={
              isAdmin && (
                <>
                  <Button variant="primary" icon={<Wand2 />} loading={createDefault.isPending} onClick={() => createDefault.mutate()}>
                    Enable the default rule
                  </Button>
                  <Button icon={<Plus />} onClick={() => setEditing('new')}>
                    Custom rule
                  </Button>
                </>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Rule</TH>
              <TH>Scope</TH>
              <TH>Types</TH>
              <TH>Severity</TH>
              <TH>Pages</TH>
              <TH>Last paged</TH>
              <TH className="w-12">On</TH>
              {isAdmin && <TH className="w-20" />}
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id} className={clsx(!r.enabled && 'opacity-60')}>
                  <TD className="font-medium text-zinc-100">{r.name}</TD>
                  <TD>
                    <ScopeCell service={r.service} env={r.env} />
                  </TD>
                  <TD className="max-w-[16rem]">
                    <KindsCell kinds={r.kinds} />
                  </TD>
                  <TD className="whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
                      <span className={clsx('size-1.5 rounded-full', SEVERITY_META[r.minSeverity].bar)} />
                      {r.minSeverity === 'info' ? 'Any' : `${SEVERITY_META[r.minSeverity].label}${r.minSeverity === 'critical' ? '' : ' and above'}`}
                    </span>
                  </TD>
                  <TD className="text-xs text-zinc-300">
                    {r.target === 'owner' ? (
                      <>
                        Service owner
                        {r.oncallServiceName && <div className="text-[11px] text-zinc-500">else {r.oncallServiceName}</div>}
                      </>
                    ) : (
                      (r.oncallServiceName ?? <span className="text-rose-300">Missing service</span>)
                    )}
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-500">{r.lastTriggeredAt ? relativeTime(r.lastTriggeredAt) : 'Never'}</TD>
                  <TD>
                    <Toggle size="sm" checked={r.enabled} disabled={!isAdmin} onChange={(v) => update.mutate({ id: r.id, patch: { enabled: v } })} />
                  </TD>
                  {isAdmin && (
                    <TD className="text-right whitespace-nowrap">
                      <IconButton label="Edit" size="sm" onClick={() => setEditing(r)}>
                        <Pencil />
                      </IconButton>
                      <IconButton
                        label="Delete"
                        size="sm"
                        onClick={async () => {
                          if (await confirmDialog({ title: `Delete “${r.name}”?`, message: 'Matching insights will no longer page anyone through this rule.', confirmLabel: 'Delete', danger: true }))
                            remove.mutate(r.id);
                        }}
                      >
                        <Trash2 />
                      </IconButton>
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <RuleModal rule={editing} onClose={() => setEditing(null)} />
    </>
  );
}

const emptyRule = (): InsightRuleInput => ({ name: '', enabled: true, service: '*', env: null, kinds: [], minSeverity: 'critical', target: 'owner', oncallServiceId: null });

function RuleModal({ rule, onClose }: { rule: InsightRule | 'new' | null; onClose: () => void }) {
  const open = rule !== null;
  const existing = rule && rule !== 'new' ? rule : null;
  const fid = useId();
  const [d, setD] = useState<InsightRuleInput>(emptyRule);
  const services = useServices();
  useEffect(() => {
    if (!open) return;
    setD(
      existing
        ? { name: existing.name, enabled: existing.enabled, service: existing.service, env: existing.env, kinds: existing.kinds, minSeverity: existing.minSeverity, target: existing.target, oncallServiceId: existing.oncallServiceId }
        : emptyRule(),
    );
  }, [open, existing]);
  const save = useAction((body: InsightRuleInput) => (existing ? insightsApi.updateRule(existing.id, body) : insightsApi.createRule(body)), {
    invalidate: ['insights'],
    success: existing ? 'Rule saved' : 'Rule created',
    onSuccess: onClose,
  });
  const set = <K extends keyof InsightRuleInput>(k: K, v: InsightRuleInput[K]) => setD((p) => ({ ...p, [k]: v }));
  const invalid = !d.name.trim() || !d.service.trim() || (d.target === 'service' && !d.oncallServiceId);
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<BellRing />}
      title={existing ? 'Edit paging rule' : 'New paging rule'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={invalid} loading={save.isPending} onClick={() => save.mutate({ ...d, name: d.name.trim(), service: d.service.trim(), env: d.env?.trim() || null })}>
            {existing ? 'Save' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name" required htmlFor={`${fid}-name`}>
          <Input id={`${fid}-name`} value={d.name} onChange={(e) => set('name', e.target.value)} placeholder="Page payments on any high insight" />
        </Field>
        <FormGrid>
          <Field label="Services" hint="A service name or a glob such as payments-* (* for every service)." htmlFor={`${fid}-service`}>
            <Input id={`${fid}-service`} value={d.service} onChange={(e) => set('service', e.target.value)} className="font-mono" />
          </Field>
          <Field label="Environment" hint="Leave empty for every environment." htmlFor={`${fid}-env`}>
            <Input id={`${fid}-env`} value={d.env ?? ''} onChange={(e) => set('env', e.target.value || null)} placeholder="prod" className="font-mono" />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Insight types">
            <MultiSelect options={kindOptions} value={d.kinds} onChange={(v) => set('kinds', v as InsightKind[])} placeholder="All types" />
          </Field>
          <Field label="Minimum severity" htmlFor={`${fid}-severity`}>
            <Select
              id={`${fid}-severity`}
              value={d.minSeverity}
              onChange={(e) => set('minSeverity', e.target.value as InsightSeverity)}
              options={INSIGHT_SEVERITIES.map((s) => ({ value: s, label: s === 'info' ? 'Any severity' : s === 'critical' ? 'Critical only' : `${SEVERITY_META[s].label} and above` }))}
            />
          </Field>
        </FormGrid>
        <Field label="Page" hint={d.target === 'owner' ? 'The on-call service of the affected service’s owner. The fallback is paged when the service has no owner.' : undefined}>
          <SegmentedControl
            value={d.target}
            onChange={(v) => set('target', v)}
            options={[
              { value: 'owner', label: 'The service owner' },
              { value: 'service', label: 'A specific on-call service' },
            ]}
          />
        </Field>
        <Field label={d.target === 'owner' ? 'Fallback on-call service' : 'On-call service'} required={d.target === 'service'} htmlFor={`${fid}-oncall`}>
          <Select
            id={`${fid}-oncall`}
            value={d.oncallServiceId ?? ''}
            onChange={(e) => set('oncallServiceId', e.target.value || null)}
            options={[{ value: '', label: d.target === 'owner' ? 'No fallback' : 'Choose a service…' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
          />
        </Field>
        <Toggle checked={d.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------ mutes

function MutesTab() {
  const [all, setAll] = useState(false);
  const mutes = useInsightMutes(all);
  const canMute = useCan('responder');
  const [creating, setCreating] = useState(false);
  const remove = useDeleteMute();
  if (mutes.isLoading) return <LoadingState />;
  if (mutes.error) return <ErrorState error={mutes.error} onRetry={() => mutes.refetch()} />;
  const list = mutes.data ?? [];
  const now = Date.now();
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-zinc-500">
          Muted insights are still detected and recorded, but they do not page anyone and are hidden from the feed unless you show muted insights.
        </p>
        <div className="flex items-center gap-3">
          <Toggle size="sm" checked={all} onChange={setAll} label="Show expired" />
          {canMute && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
              New mute
            </Button>
          )}
        </div>
      </div>
      <Card className="overflow-hidden">
        {list.length === 0 ? (
          <EmptyState icon={<VolumeX />} title="Nothing is muted" description="Mute a noisy service from an insight, or create a mute here for a planned migration or load test." />
        ) : (
          <Table>
            <THead>
              <TH>Scope</TH>
              <TH>Types</TH>
              <TH>Reason</TH>
              <TH>Until</TH>
              <TH>Created</TH>
              {canMute && <TH className="w-12" />}
            </THead>
            <tbody>
              {list.map((m) => {
                const expired = m.until !== null && m.until <= now;
                return (
                  <TR key={m.id} className={clsx(expired && 'opacity-50')}>
                    <TD>
                      <ScopeCell service={m.service} env={m.env} />
                    </TD>
                    <TD className="max-w-[16rem]">
                      <KindsCell kinds={m.kinds} />
                    </TD>
                    <TD className="max-w-[18rem] truncate text-xs text-zinc-400" title={m.reason}>
                      {m.reason || '—'}
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-300" title={m.until ? formatDateTime(m.until) : undefined}>
                      {m.until === null ? 'Until unmuted' : expired ? `Expired ${relativeTime(m.until)}` : `in ${relativeTime(m.until).replace(/^in /, '')}`}
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-500">
                      {relativeTime(m.createdAt)}
                      {m.createdBy ? ` · ${m.createdBy}` : ''}
                    </TD>
                    {canMute && (
                      <TD className="text-right">
                        <Button size="xs" variant="ghost" onClick={() => remove.mutate(m.id)}>
                          {expired ? 'Delete' : 'Unmute'}
                        </Button>
                      </TD>
                    )}
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <MuteModal open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

const DURATIONS = [
  { value: '1', label: '1 hour' },
  { value: '4', label: '4 hours' },
  { value: '24', label: '1 day' },
  { value: '168', label: '1 week' },
  { value: '', label: 'Until unmuted' },
];

function MuteModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const fid = useId();
  const [service, setService] = useState('');
  const [env, setEnv] = useState('');
  const [kinds, setKinds] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState('4');
  const now = Date.now();
  const apm = useApmServices({ from: now - 24 * HOUR, to: now });
  useEffect(() => {
    if (open) {
      setService('');
      setEnv('');
      setKinds([]);
      setReason('');
      setHours('4');
    }
  }, [open]);
  const create = useCreateMute(() => onClose());
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<VolumeX />}
      title="Mute insights"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!service.trim()}
            loading={create.isPending}
            onClick={() =>
              create.mutate({ service: service.trim(), env: env.trim() || null, kinds: kinds as InsightKind[], reason: reason.trim(), until: hours ? Date.now() + Number(hours) * HOUR : null })
            }
          >
            Mute
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Services" required hint="A name or a glob such as batch-*." htmlFor={`${fid}-service`}>
            <Input id={`${fid}-service`} value={service} onChange={(e) => setService(e.target.value)} list="opsvorn-mute-services" className="font-mono" placeholder="checkout" />
            <datalist id="opsvorn-mute-services">
              {apm.data?.services
                .filter((s) => !s.inferred)
                .map((s) => (
                  <option key={s.service} value={s.service} />
                ))}
            </datalist>
          </Field>
          <Field label="Environment" hint="Empty for every environment." htmlFor={`${fid}-env`}>
            <Input id={`${fid}-env`} value={env} onChange={(e) => setEnv(e.target.value)} className="font-mono" placeholder="staging" />
          </Field>
        </FormGrid>
        <Field label="Insight types">
          <MultiSelect options={kindOptions} value={kinds} onChange={setKinds} placeholder="All types" />
        </Field>
        <FormGrid>
          <Field label="Duration" htmlFor={`${fid}-duration`}>
            <Select id={`${fid}-duration`} value={hours} onChange={(e) => setHours(e.target.value)} options={DURATIONS} />
          </Field>
          <Field label="Reason" htmlFor={`${fid}-reason`}>
            <Input id={`${fid}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Load test until 18:00" />
          </Field>
        </FormGrid>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------ settings

function SettingsTab() {
  const settings = useInsightSettings();
  const isAdmin = useCan('admin');
  const [d, setD] = useState<InsightSettings>(DEFAULT_INSIGHT_SETTINGS);
  useEffect(() => {
    if (settings.data) setD(settings.data);
  }, [settings.data]);
  const save = useAction((s: InsightSettings) => insightsApi.saveSettings(s), { invalidate: ['insights'], success: 'Settings saved' });
  if (settings.isLoading) return <LoadingState />;
  if (settings.error) return <ErrorState error={settings.error} onRetry={() => settings.refetch()} />;
  const dirty = JSON.stringify(d) !== JSON.stringify(settings.data);
  return (
    <Card className="p-5">
      <FormSection title="Detection" description="Opsvorn analyzes every service each minute and opens an insight when a metric leaves its expected range.">
        <Field label="Resolve after" hint="An insight resolves once its metric has been back in range for this long." className="max-w-xs">
          <NumberInput value={d.resolveAfterMinutes} onChange={(v) => setD({ ...d, resolveAfterMinutes: v ?? 10 })} min={2} max={240} suffix="min" disabled={!isAdmin} />
        </Field>
        <Toggle
          checked={d.autoDeployEvents}
          onChange={(v) => setD({ ...d, autoDeployEvents: v })}
          disabled={!isAdmin}
          label="Record deployments automatically"
          description="Write a deployment change event when traces show a new version of a service, so deployments appear on charts even without a CI integration."
        />
      </FormSection>
      <FormSection title="Retention" description="Older data is deleted by the hourly retention job.">
        <FormGrid>
          <Field label="Resolved insights" hint="Open insights are always kept.">
            <NumberInput value={d.retentionDays} onChange={(v) => setD({ ...d, retentionDays: v ?? 30 })} min={1} max={365} suffix="days" disabled={!isAdmin} />
          </Field>
          <Field label="Change events">
            <NumberInput value={d.eventsRetentionDays} onChange={(v) => setD({ ...d, eventsRetentionDays: v ?? 90 })} min={1} max={730} suffix="days" disabled={!isAdmin} />
          </Field>
        </FormGrid>
      </FormSection>
      {isAdmin && (
        <div className="flex justify-end gap-2 border-t border-zinc-800/70 pt-4">
          <Button variant="ghost" disabled={!dirty} onClick={() => settings.data && setD(settings.data)}>
            Reset
          </Button>
          <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(d)}>
            Save settings
          </Button>
        </div>
      )}
    </Card>
  );
}

