// General settings: organization, email and SMS delivery, and live system status.
import { ArrowRight, BellRing, Building2, Cpu, Mail, MessageSquare, Send } from 'lucide-react';
import { Link } from 'react-router';
import { useState } from 'react';
import { api } from '../../lib/api';
import { SESSION_KEY, useHosted, useUser } from '../../lib/auth';
import { formatDuration, formatNumber, pluralize } from '../../lib/format';
import { useAction, useSettings, useSystem } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { Settings as SettingsData } from '../../lib/types';
import { CopyField, DescriptionList, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Toggle } from '../../components/form';
import { confirmDialog } from '../../lib/confirm';
import { Badge, Button } from '../../components/ui';

export const MASK = '••••••••';

/** After saving, the server returns secrets masked; mirror that locally so the form is no longer dirty. */
const masked = (v: string | undefined) => (v ? MASK : '');

export function SaveBar({ dirty, saving, onReset }: { dirty: boolean; saving: boolean; onReset: () => void }) {
  return (
    <div className="flex items-center justify-end gap-2">
      {dirty && (
        <Button variant="ghost" onClick={onReset}>
          Discard
        </Button>
      )}
      <Button type="submit" variant="primary" disabled={!dirty} loading={saving}>
        Save
      </Button>
    </div>
  );
}

export function secretInputProps(value: string) {
  return {
    type: 'password' as const,
    autoComplete: 'new-password',
    mono: true,
    onFocus: (e: React.FocusEvent<HTMLInputElement>) => {
      if (value === MASK) e.target.select();
    },
  };
}

function GeneralSection({ settings }: { settings: SettingsData }) {
  const initial = settings.general.orgName ?? '';
  const [orgName, setOrgName] = useState(initial);
  const save = useAction(() => api.saveSettings({ general: { orgName: orgName.trim() } }), {
    invalidate: ['settings', SESSION_KEY],
    success: 'Organization updated',
  });
  return (
    <SectionCard title="General" icon={<Building2 />}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label="Organization name" htmlFor="org-name" hint="Shown in the sidebar and on notifications.">
          <Input id="org-name" value={orgName} onChange={(e) => setOrgName(e.target.value)} maxLength={100} placeholder="Acme Inc." />
        </Field>
        <Field label={settings.organization ? 'Organization address' : 'Base URL'} hint={settings.organization ? 'Your team signs in here. Renaming the organization does not change its address.' : <>Links in notifications point here. Set it with the <code className="font-mono">OPSVORN_BASE_URL</code> environment variable.</>}>
          <CopyField value={settings.baseUrl} />
        </Field>
        {settings.baseUrl.replace(/\/$/, '') !== window.location.origin && (
          <p className="-mt-2 text-xs text-amber-300">
            You are browsing from {window.location.origin}, which differs from the base URL. Links in notifications may not work for your team.
          </p>
        )}
        <SaveBar dirty={orgName.trim() !== initial} saving={save.isPending} onReset={() => setOrgName(initial)} />
      </form>
    </SectionCard>
  );
}

