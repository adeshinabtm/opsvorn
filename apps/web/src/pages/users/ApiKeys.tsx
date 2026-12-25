// API keys: personal, service account and team keys with roles, scopes, expiry, IP allowlists and rotation.
import { clsx } from 'clsx';
import { Bot, CalendarClock, EllipsisVertical, Globe, KeyRound, Pencil, Plus, RotateCw, ShieldCheck, Trash2, TriangleAlert, User as UserIcon, Users as UsersIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ROLE_RANK } from '@shared/types';
import { rolePermissions } from '@shared/platform';
import { ROLES, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, pluralize, titleCase } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import type { Role } from '../../lib/types';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SearchInput, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { RoleBadge } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { usePermissions } from '../auth/api';
import { usersApi, useAllApiKeys, usePermissionCatalog, useServiceAccounts, useTeams, type ApiKeyEx } from './api';
import { PermissionMatrix } from './components';

const DAY = 86_400_000;
const CIDR_RE = /^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-f:]+:[0-9a-f:]*(\/\d{1,3})?)$/i;

type ExpiryPreset = '30' | '90' | '365' | 'never' | 'custom';

function expiryState(k: Pick<ApiKeyEx, 'expiresAt'>): { label: string; tone: 'rose' | 'amber' | 'neutral' | 'slate'; expired: boolean } {
  if (!k.expiresAt) return { label: 'Never', tone: 'slate', expired: false };
  const ms = new Date(k.expiresAt).getTime() - Date.now();
  if (ms <= 0) return { label: 'Expired', tone: 'rose', expired: true };
  if (ms < 14 * DAY) return { label: `in ${Math.max(1, Math.round(ms / DAY))}d`, tone: 'amber', expired: false };
  return { label: formatDate(k.expiresAt), tone: 'neutral', expired: false };
}

function KeyAccess({ k }: { k: Pick<ApiKeyEx, 'role' | 'scopes'> }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <RoleBadge role={k.role} />
      {k.scopes && (
        <Badge tone="orange" icon={<ShieldCheck />} title={k.scopes.join('\n')}>
          {pluralize(k.scopes.length, 'scope')}
        </Badge>
      )}
    </div>
  );
}

function OwnerCell({ k }: { k: ApiKeyEx }) {
  return (
    <div className="flex min-w-0 flex-col">
      <span className="flex items-center gap-1.5 truncate text-[13px] text-zinc-300">
        {k.userKind === 'service' ? <Bot className="size-3.5 shrink-0 text-zinc-500" /> : <UserIcon className="size-3.5 shrink-0 text-zinc-500" />}
        <span className="truncate">{k.userName ?? 'Unknown'}</span>
      </span>
      {k.teamName && (
        <span className="flex items-center gap-1.5 truncate text-[11px] text-zinc-500">
          <UsersIcon className="size-3 shrink-0" />
          {k.teamName}
        </span>
      )}
    </div>
  );
}

