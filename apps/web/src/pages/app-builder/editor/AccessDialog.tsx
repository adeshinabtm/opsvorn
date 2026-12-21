// Who can use and who can edit an app.
import type { AppAccess, AppAccessRule } from '@shared/appbuilder';
import { useQueryClient } from '@tanstack/react-query';
import { Shield } from 'lucide-react';
import { useState } from 'react';
import { Field, MultiSelect, Select } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { ROLES } from '../../../lib/auth';
import { titleCase } from '../../../lib/format';
import { useUsers } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import type { Role } from '../../../lib/types';
import { useTeams } from '../../users/api';
import { AB, appsApi } from '../api';
import type { EditorState } from './useEditor';

const ONLY_LISTED = '__listed';

function RuleEditor({ title, hint, rule, onChange }: { title: string; hint: string; rule: AppAccessRule; onChange: (r: AppAccessRule) => void }) {
  const users = useUsers();
  const teams = useTeams();
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3">
      <div>
        <h4 className="text-sm font-medium text-zinc-100">{title}</h4>
        <p className="text-xs text-zinc-500">{hint}</p>
      </div>
      <Field label="Everyone with role">
        <Select
          inputSize="sm"
          value={rule.role ?? ONLY_LISTED}
          onChange={(e) => onChange({ ...rule, role: e.target.value === ONLY_LISTED ? null : (e.target.value as Role) })}
          options={[...ROLES.map((r) => ({ value: r, label: `${titleCase(r)} and above` })), { value: ONLY_LISTED, label: 'Nobody by role: only the people and teams below' }]}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Also these people">
          <MultiSelect options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))} value={rule.userIds} onChange={(userIds) => onChange({ ...rule, userIds })} placeholder="Nobody else" />
        </Field>
        <Field label="Also these teams">
          <MultiSelect options={(teams.data ?? []).map((t) => ({ value: t.id, label: t.name }))} value={rule.teamIds} onChange={(teamIds) => onChange({ ...rule, teamIds })} placeholder="No teams" />
        </Field>
      </div>
    </section>
  );
}

export function AccessDialog({ open, onClose, ed }: { open: boolean; onClose: () => void; ed: EditorState }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<AppAccess>(ed.app.access);
  const [seen, setSeen] = useState(open);
  if (seen !== open) {
    setSeen(open);
    if (open) setDraft(ed.app.access);
  }
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const access = await appsApi.setAccess(ed.app.id, draft);
      ed.setApp((a) => ({ ...a, access }));
      void qc.invalidateQueries({ queryKey: [AB.list] });
      toast.success('Access saved');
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
      title="Access"
      icon={<Shield />}
      size="lg"
      description="Admins can always use and edit every app, and so can its owner and owning team. Query permissions still apply: a person who can use the app runs only the actions their role allows."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            Save access
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <RuleEditor title="Who can use it" hint="Open the app, see its data and run its actions." rule={draft.use} onChange={(use) => setDraft({ ...draft, use })} />
        <RuleEditor title="Who can edit it" hint="Change the draft, publish, roll back and manage access." rule={draft.edit} onChange={(edit) => setDraft({ ...draft, edit })} />
      </div>
    </Modal>
  );
}