function SmtpSection({ settings }: { settings: SettingsData }) {
  const me = useUser();
  const initial = {
    host: settings.smtp.host ?? '',
    port: settings.smtp.port ?? 587,
    secure: settings.smtp.secure ?? false,
    user: settings.smtp.user ?? '',
    pass: settings.smtp.pass ?? '',
    from: settings.smtp.from ?? '',
  };
  const builtIn = settings.email.builtIn;
  const [form, setForm] = useState(initial);
  const [own, setOwn] = useState(!builtIn?.active);
  const [to, setTo] = useState(me.email);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const ready = settings.email.ready;

  const save = useAction(
    () =>
      api.saveSettings({
        smtp: { host: form.host.trim(), port: form.port, secure: form.secure, user: form.user.trim(), pass: form.pass, from: form.from.trim() },
      }),
    { invalidate: ['settings', SESSION_KEY], success: 'Email settings saved', onSuccess: () => setForm((f) => ({ ...f, pass: masked(f.pass) })) },
  );
  const useBuiltIn = useAction(() => api.saveSettings({ smtp: { host: '', user: '', pass: '', from: '' } }), {
    invalidate: ['settings', SESSION_KEY],
    success: 'Opsvorn sends your email again',
    onSuccess: () => {
      setForm({ host: '', port: 587, secure: false, user: '', pass: '', from: '' });
      setOwn(false);
    },
  });
  const test = useAction(() => api.testEmail(to.trim()), {
    invalidate: ['settings'],
    silent: true,
    onSuccess: (r) => (r.ok ? toast.success(`Test email sent to ${to.trim()}`) : toast.error(r.error ? `Test failed: ${r.error}` : 'Test failed')),
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Test failed'),
  });

  return (
    <SectionCard
      title="Email"
      icon={<Mail />}
      description={
        builtIn?.active
          ? 'Opsvorn sends your alerts, invitations, reports and status page updates. There is nothing to set up.'
          : 'Sends alerts, invitations, reports and status page updates through your mail server.'
      }
      actions={<Badge tone={ready ? 'emerald' : 'slate'}>{ready ? (builtIn?.active ? 'Ready' : 'Configured') : 'Not configured'}</Badge>}
    >
      {builtIn?.active && !own && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-zinc-300">
            <span className="tabular-nums">
              {formatNumber(builtIn.sent)} of {formatNumber(builtIn.limit)}
            </span>{' '}
            emails sent today
            <span className="mt-0.5 block text-xs text-zinc-500">Alerts to people on call are always sent and don’t count.</span>
          </p>
          <Button size="sm" onClick={() => setOwn(true)}>
            Use your own mail server
          </Button>
        </div>
      )}
      {own && (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <FormGrid cols={2}>
            <Field label="SMTP host" htmlFor="smtp-host">
              <Input id="smtp-host" mono value={form.host} onChange={(e) => set('host', e.target.value)} placeholder="smtp.example.com" />
            </Field>
            <Field label="Port" htmlFor="smtp-port">
              <NumberInput id="smtp-port" value={form.port} onChange={(n) => set('port', n ?? 587)} min={1} max={65535} />
            </Field>
            <Field label="Username" htmlFor="smtp-user">
              <Input id="smtp-user" value={form.user} onChange={(e) => set('user', e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Password" htmlFor="smtp-pass" hint={form.pass === MASK ? 'Stored securely. Leave unchanged to keep it.' : undefined}>
              <Input id="smtp-pass" value={form.pass} onChange={(e) => set('pass', e.target.value)} {...secretInputProps(form.pass)} />
            </Field>
          </FormGrid>
          <Field label="From address" htmlFor="smtp-from" hint="Defaults to the username.">
            <Input id="smtp-from" value={form.from} onChange={(e) => set('from', e.target.value)} placeholder="Opsvorn <alerts@example.com>" />
          </Field>
          <Toggle
            checked={form.secure}
            onChange={(b) => setForm((f) => ({ ...f, secure: b, port: b && f.port === 587 ? 465 : !b && f.port === 465 ? 587 : f.port }))}
            label="Use implicit TLS"
            description="Usually on for port 465. Leave off for port 587, which upgrades with STARTTLS."
          />
          {builtIn && (
            <button
              type="button"
              className="self-start text-[13px] text-accent-300 hover:text-accent-200"
              onClick={async () => {
                if (builtIn.active) {
                  setForm(initial);
                  setOwn(false);
                } else if (await confirmDialog({ title: 'Let Opsvorn send your email?', message: 'The settings of your own mail server are removed.', confirmLabel: 'Switch' })) {
                  useBuiltIn.mutate();
                }
              }}
            >
              {builtIn.active ? 'Keep using Opsvorn’s mail service' : 'Switch back to Opsvorn’s mail service'}
            </button>
          )}
          <SaveBar dirty={dirty} saving={save.isPending} onReset={() => setForm(initial)} />
        </form>
      )}
      <div className="mt-4 border-t border-zinc-800/70 pt-4">
        <div className="mb-2 text-xs font-medium text-zinc-300">Send a test email</div>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            test.mutate();
          }}
        >
          <Input type="email" aria-label="Recipient" value={to} onChange={(e) => setTo(e.target.value)} className="min-w-56 flex-1" placeholder="you@example.com" />
          <Button
            type="submit"
            icon={<Send />}
            loading={test.isPending}
            disabled={dirty || !ready || !/^\S+@\S+\.\S+$/.test(to.trim())}
            title={dirty ? 'Save your changes first' : !ready ? 'Enter an SMTP host first' : undefined}
          >
            Send test
          </Button>
        </form>
        {own && <p className="mt-1.5 text-xs text-zinc-500">{dirty ? 'Save your changes first. The test uses the saved settings.' : 'Uses the saved settings.'}</p>}
      </div>
    </SectionCard>
  );
}

