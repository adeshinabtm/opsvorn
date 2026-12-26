// Batch and suite overrides: a read-only summary and an editor.
import { DEVICE_IDS, type DeviceId } from '@shared/synthetics';
import { mobileDeviceLabel } from '@shared/mobiletest';
import { type ReactNode } from 'react';
import { DescriptionList, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, MultiSelect, NumberInput } from '../../components/form';
import { formatMs } from '../../lib/format';
import { useLocations } from '../../lib/hooks';
import { deviceLabel } from './common';
import { MobileDevicesEditor, type WebTestOverrides } from './mobile';

export function OverridesCard({ overrides: o, title = 'Overrides', description = 'Applied to every test in the batch.' }: { overrides: WebTestOverrides; title?: string; description?: string }) {
  const items: Array<[ReactNode, ReactNode]> = [];
  // URLs get the card's full width; the label column would wrap them mid-token.
  const urls: Array<[string, ReactNode]> = [];
  if (o.startUrl) urls.push(['Start URL', o.startUrl]);
  if (o.app) urls.push(['App build', o.app]);
  if (o.startUrlSubstitution)
    urls.push([
      'URL rewrite',
      <>
        <span className="block">{o.startUrlSubstitution.pattern}</span>
        <span className="block text-zinc-400">→ {o.startUrlSubstitution.replacement}</span>
      </>,
    ]);
  if (o.variables && Object.keys(o.variables).length)
    items.push([
      'Variables',
      <span className="font-mono break-all">
        {Object.entries(o.variables)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')}
      </span>,
    ]);
  if (o.headers && Object.keys(o.headers).length) items.push(['Headers', <span className="font-mono break-all">{Object.keys(o.headers).join(', ')}</span>]);
  if (o.cookies) items.push(['Cookies', <span className="font-mono">set</span>]);
  if (o.locations?.length) items.push(['Locations', o.locations.join(', ')]);
  if (o.devices?.length) items.push(['Devices', o.devices.map(deviceLabel).join(', ')]);
  if (o.mobileDevices?.length) items.push(['Mobile devices', o.mobileDevices.map((d) => mobileDeviceLabel(d)).join(', ')]);
  if (o.retries?.count) items.push(['Retries', `${o.retries.count} × after ${formatMs(o.retries.intervalMs)}`]);
  if (o.timeoutMs) items.push(['Timeout', formatMs(o.timeoutMs)]);
  if (o.executionRule) items.push(['Rule', o.executionRule.replace('_', '-')]);
  if (!items.length && !urls.length) return null;
  return (
    <SectionCard title={title} description={description}>
      <div className="space-y-2.5 text-xs">
        {urls.map(([label, value]) => (
          <div key={label}>
            <div className="text-zinc-500">{label}</div>
            <div className="mt-1 font-mono break-all text-zinc-200">{value}</div>
          </div>
        ))}
        {items.length > 0 && <DescriptionList className="text-xs" items={items} />}
      </div>
    </SectionCard>
  );
}

/** Drops empty fields so a suite only stores what was set. */
export function cleanOverrides(o: WebTestOverrides): WebTestOverrides {
  const out: WebTestOverrides = {};
  if (o.startUrl?.trim()) out.startUrl = o.startUrl.trim();
  if (o.app?.trim()) out.app = o.app.trim();
  if (o.startUrlSubstitution?.pattern.trim()) out.startUrlSubstitution = { pattern: o.startUrlSubstitution.pattern.trim(), replacement: o.startUrlSubstitution.replacement };
  if (o.variables && Object.keys(o.variables).length) out.variables = o.variables;
  if (o.headers && Object.keys(o.headers).length) out.headers = o.headers;
  if (o.cookies?.trim()) out.cookies = o.cookies.trim();
  if (o.locations?.length) out.locations = o.locations;
  if (o.devices?.length) out.devices = o.devices;
  const mobile = (o.mobileDevices ?? []).filter((d) => d.name?.trim() || d.udid?.trim()).map((d) => ({
    ...(d.name?.trim() ? { name: d.name.trim() } : {}), ...(d.version?.trim() ? { version: d.version.trim() } : {}), ...(d.udid?.trim() ? { udid: d.udid.trim() } : {}),
  }));
  if (mobile.length) out.mobileDevices = mobile;
  if (o.retries?.count) out.retries = o.retries;
  if (o.timeoutMs) out.timeoutMs = o.timeoutMs;
  if (o.executionRule) out.executionRule = o.executionRule;
  return out;
}

export function OverridesEditor({ value: o, onChange, showDevices = true }: { value: WebTestOverrides; onChange: (o: WebTestOverrides) => void; showDevices?: boolean }) {
  const locations = useLocations();
  const set = (patch: Partial<WebTestOverrides>) => onChange({ ...o, ...patch });
  return (
    <div className="space-y-4">
      <FormGrid>
        <Field label="Start URL" hint="Sends the first origin's requests here instead, e.g. a preview deployment.">
          <Input mono value={o.startUrl ?? ''} placeholder="https://staging.example.com" onChange={(e) => set({ startUrl: e.target.value })} />
        </Field>
        <Field label="App build" hint="Mobile tests only. Overrides the configured build for this run.">
          <Input mono value={o.app ?? ''} placeholder="https://builds.example.com/app.apk or a device-cloud build ID" onChange={(e) => set({ app: e.target.value })} />
        </Field>
        <Field label="Rewrite URLs" hint="Regex replacement applied to every URL.">
          <div className="flex items-center gap-2">
            <Input
              mono
              className="min-w-0 flex-1"
              value={o.startUrlSubstitution?.pattern ?? ''}
              placeholder="https://www\.acme\.com"
              onChange={(e) => set({ startUrlSubstitution: { pattern: e.target.value, replacement: o.startUrlSubstitution?.replacement ?? '' } })}
            />
            <span className="text-xs text-zinc-500">→</span>
            <Input
              mono
              className="min-w-0 flex-1"
              value={o.startUrlSubstitution?.replacement ?? ''}
              placeholder="https://pr-42.acme.dev"
              onChange={(e) => set({ startUrlSubstitution: { pattern: o.startUrlSubstitution?.pattern ?? '', replacement: e.target.value } })}
            />
          </div>
        </Field>
        <Field label="Locations" hint="Run from these instead of each test's own locations.">
          <MultiSelect
            value={o.locations ?? []}
            onChange={(v) => set({ locations: v })}
            placeholder="Each test's locations"
            options={(locations.data ?? []).map((l) => ({ value: l.id, label: l.name, hint: l.kind === 'private' ? 'private' : l.region || undefined }))}
          />
        </Field>
        {showDevices && (
          <Field label="Devices" hint="Browser tests only.">
            <MultiSelect value={o.devices ?? []} onChange={(v) => set({ devices: v as DeviceId[] })} placeholder="Each test's devices" options={DEVICE_IDS.map((d) => ({ value: d, label: deviceLabel(d) }))} />
          </Field>
        )}
        {showDevices && <Field label="Mobile devices" hint="Mobile tests only. Replaces each test's configured devices when set."><MobileDevicesEditor value={o.mobileDevices ?? []} onChange={(mobileDevices) => set({ mobileDevices })} /></Field>}
        <Field label="Retries" hint="Failed runs are retried; a pass on retry is flagged as flaky.">
          <div className="flex items-center gap-2">
            <NumberInput value={o.retries?.count ?? 0} min={0} max={5} onChange={(n) => set({ retries: { count: n ?? 0, intervalMs: o.retries?.intervalMs ?? 1000 } })} />
            <span className="text-xs text-zinc-500">after</span>
            <NumberInput value={(o.retries?.intervalMs ?? 1000) / 1000} min={0} max={600} suffix="s" onChange={(n) => set({ retries: { count: o.retries?.count ?? 0, intervalMs: Math.round((n ?? 0) * 1000) } })} />
          </div>
        </Field>
        <Field label="Timeout" hint="Per run; empty keeps each test's timeout.">
          <NumberInput value={o.timeoutMs ? o.timeoutMs / 1000 : null} min={1} max={600} suffix="s" onChange={(n) => set({ timeoutMs: n ? Math.round(n * 1000) : undefined })} />
        </Field>
      </FormGrid>
      <FormGrid>
        <Field label="Variables" hint="Override test and global variables by name.">
          <KeyValueEditor value={o.variables} onChange={(v) => set({ variables: v })} keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />
        </Field>
        <Field label="Headers" hint="Added to every request (API steps and browser navigation).">
          <KeyValueEditor value={o.headers} onChange={(v) => set({ headers: v })} keyPlaceholder="Header" valuePlaceholder="value" addLabel="Add header" />
        </Field>
      </FormGrid>
    </div>
  );
}
