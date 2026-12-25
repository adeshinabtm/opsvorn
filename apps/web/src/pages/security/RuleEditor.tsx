import { clsx } from 'clsx';
import {
  ArrowLeft,
  BellRing,
  Bell,
  BellOff,
  ChevronDown,
  Copy,
  Download,
  FlaskConical,
  History,
  MoreHorizontal,
  Play,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  MITRE_TACTICS,
  MITRE_TECHNIQUES,
  ruleQueries,
  SIEM_PACKS,
  SIEM_RULE_TYPES,
  SIEM_SEVERITIES,
  type SiemBacktestResult,
  type SiemNotifyMode,
  type SiemRule,
  type SiemRuleDefinition,
  type SiemRuleInput,
  type SiemRuleType,
  type SiemSeverity,
} from '@shared/siem';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle, useTagDraft } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import {
  siemApi,
  useBacktest,
  useCloneRule,
  useCreateRule,
  useDeleteRule,
  useEnableRule,
  useRestoreDefault,
  useRestoreVersion,
  useRuleVersions,
  useRunRule,
  useSiemRule,
  useSiemSettings,
  useUpdateRule,
} from './api';
import {
  EntityChip,
  formatDurationMs,
  formatMinutes,
  LogSamples,
  MitreTag,
  rulePath,
  SecurityHeader,
  SeverityBadge,
  SeverityDot,
  SEVERITIES_DESC,
  SEVERITY_STYLE,
} from './common';
import { DefinitionForm, defaultDefinition, FIELD_SUGGESTIONS, QueryPreview, RuleTypePicker } from './RuleForm';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const inputOf = (r: SiemRule): SiemRuleInput => ({
  name: r.name,
  enabled: r.enabled,
  severity: r.severity,
  definition: r.definition,
  suppression: r.suppression ?? {},
  keepAliveMinutes: r.keepAliveMinutes,
  maxDurationMinutes: r.maxDurationMinutes,
  tactic: r.tactic,
  technique: r.technique,
  description: r.description,
  triage: r.triage,
  tags: r.tags,
  pack: r.pack,
  notify: r.notify,
});

function newRule(params: URLSearchParams): SiemRuleInput {
  const type = (SIEM_RULE_TYPES as readonly string[]).includes(params.get('type') ?? '') ? (params.get('type') as SiemRuleType) : 'threshold';
  const technique = MITRE_TECHNIQUES.find((t) => t.id === params.get('technique'));
  const tactic = MITRE_TACTICS.find((t) => t.id === params.get('tactic'))?.id ?? technique?.tactics[0] ?? null;
  return {
    name: '',
    enabled: true,
    severity: 'medium',
    definition: defaultDefinition(type, params.get('q') ?? undefined),
    suppression: {},
    keepAliveMinutes: 60,
    maxDurationMinutes: 1440,
    tactic,
    technique: technique?.id ?? null,
    description: '',
    triage: '',
    tags: [],
    pack: null,
    notify: 'auto',
  };
}

/** Comparable form of a rule input (enabled is toggled directly on saved rules). */
const fingerprint = (r: SiemRuleInput, withEnabled: boolean) => JSON.stringify({ ...r, enabled: withEnabled ? r.enabled : undefined });

export default function RuleEditorPage() {
  const { id } = useParams();
  const rule = useSiemRule(id);
  useDocumentTitle(id ? (rule.data?.name ?? 'Detection rule') : 'New detection rule');
  return (
    <div>
      <SecurityHeader tab="rules" />
      {!id ? (
        <RuleEditor key="new" rule={null} />
      ) : rule.error && !rule.data ? (
        <ErrorState error={rule.error} onRetry={() => void rule.refetch()} />
      ) : !rule.data ? (
        <LoadingState />
      ) : (
        <RuleEditor key={rule.data.id} rule={rule.data} />
      )}
    </div>
  );
}

