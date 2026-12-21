// Plugin notifiers become channel types ("plugin:<plugin id>:<notifier id>") in the notify providers
// registry while any plugin manager in the process has the plugin enabled, so the channel catalog,
// forms, test sends and real deliveries (notify/send.ts, the dispatcher, incident paging) use them
// like the built-in providers.
import { providers, type Provider } from '../notify/providers';
import type { ProviderInfo } from '../shared/types';
import { hubMembers, memberFor, type HubNotifier } from './hub';

const ours = new Map<string, Provider>();

const sameInfo = (a: ProviderInfo, b: ProviderInfo) => JSON.stringify(a) === JSON.stringify(b);

/** Registers the notifier types enabled anywhere and removes the ones gone everywhere. */
export function syncPluginProviders(): void {
  const want = new Map<string, HubNotifier>();
  for (const m of hubMembers()) for (const n of m.notifiers()) want.set(n.type, n);
  for (const [type, p] of ours) {
    if (want.has(type)) continue;
    if (providers[type] === p) delete providers[type];
    ours.delete(type);
  }
  for (const [type, n] of want) {
    const existing = ours.get(type);
    if (existing && providers[type] === existing && sameInfo(existing.info, n.info)) continue;
    // Never shadow a provider someone else registered under the same type.
    if (providers[type] && providers[type] !== existing) continue;
    const provider: Provider = {
      info: n.info,
      send: async (config, msg) => {
        const m = memberFor(n.pluginId);
        if (!m) throw new Error(`Plugin ${n.pluginId} is not installed or is disabled`);
        await m.sendNotification(n.pluginId, n.notifierId, config, msg);
      },
    };
    providers[type] = provider;
    ours.set(type, provider);
  }
}

/** Channel types currently registered by plugins. */
export const pluginProviderTypes = () => [...ours.keys()];
