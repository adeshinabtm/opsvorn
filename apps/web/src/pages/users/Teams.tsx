// Teams tab: team cards and a drawer to manage members, owned resources, keys and settings.
import { clsx } from 'clsx';
import { Boxes, KeyRound, Plus, Search, Settings2, ShieldCheck, Tag, Trash2, UserMinus, UserPlus, Users as UsersIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { slugifyHandle, TEAM_COLORS, TEAM_HANDLE_RE, TEAM_RESOURCE_LABELS, TEAM_RESOURCE_TYPES, type TeamResourceType } from '@shared/platform';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, titleCase } from '../../lib/format';
import { useAction, useDebounced } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, Tabs } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SearchInput, Select, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { useHasPermission } from '../auth/api';
import { usersApi, useDirectory, useTeam, useTeams, type Team, type TeamDetail } from './api';
import { ApiKeysPanel } from './ApiKeys';
import { ServiceBadge, TeamTile, teamColor, useOpenParam } from './components';

const RESOURCE_PATHS: Record<TeamResourceType, (id: string) => string> = {
  service: (id) => `/services/${id}`,
  monitor: (id) => `/monitors/${id}`,
  dashboard: (id) => `/dashboards/${id}`,
  schedule: (id) => `/schedules/${id}`,
  escalation_policy: (id) => `/escalation-policies/${id}`,
  slo: (id) => `/slos/${id}`,
  status_page: (id) => `/status-pages/${id}`,
};

