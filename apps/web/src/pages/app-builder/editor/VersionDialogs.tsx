// Publish and version history dialogs.
import type { AppDefinition, AppLintIssue } from '@shared/appbuilder';
import { useQueryClient } from '@tanstack/react-query';
import { CircleAlert, History, Rocket, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState, RelativeTime } from '../../../components/data';
import { Field, Textarea } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Badge, Button } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { confirmDialog } from '../../../lib/confirm';
import { toast } from '../../../lib/toast';
import { AB, appsApi, useVersions } from '../api';
import type { EditorState } from './useEditor';

/** What changed between two definitions, by component and query name. */
export function changeSummary(before: AppDefinition | null, after: AppDefinition): string[] {
  if (!before) return ['First version'];
  const out: string[] = [];
  const diff = <T extends { id: string }>(a: T[], b: T[], noun: string) => {
    const old = new Map(a.map((x) => [x.id, JSON.stringify(x)]));
    const now = new Map(b.map((x) => [x.id, JSON.stringify(x)]));
    const added = [...now.keys()].filter((k) => !old.has(k));
    const removed = [...old.keys()].filter((k) => !now.has(k));
    const changed = [...now.keys()].filter((k) => old.has(k) && old.get(k) !== now.get(k));
    const list = (ids: string[]) => ids.slice(0, 4).join(', ') + (ids.length > 4 ? ` and ${ids.length - 4} more` : '');
    if (added.length) out.push(`Added ${noun} ${list(added)}`);
    if (removed.length) out.push(`Removed ${noun} ${list(removed)}`);
    if (changed.length) out.push(`Changed ${noun} ${list(changed)}`);
  };
  diff(before.components, after.components, 'components');
  diff(before.queries, after.queries, 'queries');
  diff(
    before.state.map((s) => ({ ...s, id: s.name })),
    after.state.map((s) => ({ ...s, id: s.name })),
    'state',
  );
  if (JSON.stringify(before.settings ?? {}) !== JSON.stringify(after.settings ?? {})) out.push('Changed settings');
  return out;
}

export function PublishDialog({ open, onClose, ed, issues }: { open: boolean; onClose: () => void; ed: EditorState; issues: AppLintIssue[] }) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.length - errors.length;
  const changes = changeSummary(ed.app.published, ed.def);
  const publish = async () => {
    setBusy(true);
    try {
      if (!(await ed.flush())) {
        toast.error('The draft could not be saved; fix that first');
        return;
      }
      const res = await appsApi.publish(ed.app.id, note.trim(), ed.revision());
      ed.setApp((a) => ({ ...a, ...res.app, published: ed.def }));
      void qc.invalidateQueries({ queryKey: [AB.versions, ed.app.id] });
      void qc.invalidateQueries({ queryKey: [AB.list] });
      toast.success(`Published version ${res.version}`);
      setNote('');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Publish"
      icon={<Rocket />}
      description="Everyone who can use the app gets this version the next time they open it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button icon={<Rocket />} loading={busy} disabled={errors.length > 0 || (!changes.length && ed.app.publishedVersion !== null)} onClick={() => void publish()}>
            Publish version {(ed.app.publishedVersion ?? 0) + 1}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {errors.length > 0 && (
          <div className="rounded-lg bg-rose-500/10 p-3 text-xs text-rose-200">
            <div className="mb-1 flex items-center gap-1.5 font-medium">
              <CircleAlert className="size-3.5" /> Fix {errors.length} error{errors.length > 1 ? 's' : ''} before publishing
            </div>
            <ul className="list-disc pl-5">
              {errors.slice(0, 6).map((e, i) => (
                <li key={i}>{e.message}</li>
              ))}
            </ul>
          </div>
        )}
        {!errors.length && warnings > 0 && (
          <div className="flex items-center gap-1.5 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <TriangleAlert className="size-3.5" /> {warnings} warning{warnings > 1 ? 's' : ''}; the app still works, but check them.
          </div>
        )}
        <div>
          <div className="mb-1 text-xs font-medium text-zinc-300">Changes since version {ed.app.publishedVersion ?? '—'}</div>
          {changes.length ? (
            <ul className="list-disc pl-5 text-xs text-zinc-400">
              {changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">No changes since the published version.</p>
          )}
        </div>
        <Field label="Release note" hint="Shown in version history.">
          <Textarea rows={3} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Added the silence button to the alert table" />
        </Field>
      </div>
    </Modal>
  );
}

export function VersionsDialog({ open, onClose, ed, onReload }: { open: boolean; onClose: () => void; ed: EditorState; onReload: () => void }) {
  const qc = useQueryClient();
  const id = ed.app.id;
  const versions = useVersions(id, open);
  const [busy, setBusy] = useState<number | null>(null);
  const copyToDraft = async (v: number) => {
    setBusy(v);
    try {
      const res = await appsApi.version(id, v);
      ed.apply(() => res.definition);
      ed.select(null);
      toast.success(`Copied version ${v} into the draft (undo with Ctrl+Z)`);
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  const rollback = async (v: number) => {
    const restore = await confirmDialog({
      title: `Roll back to version ${v}?`,
      message: `Version ${v} is published again as a new version, and the draft is replaced with it. Your unpublished changes are lost.`,
      confirmLabel: 'Roll back',
      danger: true,
    });
    if (!restore) return;
    setBusy(v);
    try {
      await ed.flush();
      const res = await appsApi.rollback(id, v, true);
      void qc.invalidateQueries({ queryKey: [AB.versions, id] });
      void qc.invalidateQueries({ queryKey: [AB.list] });
      toast.success(`Published version ${v} again as version ${res.version}`);
      onClose();
      onReload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Version history" icon={<History />} size="lg">
      {versions.isLoading ? (
        <LoadingState />
      ) : versions.error ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : !versions.data?.length ? (
        <EmptyState icon={<History />} title="Not published yet" description="Each publish saves a version you can return to." />
      ) : (
        <div className="-mx-1 flex max-h-[60vh] flex-col divide-y divide-zinc-800/70 overflow-y-auto">
          {versions.data.map((v) => (
            <div key={v.version} className="flex items-center gap-3 px-1 py-2.5">
              <Badge tone={v.version === ed.app.publishedVersion ? 'emerald' : 'neutral'}>v{v.version}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-zinc-200">{v.note || <span className="text-zinc-500">No note</span>}</div>
                <div className="text-[11px] text-zinc-500">
                  {v.createdByName ?? 'Someone'} · <RelativeTime value={v.createdAt} />
                </div>
              </div>
              <Button size="xs" variant="ghost" loading={busy === v.version} onClick={() => void copyToDraft(v.version)}>
                Copy to draft
              </Button>
              {v.version !== ed.app.publishedVersion && (
                <Button size="xs" variant="secondary" disabled={busy !== null} onClick={() => void rollback(v.version)}>
                  Roll back
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
