import type { ProviderField } from '../../shared/types';
import { providers } from '../providers';
import { channelDefsByType } from './index';
import { fieldsOf } from './define';
import type { ChannelCategory, ChannelDef, Config, PreviewKind } from './types';

// The channel catalog the /channels picker renders: every registered provider (built-in, catalog
// channels and plugin-provided ones), each with a category, description and preview kind.

export const CATEGORIES: Array<{ id: ChannelCategory; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'incident', label: 'Incident management' },
  { id: 'push', label: 'Push' },
  { id: 'sms', label: 'SMS' },
  { id: 'voice', label: 'Voice' },
  { id: 'email', label: 'Email' },
  { id: 'ticketing', label: 'Ticketing' },
  { id: 'automation', label: 'Automation' },
  { id: 'other', label: 'Webhooks and other' },
];

export interface CatalogEntry {
  type: string;
  label: string;
  category: string;
  description: string;
  fields: ProviderField[];
  contactMethod: boolean;
  builtIn: boolean;
  popular: boolean;
  preview: PreviewKind;
  /** Supports the optional title/body template fields. */
  templates: boolean;
  /** Creates incidents or places calls: only receives alerts, never notices. */
  pagingOnly: boolean;
  docsUrl?: string;
  keywords: string[];
  defaults?: Config;
}

interface BuiltInMeta {
  category: ChannelCategory;
  description: string;
  preview: PreviewKind;
  popular?: boolean;
  pagingOnly?: boolean;
  docsUrl?: string;
  keywords?: string[];
}

/** Catalog details for the built-in providers in notify/providers.ts. */
export const BUILT_IN: Record<string, BuiltInMeta> = {
  slack: { category: 'chat', description: 'Post alerts with action links to a Slack channel', preview: 'chat', popular: true, docsUrl: 'https://api.slack.com/messaging/webhooks' },
  teams: {
    category: 'chat',
    description: 'Adaptive cards in a Teams channel through a workflow webhook',
    preview: 'chat',
    popular: true,
    docsUrl: 'https://support.microsoft.com/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498',
    keywords: ['microsoft', 'office'],
  },
  discord: { category: 'chat', description: 'Embeds in a Discord channel through a webhook', preview: 'chat', popular: true, docsUrl: 'https://discord.com/developers/docs/resources/webhook' },
  google_chat: { category: 'chat', description: 'Cards in a Google Chat space through a webhook', preview: 'chat', docsUrl: 'https://developers.google.com/workspace/chat/quickstart/webhooks', keywords: ['hangouts', 'workspace'] },
  mattermost: { category: 'chat', description: 'Post to a Mattermost channel through an incoming webhook', preview: 'chat', docsUrl: 'https://developers.mattermost.com/integrate/webhooks/incoming/' },
  telegram: { category: 'chat', description: 'Messages from your Telegram bot to a chat or group', preview: 'chat', popular: true, docsUrl: 'https://core.telegram.org/bots/api#sendmessage' },
  email: { category: 'email', description: 'HTML email to one or more addresses', preview: 'email', popular: true, keywords: ['smtp', 'mail'] },
  ntfy: { category: 'push', description: 'Push to phones and desktops through ntfy.sh or a self-hosted server', preview: 'push', popular: true, docsUrl: 'https://docs.ntfy.sh/publish/' },
  pushover: { category: 'push', description: 'Pushover notifications with emergency priority for critical alerts', preview: 'push', popular: true, docsUrl: 'https://pushover.net/api' },
  gotify: { category: 'push', description: 'Push through a self-hosted Gotify server', preview: 'push', docsUrl: 'https://gotify.net/docs/pushmsg' },
  web_push: { category: 'push', description: 'Notifications on devices with the installed Opsvorn app (set up in My on-call)', preview: 'push', keywords: ['pwa', 'browser'] },
  twilio_sms: { category: 'sms', description: 'Text messages through Twilio (account in Settings → Delivery)', preview: 'sms', popular: true, docsUrl: 'https://www.twilio.com/docs/messaging/api/message-resource' },
  twilio_voice: {
    category: 'voice',
    description: 'Phone calls that read the alert and take keypad acknowledgements, through Twilio',
    preview: 'voice',
    popular: true,
    pagingOnly: true,
    docsUrl: 'https://www.twilio.com/docs/voice/api/call-resource',
  },
  pagerduty: { category: 'incident', description: 'Trigger, acknowledge and resolve PagerDuty incidents (Events API v2)', preview: 'incident', popular: true, pagingOnly: true, docsUrl: 'https://developer.pagerduty.com/docs/events-api-v2/overview/' },
  opsgenie: { category: 'incident', description: 'Create, acknowledge and close Opsgenie alerts', preview: 'incident', popular: true, pagingOnly: true, docsUrl: 'https://docs.opsgenie.com/docs/alert-api', keywords: ['atlassian', 'jsm'] },
  webhook: { category: 'other', description: 'A signed JSON payload with the full alert to any URL', preview: 'webhook', popular: true, keywords: ['http', 'json', 'hmac'] },
};

