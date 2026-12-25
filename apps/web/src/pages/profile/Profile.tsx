import { clsx } from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  BellRing,
  Clock,
  EllipsisVertical,
  Hash,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  Power,
  Send,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  User,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../../lib/api';
import { SESSION_KEY, useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, pluralize, timezones } from '../../lib/format';
import { useAction, useApiKeys, useContactMethods, useDocumentTitle, useNotificationRules, useOnCall, useProviders } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { ApiKey, ContactMethod, NotificationRule, ProviderInfo, Role } from '../../lib/types';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SearchInput, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { configSummary, missingRequired, PROVIDER_BLURBS, ProviderFields, ProviderIcon, providerLabel } from '../../components/ProviderFields';
import { RolePicker } from '../../components/RolePicker';
import { RoleBadge } from '../../components/status';
import { Avatar, Badge, Button, Card, IconButton } from '../../components/ui';
import { useHasPermission, useMe } from '../auth/api';
import { SecurityTab, SecurityTabIcon } from '../auth/Security';
import { ChannelIcon } from '../channels/ChannelIcon';
import { deviceName } from '../on-call/push';
import { formatWhen, zoneLabel } from '../on-call/common';
import { usePushDevice } from '../on-call/usePushDevice';
import { pagingApi, useIdentities } from '../routing/api';

type Tab = 'account' | 'security' | 'notifications' | 'api-keys';

// ------------------------------------------------------------------ account

function AccountForm() {
  const me = useUser();
  const zones = useMemo(() => timezones(), []);
  const browserZone = useMemo(() => browserTimezone(), []);
  const [name, setName] = useState(me.name);
  const [timezone, setTimezone] = useState(me.timezone);
  const dirty = name.trim() !== me.name || timezone !== me.timezone;
  const save = useAction(() => api.updateMe({ name: name.trim(), timezone }), { invalidate: [SESSION_KEY, 'users', 'oncall'], success: 'Profile updated' });

  return (
    <SectionCard title="Account" icon={<User />} description="How you appear to your team.">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty && name.trim()) save.mutate();
        }}
      >
        <FormGrid cols={2}>
          <Field label="Name" htmlFor="me-name" error={!name.trim() ? 'Name is required' : undefined}>
            <Input id="me-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoComplete="name" />
          </Field>
          <Field label="Email" htmlFor="me-email" hint="Used to sign in. It cannot be changed.">
            <Input id="me-email" value={me.email} disabled leading={<Lock />} />
          </Field>
        </FormGrid>
        <Field
          label="Time zone"
          htmlFor="me-tz"
          hint={
            timezone === browserZone ? (
              'Schedules and shift times are shown in this zone.'
            ) : (
              <>
                Schedules and shift times are shown in this zone. This browser is in {browserZone}.{' '}
                <button type="button" className="cursor-pointer font-medium text-accent-300 hover:underline" onClick={() => setTimezone(browserZone)}>
                  Use {browserZone}
                </button>
              </>
            )
          }
        >
          <Select id="me-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
        </Field>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={!dirty || !name.trim()} loading={save.isPending}>
            Save changes
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}

function PasswordSection() {
  const me = useMe();
  if (me.data && !me.data.hasPassword) {
    return (
      <SectionCard title="Password" icon={<KeyRound />} description="You sign in with single sign-on.">
        <p className="text-sm text-zinc-400">Your identity provider manages your password and multi-factor authentication. Change them there.</p>
      </SectionCard>
    );
  }
  return <PasswordForm />;
}

function PasswordForm() {
  const me = useUser();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const errors = {
    current: current ? null : 'Enter your current password',
    next: next.length >= 8 ? null : 'At least 8 characters',
    confirm: confirm === next ? null : 'Passwords do not match',
  };
  const valid = Object.values(errors).every((e) => !e);
  const save = useAction(() => api.updateMe({ currentPassword: current, newPassword: next }), {
    success: 'Password changed',
    onSuccess: () => {
      setCurrent('');
      setNext('');
      setConfirm('');
      setShowErrors(false);
    },
  });

  return (
    <SectionCard title="Password" icon={<KeyRound />} description="Choose a long, unique password.">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setShowErrors(true);
          if (valid) save.mutate();
        }}
      >
        <input type="email" autoComplete="username" hidden readOnly value={me.email} />
        <Field label="Current password" htmlFor="pw-current" error={showErrors ? errors.current : undefined}>
          <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </Field>
        <FormGrid cols={2}>
          <Field label="New password" htmlFor="pw-new" error={showErrors ? errors.next : undefined}>
            <Input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Field label="Confirm new password" htmlFor="pw-confirm" error={showErrors ? errors.confirm : undefined}>
            <Input id="pw-confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </Field>
        </FormGrid>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!current && !next && !confirm}>
            Change password
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ contact methods

