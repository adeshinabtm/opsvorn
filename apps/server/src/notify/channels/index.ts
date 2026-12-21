import type { Provider } from '../providers';
import { automationChannels } from './automation';
import { chatChannels } from './chat';
import { cloudChannels } from './cloud';
import { customChannels } from './custom';
import { defineChannel } from './define';
import { emailChannels } from './email';
import { incidentChannels } from './incident';
import { pushChannels } from './push';
import { smsChannels } from './sms';
import { ticketingChannels } from './ticketing';
import { transportChannels } from './transport';
import type { ChannelDef } from './types';
import { voiceChannels } from './voice';

// Owned by the notify team: notification providers beyond the built-in ones in notify/providers.ts,
// keyed by type. They are merged into `providers` when that module loads, so import only types from
// '../providers' here (a value import would be circular); put shared helpers in your own modules.

/** Every catalog channel definition, in catalog order within each category. */
export const channelDefs: ChannelDef[] = [
  ...chatChannels,
  ...pushChannels,
  ...smsChannels,
  ...voiceChannels,
  ...emailChannels,
  ...incidentChannels,
  ...ticketingChannels,
  ...automationChannels,
  ...cloudChannels,
  ...customChannels,
  ...transportChannels,
];

export const channelDefsByType: Record<string, ChannelDef> = {};
for (const def of channelDefs) {
  if (channelDefsByType[def.type]) throw new Error(`Duplicate notification channel type "${def.type}"`);
  channelDefsByType[def.type] = def;
}

export const extraProviders: Record<string, Provider> = Object.fromEntries(channelDefs.map((def) => [def.type, defineChannel(def)]));
