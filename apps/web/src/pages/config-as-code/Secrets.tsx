import clsx from 'clsx';
import { Eye, EyeOff, KeyRound, Lock, Pencil, Plus, Trash2, Undo2, X } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { gitopsApi, useSecrets, type SecretView } from './api';

const NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/;

interface Row {
  id: number;
  key: string;
  value: string;
  /** The key is stored already; its value is never shown. */
  existing: boolean;
  mode: 'keep' | 'replace' | 'remove';
}

let rowId = 0;
const newRow = (key = ''): Row => ({ id: ++rowId, key, value: '', existing: false, mode: 'replace' });

function SecretForm({ secret, onClose }: { secret: SecretView | null; onClose: () => void }) {
  const [name, setName] = useState(secret?.name ?? '');
  const [description, setDescription] = useState(secret?.description ?? '');
  const [rows, setRows] = useState<Row[]>(() =>
    secret ? secret.keys.map((key) => ({ id: ++rowId, key, value: '', existing: true, mode: 'keep' as const })) : [newRow()],
  );
  const [shown, setShown] = useState<Set<number>>(new Set());
  const update = (id: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const save = useAction(
    async () => {
      if (!secret) {
        const data = Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
        return gitopsApi.createSecret({ name: name.trim(), description: description.trim() || undefined, data });
      }
      const data: Record<string, string | null> = {};
      for (const r of rows) {
        if (!r.key.trim()) continue;
        if (r.existing && r.mode === 'remove') data[r.key] = null;
        else if (!r.existing || r.mode === 'replace') data[r.key.trim()] = r.value;
      }
      return gitopsApi.updateSecret(secret.name, {
        description: description.trim() !== (secret.description ?? '') ? description.trim() : undefined,
        data: Object.keys(data).length ? data : undefined,
      });
    },
    { invalidate: [['gitops']], success: secret ? `Saved ${secret.name}` : `Created ${name.trim()}`, onSuccess: onClose },
  );

  const keys = rows.filter((r) => r.key.trim() && r.mode !== 'remove').map((r) => r.key.trim());
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
  const nameError = name && !NAME_RE.test(name) ? 'Lowercase letters, digits, ".", "_" and "-"' : undefined;
  const invalid = !name || !!nameError || dupes.length > 0 || rows.some((r) => r.key.trim() && !r.existing && r.mode === 'replace' && !r.value);

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<KeyRound />}
      title={secret ? `Edit ${secret.name}` : 'New secret'}
      description="Values are encrypted at rest and never shown again. Documents reference them as secretRef: { name, key }."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={invalid} loading={save.isPending} onClick={() => save.mutate()}>
            {secret ? 'Save' : 'Create secret'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" required error={nameError}>
            <Input value={name} onChange={(e) => setName(e.target.value)} disabled={!!secret} placeholder="slack" mono autoFocus={!secret} />
          </Field>
          <Field label="Description">
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Slack webhook for #ops" />
          </Field>
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">Keys</span>
            {dupes.length > 0 && <span className="text-[11px] text-rose-300">Duplicate key {dupes[0]}</span>}
          </div>
          <div className="space-y-1.5">
            {rows.map((r) => (
              <div key={r.id} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
                <Input
                  mono
                  value={r.key}
                  disabled={r.existing}
                  onChange={(e) => update(r.id, { key: e.target.value })}
                  placeholder="webhookUrl"
                  className={clsx(r.mode === 'remove' && 'line-through opacity-50')}
                />
                {r.existing && r.mode !== 'replace' ? (
                  <div className={clsx('flex h-8 items-center gap-1.5 text-xs', r.mode === 'remove' ? 'text-rose-300' : 'text-zinc-500')}>
                    {r.mode === 'remove' ? (
                      'Removed on save'
                    ) : (
                      <>
                        <Lock className="size-3.5" />
                        Stored value kept
                        <button type="button" className="ml-1 cursor-pointer text-accent-300 hover:text-accent-200" onClick={() => update(r.id, { mode: 'replace' })}>
                          Replace
                        </button>
                      </>
                    )}
                  </div>
                ) : (
                  <Input
                    mono
                    type={shown.has(r.id) ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={r.value}
                    onChange={(e) => update(r.id, { value: e.target.value })}
                    placeholder={r.existing ? 'New value' : 'Value'}
                    trailing={
                      <button
                        type="button"
                        className="pointer-events-auto cursor-pointer text-zinc-500 hover:text-zinc-300"
                        aria-label={shown.has(r.id) ? 'Hide value' : 'Show value'}
                        onClick={() =>
                          setShown((s) => {
                            const n = new Set(s);
                            if (n.has(r.id)) n.delete(r.id);
                            else n.add(r.id);
                            return n;
                          })
                        }
                      >
                        {shown.has(r.id) ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </button>
                    }
                  />
                )}
                {r.existing ? (
                  r.mode === 'keep' ? (
                    <IconButton label="Remove key" size="sm" variant="ghost" onClick={() => update(r.id, { mode: 'remove' })}>
                      <Trash2 />
                    </IconButton>
                  ) : (
                    <IconButton label="Keep the stored value" size="sm" variant="ghost" onClick={() => update(r.id, { mode: 'keep', value: '' })}>
                      <Undo2 />
                    </IconButton>
                  )
                ) : (
                  <IconButton label="Remove row" size="sm" variant="ghost" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>
                    <X />
                  </IconButton>
                )}
              </div>
            ))}
          </div>
          <Button size="xs" variant="ghost" icon={<Plus />} className="mt-2" onClick={() => setRows((rs) => [...rs, newRow()])}>
            Add key
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function SecretsTab() {
  const isAdmin = useCan('admin');
  const q = useSecrets(isAdmin);
  const [editing, setEditing] = useState<SecretView | 'new' | null>(null);
  const remove = useAction((s: SecretView) => gitopsApi.deleteSecret(s.name, s.usedBy.length > 0), {
    invalidate: [['gitops']],
    success: (_d, s) => `Deleted ${s.name}`,
  });

  if (!isAdmin) {
    return (
      <EmptyState
        icon={<Lock />}
        title="Secrets are for admins"
        description="Stored secrets hold the credentials that documents reference with secretRef. Only admins can see or change them."
      />
    );
  }
  const secrets = q.data?.secrets ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">
          Documents never contain credentials. They reference stored secrets as <code className="text-zinc-400">secretRef: {'{ name: slack, key: webhookUrl }'}</code>; a
          plan fails when a secret or key is missing. Values are encrypted and can't be read back.
        </p>
        <Button size="sm" variant="primary" icon={<Plus />} className="ml-auto" onClick={() => setEditing('new')}>
          New secret
        </Button>
      </div>
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : secrets.length === 0 ? (
        <EmptyState
          icon={<KeyRound />}
          title="No secrets"
          description="Create a secret for each set of credentials your documents use, such as webhook URLs, API tokens and passwords."
          action={
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New secret
            </Button>
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH>Keys</TH>
            <TH>Used by</TH>
            <TH>Updated</TH>
            <TH className="w-20" />
          </THead>
          <tbody>
            {secrets.map((s) => (
              <TR key={s.name}>
                <TD>
                  <div className="font-mono text-[12.5px] text-zinc-100">{s.name}</div>
                  {s.description && <div className="text-[11px] text-zinc-500">{s.description}</div>}
                </TD>
                <TD>
                  <div className="flex max-w-sm flex-wrap gap-1">
                    {s.keys.map((k) => (
                      <code key={k} className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
                        {k}
                      </code>
                    ))}
                  </div>
                </TD>
                <TD className="text-xs text-zinc-400">
                  {s.usedBy.length === 0 ? (
                    <span className="text-zinc-600">Not referenced</span>
                  ) : (
                    <span title={s.usedBy.map((u) => `${u.kind}/${u.name} (${u.keys.join(', ')})`).join('\n')}>
                      {s.usedBy
                        .slice(0, 3)
                        .map((u) => `${u.kind}/${u.name}`)
                        .join(', ')}
                      {s.usedBy.length > 3 && ` and ${s.usedBy.length - 3} more`}
                    </span>
                  )}
                </TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={s.updatedAt} />
                </TD>
                <TD>
                  <div className="flex justify-end gap-1">
                    <IconButton label="Edit" size="sm" variant="ghost" onClick={() => setEditing(s)}>
                      <Pencil />
                    </IconButton>
                    <IconButton
                      label="Delete"
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        const used = s.usedBy.map((u) => `${u.kind}/${u.name}`);
                        const ok = await confirmDialog({
                          title: `Delete the secret ${s.name}?`,
                          message: used.length
                            ? `${used.join(', ')} reference${used.length === 1 ? 's' : ''} it. Plans and syncs that use it fail until it is created again.`
                            : 'No managed resource references it.',
                          confirmLabel: 'Delete',
                          danger: true,
                          typeToConfirm: used.length ? s.name : undefined,
                        });
                        if (ok) remove.mutate(s);
                      }}
                    >
                      <Trash2 />
                    </IconButton>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {editing && <SecretForm secret={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
