import { Archive, Info, RotateCcw, Save } from 'lucide-react';
import { useState } from 'react';
import type { FlagDetail, FlagVariation } from '@shared/flags';
import { CopyField, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Button } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useServices, useUsers } from '../../lib/hooks';
import { flagsApi, FLAGS, useFlagList, type FlagSettingsInput } from './api';
import { draftsOf, parseDrafts, VariationSelect, VariationsEditor, type VariationDraft } from './editors';
import { stableJson } from './parts';

interface Draft {
  name: string;
  description: string;
  tags: string[];
  ownerId: string;
  serviceId: string;
  temporary: boolean;
  clientSide: boolean;
  variations: VariationDraft[];
  on: string;
  off: string;
}

const draftOf = (f: FlagDetail): Draft => ({
  name: f.name,
  description: f.description,
  tags: f.tags,
  ownerId: f.owner?.id ?? '',
  serviceId: f.serviceId ?? '',
  temporary: f.temporary,
  clientSide: f.clientSide,
  variations: draftsOf(f.type, f.variations),
  on: f.defaultOnVariation,
  off: f.defaultOffVariation,
});

const FIELD_LABELS: Record<keyof FlagSettingsInput, string> = {
  name: 'name',
  description: 'description',
  tags: 'tags',
  ownerId: 'owner',
  serviceId: 'service',
  temporary: 'temporary',
  clientSide: 'client-side',
  guard: 'guard',
  variations: 'variations',
  defaultOnVariation: 'default when on',
  defaultOffVariation: 'default when off',
};

const comparable = (vs: FlagVariation[]) => vs.map((v) => ({ key: v.key, value: v.value, name: v.name || undefined }));

/** The changed fields only, so concurrent edits of other fields are not overwritten. */
function patchOf(flag: FlagDetail, d: Draft, variations: FlagVariation[]): FlagSettingsInput {
  const p: FlagSettingsInput = {};
  if (d.name.trim() !== flag.name) p.name = d.name.trim();
  if (d.description !== flag.description) p.description = d.description;
  if (stableJson(d.tags) !== stableJson(flag.tags)) p.tags = d.tags;
  if (d.ownerId !== (flag.owner?.id ?? '')) p.ownerId = d.ownerId || null;
  if (d.serviceId !== (flag.serviceId ?? '')) p.serviceId = d.serviceId || null;
  if (d.temporary !== flag.temporary) p.temporary = d.temporary;
  if (d.clientSide !== flag.clientSide) p.clientSide = d.clientSide;
  if (stableJson(comparable(variations)) !== stableJson(comparable(flag.variations))) {
    // Descriptions are not edited here; keep them on the variations that stay.
    p.variations = variations.map((v) => {
      const old = flag.variations.find((o) => o.key === v.key);
      return old?.description ? { ...v, description: old.description } : v;
    });
  }
  if (d.on !== flag.defaultOnVariation) p.defaultOnVariation = d.on;
  if (d.off !== flag.defaultOffVariation) p.defaultOffVariation = d.off;
  return p;
}