function RuleEditor({ rule }: { rule: SiemRule | null }) {
  const typing = useTagDraft();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const canEdit = useCan('admin');
  const baseline = useMemo(() => (rule ? inputOf(rule) : newRule(params)), [rule, params]);
  const [draft, setDraft] = useState<SiemRuleInput>(baseline);
  const [backtesting, setBacktesting] = useState(false);
  const dirty = fingerprint(draft, !rule) !== fingerprint(baseline, !rule);

  useEffect(() => {
    if (!dirty || !canEdit) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty, canEdit]);

  const create = useCreateRule((r) => navigate(rulePath(r.id), { replace: true }));
  const update = useUpdateRule(rule?.id ?? '', (r) => setDraft(inputOf(r)));
  const saving = create.isPending || update.isPending;
  const set = (patch: Partial<SiemRuleInput>) => setDraft((d) => ({ ...d, ...patch }));
  const setSuppression = (patch: Partial<NonNullable<SiemRuleInput['suppression']>>) => setDraft((d) => ({ ...d, suppression: { ...d.suppression, ...patch } }));

  const changeType = (type: SiemRuleType) => {
    if (type === draft.definition.type) return;
    set({ definition: defaultDefinition(type, ruleQueries(draft.definition)[0]?.query) });
  };

  const nameMissing = !draft.name.trim();
  const save = () => {
    if (nameMissing) {
      toast.error('Give the rule a name');
      document.getElementById('rule-name')?.focus();
      return;
    }
    const input: SiemRuleInput = { ...draft, name: draft.name.trim(), enabled: rule ? rule.enabled : draft.enabled };
    if (rule) update.mutate(input);
    else create.mutate(input);
  };

  return (
    <div className="flex flex-col gap-4 pb-16">
      <div className="flex flex-col gap-3">
        <Link to="/security/rules" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ArrowLeft className="size-3.5" /> Detection rules
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {rule ? (
                <>
                  {rule.builtin ? <Badge tone="accent">{rule.modified ? 'Default · modified' : 'Default rule'}</Badge> : <Badge>Custom rule</Badge>}
                  <Badge tone={rule.enabled ? 'emerald' : 'neutral'} icon={<span className={clsx('size-1.5 rounded-full', rule.enabled ? 'bg-emerald-400' : 'bg-zinc-500')} />}>
                    {rule.enabled ? 'Enabled' : 'Disabled'}
                  </Badge>
                  {rule.lastError && (
                    <Badge tone="rose" icon={<TriangleAlert />} title={rule.lastError}>
                      Failing
                    </Badge>
                  )}
                  <span className="text-xs text-zinc-500">Version {rule.version}</span>
                </>
              ) : (
                <Badge tone="accent" icon={<Sparkles />}>
                  New rule
                </Badge>
              )}
              {dirty && canEdit && <span className="text-[11px] font-medium text-amber-300">Unsaved changes</span>}
            </div>
            <h2 className="mt-2 text-xl font-semibold tracking-tight text-balance text-zinc-50">{draft.name.trim() || (rule ? rule.name : 'New detection rule')}</h2>
            {(draft.technique || draft.tactic) && (
              <div className="mt-2">
                <MitreTag tactic={draft.tactic} technique={draft.technique} />
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" icon={<FlaskConical />} onClick={() => setBacktesting(true)}>
              Backtest
            </Button>
            {rule && <RuleActions rule={rule} canEdit={canEdit} />}
            {canEdit && (
              <Button size="sm" variant="primary" icon={<Save />} loading={saving} disabled={!!rule && !dirty && !typing} onClick={save}>
                {rule ? 'Save changes' : 'Create rule'}
              </Button>
            )}
          </div>
        </div>
        {!canEdit && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">You can view this rule. Changing detection rules needs the admin role.</div>
        )}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <fieldset disabled={!canEdit} className="flex min-w-0 flex-col gap-4">
          <Step n={1} title="Detection method" description="How matching logs turn into signals.">
            <RuleTypePicker value={draft.definition.type} onChange={changeType} />
          </Step>

          <Step n={2} title="Define the detection" description={DEFINITION_HELP[draft.definition.type]}>
            <DefinitionForm def={draft.definition} onChange={(definition) => set({ definition })} />
          </Step>

          <Step n={3} title="Severity and notifications" description="What a signal from this rule is worth, and who hears about it.">
            <div className="flex flex-col gap-5">
              <Field label="Severity">
                <SeverityPicker value={draft.severity} onChange={(severity) => set({ severity })} />
              </Field>
              {draft.definition.type === 'threshold' && (
                <CasesEditor def={draft.definition} base={draft.severity} onChange={(definition) => set({ definition })} />
              )}
              <NotifyPicker value={draft.notify ?? 'auto'} onChange={(notify) => set({ notify })} />
            </div>
          </Step>

          <Step n={4} title="Signal grouping and suppression" description="Keep one signal per incident instead of one per detection, and ignore known-good activity.">
            <div className="flex flex-col gap-5">
              <FormGrid>
                <Field label="Keep a signal open for" hint="Detections for the same group within this time update the open signal.">
                  <NumberInput min={1} max={10080} value={draft.keepAliveMinutes ?? 60} onChange={(v) => set({ keepAliveMinutes: v ?? 60 })} suffix="min" />
                </Field>
                <Field label="Close it after at most" hint="A long-running attack opens a fresh signal after this.">
                  <NumberInput min={5} max={43200} value={draft.maxDurationMinutes ?? 1440} onChange={(v) => set({ maxDurationMinutes: v ?? 1440 })} suffix="min" />
                </Field>
              </FormGrid>
              <Field label="Never count logs matching" hint="Known scanners, the backup robot, a pentest range… Global suppressions live in settings.">
                <Textarea
                  mono
                  rows={2}
                  value={draft.suppression?.query ?? ''}
                  onChange={(e) => setSuppression({ query: e.target.value || undefined })}
                  placeholder='@network.client.ip:10.0.0.0/8 OR @usr.name:"backup-bot"'
                  spellCheck={false}
                />
              </Field>
              <FormGrid>
                <Field label="Merge new signals sharing" hint="Up to 3 fields. A new detection with the same values joins the recent signal.">
                  <TagInput
                    value={draft.suppression?.fields ?? []}
                    onChange={(fields) => setSuppression({ fields: fields.length ? fields.slice(0, 3) : undefined })}
                    suggestions={FIELD_SUGGESTIONS}
                    placeholder="@usr.email"
                    max={3}
                  />
                </Field>
                <Field label="For" hint="After the signal was created.">
                  <NumberInput
                    min={1}
                    max={43200}
                    value={draft.suppression?.windowMinutes ?? null}
                    placeholder="Keep-alive"
                    onChange={(v) => setSuppression({ windowMinutes: v ?? undefined })}
                    suffix="min"
                  />
                </Field>
              </FormGrid>
            </div>
          </Step>

          <Step n={5} title="Describe the rule" description="Shown on every signal, so responders know what fired and what to do.">
            <div className="flex flex-col gap-4">
              <Field label="Name" required error={nameMissing && rule ? 'A name is required' : undefined}>
                <Input id="rule-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="Brute force attack on SSH" maxLength={200} />
              </Field>
              <Field label="Description">
                <Textarea rows={2} value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} placeholder="What this rule detects and why it matters." />
              </Field>
              <Field label="Triage steps" hint="One step per line. Numbered lines render as a checklist on the signal.">
                <Textarea
                  rows={5}
                  value={draft.triage ?? ''}
                  onChange={(e) => set({ triage: e.target.value })}
                  placeholder={'1. Check whether the source IP belongs to a known scanner.\n2. Look for a successful login from the same IP.\n3. Block the IP and reset the targeted accounts if it got in.'}
                />
              </Field>
              <MitrePicker tactic={draft.tactic ?? null} technique={draft.technique ?? null} onChange={(tactic, technique) => set({ tactic, technique })} />
              <FormGrid>
                <Field label="Content pack">
                  <Select
                    value={draft.pack ?? ''}
                    onChange={(e) => set({ pack: e.target.value || null })}
                    options={[{ value: '', label: 'None (custom)' }, ...SIEM_PACKS.map((p) => ({ value: p.id, label: p.name }))]}
                  />
                </Field>
                <Field label="Tags">
                  <TagInput value={draft.tags ?? []} onChange={(tags) => set({ tags })} placeholder="team:secops" max={20} />
                </Field>
              </FormGrid>
              {!rule && (
                <Toggle checked={draft.enabled ?? true} onChange={(enabled) => set({ enabled })} label="Enable the rule when it is created" description="Disabled rules keep their settings but never run." />
              )}
            </div>
          </Step>

          {canEdit && (
            <div className="flex items-center justify-end gap-2">
              {dirty && rule && (
                <Button variant="ghost" onClick={() => setDraft(baseline)}>
                  Discard changes
                </Button>
              )}
              <Button variant="primary" icon={<Save />} loading={saving} disabled={!!rule && !dirty && !typing} onClick={save}>
                {rule ? 'Save changes' : 'Create rule'}
              </Button>
            </div>
          )}
        </fieldset>

        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Matching logs" description="Live, as you type · last 24 hours" icon={<Zap />}>
            <QueryPreview def={draft.definition} suppressionQuery={draft.suppression?.query} />
          </SectionCard>
          {rule && <RuleStatusCard rule={rule} canEdit={canEdit} />}
          {rule && <VersionsCard rule={rule} canEdit={canEdit} onRestored={(r) => setDraft(inputOf(r))} />}
        </div>
      </div>

      <BacktestModal open={backtesting} onClose={() => setBacktesting(false)} draft={draft} ruleId={rule?.id ?? null} />
    </div>
  );
}

