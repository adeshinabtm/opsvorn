import { clsx } from 'clsx';
import { Bookmark, Ellipsis, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { Field, Input, SearchInput, SegmentedControl, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useSaved, type SavedAnalysis, type SavedKind } from './api';
import { KIND_ICON, KIND_LABEL, PaHeader, eventLabel, savedHref } from './common';

const KINDS: SavedKind[] = ['insight', 'funnel', 'retention', 'paths', 'experiment'];
const PLURAL: Record<SavedKind, string> = { insight: 'Insights', funnel: 'Funnels', retention: 'Retention', paths: 'Paths', experiment: 'Experiments' };

type Q = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** Label of an event matcher (`{ event, label }`), or of a bare event name. */
const matcher = (v: unknown, fallback = ''): string => {
  if (v && typeof v === 'object') return str((v as Q).label) || (str((v as Q).event) ? eventLabel(str((v as Q).event)) : fallback);
  return str(v) ? eventLabel(str(v)) : fallback;
};
const events = (list: unknown): string[] => (Array.isArray(list) ? list.map((x) => matcher(x)).filter(Boolean) : []);

/** One-line description of what a saved analysis measures. */
export function savedSummary(s: Pick<SavedAnalysis, 'kind' | 'query'>): string {
  const q = s.query;
  switch (s.kind) {
    case 'insight':
      return events(q.series).join(', ') || 'Insight';
    case 'funnel':
      return events(q.steps).join(' → ') || 'Funnel';
    case 'retention':
      return `${matcher(q.startEvent, eventLabel('$any'))} → ${matcher(q.returnEvent, eventLabel('$any'))}`;
    case 'paths':
      return q.start ? `Paths from ${matcher(q.start)}` : q.end ? `Paths to ${matcher(q.end)}` : 'All paths';
    case 'experiment':
      return `${matcher(q.exposure, 'Exposure')} by ${str(q.variantProperty) || 'variant'} → ${matcher(q.goal, 'goal')}`;
  }
}

export default function Saved() {
  useDocumentTitle('Saved · Product analytics');
  const saved = useSaved();
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const [kind, setKind] = useState<SavedKind | 'all'>('all');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<SavedAnalysis | null>(null);
  const pin = useAction((s: SavedAnalysis) => analyticsApi.updateSaved(s.id, { pinned: !s.pinned }), {
    invalidate: [['analytics', 'saved'], ['analytics', 'overview']],
    success: (s) => (s.pinned ? 'Pinned to the overview' : 'Unpinned'),
  });
  const remove = useAction((s: SavedAnalysis) => analyticsApi.deleteSaved(s.id), { invalidate: [['analytics', 'saved'], ['analytics', 'overview']], success: 'Deleted' });

  const all = saved.data?.saved ?? [];
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all
      .filter((s) => (kind === 'all' || s.kind === kind) && (!needle || `${s.name} ${s.description} ${savedSummary(s)}`.toLowerCase().includes(needle)))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }, [all, kind, q]);

  return (
    <div>
      <PaHeader tab="saved" />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl<SavedKind | 'all'>
          size="sm"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'all', label: 'All', count: all.length },
            ...KINDS.map((k) => ({ value: k, label: PLURAL[k], count: all.filter((s) => s.kind === k).length || undefined })),
          ]}
        />
        <SearchInput value={q} onChange={setQ} placeholder="Search saved analyses…" className="ml-auto sm:w-72" />
      </div>
      {saved.error ? (
        <ErrorState error={saved.error} onRetry={() => void saved.refetch()} />
      ) : !saved.data ? (
        <LoadingState />
      ) : !list.length ? (
        <EmptyState
          icon={<Bookmark className="size-6" />}
          title={all.length ? 'Nothing matches' : 'No saved analyses yet'}
          description="Build an insight, funnel, retention, paths or experiment analysis and press Save to keep it here. Pinned analyses appear on the overview."
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {list.map((s) => {
            const Icon = KIND_ICON[s.kind];
            return (
              <Card key={s.id} className="group flex cursor-pointer flex-col gap-2 p-4 transition-colors hover:border-zinc-700" onClick={() => navigate(savedHref(s))}>
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-accent-500/10 text-accent-300">
                    <Icon className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-zinc-100">{s.name}</div>
                    <div className="text-[11px] tracking-wide text-zinc-500 uppercase">{KIND_LABEL[s.kind]}</div>
                  </div>
                  <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                    {canWrite && (
                      <IconButton label={s.pinned ? 'Unpin' : 'Pin to overview'} size="sm" onClick={() => pin.mutate(s)} className={clsx(s.pinned ? 'text-amber-300' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}>
                        <Pin />
                      </IconButton>
                    )}
                    {canWrite && (
                      <Menu
                        align="right"
                        trigger={({ toggle }) => (
                          <IconButton label="Actions" size="sm" onClick={toggle}>
                            <Ellipsis />
                          </IconButton>
                        )}
                        items={[
                          { label: 'Rename', icon: <Pencil />, onClick: () => setEditing(s) },
                          { label: s.pinned ? 'Unpin' : 'Pin to overview', icon: s.pinned ? <PinOff /> : <Pin />, onClick: () => pin.mutate(s) },
                          'divider',
                          {
                            label: 'Delete',
                            icon: <Trash2 />,
                            danger: true,
                            onClick: async () => {
                              if (await confirmDialog({ title: `Delete “${s.name}”?`, message: 'The saved analysis is removed for everyone.', confirmLabel: 'Delete', danger: true })) remove.mutate(s);
                            },
                          },
                        ]}
                      />
                    )}
                  </div>
                </div>
                <p className="line-clamp-2 text-[13px] text-zinc-300">{savedSummary(s)}</p>
                {s.description && <p className="line-clamp-2 text-xs text-zinc-500">{s.description}</p>}
                <div className="mt-auto pt-1 text-[11px] text-zinc-500">
                  {s.createdByName ? `${s.createdByName} · ` : ''}updated {relativeTime(s.updatedAt)}
                </div>
              </Card>
            );
          })}
        </div>
      )}
      <RenameModal saved={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

function RenameModal({ saved, onClose }: { saved: SavedAnalysis | null; onClose: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [forId, setForId] = useState<string | null>(null);
  if (saved && forId !== saved.id) {
    setForId(saved.id);
    setName(saved.name);
    setDescription(saved.description);
  }
  const save = useAction(() => analyticsApi.updateSaved(saved!.id, { name: name.trim(), description }), {
    invalidate: [['analytics', 'saved']],
    success: 'Saved',
    onSuccess: () => {
      setForId(null);
      onClose();
    },
  });
  return (
    <Modal
      open={saved !== null}
      onClose={() => {
        setForId(null);
        onClose();
      }}
      title="Rename analysis"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} loading={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <Field label="Description">
          <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
