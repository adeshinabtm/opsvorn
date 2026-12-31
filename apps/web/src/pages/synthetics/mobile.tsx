import { MOBILE_PLATFORMS, MOBILE_PLATFORM_LABELS, MAX_MOBILE_DEVICES, mobileDeviceLabel, type MobileDevice, type MobilePlatform, type MobileRunInfo } from '@shared/mobiletest';
import { DEVICE_IDS, type DeviceId, type TestOverrides } from '@shared/synthetics';
import { Plus, Trash2 } from 'lucide-react';
import { Field, Input } from '../../components/form';
import { Button, IconButton } from '../../components/ui';

export type SyntheticTestType = 'api' | 'browser' | 'mobile';
export type WebTestOverrides = TestOverrides & { app?: string; mobileDevices?: MobileDevice[] };

export const isSyntheticTestType = (type: string): type is SyntheticTestType => type === 'api' || type === 'browser' || type === 'mobile';
export const isMobileTestType = (type: string): type is 'mobile' => type === 'mobile';
export const isMobilePlatform = (value: unknown): value is MobilePlatform => MOBILE_PLATFORMS.some((p) => p === value);
export const isBrowserDevice = (value: string | null | undefined): value is DeviceId => DEVICE_IDS.some((d) => d === value);

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readDevice(value: unknown): MobileDevice | undefined {
  const d = record(value);
  if (!d || (typeof d.name !== 'string' && typeof d.udid !== 'string')) return undefined;
  return {
    ...(typeof d.name === 'string' ? { name: d.name } : {}),
    ...(typeof d.version === 'string' ? { version: d.version } : {}),
    ...(typeof d.udid === 'string' ? { udid: d.udid } : {}),
  };
}

export function mobileDevicesOf(value: unknown): MobileDevice[] {
  const data = record(value);
  if (!data) return [];
  const configured = Array.isArray(data.mobileDevices) ? data.mobileDevices : Array.isArray(data.devices) ? data.devices : [];
  return configured.flatMap((d) => {
    const device = readDevice(d);
    return device ? [device] : [];
  });
}

export function mobilePlatformOf(value: unknown): MobilePlatform | undefined {
  const data = record(value);
  const platform = data?.platform;
  return isMobilePlatform(platform) ? platform : undefined;
}

export function mobileInfoOf(value: unknown): MobileRunInfo | undefined {
  const data = record(value);
  if (!data) return undefined;
  const info = record(data.mobile) ?? data;
  if (!info || !isMobilePlatform(info.platform)) return undefined;
  return {
    platform: info.platform,
    ...(typeof info.device === 'string' ? { device: info.device } : {}),
    ...(typeof info.version === 'string' ? { version: info.version } : {}),
    ...(typeof info.udid === 'string' ? { udid: info.udid } : {}),
    ...(typeof info.appId === 'string' ? { appId: info.appId } : {}),
    ...(typeof info.appVersion === 'string' ? { appVersion: info.appVersion } : {}),
    ...(typeof info.session === 'string' ? { session: info.session } : {}),
  };
}

export function mobileDeviceKey(device: MobileDevice): string {
  return [device.udid?.trim(), device.name?.trim(), device.version?.trim()].filter(Boolean).join('|');
}

export const mobileDeviceRunKey = (device: MobileDevice): string => device.udid?.trim() || device.name?.trim() || '';

export function mobileRunDevice(devices: MobileDevice[], index: number | null): MobileDevice | undefined {
  const device = index === null ? undefined : devices[index];
  return device && mobileDeviceRunKey(device) ? device : undefined;
}

export function mobileRunLabel(info: MobileRunInfo | undefined, fallback?: string | null): string {
  if (!info && !fallback) return 'Default device';
  if (!info) return fallback!;
  if (info.device && info.version && info.device.includes(info.version)) return info.device;
  if (info.device || info.udid) return mobileDeviceLabel({ name: info.device, version: info.version, udid: info.udid }, info.platform);
  if (fallback) return info.version && !fallback.includes(info.version) ? mobileDeviceLabel({ name: fallback, version: info.version }, info.platform) : fallback;
  return MOBILE_PLATFORM_LABELS[info.platform];
}

export function MobileDevicesEditor({ value, onChange }: { value: MobileDevice[]; onChange: (devices: MobileDevice[]) => void }) {
  const update = (index: number, patch: Partial<MobileDevice>) => onChange(value.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  return (
    <div className="space-y-2">
      {value.map((d, i) => (
        <div key={i} className="grid grid-cols-1 items-end gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-2 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,0.7fr)_minmax(0,1fr)_auto]">
          <Field label="Device name">
            <Input inputSize="sm" aria-label={`Device ${i + 1} name`} value={d.name ?? ''} placeholder="Pixel 8 / iPhone 15 Pro" onChange={(e) => update(i, { name: e.target.value })} />
          </Field>
          <Field label="OS version">
            <Input inputSize="sm" aria-label={`Device ${i + 1} OS version`} value={d.version ?? ''} placeholder="14 / 17.5" onChange={(e) => update(i, { version: e.target.value })} />
          </Field>
          <Field label="UDID">
            <Input inputSize="sm" mono aria-label={`Device ${i + 1} UDID`} value={d.udid ?? ''} placeholder="Optional device identifier" onChange={(e) => update(i, { udid: e.target.value })} />
          </Field>
          <IconButton label={`Remove device ${i + 1}`} size="sm" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Trash2 />
          </IconButton>
        </div>
      ))}
      <Button size="sm" icon={<Plus />} disabled={value.length >= MAX_MOBILE_DEVICES} onClick={() => onChange([...value, {}])}>
        Add device
      </Button>
    </div>
  );
}