const DEFINITION_HELP: Record<SiemRuleType, string> = {
  threshold: 'Count matching logs (or distinct values) per group over a rolling window.',
  new_value: 'Learn the values a field takes, then signal the first time a new one shows up.',
  anomaly: 'Compare each bucket with its own history and signal on unusual spikes.',
  impossible_travel: 'Geolocate logins and signal when a user moves faster than a plane.',
  sequence: 'Signal when steps happen in order, for the same entity, within a time limit.',
  threat_intel: 'Match IP addresses and domains in logs against threat intel indicator lists.',
};

function Step({ n, title, description, children }: { n: number; title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <Card className="p-0">
      <div className="flex items-start gap-3 border-b border-zinc-800/70 px-4 py-3">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-200 tabular">{n}</span>
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
        </div>
      </div>
      <div className="p-4">{children}</div>
    </Card>
  );
}

// ------------------------------------------------------------------------------------ severity

function SeverityPicker({ value, onChange }: { value: SiemSeverity; onChange: (s: SiemSeverity) => void }) {
  return (
    <SegmentedControl<SiemSeverity>
      value={value}
      onChange={onChange}
      options={SEVERITIES_DESC.map((s) => ({ value: s, label: SEVERITY_STYLE[s].label, icon: <SeverityDot severity={s} /> }))}
    />
  );
}

