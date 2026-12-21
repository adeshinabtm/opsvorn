// Saved views: named filter sets of list pages (monitors, logs, alerts…), private or shared with
// teams or the whole org. `<SavedViewsMenu />` goes in a list page's header; the palette's
// "Save current view" command opens the same `SaveViewModal`.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bookmark, BookmarkPlus, Building2, Lock, Settings2, Users } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useLocation } from 'react-router';
import { errorMessage } from '../../lib/api';
import { hasRole, useUser } from '../../lib/auth';
import { toast } from '../../lib/toast';
import { Field, Input, MultiSelect, SegmentedControl, Textarea } from '../form';
import { Menu, Modal, type MenuItem } from '../overlay';
import { Button } from '../ui';
import { searchApi, urlKey, useSavedViews, useSearchPrefs, useSearchTeams, type SavedView, type ViewVisibility } from './api';
import { filtersOf, viewPageKey } from './builtins';

export const VISIBILITY_LABELS: Record<ViewVisibility, string> = { private: 'Only me', teams: 'Teams', org: 'Everyone' };

export function VisibilityIcon({ visibility, className = 'size-3.5' }: { visibility: ViewVisibility; className?: string }) {
  const Icon = visibility === 'org' ? Building2 : visibility === 'teams' ? Users : Lock;
  return <Icon className={className} aria-hidden />;
}

export function useInvalidateViews() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['search-views'] });
    void qc.invalidateQueries({ queryKey: ['search'] });
  };
}

/**
 * Saves the current page's URL as a view, or edits `view` (name, description and sharing).
 * Rendered only while open, so every open starts from a fresh form.
 */
export function SaveViewModal({ open, onClose, view }: { open: boolean; onClose: () => void; view?: SavedView | null }) {
  return open ? <SaveViewForm onClose={onClose} view={view ?? null} /> : null;
}

function SaveViewForm({ view, onClose }: { view: SavedView | null; onClose: () => void }) {
  const location = useLocation();
  const user = useUser();
  const page = view?.page ?? viewPageKey(location.pathname);
  const [name, setName] = useState(view?.name ?? '');
  const [description, setDescription] = useState(view?.description ?? '');
  const [visibility, setVisibility] = useState<ViewVisibility>(view?.visibility ?? 'private');
  const [teams, setTeams] = useState<string[]>(view?.teams ?? []);
  const canShare = hasRole(user, 'responder');
  const admin = hasRole(user, 'admin');
  const prefs = useSearchPrefs();
  const allTeams = useSearchTeams(canShare);
  const mine = new Set(prefs.data?.teams ?? []);
  const options = (allTeams.data?.teams ?? [])
    .filter((t) => admin || mine.has(t.handle) || teams.includes(t.handle))
    .map((t) => ({ value: t.handle, label: t.name, hint: `@${t.handle}` }));
  const invalidate = useInvalidateViews();

  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim(), visibility, teams: visibility === 'teams' ? teams : [] };
      if (view) return searchApi.updateView(view.id, body);
      return searchApi.createView({ ...body, page: page!, url: `${location.pathname}${location.search}`, filters: filtersOf(location.search) });
    },
    onSuccess: ({ view: saved }) => {
      toast.success(view ? `Updated “${saved.name}”` : `Saved view “${saved.name}”`, {
        description: saved.visibility === 'private' ? 'Only you can see it.' : saved.visibility === 'org' ? 'Everyone in the org can use it.' : `Shared with ${saved.teams.map((t) => `@${t}`).join(', ')}.`,
      });
      invalidate();
      onClose();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const missingTeams = visibility === 'teams' && teams.length === 0;
  const valid = name.trim().length > 0 && Boolean(page) && !missingTeams;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid && !save.isPending) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={<BookmarkPlus />}
      title={view ? 'Edit saved view' : 'Save current view'}
      description={
        view
          ? `A view of ${view.page}: ${view.url}`
          : page
            ? 'Keeps this page’s filters, query and time range under a name you can reopen from the palette or share.'
            : 'Views can be saved on list pages such as Monitors, Logs or Alerts.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="save-view-form" disabled={!valid} loading={save.isPending}>
            {view ? 'Save changes' : 'Save view'}
          </Button>
        </>
      }
    >
      <form id="save-view-form" onSubmit={submit} className="flex flex-col gap-4" data-testid="save-view-form">
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="e.g. Checkout monitors that are down" />
        </Field>
        <Field label="Description" hint="Optional: what this view is for.">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} rows={2} />
        </Field>
        <Field label="Who can use it" hint={canShare ? undefined : 'Viewers can save private views; ask a responder to share one.'}>
          <SegmentedControl<ViewVisibility>
            value={visibility}
            onChange={(v) => canShare && setVisibility(v)}
            options={(['private', 'teams', 'org'] as const)
              .filter((v) => canShare || v === 'private')
              .map((v) => ({ value: v, label: VISIBILITY_LABELS[v], icon: <VisibilityIcon visibility={v} /> }))}
          />
        </Field>
        {visibility === 'teams' && (
          <Field
            label="Teams"
            required
            error={missingTeams ? 'Choose at least one team.' : undefined}
            hint={admin ? undefined : 'You can share with teams you belong to.'}
          >
            <MultiSelect options={options} value={teams} onChange={setTeams} placeholder="Choose teams…" emptyText={allTeams.isLoading ? 'Loading teams…' : 'No teams yet'} />
          </Field>
        )}
      </form>
    </Modal>
  );
}

/** The "Views" menu of a list page: its saved views, "Save current view…" and a link to manage them. */
export function SavedViewsMenu({ page: pageProp, className }: { page?: string; className?: string }) {
  const location = useLocation();
  const page = pageProp ?? viewPageKey(location.pathname);
  const views = useSavedViews(page ?? undefined, Boolean(page));
  const [saving, setSaving] = useState(false);
  if (!page) return null;
  const here = urlKey(`${location.pathname}${location.search}`);
  const list = views.data ?? [];
  const items: MenuItem[] = list.map((v) => ({
    label: v.name,
    icon: <VisibilityIcon visibility={v.visibility} />,
    href: v.url,
    hint: urlKey(v.url) === here ? 'Current' : v.mine ? undefined : (v.ownerName ?? undefined),
  }));
  if (items.length) items.push('divider');
  items.push({ label: 'Save current view…', icon: <BookmarkPlus />, onClick: () => setSaving(true) });
  items.push({ label: 'Manage views', icon: <Settings2 />, href: '/search?tab=views' });
  return (
    <>
      <Menu
        width="w-72"
        items={items}
        header={list.length === 0 ? <div className="px-2 pt-1 pb-2 text-xs text-zinc-500">No saved views for this page yet.</div> : undefined}
        trigger={({ open, toggle }) => (
          <Button size="sm" variant="secondary" icon={<Bookmark />} onClick={toggle} aria-expanded={open} aria-haspopup="menu" className={className} data-testid="saved-views-menu">
            Views
            {list.length > 0 && <span className="tabular rounded bg-zinc-700/80 px-1 text-[10px] text-zinc-200">{list.length}</span>}
          </Button>
        )}
      />
      <SaveViewModal open={saving} onClose={() => setSaving(false)} />
    </>
  );
}
