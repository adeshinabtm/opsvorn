// Authentication settings: single sign-on, the sign-in policy (2FA, sessions, domains) and SCIM provisioning.
import { clsx } from 'clsx';
import { KeyRound, Lock, LogOut, Plus, RefreshCw, ShieldCheck, TriangleAlert, Trash2, Users as UsersIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { SecurityPolicy } from '@shared/platform';
import { ROLE_RANK } from '@shared/types';
import { useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, pluralize, titleCase } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { CopyField, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, TagInput, Toggle, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Avatar, Badge, Button, IconButton } from '../../components/ui';
import { usePermissions } from '../auth/api';
import { SaveBar } from './General';
import { SsoSection } from './Sso';
import { settingsApi, useScimSettings, useScimTokens, useSecurityPolicy, type AssignableRole, type PolicyView, type ScimToken, type ScimView } from './api';

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);

function minutesLabel(m: number): string {
  if (m === 0) return 'Never';
  if (m % 1440 === 0) return pluralize(m / 1440, 'day');
  if (m % 60 === 0) return pluralize(m / 60, 'hour');
  return pluralize(m, 'minute');
}

const hoursLabel = (h: number): string => (h % 24 === 0 ? pluralize(h / 24, 'day') : pluralize(h, 'hour'));

/** Preset choices, plus the saved value when it is not one of them. */
function withCurrent(presets: number[], current: number, label: (n: number) => string) {
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values.map((v) => ({ value: String(v), label: label(v) }));
}

const IDLE_PRESETS = [0, 15, 30, 60, 120, 240, 480, 1440, 10_080];
const MAX_PRESETS = [8, 12, 24, 72, 168, 336, 720, 2160, 8760];

// ------------------------------------------------------------------ overview

function Overview({ view }: { view: PolicyView }) {
  const s = view.stats;
  const passwordUsers = s.withPassword;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat
        label="Two-factor adoption"
        icon={<ShieldCheck />}
        value={`${pct(s.mfaEnabled, passwordUsers)}%`}
        tone={passwordUsers && s.mfaEnabled >= passwordUsers ? 'emerald' : view.policy.requireMfa ? 'amber' : 'neutral'}
        sub={`${s.mfaEnabled} of ${pluralize(passwordUsers, 'password user')}`}
      />
      <Stat label="Signed in with SSO" icon={<KeyRound />} value={formatNumber(s.ssoLinked)} sub={`of ${pluralize(s.members, 'member')} · ${pluralize(view.providers.enabled, 'provider')} enabled`} />
      <Stat label="Members" icon={<UsersIcon />} value={formatNumber(s.members)} sub={`${s.withPassword} can use a password`} />
      <Stat label="Active sessions" icon={<LogOut />} value={formatNumber(s.activeSessions)} sub="Across all devices" />
    </div>
  );
}

// ------------------------------------------------------------------ sign-in policy

