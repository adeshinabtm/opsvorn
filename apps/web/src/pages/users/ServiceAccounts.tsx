// Service accounts: non-human members that own API keys for CI, Terraform and integrations.
import { Bot, EllipsisVertical, KeyRound, Pencil, Plus, Power, PowerOff, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import type { Role } from '../../lib/types';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, Textarea } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useHasPermission } from '../auth/api';
import { usersApi, useRoles, useServiceAccounts, useTeams, type ServiceAccount } from './api';
import { ApiKeysPanel } from './ApiKeys';
import { AccessBadge, AccessPicker, TeamBadge, TeamList, useOpenParam, type AccessValue } from './components';

const INVALIDATE = ['service-accounts', 'users', 'teams', 'roles', 'api-keys'];

function ServiceAccountModal({ account, onClose, onCreated }: { account?: ServiceAccount; onClose: () => void; onCreated?: (a: ServiceAccount) => void }) {
  const roles = useRoles();
  const teams = useTeams();
  const [name, setName] = useState(account?.name ?? '');
  const [description, setDescription] = useState(account?.description ?? '');
  const [access, setAccess] = useState<AccessValue>({ role: (account?.role as Role) ?? 'viewer', customRoleId: account?.customRoleId ?? null });
  const [teamIds, setTeamIds] = useState<string[]>(account?.teams.map((t) => t.id) ?? []);
  const [showErrors, setShowErrors] = useState(false);
  const save = useAction(
    async () => {
      const role = access.role === 'owner' ? 'admin' : access.role;
      if (!account) return usersApi.createServiceAccount({ name: name.trim(), description: description.trim() || undefined, role, customRoleId: access.customRoleId, teamIds });
      const accessChanged = access.customRoleId !== account.customRoleId || (!access.customRoleId && access.role !== account.role);
      const updated = await usersApi.updateServiceAccount(account.id, {
        name: name.trim(),
        description: description.trim(),
        ...(accessChanged ? (access.customRoleId ? { customRoleId: access.customRoleId } : { role, customRoleId: null }) : {}),
      });
      const before = new Set(account.teams.map((t) => t.id));
      for (const id of teamIds) if (!before.has(id)) await usersApi.setTeamMember(id, account.id, 'member');
      for (const id of before) if (!teamIds.includes(id)) await usersApi.removeTeamMember(id, account.id);
      return updated as ServiceAccount;
    },
    {
      invalidate: INVALIDATE,
      success: (a) => (account ? 'Service account updated' : `${a.name} created`),
      onSuccess: (a) => {
        onClose();
        if (!account) onCreated?.(a);
      },
    },
  );
  const submit = () => {
    setShowErrors(true);
    if (name.trim()) save.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Bot />}
      title={account ? `Edit ${account.name}` : 'New service account'}
      description="Service accounts are not people: they cannot sign in, are never paged, and keep their keys working when someone leaves."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {account ? 'Save' : 'Create service account'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Name" required htmlFor="sa-name" error={showErrors && !name.trim() ? 'Name the account' : undefined}>
          <Input id="sa-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="terraform-ci" maxLength={80} autoFocus />
        </Field>
        <Field label="Description" htmlFor="sa-desc">
          <Textarea id="sa-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What uses it and who owns it" maxLength={500} />
        </Field>
        <Field label="Access">
          <AccessPicker value={access} onChange={setAccess} roles={roles.data} builtIns={['viewer', 'responder', 'admin']} />
        </Field>
        <Field label="Teams" hint="Optional. Lets the team's admins see the account's team keys.">
          <MultiSelect value={teamIds} onChange={setTeamIds} placeholder="No teams" options={(teams.data ?? []).map((t) => ({ value: t.id, label: t.name }))} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ServiceAccountDrawer({ account, onClose, onEdit }: { account: ServiceAccount; onClose: () => void; onEdit: () => void }) {
  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={
        <span className="flex items-center gap-2">
          <Bot className="size-4 text-zinc-400" />
          {account.name}
          {account.deactivatedAt && <Badge tone="rose">Deactivated</Badge>}
        </span>
      }
      description={account.description || 'Service account'}
      footer={
        <Button icon={<Pencil />} onClick={onEdit}>
          Edit
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <DescriptionList
          items={[
            ['Access', <AccessBadge key="a" role={account.role} customRoleName={account.customRoleName} />],
            [
              'Teams',
              account.teams.length ? (
                <span key="t" className="flex flex-wrap gap-1.5">
                  {account.teams.map((t) => (
                    <TeamBadge key={t.id} team={t} />
                  ))}
                </span>
              ) : (
                'Not on any team'
              ),
            ],
            ['Created', formatDate(account.createdAt)],
            ['Last used', <RelativeTime key="u" value={account.lastUsedAt} fallback="Never" />],
          ]}
        />
        <ApiKeysPanel userId={account.id} canCreate={!account.deactivatedAt} compact />
      </div>
    </Drawer>
  );
}

export function ServiceAccountsTab({ creating, setCreating }: { creating: boolean; setCreating: (v: boolean) => void }) {
  const accounts = useServiceAccounts();
  const canWrite = useHasPermission('service_accounts.write');
  const [editing, setEditing] = useState<ServiceAccount | null>(null);
  const [open, setOpen] = useOpenParam('account');
  const toggle = useAction((a: ServiceAccount) => (a.deactivatedAt ? usersApi.reactivateServiceAccount(a.id) : usersApi.deactivateServiceAccount(a.id)), {
    invalidate: INVALIDATE,
    success: (_d, a) => `${a.name} ${a.deactivatedAt ? 'reactivated' : 'deactivated'}`,
  });
  const remove = useAction((a: ServiceAccount) => usersApi.deleteServiceAccount(a.id), { invalidate: INVALIDATE, success: (_d, a) => `${a.name} deleted` });
  const list = accounts.data ?? [];
  const current = open ? list.find((a) => a.id === open) : undefined;

  return (
    <>
      {creating && <ServiceAccountModal onClose={() => setCreating(false)} onCreated={(a) => setOpen(a.id)} />}
      {editing && <ServiceAccountModal account={editing} onClose={() => setEditing(null)} />}
      {current && <ServiceAccountDrawer account={current} onClose={() => setOpen(null)} onEdit={() => setEditing(current)} />}
      {accounts.isLoading ? (
        <LoadingState />
      ) : accounts.error ? (
        <ErrorState error={accounts.error} onRetry={() => void accounts.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<Bot />}
            title="No service accounts"
            description="Give CI pipelines, Terraform and integrations their own identity, with a role, team and API keys that do not depend on any person."
            action={
              canWrite && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                  New service account
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <THead>
              <TH>Account</TH>
              <TH>Access</TH>
              <TH>Teams</TH>
              <TH>Keys</TH>
              <TH>Last used</TH>
              <TH className="w-10">
                <span className="sr-only">Actions</span>
              </TH>
            </THead>
            <tbody>
              {list.map((a) => (
                <TR key={a.id} onClick={() => setOpen(a.id)}>
                  <TD>
                    <div className="flex items-center gap-2.5">
                      <span className="flex size-7 items-center justify-center rounded-md bg-zinc-800 text-zinc-400 ring-1 ring-zinc-700/60">
                        <Bot className="size-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-100">
                          <span className="truncate">{a.name}</span>
                          {a.deactivatedAt && <Badge tone="rose">Deactivated</Badge>}
                        </div>
                        <div className="max-w-72 truncate text-xs text-zinc-500">{a.description || a.email}</div>
                      </div>
                    </div>
                  </TD>
                  <TD>
                    <AccessBadge role={a.role} customRoleName={a.customRoleName} />
                  </TD>
                  <TD>
                    <TeamList teams={a.teams} />
                  </TD>
                  <TD>
                    <span className="flex items-center gap-1.5 text-xs text-zinc-400">
                      <KeyRound className="size-3.5 text-zinc-500" />
                      {a.keyCount}
                      {a.nextKeyExpiry && <span className="text-[11px] text-zinc-500">· next expiry {formatDate(a.nextKeyExpiry)}</span>}
                    </span>
                  </TD>
                  <TD>
                    <span className="text-xs text-zinc-400">
                      <RelativeTime value={a.lastUsedAt} fallback="Never" />
                    </span>
                  </TD>
                  <TD>
                    {canWrite && (
                      <div onClick={(e) => e.stopPropagation()}>
                        <Menu
                          trigger={({ toggle: t }) => (
                            <IconButton label={`Actions for ${a.name}`} onClick={t}>
                              <EllipsisVertical />
                            </IconButton>
                          )}
                          items={[
                            { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(a) },
                            { label: 'Manage keys', icon: <KeyRound />, onClick: () => setOpen(a.id) },
                            'divider',
                            {
                              label: a.deactivatedAt ? 'Reactivate' : 'Deactivate',
                              icon: a.deactivatedAt ? <Power /> : <PowerOff />,
                              onClick: async () => {
                                if (
                                  a.deactivatedAt ||
                                  (await confirmDialog({
                                    title: `Deactivate ${a.name}?`,
                                    message: `Its ${pluralize(a.keyCount, 'API key')} stop working until it is reactivated.`,
                                    confirmLabel: 'Deactivate',
                                    danger: true,
                                  }))
                                )
                                  toggle.mutate(a);
                              },
                            },
                            {
                              label: 'Delete',
                              icon: <Trash2 />,
                              danger: true,
                              onClick: async () => {
                                if (
                                  await confirmDialog({
                                    title: `Delete ${a.name}?`,
                                    message: `This revokes its ${pluralize(a.keyCount, 'API key')} permanently.`,
                                    confirmLabel: 'Delete service account',
                                    danger: true,
                                    typeToConfirm: a.name,
                                  })
                                )
                                  remove.mutate(a);
                              },
                            },
                          ]}
                        />
                      </div>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </>
  );
}
