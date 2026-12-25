import { clsx } from 'clsx';
import {
  Bell,
  BellRing,
  Hash,
  Mail,
  MessageCircle,
  MessageSquare,
  Phone,
  PlugZap,
  Send,
  Siren,
  Smartphone,
  Users,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import type { ProviderField, ProviderInfo } from '../lib/types';
import { Field, Input, NumberInput, Select, Textarea, Toggle } from './form';

const PROVIDER_ICONS: Record<string, { icon: LucideIcon; color: string }> = {
  webhook: { icon: Webhook, color: 'text-zinc-300 bg-zinc-800' },
  slack: { icon: Hash, color: 'text-fuchsia-300 bg-fuchsia-500/15' },
  mattermost: { icon: MessageSquare, color: 'text-sky-300 bg-sky-500/15' },
  discord: { icon: MessageCircle, color: 'text-indigo-300 bg-indigo-500/15' },
  teams: { icon: Users, color: 'text-violet-300 bg-violet-500/15' },
  google_chat: { icon: MessageCircle, color: 'text-emerald-300 bg-emerald-500/15' },
  telegram: { icon: Send, color: 'text-sky-300 bg-sky-500/15' },
  email: { icon: Mail, color: 'text-amber-300 bg-amber-500/15' },
  ntfy: { icon: Bell, color: 'text-teal-300 bg-teal-500/15' },
  pushover: { icon: Smartphone, color: 'text-cyan-300 bg-cyan-500/15' },
  gotify: { icon: BellRing, color: 'text-blue-300 bg-blue-500/15' },
  web_push: { icon: BellRing, color: 'text-accent-300 bg-accent-500/15' },
  twilio_sms: { icon: MessageSquare, color: 'text-rose-300 bg-rose-500/15' },
  twilio_voice: { icon: Phone, color: 'text-rose-300 bg-rose-500/15' },
  pagerduty: { icon: Siren, color: 'text-emerald-300 bg-emerald-500/15' },
  opsgenie: { icon: Siren, color: 'text-blue-300 bg-blue-500/15' },
};

/** One-line descriptions shown in provider pickers. */
export const PROVIDER_BLURBS: Record<string, string> = {
  webhook: 'POST JSON to any HTTP endpoint',
  slack: 'Post to a channel via incoming webhook',
  mattermost: 'Post to a channel via incoming webhook',
  discord: 'Post to a channel via webhook',
  teams: 'Post an adaptive card to a Teams channel',
  google_chat: 'Post to a Google Chat space',
  telegram: 'Message a chat or group via bot',
  email: 'Send email to one or more addresses',
  ntfy: 'Push notifications via ntfy topics',
  pushover: 'Push notifications to phones',
  gotify: 'Self-hosted push notifications',
  web_push: 'Push notifications to this browser or installed app',
  twilio_sms: 'Text a phone number',
  twilio_voice: 'Call a phone number and read the alert',
  pagerduty: 'Forward alerts to PagerDuty',
  opsgenie: 'Forward alerts to Opsgenie',
};

export function ProviderIcon({ type, size = 'md' }: { type: string; size?: 'sm' | 'md' | 'lg' }) {
  const meta = PROVIDER_ICONS[type] ?? (type.startsWith('plugin:') ? { icon: PlugZap, color: 'text-violet-300 bg-violet-500/15' } : { icon: Webhook, color: 'text-zinc-300 bg-zinc-800' });
  const Icon = meta.icon;
  const box = { sm: 'size-6 [&_svg]:size-3.5', md: 'size-8 [&_svg]:size-4', lg: 'size-10 [&_svg]:size-5' }[size];
  return (
    <span className={clsx('inline-flex shrink-0 items-center justify-center rounded-lg', box, meta.color)}>
      <Icon />
    </span>
  );
}

export function providerLabel(providers: ProviderInfo[] | undefined, type: string): string {
  return providers?.find((p) => p.type === type)?.label ?? type;
}

/** One-line summary of a config (non-secret values) for list rows. */
export function configSummary(provider: ProviderInfo | undefined, config: Record<string, unknown>): string {
  if (!provider) return '';
  for (const f of provider.fields) {
    if (f.type === 'password' || f.type === 'boolean' || f.type === 'textarea') continue;
    const v = config[f.key];
    if (v !== undefined && v !== null && String(v).trim()) {
      const s = String(v);
      if (f.type === 'url') {
        try {
          const u = new URL(s);
          return `${u.host}${u.pathname.length > 1 ? '/…' : ''}`;
        } catch {
          return s;
        }
      }
      return s;
    }
  }
  return '';
}

/** Renders a provider's config form from its `fields` description. */
export function ProviderFields({
  fields,
  value,
  onChange,
  editing,
  optionLabel = (o) => o.toUpperCase(),
}: {
  fields: ProviderField[];
  value: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  /** When editing an existing config, secret fields hold a mask and may be left unchanged. */
  editing?: boolean;
  /** How select options are shown (built-in providers use short codes, so they are upper-cased). */
  optionLabel?: (option: string) => string;
}) {
  const set = (key: string, v: unknown) => onChange({ ...value, [key]: v });
  if (!fields.length) return <p className="text-xs text-zinc-500">This integration needs no configuration.</p>;
  return (
    <div className="flex flex-col gap-4">
      {fields.map((f) => {
        const v = value[f.key];
        const id = `pf-${f.key}`;
        let control;
        switch (f.type) {
          case 'boolean':
            control = <Toggle checked={Boolean(v)} onChange={(b) => set(f.key, b)} label={f.label} description={f.help} />;
            return <div key={f.key}>{control}</div>;
          case 'select':
            control = (
              <Select
                id={id}
                value={v === undefined || v === null ? '' : String(v)}
                onChange={(e) => set(f.key, e.target.value || undefined)}
                placeholder={f.required ? undefined : 'Default'}
                options={(f.options ?? []).map((o) => ({ value: o, label: optionLabel(o) }))}
              />
            );
            break;
          case 'textarea':
            control = (
              <Textarea
                id={id}
                mono
                rows={4}
                value={typeof v === 'string' ? v : v ? JSON.stringify(v, null, 2) : ''}
                placeholder={f.placeholder}
                onChange={(e) => set(f.key, e.target.value)}
              />
            );
            break;
          case 'number':
            control = <NumberInput id={id} value={typeof v === 'number' ? v : v ? Number(v) : null} onChange={(n) => set(f.key, n ?? undefined)} placeholder={f.placeholder} />;
            break;
          default:
            control = (
              <Input
                id={id}
                type={f.type === 'password' ? 'password' : f.type === 'url' ? 'url' : 'text'}
                value={v === undefined || v === null ? '' : String(v)}
                placeholder={f.placeholder ?? (f.type === 'url' ? 'https://' : undefined)}
                autoComplete={f.type === 'password' ? 'new-password' : 'off'}
                mono={f.type === 'url' || f.type === 'password'}
                onChange={(e) => set(f.key, e.target.value)}
                onFocus={(e) => {
                  if (editing && f.type === 'password' && e.target.value === '••••••••') e.target.select();
                }}
              />
            );
        }
        return (
          <Field
            key={f.key}
            htmlFor={id}
            label={f.label}
            required={f.required}
            hint={f.help ?? (editing && f.type === 'password' && v === '••••••••' ? 'Stored securely. Leave unchanged to keep the current value.' : undefined)}
          >
            {control}
          </Field>
        );
      })}
    </div>
  );
}

/** Client-side check mirroring the server's required-field validation. */
export function missingRequired(fields: ProviderField[], value: Record<string, unknown>): string | null {
  for (const f of fields) {
    const v = value[f.key];
    if (f.required && (v === undefined || v === null || String(v).trim() === '')) return `${f.label} is required`;
  }
  return null;
}
