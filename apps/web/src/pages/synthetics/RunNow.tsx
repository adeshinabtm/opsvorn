// "Run now": run a test immediately from chosen locations and devices, optionally against
// another environment (start URL, variables), then jump to the live run.
import type { DeviceId } from '@shared/synthetics';
import { DEVICE_IDS } from '@shared/synthetics';
import { mobileDeviceLabel } from '@shared/mobiletest';
import { clsx } from 'clsx';
import { ChevronDown, Play } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useNavigate } from 'react-router';
import { Field, Input, KeyValueEditor } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useAction, useLocations } from '../../lib/hooks';
import { syntheticsApi, type NamedLocation, type RunNowInput } from './api';
import { DeviceIcon, deviceLabel } from './common';
import { isMobileTestType, mobileDeviceKey, mobileDeviceRunKey, type SyntheticTestType, type WebTestOverrides } from './mobile';
import type { MobileDevice, MobilePlatform } from '@shared/mobiletest';

export interface RunnableTest {
  id: string;
  name: string;
  type: SyntheticTestType;
  locations: string[];
  devices: DeviceId[];
  mobileDevices?: MobileDevice[];
  platform?: MobilePlatform;
}

function Chip({ active, onClick, children, disabled, title }: { active: boolean; onClick: () => void; children: ReactNode; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={clsx(
        'focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3.5',
        active ? 'border-accent-500/60 bg-accent-500/10 text-zinc-50' : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {children}
    </button>
  );
}

export function RunNowDialog({ test, locations: known, onClose }: { test: RunnableTest; locations: NamedLocation[]; onClose: () => void }) {
  const navigate = useNavigate();
  const locs = useLocations();
  const all = locs.data ?? known.map((l) => ({ ...l, online: true, local: l.id === 'local', region: '', kind: '' }));
  const defaults = test.locations.length ? test.locations : all.filter((l) => l.local).map((l) => l.id).slice(0, 1);
  const [locations, setLocations] = useState<string[]>(defaults.length ? defaults : all.slice(0, 1).map((l) => l.id));
  const [devices, setDevices] = useState<DeviceId[]>(test.devices.length ? test.devices : ['desktop']);
  const mobileDevices = test.mobileDevices ?? [];
  const [mobileDevice, setMobileDevice] = useState<number | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [startUrl, setStartUrl] = useState('');
  const [app, setApp] = useState('');
  const [variables, setVariables] = useState<Record<string, string>>({});

  const run = useAction(
    () => {
      const body: RunNowInput = { locations };
      if (test.type === 'browser') body.devices = devices;
      if (isMobileTestType(test.type) && mobileDevice !== null) {
        const d = mobileDevices[mobileDevice];
        const key = d && mobileDeviceRunKey(d);
        if (key) body.device = key;
      }
      const overrides: WebTestOverrides = {};
      if (!isMobileTestType(test.type) && startUrl.trim()) overrides.startUrl = startUrl.trim();
      if (isMobileTestType(test.type) && app.trim()) overrides.app = app.trim();
      if (Object.keys(variables).length) overrides.variables = variables;
      if (Object.keys(overrides).length) body.overrides = overrides;
      return syntheticsApi.runTest(test.id, body);
    },
    {
      invalidate: [['synthetics']],
      onSuccess: (r) => {
        onClose();
        navigate(r.runs.length === 1 ? `/synthetics/runs/${r.runs[0]!.id}` : `/synthetics/ci/${r.batch.id}`);
      },
    },
  );

  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const total = locations.length * (test.type === 'browser' ? Math.max(devices.length, 1) : isMobileTestType(test.type) && mobileDevice === null ? Math.max(mobileDevices.length, 1) : 1);

  return (
    <Modal
      open
      onClose={onClose}
      icon={<Play />}
      title={`Run “${test.name}”`}
      description="Runs right away, outside the schedule. Results don't change the monitor's status or page anyone."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Play />} disabled={!locations.length || (test.type === 'browser' && !devices.length)} loading={run.isPending} onClick={() => run.mutate()}>
            {total > 1 ? `Start ${total} runs` : 'Start run'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Locations">
          <div className="flex flex-wrap gap-1.5">
            {all.map((l) => (
              <Chip key={l.id} active={locations.includes(l.id)} onClick={() => setLocations(toggle(locations, l.id))} title={l.online ? undefined : 'Offline: runs wait until it reconnects'}>
                <span className={clsx('size-1.5 rounded-full', l.online ? 'bg-emerald-400' : 'bg-zinc-600')} />
                {l.name}
              </Chip>
            ))}
          </div>
        </Field>
        {test.type === 'browser' && (
          <Field label="Devices" hint="Each device runs as its own browser with its viewport, user agent and touch support.">
            <div className="flex flex-wrap gap-1.5">
              {DEVICE_IDS.map((d) => (
                <Chip key={d} active={devices.includes(d)} onClick={() => setDevices(toggle(devices, d))}>
                  <DeviceIcon device={d} />
                  {deviceLabel(d)}
                </Chip>
              ))}
            </div>
          </Field>
        )}
        {isMobileTestType(test.type) && (
          <Field label="Devices" hint={mobileDevices.length ? 'Choose a single device or leave all configured devices selected.' : 'No devices are configured; the Appium server chooses its default.'}>
            <div className="flex flex-wrap gap-1.5">
              {mobileDevices.length > 0 && <Chip active={mobileDevice === null} onClick={() => setMobileDevice(null)}>All configured devices</Chip>}
              {mobileDevices.map((d, i) => {
                const key = mobileDeviceKey(d);
                return <Chip key={`${key}-${i}`} active={mobileDevice === i} onClick={() => setMobileDevice(mobileDevice === i ? null : i)}>{mobileDeviceLabel(d, test.platform)}</Chip>;
              })}
            </div>
          </Field>
        )}
        <div>
          <button type="button" onClick={() => setAdvanced(!advanced)} className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-200">
            <ChevronDown className={clsx('size-3.5 transition-transform', !advanced && '-rotate-90')} />
            Run against another environment
          </button>
          {advanced && (
            <div className="mt-3 space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              {isMobileTestType(test.type) ? (
                <Field label="App build" hint="Overrides the configured build for this run only.">
                  <Input mono value={app} onChange={(e) => setApp(e.target.value)} placeholder="https://builds.example.com/app.apk or a device-cloud build ID" />
                </Field>
              ) : (
                <Field label="Start URL" hint={test.type === 'browser' ? 'Replaces the URL of the first navigation.' : 'Replaces the scheme and host of every request.'}>
                  <Input mono value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://preview-123.example.com" />
                </Field>
              )}
              <Field label="Variables" hint="Override global or test variables for this run only.">
                <KeyValueEditor value={variables} onChange={setVariables} keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />
              </Field>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
