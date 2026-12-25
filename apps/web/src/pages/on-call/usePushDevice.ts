import { useEffect, useState } from 'react';
import { useAction } from '../../lib/hooks';
import { OC, oc, usePushSubscriptions } from './api';
import { currentSubscription, deviceName, pushPermission, pushSupported, subscribeThisDevice } from './push';

const DEVICE_KEY = 'opsvorn.push-device';

/** Push on this browser or installed app: whether it receives pages, and turning that on and off. */
export function usePushDevice({ onEnabled }: { onEnabled?: () => void } = {}) {
  const subs = usePushSubscriptions();
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [permission, setPermission] = useState(pushPermission());
  const [thisId, setThisId] = useState(() => localStorage.getItem(DEVICE_KEY));
  const refresh = () => {
    setPermission(pushPermission());
    void currentSubscription().then((s) => setEndpoint(s?.endpoint ?? null));
  };
  useEffect(refresh, []);
  const enable = useAction(
    async () => {
      const { publicKey } = await oc.pushConfig();
      const sub = await subscribeThisDevice(publicKey);
      return oc.subscribePush({ ...sub, name: deviceName() });
    },
    {
      invalidate: [[OC], 'contact-methods'],
      success: (r) => (r.created ? `Pages will now reach ${r.name}` : `${r.name} is receiving pages`),
      onSuccess: (r) => {
        localStorage.setItem(DEVICE_KEY, r.id);
        setThisId(r.id);
        refresh();
        onEnabled?.();
      },
      onError: refresh,
    },
  );
  const disable = useAction(
    async () => {
      const sub = await currentSubscription();
      if (sub) {
        await oc.unsubscribePush(sub.endpoint).catch(() => undefined);
        await sub.unsubscribe();
      }
      return true;
    },
    {
      invalidate: [[OC], 'contact-methods'],
      success: 'This device no longer receives pages',
      onSuccess: () => {
        localStorage.removeItem(DEVICE_KEY);
        setThisId(null);
        refresh();
      },
    },
  );
  const registered = Boolean(endpoint && thisId && subs.data?.some((s) => s.id === thisId));
  const supported = pushSupported();
  const status = !supported
    ? 'This browser cannot receive push here. Use HTTPS (or localhost) in a current browser; on iPhone, add Opsvorn to the Home Screen first.'
    : permission === 'denied'
      ? 'Notifications are blocked for this site. Allow them in the browser’s site settings, then enable.'
      : registered
        ? 'Pages, reminders and resolutions reach this device.'
        : 'This device is not receiving pages.';
  return { subs, thisId, registered, supported, permission, status, enable, disable };
}
