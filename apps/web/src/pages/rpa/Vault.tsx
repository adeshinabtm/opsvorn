import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, Lock, Pencil, Plus, Trash2, Variable } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { RPA_VAULT_FIELDS, RPA_VAULT_OPTIONAL_FIELDS, RPA_VAULT_TYPES, type RpaVaultEntry, type RpaVaultType } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaBots, useRpaEnv, useRpaVault } from './api';
import { RpaNav } from './parts';

const TYPE_META: Record<RpaVaultType, { label: string; hint: string }> = {
  login: { label: 'Login', hint: 'A username and password, with an optional two-factor secret.' },
  apiKey: { label: 'API key', hint: 'A token for HTTP steps, e.g. a bearer token.' },
  totp: { label: 'Two-factor', hint: 'A TOTP secret. Bots read a fresh 6-digit code as .code.' },
  note: { label: 'Secret note', hint: 'Any other secret text.' },
};

const FIELD_LABEL: Record<string, string> = {
  username: 'Username',
  password: 'Password',
  totp: 'Two-factor secret',
  key: 'Key',
  secret: 'TOTP secret',
  value: 'Value',
};

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/;
const secretField = (f: string) => f !== 'username';

export default function Vault() {
  useDocumentTitle('RPA vault');
  const vault = useRpaVault();
  const isAdmin = useCan('admin');
  const [editing, setEditing] = useState<RpaVaultEntry | 'new' | null>(null);
  const qc = useQueryClient();

  const remove = async (v: RpaVaultEntry) => {
    const used = v.usedBy.length > 0;
    const ok = await confirmDialog({
      title: `Delete ${v.name}?`,
      message: used ? `${v.usedBy.map((b) => b.name).join(', ')} ${v.usedBy.length === 1 ? 'uses' : 'use'} it; their runs will fail until it is replaced.` : 'Bots can no longer read it.',
      confirmLabel: 'Delete entry',
      danger: true,
      typeToConfirm: used ? v.name : undefined,
    });
    if (!ok) return;
    try {
      await rpaApi.deleteVault(v.id, used);
      void qc.invalidateQueries({ queryKey: ['rpa', 'vault'] });
      toast.success(`Deleted ${v.name}`);
    } catch (err) {
      toast.error('Could not delete the entry', { description: errorMessage(err) });
    }
  };

  return (
    <div>
      <PageHeader
        icon={<KeyRound />}
        title="Vault"
        description="Credentials bots use to sign in. Values are encrypted at rest, never shown again, and masked in step details and logs."
        actions={
          isAdmin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New entry
            </Button>
          )
        }
      />
      <RpaNav />
      <div className="flex flex-col gap-4">
        <SectionCard
          title="Entries"
          description={
            <>
              Use one in a step as <code className="font-mono text-zinc-300">{'{{ vault.portal.password }}'}</code>, or pick it in a Type step.
            </>
          }
          bodyClassName="p-0"
        >
          <QueryState query={vault}>
            {(list) =>
              list.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Lock />}
                  title="The vault is empty"
                  description={isAdmin ? 'Add the logins and API keys your bots need.' : 'An admin adds the logins and API keys bots need.'}
                />
              ) : (
                <Table>
                  <THead>
                    <TH>Name</TH>
                    <TH>Type</TH>
                    <TH>Fields</TH>
                    <TH>Bots allowed</TH>
                    <TH>Used by</TH>
                    <TH className="text-right">Last used</TH>
                    {isAdmin && <TH className="w-20" />}
                  </THead>
                  <tbody>
                    {list.map((v) => (
                      <TR key={v.id}>
                        <TD>
                          <div className="font-mono text-[13px] text-zinc-100">{v.name}</div>
                          {v.description && <p className="max-w-xs truncate text-xs text-zinc-500">{v.description}</p>}
                        </TD>
                        <TD>
                          <Badge tone="neutral">{TYPE_META[v.type].label}</Badge>
                        </TD>
                        <TD className="font-mono text-xs text-zinc-400">{[...v.fields, ...(v.fields.includes('secret') || v.fields.includes('totp') ? ['code'] : [])].join(', ')}</TD>
                        <TD className="text-xs">{v.access === 'all' ? <span className="text-zinc-400">Every bot</span> : <span className="text-amber-200">{v.botIds.length} selected</span>}</TD>
                        <TD className="text-xs">
                          {v.usedBy.length ? (
                            <span className="flex flex-wrap gap-x-2">
                              {v.usedBy.map((b) => (
                                <Link key={b.id} to={`/rpa/bots/${b.id}`} className="text-zinc-300 hover:text-accent-200">
                                  {b.name}
                                </Link>
                              ))}
                            </span>
                          ) : (
                            <span className="text-zinc-600">No bots</span>
                          )}
                        </TD>
                        <TD className="text-right text-xs whitespace-nowrap text-zinc-500">{v.lastUsedAt ? relativeTime(v.lastUsedAt) : 'Never'}</TD>
                        {isAdmin && (
                          <TD className="text-right">
                            <div className="flex justify-end gap-0.5">
                              <IconButton label={`Edit ${v.name}`} size="sm" onClick={() => setEditing(v)}>
                                <Pencil />
                              </IconButton>
                              <IconButton label={`Delete ${v.name}`} size="sm" onClick={() => void remove(v)}>
                                <Trash2 />
                              </IconButton>
                            </div>
                          </TD>
                        )}
                      </TR>
                    ))}
                  </tbody>
                </Table>
              )
            }
          </QueryState>
        </SectionCard>
        <EnvVars />
      </div>
      {editing && <VaultModal entry={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function VaultModal({ entry, onClose }: { entry: RpaVaultEntry | null; onClose: () => void }) {
  const qc = useQueryClient();
  const bots = useRpaBots();
  const [name, setName] = useState(entry?.name ?? '');
  const [type, setType] = useState<RpaVaultType>(entry?.type ?? 'login');
  const [description, setDescription] = useState(entry?.description ?? '');
  const [access, setAccess] = useState<'all' | 'selected'>(entry?.access ?? 'all');
  const [botIds, setBotIds] = useState<string[]>(entry?.botIds ?? []);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const required = RPA_VAULT_FIELDS[type];
  const optional = RPA_VAULT_OPTIONAL_FIELDS[type];
  const nameOk = !!entry || NAME_RE.test(name.trim());
  const missing = entry ? [] : required.filter((f) => !fields[f]?.trim());

  const save = async () => {
    setBusy(true);
    setError(null);
    const given = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ''));
    try {
      if (entry) {
        await rpaApi.updateVault(entry.id, { description, access, botIds: access === 'selected' ? botIds : [], ...(Object.keys(given).length ? { fields: given } : {}) });
      } else {
        await rpaApi.createVault({ name: name.trim(), type, description, access, botIds: access === 'selected' ? botIds : [], fields: given });
      }
      void qc.invalidateQueries({ queryKey: ['rpa', 'vault'] });
      toast.success(entry ? `Saved ${entry.name}` : `Added ${name.trim()} to the vault`);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={entry ? `Edit ${entry.name}` : 'New vault entry'}
      icon={<KeyRound />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!nameOk || missing.length > 0 || (access === 'selected' && botIds.length === 0)} onClick={() => void save()}>
            {entry ? 'Save' : 'Add entry'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!entry && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
            <Field label="Name" hint="Bots refer to it by this name." error={name && !nameOk ? 'Start with a letter; letters, digits and _ only.' : undefined}>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="supplier_portal" mono autoFocus />
            </Field>
            <Field label="Type">
              <Select
                value={type}
                onChange={(e) => {
                  setType(e.target.value as RpaVaultType);
                  setFields({});
                }}
                options={RPA_VAULT_TYPES.map((t) => ({ value: t, label: TYPE_META[t].label }))}
              />
            </Field>
          </div>
        )}
        <p className="-mt-1 text-xs text-zinc-500">{TYPE_META[type].hint}</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[...required, ...optional].map((f) => (
            <Field
              key={f}
              label={FIELD_LABEL[f] ?? f}
              hint={entry ? (entry.fields.includes(f) ? 'Saved. Leave empty to keep it.' : 'Not set.') : optional.includes(f) ? 'Optional. Base32 or an otpauth:// link.' : undefined}
            >
              {f === 'value' ? (
                <Textarea rows={3} value={fields[f] ?? ''} onChange={(e) => setFields({ ...fields, [f]: e.target.value })} placeholder={entry ? '••••••••' : ''} />
              ) : (
                <Input
                  type={secretField(f) ? 'password' : 'text'}
                  autoComplete="off"
                  value={fields[f] ?? ''}
                  onChange={(e) => setFields({ ...fields, [f]: e.target.value })}
                  placeholder={entry && entry.fields.includes(f) ? '••••••••' : ''}
                  mono={f !== 'username'}
                />
              )}
            </Field>
          ))}
        </div>
        <Field label="Description" hint="Optional">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Service account for the supplier portal, owned by Finance Ops" maxLength={500} />
        </Field>
        <Field label="Which bots may use it">
          <SegmentedControl
            value={access}
            onChange={setAccess}
            options={[
              { value: 'all', label: 'Every bot' },
              { value: 'selected', label: 'Only selected bots' },
            ]}
          />
        </Field>
        {access === 'selected' && (
          <MultiSelect
            options={(bots.data ?? []).map((b) => ({ value: b.id, label: b.name }))}
            value={botIds}
            onChange={setBotIds}
            placeholder="Choose bots"
            emptyText="No bots yet"
          />
        )}
        {error && <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}

/** Plain (non-secret) settings every bot can read as {{ env.NAME }}. */
function EnvVars() {
  const env = useRpaEnv();
  const isAdmin = useCan('admin');
  return (
    <SectionCard
      title="Environment variables"
      icon={<Variable className="size-4" />}
      description={
        <>
          Settings that are not secret, such as a portal's base URL. Bots read them as <code className="font-mono text-zinc-300">{'{{ env.PORTAL_URL }}'}</code>.
        </>
      }
    >
      <QueryState query={env}>{(data) => <EnvEditor key={JSON.stringify(data.vars)} vars={data.vars} readOnly={!isAdmin} />}</QueryState>
    </SectionCard>
  );
}

function EnvEditor({ vars, readOnly }: { vars: Record<string, string>; readOnly: boolean }) {
  const qc = useQueryClient();
  const initial = Object.entries(vars).map(([k, v], i) => ({ key: i + 1, name: k, value: v }));
  const [rows, setRows] = useState(initial.length || readOnly ? initial : [{ key: 1, name: '', value: '' }]);
  const [busy, setBusy] = useState(false);
  const names = rows.map((r) => r.name.trim()).filter(Boolean);
  const invalid = rows.find((r) => r.name.trim() && !ENV_RE.test(r.name.trim()));
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  const next = Object.fromEntries(rows.filter((r) => r.name.trim()).map((r) => [r.name.trim(), r.value]));
  const dirty = JSON.stringify(Object.entries(next).sort()) !== JSON.stringify(Object.entries(vars).sort());

  const save = async () => {
    setBusy(true);
    try {
      const res = await rpaApi.saveEnv(next);
      qc.setQueryData(['rpa', 'env'], res);
      toast.success('Environment variables saved');
    } catch (err) {
      toast.error('Could not save', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  if (readOnly && !rows.length) return <p className="text-sm text-zinc-500">None set.</p>;
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r) => (
        <div key={r.key} className="grid grid-cols-[14rem_minmax(0,1fr)_2rem] items-center gap-2">
          <Input
            inputSize="sm"
            mono
            value={r.name}
            readOnly={readOnly}
            placeholder="PORTAL_URL"
            aria-invalid={r === invalid}
            className={r === invalid || (dup && r.name.trim() === dup) ? 'border-rose-500/60' : undefined}
            onChange={(e) => setRows(rows.map((x) => (x.key === r.key ? { ...x, name: e.target.value } : x)))}
          />
          <Input inputSize="sm" mono value={r.value} readOnly={readOnly} placeholder="https://portal.example.com" onChange={(e) => setRows(rows.map((x) => (x.key === r.key ? { ...x, value: e.target.value } : x)))} />
          {!readOnly && (
            <IconButton label="Remove variable" size="sm" onClick={() => setRows(rows.filter((x) => x.key !== r.key))}>
              <Trash2 />
            </IconButton>
          )}
        </div>
      ))}
      {!readOnly && (
        <div className="mt-1 flex items-center gap-2">
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setRows([...rows, { key: Math.max(0, ...rows.map((r) => r.key)) + 1, name: '', value: '' }])}>
            Add variable
          </Button>
          {invalid && <span className="text-xs text-amber-300">"{invalid.name.trim()}" must start with a letter or _ and use letters, digits and _.</span>}
          {dup && !invalid && <span className="text-xs text-amber-300">"{dup}" appears twice.</span>}
          <Button size="sm" variant="primary" className="ml-auto" loading={busy} disabled={!dirty || !!invalid || !!dup} onClick={() => void save()}>
            Save variables
          </Button>
        </div>
      )}
    </div>
  );
}