const PREVIEW_FOR: Record<string, PreviewKind> = {
  chat: 'chat',
  push: 'push',
  sms: 'sms',
  voice: 'voice',
  email: 'email',
  incident: 'incident',
  ticketing: 'ticket',
};

/** Paging-only channel types, for callers that skip notices. */
export function pagingOnlyTypes(): string[] {
  return catalog()
    .filter((e) => e.pagingOnly)
    .map((e) => e.type);
}

/** The catalog definition behind a type, only while it is the registered provider (built-ins win a clash, plugins may replace one). */
export function registeredDef(type: string): ChannelDef | undefined {
  const def = channelDefsByType[type];
  const provider = providers[type] as { def?: ChannelDef } | undefined;
  return def && provider?.def === def ? def : undefined;
}

const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Maps a provider's free-form category (plugins bring their own, like "Plugins") onto a catalog category id. */
export function categoryId(category: string | undefined): string {
  const v = (category ?? '').trim().toLowerCase();
  const known = CATEGORIES.find((c) => c.id === v || c.label.toLowerCase() === v);
  return known?.id ?? (slug(v) || 'other');
}

/** The picker's category tabs: the standard ones, then any that plugin providers brought. */
export function catalogCategories(entries: CatalogEntry[] = catalog()): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [...CATEGORIES];
  for (const e of entries) {
    if (out.some((c) => c.id === e.category)) continue;
    out.push({ id: e.category, label: providers[e.type]?.info.category?.trim() || e.category });
  }
  return out;
}

export function catalogEntry(type: string): CatalogEntry | null {
  const provider = providers[type];
  if (!provider) return null;
  const info = provider.info;
  const def = registeredDef(type);
  if (def) {
    return {
      type,
      label: def.label,
      category: def.category,
      description: def.description,
      fields: fieldsOf(def),
      contactMethod: def.contactMethod ?? false,
      builtIn: false,
      popular: def.popular ?? false,
      preview: def.preview,
      templates: Boolean(def.templates),
      pagingOnly: def.pagingOnly ?? false,
      docsUrl: def.docsUrl,
      keywords: def.keywords ?? [],
      ...(def.defaults ? { defaults: def.defaults } : {}),
    };
  }
  const meta = BUILT_IN[type];
  const category = meta?.category ?? categoryId(info.category);
  return {
    type,
    label: info.label,
    category,
    description: meta?.description ?? info.description ?? '',
    fields: info.fields,
    contactMethod: info.contactMethod,
    builtIn: Boolean(meta),
    popular: meta?.popular ?? false,
    preview: meta?.preview ?? PREVIEW_FOR[category] ?? 'webhook',
    templates: false,
    pagingOnly: meta?.pagingOnly ?? false,
    docsUrl: meta?.docsUrl,
    keywords: meta?.keywords ?? [],
  };
}

/** Every registered provider, popular first, then by label. */
export function catalog(): CatalogEntry[] {
  return Object.keys(providers)
    .map((type) => catalogEntry(type)!)
    .sort((a, b) => Number(b.popular) - Number(a.popular) || a.label.localeCompare(b.label));
}