function CasesEditor({ def, base, onChange }: { def: Extract<SiemRuleDefinition, { type: 'threshold' }>; base: SiemSeverity; onChange: (d: SiemRuleDefinition) => void }) {
  const cases = def.cases ?? [];
  const setCases = (next: typeof cases) => onChange({ ...def, cases: next });
  return (
    <Field label="Escalate with volume" hint="Optional. Higher counts raise the signal's severity; the highest matching case wins.">
      <div className="flex flex-col gap-2">
        {cases.map((c, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span>When the value reaches</span>
            <NumberInput inputSize="sm" className="w-28" min={0} value={c.threshold} onChange={(v) => setCases(cases.map((x, j) => (j === i ? { ...x, threshold: v ?? 0 } : x)))} />
            <span>raise it to</span>
            <Select
              inputSize="sm"
              className="w-32"
              value={c.severity}
              onChange={(e) => setCases(cases.map((x, j) => (j === i ? { ...x, severity: e.target.value as SiemSeverity } : x)))}
              options={SEVERITIES_DESC.map((s) => ({ value: s, label: SEVERITY_STYLE[s].label }))}
            />
            <button type="button" onClick={() => setCases(cases.filter((_, j) => j !== i))} className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-300" aria-label="Remove case">
              <Trash2 className="size-3.5" />
            </button>
          </div>
        ))}
        {cases.length < 4 && (
          <Button
            size="xs"
            variant="ghost"
            icon={<Plus />}
            className="w-fit"
            onClick={() => {
              const top = cases.reduce((m, c) => Math.max(m, c.threshold), def.threshold);
              const above = SIEM_SEVERITIES.find((s) => SIEM_SEVERITIES.indexOf(s) > SIEM_SEVERITIES.indexOf(base) && !cases.some((c) => c.severity === s)) ?? 'critical';
              setCases([...cases, { threshold: Math.max(top * 5, top + 1), severity: above }]);
            }}
          >
            Add severity case
          </Button>
        )}
      </div>
    </Field>
  );
}