/** Shows a new or rotated secret once. */
export function TokenModal({ apiKey, token, rotated, onClose }: { apiKey: ApiKeyEx; token: string; rotated?: boolean; onClose: () => void }) {
  const origin = window.location.origin;
  return (
    <Modal
      open
      onClose={onClose}
      dismissable={false}
      size="lg"
      icon={<KeyRound />}
      title={rotated ? `“${apiKey.name}” rotated` : `API key “${apiKey.name}” created`}
      description={
        rotated
          ? apiKey.previousExpiresAt
            ? `The previous secret keeps working until ${formatDateTime(apiKey.previousExpiresAt)}.`
            : 'The previous secret stopped working immediately.'
          : `${apiKey.scopes ? `Limited to ${pluralize(apiKey.scopes.length, 'permission')}` : `${titleCase(apiKey.role)} access`}${apiKey.expiresAt ? `, valid until ${formatDate(apiKey.expiresAt)}` : ''}.`
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          I’ve saved the key
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          <span>This secret is shown only once. Store it in a secret manager; if you lose it, rotate the key.</span>
        </div>
        <Field label="Secret">
          <CopyField value={token} />
        </Field>
        <CodeBlock label="Example: list monitors" code={`curl -H "Authorization: Bearer ${token}" \\\n  ${origin}/api/v1/monitors`} />
        {apiKey.ipAllowlist.length > 0 && <p className="text-[11px] text-zinc-500">Only accepted from {apiKey.ipAllowlist.join(', ')}.</p>}
      </div>
    </Modal>
  );
}

function ScopesEditor({ role, value, onChange }: { role: Role; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const catalog = usePermissionCatalog();
  const mine = usePermissions();
  const allowed = useMemo(() => new Set(rolePermissions(role).filter((p) => mine.has(p))), [role, mine]);
  return (
    <div className="flex flex-col gap-2">
      <Toggle
        checked={value !== null}
        onChange={(on) => onChange(on ? [...allowed].filter((p) => p.endsWith('.read')).slice(0, 100) : null)}
        label="Limit to specific permissions"
        description={value === null ? `The key can do everything a ${role} can (capped at its owner's access).` : `${pluralize(value.length, 'permission')} selected.`}
      />
      {value !== null &&
        (catalog.data ? (
          <div className="max-h-80 overflow-y-auto rounded-lg">
            <PermissionMatrix compact catalog={catalog.data} value={value} onChange={onChange} allowed={allowed} disabledHint={`Not part of the ${role} role, or you do not have it`} />
          </div>
        ) : (
          <LoadingState />
        ))}
    </div>
  );
}

export function CreateApiKeyModal({
  onClose,
  onCreated,
  userId,
  teamId,
}: {
  onClose: () => void;
  onCreated: (key: ApiKeyEx, token: string) => void;
  /** Preselected owner (a service account); defaults to the signed-in member. */
  userId?: string;
  teamId?: string;
}) {
  const me = useUser();
  const perms = usePermissions();
  const canServiceAccounts = perms.has('service_accounts.write');
  const accounts = useServiceAccounts();
  const teams = useTeams();
  const [name, setName] = useState('');
  const [owner, setOwner] = useState(userId ?? me.id);
  const [team, setTeam] = useState(teamId ?? '');
  const ownerRole: Role = owner === me.id ? me.role : ((accounts.data?.find((a) => a.id === owner)?.role as Role | undefined) ?? 'viewer');
  const roleChoices = ROLES.filter((r) => ROLE_RANK[r] <= ROLE_RANK[ownerRole] && ROLE_RANK[r] <= ROLE_RANK[me.role]);
  const [role, setRole] = useState<Role>(ROLE_RANK[ownerRole] >= ROLE_RANK.responder && ROLE_RANK[me.role] >= ROLE_RANK.responder ? 'responder' : 'viewer');
  const [scopes, setScopes] = useState<string[] | null>(null);
  const [expiry, setExpiry] = useState<ExpiryPreset>('90');
  const [customDate, setCustomDate] = useState(() => new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10));
  const [allowlist, setAllowlist] = useState<string[]>([]);
  const [showErrors, setShowErrors] = useState(false);

  const effectiveRole = roleChoices.includes(role) ? role : (roleChoices.at(-1) ?? 'viewer');
  const badCidrs = allowlist.filter((c) => !CIDR_RE.test(c));
  const errors = {
    name: name.trim() ? null : 'Give the key a name',
    scopes: scopes && !scopes.length ? 'Pick at least one permission' : null,
    allowlist: badCidrs.length ? `Not an IP address or CIDR range: ${badCidrs.join(', ')}` : null,
    expiry: expiry === 'custom' && !(new Date(customDate).getTime() > Date.now()) ? 'Pick a date in the future' : null,
  };
  const valid = !Object.values(errors).some(Boolean);

  const myTeams = (teams.data ?? []).filter((t) => t.myRole || perms.has('teams.write'));
  const create = useAction(
    () =>
      usersApi.createApiKey({
        name: name.trim(),
        role: effectiveRole,
        scopes,
        userId: owner === me.id ? undefined : owner,
        teamId: team || null,
        ...(expiry === 'never' ? {} : expiry === 'custom' ? { expiresAt: new Date(`${customDate}T23:59:59`).toISOString() } : { expiresInDays: Number(expiry) }),
        ipAllowlist: allowlist,
      }),
    {
      invalidate: ['api-keys', 'service-accounts', 'teams'],
      success: 'API key created',
      onSuccess: (r) => onCreated(r.apiKey, r.token),
    },
  );
  const submit = () => {
    setShowErrors(true);
    if (valid) create.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<KeyRound />}
      title="New API key"
      description="Keys authenticate scripts and integrations with Authorization: Bearer. They never exceed their owner's access."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} onClick={submit}>
            Create key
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
          <Field label="Name" required htmlFor="k-name" error={showErrors ? errors.name : undefined}>
            <Input id="k-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Terraform, CI deploy…" maxLength={100} autoFocus />
          </Field>
          <Field label="Acts as" htmlFor="k-owner" hint={owner === me.id ? 'Stops working if your access is removed.' : 'Keeps working when people leave.'}>
            <Select
              id="k-owner"
              value={owner}
              disabled={Boolean(userId)}
              onChange={(e) => setOwner(e.target.value)}
              options={[
                { value: me.id, label: `${me.name} (you)` },
                ...(canServiceAccounts || userId ? (accounts.data ?? []).filter((a) => !a.deactivatedAt || a.id === userId).map((a) => ({ value: a.id, label: `${a.name} (service account)` })) : []),
              ]}
            />
          </Field>
          <Field label="Role" htmlFor="k-role" hint="Where routes check roles, the key acts with this role.">
            <Select
              id="k-role"
              value={effectiveRole}
              onChange={(e) => {
                const r = e.target.value as Role;
                setRole(r);
                if (scopes) {
                  const ok = new Set(rolePermissions(r));
                  setScopes(scopes.filter((p) => ok.has(p)));
                }
              }}
              options={ROLES.map((r) => ({ value: r, label: titleCase(r), disabled: !roleChoices.includes(r) }))}
            />
          </Field>
          <Field label="Team" htmlFor="k-team" hint="Team keys are visible to the team's admins.">
            <Select
              id="k-team"
              value={team}
              disabled={Boolean(teamId)}
              onChange={(e) => setTeam(e.target.value)}
              options={[{ value: '', label: 'No team' }, ...myTeams.map((t) => ({ value: t.id, label: t.name }))]}
            />
          </Field>
        </FormGrid>
        <Field label="Expires" error={showErrors ? errors.expiry : undefined}>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<ExpiryPreset>
              size="sm"
              value={expiry}
              onChange={setExpiry}
              options={[
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
                { value: '365', label: '1 year' },
                { value: 'never', label: 'Never' },
                { value: 'custom', label: 'Custom' },
              ]}
            />
            {expiry === 'custom' && (
              <Input
                type="date"
                inputSize="sm"
                className="w-40"
                aria-label="Expiry date"
                value={customDate}
                min={new Date(Date.now() + DAY).toISOString().slice(0, 10)}
                max={new Date(Date.now() + 730 * DAY).toISOString().slice(0, 10)}
                onChange={(e) => setCustomDate(e.target.value)}
              />
            )}
          </div>
          {expiry === 'never' && <p className="mt-1.5 text-[11px] text-amber-300/80">Keys that never expire are flagged in the access review.</p>}
        </Field>
        <ScopesEditor role={effectiveRole} value={scopes} onChange={setScopes} />
        {showErrors && errors.scopes && <p className="text-xs text-rose-400">{errors.scopes}</p>}
        <Field label="IP allowlist" hint="Optional. IPv4 or IPv6 addresses and CIDR ranges, e.g. 10.0.0.0/8. Leave empty to accept any address." error={showErrors ? errors.allowlist : undefined}>
          <TagInput value={allowlist} onChange={setAllowlist} placeholder="203.0.113.0/24" max={50} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function EditApiKeyModal({ apiKey, onClose }: { apiKey: ApiKeyEx; onClose: () => void }) {
  const [name, setName] = useState(apiKey.name);
  const [role, setRole] = useState<Role>(apiKey.role);
  const [scopes, setScopes] = useState<string[] | null>(apiKey.scopes);
  const [allowlist, setAllowlist] = useState<string[]>(apiKey.ipAllowlist);
  const [expiresAt, setExpiresAt] = useState(apiKey.expiresAt ? apiKey.expiresAt.slice(0, 10) : '');
  const me = useUser();
  const badCidrs = allowlist.filter((c) => !CIDR_RE.test(c));
  const save = useAction(
    () => {
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      const newExpiry = expiresAt ? new Date(`${expiresAt}T23:59:59`).toISOString() : null;
      return usersApi.updateApiKey(apiKey.id, {
        ...(name.trim() !== apiKey.name ? { name: name.trim() } : {}),
        ...(role !== apiKey.role ? { role } : {}),
        ...(!same(scopes, apiKey.scopes) ? { scopes } : {}),
        ...(!same(allowlist, apiKey.ipAllowlist) ? { ipAllowlist: allowlist } : {}),
        ...((apiKey.expiresAt?.slice(0, 10) ?? '') !== expiresAt ? { expiresAt: newExpiry } : {}),
      });
    },
    { invalidate: ['api-keys'], success: 'API key updated', onSuccess: onClose },
  );
  const invalid = !name.trim() || badCidrs.length > 0 || (scopes !== null && !scopes.length);
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Pencil />}
      title={`Edit “${apiKey.name}”`}
      description={`${apiKey.prefix}… · acts as ${apiKey.userName ?? 'unknown'}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={invalid} loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="ek-name">
            <Input id="ek-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          </Field>
          <Field label="Role" htmlFor="ek-role">
            <Select
              id="ek-role"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              options={ROLES.map((r) => ({ value: r, label: titleCase(r), disabled: ROLE_RANK[r] > ROLE_RANK[me.role] }))}
            />
          </Field>
          <Field label="Expires" htmlFor="ek-exp" hint="Clear the date for a key that never expires.">
            <Input id="ek-exp" type="date" value={expiresAt} min={new Date(Date.now() + DAY).toISOString().slice(0, 10)} onChange={(e) => setExpiresAt(e.target.value)} />
          </Field>
        </FormGrid>
        <ScopesEditor role={role} value={scopes} onChange={setScopes} />
        <Field label="IP allowlist" error={badCidrs.length ? `Not an IP address or CIDR range: ${badCidrs.join(', ')}` : undefined}>
          <TagInput value={allowlist} onChange={setAllowlist} placeholder="203.0.113.0/24" max={50} />
        </Field>
      </div>
    </Modal>
  );
}

function RotateKeyModal({ apiKey, onClose, onRotated }: { apiKey: ApiKeyEx; onClose: () => void; onRotated: (key: ApiKeyEx, token: string) => void }) {
  const [grace, setGrace] = useState('60');
  const rotate = useAction(() => usersApi.rotateApiKey(apiKey.id, Number(grace)), {
    invalidate: ['api-keys'],
    onSuccess: (r) => onRotated(r.apiKey, r.token),
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      icon={<RotateCw />}
      title={`Rotate “${apiKey.name}”?`}
      description="A new secret is issued. Keep the old one working for a while so deployments can roll over."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={rotate.isPending} onClick={() => rotate.mutate()}>
            Rotate
          </Button>
        </>
      }
    >
      <Field label="Old secret keeps working for" htmlFor="rk-grace">
        <Select
          id="rk-grace"
          value={grace}
          onChange={(e) => setGrace(e.target.value)}
          options={[
            { value: '0', label: 'Stop immediately' },
            { value: '15', label: '15 minutes' },
            { value: '60', label: '1 hour' },
            { value: '1440', label: '1 day' },
            { value: '10080', label: '7 days' },
          ]}
        />
      </Field>
    </Modal>
  );
}

type OwnerFilter = 'all' | 'mine' | 'service' | 'team';

/**
 * API key table. With `userId` or `teamId` it lists (and creates) keys of one service account or
 * team; otherwise every key the signed-in member can see.
 */
export function ApiKeysPanel({
  userId,
  teamId,
  canCreate = true,
  compact,
  creating: creatingProp,
  setCreating: setCreatingProp,
}: {
  userId?: string;
  teamId?: string;
  teamName?: string;
  canCreate?: boolean;
  compact?: boolean;
  creating?: boolean;
  setCreating?: (v: boolean) => void;
}) {
  const me = useUser();
  const perms = usePermissions();
  const keys = useAllApiKeys({ userId, teamId });
  const [localCreating, setLocalCreating] = useState(false);
  const creating = creatingProp ?? localCreating;
  const setCreating = setCreatingProp ?? setLocalCreating;
  const [secret, setSecret] = useState<{ key: ApiKeyEx; token: string; rotated?: boolean } | null>(null);
  const [editing, setEditing] = useState<ApiKeyEx | null>(null);
  const [rotating, setRotating] = useState<ApiKeyEx | null>(null);
  const [search, setSearch] = useState('');
  const [owner, setOwner] = useState<OwnerFilter>('all');
  const revoke = useAction((k: ApiKeyEx) => usersApi.deleteApiKey(k.id), { invalidate: ['api-keys', 'service-accounts', 'teams'], success: (_d, k) => `${k.name} revoked` });

  const all = keys.data ?? [];
  const scoped = !userId && !teamId;
  const list = all.filter((k) => {
    if (scoped && owner === 'mine' && k.userId !== me.id) return false;
    if (scoped && owner === 'service' && k.userKind !== 'service') return false;
    if (scoped && owner === 'team' && !k.teamId) return false;
    const s = search.trim().toLowerCase();
    return !s || k.name.toLowerCase().includes(s) || k.prefix.includes(s) || (k.userName ?? '').toLowerCase().includes(s) || (k.teamName ?? '').toLowerCase().includes(s);
  });
  const counts = {
    all: all.length,
    mine: all.filter((k) => k.userId === me.id).length,
    service: all.filter((k) => k.userKind === 'service').length,
    team: all.filter((k) => k.teamId).length,
  };
  const createButton = canCreate && perms.has('api_keys.write') && (
    <Button variant={compact ? 'secondary' : 'primary'} size={compact ? 'sm' : 'md'} icon={<Plus />} onClick={() => setCreating(true)}>
      New API key
    </Button>
  );

  return (
    <>
      {creating && (
        <CreateApiKeyModal
          userId={userId}
          teamId={teamId}
          onClose={() => setCreating(false)}
          onCreated={(key, token) => {
            setCreating(false);
            setSecret({ key, token });
          }}
        />
      )}
      {secret && <TokenModal apiKey={secret.key} token={secret.token} rotated={secret.rotated} onClose={() => setSecret(null)} />}
      {editing && <EditApiKeyModal apiKey={editing} onClose={() => setEditing(null)} />}
      {rotating && (
        <RotateKeyModal
          apiKey={rotating}
          onClose={() => setRotating(null)}
          onRotated={(key, token) => {
            setRotating(null);
            setSecret({ key, token, rotated: true });
          }}
        />
      )}
      {(scoped || compact) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {scoped && (
            <SegmentedControl<OwnerFilter>
              size="sm"
              value={owner}
              onChange={setOwner}
              options={[
                { value: 'all', label: 'All', count: counts.all },
                { value: 'mine', label: 'Mine', count: counts.mine },
                { value: 'service', label: 'Service accounts', count: counts.service },
                { value: 'team', label: 'Team keys', count: counts.team },
              ]}
            />
          )}
          {scoped && <SearchInput value={search} onChange={setSearch} placeholder="Search keys…" className="sm:w-56" />}
          {compact && <span className="mr-auto text-xs text-zinc-500">{pluralize(all.length, 'key')}</span>}
          {compact && createButton}
        </div>
      )}
      {keys.isLoading ? (
        <LoadingState />
      ) : keys.error ? (
        <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />
      ) : !all.length ? (
        <Card className={compact ? 'bg-transparent' : undefined}>
          <EmptyState
            compact={compact}
            icon={<KeyRound />}
            title="No API keys"
            description={
              teamId
                ? 'Team keys belong to the team: its admins can see, rotate and revoke them.'
                : userId
                  ? 'Create a key for this service account to use it from CI, Terraform or scripts.'
                  : 'Use API keys to call the Opsvorn API from scripts, CI and infrastructure as code.'
            }
            action={!compact && createButton}
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <THead>
              <TH>Key</TH>
              {!userId && <TH>Acts as</TH>}
              <TH>Access</TH>
              <TH>Expires</TH>
              <TH>Last used</TH>
              <TH className="w-10">
                <span className="sr-only">Actions</span>
              </TH>
            </THead>
            <tbody>
              {list.map((k) => {
                const exp = expiryState(k);
                return (
                  <TR key={k.id}>
                    <TD>
                      <div className="flex flex-col gap-0.5">
                        <span className={clsx('flex items-center gap-1.5 text-[13px] font-medium', exp.expired ? 'text-zinc-500 line-through' : 'text-zinc-100')}>
                          {k.name}
                          {k.ipAllowlist.length > 0 && (
                            <span title={`Only from ${k.ipAllowlist.join(', ')}`} className="text-sky-400">
                              <Globe className="size-3.5" />
                            </span>
                          )}
                          {k.previousExpiresAt && new Date(k.previousExpiresAt).getTime() > Date.now() && (
                            <Badge tone="sky" icon={<RotateCw />} title={`The previous secret works until ${formatDateTime(k.previousExpiresAt)}`}>
                              Rotating
                            </Badge>
                          )}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-500">{k.prefix}…</span>
                      </div>
                    </TD>
                    {!userId && (
                      <TD>
                        <OwnerCell k={k} />
                      </TD>
                    )}
                    <TD>
                      <KeyAccess k={k} />
                    </TD>
                    <TD>
                      <span className="flex items-center gap-1.5">
                        {exp.tone === 'amber' || exp.tone === 'rose' ? <Badge tone={exp.tone} icon={<CalendarClock />}>{exp.label}</Badge> : <span className={clsx('text-xs', exp.tone === 'slate' ? 'text-zinc-500' : 'text-zinc-400')}>{exp.label}</span>}
                      </span>
                    </TD>
                    <TD>
                      <div className="flex flex-col text-xs text-zinc-400">
                        <RelativeTime value={k.lastUsedAt} fallback="Never" />
                        {k.lastUsedIp && <span className="font-mono text-[11px] text-zinc-600">{k.lastUsedIp}</span>}
                      </div>
                    </TD>
                    <TD>
                      <Menu
                        align="right"
                        header={<span className="text-[11px] text-zinc-500">Created {formatDate(k.createdAt)}{k.createdByName ? ` by ${k.createdByName}` : ''}</span>}
                        trigger={({ toggle }) => (
                          <IconButton label={`Actions for ${k.name}`} onClick={toggle}>
                            <EllipsisVertical />
                          </IconButton>
                        )}
                        items={[
                          { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(k) },
                          { label: 'Rotate secret', icon: <RotateCw />, onClick: () => setRotating(k) },
                          'divider',
                          {
                            label: 'Revoke',
                            icon: <Trash2 />,
                            danger: true,
                            onClick: async () => {
                              if (await confirmDialog({ title: `Revoke ${k.name}?`, message: 'Anything using this key stops working immediately.', confirmLabel: 'Revoke key', danger: true })) revoke.mutate(k);
                            },
                          },
                        ]}
                      />
                    </TD>
                  </TR>
                );
              })}
              {!list.length && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-xs text-zinc-500">
                    No keys match.
                  </td>
                </tr>
              )}
            </tbody>
          </Table>
        </Card>
      )}
    </>
  );
}
