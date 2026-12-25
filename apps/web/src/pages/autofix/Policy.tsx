// The autofix policy: what may start a fix, what a patch may touch, and who opens pull requests.
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Plus, RotateCcw, Save, ShieldAlert, Trash2, Undo2, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  AUTOFIX_SOURCE_LABELS,
  AUTOFIX_SOURCES,
  DEFAULT_DENIED_PATHS,
  type AutofixOpenRole,
  type AutofixOverview,
  type AutofixPolicy,
  type AutofixSource,
} from '@shared/autofix';
import { PageHeader, QueryState, SectionCard } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, NumberInput, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { AF_KEY, autofixApi, useAutofixOverview, useAutofixPolicy } from './api';
import { AutofixNav, Callout } from './parts';

const BRANCH_PREFIX_RE = /^(?!\/)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\-/]{1,60}$/;

function PolicyForm({ policy, overview, canEdit }: { policy: AutofixPolicy; overview: AutofixOverview | undefined; canEdit: boolean }) {
  const [draft, setDraft] = useState<AutofixPolicy>(policy);
  useEffect(() => setDraft(policy), [policy]);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(policy), [draft, policy]);
  const set = <K extends keyof AutofixPolicy>(k: K, v: AutofixPolicy[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const providers = useQuery({ queryKey: [...AF_KEY, 'ai-providers'], queryFn: autofixApi.aiSettings, enabled: canEdit, staleTime: 60_000 });
  const save = useAction((p: AutofixPolicy) => autofixApi.savePolicy(p), { invalidate: [AF_KEY], success: 'Autofix policy saved' });
  const available = new Map((overview?.sources ?? []).map((s) => [s.source, s.available]));
  const prefixError = BRANCH_PREFIX_RE.test(draft.branchPrefix) ? null : 'Use letters, digits, ".", "_", "-" and "/" (no "..", "//" or leading "/")';
  const mappingsError = draft.pathMappings.some((m) => !m.from.trim()) ? 'Every mapping needs a runtime prefix' : null;
  const invalid = Boolean(prefixError || mappingsError || !draft.maxFiles || !draft.maxLines);
  const ro = !canEdit;

  const providerOptions = [
    { value: '', label: 'Same as investigations' },
    ...(providers.data?.providers ?? []).filter((p) => p.enabled).map((p) => ({ value: p.id, label: `${p.name} · ${p.model}` })),
    ...(draft.providerId && !providers.data?.providers.some((p) => p.id === draft.providerId) ? [{ value: draft.providerId, label: 'Unknown provider' }] : []),
  ];

  return (
    <div className="space-y-5">
      {ro && (
        <Callout tone="sky" icon={<ShieldAlert />} title="Read only">
          Only admins can change the autofix policy.
        </Callout>
      )}
      <fieldset disabled={ro} className="space-y-5">
        <SectionCard title="Sessions" description="Whether fixes can start, and from which signals.">
          <div className="space-y-4">
            <Toggle checked={draft.enabled} onChange={(v) => set('enabled', v)} disabled={ro} label="Autofix is on" description="When off, no new fix sessions start. Existing pull requests are still followed." />
            <Field label="Sources" hint="Signals that can start a fix session. Sources whose area is not available here cannot start sessions on their own.">
              <div className="grid gap-2 sm:grid-cols-3">
                {AUTOFIX_SOURCES.map((s: AutofixSource) => (
                  <Checkbox
                    key={s}
                    disabled={ro}
                    checked={draft.sources.includes(s)}
                    onChange={(on) => set('sources', on ? [...draft.sources, s] : draft.sources.filter((x) => x !== s))}
                    label={
                      <span className={available.get(s) === false ? 'text-zinc-500' : 'text-zinc-200'}>
                        {AUTOFIX_SOURCE_LABELS[s]}
                        {available.get(s) === false && <span className="text-[11px] text-zinc-600"> (not available)</span>}
                      </span>
                    }
                  />
                ))}
              </div>
            </Field>
            <Toggle
              checked={draft.postToIncident}
              onChange={(v) => set('postToIncident', v)}
              disabled={ro}
              label="Post to the incident"
              description="Add the root cause and the pull request to the timeline of the incident the session is linked to."
            />
          </div>
        </SectionCard>

        <SectionCard title="Pull requests" description="When a validated patch becomes a draft pull request.">
          <div className="space-y-4">
            <Toggle
              checked={draft.suggestOnly}
              onChange={(v) => set('suggestOnly', v)}
              disabled={ro}
              label="Suggest only"
              description="Explain and propose patches, never open pull requests."
            />
            <Toggle
              checked={draft.requireApproval}
              onChange={(v) => set('requireApproval', v)}
              disabled={ro || draft.suggestOnly}
              label="Require approval"
              description="A person approves every patch before its draft pull request opens (recommended)."
            />
            {!draft.requireApproval && !draft.suggestOnly && (
              <Callout tone="amber" icon={<ShieldAlert />} title="Draft pull requests open without approval">
                Validated patches go straight to draft pull requests. They are never merged automatically.
              </Callout>
            )}
            <FormGrid>
              <Field label="Who approves" hint="The lowest role that can approve patches and open pull requests.">
                <SegmentedControl<AutofixOpenRole>
                  value={draft.openRole}
                  onChange={(v) => !ro && set('openRole', v)}
                  options={[
                    { value: 'responder', label: 'Responders' },
                    { value: 'admin', label: 'Admins' },
                  ]}
                />
              </Field>
              <Field label="Repositories" hint="Globs of repositories that may receive pull requests, such as acme/*. Empty: any.">
                <TagInput value={draft.repos} onChange={(v) => set('repos', v)} placeholder="acme/*" max={100} />
              </Field>
              <Field label="Branch prefix" error={prefixError}>
                <Input mono value={draft.branchPrefix} onChange={(e) => set('branchPrefix', e.target.value)} />
              </Field>
              <Field label="Labels" hint="Added to every pull request (at most 10).">
                <TagInput value={draft.labels} onChange={(v) => set('labels', v)} placeholder="opsvorn-autofix" max={10} />
              </Field>
            </FormGrid>
            <Toggle
              checked={draft.quarantineFlaky}
              onChange={(v) => set('quarantineFlaky', v)}
              disabled={ro}
              label="Quarantine flaky tests"
              description="When the fix for a flaky test opens, quarantine the test in CI visibility until the fix merges."
            />
          </div>
        </SectionCard>

        <SectionCard title="Patch limits" description="Every patch is checked against these before anyone sees it.">
          <div className="space-y-4">
            <FormGrid>
              <Field label="Most files a patch may change">
                <NumberInput value={draft.maxFiles} onChange={(v) => set('maxFiles', v ?? 0)} min={1} max={50} disabled={ro} />
              </Field>
              <Field label="Most changed lines" hint="Added plus removed lines.">
                <NumberInput value={draft.maxLines} onChange={(v) => set('maxLines', v ?? 0)} min={1} max={5000} disabled={ro} />
              </Field>
            </FormGrid>
            <Field
              label="Denied paths"
              hint="Globs a patch must never touch: secrets, CI configuration and lock files by default."
              aside={
                canEdit && (
                  <Button size="xs" variant="ghost" icon={<RotateCcw />} onClick={() => set('deniedPaths', [...DEFAULT_DENIED_PATHS])}>
                    Defaults
                  </Button>
                )
              }
            >
              <TagInput value={draft.deniedPaths} onChange={(v) => set('deniedPaths', v)} placeholder="**/migrations/**" max={200} />
            </Field>
          </div>
        </SectionCard>

        <SectionCard title="AI model" description="Offline fixers always run first and need no model.">
          <div className="space-y-4">
            <Toggle
              checked={draft.useModel}
              onChange={(v) => set('useModel', v)}
              disabled={ro}
              label="Ask the model when no offline fixer applies"
              description="Uses the assistant's provider, with the same redaction of secrets and personal data."
            />
            {canEdit && (
              <Field label="Provider" hint="Configure providers under Assistant, Settings.">
                <Select value={draft.providerId ?? ''} onChange={(e) => set('providerId', e.target.value || null)} options={providerOptions} disabled={!draft.useModel} />
              </Field>
            )}
          </div>
        </SectionCard>

        <SectionCard
          title="Path mappings"
          description="Rewrite runtime paths from stack traces to repository paths, such as /app/ to services/checkout/."
          actions={
            canEdit && (
              <Button size="sm" icon={<Plus />} onClick={() => set('pathMappings', [...draft.pathMappings, { from: '', to: '' }])} disabled={draft.pathMappings.length >= 50}>
                Add mapping
              </Button>
            )
          }
        >
          {draft.pathMappings.length ? (
            <div className="space-y-2">
              {draft.pathMappings.map((m, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input
                    mono
                    aria-label="Runtime prefix"
                    value={m.from}
                    placeholder="/app/"
                    onChange={(e) => set('pathMappings', draft.pathMappings.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))}
                  />
                  <ArrowRight className="size-4 shrink-0 text-zinc-600" />
                  <Input
                    mono
                    aria-label="Repository prefix"
                    value={m.to}
                    placeholder="services/checkout/"
                    onChange={(e) => set('pathMappings', draft.pathMappings.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))}
                  />
                  {canEdit && (
                    <IconButton label="Remove mapping" onClick={() => set('pathMappings', draft.pathMappings.filter((_, j) => j !== i))}>
                      <Trash2 />
                    </IconButton>
                  )}
                </div>
              ))}
              {mappingsError && <p className="text-xs text-rose-400">{mappingsError}</p>}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No mappings. Opsvorn matches runtime paths to repository files by their longest common suffix.</p>
          )}
        </SectionCard>
      </fieldset>

      {canEdit && dirty && (
        <div data-bottom-bar className="sticky bottom-4 z-20 mx-auto mt-5 flex w-full max-w-xl items-center gap-3 rounded-xl border border-white/10 bg-zinc-900/95 px-4 py-2.5 shadow-2xl shadow-black/50 backdrop-blur">
          <span className="text-[13px] text-zinc-300">You have unsaved changes</span>
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="ghost" icon={<Undo2 />} disabled={save.isPending} onClick={() => setDraft(policy)}>
              Discard
            </Button>
            <Button size="sm" variant="primary" icon={<Save />} disabled={invalid} loading={save.isPending} onClick={() => save.mutate(draft)}>
              Save policy
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function PolicyPage() {
  useDocumentTitle('Autofix policy');
  const policy = useAutofixPolicy();
  const overview = useAutofixOverview();
  const canEdit = useCan('admin');
  return (
    <div>
      <PageHeader icon={<Wand2 />} title="Autofix" description="What may start a fix, what a patch may touch, and who decides when a draft pull request opens." />
      <AutofixNav />
      <QueryState query={policy}>{(p) => <PolicyForm policy={p} overview={overview.data} canEdit={canEdit} />}</QueryState>
    </div>
  );
}