// ------------------------------------------------------------------------------------ notify

const NOTIFY_OPTIONS: { value: SiemNotifyMode; label: string; icon: ReactNode }[] = [
  { value: 'auto', label: 'By severity', icon: <Sparkles className="size-3.5" /> },
  { value: 'page', label: 'Always page', icon: <BellRing className="size-3.5" /> },
  { value: 'notify', label: 'Notify only', icon: <Bell className="size-3.5" /> },
  { value: 'none', label: 'Record only', icon: <BellOff className="size-3.5" /> },
];

function NotifyPicker({ value, onChange }: { value: SiemNotifyMode; onChange: (v: SiemNotifyMode) => void }) {
  const settings = useSiemSettings();
  const services = useServices();
  const s = settings.data?.settings;
  const service = s?.serviceId ? services.data?.find((x) => x.id === s.serviceId)?.name : null;
  const serviceText = service ? <strong className="font-medium text-zinc-200">{service}</strong> : <span className="text-amber-300">no service yet</span>;
  const channels = s ? pluralize(s.channelIds.length, 'channel') : 'channels';
  const text: Record<SiemNotifyMode, ReactNode> = {
    auto: s ? (
      <>
        {SEVERITY_STYLE[s.pageMinSeverity].label} and above pages the on-call for {serviceText}; {SEVERITY_STYLE[s.notifyMinSeverity].label.toLowerCase()} and above notifies {channels}.
      </>
    ) : (
      'High-severity signals page on-call, others notify channels, as set in security settings.'
    ),
    page: <>Every new signal pages the on-call for {serviceText}, whatever its severity.</>,
    notify: <>New signals notify {channels} but never page anyone.</>,
    none: 'Signals are recorded for triage only. Nobody is notified.',
  };
  return (
    <Field
      label="When a signal opens"
      hint={
        <>
          {text[value]}{' '}
          <Link to="/security/settings" className="text-accent-300 hover:text-accent-200">
            Security settings
          </Link>{' '}
          ·{' '}
          <Link to="/channels" className="text-accent-300 hover:text-accent-200">
            Notification channels
          </Link>
        </>
      }
    >
      <SegmentedControl<SiemNotifyMode> value={value} onChange={onChange} options={NOTIFY_OPTIONS} />
    </Field>
  );
}

// ------------------------------------------------------------------------------------ MITRE

function MitrePicker({ tactic, technique, onChange }: { tactic: string | null; technique: string | null; onChange: (tactic: string | null, technique: string | null) => void }) {
  const techniques = useMemo(() => MITRE_TECHNIQUES.filter((t) => !tactic || t.tactics.includes(tactic)).sort((a, b) => a.id.localeCompare(b.id)), [tactic]);
  return (
    <FormGrid>
      <Field label="MITRE ATT&CK tactic">
        <Select
          value={tactic ?? ''}
          onChange={(e) => {
            const next = e.target.value || null;
            const keep = technique && (!next || MITRE_TECHNIQUES.find((t) => t.id === technique)?.tactics.includes(next));
            onChange(next, keep ? technique : null);
          }}
          options={[{ value: '', label: 'None' }, ...MITRE_TACTICS.map((t) => ({ value: t.id, label: `${t.name} (${t.id})` }))]}
        />
      </Field>
      <Field label="Technique">
        <Select
          value={technique ?? ''}
          onChange={(e) => {
            const next = e.target.value || null;
            const t = MITRE_TECHNIQUES.find((x) => x.id === next);
            onChange(tactic ?? t?.tactics[0] ?? null, next);
          }}
          options={[{ value: '', label: 'None' }, ...techniques.map((t) => ({ value: t.id, label: `${t.id} ${t.name}` }))]}
        />
      </Field>
    </FormGrid>
  );
}

// ------------------------------------------------------------------------------------ actions