function TeamModal({ team, onClose, onSaved }: { team?: Team | TeamDetail; onClose: () => void; onSaved?: (t: Team) => void }) {
  const directory = useDirectory();
  const [name, setName] = useState(team?.name ?? '');
  const [handle, setHandle] = useState(team?.handle ?? '');
  const [handleTouched, setHandleTouched] = useState(Boolean(team));
  const [description, setDescription] = useState(team?.description ?? '');
  const [color, setColor] = useState(team?.color ?? TEAM_COLORS[0]);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [showErrors, setShowErrors] = useState(false);
  const effectiveHandle = handleTouched ? handle : slugifyHandle(name);
  const errors = {
    name: name.trim() ? null : 'Name is required',
    handle: TEAM_HANDLE_RE.test(effectiveHandle) ? null : 'Lowercase letters, digits and dashes, starting with a letter or digit',
  };
  const save = useAction(
    () =>
      team
        ? usersApi.updateTeam(team.id, { name: name.trim(), handle: effectiveHandle, description: description.trim(), color })
        : usersApi.createTeam({
            name: name.trim(),
            handle: effectiveHandle,
            description: description.trim() || undefined,
            color,
            members: memberIds.map((userId) => ({ userId, role: 'member' as const })),
          }),
    {
      invalidate: ['teams', 'users'],
      success: (t) => (team ? 'Team updated' : `${t.name} created`),
      onSuccess: (t) => {
        onSaved?.(t);
        onClose();
      },
    },
  );
  const submit = () => {
    setShowErrors(true);
    if (!errors.name && !errors.handle) save.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      icon={<UsersIcon />}
      title={team ? `Edit ${team.name}` : 'New team'}
      description={team ? undefined : 'Teams own services, monitors and on-call, and can hold their own API keys.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {team ? 'Save' : 'Create team'}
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
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="t-name" error={showErrors ? errors.name : undefined}>
            <Input id="t-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Payments" maxLength={80} autoFocus />
          </Field>
          <Field label="Handle" htmlFor="t-handle" error={showErrors ? errors.handle : undefined} hint={`Tag resources with team:${effectiveHandle || 'handle'}`}>
            <Input
              id="t-handle"
              mono
              leading={<span className="text-xs">@</span>}
              value={effectiveHandle}
              onChange={(e) => {
                setHandleTouched(true);
                setHandle(e.target.value.toLowerCase());
              }}
              maxLength={48}
            />
          </Field>
        </FormGrid>
        <Field label="Description" htmlFor="t-desc">
          <Textarea id="t-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What the team owns and how to reach it" maxLength={500} />
        </Field>
        <Field label="Color">
          <div className="flex flex-wrap gap-1.5">
            {TEAM_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={c}
                title={titleCase(c)}
                onClick={() => setColor(c)}
                className={clsx('focus-ring size-6 cursor-pointer rounded-md ring-offset-2 ring-offset-zinc-900', teamColor(c).swatch, color === c ? 'ring-2 ring-zinc-200' : 'opacity-70 hover:opacity-100')}
              />
            ))}
          </div>
        </Field>
        {!team && (
          <Field label="Members" hint="You can make people team admins afterwards.">
            <MultiSelect
              value={memberIds}
              onChange={setMemberIds}
              placeholder="Add people"
              options={(directory.data ?? []).filter((u) => !u.deactivatedAt).map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
            />
          </Field>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function AssignResource({ team }: { team: TeamDetail }) {
  const [type, setType] = useState<TeamResourceType>('service');
  const [q, setQ] = useState('');
  const query = useDebounced(q, 250);
  const list = useQuery({ queryKey: ['teams', team.id, 'assignable', type, query], queryFn: () => usersApi.assignable(team.id, type, query) });
  const assign = useAction((r: { id: string; name: string }) => usersApi.assignResource(team.id, type, r.id), {
    invalidate: ['teams'],
    success: (_d, r) => `${r.name} assigned to ${team.name}`,
  });
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 p-2">
        <Select
          className="w-44"
          inputSize="sm"
          value={type}
          onChange={(e) => setType(e.target.value as TeamResourceType)}
          options={TEAM_RESOURCE_TYPES.map((t) => ({ value: t, label: TEAM_RESOURCE_LABELS[t] }))}
        />
        <Input inputSize="sm" className="min-w-40 flex-1" leading={<Search />} value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Find ${TEAM_RESOURCE_LABELS[type].toLowerCase()}…`} />
      </div>
      <ul className="max-h-56 overflow-y-auto p-1">
        {list.isLoading && <li className="px-2 py-3 text-center text-xs text-zinc-500">Loading…</li>}
        {list.data?.length === 0 && <li className="px-2 py-3 text-center text-xs text-zinc-500">Nothing found.</li>}
        {list.data?.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-900">
            <div className="min-w-0">
              <div className="truncate text-[13px] text-zinc-200">{r.name}</div>
              {r.team && !r.mine && <div className="text-[11px] text-zinc-500">Owned by {r.team.name}</div>}
            </div>
            {r.mine ? (
              <Badge tone="emerald">Owned</Badge>
            ) : (
              <Button size="xs" variant={r.team ? 'subtle' : 'secondary'} loading={assign.isPending && assign.variables?.id === r.id} onClick={() => assign.mutate(r)}>
                {r.team ? 'Move here' : 'Assign'}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

type DrawerTab = 'members' | 'resources' | 'keys';

function TeamDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const team = useTeam(id);
  const directory = useDirectory();
  const [tab, setTab] = useState<DrawerTab>('members');
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState<string[]>([]);
  const [assigning, setAssigning] = useState(false);
  const t = team.data;

  const setMember = useAction(({ userId, role }: { userId: string; role: 'admin' | 'member' }) => usersApi.setTeamMember(id, userId, role), {
    invalidate: ['teams', 'users'],
  });
  const addMembers = useAction(
    async (ids: string[]) => {
      for (const userId of ids) await usersApi.setTeamMember(id, userId, 'member');
    },
    { invalidate: ['teams', 'users'], success: (_d, ids) => `Added ${pluralize(ids.length, 'member')}`, onSuccess: () => setAdding([]) },
  );
  const removeMember = useAction((m: { id: string; name: string }) => usersApi.removeTeamMember(id, m.id), {
    invalidate: ['teams', 'users'],
    success: (_d, m) => `${m.name} removed from the team`,
  });
  const unassign = useAction((r: { type: TeamResourceType; id: string; name: string }) => usersApi.unassignResource(id, r.type, r.id), {
    invalidate: ['teams'],
    success: (_d, r) => `${r.name} unassigned`,
  });
  const remove = useAction(() => usersApi.deleteTeam(id), { invalidate: ['teams', 'users', 'api-keys'], success: 'Team deleted', onSuccess: onClose });

  const grouped = useMemo(() => {
    const m = new Map<TeamResourceType, TeamDetail['resources']>();
    for (const r of t?.resources ?? []) m.set(r.type, [...(m.get(r.type) ?? []), r]);
    return [...m.entries()];
  }, [t?.resources]);

  const memberIds = new Set(t?.members.map((m) => m.id));
  const candidates = (directory.data ?? []).filter((u) => !u.deactivatedAt && !memberIds.has(u.id));

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        t ? (
          <span className="flex items-center gap-3">
            <TeamTile team={t} size="lg" />
            <span className="min-w-0">
              <span className="flex items-center gap-2">
                <span className="truncate">{t.name}</span>
                {t.source === 'scim' && <Badge tone="sky">SCIM</Badge>}
                {t.myRole === 'admin' && (
                  <Badge tone="accent" icon={<ShieldCheck />}>
                    Team admin
                  </Badge>
                )}
              </span>
              <span className="block font-mono text-xs font-normal text-zinc-500">@{t.handle}</span>
            </span>
          </span>
        ) : (
          'Team'
        )
      }
      description={t?.description || undefined}
      footer={
        t?.canManage && (
          <>
            <Button
              variant="ghost"
              icon={<Trash2 />}
              className="mr-auto text-rose-300"
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: `Delete ${t.name}?`,
                    message: `Members keep their accounts. Resources become unowned, and the team's ${pluralize(t.apiKeyCount, 'API key')} stop working.`,
                    confirmLabel: 'Delete team',
                    danger: true,
                    typeToConfirm: t.handle,
                  })
                )
                  remove.mutate();
              }}
            >
              Delete
            </Button>
            <Button icon={<Settings2 />} onClick={() => setEditing(true)}>
              Edit team
            </Button>
          </>
        )
      }
    >
      {editing && t && <TeamModal team={t} onClose={() => setEditing(false)} />}
      {team.isLoading ? (
        <LoadingState />
      ) : team.error ? (
        <ErrorState error={team.error} onRetry={() => void team.refetch()} />
      ) : t ? (
        <div className="flex flex-col gap-4">
          <Tabs<DrawerTab>
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'members', label: 'Members', count: t.members.length, icon: <UsersIcon /> },
              { value: 'resources', label: 'Owns', count: t.resources.length, icon: <Boxes /> },
              { value: 'keys', label: 'API keys', count: t.apiKeyCount, icon: <KeyRound /> },
            ]}
          />
          {tab === 'members' && (
            <div className="flex flex-col gap-3">
              {t.canManage && (
                <div className="flex items-start gap-2">
                  <MultiSelect
                    className="flex-1"
                    value={adding}
                    onChange={setAdding}
                    placeholder="Add members…"
                    options={candidates.map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
                    emptyText="Everyone is already on this team"
                  />
                  <Button variant="primary" icon={<UserPlus />} disabled={!adding.length} loading={addMembers.isPending} onClick={() => addMembers.mutate(adding)}>
                    Add
                  </Button>
                </div>
              )}
              {t.members.length ? (
                <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
                  {t.members.map((m) => (
                    <li key={m.id} className="flex items-center gap-3 px-3 py-2">
                      <Avatar name={m.name} size="md" className={m.deactivatedAt ? 'opacity-50' : undefined} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[13px] text-zinc-100">
                          <span className="truncate">{m.name}</span>
                          {m.kind === 'service' && <ServiceBadge />}
                          {m.deactivatedAt && <Badge tone="rose">Deactivated</Badge>}
                          {m.source === 'scim' && <Badge tone="sky">SCIM</Badge>}
                        </div>
                        <div className="truncate text-xs text-zinc-500">{m.kind === 'service' ? 'Acts through API keys' : m.email}</div>
                      </div>
                      {t.canManage ? (
                        <>
                          <Select
                            inputSize="sm"
                            className="w-32"
                            aria-label={`Team role of ${m.name}`}
                            value={m.role}
                            onChange={(e) => setMember.mutate({ userId: m.id, role: e.target.value as 'admin' | 'member' })}
                            options={[
                              { value: 'member', label: 'Member' },
                              { value: 'admin', label: 'Team admin' },
                            ]}
                          />
                          <IconButton
                            label={`Remove ${m.name}`}
                            onClick={async () => {
                              if (await confirmDialog({ title: `Remove ${m.name} from ${t.name}?`, confirmLabel: 'Remove', danger: true })) removeMember.mutate(m);
                            }}
                          >
                            <UserMinus />
                          </IconButton>
                        </>
                      ) : (
                        m.role === 'admin' && <Badge tone="accent">Team admin</Badge>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState compact icon={<UsersIcon />} title="No members yet" />
              )}
              <p className="text-[11px] text-zinc-500">Team admins can manage members, owned resources and the team's API keys without organization-wide admin access.</p>
            </div>
          )}
          {tab === 'resources' && (
            <div className="flex flex-col gap-3">
              {t.canManage && (
                <div className="flex justify-end">
                  <Button size="sm" icon={<Plus />} onClick={() => setAssigning((v) => !v)}>
                    {assigning ? 'Done' : 'Assign resources'}
                  </Button>
                </div>
              )}
              {assigning && <AssignResource team={t} />}
              {grouped.length ? (
                grouped.map(([type, items]) => (
                  <div key={type}>
                    <h4 className="mb-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
                      {TEAM_RESOURCE_LABELS[type]} <span className="tabular text-zinc-600">{items.length}</span>
                    </h4>
                    <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
                      {items.map((r) => (
                        <li key={`${r.type}-${r.id}`} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <Link to={RESOURCE_PATHS[r.type](r.id)} className="truncate text-[13px] text-zinc-200 hover:text-accent-300">
                            {r.name}
                          </Link>
                          <span className="flex shrink-0 items-center gap-2">
                            {r.via === 'tag' ? (
                              <Badge tone="neutral" icon={<Tag />} title={`Tagged team:${t.handle}`}>
                                tag
                              </Badge>
                            ) : (
                              t.canManage && (
                                <IconButton size="sm" label={`Unassign ${r.name}`} onClick={() => unassign.mutate(r)}>
                                  <Trash2 />
                                </IconButton>
                              )
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              ) : (
                <EmptyState
                  compact
                  icon={<Boxes />}
                  title="Owns nothing yet"
                  description={`Assign services, monitors, schedules and more, or tag monitors and dashboards with team:${t.handle}.`}
                />
              )}
            </div>
          )}
          {tab === 'keys' && <ApiKeysPanel teamId={t.id} teamName={t.name} canCreate={t.canManage} compact />}
        </div>
      ) : null}
    </Drawer>
  );
}

export function TeamsTab({ creating, setCreating }: { creating: boolean; setCreating: (v: boolean) => void }) {
  const teams = useTeams();
  const canCreate = useHasPermission('teams.write');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useOpenParam('team');
  const list = (teams.data ?? []).filter((t) => {
    const s = search.trim().toLowerCase();
    return !s || t.name.toLowerCase().includes(s) || t.handle.includes(s) || (t.description ?? '').toLowerCase().includes(s);
  });
  const mine = list.filter((t) => t.myRole);
  const others = list.filter((t) => !t.myRole);

  const card = (t: Team) => (
    <button
      key={t.id}
      type="button"
      onClick={() => setOpen(t.id)}
      className="focus-ring group flex cursor-pointer flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
    >
      <div className="flex items-start gap-3">
        <TeamTile team={t} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-zinc-100">{t.name}</span>
            {t.source === 'scim' && <Badge tone="sky">SCIM</Badge>}
          </div>
          <div className="font-mono text-[11px] text-zinc-500">@{t.handle}</div>
        </div>
        {t.myRole === 'admin' ? (
          <Badge tone="accent" icon={<ShieldCheck />}>
            Admin
          </Badge>
        ) : t.myRole === 'member' ? (
          <Badge tone="neutral">Member</Badge>
        ) : null}
      </div>
      <p className="line-clamp-2 min-h-8 text-xs leading-relaxed text-zinc-500">{t.description || (t.source === 'scim' ? 'Members are kept in sync by your identity provider.' : 'No description.')}</p>
      <div className="mt-auto flex items-center justify-between gap-2">
        <div className="flex -space-x-1">
          {t.members.slice(0, 5).map((m) => (
            <span key={m.id} title={m.name} className="rounded-full ring-2 ring-zinc-900">
              <Avatar name={m.name} size="md" />
            </span>
          ))}
          {t.memberCount > 5 && (
            <span className="flex size-7 items-center justify-center rounded-full bg-zinc-800 text-[11px] text-zinc-300 ring-2 ring-zinc-900">+{t.memberCount - 5}</span>
          )}
          {!t.memberCount && <span className="text-[11px] text-zinc-600">No members</span>}
        </div>
        <div className="flex items-center gap-3 text-[11px] text-zinc-500">
          <span title="Members" className="flex items-center gap-1">
            <UsersIcon className="size-3" />
            {t.memberCount}
          </span>
          <span title="Owned resources" className="flex items-center gap-1">
            <Boxes className="size-3" />
            {t.resourceCount}
          </span>
          <span title="Team API keys" className="flex items-center gap-1">
            <KeyRound className="size-3" />
            {t.apiKeyCount}
          </span>
        </div>
      </div>
    </button>
  );

  return (
    <>
      {creating && <TeamModal onClose={() => setCreating(false)} onSaved={(t) => setOpen(t.id)} />}
      {open && <TeamDrawer id={open} onClose={() => setOpen(null)} />}
      {teams.isLoading ? (
        <LoadingState />
      ) : teams.error ? (
        <ErrorState error={teams.error} onRetry={() => void teams.refetch()} />
      ) : !teams.data?.length ? (
        <Card>
          <EmptyState
            icon={<UsersIcon />}
            title="No teams yet"
            description="Teams group people with the services, monitors and schedules they own. Team admins manage their own team, and teams can hold API keys of their own."
            action={
              canCreate && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                  New team
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search teams…" className="w-full max-w-xs" />
          </div>
          {mine.length > 0 && others.length > 0 && <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Your teams</h3>}
          {mine.length > 0 && <div className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{mine.map(card)}</div>}
          {mine.length > 0 && others.length > 0 && <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">All teams</h3>}
          {others.length > 0 && <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{others.map(card)}</div>}
          {!list.length && <p className="py-8 text-center text-xs text-zinc-500">No teams match.</p>}
        </>
      )}
    </>
  );
}
