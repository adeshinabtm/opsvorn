import { BellRing, Bot, GitPullRequestArrow, Gauge, Moon, Save, Settings2, ShieldAlert } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CPU_LIMIT_POLICIES, CPU_PERCENTILES, MODE_DEFAULTS, MODE_LABELS, OPT_MODES, type CpuLimitPolicy, type CpuPercentile, type OptMode, type OptSettings } from '@shared/optimization';
import { ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { OPT_KEY, optApi, useOptSettings, type OptSettingsPatch } from './api';
import { CPU_LIMIT_LABELS, OptNav } from './parts';

const MIB = 2 ** 20;
type Draft = Omit<OptSettings, 'pullRequest'> & { pullRequest: Omit<OptSettings['pullRequest'], 'tokenSet'> };
const PR_KEYS = ['provider', 'apiUrl', 'repo', 'baseBranch'] as const;

const toDraft = ({ pullRequest: { tokenSet: _t, ...pr }, ...rest }: OptSettings): Draft => ({ ...rest, channelIds: [...rest.channelIds], pullRequest: pr });

/** The fields that differ from the saved settings. */
function diff(saved: Draft, draft: Draft): OptSettingsPatch {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(draft) as Array<keyof Draft>) {
    if (k === 'pullRequest') continue;
    if (JSON.stringify(draft[k]) !== JSON.stringify(saved[k])) out[k] = draft[k];
  }
  const pr: Record<string, unknown> = {};
  for (const k of PR_KEYS) if (draft.pullRequest[k] !== saved.pullRequest[k]) pr[k] = draft.pullRequest[k];
  if (Object.keys(pr).length) out.pullRequest = pr;
  return out as OptSettingsPatch;
}

const range = (v: number, min: number, max: number, msg: string) => (Number.isFinite(v) && v >= min && v <= max ? null : msg);

function validate(d: Draft): Partial<Record<string, string>> {
  const e: Partial<Record<string, string>> = {
    windowDays: range(d.windowDays, 1, 90, 'Between 1 and 90 days') ?? undefined,
    minDataDays: (range(d.minDataDays, 1, 90, 'Between 1 and 90 days') ?? (d.minDataDays > d.windowDays ? 'No longer than the usage window' : null)) || undefined,
    minChangePct: range(d.minChangePct, 0, 90, 'Between 0% and 90%') ?? undefined,
    startupMinutes: range(d.startupMinutes, 0, 240, 'Between 0 and 240 minutes') ?? undefined,
    minCpu: range(d.minCpu, 0.001, 64, 'Between 1m and 64 cores') ?? undefined,
    minMemory: range(d.minMemory, MIB, 2 ** 40, 'Between 1 MiB and 1 TiB') ?? undefined,
    cpuLimitRatio: range(d.cpuLimitRatio, 1, 20, 'Between 1 and 20') ?? undefined,
    memoryLimitSafetyPct: range(d.memoryLimitSafetyPct, 0, 200, 'Between 0% and 200%') ?? undefined,
    throttlingThresholdPct: range(d.throttlingThresholdPct, 0.1, 100, 'Between 0.1% and 100%') ?? undefined,
    idleCpuCores: range(d.idleCpuCores, 0, 4, 'Between 0 and 4 cores') ?? undefined,
    idleDays: range(d.idleDays, 1, 90, 'Between 1 and 90 days') ?? undefined,
    nodeIdleCpuPct: range(d.nodeIdleCpuPct, 0, 100, 'Between 0% and 100%') ?? undefined,
    nodeIdleMemPct: range(d.nodeIdleMemPct, 0, 100, 'Between 0% and 100%') ?? undefined,
    targetPackingPct: range(d.targetPackingPct, 10, 100, 'Between 10% and 100%') ?? undefined,
    verificationHours: range(d.verificationHours, 1, 336, 'Between 1 and 336 hours') ?? undefined,
    recomputeHours: range(d.recomputeHours, 1, 168, 'Between 1 and 168 hours') ?? undefined,
    latencyLabel: d.latencyLabel.length > 200 ? 'At most 200 characters' : undefined,
    apiUrl: /^https?:\/\/\S+$/.test(d.pullRequest.apiUrl.trim()) ? undefined : 'An http(s) URL',
    repo: d.pullRequest.repo.trim() === '' || /^[\w.-]+\/[\w.-]+$/.test(d.pullRequest.repo.trim()) ? undefined : 'owner/repo',
    baseBranch: d.pullRequest.baseBranch.trim() ? undefined : 'Name the base branch',
  };
  for (const k of Object.keys(e)) if (!e[k]) delete e[k];
  return e;
}

