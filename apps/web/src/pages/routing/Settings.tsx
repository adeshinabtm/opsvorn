import { HeartPulse, Inbox, KeyRound, Lock, MessageSquare, Phone, RefreshCw, Save } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { PagingSettingsView } from '@shared/paging';
import { CopyField, EmptyState, QueryState, SectionCard } from '../../components/data';
import { Field, Input, MultiSelect, Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useChannels, useDocumentTitle, usePolicies } from '../../lib/hooks';
import { pagingApi, usePagingSettings, type PagingSettingsInput } from './api';

type SecretKey = 'slackSigningSecret' | 'slackBotToken' | 'mailgunSigningKey';

export default function Settings() {
  useDocumentTitle('Paging settings');
  const canEdit = useCan('admin');
  const settings = usePagingSettings(canEdit);
  if (!canEdit)
    return (
      <Card className="p-8">
        <EmptyState icon={<Lock />} title="Admins only" description="Paging settings hold provider secrets, so only admins can see or change them." />
      </Card>
    );
  return <QueryState query={settings}>{(s) => <SettingsForm key={JSON.stringify(s)} settings={s} />}</QueryState>;
}

function UrlRow({ label, value, hint }: { label: string; value: string; hint?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="w-44 shrink-0 text-xs text-zinc-400">{label}</span>
        <CopyField value={value} className="min-w-0 flex-1" />
      </div>
      {hint && <p className="pl-46 text-[11px] text-zinc-500">{hint}</p>}
    </div>
  );
}

function SecretInput({ id, set, value, onChange, placeholder }: { id: string; set: boolean; value: string | undefined; onChange: (v: string | undefined) => void; placeholder: string }) {
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        type="password"
        mono
        autoComplete="off"
        className="flex-1"
        value={value ?? ''}
        placeholder={set ? 'Saved; type to replace' : placeholder}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
      />
      {set && value === undefined && (
        <Button size="sm" variant="ghost" onClick={() => onChange('')}>
          Remove
        </Button>
      )}
      {value === '' && <span className="text-[11px] text-amber-300">will be removed</span>}
    </div>
  );
}

