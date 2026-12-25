// Single sign-on: OpenID Connect identity providers, their group mappings and linked accounts.
import { clsx } from 'clsx';
import { ChevronRight, CircleCheck, CircleX, Ellipsis, Info, Link2, LogIn, Pencil, Plus, Power, Trash2, TriangleAlert, Users as UsersIcon, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SSO_PRESETS, type SsoPreset, type SsoPresetInfo } from '@shared/platform';
import { ROLE_RANK } from '@shared/types';
import { useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, titleCase } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Field, FormGrid, Input, Select, TagInput, Toggle } from '../../components/form';
import { Drawer, Menu } from '../../components/overlay';
import { Avatar, Badge, Button, IconButton } from '../../components/ui';
import { useTeams } from '../users/api';
import { PresetMark } from '../auth/PresetMark';
import { MASK, secretInputProps } from './General';
import { settingsApi, useSsoProviders, type AssignableRole, type SsoProvider, type SsoProviderInput, type SsoTestResult } from './api';

const presetOf = (id: SsoPreset): SsoPresetInfo => SSO_PRESETS.find((p) => p.id === id) ?? SSO_PRESETS[SSO_PRESETS.length - 1]!;

const ASSIGNABLE: AssignableRole[] = ['viewer', 'responder', 'admin'];

function useRoleChoices() {
  const me = useUser();
  return ASSIGNABLE.map((r) => ({ value: r, label: titleCase(r), disabled: ROLE_RANK[r] > ROLE_RANK[me.role] }));
}

// ------------------------------------------------------------------ editor

interface MappingRow {
  key: number;
  group: string;
  teamId: string;
  role: AssignableRole | '';
}

interface ProviderForm {
  name: string;
  preset: SsoPreset;
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  removeSecret: boolean;
  scopes: string;
  emailClaim: string;
  nameClaim: string;
  groupsClaim: string;
  allowedDomains: string[];
  jitProvisioning: boolean;
  defaultRole: AssignableRole;
  syncRoles: boolean;
  mappings: MappingRow[];
}

let mappingKey = 0;

function formFor(provider: SsoProvider | null, preset: SsoPreset): ProviderForm {
  if (provider) {
    const c = provider.config;
    return {
      name: provider.name,
      preset: provider.preset,
      enabled: provider.enabled,
      issuer: c.issuer,
      clientId: c.clientId,
      clientSecret: c.hasSecret ? MASK : '',
      removeSecret: false,
      scopes: c.scopes,
      emailClaim: c.emailClaim,
      nameClaim: c.nameClaim,
      groupsClaim: c.groupsClaim,
      allowedDomains: c.allowedDomains,
      jitProvisioning: c.jitProvisioning,
      defaultRole: c.defaultRole,
      syncRoles: c.syncRoles,
      mappings: c.groupMappings.map((m) => ({ key: ++mappingKey, group: m.group, teamId: m.teamId ?? '', role: (m.role as AssignableRole | null) ?? '' })),
    };
  }
  const p = presetOf(preset);
  return {
    name: p.name,
    preset,
    enabled: true,
    issuer: p.issuer.includes('{') ? '' : p.issuer,
    clientId: '',
    clientSecret: '',
    removeSecret: false,
    scopes: p.scopes,
    emailClaim: 'email',
    nameClaim: 'name',
    groupsClaim: p.groupsClaim,
    allowedDomains: [],
    jitProvisioning: true,
    defaultRole: 'responder',
    syncRoles: false,
    mappings: [],
  };
}

function TestResult({ result }: { result: SsoTestResult }) {
  if (!result.ok)
    return (
      <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
        <CircleX className="mt-px size-3.5 shrink-0" />
        <span className="break-words">{result.error}</span>
      </div>
    );
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
      <div className="flex items-center gap-2 font-medium">
        <CircleCheck className="size-3.5" />
        Discovery document found
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[11px] text-emerald-100/80">
        <dt className="text-emerald-300/70">Authorize</dt>
        <dd className="truncate font-mono">{result.authorizationEndpoint}</dd>
        <dt className="text-emerald-300/70">Token</dt>
        <dd className="truncate font-mono">{result.tokenEndpoint}</dd>
        <dt className="text-emerald-300/70">Signing keys</dt>
        <dd>
          {result.keys} ({result.algorithms.join(', ') || 'none'}) · PKCE {result.pkce ? 'supported' : 'not advertised'}
        </dd>
      </dl>
    </div>
  );
}