export default function OptimizationSettings() {
  useDocumentTitle('Settings · Optimization');
  const settings = useOptSettings();
  return (
    <>
      <PageHeader
        icon={<Settings2 />}
        title="Optimization settings"
        description="How recommendations are computed, when workloads and nodes count as idle, how applied changes are verified and who gets paged, and where pull requests go. Policies can override the sizing settings for some workloads."
      />
      <OptNav />
      {settings.error ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} /> : settings.data ? <SettingsForm saved={settings.data} /> : <LoadingState />}
    </>
  );
}

function SettingsForm({ saved }: { saved: OptSettings }) {
  const admin = useCan('admin');
  const base = useMemo(() => toDraft(saved), [saved]);
  const [draft, setDraft] = useState<Draft>(base);
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const baseKey = JSON.stringify(base);
  useEffect(() => setDraft(JSON.parse(baseKey) as Draft), [baseKey]);

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setPr = (patch: Partial<Draft['pullRequest']>) => setDraft((d) => ({ ...d, pullRequest: { ...d.pullRequest, ...patch } }));
  const errors = validate(draft);
  const patch = diff(base, draft);
  if (token.trim()) patch.githubToken = token.trim();
  else if (clearToken) patch.githubToken = null;
  const dirty = Object.keys(patch).length > 0;
  const invalid = Object.keys(errors).length > 0;

  const save = useAction((p: OptSettingsPatch) => optApi.saveSettings(p), {
    invalidate: [[...OPT_KEY]],
    success: 'Settings saved; recommendations update at the next analysis run',
    onSuccess: () => {
      setToken('');
      setClearToken(false);
    },
  });
  const reset = () => {
    setDraft(base);
    setToken('');
    setClearToken(false);
  };

  const services = useServices();
  const channels = useChannels();
  const modeDefaults = MODE_DEFAULTS[draft.mode];

  return (
    <div className="space-y-5 pb-20">
      {!admin && <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-2.5 text-xs text-zinc-400">Only admins can change these settings.</div>}
      <fieldset disabled={!admin} className="space-y-5">
        <SectionCard title="Sizing" icon={<Gauge />} description="Requests are a usage percentile over the window plus headroom, never below the floors. Memory limits are the observed peak plus the safety margin.">
          <div className="space-y-4">
            <Field label="Mode">
              <SegmentedControl<OptMode> className="w-fit" value={draft.mode} onChange={(mode) => set({ mode })} options={OPT_MODES.map((m) => ({ value: m, label: MODE_LABELS[m] }))} />
              <p className="mt-1.5 text-xs text-zinc-500">
                CPU {modeDefaults.cpuPercentile} + {Math.round(modeDefaults.cpuHeadroom * 100)}%, memory {modeDefaults.memoryPercentile} + {Math.round(modeDefaults.memoryHeadroom * 100)}%.
              </p>
            </Field>
            <FormGrid cols={4}>
              <Field label="Usage window" error={errors.windowDays}>
                <NumberInput value={draft.windowDays} onChange={(v) => set({ windowDays: v ?? 14 })} min={1} max={90} suffix="days" />
              </Field>
              <Field label="Minimum data" hint="Less gives insufficient data." error={errors.minDataDays}>
                <NumberInput value={draft.minDataDays} onChange={(v) => set({ minDataDays: v ?? 7 })} min={1} max={90} suffix="days" />
              </Field>
              <Field label="Minimum change" hint="Smaller changes are not suggested." error={errors.minChangePct}>
                <NumberInput value={draft.minChangePct} onChange={(v) => set({ minChangePct: v ?? 0 })} min={0} max={90} suffix="%" />
              </Field>
              <Field label="Skip after start" hint="Warm-up samples left out." error={errors.startupMinutes}>
                <NumberInput value={draft.startupMinutes} onChange={(v) => set({ startupMinutes: v ?? 0 })} min={0} max={240} suffix="min" />
              </Field>
              <Field label="Minimum CPU request" error={errors.minCpu}>
                <NumberInput value={Math.round(draft.minCpu * 1000)} onChange={(v) => set({ minCpu: (v ?? 10) / 1000 })} min={1} max={64_000} step={5} suffix="m" />
              </Field>
              <Field label="Minimum memory request" error={errors.minMemory}>
                <NumberInput value={Math.round(draft.minMemory / MIB)} onChange={(v) => set({ minMemory: Math.round((v ?? 32) * MIB) })} min={1} max={2 ** 20} step={16} suffix="MiB" />
              </Field>
              <Field label="Latency-sensitive label" hint="key or key=value" error={errors.latencyLabel}>
                <Input value={draft.latencyLabel} onChange={(e) => set({ latencyLabel: e.target.value })} mono placeholder="latency-sensitive=true" />
              </Field>
              <Field label="Latency-sensitive CPU percentile" hint="Used when higher than the mode's.">
                <Select value={draft.latencyCpuPercentile} onChange={(e) => set({ latencyCpuPercentile: e.target.value as CpuPercentile })} options={CPU_PERCENTILES.map((p) => ({ value: p, label: p }))} />
              </Field>
            </FormGrid>
          </div>
        </SectionCard>

        <SectionCard title="Limits and guardrails" icon={<ShieldAlert />} description="Guardrails override the percentile: OOM kills and throttling raise memory and CPU whatever the mode says.">
          <FormGrid cols={4}>
            <Field label="CPU limits">
              <Select value={draft.cpuLimitPolicy} onChange={(e) => set({ cpuLimitPolicy: e.target.value as CpuLimitPolicy })} options={CPU_LIMIT_POLICIES.map((p) => ({ value: p, label: CPU_LIMIT_LABELS[p] }))} />
            </Field>
            <Field label="CPU limit ratio" hint={draft.cpuLimitPolicy === 'ratio' ? 'Limit = request × ratio.' : 'Used by policies that set ratio.'} error={errors.cpuLimitRatio}>
              <NumberInput value={draft.cpuLimitRatio} onChange={(v) => set({ cpuLimitRatio: v ?? 2 })} min={1} max={20} step={0.5} suffix="×" />
            </Field>
            <Field label="Memory limit margin" hint="Above the observed peak." error={errors.memoryLimitSafetyPct}>
              <NumberInput value={draft.memoryLimitSafetyPct} onChange={(v) => set({ memoryLimitSafetyPct: v ?? 0 })} min={0} max={200} suffix="%" />
            </Field>
            <Field label="Throttling threshold" hint="Throttled CFS periods above this raise CPU." error={errors.throttlingThresholdPct}>
              <NumberInput value={draft.throttlingThresholdPct} onChange={(v) => set({ throttlingThresholdPct: v ?? 10 })} min={0.1} max={100} step={1} suffix="%" />
            </Field>
          </FormGrid>
        </SectionCard>

        <SectionCard title="Idle workloads and nodes" icon={<Moon />} description="Idle workloads are suggested for scale-down to zero; nodes under both thresholds are idle and pools are consolidated to the packing target.">
          <FormGrid cols={4}>
            <Field label="Idle workload CPU" hint="Per pod, below this the whole time." error={errors.idleCpuCores}>
              <NumberInput value={Math.round(draft.idleCpuCores * 1000)} onChange={(v) => set({ idleCpuCores: (v ?? 0) / 1000 })} min={0} max={4000} step={5} suffix="m" />
            </Field>
            <Field label="Idle for at least" error={errors.idleDays}>
              <NumberInput value={draft.idleDays} onChange={(v) => set({ idleDays: v ?? 7 })} min={1} max={90} suffix="days" />
            </Field>
            <Field label="Idle node CPU" hint="Usage below." error={errors.nodeIdleCpuPct}>
              <NumberInput value={draft.nodeIdleCpuPct} onChange={(v) => set({ nodeIdleCpuPct: v ?? 0 })} min={0} max={100} suffix="%" />
            </Field>
            <Field label="Idle node memory" hint="Usage below." error={errors.nodeIdleMemPct}>
              <NumberInput value={draft.nodeIdleMemPct} onChange={(v) => set({ nodeIdleMemPct: v ?? 0 })} min={0} max={100} suffix="%" />
            </Field>
            <Field label="Target packing" hint="Requested share of pool capacity." error={errors.targetPackingPct}>
              <NumberInput value={draft.targetPackingPct} onChange={(v) => set({ targetPackingPct: v ?? 70 })} min={10} max={100} step={5} suffix="%" />
            </Field>
          </FormGrid>
        </SectionCard>

        <SectionCard
          title="Verification and paging"
          icon={<BellRing />}
          description="After a change is applied Opsvorn compares the same length of time before and after. A regression (OOM kills, throttling, restarts, slower or failing requests) opens a high-severity alert and can be reverted from the change."
        >
          <FormGrid cols={3}>
            <Field label="Watch for" error={errors.verificationHours}>
              <NumberInput value={draft.verificationHours} onChange={(v) => set({ verificationHours: v ?? 24 })} min={1} max={336} suffix="hours" />
            </Field>
            <Field label="Page" hint="Without one, the workload's own on-call service (from the service catalog or a matching name).">
              <Select
                value={draft.alertServiceId ?? ''}
                onChange={(e) => set({ alertServiceId: e.target.value || null })}
                placeholder="The workload's service"
                options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
              />
            </Field>
            <Field
              label="Also notify"
              aside={
                <Link to="/channels" className="text-xs text-accent-300 hover:underline">
                  Manage channels
                </Link>
              }
            >
              <MultiSelect
                options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
                value={draft.channelIds}
                onChange={(channelIds) => set({ channelIds })}
                placeholder={channels.isLoading ? 'Loading channels…' : 'No channels'}
                emptyText="No channels yet"
                disabled={!admin}
              />
            </Field>
          </FormGrid>
        </SectionCard>

        <SectionCard title="Pull requests" icon={<GitPullRequestArrow />} description="Draft keeps the pull request in Opsvorn for you to copy. GitHub opens it through the contents API, editing the files of the newest repository snapshot.">
          <div className="space-y-4">
            <SegmentedControl<Draft['pullRequest']['provider']>
              value={draft.pullRequest.provider}
              onChange={(provider) => setPr({ provider })}
              options={[
                { value: 'draft', label: 'Draft in Opsvorn' },
                { value: 'github', label: 'GitHub' },
              ]}
            />
            <FormGrid cols={4}>
              <Field label="Repository" hint="owner/repo" error={errors.repo}>
                <Input value={draft.pullRequest.repo} onChange={(e) => setPr({ repo: e.target.value })} mono placeholder="acme/deploy" />
              </Field>
              <Field label="Base branch" error={errors.baseBranch}>
                <Input value={draft.pullRequest.baseBranch} onChange={(e) => setPr({ baseBranch: e.target.value })} mono placeholder="main" />
              </Field>
              <Field label="API URL" hint="GitHub Enterprise: https://host/api/v3" error={errors.apiUrl}>
                <Input value={draft.pullRequest.apiUrl} onChange={(e) => setPr({ apiUrl: e.target.value })} mono placeholder="https://api.github.com" />
              </Field>
              <Field
                label="Token"
                hint="Contents and pull requests write. Stored encrypted; never shown again."
                aside={
                  saved.pullRequest.tokenSet && !clearToken ? (
                    <Badge tone="emerald">Set</Badge>
                  ) : clearToken ? (
                    <Badge tone="amber">Clears on save</Badge>
                  ) : null
                }
              >
                <div className="flex gap-1.5">
                  <Input
                    type="password"
                    autoComplete="off"
                    value={token}
                    onChange={(e) => {
                      setToken(e.target.value);
                      if (e.target.value) setClearToken(false);
                    }}
                    placeholder={saved.pullRequest.tokenSet ? '•••••••• (unchanged)' : 'ghp_…'}
                    className="min-w-0 flex-1"
                  />
                  {saved.pullRequest.tokenSet && !token && (
                    <Button variant="ghost" size="sm" onClick={() => setClearToken(!clearToken)}>
                      {clearToken ? 'Keep' : 'Clear'}
                    </Button>
                  )}
                </div>
              </Field>
            </FormGrid>
            {draft.pullRequest.provider === 'github' && (!draft.pullRequest.repo.trim() || (!saved.pullRequest.tokenSet && !token.trim()) || clearToken) && (
              <p className="text-xs text-amber-200/90">GitHub needs a repository and a token; until both are set, opening a pull request fails.</p>
            )}
          </div>
        </SectionCard>

        <SectionCard title="Automation" icon={<Bot />}>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,14rem)_1fr]">
            <Field label="Analyse every" error={errors.recomputeHours}>
              <NumberInput value={draft.recomputeHours} onChange={(v) => set({ recomputeHours: v ?? 24 })} min={1} max={168} suffix="hours" />
            </Field>
            <Toggle
              checked={draft.autoApply === 'dry_run'}
              onChange={(on) => set({ autoApply: on ? 'dry_run' : 'off' })}
              label="Dry-run auto-apply"
              description="Each run records low-risk, confident downsizes as proposed changes so you can see what auto-apply would do; nothing is changed in a cluster. Policies can turn it on or off for some workloads."
            />
          </div>
        </SectionCard>
      </fieldset>

      {admin && dirty && (
        <SaveFooter>
          <span className="mr-auto text-xs text-zinc-400">{invalid ? 'Fix the highlighted fields to save.' : `${Object.keys(patch).length === 1 ? 'One setting' : `${Object.keys(patch).length} settings`} changed.`}</span>
          <Button variant="ghost" onClick={reset} disabled={save.isPending}>
            Discard
          </Button>
          <Button variant="primary" icon={<Save />} loading={save.isPending} disabled={invalid} onClick={() => save.mutate(patch)}>
            Save settings
          </Button>
        </SaveFooter>
      )}
    </div>
  );
}

function SaveFooter({ children }: { children: ReactNode }) {
  return (
    <div data-bottom-bar className="sticky bottom-4 z-10 flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900/95 px-4 py-2.5 shadow-xl shadow-black/40 backdrop-blur">{children}</div>
  );
}