function SettingsForm({ settings: s }: { settings: PagingSettingsView }) {
  const channels = useChannels();
  const policies = usePolicies();
  const [domain, setDomain] = useState(s.inboundDomain);
  const [secrets, setSecrets] = useState<Partial<Record<SecretKey, string>>>({});
  const [healthChannelIds, setHealthChannelIds] = useState(s.healthChannelIds);
  const [healthPolicyId, setHealthPolicyId] = useState(s.healthPolicyId ?? '');

  const patch = useMemo(() => {
    const p: PagingSettingsInput = {};
    if (domain.trim() !== s.inboundDomain) p.inboundDomain = domain.trim();
    for (const [k, v] of Object.entries(secrets) as Array<[SecretKey, string | undefined]>) if (v !== undefined) p[k] = v;
    if (JSON.stringify(healthChannelIds) !== JSON.stringify(s.healthChannelIds)) p.healthChannelIds = healthChannelIds;
    if ((healthPolicyId || null) !== s.healthPolicyId) p.healthPolicyId = healthPolicyId || null;
    return p;
  }, [domain, secrets, healthChannelIds, healthPolicyId, s]);
  const dirty = Object.keys(patch).length > 0;

  const save = useAction(() => pagingApi.saveSettings(patch), { invalidate: [['paging']], success: 'Paging settings saved' });
  const rotate = useAction(() => pagingApi.saveSettings({ rotateInboundToken: true }), {
    invalidate: [['paging']],
    success: 'Inbound token rotated: update the webhook URL in your mail provider',
  });
  const setSecret = (k: SecretKey) => (v: string | undefined) => setSecrets((x) => ({ ...x, [k]: v }));
  const mailDomain = domain.trim() || s.inboundDomain;

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      <SectionCard
        icon={<Inbox />}
        title="Inbound email"
        description="Lets monitoring tools that can only send email open alerts. Each email source gets its own address."
        actions={
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw />}
            loading={rotate.isPending}
            onClick={async () => {
              if (
                await confirmDialog({
                  title: 'Rotate the inbound token?',
                  message: 'The shared mail webhook URL changes; mail forwarded to the old URL is rejected until your mail provider is updated.',
                  confirmLabel: 'Rotate',
                  danger: true,
                })
              )
                rotate.mutate();
            }}
          >
            Rotate token
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <Field label="Inbound domain" htmlFor="ps-domain" hint="A (sub)domain whose MX records point at your mail provider, e.g. alerts.example.com.">
            <Input id="ps-domain" mono value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="alerts.example.com" className="max-w-sm" />
          </Field>
          <UrlRow
            label="Mail webhook (all addresses)"
            value={s.urls.inboundWebhook}
            hint={
              <>
                In Mailgun create a route matching <code className="font-mono text-zinc-400">{mailDomain ? `.*@${mailDomain}` : '.*@<your domain>'}</code> that forwards to this URL.
                SendGrid Inbound Parse and Postmark work the same way.
              </>
            }
          />
          <Field label="Mailgun webhook signing key" htmlFor="ps-mailgun" hint="Optional: when set, this webhook only accepts posts with a valid Mailgun signature. Use Mailgun routes only.">
            <SecretInput id="ps-mailgun" set={Boolean(s.mailgunSigningKey)} value={secrets.mailgunSigningKey} onChange={setSecret('mailgunSigningKey')} placeholder="key-…" />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        icon={<MessageSquare />}
        title="Slack"
        description="Acknowledge, resolve and escalate from Slack messages. People link their Slack member ID on their profile so actions are attributed to them."
      >
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Signing secret" htmlFor="ps-slack-secret" hint="Slack app → Basic Information → App Credentials.">
              <SecretInput id="ps-slack-secret" set={Boolean(s.slackSigningSecret)} value={secrets.slackSigningSecret} onChange={setSecret('slackSigningSecret')} placeholder="8f2c…" />
            </Field>
            <Field label="Bot token" htmlFor="ps-slack-bot" hint="Optional: matches Slack members to Opsvorn users by email (users:read.email), so most people never link their ID by hand.">
              <SecretInput id="ps-slack-bot" set={Boolean(s.slackBotToken)} value={secrets.slackBotToken} onChange={setSecret('slackBotToken')} placeholder="xoxb-…" />
            </Field>
          </div>
          <UrlRow label="Interactivity request URL" value={s.urls.slackInteractions} hint="Slack app → Interactivity & Shortcuts." />
          <p className="text-[11px] text-zinc-500">
            Post alerts to Slack by adding a Slack channel under{' '}
            <Link to="/channels" className="text-accent-300 hover:text-accent-200">
              Channels
            </Link>{' '}
            and using it in an escalation policy.
          </p>
        </div>
      </SectionCard>

      <SectionCard icon={<Phone />} title="Twilio" description="SMS and voice pages, reply codes, delivery receipts and hotlines.">
        <div className="flex flex-col gap-3">
          <p className="text-xs text-zinc-400">
            Account SID, auth token and sender number live in{' '}
            <Link to="/settings" className="text-accent-300 hover:text-accent-200">
              Settings → Twilio
            </Link>
            . Point your Twilio number at these webhooks (HTTP POST):
          </p>
          <UrlRow label="A message comes in" value={s.urls.twilioSms} hint='Lets people reply "1a" to acknowledge, "1c" to close or "1e" to escalate (aa / cc for everything open).' />
          <UrlRow label="A call comes in (hotlines)" value={s.urls.twilioHotline} />
          <UrlRow label="Status callback" value={s.urls.twilioStatus} hint="Sent with every message and call automatically; failed deliveries fall back to the person’s next contact method." />
        </div>
      </SectionCard>

      <SectionCard
        icon={<HeartPulse />}
        title="Paging health alerts"
        description="When a canary keeps failing, Opsvorn opens an alert on the “Paging health” service. Send it somewhere that does not depend on the path being tested."
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Also post to channels" hint="Posted directly, without waiting for the escalation policy.">
            <MultiSelect
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
              value={healthChannelIds}
              onChange={setHealthChannelIds}
              placeholder="Pick channels"
              emptyText="No channels yet"
            />
          </Field>
          <Field label="Escalation policy" htmlFor="ps-policy" hint="Used by the Paging health service.">
            <Select
              id="ps-policy"
              value={healthPolicyId}
              onChange={(e) => setHealthPolicyId(e.target.value)}
              placeholder="None: post to channels only"
              options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
            />
          </Field>
        </div>
      </SectionCard>

      <div data-bottom-bar className="sticky bottom-0 z-10 -mx-1 flex items-center justify-end gap-3 border-t border-zinc-800/70 bg-zinc-950/85 px-1 py-3 backdrop-blur">
        {dirty ? <span className="mr-auto flex items-center gap-1.5 text-xs text-amber-300">
          <KeyRound className="size-3.5" /> Unsaved changes
        </span> : <span className="mr-auto text-xs text-zinc-500">Saved secrets are never shown again.</span>}
        <Button
          variant="ghost"
          disabled={!dirty}
          onClick={() => {
            setDomain(s.inboundDomain);
            setSecrets({});
            setHealthChannelIds(s.healthChannelIds);
            setHealthPolicyId(s.healthPolicyId ?? '');
          }}
        >
          Discard
        </Button>
        <Button variant="primary" icon={<Save />} disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
          Save changes
        </Button>
      </div>
    </div>
  );
}
