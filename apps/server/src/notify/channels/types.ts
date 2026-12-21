import type { SystemSettings } from '../../engine/context';
import type { ProviderField } from '../../shared/types';
import type { OutMessage } from '../messages';
import type { Provider, SendDeps } from '../providers';

export type ChannelCategory = 'chat' | 'push' | 'sms' | 'voice' | 'email' | 'incident' | 'ticketing' | 'automation' | 'other';

/** Which visual preview the UI renders for a channel ("What they'll see"). */
export type PreviewKind = 'chat' | 'sms' | 'email' | 'push' | 'voice' | 'incident' | 'ticket' | 'webhook';

/** One outgoing request, as built by a provider and shown verbatim in the preview. */
export interface RequestSpec {
  /** Step name when a send takes several requests ("Fetch access token", "Create issue" ...). */
  label?: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Non-HTTP transports reuse the spec for the preview; `send` handles them itself. */
  transport?: 'http' | 'mqtt' | 'syslog';
}

/** Everything `build()` may depend on besides the config and the message, so builds are pure. */
export interface BuildEnv {
  baseUrl: string;
  settings?: SystemSettings;
  now: Date;
  /** Random per send (Matrix transaction ids, Nextcloud signatures ...); fixed in tests. */
  nonce: string;
  /** Set when building for the preview: runtime tokens are shown as placeholders. */
  preview?: boolean;
}

export type Config = Record<string, unknown>;

/** A parsed provider response handed to `check()` for APIs that answer 200 with an error inside. */
export interface ProviderResponse {
  status: number;
  text: string;
  json: unknown;
}

export interface ChannelDef {
  type: string;
  label: string;
  category: ChannelCategory;
  /** One line shown in the catalog. */
  description: string;
  fields: ProviderField[];
  /** Vendor API documentation. */
  docsUrl?: string;
  /** Listed first in the catalog. */
  popular?: boolean;
  preview: PreviewKind;
  /** Extra search terms for the catalog. */
  keywords?: string[];
  /** Adds optional title/body template fields (true) or a required body template ('required'). */
  templates?: boolean | 'required';
  /** No `apiUrl` override field (the URL is already a field, or the transport is not HTTP). */
  noApiUrl?: boolean;
  /** Can be added by users as a personal contact method. */
  contactMethod?: boolean;
  /** Creates incidents or calls people, so it is meant for alerts rather than notices. */
  pagingOnly?: boolean;
  /** Values a new channel form starts with. */
  defaults?: Config;
  /** Extra validation beyond required fields; returns an error message or null. */
  validate?(config: Config): string | null;
  /** The requests a send makes for this message. Pure: the preview shows exactly this. */
  build(config: Config, msg: OutMessage, env: BuildEnv): RequestSpec | RequestSpec[];
  /** Rejects 2xx responses that carry an error in the body; returns the error message or null. */
  check?(res: ProviderResponse): string | null;
  /** Custom send flow (token exchange, search-then-create, non-HTTP); defaults to running build(). */
  send?(config: Config, msg: OutMessage, deps: SendDeps, env: BuildEnv): Promise<void>;
}

/** A provider produced from a ChannelDef; `validate` matches the optional hook on Provider. */
export interface NotifyProvider extends Provider {
  validate?(config: Config): string | null;
}
