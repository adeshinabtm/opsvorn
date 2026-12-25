import { CODE_SEVERITIES, type CodeSecSettings, type CodeSeverity } from '@shared/codesec';
import { BellRing, FolderX, RotateCcw, Save, ShieldAlert, ShieldCheck, Timer } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Field, FormGrid, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle, useTagDraft } from '../../components/form';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { useCodeSettings, useSaveCodeSettings } from './api';
import { CODE_SEV_META, CodeSecHeader } from './util';

const lines = (v: string[]) => v.join('\n');
const parseLines = (v: string) =>
  v
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

type Draft = Omit<CodeSecSettings, 'allowlist' | 'excludes'> & { allowPaths: string; allowPatterns: string; allowHashes: string; excludes: string };

const toDraft = (s: CodeSecSettings): Draft => ({
  gate: s.gate,
  sla: s.sla,
  alert: s.alert,
  productionEnvs: s.productionEnvs,
  allowPaths: lines(s.allowlist.paths),
  allowPatterns: lines(s.allowlist.patterns),
  allowHashes: lines(s.allowlist.hashes),
  excludes: lines(s.excludes),
});

const fromDraft = (d: Draft): CodeSecSettings => ({
  gate: d.gate,
  sla: d.sla,
  alert: d.alert,
  productionEnvs: d.productionEnvs,
  allowlist: { paths: parseLines(d.allowPaths), patterns: parseLines(d.allowPatterns), hashes: parseLines(d.allowHashes) },
  excludes: parseLines(d.excludes),
});

