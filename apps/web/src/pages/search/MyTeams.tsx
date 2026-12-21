// "Your teams" on /search: the teams `team:mine` means and that rank higher in results. Comes from
// team memberships when the org manages teams; otherwise each person picks their own.
import { useMutation } from '@tanstack/react-query';
import { AtSign, Pencil } from 'lucide-react';
import { useState } from 'react';
import { searchApi, useInvalidatePersonal, useSearchPrefs, useSearchTeams } from '../../components/command/api';
import { MultiSelect } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { toast } from '../../lib/toast';

export function MyTeams() {
  const prefs = useSearchPrefs();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const teams = useSearchTeams(editing);
  const invalidate = useInvalidatePersonal();
  const save = useMutation({
    mutationFn: (next: string[]) => searchApi.updatePrefs(next),
    onSuccess: (r) => {
      toast.success(r.teams.length ? `Your teams: ${r.teams.map((t) => `@${t}`).join(', ')}` : 'You are not on any team now');
      setEditing(false);
      invalidate();
    },
    onError: (err) => toast.error('Could not save your teams', { description: errorMessage(err) }),
  });
  if (!prefs.data) return null;
  const { teams: mine, teamsManaged } = prefs.data;

  if (editing) {
    const options = (teams.data?.teams ?? []).map((t) => ({ value: t.handle, label: t.name, hint: `@${t.handle}` }));
    return (
      <div className="flex w-full max-w-xl flex-wrap items-center gap-2" data-testid="my-teams-editor">
        <span>Your teams</span>
        <MultiSelect
          className="min-w-[240px] flex-1"
          options={options}
          value={draft}
          onChange={setDraft}
          placeholder={teams.isLoading ? 'Loading teams…' : 'Pick your teams'}
          emptyText="No teams yet"
        />
        <Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate(draft)}>
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="my-teams">
      <span title="team:mine searches these teams, and their things rank higher">Your teams</span>
      {mine.length ? (
        mine.map((t) => (
          <Badge key={t} tone="sky" icon={<AtSign />}>
            {t}
          </Badge>
        ))
      ) : (
        <span className="text-zinc-600">none</span>
      )}
      {teamsManaged ? (
        <span className="text-zinc-600">· from your team memberships</span>
      ) : (
        <button
          type="button"
          className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200"
          onClick={() => {
            setDraft(mine);
            setEditing(true);
          }}
        >
          <Pencil className="size-3" />
          {mine.length ? 'Change' : 'Pick your teams'}
        </button>
      )}
    </span>
  );
}
