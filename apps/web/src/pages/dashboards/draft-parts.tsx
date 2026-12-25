// Parts of the pages that edit a dashboard or a powerpack: the bar at the top, the name, description
// and tags, and the choice when someone else saved it in the meantime.
import { clsx } from 'clsx';
import { Pencil, Plus, Save, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { DASHBOARD_LIMITS, ownWidgets, type TemplateVariable, type Widget } from '@shared/dashboards';
import { RelativeTime } from '../../components/data';
import { TagInput, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { pluralize } from '../../lib/format';
import type { WidgetBoard } from './board';

type Noun = 'dashboard' | 'powerpack';

export function EditBar({
  board,
  dirty,
  stale,
  saving,
  error,
  onSave,
  onDiscard,
  children,
}: {
  board: WidgetBoard;
  dirty: boolean;
  /** Someone else saved a newer version. */
  stale: boolean;
  saving: boolean;
  /** Why it can't be saved yet. */
  error: string | null;
  onSave: () => void;
  onDiscard: () => void;
  children?: ReactNode;
}) {
  const typing = useTagDraft();
  return (
    <div className="sticky top-14 z-[15] -mx-4 -mt-6 mb-5 border-b border-accent-500/25 bg-zinc-950/90 px-4 py-2 backdrop-blur-md sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-accent-200">
          <Pencil className="size-3.5" />
          Editing
        </span>
        {dirty ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-amber-300">
            <span className="size-1.5 rounded-full bg-amber-400" />
            Unsaved changes
          </span>
        ) : (
          <span className="text-xs text-zinc-500">No changes yet</span>
        )}
        {stale && (
          <span className="inline-flex items-center gap-1 text-xs text-amber-300" title="Saving will ask whether to keep their version or yours.">
            <TriangleAlert className="size-3.5" />
            Someone saved a newer version
          </span>
        )}
        <span className="hidden text-[11px] text-zinc-600 lg:inline">Drag headers to move, corners to resize · arrow keys on a focused widget</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="sm" icon={<Plus />} disabled={board.atLimit} title={board.atLimit ? board.limitText : undefined} onClick={board.add}>
            Add widget
          </Button>
          {children}
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            {dirty ? 'Discard' : 'Done'}
          </Button>
          <Button size="sm" variant="primary" icon={<Save />} loading={saving} disabled={!(dirty || typing) || error !== null} title={error ?? 'Save (⌘S)'} onClick={onSave}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

const editField =
  'w-full rounded-md border border-dashed border-zinc-700/80 bg-transparent px-2 transition-colors placeholder:text-zinc-600 hover:border-zinc-600 focus:border-solid focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none aria-invalid:border-rose-500/60';

const DESCRIPTION: Record<Noun, string> = {
  dashboard: 'Add a description: what this dashboard is for and who reads it',
  powerpack: 'Add a description: what these widgets show and when to use them',
};

export function DraftHeader({
  noun,
  name,
  description,
  tags,
  error,
  suggestions,
  onChange,
}: {
  noun: Noun;
  name: string;
  description: string;
  tags: string[];
  error: string | null;
  suggestions?: string[];
  onChange: (patch: { name?: string; description?: string; tags?: string[] }) => void;
}) {
  const label = noun === 'dashboard' ? 'Dashboard title' : 'Powerpack name';
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2 xl:max-w-3xl">
      <div>
        <input
          aria-label={label}
          value={name}
          maxLength={DASHBOARD_LIMITS.title}
          placeholder={label}
          aria-invalid={Boolean(error) || undefined}
          onChange={(e) => onChange({ name: e.target.value })}
          className={clsx(editField, 'h-9 text-xl font-semibold tracking-tight text-zinc-50')}
        />
        {error && <p className="mt-1 text-xs text-rose-400">{error}</p>}
      </div>
      <textarea
        aria-label={`Description of the ${noun}`}
        value={description}
        maxLength={DASHBOARD_LIMITS.description}
        rows={1}
        placeholder={DESCRIPTION[noun]}
        onChange={(e) => onChange({ description: e.target.value })}
        className={clsx(editField, 'max-h-40 min-h-8 resize-none py-1.5 text-[13px] leading-relaxed text-zinc-300 [field-sizing:content]')}
      />
      <TagInput value={tags} onChange={(next) => onChange({ tags: next })} max={DASHBOARD_LIMITS.tags} suggestions={suggestions} placeholder="Add tags (team, service, env)…" />
    </div>
  );
}

interface Version {
  title?: string;
  name?: string;
  widgets: Widget[];
  variables: TemplateVariable[];
}

export function ConflictDialog({
  noun,
  latest,
  mine,
  saving,
  onClose,
  onReload,
  onOverwrite,
}: {
  noun: Noun;
  latest: Version & { updatedAt: string };
  mine: Version;
  saving: boolean;
  onClose: () => void;
  onReload: () => void;
  onOverwrite: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      icon={<TriangleAlert />}
      title={`Someone else saved this ${noun}`}
      description={
        <>
          A newer version was saved <RelativeTime value={latest.updatedAt} /> while you were editing. Keep their version, or overwrite it with yours.
        </>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Keep editing
          </Button>
          <Button onClick={onReload}>Reload their version</Button>
          <Button variant="danger" loading={saving} onClick={onOverwrite}>
            Overwrite with mine
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <VersionSummary label="Their version" version={latest} />
        <VersionSummary label="Your version" version={mine} />
      </div>
    </Modal>
  );
}

function VersionSummary({ label, version }: { label: string; version: Version }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <div className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="mt-1 truncate text-[13px] font-medium text-zinc-200">{version.title || version.name || 'Untitled'}</div>
      <div className="mt-0.5 text-xs text-zinc-500">
        {pluralize(ownWidgets(version.widgets).length, 'widget')} · {pluralize(version.variables.length, 'variable')}
      </div>
    </div>
  );
}