/** The dependable ways to reach a person, in the order they are offered; everything else follows. */
const CONTACT_BASICS: Record<string, { label: string; blurb: string; hint?: string }> = {
  web_push: { label: 'Push to this device', blurb: 'A notification with an Acknowledge button. No extra app.' },
  twilio_sms: { label: 'Text message', blurb: 'Reply to acknowledge or resolve.', hint: 'Reply to a page with the code shown to acknowledge or resolve.' },
  twilio_voice: { label: 'Phone call', blurb: 'We read the alert out. Press a key to acknowledge.', hint: 'Press 4 to acknowledge or 6 to resolve during the call.' },
  email: { label: 'Email', blurb: 'Good for a record, easy to sleep through.' },
};

const contactFields = (p: ProviderInfo) => p.contactFields ?? p.fields;
const methodLabel = (providers: ProviderInfo[], type: string) => CONTACT_BASICS[type]?.label ?? providerLabel(providers, type);

/** Why a method cannot deliver yet, and who can fix it. */
function NotConnected({ issue, className }: { issue: string; className?: string }) {
  const canFix = useHasPermission('settings.write');
  return (
    <span className={className}>
      {issue}.{' '}
      {canFix ? (
        <Link to="/settings" className="font-medium underline underline-offset-2">
          Connect it in Settings
        </Link>
      ) : (
        'Ask an admin to connect it.'
      )}
    </span>
  );
}

function PushDeviceModal({ onClose, onBack }: { onClose: () => void; onBack: () => void }) {
  const push = usePushDevice({ onEnabled: onClose });
  return (
    <Modal
      open
      onClose={onClose}
      icon={<ProviderIcon type="web_push" size="sm" />}
      title="Push to this device"
      description="Pages appear as notifications here, with an Acknowledge button. On a phone, install Opsvorn to the home screen first."
      footer={
        <>
          <Button variant="ghost" icon={<ArrowLeft />} onClick={onBack} className="mr-auto">
            Back
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {push.registered ? 'Done' : 'Cancel'}
          </Button>
          {push.supported && !push.registered && (
            <Button variant="primary" icon={<BellRing />} disabled={push.permission === 'denied'} loading={push.enable.isPending} onClick={() => push.enable.mutate()}>
              Enable push
            </Button>
          )}
        </>
      }
    >
      <div className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4">
        <div className="text-[13px] font-medium text-zinc-100">{deviceName()}</div>
        <p className="mt-1 text-xs text-zinc-400">{push.registered ? 'This device already receives pages.' : push.status}</p>
      </div>
    </Modal>
  );
}

function useTestContactMethod(userId: string) {
  return useAction((id: string) => api.testContactMethod(id), {
    invalidate: [['contact-methods', userId]],
    silent: true,
    onSuccess: (r) => (r.ok ? toast.success('Test notification sent') : toast.error(r.error ? `Test failed: ${r.error}` : 'Test failed')),
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Test failed'),
  });
}

