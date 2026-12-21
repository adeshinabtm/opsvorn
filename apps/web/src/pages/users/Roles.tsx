// Roles tab: built-in and custom roles, a permission comparison matrix and the custom role editor.
import { clsx } from 'clsx';
import { Check, Copy, Lock, Minus, Pencil, Plus, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { rankForPermissions, rolePermissions } from '@shared/platform';
import { ROLES } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, titleCase } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import type { Role } from '../../lib/types';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { RoleBadge } from '../../components/status';
import { Badge, Button, Card } from '../../components/ui';
import { useHasPermission, usePermissions } from '../auth/api';
import { usersApi, usePermissionCatalog, useRoles, type PermissionCatalog, type RoleInfo } from './api';
import { groupPermissions, PermissionMatrix, SensitiveMark } from './components';

interface Draft {
  id?: string;
  name: string;
  description: string;
  permissions: string[];
}

function RoleEditor({ draft, catalog, memberCount, onClose }: { draft: Draft; catalog: PermissionCatalog; memberCount: number; onClose: () => void }) {
  const mine = usePermissions();
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [permissions, setPermissions] = useState<string[]>(draft.permissions);
  const [showErrors, setShowErrors] = useState(false);
  const level = rankForPermissions(permissions);
  const sensitive = catalog.permissions.filter((p) => p.sensitive && permissions.includes(p.id)).length;
  const missing = permissions.filter((p) => !mine.has(p));
  const errors = {
    name: name.trim() ? (ROLES.includes(name.trim().toLowerCase() as Role) ? 'That is a built-in role name' : null) : 'Name the role',
    permissions: permissions.length ? null : 'Pick at least one permission',
  };
  const save = useAction(
    () =>
      draft.id
        ? usersApi.updateRole(draft.id, { name: name.trim(), description: description.trim(), permissions })
        : usersApi.createRole({ name: name.trim(), description: description.trim() || undefined, permissions }),
    { invalidate: ['roles', 'users', 'service-accounts'], success: (r) => (draft.id ? `${r.name} updated` : `${r.name} created`), onSuccess: onClose },
  );
  const submit = () => {
    setShowErrors(true);
    if (!errors.name && !errors.permissions) save.mutate();
  };
  const preset = (role: Role) => setPermissions(rolePermissions(role).filter((p) => mine.has(p)));
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<ShieldCheck />}
      title={draft.id ? `Edit ${draft.name}` : 'New custom role'}
      description="Custom roles grant exactly the permissions you pick. You can only grant permissions you have yourself."
      footer={
        <>
          <span className="mr-auto text-xs text-zinc-500">
            {pluralize(permissions.length, 'permission')}
            {sensitive > 0 && <span className="text-amber-300/90"> · {sensitive} sensitive</span>}
            {' · '}
            {level ? `acts as ${titleCase(level)} where built-in roles apply` : 'below Viewer: some pages will be hidden'}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={missing.length > 0} onClick={submit}>
            {draft.id ? 'Save role' : 'Create role'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="r-name" error={showErrors ? errors.name : undefined}>
            <Input id="r-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Incident commander" maxLength={60} autoFocus />
          </Field>
          <Field label="Description" htmlFor="r-desc">
            <Textarea id="r-desc" rows={1} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Who should get this role" maxLength={300} />
          </Field>
        </FormGrid>
        {draft.id && memberCount > 0 && (
          <p className="rounded-md border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
            {pluralize(memberCount, 'member')} {memberCount === 1 ? 'has' : 'have'} this role; changes apply to them immediately.
          </p>
        )}
        {missing.length > 0 && (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            This role has {pluralize(missing.length, 'permission')} you do not have, so you cannot change it.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-zinc-500">Start from</span>
          {(['viewer', 'responder', 'admin'] as const).map((r) => (
            <Button key={r} size="xs" variant="subtle" onClick={() => preset(r)}>
              {titleCase(r)}
            </Button>
          ))}
          <Button size="xs" variant="ghost" onClick={() => setPermissions([])}>
            Clear
          </Button>
          {showErrors && errors.permissions && <span className="text-xs text-rose-400">{errors.permissions}</span>}
        </div>
        <PermissionMatrix catalog={catalog} value={permissions} onChange={setPermissions} allowed={mine} />
      </div>
    </Modal>
  );
}

function RoleDrawer({ role, catalog, onClose, onEdit, onDuplicate }: { role: RoleInfo; catalog: PermissionCatalog; onClose: () => void; onEdit?: () => void; onDuplicate?: () => void }) {
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          {role.builtIn ? <RoleBadge role={role.id as Role} /> : <Badge tone="orange" icon={<ShieldCheck />}>Custom</Badge>}
          {role.builtIn ? titleCase(role.name) : role.name}
        </span>
      }
      description={role.description || undefined}
      footer={
        (onEdit || onDuplicate) && (
          <>
            {onDuplicate && (
              <Button variant="ghost" icon={<Copy />} onClick={onDuplicate}>
                {role.builtIn ? 'Customize a copy' : 'Duplicate'}
              </Button>
            )}
            {onEdit && (
              <Button variant="primary" icon={<Pencil />} onClick={onEdit}>
                Edit
              </Button>
            )}
          </>
        )
      }
    >
      <div className="mb-4 flex flex-wrap gap-2 text-xs text-zinc-400">
        <Badge tone="neutral">{pluralize(role.memberCount, 'member')}</Badge>
        <Badge tone="neutral">
          {role.permissions.length}/{catalog.permissions.length} permissions
        </Badge>
        {!role.builtIn && role.baseRole && <Badge tone="slate">Acts as {titleCase(role.baseRole)}</Badge>}
        {role.builtIn && (
          <Badge tone="slate" icon={<Lock />}>
            Built-in
          </Badge>
        )}
      </div>
      <PermissionMatrix compact catalog={catalog} value={role.permissions} />
    </Drawer>
  );
}

