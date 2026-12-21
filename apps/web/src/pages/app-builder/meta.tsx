// App name, icon, folder, tags and owning team: used when creating an app and in the editor's settings.
import { APP_LIMITS, type AppDetail, type AppTemplateInfo } from '@shared/appbuilder';
import { clsx } from 'clsx';
import { LayoutTemplate, Plus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Field, Input, Select, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useAction } from '../../lib/hooks';
import { useTeams } from '../users/api';
import { AB, appsApi, type AppMetaInput } from './api';
import { APP_ICONS, editHref } from './common';

export function IconPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="grid grid-cols-10 gap-1" role="radiogroup" aria-label="Icon">
      {Object.entries(APP_ICONS).map(([name, Icon]) => (
        <button
          key={name}
          type="button"
          role="radio"
          aria-checked={value === name}
          aria-label={name}
          title={name}
          onClick={() => onChange(name)}
          className={clsx(
            'flex aspect-square items-center justify-center rounded-md ring-1 transition-colors [&_svg]:size-4',
            value === name ? 'bg-accent-500/20 text-accent-100 ring-accent-500/60' : 'text-zinc-400 ring-zinc-800 hover:bg-zinc-800 hover:text-zinc-100',
          )}
        >
          <Icon />
        </button>
      ))}
    </div>
  );
}

export interface MetaDraft {
  name: string;
  description: string;
  icon: string;
  folder: string;
  tags: string[];
  ownerTeamId: string | null;
}

export const metaOf = (a: Pick<AppDetail, 'name' | 'description' | 'icon' | 'folder' | 'tags' | 'ownerTeamId'>): MetaDraft => ({
  name: a.name,
  description: a.description,
  icon: a.icon || 'Blocks',
  folder: a.folder,
  tags: a.tags,
  ownerTeamId: a.ownerTeamId,
});

export const metaInput = (m: MetaDraft): AppMetaInput => ({
  name: m.name.trim(),
  description: m.description.trim(),
  icon: m.icon,
  folder: m.folder.trim(),
  tags: m.tags,
  ownerTeamId: m.ownerTeamId,
});

export function AppMetaForm({ value, onChange, folders = [] }: { value: MetaDraft; onChange: (v: MetaDraft) => void; folders?: string[] }) {
  const teams = useTeams();
  const set = (patch: Partial<MetaDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-col gap-4">
      <Field label="Name" required htmlFor="app-name">
        <Input id="app-name" data-autofocus value={value.name} maxLength={APP_LIMITS.name} onChange={(e) => set({ name: e.target.value })} placeholder="Checkout service console" />
      </Field>
      <Field label="Description" htmlFor="app-desc">
        <Textarea id="app-desc" rows={2} value={value.description} maxLength={APP_LIMITS.description} onChange={(e) => set({ description: e.target.value })} placeholder="What the app is for, shown in the app list" />
      </Field>
      <Field label="Icon">
        <IconPicker value={value.icon} onChange={(icon) => set({ icon })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Folder" hint="Groups apps in the list" htmlFor="app-folder">
          <Input id="app-folder" list="app-folders" value={value.folder} maxLength={80} onChange={(e) => set({ folder: e.target.value })} placeholder="e.g. Payments" />
          <datalist id="app-folders">
            {folders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </Field>
        <Field label="Owning team" hint="Its members can edit the app" htmlFor="app-team">
          <Select
            id="app-team"
            value={value.ownerTeamId ?? ''}
            onChange={(e) => set({ ownerTeamId: e.target.value || null })}
            placeholder="No team"
            options={(teams.data ?? []).map((t) => ({ value: t.id, label: t.name }))}
          />
        </Field>
      </div>
      <Field label="Tags">
        <TagInput value={value.tags} onChange={(tags) => set({ tags })} max={20} />
      </Field>
    </div>
  );
}

const blank = (): MetaDraft => ({ name: '', description: '', icon: 'Blocks', folder: '', tags: [], ownerTeamId: null });

/** Creates an app (empty, or from `template`) and opens it in the editor. Remount with a new `key` per template. */
export function NewAppModal({ open, onClose, folders, template }: { open: boolean; onClose: () => void; folders: string[]; template?: AppTemplateInfo }) {
  const navigate = useNavigate();
  const [meta, setMeta] = useState<MetaDraft>(() => (template ? { ...blank(), name: template.name, description: template.description, icon: template.icon } : blank()));
  const create = useAction((m: MetaDraft) => appsApi.create({ ...metaInput(m), ...(template ? { templateId: template.id } : {}) }), {
    invalidate: [AB.list],
    onSuccess: (app) => {
      onClose();
      void navigate(editHref(app.id));
    },
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={template ? `New app from “${template.name}”` : 'New app'}
      description={template ? 'You get your own copy to change; queries and buttons work right away against this workspace.' : 'Start from an empty canvas. Templates are faster for common tools.'}
      icon={template ? <LayoutTemplate /> : <Plus />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!meta.name.trim()} loading={create.isPending} onClick={() => create.mutate(meta)}>
            Create and edit
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (meta.name.trim()) create.mutate(meta);
        }}
      >
        <AppMetaForm value={meta} onChange={setMeta} folders={folders} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
