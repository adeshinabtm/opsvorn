import { Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  CPU_LIMIT_POLICIES,
  CPU_PERCENTILES,
  DEFAULT_OPT_SETTINGS,
  MEMORY_PERCENTILES,
  MODE_DEFAULTS,
  MODE_LABELS,
  OPT_MODES,
  displayCpu,
  displayMemory,
  type CpuLimitPolicy,
  type CpuPercentile,
  type MemoryPercentile,
  type OptMode,
  type OptPolicy,
  type OptPolicyInput,
  type OptSettings,
  type PolicyMatch,
} from '@shared/optimization';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, Select, TagInput, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { OPT_KEY, optApi, useOptPolicies, useOptSettings, usePolicyPreview } from './api';
import { CPU_LIMIT_LABELS, OptNav, RunNowButton, workloadHref } from './parts';

const MIB = 2 ** 20;

const toInput = ({ id: _id, createdAt: _c, updatedAt: _u, ...rest }: OptPolicy): OptPolicyInput => rest;

/** Drops empty conditions so "no conditions" means every workload. */
function cleanMatch(m: PolicyMatch): PolicyMatch {
  const out: PolicyMatch = {};
  for (const k of ['clusters', 'namespaces', 'workloads'] as const) if (m[k]?.length) out[k] = m[k];
  const labels = Object.fromEntries(Object.entries(m.labels ?? {}).filter(([k]) => k.trim()));
  if (Object.keys(labels).length) out.labels = labels;
  return out;
}

function matchSummary(m: PolicyMatch): string {
  const parts: string[] = [];
  if (m.clusters?.length) parts.push(`cluster ${m.clusters.join(', ')}`);
  if (m.namespaces?.length) parts.push(`namespace ${m.namespaces.join(', ')}`);
  if (m.workloads?.length) parts.push(`workload ${m.workloads.join(', ')}`);
  for (const [k, v] of Object.entries(m.labels ?? {})) parts.push(`${k}=${v}`);
  return parts.length ? parts.join(' · ') : 'Every workload';
}

/** The overrides a policy sets, as short chips. */
function overrideChips(p: OptPolicyInput): string[] {
  const sizing = (label: string, percentile: string | null, headroom: number | null) =>
    percentile || headroom !== null ? [label, percentile, headroom !== null ? `+${headroom}%` : null].filter(Boolean).join(' ') : null;
  const out: string[] = [];
  if (p.mode) out.push(MODE_LABELS[p.mode]);
  for (const s of [sizing('CPU', p.cpuPercentile, p.cpuHeadroomPct), sizing('Memory', p.memoryPercentile, p.memoryHeadroomPct)]) if (s) out.push(s);
  if (p.minCpu !== null) out.push(`Min CPU ${displayCpu(p.minCpu)}`);
  if (p.minMemory !== null) out.push(`Min memory ${displayMemory(p.minMemory)}`);
  if (p.cpuLimitPolicy) out.push(p.cpuLimitPolicy === 'ratio' ? `CPU limit ×${p.cpuLimitRatio ?? '…'}` : p.cpuLimitPolicy === 'none' ? 'No CPU limits' : 'Keep CPU limits');
  else if (p.cpuLimitRatio !== null) out.push(`CPU limit ratio ×${p.cpuLimitRatio}`);
  return out;
}

