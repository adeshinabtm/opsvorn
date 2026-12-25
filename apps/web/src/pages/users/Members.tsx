// Members tab: the people directory with access, teams, two-factor status and lifecycle actions.
import {
  Ban,
  CircleCheck,
  EllipsisVertical,
  KeyRound,
  LogOut,
  Mail,
  MailCheck,
  Pencil,
  Plus,
  Send,
  ShieldCheck,
  ShieldOff,
  Trash2,
  TriangleAlert,
  UserCheck,
  UserPlus,
  Users as UsersIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ROLE_RANK } from '@shared/types';
import { http } from '../../lib/api';
import { ROLES, useSession, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDate, pluralize, timezones, titleCase } from '../../lib/format';
import { useAction, useOnCall } from '../../lib/hooks';
import { CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { describeUserAgent, useHasPermission, type AuthStatusEx, type SessionInfo } from '../auth/api';
import { usersApi, useDirectory, useRoles, useTeams, type AccessLink, type Member } from './api';
import { AccessBadge, AccessPicker, SourceBadge, TeamBadge, TeamList, useOpenParam, type AccessValue } from './components';

const INVALIDATE = ['users', 'teams', 'roles', 'oncall'];

/** How people get into this workspace: whether it can email them, and whether everyone uses single sign-on. */
function useSignInSetup() {
  const status = useSession().data as AuthStatusEx | undefined;
  return { canEmail: status?.passwordReset !== false, ssoOnly: status?.passwordLogin === false };
}

function AccessLinkModal({ user, link, onClose }: { user: Pick<Member, 'name' | 'email' | 'hasPassword'>; link: AccessLink; onClose: () => void }) {
  const sso = !link.expiresAt;
  const what = sso ? 'Sign-in instructions' : user.hasPassword ? 'Password link' : 'Invitation';
  return (
    <Modal
      open
      onClose={onClose}
      icon={link.emailed ? <MailCheck /> : <KeyRound />}
      title={link.emailed ? `${what} sent to ${user.name}` : `Share this link with ${user.name}`}
      description={
        sso
          ? `They sign in with single sign-on, as ${user.email}.`
          : `The link lets them choose a password for ${user.email}. It works once, until ${formatDate(link.expiresAt!)}.`
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        {link.error && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
            <TriangleAlert className="mt-px size-4 shrink-0" />
            <span>
              They did not get an email. {link.error}
              {/[.!?]$/.test(link.error) ? '' : '.'}
            </span>
          </div>
        )}
        <Field label={sso ? 'Sign-in page' : 'Link'} hint={link.emailed ? 'In case the email doesn’t arrive.' : sso ? undefined : 'Share it only with them: whoever opens it first can sign in as them.'}>
          <CopyField value={link.url} />
        </Field>
      </div>
    </Modal>
  );
}

function MemberModal({ member, onClose, onCreated }: { member?: Member; onClose: () => void; onCreated: (m: Member, invite?: AccessLink) => void }) {
  const me = useUser();
  const { canEmail, ssoOnly } = useSignInSetup();
  const roles = useRoles();
  const teams = useTeams();
  const zones = useMemo(() => timezones(), []);
  const [name, setName] = useState(member?.name ?? '');
  const [email, setEmail] = useState(member?.email ?? '');
  const [description, setDescription] = useState(member?.description ?? '');
  const [access, setAccess] = useState<AccessValue>({ role: member?.role ?? 'responder', customRoleId: member?.customRoleId ?? null });
  const [timezone, setTimezone] = useState(member?.timezone ?? browserTimezone());
  const [teamIds, setTeamIds] = useState<string[]>([]);
  const [setPassword, setSetPassword] = useState(false);
  const [password, setPasswordValue] = useState('');
  const [showErrors, setShowErrors] = useState(false);

  const errors = {
    name: name.trim() ? null : 'Name is required',
    email: member ? null : /^\S+@\S+\.\S+$/.test(email.trim()) ? null : 'Enter a valid email address',
    password: setPassword && password.length < 8 ? 'At least 8 characters' : null,
  };
  const valid = Object.values(errors).every((e) => !e);
  const accessChanged = member && (access.role !== member.role || (access.customRoleId ?? null) !== (member.customRoleId ?? null));

  const create = useAction(
    () =>
      usersApi.createMember({
        name: name.trim(),
        email: email.trim(),
        role: access.role,
        customRoleId: access.customRoleId,
        timezone,
        description: description.trim() || undefined,
        teamIds,
        ...(setPassword ? { password } : { invite: true }),
      }),
    {
      invalidate: INVALIDATE,
      success: (r) => `${r.user.name} added`,
      onSuccess: (r) => onCreated(r.user, r.invite),
    },
  );
  const update = useAction(
    () =>
      usersApi.updateMember(member!.id, {
        name: name.trim(),
        timezone,
        description: description.trim(),
        ...(accessChanged ? (access.customRoleId ? { customRoleId: access.customRoleId } : { role: access.role, customRoleId: null }) : {}),
        ...(setPassword ? { password } : {}),
      }),
    { invalidate: [...INVALIDATE, 'auth', 'auth-me'], success: 'Member updated', onSuccess: onClose },
  );
  const submit = async () => {
    setShowErrors(true);
    if (!valid) return;
    if (!member) return create.mutate();
    if (member.id === me.id && accessChanged && (access.customRoleId || ROLE_RANK[access.role] < ROLE_RANK[member.role])) {
      const ok = await confirmDialog({
        title: 'Change your own access?',
        message: 'You may lose permissions immediately and not be able to undo this yourself.',
        confirmLabel: 'Change my access',
        danger: true,
      });
      if (!ok) return;
    }
    update.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={member ? <Pencil /> : <UserPlus />}
      title={member ? `Edit ${member.name}` : 'Invite a member'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending || update.isPending} onClick={() => void submit()}>
            {member ? 'Save' : canEmail && !setPassword ? 'Send invitation' : 'Add member'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {member?.source === 'scim' && (
          <div className="flex items-start gap-2.5 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-2.5 text-xs text-sky-200">
            <ShieldCheck className="mt-px size-4 shrink-0" />
            <span>Provisioned by your identity provider. Name and status changes made here may be overwritten on the next sync.</span>
          </div>
        )}
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="u-name" error={showErrors ? errors.name : undefined}>
            <Input id="u-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" maxLength={100} />
          </Field>
          <Field label="Email" required={!member} htmlFor="u-email" error={showErrors ? errors.email : undefined} hint={member ? 'Email addresses cannot be changed.' : undefined}>
            <Input id="u-email" type="email" value={email} disabled={Boolean(member)} onChange={(e) => setEmail(e.target.value)} placeholder="ada@example.com" />
          </Field>
        </FormGrid>
        <FormGrid cols={2}>
          <Field label="Title or note" htmlFor="u-desc" hint="Shown in the directory.">
            <Input id="u-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Payments SRE" maxLength={500} />
          </Field>
          <Field label="Time zone" htmlFor="u-tz" hint="Used to display on-call shifts.">
            <Select id="u-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
          </Field>
        </FormGrid>
        <Field label="Access">
          <AccessPicker value={access} onChange={setAccess} roles={roles.data} builtIns={ROLES} />
        </Field>
        {!member && (teams.data?.length ?? 0) > 0 && (
          <Field label="Teams" hint="They can be added to more teams later.">
            <MultiSelect
              value={teamIds}
              onChange={setTeamIds}
              placeholder="No teams"
              options={(teams.data ?? []).map((t) => ({ value: t.id, label: t.name, hint: `@${t.handle}` }))}
            />
          </Field>
        )}
        {member?.id === me.id || (!member && ssoOnly) ? null : (
          <div>
            <Toggle
              checked={setPassword}
              onChange={setSetPassword}
              label={member ? 'Reset password' : 'Set a password now'}
              description={member ? 'Sets a new password and signs them out everywhere.' : canEmail ? 'Otherwise they get an email with a link to choose their own.' : 'Otherwise you get a link to share, so they can choose their own.'}
            />
            {setPassword && (
              <Field className="mt-3" label="Password" htmlFor="u-pass" error={showErrors ? errors.password : undefined}>
                <Input id="u-pass" type="password" autoComplete="new-password" value={password} onChange={(e) => setPasswordValue(e.target.value)} />
              </Field>
            )}
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function MemberDrawer({ member, onClose, onEdit }: { member: Member; onClose: () => void; onEdit: () => void }) {
  const me = useUser();
  const canWrite = useHasPermission('users.write');
  const sessions = useQuery({
    queryKey: ['users', member.id, 'sessions'],
    queryFn: () => http.get<SessionInfo[]>(`/users/${member.id}/sessions`),
    enabled: canWrite,
  });
  const refs = useQuery({ queryKey: ['users', member.id, 'references'], queryFn: () => usersApi.references(member.id) });
  const revoke = useAction(() => usersApi.revokeSessions(member.id), {
    invalidate: ['users'],
    success: (r) => `Signed out of ${pluralize(r.revoked, 'session')}`,
  });
  const onCall = [...(refs.data?.schedules ?? []).map((s) => ({ ...s, kind: 'Schedule' })), ...(refs.data?.escalationPolicies ?? []).map((p) => ({ ...p, kind: 'Escalation policy' }))];

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-3">
          <Avatar name={member.name} size="lg" />
          <span className="min-w-0">
            <span className="flex items-center gap-2">
              <span className="truncate">{member.name}</span>
              {member.id === me.id && <Badge tone="neutral">You</Badge>}
              {member.deactivatedAt && <Badge tone="rose">Deactivated</Badge>}
            </span>
            <span className="block truncate text-xs font-normal text-zinc-400">{member.email}</span>
          </span>
        </span>
      }
      footer={
        canWrite && (
          <Button icon={<Pencil />} onClick={onEdit}>
            Edit
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-6">
        <DescriptionList
          items={[
            ['Access', <AccessBadge key="a" role={member.role} customRoleName={member.customRoleName} />],
            member.description ? ['Title', member.description] : null,
            ['Source', member.source === 'local' ? 'Invited in Opsvorn' : member.source === 'sso' ? 'Created by single sign-on' : 'Provisioned over SCIM'],
            ['Time zone', member.timezone],
            ['Joined', formatDate(member.createdAt)],
            member.lastLoginAt !== undefined ? ['Last sign-in', <RelativeTime key="l" value={member.lastLoginAt} fallback="Never" />] : null,
            member.mfaEnabled !== undefined
              ? [
                  'Two-factor',
                  member.mfaEnabled ? (
                    <Badge key="m" tone="emerald" icon={<ShieldCheck />}>
                      Enabled
                    </Badge>
                  ) : (
                    <Badge key="m" tone="neutral">
                      Not set up
                    </Badge>
                  ),
                ]
              : null,
            member.hasPassword !== undefined ? ['Password', member.hasPassword ? 'Set' : 'None (single sign-on only)'] : null,
          ]}
        />

        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wider text-zinc-500 uppercase">Teams</h3>
          {member.teams.length ? (
            <div className="flex flex-wrap gap-1.5">
              {member.teams.map((t) => (
                <TeamBadge key={t.id} team={t} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">Not on any team.</p>
          )}
        </section>

        <section>
          <h3 className="mb-2 text-xs font-semibold tracking-wider text-zinc-500 uppercase">On call</h3>
          {refs.isLoading ? (
            <p className="text-xs text-zinc-500">Loading…</p>
          ) : onCall.length ? (
            <ul className="flex flex-col gap-1">
              {onCall.map((r) => (
                <li key={`${r.kind}-${r.id}`} className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-950/40 px-3 py-1.5 text-[13px]">
                  <span className="text-zinc-200">{r.name}</span>
                  <span className="text-[11px] text-zinc-500">{r.kind}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">Not in any schedule or escalation policy.</p>
          )}
        </section>

        {canWrite && (
          <section>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wider text-zinc-500 uppercase">Active sessions</h3>
              {(sessions.data?.length ?? 0) > 0 && (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<LogOut />}
                  loading={revoke.isPending}
                  onClick={async () => {
                    if (
                      await confirmDialog({
                        title: `Sign ${member.name} out everywhere?`,
                        message: member.id === me.id ? 'Your other sessions end; this one stays signed in.' : 'Every browser they are signed in on has to sign in again.',
                        confirmLabel: 'Sign out',
                        danger: true,
                      })
                    )
                      revoke.mutate();
                  }}
                >
                  Sign out everywhere
                </Button>
              )}
            </div>
            {sessions.isLoading ? (
              <p className="text-xs text-zinc-500">Loading…</p>
            ) : sessions.data?.length ? (
              <ul className="flex flex-col gap-1">
                {sessions.data.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-3 rounded-md border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-[13px] text-zinc-200">
                        {describeUserAgent(s.userAgent)}
                        {s.current && <Badge tone="accent">This browser</Badge>}
                      </div>
                      <div className="truncate text-zinc-500">
                        {s.method === 'sso' ? `Single sign-on${s.providerName ? ` · ${s.providerName}` : ''}` : 'Password'}
                        {s.mfa && ' · 2FA'}
                        {s.ip && ` · ${s.ip}`}
                      </div>
                    </div>
                    <span className="shrink-0 text-zinc-500">
                      Active <RelativeTime value={s.lastSeenAt} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">Not signed in anywhere.</p>
            )}
          </section>
        )}
      </div>
    </Drawer>
  );
}

type Status = 'active' | 'deactivated';

export function MembersTab({ onInvite, inviting, setInviting }: { onInvite?: () => void; inviting: boolean; setInviting: (v: boolean) => void }) {
  const me = useUser();
  const canWrite = useHasPermission('users.write');
  const directory = useDirectory();
  const roles = useRoles();
  const teams = useTeams();
  const onCall = useOnCall();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Status>('active');
  const [roleFilter, setRoleFilter] = useState('');
  const [teamFilter, setTeamFilter] = useState('');
  const [editing, setEditing] = useState<Member | null>(null);
  const [viewing, setViewing] = useOpenParam('member');
  const [sent, setSent] = useState<{ user: Member; link: AccessLink } | null>(null);
  const { ssoOnly } = useSignInSetup();

  const onCallBy = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const e of onCall.data ?? []) for (const u of e.users) m.set(u.id, [...(m.get(u.id) ?? []), e.scheduleName]);
    return m;
  }, [onCall.data]);

  const act = useAction(
    async ({ kind, member }: { kind: 'deactivate' | 'reactivate' | 'remove' | 'mfa' | 'sessions'; member: Member }) => {
      if (kind === 'deactivate') return usersApi.deactivate(member.id);
      if (kind === 'reactivate') return usersApi.reactivate(member.id);
      if (kind === 'remove') return usersApi.removeMember(member.id);
      if (kind === 'mfa') return usersApi.resetMfa(member.id);
      return usersApi.revokeSessions(member.id);
    },
    {
      invalidate: [...INVALIDATE, 'schedules', 'schedule', 'policies', 'policy'],
      success: (_d, { kind, member }) =>
        ({
          deactivate: `${member.name} deactivated`,
          reactivate: `${member.name} reactivated`,
          remove: `${member.name} removed`,
          mfa: `Two-factor authentication reset for ${member.name}`,
          sessions: `${member.name} was signed out everywhere`,
        })[kind],
    },
  );

  const all = directory.data ?? [];
  const active = all.filter((u) => !u.deactivatedAt);
  const deactivated = all.filter((u) => u.deactivatedAt);
  const list = (status === 'active' ? active : deactivated).filter((u) => {
    if (roleFilter) {
      if (roleFilter.startsWith('custom:') ? u.customRoleId !== roleFilter.slice(7) : u.customRoleId || u.role !== roleFilter) return false;
    }
    if (teamFilter && !u.teams.some((t) => t.id === teamFilter)) return false;
    const s = search.trim().toLowerCase();
    return !s || u.name.toLowerCase().includes(s) || u.email.toLowerCase().includes(s) || (u.description ?? '').toLowerCase().includes(s);
  });

  const canManage = (u: Member) => canWrite && (u.role !== 'owner' || me.role === 'owner');
  const showSecurity = all.some((u) => u.mfaEnabled !== undefined);
  const viewed = viewing ? all.find((u) => u.id === viewing) : undefined;

  const confirmRemove = async (u: Member) => {
    const refs = await usersApi.references(u.id).catch(() => null);
    const n = (refs?.schedules.length ?? 0) + (refs?.escalationPolicies.length ?? 0);
    const where = refs && n ? ` They are removed from ${[...refs.schedules, ...refs.escalationPolicies].map((r) => r.name).join(', ')}.` : '';
    if (
      await confirmDialog({
        title: `Remove ${u.name}?`,
        message: `This deletes the member and their API keys.${where} Deactivate instead to keep their history and assignments.`,
        confirmLabel: 'Remove',
        danger: true,
        typeToConfirm: u.email,
      })
    )
      act.mutate({ kind: 'remove', member: u });
  };

  const sendLink = useAction((member: Member) => usersApi.sendPasswordLink(member.id), {
    onSuccess: (link, user) => setSent({ user, link }),
  });
  const usesSso = (u: Member) => u.hasPassword === false && (ssoOnly || u.source !== 'local');

  const menu = (u: Member) => {
    const self = u.id === me.id;
    const items = [
      { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(u) },
      ...(!self && !u.deactivatedAt
        ? [
            {
              label: ssoOnly || usesSso(u) ? 'Send sign-in instructions' : u.hasPassword ? 'Send password link' : 'Resend invitation',
              icon: <Send />,
              onClick: () => sendLink.mutate(u),
            },
          ]
        : []),
      ...(!self && u.mfaEnabled
        ? [
            {
              label: 'Reset two-factor',
              icon: <ShieldOff />,
              onClick: async () => {
                if (
                  await confirmDialog({
                    title: `Reset two-factor for ${u.name}?`,
                    message: 'Use this when they lose their authenticator. They are signed out and can set up two-factor again on their next sign-in.',
                    confirmLabel: 'Reset two-factor',
                    danger: true,
                  })
                )
                  act.mutate({ kind: 'mfa', member: u });
              },
            },
          ]
        : []),
      ...(!self
        ? [
            {
              label: 'Sign out everywhere',
              icon: <LogOut />,
              onClick: () => act.mutate({ kind: 'sessions', member: u }),
            },
            'divider' as const,
            u.deactivatedAt
              ? { label: 'Reactivate', icon: <UserCheck />, onClick: () => act.mutate({ kind: 'reactivate', member: u }) }
              : {
                  label: 'Deactivate',
                  icon: <Ban />,
                  onClick: async () => {
                    if (
                      await confirmDialog({
                        title: `Deactivate ${u.name}?`,
                        message:
                          'They are signed out and can no longer sign in or use their API keys. Their history is kept; replace them in schedules and escalation policies separately.',
                        confirmLabel: 'Deactivate',
                        danger: true,
                      })
                    )
                      act.mutate({ kind: 'deactivate', member: u });
                  },
                },
            { label: 'Remove', icon: <Trash2 />, danger: true, onClick: () => void confirmRemove(u) },
          ]
        : []),
    ];
    return (
      <div onClick={(e) => e.stopPropagation()}>
        <Menu
          items={items}
          trigger={({ toggle }) => (
            <IconButton label={`Actions for ${u.name}`} onClick={toggle}>
              <EllipsisVertical />
            </IconButton>
          )}
        />
      </div>
    );
  };

  const roleFilterOptions = [
    ...[...ROLES].reverse().map((r) => ({ value: r, label: titleCase(r) })),
    ...(roles.data ?? []).filter((r) => !r.builtIn).map((r) => ({ value: `custom:${r.id}`, label: r.name })),
  ];

  return (
    <>
      {(editing || inviting) && (
        <MemberModal
          member={editing ?? undefined}
          onClose={() => {
            setEditing(null);
            setInviting(false);
          }}
          onCreated={(user, link) => {
            setInviting(false);
            if (link) setSent({ user, link });
          }}
        />
      )}
      {sent && <AccessLinkModal user={sent.user} link={sent.link} onClose={() => setSent(null)} />}
      {viewed && (
        <MemberDrawer
          member={viewed}
          onClose={() => setViewing(null)}
          onEdit={() => {
            setViewing(null);
            setEditing(viewed);
          }}
        />
      )}

      {directory.isLoading ? (
        <LoadingState />
      ) : directory.error ? (
        <ErrorState error={directory.error} onRetry={() => void directory.refetch()} />
      ) : !all.length ? (
        <Card>
          <EmptyState
            icon={<UsersIcon />}
            title="No members"
            action={
              onInvite && (
                <Button variant="primary" icon={<Plus />} onClick={onInvite}>
                  Invite member
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search name, email or title…" className="w-full max-w-xs" />
            <Select inputSize="md" className="w-40" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} placeholder="All roles" options={roleFilterOptions} />
            {(teams.data?.length ?? 0) > 0 && (
              <Select
                className="w-40"
                value={teamFilter}
                onChange={(e) => setTeamFilter(e.target.value)}
                placeholder="All teams"
                options={(teams.data ?? []).map((t) => ({ value: t.id, label: t.name }))}
              />
            )}
            {deactivated.length > 0 && (
              <SegmentedControl<Status>
                className="ml-auto"
                value={status}
                onChange={setStatus}
                options={[
                  { value: 'active', label: 'Active', count: active.length },
                  { value: 'deactivated', label: 'Deactivated', count: deactivated.length },
                ]}
              />
            )}
          </div>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Member</TH>
                <TH>Access</TH>
                <TH className="hidden md:table-cell">Teams</TH>
                <TH priority={2} className="hidden xl:table-cell">On call</TH>
                {showSecurity && <TH className="hidden lg:table-cell">Two-factor</TH>}
                {showSecurity && <TH priority={3} className="hidden lg:table-cell">Last sign-in</TH>}
                <TH className="w-10" />
              </THead>
              <tbody>
                {list.map((u) => {
                  const schedules = onCallBy.get(u.id);
                  return (
                    <TR key={u.id} onClick={() => setViewing(u.id)}>
                      <TD>
                        <div className="flex items-center gap-3">
                          <Avatar name={u.name} size="md" className={u.deactivatedAt ? 'opacity-50' : undefined} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-zinc-100">{u.name}</span>
                              {u.id === me.id && <Badge tone="neutral">You</Badge>}
                              {u.hasPassword === false && !usesSso(u) && <Badge tone="amber">Invited</Badge>}
                              <SourceBadge source={u.source} />
                            </div>
                            <div className="truncate text-xs text-zinc-500">
                              {u.email}
                              {u.description && <span className="text-zinc-600"> · {u.description}</span>}
                            </div>
                          </div>
                        </div>
                      </TD>
                      <TD>
                        <AccessBadge role={u.role} customRoleName={u.customRoleName} />
                      </TD>
                      <TD className="hidden md:table-cell">
                        <TeamList teams={u.teams} />
                      </TD>
                      <TD priority={2} className="hidden xl:table-cell">
                        {schedules ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-emerald-300" title={schedules.join(', ')}>
                            <span className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
                            {schedules.length === 1 ? schedules[0] : pluralize(schedules.length, 'schedule')}
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-600">—</span>
                        )}
                      </TD>
                      {showSecurity && (
                        <TD className="hidden lg:table-cell">
                          {u.mfaEnabled ? (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
                              <CircleCheck className="size-3.5" />
                              On
                            </span>
                          ) : usesSso(u) ? (
                            <span className="text-xs text-zinc-500" title="Signs in with single sign-on only">
                              SSO only
                            </span>
                          ) : (
                            <span className="text-xs text-zinc-500">Off</span>
                          )}
                        </TD>
                      )}
                      {showSecurity && (
                        <TD priority={3} className="hidden text-xs text-zinc-400 lg:table-cell">
                          <RelativeTime value={u.lastLoginAt} fallback="Never" />
                        </TD>
                      )}
                      <TD>{canManage(u) && menu(u)}</TD>
                    </TR>
                  );
                })}
                {!list.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-xs text-zinc-500">
                      No members match.
                    </td>
                  </tr>
                )}
              </tbody>
            </Table>
          </Card>
          <p className="mt-2 flex items-center gap-1.5 text-[11px] text-zinc-600">
            <Mail className="size-3" />
            {pluralize(active.length, 'active member')}
            {deactivated.length > 0 && ` · ${deactivated.length} deactivated`}
          </p>
        </>
      )}
    </>
  );
}