function TwilioSection({ settings }: { settings: SettingsData }) {
  const hosted = useHosted();
  const initial = {
    accountSid: settings.twilio.accountSid ?? '',
    authToken: settings.twilio.authToken ?? '',
    fromNumber: settings.twilio.fromNumber ?? '',
  };
  const [form, setForm] = useState(initial);
  const set = <K extends keyof typeof form>(k: K, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const configured = Boolean(settings.twilio.accountSid && settings.twilio.authToken && settings.twilio.fromNumber);
  const fromError = form.fromNumber && !/^\+[1-9]\d{6,14}$/.test(form.fromNumber.trim()) ? 'Use E.164 format, e.g. +15551234567' : null;

  const save = useAction(
    () => api.saveSettings({ twilio: { accountSid: form.accountSid.trim(), authToken: form.authToken, fromNumber: form.fromNumber.trim() } }),
    { invalidate: ['settings'], success: 'Twilio settings saved', onSuccess: () => setForm((f) => ({ ...f, authToken: masked(f.authToken) })) },
  );

  return (
    <SectionCard
      title="SMS & voice (Twilio)"
      icon={<MessageSquare />}
      description="Lets responders get paged by text message and phone call, and reply to acknowledge."
      actions={configured ? <Badge tone="emerald">Configured</Badge> : <Badge tone="slate">Not configured</Badge>}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!fromError) save.mutate();
        }}
      >
        <FormGrid cols={2}>
          <Field label="Account SID" htmlFor="tw-sid">
            <Input id="tw-sid" mono value={form.accountSid} onChange={(e) => set('accountSid', e.target.value)} placeholder="AC…" autoComplete="off" />
          </Field>
          <Field label="Auth token" htmlFor="tw-token" hint={form.authToken === MASK ? 'Stored securely. Leave unchanged to keep it.' : undefined}>
            <Input id="tw-token" value={form.authToken} onChange={(e) => set('authToken', e.target.value)} {...secretInputProps(form.authToken)} />
          </Field>
        </FormGrid>
        <Field label="From number" htmlFor="tw-from" error={fromError} hint="A Twilio number that can send SMS and make calls.">
          <Input id="tw-from" mono value={form.fromNumber} onChange={(e) => set('fromNumber', e.target.value)} placeholder="+15551234567" />
        </Field>
        <SaveBar dirty={dirty} saving={save.isPending} onReset={() => setForm(initial)} />
      </form>
      <div className="mt-4 flex flex-col gap-3 border-t border-zinc-800/70 pt-4">
        <Field label="SMS reply webhook" hint={<>In the Twilio console, set your number’s “A message comes in” webhook to this URL (HTTP POST) so people can reply e.g. “12a” to acknowledge.</>}>
          <CopyField value={settings.twilioWebhooks.sms} />
        </Field>
        <Field label="Voice webhook" hint="Used automatically for keypad responses during calls (press 4 to acknowledge, 6 to resolve). No setup needed.">
          <CopyField value={settings.twilioWebhooks.voice} />
        </Field>
        <p className="text-xs text-zinc-500">Twilio signs every webhook; Opsvorn verifies the signature with your auth token.{hosted ? '' : ' Your base URL must be reachable from the internet.'}</p>
      </div>
    </SectionCard>
  );
}