function RuleActions({ rule, canEdit }: { rule: SiemRule; canEdit: boolean }) {
  const navigate = useNavigate();
  const run = useRunRule();
  const clone = useCloneRule((r) => navigate(rulePath(r.id)));
  const restore = useRestoreDefault();
  const del = useDeleteRule(() => navigate('/security/rules'));

  const exportOne = async () => {
    try {
      const doc = await siemApi.exportRules([rule.id]);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${rule.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'rule'}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({ title: `Delete “${rule.name}”?`, message: 'Its signals are kept. This cannot be undone.', confirmLabel: 'Delete rule', danger: true });
    if (ok) del.mutate(rule.id);
  };

  const restoreDefault = async () => {
    const ok = await confirmDialog({
      title: 'Restore the default rule?',
      message: 'Your changes are replaced by the out-of-the-box version. They stay in the version history.',
      confirmLabel: 'Restore default',
    });
    if (ok) restore.mutate(rule.id);
  };

  return (
    <>
      {canEdit && (
        <Button size="sm" icon={<Play />} loading={run.isPending} onClick={() => run.mutate({ id: rule.id })} title="Evaluate the rule now over the logs since its last run">
          Run now
        </Button>
      )}
      <Menu
        width="w-52"
        trigger={({ toggle }) => (
          <Button size="sm" icon={<MoreHorizontal />} onClick={toggle} aria-label="More actions">
            <ChevronDown className="size-3" />
          </Button>
        )}
        items={[
          { label: 'Export JSON', icon: <Download />, onClick: () => void exportOne() },
          ...(canEdit
            ? [
                { label: 'Clone', icon: <Copy />, onClick: () => clone.mutate(rule.id) },
                { label: 'Catch up the last 24 hours', icon: <History />, onClick: () => run.mutate({ id: rule.id, since: Date.now() - DAY }) },
                'divider' as const,
                rule.builtin
                  ? { label: 'Restore default', icon: <RotateCcw />, disabled: !rule.modified, onClick: () => void restoreDefault() }
                  : { label: 'Delete rule', icon: <Trash2 />, danger: true, onClick: () => void remove() },
              ]
            : []),
        ]}
      />
    </>
  );
}

function RuleStatusCard({ rule, canEdit }: { rule: SiemRule; canEdit: boolean }) {
  const enable = useEnableRule();
  const signalsLink = `/security/signals?rule=${encodeURIComponent(rule.id)}&status=all&t=7d`;
  return (
    <SectionCard title="Status" icon={<Zap />}>
      <div className="flex flex-col gap-4">
        <Toggle
          checked={rule.enabled}
          disabled={!canEdit || enable.isPending}
          onChange={(enabled) => enable.mutate({ id: rule.id, enabled })}
          label={rule.enabled ? 'Enabled' : 'Disabled'}
          description={rule.enabled ? 'Evaluated every 30 seconds.' : 'The rule keeps its settings but never runs.'}
        />
        {rule.lastError && (
          <div className="rounded-md border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2 text-xs text-rose-200">
            <div className="mb-0.5 font-medium">The last run failed</div>
            <div className="font-mono text-[11px] break-words text-rose-200/80">{rule.lastError}</div>
          </div>
        )}
        <div className="grid grid-cols-3 gap-2">
          <MiniStat label="Signals 24h" value={rule.stats?.signals24h ?? 0} />
          <MiniStat label="Signals 7d" value={rule.stats?.signals7d ?? 0} />
          <MiniStat label="Open" value={rule.stats?.open ?? 0} tone={(rule.stats?.open ?? 0) > 0 ? 'text-amber-200' : undefined} />
        </div>
        <DescriptionList
          items={[
            ['Last run', rule.lastRunAt ? <RelativeTime value={rule.lastRunAt} /> : 'Never'],
            ['Run time', formatDurationMs(rule.lastDurationMs)],
            ['Signal window', `${formatMinutes(rule.keepAliveMinutes)} keep-alive · ${formatMinutes(rule.maxDurationMinutes)} max`],
            ['Updated', <span title={formatDateTime(rule.updatedAt)}>{formatDateTime(rule.updatedAt)}</span>],
            ['Created', formatDateTime(rule.createdAt)],
          ]}
        />
        <ButtonLink to={signalsLink} size="sm" variant="secondary" className="w-full justify-center">
          View signals from this rule
        </ButtonLink>
      </div>
    </SectionCard>
  );
}

function MiniStat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-2">
      <div className="text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className={clsx('mt-0.5 text-lg font-semibold tabular', tone ?? 'text-zinc-100')}>{formatNumber(value)}</div>
    </div>
  );
}