function MappingsEditor({ rows, onChange, disabled }: { rows: MappingRow[]; onChange: (rows: MappingRow[]) => void; disabled?: boolean }) {
  const teams = useTeams();
  const roleChoices = useRoleChoices();
  const update = (key: number, patch: Partial<MappingRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const teamOptions = [{ value: '', label: 'No team' }, ...(teams.data ?? []).map((t) => ({ value: t.id, label: t.name }))];
  return (
    <div className="flex flex-col gap-2">
      {rows.length > 0 && (
        <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.8fr)_auto] gap-2 px-0.5 text-[11px] font-medium text-zinc-500">
          <span>Group in your identity provider</span>
          <span>Add to team</span>
          <span>Give role</span>
          <span className="w-7" />
        </div>
      )}
      {rows.map((r) => {
        const invalid = r.group.trim() !== '' && !r.teamId && !r.role;
        return (
          <div key={r.key} className="flex flex-col gap-1">
            <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.8fr)_auto] items-center gap-2">
              <Input inputSize="sm" mono value={r.group} onChange={(e) => update(r.key, { group: e.target.value })} placeholder="opsvorn-admins" disabled={disabled} aria-label="Group" />
              <Select inputSize="sm" value={r.teamId} onChange={(e) => update(r.key, { teamId: e.target.value })} options={teamOptions} disabled={disabled} aria-label="Team" />
              <Select
                inputSize="sm"
                value={r.role}
                onChange={(e) => update(r.key, { role: e.target.value as AssignableRole | '' })}
                options={[{ value: '', label: 'Keep role' }, ...roleChoices]}
                disabled={disabled}
                aria-label="Role"
              />
              <IconButton label="Remove mapping" size="sm" onClick={() => onChange(rows.filter((x) => x.key !== r.key))} disabled={disabled}>
                <X />
              </IconButton>
            </div>
            {invalid && <p className="text-[11px] text-rose-400">Pick a team, a role or both.</p>}
          </div>
        );
      })}
      {!disabled && (
        <div>
          <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => onChange([...rows, { key: ++mappingKey, group: '', teamId: '', role: '' }])}>
            Add mapping
          </Button>
        </div>
      )}
    </div>
  );
}

function useProviderEditor(provider: SsoProvider | null, initialPreset: SsoPreset, onSaved: (p: SsoProvider) => void) {
  const [form, setForm] = useState<ProviderForm>(() => formFor(provider, initialPreset));
  const mappings = form.mappings.filter((m) => m.group.trim() || m.teamId || m.role);

  const body = (): SsoProviderInput => ({
    name: form.name.trim(),
    preset: form.preset,
    enabled: form.enabled,
    issuer: form.issuer.trim(),
    clientId: form.clientId.trim(),
    ...(form.removeSecret ? { clientSecret: null } : form.clientSecret && form.clientSecret !== MASK ? { clientSecret: form.clientSecret } : {}),
    scopes: form.scopes.trim(),
    emailClaim: form.emailClaim.trim() || 'email',
    nameClaim: form.nameClaim.trim() || 'name',
    groupsClaim: form.groupsClaim.trim() || 'groups',
    allowedDomains: form.allowedDomains,
    jitProvisioning: form.jitProvisioning,
    defaultRole: form.defaultRole,
    syncRoles: form.syncRoles,
    groupMappings: mappings.map((m) => ({ group: m.group.trim(), teamId: m.teamId || null, role: m.role || null })),
  });

  const save = useAction(() => (provider ? settingsApi.updateSsoProvider(provider.id, body()) : settingsApi.createSsoProvider(body())), {
    invalidate: ['sso-providers', 'security-policy'],
    success: provider ? 'Identity provider saved' : 'Identity provider added',
    onSuccess: onSaved,
  });

  const submit = () => {
    if (save.isPending) return;
    if (!form.name.trim() || !form.issuer.trim() || !form.clientId.trim()) return void toast.error('Fill in the name, issuer URL and client ID');
    if (mappings.some((m) => !m.group.trim() || (!m.teamId && !m.role))) return void toast.error('Each group mapping needs a group, and a team or a role');
    save.mutate();
  };
  return { form, setForm, saving: save.isPending, submit };
}

type ProviderEditor = ReturnType<typeof useProviderEditor>;