export function FlagSettings({ flag, canEdit }: { flag: FlagDetail; canEdit: boolean }) {
  const users = useUsers();
  const services = useServices();
  const all = useFlagList(false);
  const [base, setBase] = useState(flag);
  const [draft, setDraft] = useState(() => draftOf(flag));
  const parsed = parseDrafts(flag.type, draft.variations);
  const patch = parsed.error ? null : patchOf(base, draft, parsed.variations);
  const dirty = parsed.error !== null || (patch !== null && Object.keys(patch).length > 0);
  // Follow server updates while the form is untouched.
  if (flag.version !== base.version) {
    setBase(flag);
    if (!dirty) setDraft(draftOf(flag));
  }
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }));
  const save = useAction(() => flagsApi.update(flag.key, patch ?? {}), {
    invalidate: [FLAGS],
    success: 'Settings saved',
    onSuccess: (f) => {
      setBase(f);
      setDraft(draftOf(f));
    },
  });
  const archive = useAction(() => flagsApi.archive(flag.key), { invalidate: [FLAGS], success: (f) => `Archived ${f.key}` });
  const confirmArchive = async () => {
    const ok = await confirmDialog({
      title: `Archive ${flag.name}?`,
      message: 'SDKs stop receiving it and get FLAG_NOT_FOUND, so code falls back to its default value. Pending changes and rollouts are cancelled. You can restore it later.',
      confirmLabel: 'Archive',
      danger: true,
    });
    if (ok) archive.mutate();
  };

  const validVariations = parsed.error ? base.variations : parsed.variations;
  const varKeys = new Set(validVariations.map((v) => v.key));
  const removed = base.variations.filter((v) => !varKeys.has(v.key)).map((v) => v.key);
  const tagSuggestions = all.data?.tags ?? [];
  const disabled = !canEdit;

  return (
    <div className="space-y-4 pb-16">
      <SectionCard title="General" bodyClassName="space-y-4 p-4">
        <FormGrid>
          <Field label="Name" required>
            <Input value={draft.name} disabled={disabled} onChange={(e) => set({ name: e.target.value })} maxLength={200} />
          </Field>
          <Field label="Key" hint="Keys cannot change; create a new flag to rename one.">
            <CopyField value={flag.key} />
          </Field>
        </FormGrid>
        <Field label="Description">
          <Textarea rows={2} value={draft.description} disabled={disabled} onChange={(e) => set({ description: e.target.value })} placeholder="What does this flag control?" maxLength={2000} />
        </Field>
        <FormGrid cols={3}>
          <Field label="Owner" hint="Gets the cleanup reminders.">
            <Select
              value={draft.ownerId}
              disabled={disabled}
              onChange={(e) => set({ ownerId: e.target.value })}
              placeholder="Nobody"
              options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name || u.email }))}
            />
          </Field>
          <Field label="Service" hint="The release guard pages its on-call.">
            <Select
              value={draft.serviceId}
              disabled={disabled}
              onChange={(e) => set({ serviceId: e.target.value })}
              placeholder="None"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field label="Tags">
            {disabled ? (
              <div className="flex min-h-8 flex-wrap items-center gap-1 text-xs text-zinc-400">{draft.tags.length ? draft.tags.join(', ') : '—'}</div>
            ) : (
              <TagInput value={draft.tags} onChange={(tags) => set({ tags })} suggestions={tagSuggestions} />
            )}
          </Field>
        </FormGrid>
        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle
            checked={draft.temporary}
            disabled={disabled}
            onChange={(temporary) => set({ temporary })}
            label="Temporary"
            description="A release flag: listed in Cleanup once it serves one variation everywhere."
          />
          <Toggle
            checked={draft.clientSide}
            disabled={disabled}
            onChange={(clientSide) => set({ clientSide })}
            label="Client-side"
            description="Browser and mobile SDK keys can evaluate it; its variation values are visible to end users."
          />
        </div>
      </SectionCard>

      <SectionCard
        title="Variations"
        description={`${pluralize(validVariations.length, 'variation')} of type ${flag.type}. Targeting refers to variations by key.`}
        bodyClassName="space-y-4 p-4"
      >
        <Field error={parsed.error}>
          <VariationsEditor type={flag.type} drafts={draft.variations} disabled={disabled} onChange={(variations) => set({ variations })} />
        </Field>
        {removed.length > 0 && (
          <p className="flex items-start gap-2 text-xs text-amber-200">
            <Info className="mt-px size-3.5 shrink-0" />
            Removing {removed.map((k) => `"${k}"`).join(', ')}: saving fails while any environment, rollout or dependent flag still serves it.
          </p>
        )}
        <FormGrid>
          <Field label="Default when on" hint="The default rule of new environments.">
            <VariationSelect variations={validVariations} value={varKeys.has(draft.on) ? draft.on : ''} disabled={disabled} onChange={(on) => set({ on })} placeholder="Choose…" />
          </Field>
          <Field label="Default when off" hint="What new environments serve while off.">
            <VariationSelect variations={validVariations} value={varKeys.has(draft.off) ? draft.off : ''} disabled={disabled} onChange={(off) => set({ off })} placeholder="Choose…" />
          </Field>
        </FormGrid>
      </SectionCard>

      {canEdit && (
        <SectionCard title="Archive" description="Retire a flag once the code no longer reads it." bodyClassName="flex flex-wrap items-center gap-3 p-4">
          <p className="flex-1 text-xs text-zinc-400">
            Archived flags disappear from SDKs, keep their history and can be restored. {flag.dependents.length > 0 && `${pluralize(flag.dependents.length, 'flag')} use it as a prerequisite; remove those first.`}
          </p>
          <Button variant="danger" size="sm" icon={<Archive />} loading={archive.isPending} disabled={flag.dependents.length > 0} onClick={() => void confirmArchive()}>
            Archive flag
          </Button>
        </SectionCard>
      )}

      {canEdit && dirty && (
        <div data-bottom-bar className="sticky bottom-4 z-10 flex items-center gap-3 rounded-xl border border-accent-500/30 bg-zinc-900/95 px-4 py-2.5 shadow-xl shadow-black/40 backdrop-blur">
          <span className="flex-1 text-[13px] text-zinc-300">{parsed.error ? <span className="text-rose-300">{parsed.error}</span> : `Unsaved changes: ${(Object.keys(patch ?? {}) as Array<keyof FlagSettingsInput>).map((k) => FIELD_LABELS[k]).join(', ')}`}</span>
          <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={() => setDraft(draftOf(base))}>
            Discard
          </Button>
          <Button size="sm" variant="primary" icon={<Save />} loading={save.isPending} disabled={!!parsed.error || !draft.name.trim()} onClick={() => save.mutate()}>
            Save settings
          </Button>
        </div>
      )}
    </div>
  );
}