function VersionsCard({ rule, canEdit, onRestored }: { rule: SiemRule; canEdit: boolean; onRestored: (r: SiemRule) => void }) {
  const versions = useRuleVersions(rule.id);
  const restore = useRestoreVersion(rule.id);
  const [all, setAll] = useState(false);
  const list = versions.data ?? [];
  const shown = all ? list : list.slice(0, 5);
  return (
    <SectionCard title="Version history" icon={<History />} bodyClassName="p-0">
      {versions.error ? (
        <div className="p-4 text-xs text-rose-300">{errorMessage(versions.error)}</div>
      ) : !versions.data ? (
        <div className="p-4 text-xs text-zinc-500">Loading…</div>
      ) : list.length === 0 ? (
        <div className="p-4 text-xs text-zinc-500">No earlier versions.</div>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {shown.map((v) => {
            const current = v.version === rule.version;
            return (
              <li key={v.version} className="flex items-center gap-3 px-4 py-2.5">
                <span className={clsx('w-8 shrink-0 text-xs font-semibold tabular', current ? 'text-accent-300' : 'text-zinc-400')}>v{v.version}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate text-xs text-zinc-300">
                    {v.user ? (
                      <>
                        <Avatar name={v.user.name} size="xs" />
                        {v.user.name}
                      </>
                    ) : (
                      'Opsvorn'
                    )}
                  </div>
                  <div className="text-[11px] text-zinc-500" title={formatDateTime(v.createdAt)}>
                    <RelativeTime value={v.createdAt} />
                  </div>
                </div>
                {current ? (
                  <Badge tone="accent">Current</Badge>
                ) : (
                  canEdit && (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<RotateCcw />}
                      loading={restore.isPending && restore.variables === v.version}
                      onClick={async () => {
                        const ok = await confirmDialog({ title: `Restore version ${v.version}?`, message: `It is saved as version ${rule.version + 1}. Unsaved edits are discarded.`, confirmLabel: 'Restore' });
                        if (ok) restore.mutate(v.version, { onSuccess: onRestored });
                      }}
                    >
                      Restore
                    </Button>
                  )
                )}
              </li>
            );
          })}
          {list.length > 5 && (
            <li className="px-4 py-2">
              <button type="button" onClick={() => setAll((x) => !x)} className="cursor-pointer text-xs text-accent-300 hover:text-accent-200">
                {all ? 'Show fewer' : `Show all ${pluralize(list.length, 'version')}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------ backtest

const BACKTEST_RANGES = [
  { value: '1h', label: '1 hour', ms: HOUR },
  { value: '6h', label: '6 hours', ms: 6 * HOUR },
  { value: '1d', label: '24 hours', ms: DAY },
  { value: '3d', label: '3 days', ms: 3 * DAY },
  { value: '7d', label: '7 days', ms: 7 * DAY },
] as const;

function BacktestModal({ open, onClose, draft, ruleId }: { open: boolean; onClose: () => void; draft: SiemRuleInput; ruleId: string | null }) {
  const [rangeKey, setRangeKey] = useState<(typeof BACKTEST_RANGES)[number]['value']>('1d');
  const backtest = useBacktest();
  const run = () => {
    const to = Date.now();
    const ms = BACKTEST_RANGES.find((r) => r.value === rangeKey)!.ms;
    backtest.mutate({ rule: { ...draft, name: draft.name.trim() || 'Backtest' }, ruleId, from: to - ms, to });
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title="Backtest"
      icon={<FlaskConical />}
      description="Replays the rule as it is in the editor, unsaved changes included, over past logs. Nothing is stored and nobody is paged."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" icon={<Play />} loading={backtest.isPending} onClick={run}>
            {backtest.data ? 'Run again' : 'Run backtest'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-zinc-400">Replay the last</span>
          <SegmentedControl size="sm" value={rangeKey} onChange={setRangeKey} options={BACKTEST_RANGES.map((r) => ({ value: r.value, label: r.label }))} />
        </div>
        {backtest.error ? (
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2 text-xs text-rose-200">{errorMessage(backtest.error)}</div>
        ) : backtest.data ? (
          <BacktestResult result={backtest.data} />
        ) : (
          <EmptyState compact icon={<FlaskConical />} title="See what this rule would have caught" description="Pick a range and run the backtest. New-value and anomaly rules learn from the logs before the range." />
        )}
      </div>
    </Modal>
  );
}

function BacktestResult({ result: r }: { result: SiemBacktestResult }) {
  const [open, setOpen] = useState<string | null>(null);
  const bySeverity = SEVERITIES_DESC.map((s) => [s, r.signals.filter((x) => x.severity === s).length] as const).filter(([, n]) => n > 0);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <MiniStat label="Signals" value={r.signals.length} tone={r.signals.length ? 'text-amber-200' : undefined} />
        <MiniStat label="Detections" value={r.histogram.reduce((n, h) => n + h.count, 0)} />
        <MiniStat label="Matching logs" value={r.matched} />
        <div className="rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-2">
          <div className="text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">Took</div>
          <div className="mt-0.5 text-lg font-semibold text-zinc-100 tabular">{formatDurationMs(r.durationMs)}</div>
        </div>
      </div>
      {(r.truncated || r.warnings.length > 0) && (
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200">
          {r.truncated && <div>The range had more logs than a backtest scans; results cover the most recent part.</div>}
          {r.warnings.map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      )}
      <TimeseriesChart
        series={[{ key: 'detections', label: 'Detections', color: '#f59e0b', points: r.histogram.map((h) => [h.t, h.count] as [number, number]) }]}
        type="bars"
        height={90}
        from={r.from}
        to={r.to}
        legend="none"
        emptyLabel="No detections"
      />
      {r.signals.length === 0 ? (
        <EmptyState compact title="No signals" description="The rule would have stayed quiet over this range. Loosen the condition or widen the range to check it fires." />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            Would have opened {pluralize(r.signals.length, 'signal')}:
            {bySeverity.map(([s, n]) => (
              <span key={s} className="inline-flex items-center gap-1">
                <SeverityDot severity={s} /> {n} {SEVERITY_STYLE[s].label.toLowerCase()}
              </span>
            ))}
          </div>
          <Table>
            <THead>
              <TH>Signal</TH>
              <TH className="w-24 text-right">Detections</TH>
              <TH className="w-36">First seen</TH>
              <TH className="w-36">Last seen</TH>
            </THead>
            <tbody>
              {r.signals.slice(0, 100).map((s) => {
                const isOpen = open === s.groupKey + s.firstSeen;
                return (
                  <BacktestRow key={s.groupKey + s.firstSeen} signal={s} open={isOpen} onToggle={() => setOpen(isOpen ? null : s.groupKey + s.firstSeen)} />
                );
              })}
            </tbody>
          </Table>
          {r.signals.length > 100 && <div className="text-xs text-zinc-500">Showing the first 100 of {pluralize(r.signals.length, 'signal')}.</div>}
        </>
      )}
    </div>
  );
}

function BacktestRow({ signal: s, open, onToggle }: { signal: SiemBacktestResult['signals'][number]; open: boolean; onToggle: () => void }) {
  return (
    <>
      <TR onClick={onToggle} selected={open} className="cursor-pointer">
        <TD>
          <div className="flex items-center gap-2">
            <SeverityBadge severity={s.severity} />
            <span className="truncate text-[13px] text-zinc-100">{s.title}</span>
          </div>
          {s.entities.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {s.entities.slice(0, 4).map((e) => (
                <EntityChip key={`${e.type}:${e.value}`} type={e.type} value={e.value} link={false} />
              ))}
            </div>
          )}
        </TD>
        <TD className="text-right tabular text-zinc-300">{formatNumber(s.count)}</TD>
        <TD className="text-xs text-zinc-400">{formatDateTime(s.firstSeen)}</TD>
        <TD className="text-xs text-zinc-400">{formatDateTime(s.lastSeen)}</TD>
      </TR>
      {open && (
        <tr>
          <td colSpan={4} className="border-b border-zinc-800/70 bg-zinc-950/50 px-3 py-3">
            <p className="mb-2 text-xs whitespace-pre-wrap text-zinc-300">{s.message}</p>
            <LogSamples logs={s.samples} max={5} />
          </td>
        </tr>
      )}
    </>
  );
}