export default function Policies() {
  useDocumentTitle('Policies · Optimization');
  const can = useCan('responder');
  const list = useOptPolicies();
  const settings = useOptSettings().data ?? DEFAULT_OPT_SETTINGS;
  const [editing, setEditing] = useState<OptPolicy | 'new' | null>(null);
  const toggle = useAction((p: OptPolicy) => optApi.updatePolicy(p.id, { ...toInput(p), enabled: !p.enabled }), {
    invalidate: [[...OPT_KEY]],
    success: (p) => `${p.name} ${p.enabled ? 'enabled' : 'disabled'}; it applies from the next analysis run`,
  });
  const remove = useAction((p: OptPolicy) => optApi.deletePolicy(p.id), { invalidate: [[...OPT_KEY]], success: 'Policy deleted' });
  const policies = list.data?.policies;

  const askDelete = async (p: OptPolicy) => {
    const ok = await confirmDialog({
      title: `Delete "${p.name}"?`,
      message: 'Matching workloads go back to the global settings at the next analysis run.',
      confirmLabel: 'Delete policy',
      danger: true,
    });
    if (ok) remove.mutate(p);
  };

  return (
    <>
      <PageHeader
        icon={<ShieldCheck />}
        title="Policies"
        description="Override the global settings for some workloads: a different mode, percentile, headroom or floor, CPU limit handling, dry-run auto-apply, or leave them out entirely. The enabled policy with the lowest priority number that matches wins."
        actions={
          <>
            <RunNowButton />
            {can && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                New policy
              </Button>
            )}
          </>
        }
      />
      <OptNav />
      {policies ? (
        policies.length ? (
          <Card>
            <Table>
              <THead>
                <TH className="w-20">Priority</TH>
                <TH>Policy</TH>
                <TH>Effect</TH>
                <TH>Auto-apply</TH>
                <TH className="w-24">Enabled</TH>
                <TH className="w-20" />
              </THead>
              <tbody>
                {policies.map((p) => (
                  <TR key={p.id} className={p.enabled ? undefined : 'opacity-60'}>
                    <TD className="tabular text-zinc-400">{p.priority}</TD>
                    <TD className="max-w-80">
                      <div className="font-medium text-zinc-100">{p.name}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-500" title={matchSummary(p.match)}>
                        {matchSummary(p.match)}
                      </div>
                    </TD>
                    <TD>
                      <div className="flex flex-wrap gap-1">
                        {p.exclude ? (
                          <Badge tone="rose">Excluded from recommendations</Badge>
                        ) : overrideChips(p).length ? (
                          overrideChips(p).map((c) => (
                            <Badge key={c} tone="neutral">
                              {c}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-xs text-zinc-500">Global settings</span>
                        )}
                      </div>
                    </TD>
                    <TD>{p.autoApply === 'dry_run' ? <Badge tone="sky">Dry run</Badge> : <span className="text-xs text-zinc-500">Off</span>}</TD>
                    <TD>
                      <Toggle size="sm" checked={p.enabled} disabled={!can || toggle.isPending} onChange={() => toggle.mutate(p)} />
                    </TD>
                    <TD className="text-right">
                      {can && (
                        <div className="flex justify-end gap-0.5">
                          <IconButton label="Edit policy" size="sm" onClick={() => setEditing(p)}>
                            <Pencil />
                          </IconButton>
                          <IconButton label="Delete policy" size="sm" onClick={() => void askDelete(p)}>
                            <Trash2 />
                          </IconButton>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </Card>
        ) : (
          <Card>
            <EmptyState
              icon={<ShieldCheck />}
              title="No policies yet"
              description="Every workload uses the global settings. Add a policy to exclude system namespaces, give latency-critical services more headroom, or let a team's staging workloads record dry-run changes."
              action={
                can && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                    New policy
                  </Button>
                )
              }
            />
          </Card>
        )
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <LoadingState />
      )}
      {editing && <PolicyEditor key={editing === 'new' ? 'new' : editing.id} policy={editing === 'new' ? null : editing} settings={settings} onClose={() => setEditing(null)} />}
    </>
  );
}

const BLANK: OptPolicyInput = {
  name: '',
  enabled: true,
  priority: 100,
  match: {},
  exclude: false,
  mode: null,
  cpuPercentile: null,
  memoryPercentile: null,
  cpuHeadroomPct: null,
  memoryHeadroomPct: null,
  minCpu: null,
  minMemory: null,
  cpuLimitPolicy: null,
  cpuLimitRatio: null,
  autoApply: 'off',
};

function PolicyEditor({ policy, settings, onClose }: { policy: OptPolicy | null; settings: OptSettings; onClose: () => void }) {
  const [draft, setDraft] = useState<OptPolicyInput>(() => (policy ? toInput(policy) : BLANK));
  const set = (patch: Partial<OptPolicyInput>) => setDraft((d) => ({ ...d, ...patch }));
  const setMatch = (patch: Partial<PolicyMatch>) => setDraft((d) => ({ ...d, match: { ...d.match, ...patch } }));
  const match = useMemo(() => cleanMatch(draft.match), [draft.match]);
  const previewMatch = useDebounced(match, 350);
  const preview = usePolicyPreview(previewMatch);

  const mode: OptMode = draft.mode ?? settings.mode;
  const d = MODE_DEFAULTS[mode];
  const limitPolicy = draft.cpuLimitPolicy ?? settings.cpuLimitPolicy;

  const problem = !draft.name.trim()
    ? 'Give the policy a name'
    : !Number.isInteger(draft.priority) || draft.priority < 0 || draft.priority > 100_000
      ? 'Priority is a whole number from 0 to 100000'
      : [draft.cpuHeadroomPct, draft.memoryHeadroomPct].some((v) => v !== null && (v < 0 || v > 500))
        ? 'Headroom is between 0% and 500%'
        : draft.minCpu !== null && (draft.minCpu < 0 || draft.minCpu > 256)
          ? 'Minimum CPU is at most 256 cores'
          : draft.minMemory !== null && (draft.minMemory < 0 || draft.minMemory > 2 ** 40)
            ? 'Minimum memory is at most 1 TiB'
            : draft.cpuLimitRatio !== null && (draft.cpuLimitRatio < 1 || draft.cpuLimitRatio > 20)
              ? 'The CPU limit ratio is between 1 and 20'
              : null;

  const save = useAction(() => (policy ? optApi.updatePolicy(policy.id, { ...draft, name: draft.name.trim(), match }) : optApi.createPolicy({ ...draft, name: draft.name.trim(), match })), {
    invalidate: [[...OPT_KEY]],
    success: policy ? 'Policy saved; it applies from the next analysis run' : 'Policy created; it applies from the next analysis run',
    onSuccess: onClose,
  });
  const p = preview.data;

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<ShieldCheck />}
      title={policy ? 'Edit policy' : 'New policy'}
      description="Empty fields inherit the global settings and the mode's defaults."
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={Boolean(problem)}>
            {policy ? 'Save policy' : 'Create policy'}
          </Button>
        </>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <div className="space-y-5">
          <FormGrid cols={2}>
            <Field label="Name" required>
              <Input value={draft.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} placeholder="Payments: performance" autoFocus />
            </Field>
            <Field label="Priority" hint="Lower numbers win when several policies match.">
              <NumberInput value={draft.priority} onChange={(v) => set({ priority: v ?? 100 })} min={0} max={100_000} step={10} />
            </Field>
          </FormGrid>

          <div className="space-y-3 rounded-lg border border-zinc-800 p-4">
            <div>
              <div className="text-[13px] font-semibold text-zinc-100">Applies to</div>
              <p className="mt-0.5 text-xs text-zinc-500">Every condition must match. Names take globs such as payments-* or *-worker. No conditions matches every workload.</p>
            </div>
            <FormGrid cols={3}>
              <Field label="Clusters">
                <TagInput value={draft.match.clusters ?? []} onChange={(clusters) => setMatch({ clusters })} placeholder="shop-prod" max={50} />
              </Field>
              <Field label="Namespaces">
                <TagInput value={draft.match.namespaces ?? []} onChange={(namespaces) => setMatch({ namespaces })} placeholder="payments-*" max={50} />
              </Field>
              <Field label="Workloads">
                <TagInput value={draft.match.workloads ?? []} onChange={(workloads) => setMatch({ workloads })} placeholder="*-worker" max={50} />
              </Field>
            </FormGrid>
            <Field label="Labels" hint="Workload labels that must be equal.">
              <KeyValueEditor value={draft.match.labels} onChange={(labels) => setMatch({ labels })} keyPlaceholder="team" valuePlaceholder="payments" addLabel="Add label" />
            </Field>
          </div>

          <Toggle
            checked={draft.exclude}
            onChange={(exclude) => set({ exclude })}
            label="Exclude matching workloads"
            description="No recommendations for them at all, for example kube-system, operators or workloads managed by a VPA."
          />

          {!draft.exclude && (
            <>
              <FormGrid cols={3}>
                <Field label="Mode">
                  <Select
                    value={draft.mode ?? ''}
                    onChange={(e) => set({ mode: (e.target.value || null) as OptMode | null })}
                    placeholder={`Inherit (${MODE_LABELS[settings.mode]})`}
                    options={OPT_MODES.map((m) => ({ value: m, label: MODE_LABELS[m] }))}
                  />
                </Field>
                <Field label="CPU percentile">
                  <Select
                    value={draft.cpuPercentile ?? ''}
                    onChange={(e) => set({ cpuPercentile: (e.target.value || null) as CpuPercentile | null })}
                    placeholder={`Inherit (${d.cpuPercentile})`}
                    options={CPU_PERCENTILES.map((x) => ({ value: x, label: x }))}
                  />
                </Field>
                <Field label="Memory percentile">
                  <Select
                    value={draft.memoryPercentile ?? ''}
                    onChange={(e) => set({ memoryPercentile: (e.target.value || null) as MemoryPercentile | null })}
                    placeholder={`Inherit (${d.memoryPercentile})`}
                    options={MEMORY_PERCENTILES.map((x) => ({ value: x, label: x }))}
                  />
                </Field>
                <Field label="CPU headroom">
                  <NumberInput value={draft.cpuHeadroomPct} onChange={(cpuHeadroomPct) => set({ cpuHeadroomPct })} min={0} max={500} step={5} suffix="%" placeholder={`${Math.round(d.cpuHeadroom * 100)}`} />
                </Field>
                <Field label="Memory headroom">
                  <NumberInput
                    value={draft.memoryHeadroomPct}
                    onChange={(memoryHeadroomPct) => set({ memoryHeadroomPct })}
                    min={0}
                    max={500}
                    step={5}
                    suffix="%"
                    placeholder={`${Math.round(d.memoryHeadroom * 100)}`}
                  />
                </Field>
                <div />
                <Field label="Minimum CPU request">
                  <NumberInput
                    value={draft.minCpu === null ? null : Math.round(draft.minCpu * 1000)}
                    onChange={(v) => set({ minCpu: v === null ? null : v / 1000 })}
                    min={0}
                    max={256_000}
                    step={10}
                    suffix="m"
                    placeholder={`${Math.round(settings.minCpu * 1000)}`}
                  />
                </Field>
                <Field label="Minimum memory request">
                  <NumberInput
                    value={draft.minMemory === null ? null : Math.round(draft.minMemory / MIB)}
                    onChange={(v) => set({ minMemory: v === null ? null : Math.round(v * MIB) })}
                    min={0}
                    max={2 ** 20}
                    step={16}
                    suffix="MiB"
                    placeholder={`${Math.round(settings.minMemory / MIB)}`}
                  />
                </Field>
                <div />
                <Field label="CPU limits" className="sm:col-span-2">
                  <Select
                    value={draft.cpuLimitPolicy ?? ''}
                    onChange={(e) => set({ cpuLimitPolicy: (e.target.value || null) as CpuLimitPolicy | null })}
                    placeholder={`Inherit (${CPU_LIMIT_LABELS[settings.cpuLimitPolicy]})`}
                    options={CPU_LIMIT_POLICIES.map((x) => ({ value: x, label: CPU_LIMIT_LABELS[x] }))}
                  />
                </Field>
                {limitPolicy === 'ratio' && (
                  <Field label="Limit ratio">
                    <NumberInput value={draft.cpuLimitRatio} onChange={(cpuLimitRatio) => set({ cpuLimitRatio })} min={1} max={20} step={0.5} suffix="×" placeholder={`${settings.cpuLimitRatio}`} />
                  </Field>
                )}
              </FormGrid>
              <Toggle
                checked={draft.autoApply === 'dry_run'}
                onChange={(on) => set({ autoApply: on ? 'dry_run' : 'off' })}
                label="Dry-run auto-apply"
                description="Each analysis records low-risk, confident downsizes of matching workloads as proposed changes, so you can review what auto-apply would do. Nothing is changed in the cluster. Overrides the global auto-apply setting for these workloads."
              />
            </>
          )}
          <Toggle checked={draft.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" />
        </div>

        <aside className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
          <div className="text-[13px] font-semibold text-zinc-100">Matching workloads</div>
          {p ? (
            <>
              <div className="flex items-baseline gap-1.5">
                <span className="tabular text-2xl font-semibold text-zinc-50">{p.matched}</span>
                <span className="text-xs text-zinc-500">of {pluralize(p.total, 'analysed workload')}</span>
              </div>
              {p.total === 0 ? (
                <p className="text-xs text-zinc-500">Nothing has been analysed yet, so there is nothing to match against.</p>
              ) : p.sample.length ? (
                <ul className="max-h-80 space-y-1 overflow-y-auto text-xs">
                  {p.sample.map((w) => (
                    <li key={w.id} className="truncate">
                      <Link to={workloadHref(w.id)} target="_blank" className="text-zinc-300 hover:text-accent-300 hover:underline">
                        {w.namespace}/{w.name}
                      </Link>
                      <span className="text-zinc-600">
                        {' '}
                        · {w.kind} · {w.cluster}
                      </span>
                    </li>
                  ))}
                  {p.matched > p.sample.length && <li className="text-zinc-500">and {p.matched - p.sample.length} more</li>}
                </ul>
              ) : (
                <p className="text-xs text-amber-200/90">No analysed workload matches these conditions.</p>
              )}
            </>
          ) : preview.error ? (
            <p className="text-xs text-rose-300">Could not preview the match.</p>
          ) : (
            <LoadingState label="Matching…" />
          )}
          <p className="mt-auto border-t border-zinc-800 pt-3 text-[11px] leading-relaxed text-zinc-500">
            {draft.exclude
              ? 'Matching workloads are left out of recommendations at the next run.'
              : `Requests for matching workloads come from CPU ${draft.cpuPercentile ?? d.cpuPercentile} + ${draft.cpuHeadroomPct ?? Math.round(d.cpuHeadroom * 100)}% and memory ${draft.memoryPercentile ?? d.memoryPercentile} + ${draft.memoryHeadroomPct ?? Math.round(d.memoryHeadroom * 100)}%, never below ${displayCpu(draft.minCpu ?? settings.minCpu)} and ${displayMemory(draft.minMemory ?? settings.minMemory)}.`}{' '}
            A policy with a lower priority number that also matches takes precedence.
          </p>
        </aside>
      </div>
    </Modal>
  );
}