function ContactMethodModal({ userId, method, providers, onClose }: { userId: string; method?: ContactMethod; providers: ProviderInfo[]; onClose: () => void }) {
  const [type, setType] = useState<string | null>(method?.type ?? null);
  const [name, setName] = useState(method?.name ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(method?.config ?? {});
  const [enabled, setEnabled] = useState(method?.enabled ?? true);
  const [statusUpdates, setStatusUpdates] = useState(method?.statusUpdates ?? false);
  const [showErrors, setShowErrors] = useState(false);
  const [filter, setFilter] = useState('');
  const provider = providers.find((p) => p.type === type);
  const test = useTestContactMethod(userId);

  const fields = provider ? contactFields(provider) : [];
  const errors = { name: name.trim() ? null : 'Name is required', config: provider ? missingRequired(fields, config) : null };
  const valid = !errors.name && !errors.config;

  const save = useAction(
    (): Promise<ContactMethod> =>
      method
        ? api.updateContactMethod(method.id, { name: name.trim(), config, enabled, statusUpdates })
        : api.createContactMethod(userId, { name: name.trim(), type: type!, config, enabled, statusUpdates }),
    {
      invalidate: [['contact-methods', userId]],
      success: method ? 'Contact method saved' : 'Contact method added',
      onSuccess: onClose,
    },
  );
  const submit = () => {
    setShowErrors(true);
    if (valid) save.mutate();
  };

  if (!method && type === 'web_push') return <PushDeviceModal onClose={onClose} onBack={() => setType(null)} />;

  if (!provider) {
    const term = filter.trim().toLowerCase();
    const matches = (p: ProviderInfo) => !term || `${p.label} ${CONTACT_BASICS[p.type]?.label ?? ''} ${p.description ?? ''}`.toLowerCase().includes(term);
    const basics = Object.keys(CONTACT_BASICS).flatMap((t) => providers.filter((p) => p.type === t && matches(p)));
    const others = providers.filter((p) => !CONTACT_BASICS[p.type] && matches(p)).sort((a, b) => a.label.localeCompare(b.label));
    const tile = (p: ProviderInfo) => {
      const label = CONTACT_BASICS[p.type]?.label ?? p.label;
      return (
        <button
          key={p.type}
          type="button"
          onClick={() => {
            setType(p.type);
            if (!name.trim()) setName(label);
            setConfig({});
            setShowErrors(false);
          }}
          className="focus-ring group flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
        >
          <ChannelIcon type={p.type} label={p.label} category={p.category} />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-zinc-100">{label}</span>
            <span className="mt-0.5 block text-[11px] leading-snug text-zinc-500">{CONTACT_BASICS[p.type]?.blurb ?? p.description ?? PROVIDER_BLURBS[p.type]}</span>
            {p.issue && <span className="mt-1 block text-[11px] leading-snug font-medium text-amber-300">{p.issue}</span>}
          </span>
          <ArrowRight className="mt-1 size-3.5 shrink-0 text-zinc-600 transition-colors group-hover:text-accent-300" />
        </button>
      );
    };
    return (
      <Modal open onClose={onClose} size="lg" icon={<BellRing />} title="Add contact method" description="Where should Opsvorn reach you when you are paged?">
        <SearchInput value={filter} onChange={setFilter} placeholder="Search…" className="mb-3" />
        {basics.length > 0 && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{basics.map(tile)}</div>}
        {others.length > 0 && (
          <>
            <h3 className={clsx('mb-2 text-xs font-medium text-zinc-400', basics.length > 0 && 'mt-5')}>Chat, push services and webhooks</h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{others.map(tile)}</div>
          </>
        )}
        {!basics.length && !others.length && <p className="py-6 text-center text-xs text-zinc-500">Nothing matches “{filter}”.</p>}
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<ChannelIcon type={provider.type} label={provider.label} category={provider.category} size="sm" />}
      title={method ? `Edit ${method.name}` : `Add ${CONTACT_BASICS[provider.type]?.label.toLowerCase() ?? provider.label}`}
      description={CONTACT_BASICS[provider.type] ? CONTACT_BASICS[provider.type]!.hint : (provider.description ?? PROVIDER_BLURBS[provider.type])}
      footer={
        <>
          {!method && (
            <Button variant="ghost" icon={<ArrowLeft />} onClick={() => setType(null)} className="mr-auto">
              Back
            </Button>
          )}
          {method && (
            <Button variant="ghost" icon={<Send />} loading={test.isPending} onClick={() => test.mutate(method.id)} className="mr-auto" title="Sends a test using the saved configuration">
              Send test
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {method ? 'Save' : 'Add contact method'}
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
        {provider.issue && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
            <TriangleAlert className="mt-px size-4 shrink-0" />
            <NotConnected issue={`${provider.issue}, so this cannot reach you yet`} />
          </div>
        )}
        <Field label="Name" required htmlFor="cm-name" error={showErrors ? errors.name : undefined}>
          <Input id="cm-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Work phone" maxLength={100} />
        </Field>
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4">
          <ProviderFields fields={fields} value={config} onChange={setConfig} editing={Boolean(method)} />
        </div>
        {showErrors && errors.config && <p className="-mt-2 text-xs text-rose-300">{errors.config}</p>}
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled contact methods are never used for pages." />
        <Toggle
          checked={statusUpdates}
          onChange={setStatusUpdates}
          label="Status updates"
          description="Also tell me when an alert I was paged about is acknowledged or resolved."
        />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

const VERIFY_VERB: Record<string, string> = { twilio_sms: 'text', twilio_voice: 'call', email: 'email' };

function VerifyModal({ method, onClose }: { method: ContactMethod; onClose: () => void }) {
  const [sent, setSent] = useState<{ sentTo: string; expiresAt: string } | null>(null);
  const [code, setCode] = useState('');
  const verb = VERIFY_VERB[method.type] ?? 'send';
  const send = useAction(() => pagingApi.sendVerification(method.id), {
    onSuccess: (r) => {
      setSent(r);
      setCode('');
    },
  });
  const verify = useAction(() => pagingApi.verify(method.id, code), {
    invalidate: [['contact-methods', method.userId], 'paging'],
    success: `${method.name} verified — Opsvorn can page it now`,
    onSuccess: onClose,
  });
  const digits = code.replace(/\D/g, '');
  return (
    <Modal
      open
      onClose={onClose}
      icon={<ShieldCheck />}
      title={`Verify ${method.name}`}
      description="Opsvorn only pages phone numbers and email addresses that have proven they reach you, so a typo can never swallow a page."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {sent ? (
            <Button variant="primary" loading={verify.isPending} disabled={digits.length !== 6} onClick={() => verify.mutate()}>
              Verify
            </Button>
          ) : (
            <Button variant="primary" icon={<Send />} loading={send.isPending} onClick={() => send.mutate()}>
              {verb === 'call' ? 'Call me with a code' : verb === 'text' ? 'Text me a code' : 'Email me a code'}
            </Button>
          )}
        </>
      }
    >
      {!sent ? (
        <p className="text-[13px] text-zinc-300">
          {verb === 'call'
            ? 'We’ll call you and read out a 6-digit code.'
            : verb === 'text'
              ? 'We’ll text you a 6-digit code.'
              : 'We’ll email you a 6-digit code.'}{' '}
          It expires after 10 minutes.
        </p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (digits.length === 6) verify.mutate();
          }}
        >
          <p className="text-[13px] text-zinc-300">
            Code sent to <span className="font-medium text-zinc-100">{sent.sentTo || method.name}</span>. It expires {formatDateTime(sent.expiresAt, { hour: 'numeric', minute: '2-digit' })}.
          </p>
          <Field label="6-digit code" htmlFor="cm-verify-code">
            <Input
              id="cm-verify-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              placeholder="123456"
              className="font-mono tracking-[0.3em]"
            />
          </Field>
          <button type="button" className="self-start text-xs text-accent-300 hover:text-accent-200 disabled:opacity-50" disabled={send.isPending} onClick={() => send.mutate()}>
            {send.isPending ? 'Sending…' : 'Send a new code'}
          </button>
          <button type="submit" hidden />
        </form>
      )}
    </Modal>
  );
}

function ContactMethods({ userId, methods, providers }: { userId: string; methods: ContactMethod[]; providers: ProviderInfo[] }) {
  const [modal, setModal] = useState<ContactMethod | 'new' | null>(null);
  const [verifying, setVerifying] = useState<ContactMethod | null>(null);
  const test = useTestContactMethod(userId);
  const contactProviders = providers.filter((p) => p.contactMethod);
  const invalidate = [['contact-methods', userId], ['notification-rules', userId]];
  const toggle = useAction((m: ContactMethod) => api.updateContactMethod(m.id, { enabled: !m.enabled }), {
    invalidate,
    success: (_d, m) => (m.enabled ? `${m.name} disabled` : `${m.name} enabled`),
  });
  const remove = useAction((m: ContactMethod) => api.deleteContactMethod(m.id), { invalidate, success: (_d, m) => `${m.name} deleted` });

  const add = (
    <Button size="sm" icon={<Plus />} onClick={() => setModal('new')}>
      Add
    </Button>
  );

  return (
    <SectionCard title="Contact methods" icon={<BellRing />} description="Ways Opsvorn can reach you." actions={methods.length > 0 && add} bodyClassName="">
      {modal && (
        <ContactMethodModal userId={userId} method={modal === 'new' ? undefined : modal} providers={contactProviders} onClose={() => setModal(null)} />
      )}
      {verifying && <VerifyModal method={verifying} onClose={() => setVerifying(null)} />}
      {!methods.length ? (
        <EmptyState
          compact
          icon={<BellRing />}
          title="No contact methods"
          description="Add email, SMS, a phone call or a push app so you can be paged."
          action={
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setModal('new')}>
              Add contact method
            </Button>
          }
        />
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {methods.map((m) => {
            const provider = providers.find((p) => p.type === m.type);
            return (
              <li key={m.id} className={clsx('flex items-center gap-3 px-4 py-3', !m.enabled && 'opacity-60')}>
                <ChannelIcon type={m.type} label={provider?.label} category={provider?.category} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-zinc-100">{m.name}</span>
                    {!m.enabled && <Badge tone="slate">Disabled</Badge>}
                    {m.issue ? (
                      <Badge tone="amber" icon={<TriangleAlert />}>
                        Can’t deliver yet
                      </Badge>
                    ) : m.verification === 'unverified' ? (
                      <Badge tone="amber" title="Opsvorn does not page this contact method until you verify it">
                        Not verified
                      </Badge>
                    ) : m.verification === 'verified' ? (
                      <Badge tone="emerald" icon={<ShieldCheck />} title="Proven to reach you">
                        Verified
                      </Badge>
                    ) : m.verifiedAt ? (
                      <Badge tone="emerald" icon={<ShieldCheck />} title={`Last test reached you ${formatDateTime(m.verifiedAt)}`}>
                        Tested
                      </Badge>
                    ) : (
                      <Badge tone="slate" title="Send a test to make sure it reaches you">
                        Not tested
                      </Badge>
                    )}
                    {m.statusUpdates && (
                      <Badge tone="sky" title="Receives acknowledge/resolve updates">
                        Status updates
                      </Badge>
                    )}
                  </div>
                  <div className="truncate text-xs text-zinc-500">
                    {methodLabel(providers, m.type)}
                    {m.type !== 'web_push' && provider && configSummary(provider, m.config) ? ` · ${configSummary(provider, m.config)}` : ''}
                  </div>
                  {m.issue && m.enabled && <NotConnected issue={m.issue} className="mt-0.5 block text-xs text-amber-300" />}
                </div>
                {m.verification === 'unverified' && !m.issue && (
                  <Button size="xs" variant="primary" icon={<ShieldCheck />} onClick={() => setVerifying(m)}>
                    Verify
                  </Button>
                )}
                <Button size="xs" variant="ghost" icon={<Send />} loading={test.isPending && test.variables === m.id} onClick={() => test.mutate(m.id)} disabled={!m.enabled}>
                  Test
                </Button>
                <Menu
                  items={[
                    { label: 'Edit', icon: <Pencil />, onClick: () => setModal(m) },
                    { label: m.enabled ? 'Disable' : 'Enable', icon: <Power />, onClick: () => toggle.mutate(m) },
                    'divider',
                    {
                      label: 'Delete',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (
                          await confirmDialog({
                            title: `Delete ${m.name}?`,
                            message: 'Notification rules that use this contact method are removed too.',
                            confirmLabel: 'Delete',
                            danger: true,
                          })
                        )
                          remove.mutate(m);
                      },
                    },
                  ]}
                  trigger={({ toggle: open }) => (
                    <IconButton label="Actions" size="sm" onClick={open}>
                      <EllipsisVertical />
                    </IconButton>
                  )}
                />
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ notification rules

const DELAY_PRESETS = [0, 1, 5, 10, 15, 30];

function delayLabel(min: number): string {
  if (min === 0) return 'Immediately';
  if (min < 60) return `After ${pluralize(min, 'minute')}`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `After ${pluralize(h, 'hour')}${m ? ` ${pluralize(m, 'minute')}` : ''}`;
}

function NotificationRules({ userId, methods, providers }: { userId: string; methods: ContactMethod[]; providers: ProviderInfo[] }) {
  const rules = useNotificationRules(userId);
  const [delay, setDelay] = useState<number | null>(0);
  const [methodId, setMethodId] = useState('');
  const key = [['notification-rules', userId]];
  const add = useAction(() => api.createNotificationRule(userId, { contactMethodId: methodId || methods[0]!.id, delayMinutes: delay ?? 0 }), {
    invalidate: key,
    success: 'Notification rule added',
    onSuccess: () => setDelay((d) => (d === 0 ? 5 : d)),
  });
  const remove = useAction((r: NotificationRule) => api.deleteNotificationRule(r.id), { invalidate: key, success: 'Notification rule removed' });

  const sorted = [...(rules.data ?? [])].sort((a, b) => a.delayMinutes - b.delayMinutes);
  const groups: Array<{ delay: number; rules: NotificationRule[] }> = [];
  for (const r of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.delay === r.delayMinutes) last.rules.push(r);
    else groups.push({ delay: r.delayMinutes, rules: [r] });
  }
  const enabledMethods = methods.filter((m) => m.enabled);
  const canReach = enabledMethods.some((m) => !m.issue && m.verification !== 'unverified');
  const byId = new Map(methods.map((m) => [m.id, m]));
  const duplicate = sorted.some((r) => r.contactMethodId === (methodId || methods[0]?.id) && r.delayMinutes === (delay ?? 0));

  return (
    <SectionCard title="Notification rules" icon={<Clock />} description="What happens when an escalation policy pages you.">
      {rules.isLoading ? (
        <LoadingState />
      ) : rules.error ? (
        <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          {!canReach && (
            <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
              <TriangleAlert className="mt-px size-4 shrink-0" />
              <span>
                {!enabledMethods.length
                  ? 'You have no enabled contact methods, so pages cannot reach you. Add one first.'
                  : enabledMethods.every((m) => m.issue)
                    ? 'None of your contact methods can deliver yet, so pages cannot reach you. Add push, a chat app or a webhook, or have the missing service connected.'
                    : 'None of your contact methods is verified, so pages cannot reach you. Verify one first.'}
              </span>
            </div>
          )}
          {!enabledMethods.length ? null : !groups.length ? (
            <div className="rounded-lg border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-400">
              No rules yet, so <span className="text-zinc-200">every enabled contact method is notified immediately</span>. Add rules to stagger them — for example a push
              notification right away and a phone call after 5 minutes.
            </div>
          ) : (
            <ol className="relative flex flex-col gap-4 pl-5 before:absolute before:top-1.5 before:bottom-1.5 before:left-[5px] before:w-px before:bg-zinc-800">
              {groups.map((g) => (
                <li key={g.delay} className="relative">
                  <span className="absolute top-1 -left-5 size-[11px] rounded-full border-2 border-zinc-950 bg-accent-400" />
                  <div className="mb-1.5 text-xs font-medium text-zinc-300">{delayLabel(g.delay)}</div>
                  <div className="flex flex-col gap-1.5">
                    {g.rules.map((r) => {
                      const m = byId.get(r.contactMethodId);
                      return (
                        <div key={r.id} className="flex items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/50 px-2.5 py-1.5">
                          {m && <ChannelIcon type={m.type} label={providerLabel(providers, m.type)} size="sm" />}
                          <div className="min-w-0 flex-1">
                            <span className="text-[13px] text-zinc-200">{m?.name ?? 'Unknown contact method'}</span>
                            {m && m.name !== methodLabel(providers, m.type) && <span className="ml-1.5 text-xs text-zinc-500">{methodLabel(providers, m.type)}</span>}
                          </div>
                          {m && !m.enabled ? (
                            <Badge tone="amber" title="Disabled contact methods are skipped">
                              Disabled
                            </Badge>
                          ) : (
                            m?.issue && (
                              <Badge tone="amber" title={`${m.issue}. Its turn goes to your next working method.`}>
                                Can’t deliver yet
                              </Badge>
                            )
                          )}
                          <IconButton label="Remove rule" size="sm" onClick={() => remove.mutate(r)}>
                            <X />
                          </IconButton>
                        </div>
                      );
                    })}
                  </div>
                </li>
              ))}
            </ol>
          )}

          {methods.length > 0 && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-3">
              <div className="mb-2 text-xs font-medium text-zinc-300">Add a rule</div>
              <div className="flex flex-wrap items-end gap-2">
                <Field label="Delay" htmlFor="nr-delay" className="w-36">
                  <NumberInput id="nr-delay" value={delay} onChange={setDelay} min={0} max={1440} suffix="min" />
                </Field>
                <Field label="Notify via" htmlFor="nr-method" className="min-w-48 flex-1">
                  <Select
                    id="nr-method"
                    value={methodId || methods[0]!.id}
                    onChange={(e) => setMethodId(e.target.value)}
                    options={methods.map((m) => ({ value: m.id, label: `${m.name}${m.name === methodLabel(providers, m.type) ? '' : ` · ${methodLabel(providers, m.type)}`}${m.enabled ? '' : ' (disabled)'}` }))}
                  />
                </Field>
                <Button
                  icon={<Plus />}
                  loading={add.isPending}
                  disabled={delay === null || delay < 0 || delay > 1440 || duplicate}
                  title={duplicate ? 'This rule already exists' : undefined}
                  onClick={() => add.mutate()}
                >
                  Add rule
                </Button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                {DELAY_PRESETS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDelay(d)}
                    className={clsx(
                      'focus-ring rounded-md border px-2 py-0.5 text-[11px] transition-colors',
                      delay === d ? 'border-accent-500/50 bg-accent-500/15 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                    )}
                  >
                    {d === 0 ? 'Immediately' : `${d} min`}
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="text-xs text-zinc-500">Notifications that have not been sent yet are cancelled as soon as the alert is acknowledged or resolved.</p>
        </div>
      )}
    </SectionCard>
  );
}

const SLACK_MEMBER = /^[UW][A-Z0-9]{2,20}$/;

function SlackIdentity({ userId }: { userId: string }) {
  const q = useIdentities(userId);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = q.data?.slack ?? '';
  const value = draft ?? saved;
  const clean = value.trim().toUpperCase();
  const invalid = clean !== '' && !SLACK_MEMBER.test(clean);
  const save = useAction((slack: string | null) => pagingApi.saveIdentities(userId, { slack }), {
    invalidate: [['paging', 'identities', userId]],
    success: (r) => (r.slack ? 'Slack account linked' : 'Slack account unlinked'),
    onSuccess: () => setDraft(null),
  });
  return (
    <SectionCard
      title="Slack"
      icon={<Hash />}
      description="Acknowledge, resolve and escalate straight from Slack alert messages."
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!invalid && clean !== saved) save.mutate(clean || null);
        }}
      >
        <Field
          label="Slack member ID"
          htmlFor="me-slack-id"
          error={invalid ? 'A member ID looks like U012AB3CD' : undefined}
          hint="In Slack: your profile → ⋯ → Copy member ID. Usually linked automatically when your Slack email matches your Opsvorn email."
        >
          <div className="flex gap-2">
            <Input id="me-slack-id" value={value} onChange={(e) => setDraft(e.target.value)} placeholder="U012AB3CD" className="font-mono" maxLength={32} disabled={q.isLoading} />
            <Button type="submit" disabled={invalid || clean === saved} loading={save.isPending && save.variables !== null}>
              Save
            </Button>
          </div>
        </Field>
        {saved && (
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <Badge tone="emerald">Linked</Badge>
            <span className="font-mono">{saved}</span>
            <button type="button" className="ml-auto text-zinc-500 hover:text-rose-300" onClick={() => save.mutate(null)}>
              Unlink
            </button>
          </div>
        )}
      </form>
    </SectionCard>
  );
}

function NotificationsTab() {
  const me = useUser();
  const methods = useContactMethods(me.id);
  const providers = useProviders();
  if (methods.isLoading || providers.isLoading) return <LoadingState />;
  if (methods.error || providers.error)
    return (
      <ErrorState
        error={methods.error ?? providers.error}
        onRetry={() => {
          void methods.refetch();
          void providers.refetch();
        }}
      />
    );
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <ContactMethods userId={me.id} methods={methods.data ?? []} providers={providers.data ?? []} />
      <NotificationRules userId={me.id} methods={methods.data ?? []} providers={providers.data ?? []} />
      <SlackIdentity userId={me.id} />
    </div>
  );
}

// ------------------------------------------------------------------ API keys

function ApiKeyTokenModal({ apiKey, token, onClose }: { apiKey: Pick<ApiKey, 'name' | 'role'>; token: string; onClose: () => void }) {
  const origin = window.location.origin;
  return (
    <Modal
      open
      onClose={onClose}
      dismissable={false}
      size="lg"
      icon={<KeyRound />}
      title={`API key “${apiKey.name}” created`}
      description={`It has ${apiKey.role} permissions and acts on your behalf.`}
      footer={
        <Button variant="primary" onClick={onClose}>
          I’ve saved the key
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          <span>This key is shown only once. Store it in a secret manager; if you lose it, revoke it and create a new one.</span>
        </div>
        <Field label="API key">
          <CopyField value={token} />
        </Field>
        <CodeBlock label="Example: list monitors" code={`curl -H "Authorization: Bearer ${token}" \\\n  ${origin}/api/v1/monitors`} />
        <CodeBlock label="Example: export monitors as YAML" code={`curl -H "Authorization: Bearer ${token}" \\\n  ${origin}/api/v1/monitors/export > monitors.yaml`} />
      </div>
    </Modal>
  );
}

function CreateApiKeyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (key: ApiKey, token: string) => void }) {
  const me = useUser();
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>(me.role === 'viewer' ? 'viewer' : 'responder');
  const [showErrors, setShowErrors] = useState(false);
  const create = useAction(() => api.createApiKey({ name: name.trim(), role }), {
    invalidate: ['api-keys'],
    onSuccess: (r) => onCreated(r.apiKey, r.token),
  });
  const submit = () => {
    setShowErrors(true);
    if (name.trim()) create.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<KeyRound />}
      title="Create API key"
      description="For scripts, CI pipelines and Terraform-style automation."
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
        <Field label="Name" required htmlFor="key-name" error={showErrors && !name.trim() ? 'Name is required' : undefined} hint="Describe where the key is used.">
          <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="GitHub Actions deploy" maxLength={100} autoFocus />
        </Field>
        <Field label="Permissions" hint="Keys can never have more access than you do.">
          <RolePicker value={role} onChange={setRole} maxRole={me.role} />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ApiKeysTab() {
  const me = useUser();
  const isAdmin = useCan('admin');
  const keys = useApiKeys();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ key: ApiKey; token: string } | null>(null);
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const revoke = useAction((k: ApiKey) => api.deleteApiKey(k.id), { invalidate: ['api-keys'], success: (_d, k) => `${k.name} revoked` });

  const all = keys.data ?? [];
  const others = all.filter((k) => k.userId !== me.id).length;
  const list = scope === 'all' ? all : all.filter((k) => k.userId === me.id);
  const createButton = (
    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
      Create API key
    </Button>
  );

  return (
    <SectionCard
      title="API keys"
      icon={<KeyRound />}
      description={
        <>
          Authenticate API requests with <code className="font-mono text-zinc-400">Authorization: Bearer vgl_…</code>
        </>
      }
      actions={
        <>
          {isAdmin && others > 0 && (
            <Select
              aria-label="Key owner"
              value={scope}
              onChange={(e) => setScope(e.target.value as 'mine' | 'all')}
              options={[
                { value: 'mine', label: 'My keys' },
                { value: 'all', label: `All keys (${all.length})` },
              ]}
              className="w-36"
            />
          )}
          {list.length > 0 && createButton}
        </>
      }
      bodyClassName=""
    >
      {creating && (
        <CreateApiKeyModal
          onClose={() => setCreating(false)}
          onCreated={(key, token) => {
            setCreating(false);
            setCreated({ key, token });
          }}
        />
      )}
      {created && <ApiKeyTokenModal apiKey={created.key} token={created.token} onClose={() => setCreated(null)} />}
      {keys.isLoading ? (
        <LoadingState />
      ) : keys.error ? (
        <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />
      ) : !list.length ? (
        <EmptyState compact icon={<KeyRound />} title="No API keys" description="Create a key to manage Opsvorn from scripts or CI." action={createButton} />
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH>Key</TH>
            <TH>Permissions</TH>
            {scope === 'all' && <TH>Owner</TH>}
            <TH className="hidden md:table-cell">Last used</TH>
            <TH className="hidden md:table-cell">Created</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {list.map((k) => (
              <TR key={k.id}>
                <TD className="font-medium text-zinc-100">{k.name}</TD>
                <TD>
                  <code className="font-mono text-xs text-zinc-400">{k.prefix}…</code>
                </TD>
                <TD>
                  <RoleBadge role={k.role} />
                </TD>
                {scope === 'all' && (
                  <TD>
                    <span className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
                      <Avatar name={k.userName ?? '?'} size="xs" />
                      {k.userId === me.id ? 'You' : (k.userName ?? 'Unknown')}
                    </span>
                  </TD>
                )}
                <TD className="hidden text-xs text-zinc-400 md:table-cell">
                  <RelativeTime value={k.lastUsedAt} fallback="Never" />
                </TD>
                <TD className="hidden text-xs text-zinc-500 md:table-cell" title={formatDateTime(k.createdAt)}>
                  <RelativeTime value={k.createdAt} />
                </TD>
                <TD>
                  <IconButton
                    label="Revoke"
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      if (
                        await confirmDialog({
                          title: `Revoke ${k.name}?`,
                          message: 'Anything using this key will immediately get 401 errors. This cannot be undone.',
                          confirmLabel: 'Revoke key',
                          danger: true,
                        })
                      )
                        revoke.mutate(k);
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ page

export default function Profile() {
  useDocumentTitle('Profile');
  const me = useUser();
  const onCall = useOnCall();
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: Tab = raw === 'security' || raw === 'notifications' || raw === 'api-keys' ? raw : 'account';
  const shifts = (onCall.data ?? []).filter((e) => e.users.some((u) => u.id === me.id));

  return (
    <>
      <PageHeader title="Profile" description="Your account, how you get paged, and API access." />
      <Card className="mb-5 flex flex-wrap items-center gap-4 p-4">
        <Avatar name={me.name} size="lg" />
        <div className="min-w-48 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-semibold text-zinc-50">{me.name}</h2>
            <RoleBadge role={me.role} />
          </div>
          <div className="mt-0.5 truncate text-xs text-zinc-500">
            {me.email} · {me.timezone}
          </div>
        </div>
        {shifts.length > 0 ? (
          <div className="w-full rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 sm:w-auto">
            <div className="flex items-center gap-1.5 font-medium">
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
              </span>
              On call now
            </div>
            <div className="mt-0.5 text-emerald-300/80">
              {shifts.map((s) => s.scheduleName).join(', ')}
              {shifts[0]?.until && ` · until ${formatWhen(shifts[0].until, me.timezone)} ${zoneLabel(me.timezone, shifts[0].until)}`}
            </div>
          </div>
        ) : (
          onCall.data && <div className="text-xs text-zinc-500">Not on call right now</div>
        )}
      </Card>

      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={(t) => setParams(t === 'account' ? {} : { tab: t }, { replace: true })}
        tabs={[
          { value: 'account', label: 'Account', icon: <User /> },
          { value: 'security', label: 'Security', icon: <SecurityTabIcon /> },
          { value: 'notifications', label: 'Notifications', icon: <BellRing /> },
          { value: 'api-keys', label: 'API keys', icon: <KeyRound /> },
        ]}
      />

      {tab === 'account' && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <AccountForm />
          <PasswordSection />
        </div>
      )}
      {tab === 'security' && <SecurityTab />}
      {tab === 'notifications' && <NotificationsTab />}
      {tab === 'api-keys' && <ApiKeysTab />}
    </>
  );
}