function ProviderSettings({ editor, provider, redirectUri, canEdit }: { editor: ProviderEditor; provider: SsoProvider | null; redirectUri: string; canEdit: boolean }) {
  const { form, setForm } = editor;
  const [advanced, setAdvanced] = useState(false);
  const [test, setTest] = useState<SsoTestResult | null>(null);
  const roleChoices = useRoleChoices();
  const set = <K extends keyof ProviderForm>(key: K, value: ProviderForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  const preset = presetOf(form.preset);

  const choosePreset = (id: SsoPreset) => {
    const next = presetOf(id);
    setTest(null);
    setForm((f) => {
      const prev = presetOf(f.preset);
      return {
        ...f,
        preset: id,
        name: !f.name.trim() || f.name === prev.name ? next.name : f.name,
        issuer: !f.issuer.trim() || f.issuer === prev.issuer ? (next.issuer.includes('{') ? '' : next.issuer) : f.issuer,
        scopes: f.scopes === prev.scopes ? next.scopes : f.scopes,
        groupsClaim: f.groupsClaim === prev.groupsClaim ? next.groupsClaim : f.groupsClaim,
      };
    });
  };

  const check = useAction(() => settingsApi.testIssuer(form.issuer.trim()), { onSuccess: setTest });

  const disabled = !canEdit;
  return (
    <form
      id="sso-provider-form"
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        editor.submit();
      }}
    >
      {!provider && (
        <section className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-zinc-300">Identity provider</h4>
          <div className="grid grid-cols-3 gap-2">
            {SSO_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => choosePreset(p.id)}
                className={clsx(
                  'focus-ring flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors',
                  form.preset === p.id ? 'border-accent-500/60 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 bg-zinc-900/40 text-zinc-300 hover:border-zinc-700',
                )}
              >
                <PresetMark preset={p.id} size="sm" />
                <span className="truncate">{p.name}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="flex items-start gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2.5 text-xs leading-relaxed text-zinc-400">
        <Info className="mt-0.5 size-3.5 shrink-0 text-zinc-500" />
        <span>{preset.help}</span>
      </div>

      <section className="flex flex-col gap-4">
        <Field label="Redirect URI" hint="Register this as the sign-in redirect (callback) URL of the application in your identity provider.">
          <CopyField value={redirectUri} />
        </Field>
        {provider && (
          <Field label="Sign-in URL" hint="Use as the “initiate login URI” so people can start from their identity provider’s app launcher.">
            <CopyField value={provider.loginUrl} />
          </Field>
        )}
      </section>

      <section className="flex flex-col gap-4">
        <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Connection</h4>
        <Field label="Name" required hint="Shown on the sign-in button: “Continue with …”.">
          <Input value={form.name} onChange={(e) => set('name', e.target.value)} maxLength={80} disabled={disabled} />
        </Field>
        <Field label="Issuer URL" required hint={preset.issuerHint}>
          <div className="flex gap-2">
            <Input
              mono
              value={form.issuer}
              onChange={(e) => {
                set('issuer', e.target.value);
                setTest(null);
              }}
              placeholder={preset.issuer || 'https://idp.example.com'}
              disabled={disabled}
              className="flex-1"
            />
            <Button onClick={() => check.mutate()} loading={check.isPending} disabled={!form.issuer.trim() || disabled}>
              Check
            </Button>
          </div>
        </Field>
        {test && <TestResult result={test} />}
        <FormGrid>
          <Field label="Client ID" required>
            <Input mono value={form.clientId} onChange={(e) => set('clientId', e.target.value)} maxLength={300} disabled={disabled} autoComplete="off" />
          </Field>
          <Field
            label="Client secret"
            aside={
              provider?.config.hasSecret && !form.removeSecret && canEdit ? (
                <button type="button" className="cursor-pointer text-[11px] text-zinc-500 hover:text-rose-300" onClick={() => setForm((f) => ({ ...f, removeSecret: true, clientSecret: '' }))}>
                  Remove
                </button>
              ) : undefined
            }
            hint={form.removeSecret ? 'The secret will be removed: sign-in uses PKCE only (public client).' : 'Leave empty for a public client; Opsvorn always uses PKCE.'}
          >
            <Input
              {...secretInputProps(form.clientSecret)}
              value={form.clientSecret}
              onChange={(e) => setForm((f) => ({ ...f, clientSecret: e.target.value, removeSecret: false }))}
              placeholder={form.removeSecret ? 'Will be removed' : 'Paste the client secret'}
              disabled={disabled}
            />
          </Field>
        </FormGrid>
        <div>
          <button
            type="button"
            onClick={() => setAdvanced((v) => !v)}
            className="flex cursor-pointer items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-200"
            aria-expanded={advanced}
          >
            <ChevronRight className={clsx('size-3.5 transition-transform', advanced && 'rotate-90')} />
            Scopes and claims
          </button>
          {advanced && (
            <div className="mt-3 flex flex-col gap-4 border-l border-zinc-800 pl-4">
              <Field label="Scopes" hint="Space-separated; openid is always requested.">
                <Input mono value={form.scopes} onChange={(e) => set('scopes', e.target.value)} disabled={disabled} />
              </Field>
              <FormGrid cols={3}>
                <Field label="Email claim">
                  <Input mono inputSize="sm" value={form.emailClaim} onChange={(e) => set('emailClaim', e.target.value)} disabled={disabled} />
                </Field>
                <Field label="Name claim">
                  <Input mono inputSize="sm" value={form.nameClaim} onChange={(e) => set('nameClaim', e.target.value)} disabled={disabled} />
                </Field>
                <Field label="Groups claim">
                  <Input mono inputSize="sm" value={form.groupsClaim} onChange={(e) => set('groupsClaim', e.target.value)} disabled={disabled} />
                </Field>
              </FormGrid>
            </div>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-4">
        <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Provisioning</h4>
        <Toggle
          checked={form.jitProvisioning}
          onChange={(v) => set('jitProvisioning', v)}
          disabled={disabled}
          label="Create accounts on first sign-in"
          description="Anyone your identity provider lets through gets an Opsvorn account. Turn off to only allow people who were invited or provisioned by SCIM."
        />
        <FormGrid>
          <Field label="Role for new accounts">
            <Select value={form.defaultRole} onChange={(e) => set('defaultRole', e.target.value as AssignableRole)} options={roleChoices} disabled={disabled} />
          </Field>
          <Field label="Allowed email domains" hint="Empty allows any domain your identity provider sends.">
            {disabled ? (
              <div className="flex min-h-8 flex-wrap items-center gap-1 text-xs text-zinc-400">{form.allowedDomains.join(', ') || 'Any'}</div>
            ) : (
              <TagInput value={form.allowedDomains} onChange={(v) => set('allowedDomains', v.map((d) => d.toLowerCase().replace(/^@/, '')))} placeholder="acme.com" max={50} />
            )}
          </Field>
        </FormGrid>
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Group mappings</h4>
          <p className="mt-1 text-xs text-zinc-500">
            Map groups from the <code className="font-mono text-zinc-400">{form.groupsClaim || 'groups'}</code> claim to teams and roles. When someone is in several mapped groups, the highest role wins.
          </p>
        </div>
        <MappingsEditor rows={form.mappings} onChange={(rows) => set('mappings', rows)} disabled={disabled} />
        <Toggle
          checked={form.syncRoles}
          onChange={(v) => set('syncRoles', v)}
          disabled={disabled}
          label="Keep roles in sync"
          description="Update roles and team membership from the mappings at every sign-in, including removals. Owners and people with custom roles are never changed."
        />
      </section>

      <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} disabled={disabled} label="Enabled" description="Show “Continue with …” on the sign-in page." />
    </form>
  );
}

function LinkedAccounts({ provider }: { provider: SsoProvider }) {
  const q = useQuery({ queryKey: ['sso-providers', provider.id, 'identities'], queryFn: () => settingsApi.ssoIdentities(provider.id) });
  if (q.isLoading) return <LoadingState />;
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const identities = q.data;
  if (!identities.length)
    return <EmptyState compact icon={<UsersIcon />} title="Nobody has signed in yet" description={`Accounts appear here after their first sign-in with ${provider.name}.`} />;
  return (
    <Table>
      <THead>
        <TH>Member</TH>
        <TH>Subject</TH>
        <TH>Groups</TH>
        <TH className="text-right">Last sign-in</TH>
      </THead>
      <tbody>
        {identities.map((i) => (
          <TR key={i.subject}>
            <TD>
              <div className="flex items-center gap-2">
                <Avatar name={i.userName ?? i.email ?? '?'} size="sm" />
                <div className="min-w-0">
                  <div className="truncate text-[13px] text-zinc-100">{i.userName ?? 'Unknown'}</div>
                  <div className="truncate text-[11px] text-zinc-500">{i.email}</div>
                </div>
              </div>
            </TD>
            <TD>
              <span className="block max-w-36 truncate font-mono text-[11px] text-zinc-400" title={i.subject}>
                {i.subject}
              </span>
            </TD>
            <TD>
              <div className="flex max-w-56 flex-wrap gap-1">
                {i.groups.slice(0, 3).map((g) => (
                  <Badge key={g} tone="slate">
                    {g}
                  </Badge>
                ))}
                {i.groups.length > 3 && <Badge title={i.groups.slice(3).join(', ')}>+{i.groups.length - 3}</Badge>}
                {!i.groups.length && <span className="text-xs text-zinc-600">—</span>}
              </div>
            </TD>
            <TD className="text-right text-xs text-zinc-400">{i.lastLoginAt ? <RelativeTime value={i.lastLoginAt} /> : '—'}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function ProviderDrawer({
  provider,
  preset,
  redirectUri,
  canEdit,
  onClose,
  onCreated,
}: {
  provider: SsoProvider | null;
  preset: SsoPreset;
  redirectUri: string;
  canEdit: boolean;
  onClose: () => void;
  onCreated: (p: SsoProvider) => void;
}) {
  const [tab, setTab] = useState<'settings' | 'accounts'>('settings');
  const remove = useRemoveProvider(onClose);
  const editor = useProviderEditor(provider, preset, (p) => (provider ? onClose() : onCreated(p)));
  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={provider ? provider.name : 'Add identity provider'}
      description={provider ? <span className="font-mono">{provider.config.issuer}</span> : 'Sign in with an OpenID Connect provider such as Okta, Microsoft Entra ID or Google Workspace.'}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div>
            {provider && canEdit && (
              <Button variant="ghost" className="text-rose-300 hover:text-rose-200" icon={<Trash2 />} onClick={() => remove(provider)}>
                Delete
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              {canEdit ? 'Cancel' : 'Close'}
            </Button>
            {canEdit && tab === 'settings' && (
              <Button variant="primary" type="submit" form="sso-provider-form" loading={editor.saving}>
                {provider ? 'Save' : 'Add provider'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {provider && (
        <Tabs
          className="mb-5"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'settings', label: 'Settings' },
            { value: 'accounts', label: 'Linked accounts', count: provider.identityCount },
          ]}
        />
      )}
      {tab === 'settings' ? (
        <ProviderSettings editor={editor} provider={provider} redirectUri={redirectUri} canEdit={canEdit} />
      ) : (
        provider && <LinkedAccounts provider={provider} />
      )}
    </Drawer>
  );
}

function useRemoveProvider(onDone?: () => void) {
  const del = useAction((id: string) => settingsApi.deleteSsoProvider(id), { invalidate: ['sso-providers', 'security-policy'], success: 'Identity provider deleted', onSuccess: () => onDone?.() });
  return async (p: SsoProvider) => {
    const ok = await confirmDialog({
      title: `Delete ${p.name}?`,
      message: `${pluralize(p.identityCount, 'linked account')} will no longer be able to sign in with ${p.name}. Their Opsvorn accounts are kept.`,
      confirmLabel: 'Delete provider',
      danger: true,
    });
    if (ok) del.mutate(p.id);
  };
}

// ------------------------------------------------------------------ list

function ProviderRow({ provider, canEdit, onOpen }: { provider: SsoProvider; canEdit: boolean; onOpen: () => void }) {
  const toggle = useAction((enabled: boolean) => settingsApi.updateSsoProvider(provider.id, { enabled }), {
    invalidate: ['sso-providers', 'security-policy'],
    success: (p) => (p.enabled ? `${p.name} enabled` : `${p.name} disabled`),
  });
  const test = useAction(() => settingsApi.testSsoProvider(provider.id), {
    invalidate: ['sso-providers'],
    onSuccess: (r) => (r.ok ? toast.success(`${provider.name} is reachable: ${pluralize(r.keys, 'signing key')}`) : toast.error(r.error)),
  });
  const remove = useRemoveProvider();
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
      }}
      className="focus-ring flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors hover:bg-zinc-900/60"
    >
      <PresetMark preset={provider.preset} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-zinc-100">{provider.name}</span>
          {provider.enabled ? <Badge tone="emerald">Enabled</Badge> : <Badge>Disabled</Badge>}
          {provider.config.syncRoles && <Badge tone="sky">Syncs roles</Badge>}
        </div>
        <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{provider.config.issuer}</div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
          <span>{pluralize(provider.identityCount, 'linked account')}</span>
          <span>{pluralize(provider.config.groupMappings.length, 'group mapping')}</span>
          <span>{provider.lastLoginAt ? <>Last sign-in <RelativeTime value={provider.lastLoginAt} /></> : 'No sign-ins yet'}</span>
        </div>
        {provider.lastError && (
          <div className="mt-1.5 flex items-start gap-1.5 text-[11px] text-rose-300">
            <TriangleAlert className="mt-px size-3 shrink-0" />
            <span className="line-clamp-2">
              {provider.lastError}
              {provider.lastErrorAt && (
                <span className="text-rose-300/60">
                  {' '}
                  · <RelativeTime value={provider.lastErrorAt} />
                </span>
              )}
            </span>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
        {canEdit && <Toggle size="sm" checked={provider.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} />}
        <Menu
          trigger={({ toggle: open }) => (
            <IconButton label="Provider actions" size="sm" onClick={open}>
              <Ellipsis />
            </IconButton>
          )}
          items={[
            { label: canEdit ? 'Edit' : 'View', icon: <Pencil />, onClick: onOpen },
            ...(canEdit ? [{ label: 'Check connection', icon: <Power />, onClick: () => test.mutate() }] : []),
            {
              label: 'Try signing in',
              icon: <LogIn />,
              disabled: !provider.enabled,
              hint: provider.enabled ? 'New tab' : 'Enable first',
              onClick: () => window.open(provider.loginUrl, '_blank', 'noopener'),
            },
            {
              label: 'Copy sign-in URL',
              icon: <Link2 />,
              onClick: () => {
                void navigator.clipboard.writeText(provider.loginUrl);
                toast.success('Sign-in URL copied');
              },
            },
            ...(canEdit ? (['divider', { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove(provider) }] as const) : []),
          ]}
        />
      </div>
    </div>
  );
}

export function SsoSection({ canEdit }: { canEdit: boolean }) {
  const q = useSsoProviders();
  const [editing, setEditing] = useState<{ id: string | null; preset: SsoPreset } | null>(null);
  const providers = useMemo(() => q.data?.providers ?? [], [q.data]);
  const current = editing?.id ? (providers.find((p) => p.id === editing.id) ?? null) : null;

  return (
    <SectionCard
      title="Single sign-on"
      icon={<LogIn />}
      description="Let people sign in with your identity provider over OpenID Connect."
      bodyClassName=""
      actions={
        canEdit &&
        providers.length > 0 && (
          <Button size="sm" icon={<Plus />} onClick={() => setEditing({ id: null, preset: 'okta' })}>
            Add provider
          </Button>
        )
      }
    >
      {q.isLoading ? (
        <LoadingState className="py-10" />
      ) : q.error || !q.data ? (
        <ErrorState className="m-4" error={q.error} onRetry={() => void q.refetch()} />
      ) : providers.length ? (
        <div className="divide-y divide-zinc-800/70">
          {providers.map((p) => (
            <ProviderRow key={p.id} provider={p} canEdit={canEdit} onOpen={() => setEditing({ id: p.id, preset: p.preset })} />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4 px-4 py-8 text-center">
          <div>
            <div className="text-[13px] font-medium text-zinc-200">No identity providers yet</div>
            <p className="mt-1 text-xs text-zinc-500">{canEdit ? 'Pick your identity provider to get started.' : 'An admin can connect one here.'}</p>
          </div>
          {canEdit && (
            <div className="grid w-full max-w-xl grid-cols-3 gap-2">
              {SSO_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setEditing({ id: null, preset: p.id })}
                  className="focus-ring flex cursor-pointer items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 text-left text-[13px] text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100"
                >
                  <PresetMark preset={p.id} size="sm" />
                  <span className="truncate">{p.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {editing && q.data && (
        <ProviderDrawer
          key={editing.id ?? `new-${editing.preset}`}
          provider={current}
          preset={editing.preset}
          redirectUri={q.data.redirectUri}
          canEdit={canEdit}
          onClose={() => setEditing(null)}
          onCreated={(p) => setEditing({ id: p.id, preset: p.preset })}
        />
      )}
    </SectionCard>
  );
}