export function SystemPanel() {
  const hosted = useHosted();
  const system = useSystem();
  const s = system.data;
  const counters: Array<[string, number]> = s
    ? [
        ['Monitors', s.counts.monitors],
        ['Users', s.counts.users],
        ['Services', s.counts.services],
        ['Check results', s.counts.checkResults],
        ['Checks running', s.scheduler.running],
        ['Checks waiting', s.scheduler.waiting],
      ]
    : [];
  if (s && !hosted)
    counters.push(
      ['Browsers open', s.scheduler.browsersRunning],
      ['Pending notifications', s.counts.pendingNotifications],
      ['Runner jobs queued', s.runnerQueue.queued],
      ['Runner jobs leased', s.runnerQueue.leased],
    );
  return (
    <SectionCard title={hosted ? 'Workspace' : 'System'} icon={<Cpu />} description={hosted ? 'What Opsvorn is running for your team right now.' : 'Live status of this Opsvorn server.'}>
      {system.isLoading ? (
        <LoadingState />
      ) : system.error || !s ? (
        <ErrorState error={system.error} onRetry={() => void system.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-1.5">
            {hosted ? (
              <Badge tone={s.engineRunning ? 'emerald' : 'rose'}>{s.engineRunning ? 'Monitoring is running' : 'Monitoring is interrupted'}</Badge>
            ) : (
              <>
                <Badge tone={s.engineRunning ? 'emerald' : 'rose'}>{s.engineRunning ? 'Engine running' : 'Engine stopped'}</Badge>
                <Badge tone={s.leader ? 'accent' : 'slate'} title="Only the leader schedules checks and sends notifications">
                  {s.leader ? 'Leader' : 'Follower'}
                </Badge>
                <Badge tone="neutral">{s.db}</Badge>
              </>
            )}
          </div>
          <DescriptionList
            items={
              hosted
                ? [
                    ['Version', <span className="font-mono text-xs">{s.version}</span>],
                    ['Check history', `Kept for ${pluralize(s.retentionDays, 'day')}`],
                  ]
                : [
                    ['Version', <span className="font-mono text-xs">{s.version}</span>],
                    ['Node.js', <span className="font-mono text-xs">{s.node}</span>],
                    [
                      'Up since',
                      <span>
                        <RelativeTime value={s.startedAt} />{' '}
                        <span className="text-zinc-500">({formatDuration(Math.max(0, (Date.now() - new Date(s.startedAt).getTime()) / 1000))})</span>
                      </span>,
                    ],
                    ['Location', `${s.location.name} (${s.location.id})`],
                    ['Retention', `${pluralize(s.retentionDays, 'day')} of check results`],
                    ['Memory', `${formatNumber(s.memory.rssMb)} MB RSS`],
                  ]
            }
          />
          <div className="grid grid-cols-2 gap-2">
            {counters.map(([label, value]) => (
              <div key={label} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                <div className="text-[11px] text-zinc-500">{label}</div>
                <div className="tabular text-sm font-medium text-zinc-100">{formatNumber(value)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </SectionCard>
  );
}

function ChannelsLink() {
  return (
    <Link
      to="/channels"
      className="focus-ring group flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
    >
      <span className="flex size-8 items-center justify-center rounded-lg bg-accent-500/15 text-accent-300 ring-1 ring-accent-500/30">
        <BellRing className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-zinc-100">Notification channels</span>
        <span className="block text-xs text-zinc-500">Slack, Microsoft Teams, webhooks, email lists and other places alerts are sent are managed under Channels.</span>
      </span>
      <ArrowRight className="size-4 text-zinc-500 transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

export function GeneralTab() {
  const settings = useSettings();
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-4">
        {settings.isLoading ? (
          <LoadingState />
        ) : settings.error || !settings.data ? (
          <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
        ) : (
          <>
            <GeneralSection settings={settings.data} />
            <ChannelsLink />
            <SmtpSection settings={settings.data} />
            <TwilioSection settings={settings.data} />
          </>
        )}
      </div>
      <div className="xl:sticky xl:top-4 xl:self-start">
        <SystemPanel />
      </div>
    </div>
  );
}