export default function Settings() {
  useDocumentTitle('Settings · Code security');
  const q = useCodeSettings();
  if (q.isLoading)
    return (
      <>
        <CodeSecHeader tab="settings" />
        <LoadingState />
      </>
    );
  if (q.error || !q.data)
    return (
      <>
        <CodeSecHeader tab="settings" />
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  return <SettingsForm settings={q.data} />;
}

function SettingsForm({ settings }: { settings: CodeSecSettings }) {
  const typing = useTagDraft();
  const isAdmin = useCan('admin');
  const save = useSaveCodeSettings();
  const services = useServices();
  const channels = useChannels();
  const [draft, setDraft] = useState<Draft>(() => toDraft(settings));
  useEffect(() => setDraft(toDraft(settings)), [settings]);
  const dirty = useMemo(() => JSON.stringify(fromDraft(draft)) !== JSON.stringify(fromDraft(toDraft(settings))), [draft, settings]);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const ro = !isAdmin;
  const notifyNeedsChannel = draft.alert.enabled && draft.alert.mode === 'notify' && !draft.alert.channelIds.length;
  const sevOptions = CODE_SEVERITIES.map((s) => ({ value: s, label: CODE_SEV_META[s].label }));
  return (
    <>
      <CodeSecHeader
        tab="settings"
        actions={
          isAdmin && (
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={!dirty} onClick={() => setDraft(toDraft(settings))}>
                Reset
              </Button>
              <Button size="sm" variant="primary" icon={<Save />} disabled={!(dirty || typing) || notifyNeedsChannel} loading={save.isPending} onClick={() => save.mutate(fromDraft(draft))}>
                Save changes
              </Button>
            </div>
          )
        }
      />
      {ro && <p className="-mt-2 mb-4 text-[13px] text-zinc-500">Only admins can change code security settings.</p>}
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <SectionCard title="CI gate" icon={<ShieldAlert />} description="The default policy for opsvorn-scan and the gate endpoint. CLI flags can tighten it per pipeline." bodyClassName="space-y-4 p-4">
          <Field label="Fail on severities">
            <MultiSelect
              disabled={ro}
              options={sevOptions}
              value={draft.gate.failOn}
              onChange={(v) => set('gate', { ...draft.gate, failOn: CODE_SEVERITIES.filter((s) => v.includes(s)) })}
              placeholder="Never fail on severity"
            />
          </Field>
          <Toggle
            checked={draft.gate.failOnSecrets}
            disabled={ro}
            onChange={(v) => set('gate', { ...draft.gate, failOnSecrets: v })}
            label="Fail on new secrets"
            description="Any newly committed credential fails the build, whatever its severity."
          />
          <Toggle
            checked={draft.gate.onlyNew}
            disabled={ro}
            onChange={(v) => set('gate', { ...draft.gate, onlyNew: v })}
            label="Only count new findings"
            description="Compare with the base branch so existing debt does not block unrelated changes."
          />
          <Toggle
            checked={draft.gate.productionOnly}
            disabled={ro}
            onChange={(v) => set('gate', { ...draft.gate, productionOnly: v })}
            label="Only production-reachable code"
            description="Ignore findings in code that APM has not seen serving production traffic. Secrets always count."
          />
        </SectionCard>

        <SectionCard title="Remediation SLAs" icon={<Timer />} description="Days to fix an open finding on a default branch, from when it was first seen. 0 turns the SLA off." bodyClassName="p-4">
          <FormGrid cols={2}>
            {CODE_SEVERITIES.map((s) => (
              <Field key={s} label={CODE_SEV_META[s].label} htmlFor={`sla-${s}`}>
                <NumberInput
                  id={`sla-${s}`}
                  value={draft.sla[s]}
                  min={0}
                  max={3650}
                  suffix="days"
                  disabled={ro}
                  onChange={(v) => set('sla', { ...draft.sla, [s]: Math.max(0, Math.min(3650, Math.round(v ?? 0))) })}
                />
              </Field>
            ))}
          </FormGrid>
        </SectionCard>

        <SectionCard
          title="Alerting"
          icon={<BellRing />}
          description="New findings on a default branch can page the on-call responder of the owning service or post to channels."
          bodyClassName="space-y-4 p-4"
        >
          <Toggle checked={draft.alert.enabled} disabled={ro} onChange={(v) => set('alert', { ...draft.alert, enabled: v })} label="Alert on new findings" />
          <Fieldset disabled={!draft.alert.enabled || ro}>
            <Field label="Delivery">
              <SegmentedControl
                size="sm"
                options={[
                  { value: 'page', label: 'Page on-call' },
                  { value: 'notify', label: 'Notify channels' },
                ]}
                value={draft.alert.mode}
                onChange={(v) => set('alert', { ...draft.alert, mode: v })}
              />
            </Field>
            <FormGrid cols={2}>
              <Field label="Minimum severity" htmlFor="alert-sev">
                <Select
                  id="alert-sev"
                  value={draft.alert.minSeverity}
                  onChange={(e) => set('alert', { ...draft.alert, minSeverity: e.target.value as CodeSeverity })}
                  options={sevOptions}
                />
              </Field>
              <Field label="Fallback on-call service" htmlFor="alert-svc" hint="Used when the repository maps to no service with an escalation policy.">
                <Select
                  id="alert-svc"
                  placeholder="None"
                  value={draft.alert.serviceId ?? ''}
                  onChange={(e) => set('alert', { ...draft.alert, serviceId: e.target.value || null })}
                  options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                />
              </Field>
            </FormGrid>
            <Field label="Notification channels" error={notifyNeedsChannel ? 'Choose at least one channel to notify' : undefined}>
              <MultiSelect
                disabled={!draft.alert.enabled || ro}
                options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
                value={draft.alert.channelIds}
                onChange={(v) => set('alert', { ...draft.alert, channelIds: v })}
                placeholder={draft.alert.mode === 'page' ? 'Optional, in addition to paging' : 'Choose channels'}
              />
            </Field>
            <Toggle
              checked={draft.alert.productionOnly}
              onChange={(v) => set('alert', { ...draft.alert, productionOnly: v })}
              label="Only code that serves production traffic"
              description="Secrets alert regardless: a leaked credential is exploitable wherever it sits."
            />
          </Fieldset>
        </SectionCard>

        <SectionCard title="Runtime context" icon={<ShieldCheck />} description="Spans from these environments mark code as reachable in production." bodyClassName="p-4">
          <Field label="Production environments" hint="Matched against the deployment.environment attribute of APM spans.">
            {ro ? (
              <span className="text-[13px] text-zinc-300">{draft.productionEnvs.join(', ')}</span>
            ) : (
              <TagInput value={draft.productionEnvs} onChange={(v) => set('productionEnvs', v)} placeholder="production…" max={20} />
            )}
          </Field>
        </SectionCard>

        <SectionCard title="Secrets allowlist" icon={<ShieldCheck />} description="Known-safe values and places. One entry per line." bodyClassName="space-y-4 p-4">
          <Field label="Paths" htmlFor="allow-paths" hint="Globs, for example docs/**/*.md or **/testdata/**">
            <Textarea id="allow-paths" mono rows={3} readOnly={ro} value={draft.allowPaths} onChange={(e) => set('allowPaths', e.target.value)} />
          </Field>
          <Field label="Value patterns" htmlFor="allow-patterns" hint="JavaScript regular expressions tested against the matched value, for example ^AKIA.*EXAMPLE$">
            <Textarea id="allow-patterns" mono rows={3} readOnly={ro} value={draft.allowPatterns} onChange={(e) => set('allowPatterns', e.target.value)} />
          </Field>
          <Field label="Value hashes" htmlFor="allow-hashes" hint="The keyed hash shown on a secret finding; the value itself is never needed.">
            <Textarea id="allow-hashes" mono rows={3} readOnly={ro} value={draft.allowHashes} onChange={(e) => set('allowHashes', e.target.value)} />
          </Field>
        </SectionCard>

        <SectionCard title="Excluded paths" icon={<FolderX />} description="Skipped by every scan, in addition to dependencies and build output. One glob per line." bodyClassName="p-4">
          <Textarea aria-label="Excluded paths" mono rows={5} readOnly={ro} value={draft.excludes} placeholder={'fixtures/**\n**/*.generated.ts'} onChange={(e) => set('excludes', e.target.value)} />
        </SectionCard>
      </div>
    </>
  );
}

function Fieldset({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  return (
    <fieldset disabled={disabled} className="space-y-4 disabled:opacity-50">
      {children}
    </fieldset>
  );
}