function PolicyForm({ view, canEdit }: { view: PolicyView; canEdit: boolean }) {
  const typing = useTagDraft();
  const saved = JSON.stringify(view.policy);
  const [draft, setDraft] = useState<SecurityPolicy>(view.policy);
  useEffect(() => setDraft(JSON.parse(saved) as SecurityPolicy), [saved]);
  const dirty = JSON.stringify(draft) !== saved || typing;
  const set = <K extends keyof SecurityPolicy>(key: K, value: SecurityPolicy[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const save = useAction(() => settingsApi.savePolicy(draft), { invalidate: ['security-policy', 'access-review', 'auth'], success: 'Sign-in policy saved' });
  const revoke = useAction(settingsApi.revokeAllSessions, {
    invalidate: ['security-policy', 'access-review', 'auth-sessions'],
    success: (r) => `Signed out ${pluralize(r.revoked, 'session')}`,
  });

  const owners = view.owners;
  const eligible = owners.filter((o) => o.hasPassword);
  const breakGlass = owners.filter((o) => draft.breakGlassUserIds.includes(o.id));
  const noProvider = view.providers.enabled === 0;
  const disabled = !canEdit;

  return (
    <SectionCard title="Sign-in policy" icon={<Lock />} description="Applies to everyone in the organization.">
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Toggle
          checked={draft.requireMfa}
          onChange={(v) => set('requireMfa', v)}
          disabled={disabled}
          label="Require two-factor authentication"
          description="People who sign in with a password must set up an authenticator app first. Single sign-on relies on your identity provider’s MFA."
        />
        <div className="flex flex-col gap-3">
          <Toggle
            checked={draft.enforceSso}
            onChange={(v) => set('enforceSso', v)}
            disabled={disabled || (noProvider && !draft.enforceSso)}
            label="Require single sign-on"
            description={noProvider ? 'Add and enable an identity provider first.' : draft.enforceSso ? 'Password sign-in is turned off for everyone except the break-glass owners below.' : 'Turns off password sign-in, except for owners you keep as break-glass accounts.'}
          />
          {draft.enforceSso && (
            <div className="ml-11 flex flex-col gap-2">
              <Field label="Break-glass owners" hint="Owners who can still use their password if the identity provider is down. Only owners with a password are listed.">
                <MultiSelect
                  value={draft.breakGlassUserIds}
                  onChange={(v) => set('breakGlassUserIds', v)}
                  options={eligible.map((o) => ({ value: o.id, label: o.name, hint: o.email }))}
                  placeholder="Pick at least one owner"
                  emptyText="No owners have a password"
                  disabled={disabled}
                />
              </Field>
              {breakGlass.some((o) => !o.mfaEnabled) && (
                <p className="flex items-start gap-1.5 text-[11px] text-amber-300">
                  <TriangleAlert className="mt-px size-3 shrink-0" />
                  {breakGlass
                    .filter((o) => !o.mfaEnabled)
                    .map((o) => o.name)
                    .join(', ')}{' '}
                  should turn on two-factor authentication: break-glass accounts bypass your identity provider.
                </p>
              )}
            </div>
          )}
        </div>
        <FormGrid>
          <Field label="Sign out after inactivity" hint="Applies to the web app; API keys are not affected.">
            <Select
              value={String(draft.sessionIdleMinutes)}
              onChange={(e) => set('sessionIdleMinutes', Number(e.target.value))}
              options={withCurrent(IDLE_PRESETS, draft.sessionIdleMinutes, minutesLabel)}
              disabled={disabled}
            />
          </Field>
          <Field label="Maximum session length" hint="People must sign in again after this, however active they are.">
            <Select
              value={String(draft.sessionMaxHours)}
              onChange={(e) => set('sessionMaxHours', Number(e.target.value))}
              options={withCurrent(MAX_PRESETS, draft.sessionMaxHours, hoursLabel)}
              disabled={disabled}
            />
          </Field>
        </FormGrid>
        <Field label="Allowed email domains" hint="New members (invites, single sign-on and SCIM) must use one of these domains. Leave empty to allow any.">
          {disabled ? (
            <div className="text-xs text-zinc-400">{draft.allowedEmailDomains.join(', ') || 'Any domain'}</div>
          ) : (
            <TagInput value={draft.allowedEmailDomains} onChange={(v) => set('allowedEmailDomains', v.map((d) => d.toLowerCase().replace(/^@/, '')))} placeholder="acme.com" max={50} />
          )}
        </Field>
        {canEdit && <SaveBar dirty={dirty} saving={save.isPending} onReset={() => setDraft(JSON.parse(saved) as SecurityPolicy)} />}
      </form>
      {canEdit && (
        <div className="mt-5 flex items-center justify-between gap-3 border-t border-zinc-800/70 pt-4">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-zinc-200">Sign out everyone</div>
            <p className="text-xs text-zinc-500">Ends {pluralize(Math.max(view.stats.activeSessions - 1, 0), 'other session')}. Your own session stays signed in.</p>
          </div>
          <Button
            variant="danger"
            size="sm"
            icon={<LogOut />}
            loading={revoke.isPending}
            onClick={async () => {
              const ok = await confirmDialog({
                title: 'Sign out everyone?',
                message: 'Everyone except you must sign in again on every device. API keys keep working.',
                confirmLabel: 'Sign out everyone',
                danger: true,
              });
              if (ok) revoke.mutate();
            }}
          >
            Sign out everyone
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ SCIM

function ScimTokenModal({ endpoint, onClose }: { endpoint: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [created, setCreated] = useState<(ScimToken & { token: string }) | null>(null);
  const create = useAction(() => settingsApi.createScimToken(name.trim()), { invalidate: ['scim'], onSuccess: setCreated });
  if (created)
    return (
      <Modal
        open
        onClose={onClose}
        dismissable={false}
        size="lg"
        icon={<KeyRound />}
        title={`SCIM token “${created.name}” created`}
        description="Paste the base URL and token into your identity provider’s SCIM app."
        footer={
          <Button variant="primary" onClick={onClose}>
            I’ve saved the token
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
            <TriangleAlert className="mt-px size-4 shrink-0" />
            <span>This token is shown only once. Anyone with it can create and remove members, so keep it in your identity provider only.</span>
          </div>
          <Field label="SCIM base URL">
            <CopyField value={endpoint} />
          </Field>
          <Field label="Bearer token">
            <CopyField value={created.token} />
          </Field>
        </div>
      </Modal>
    );
  return (
    <Modal
      open
      onClose={onClose}
      icon={<KeyRound />}
      title="New SCIM token"
      description="One token per identity provider makes it easy to revoke later."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="scim-token-form" disabled={!name.trim()} loading={create.isPending}>
            Create token
          </Button>
        </>
      }
    >
      <form
        id="scim-token-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Okta provisioning" />
        </Field>
      </form>
    </Modal>
  );
}

function ScimSettingsForm({ view, canEdit }: { view: ScimView; canEdit: boolean }) {
  const me = useUser();
  const save = useAction((body: ScimView['settings']) => settingsApi.saveScimSettings(body), { invalidate: ['scim', 'access-review'], success: 'Provisioning settings saved' });
  const s = view.settings;
  return (
    <FormGrid>
      <Field label="Role for provisioned members" hint="Group mappings from single sign-on can raise it at sign-in.">
        <Select
          value={s.defaultRole}
          onChange={(e) => save.mutate({ ...s, defaultRole: e.target.value as AssignableRole })}
          options={(['viewer', 'responder', 'admin'] as const).map((r) => ({ value: r, label: titleCase(r), disabled: ROLE_RANK[r] > ROLE_RANK[me.role] }))}
          disabled={!canEdit || save.isPending}
        />
      </Field>
      <Field
        label="When someone is removed"
        hint={s.deprovision === 'delete' ? 'The member, their API keys and their on-call shifts are deleted.' : 'The member is deactivated: they cannot sign in and their API keys stop working, but history is kept.'}
      >
        <SegmentedControl
          value={s.deprovision}
          onChange={(v) => {
            if (canEdit && !save.isPending) save.mutate({ ...s, deprovision: v });
          }}
          options={[
            { value: 'deactivate', label: 'Deactivate' },
            { value: 'delete', label: 'Delete' },
          ]}
        />
      </Field>
    </FormGrid>
  );
}

function ScimTokens({ tokens, canEdit }: { tokens: ScimToken[]; canEdit: boolean }) {
  const del = useAction((id: string) => settingsApi.deleteScimToken(id), { invalidate: ['scim'], success: 'Token revoked' });
  if (!tokens.length) return <p className="rounded-lg border border-dashed border-zinc-800 px-4 py-5 text-center text-xs text-zinc-500">No tokens yet. Create one for your identity provider’s SCIM app.</p>;
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800/80">
      <Table>
        <THead>
          <TH>Token</TH>
          <TH>Created</TH>
          <TH>Last used</TH>
          <TH className="text-right">Requests</TH>
          {canEdit && <TH className="w-10" />}
        </THead>
        <tbody>
          {tokens.map((t) => (
            <TR key={t.id}>
              <TD>
                <div className="text-[13px] text-zinc-100">{t.name}</div>
                <div className="font-mono text-[11px] text-zinc-500">{t.prefix}…</div>
              </TD>
              <TD className="text-xs text-zinc-400">
                <div className="flex items-center gap-1.5">
                  {t.createdByName && <Avatar name={t.createdByName} size="xs" />}
                  <RelativeTime value={t.createdAt} />
                </div>
              </TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={t.lastUsedAt} fallback="Never" />
              </TD>
              <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(t.requestCount)}</TD>
              {canEdit && (
                <TD className="text-right">
                  <IconButton
                    label="Revoke token"
                    size="sm"
                    onClick={async () => {
                      const ok = await confirmDialog({
                        title: `Revoke “${t.name}”?`,
                        message: 'Provisioning with this token stops immediately. Members it created are kept.',
                        confirmLabel: 'Revoke',
                        danger: true,
                      });
                      if (ok) del.mutate(t.id);
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                </TD>
              )}
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

function ScimSection({ canEdit }: { canEdit: boolean }) {
  const settings = useScimSettings();
  const tokens = useScimTokens();
  const [creating, setCreating] = useState(false);
  const view = settings.data;
  return (
    <SectionCard
      title="SCIM provisioning"
      icon={<RefreshCw />}
      description="Let your identity provider create, update and remove members and teams automatically (SCIM 2.0)."
      actions={
        canEdit && (
          <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)} disabled={!view}>
            New token
          </Button>
        )
      }
    >
      {settings.isLoading || tokens.isLoading ? (
        <LoadingState />
      ) : !view || settings.error ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <div className="flex flex-col gap-5">
          <Field label="SCIM base URL" hint="Authenticate with a bearer token. Supports Users, Groups, filtering and PATCH.">
            <CopyField value={view.endpoint} />
          </Field>
          <div className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-zinc-800/80 bg-zinc-800/80">
            <MiniStat label="Provisioned members" value={formatNumber(view.stats.users)} />
            <MiniStat label="Provisioned teams" value={formatNumber(view.stats.groups)} />
            <MiniStat label="Last request" value={<RelativeTime value={view.stats.lastRequestAt} fallback="Never" />} />
          </div>
          <ScimSettingsForm view={view} canEdit={canEdit} />
          <div className="flex flex-col gap-2">
            <h4 className="text-xs font-medium text-zinc-300">Tokens</h4>
            {tokens.error ? <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} /> : <ScimTokens tokens={tokens.data ?? []} canEdit={canEdit} />}
          </div>
        </div>
      )}
      {creating && view && <ScimTokenModal endpoint={view.endpoint} onClose={() => setCreating(false)} />}
    </SectionCard>
  );
}

function MiniStat({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className={clsx('bg-zinc-950/60 px-3 py-2.5', className)}>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="tabular mt-0.5 text-[15px] font-semibold text-zinc-100">{value}</div>
    </div>
  );
}

// ------------------------------------------------------------------ tab

export function AuthenticationTab() {
  const perms = usePermissions();
  const canEdit = perms.has('sso.write');
  const policy = useSecurityPolicy();
  return (
    <div className="flex flex-col gap-4">
      {policy.data && <Overview view={policy.data} />}
      {!canEdit && (
        <Badge tone="amber" className="self-start">
          Read only: changing authentication needs the “Manage authentication” permission
        </Badge>
      )}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <SsoSection canEdit={canEdit} />
          <ScimSection canEdit={canEdit} />
        </div>
        <div className="min-w-0">
          {policy.isLoading ? (
            <LoadingState />
          ) : policy.error || !policy.data ? (
            <ErrorState error={policy.error} onRetry={() => void policy.refetch()} />
          ) : (
            <PolicyForm view={policy.data} canEdit={canEdit} />
          )}
        </div>
      </div>
    </div>
  );
}