function CompareMatrix({ catalog, roles }: { catalog: PermissionCatalog; roles: RoleInfo[] }) {
  const groups = useMemo(() => groupPermissions(catalog), [catalog]);
  const sets = useMemo(() => roles.map((r) => new Set(r.permissions)), [roles]);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-separate border-spacing-0 text-left">
        <thead>
          <tr>
            <th className="sticky left-0 z-10 bg-zinc-900 px-3 py-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Permission</th>
            {roles.map((r) => (
              <th key={r.id} className="px-2 py-2 text-center text-[11px] font-semibold whitespace-nowrap text-zinc-300">
                <span className={clsx('inline-block max-w-28 truncate align-bottom', !r.builtIn && 'text-orange-200')} title={r.name}>
                  {r.builtIn ? titleCase(r.name) : r.name}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map(({ group, items }) => (
            <FragmentRows key={group} group={group} span={roles.length + 1}>
              {items.map((p) => (
                <tr key={p.id} className="hover:bg-zinc-800/20">
                  <td className="sticky left-0 z-10 border-t border-zinc-800/60 bg-zinc-900 px-3 py-1.5">
                    <span className="flex items-center gap-1.5 text-[12px] text-zinc-300" title={p.description}>
                      {p.label}
                      {p.sensitive && <SensitiveMark />}
                    </span>
                  </td>
                  {sets.map((s, i) => (
                    <td key={roles[i]!.id} className="border-t border-zinc-800/60 px-2 py-1.5 text-center">
                      {s.has(p.id) ? <Check className="mx-auto size-3.5 text-emerald-400" aria-label="Yes" /> : <Minus className="mx-auto size-3 text-zinc-700" aria-label="No" />}
                    </td>
                  ))}
                </tr>
              ))}
            </FragmentRows>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FragmentRows({ group, span, children }: { group: string; span: number; children: ReactNode }) {
  return (
    <>
      <tr>
        <td colSpan={span} className="border-t border-zinc-800 bg-zinc-950/40 px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
          {group}
        </td>
      </tr>
      {children}
    </>
  );
}

export function RolesTab({ creating, setCreating }: { creating: boolean; setCreating: (v: boolean) => void }) {
  const roles = useRoles();
  const catalog = usePermissionCatalog();
  const canWrite = useHasPermission('roles.write');
  const mine = usePermissions();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [viewing, setViewing] = useState<RoleInfo | null>(null);
  const remove = useAction((r: RoleInfo) => usersApi.deleteRole(r.id), { invalidate: ['roles', 'users', 'service-accounts'], success: (_d, r) => `${r.name} deleted` });

  if (roles.isLoading || catalog.isLoading) return <LoadingState />;
  if (roles.error || catalog.error) return <ErrorState error={roles.error ?? catalog.error} onRetry={() => void Promise.all([roles.refetch(), catalog.refetch()])} />;
  const list = roles.data ?? [];
  const cat = catalog.data!;
  const builtIn = list.filter((r) => r.builtIn);
  const custom = list.filter((r) => !r.builtIn);
  const editable = (r: RoleInfo) => canWrite && !r.builtIn && r.permissions.every((p) => mine.has(p));
  const duplicate = (r: RoleInfo) =>
    setDraft({ name: r.builtIn ? `${titleCase(r.name)} (custom)` : `${r.name} copy`, description: r.description ?? '', permissions: r.permissions.filter((p) => mine.has(p)) });
  const editDraft = creating ? { name: '', description: '', permissions: rolePermissions('viewer').filter((p) => mine.has(p)) } : draft;
  const draftMembers = draft?.id ? (list.find((r) => r.id === draft.id)?.memberCount ?? 0) : 0;

  const card = (r: RoleInfo) => {
    const sensitive = cat.permissions.filter((p) => p.sensitive && r.permissions.includes(p.id)).length;
    return (
      <div key={r.id} className="group flex flex-col gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 transition-colors hover:border-zinc-700">
        <button type="button" onClick={() => setViewing(r)} className="focus-ring flex cursor-pointer flex-col gap-2 rounded-md text-left">
          <div className="flex items-center justify-between gap-2">
            {r.builtIn ? (
              <RoleBadge role={r.id as Role} />
            ) : (
              <span className="flex min-w-0 items-center gap-1.5 text-[14px] font-semibold text-zinc-100">
                <ShieldCheck className="size-4 shrink-0 text-orange-300" />
                <span className="truncate">{r.name}</span>
              </span>
            )}
            <span className="text-[11px] text-zinc-500">{pluralize(r.memberCount, 'member')}</span>
          </div>
          <p className="line-clamp-2 min-h-8 text-xs leading-relaxed text-zinc-500">{r.description || 'No description.'}</p>
        </button>
        <div className="mt-auto flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800" title={`${r.permissions.length} of ${cat.permissions.length} permissions`}>
              <div className={clsx('h-full rounded-full', r.builtIn ? 'bg-accent-400/70' : 'bg-orange-400/70')} style={{ width: `${(r.permissions.length / cat.permissions.length) * 100}%` }} />
            </div>
            <span className="tabular text-[11px] text-zinc-500">{r.permissions.length}</span>
            {sensitive > 0 && (
              <span className="flex items-center gap-0.5 text-[11px] text-amber-300/80" title={`${sensitive} sensitive permissions`}>
                <ShieldAlert className="size-3" />
                {sensitive}
              </span>
            )}
          </div>
          {canWrite && (
            <div className="flex items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
              <Button size="xs" variant="ghost" icon={<Copy />} onClick={() => duplicate(r)} aria-label={`Duplicate ${r.name}`}>
                {r.builtIn ? 'Customize' : 'Copy'}
              </Button>
              {editable(r) && (
                <Button size="xs" variant="ghost" icon={<Pencil />} onClick={() => setDraft({ id: r.id, name: r.name, description: r.description ?? '', permissions: r.permissions })}>
                  Edit
                </Button>
              )}
              {editable(r) && (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<Trash2 />}
                  aria-label={`Delete ${r.name}`}
                  className="text-rose-300"
                  onClick={async () => {
                    if (
                      await confirmDialog({
                        title: `Delete ${r.name}?`,
                        message: r.memberCount
                          ? `${pluralize(r.memberCount, 'member')} with this role fall back to the built-in ${titleCase(r.baseRole ?? 'viewer')} role.`
                          : 'Nobody has this role.',
                        confirmLabel: 'Delete role',
                        danger: true,
                      })
                    )
                      remove.mutate(r);
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      {editDraft && (
        <RoleEditor
          key={editDraft.id ?? 'new'}
          draft={editDraft}
          catalog={cat}
          memberCount={draftMembers}
          onClose={() => {
            setDraft(null);
            setCreating(false);
          }}
        />
      )}
      {viewing && (
        <RoleDrawer
          role={viewing}
          catalog={cat}
          onClose={() => setViewing(null)}
          onDuplicate={
            canWrite
              ? () => {
                  setViewing(null);
                  duplicate(viewing);
                }
              : undefined
          }
          onEdit={
            editable(viewing)
              ? () => {
                  setViewing(null);
                  setDraft({ id: viewing.id, name: viewing.name, description: viewing.description ?? '', permissions: viewing.permissions });
                }
              : undefined
          }
        />
      )}
      <div>
        <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Built-in roles</h3>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[...builtIn].reverse().map(card)}</div>
      </div>
      <div>
        <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Custom roles</h3>
        {custom.length ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{custom.map(card)}</div>
        ) : (
          <Card>
            <EmptyState
              compact
              icon={<ShieldCheck />}
              title="No custom roles"
              description="Built-in roles cover most teams. Create a custom role when someone needs a precise set of permissions, such as editing status pages without managing on-call."
              action={
                canWrite && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                    New role
                  </Button>
                )
              }
            />
          </Card>
        )}
      </div>
      <SectionCard title="Compare roles" description="Which permissions each role grants. Sensitive permissions are marked." bodyClassName="p-0">
        <CompareMatrix catalog={cat} roles={[...builtIn, ...custom]} />
      </SectionCard>
    </div>
  );
}
