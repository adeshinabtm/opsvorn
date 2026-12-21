// Certificate and domain monitoring settings: scan cadence, alert thresholds, trust policy,
// notices, discovery, RDAP and certificate transparency.
import { CERT_GRADES, DEFAULT_CERT_SETTINGS, type CertGrade, type CertSettings } from '@shared/certs';
import { clsx } from 'clsx';
import { Info, RotateCcw } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { QueryState } from '../../components/data';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, Select, Textarea, Toggle } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useChannels, useDocumentTitle } from '../../lib/hooks';
import { useCertSettings, useSaveCertSettings } from './api';
import { useServiceOptions } from './dialogs';
import { CertsHeader, formatSeconds } from './util';

const caCount = (pem: string) => {
  const n = pem.match(/-----BEGIN CERTIFICATE-----/g)?.length ?? 0;
  return n ? ` (${pluralize(n, 'certificate')} here)` : '';
};

const NUM_LIMITS = {
  scanIntervalMinutes: [5, 7 * 24 * 60],
  concurrency: [1, 32],
  timeoutMs: [1000, 60_000],
  renewalWindowDays: [1, 365],
  unreachableAfter: [1, 50],
  rdapIntervalHours: [1, 24 * 7],
  ctIntervalHours: [1, 24 * 7],
  historyDays: [1, 3650],
} as const;
type NumKey = keyof typeof NUM_LIMITS;

type Draft = { [K in keyof CertSettings]: K extends NumKey ? number | null : CertSettings[K] } & { thresholdsText: string; domainThresholdsText: string };

const toDraft = (s: CertSettings): Draft => ({ ...s, thresholdsText: s.thresholds.join(', '), domainThresholdsText: s.domainThresholds.join(', ') });

/** "30, 14, 7" → [30, 14, 7]; an error message when invalid. */
function parseDays(text: string): number[] | string {
  const parts = text.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length) return 'Enter at least one number of days';
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > 365)) return 'Whole days between 1 and 365';
  const unique = [...new Set(nums)].sort((a, b) => b - a);
  if (unique.length > 8) return 'At most 8 thresholds';
  return unique;
}

function urlError(v: string): string | undefined {
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? undefined : 'Use an http(s) URL';
  } catch {
    return 'Enter a full URL';
  }
}

/** The changed settings and any validation errors. */
function diff(d: Draft, saved: CertSettings) {
  const patch: Partial<CertSettings> = {};
  const errors: Partial<Record<keyof Draft, string>> = {};
  for (const k of Object.keys(NUM_LIMITS) as NumKey[]) {
    const v = d[k];
    const [lo, hi] = NUM_LIMITS[k];
    if (v === null || !Number.isFinite(v)) errors[k] = 'Required';
    else if (v < lo || v > hi) errors[k] = k === 'timeoutMs' ? `Between ${lo / 1000} and ${hi / 1000} seconds` : `Between ${lo} and ${hi}`;
    else if (v !== saved[k]) patch[k] = v;
  }
  for (const [k, text] of [
    ['thresholds', d.thresholdsText],
    ['domainThresholds', d.domainThresholdsText],
  ] as const) {
    const r = parseDays(text);
    if (typeof r === 'string') errors[k === 'thresholds' ? 'thresholdsText' : 'domainThresholdsText'] = r;
    else if (JSON.stringify(r) !== JSON.stringify(saved[k])) patch[k] = r;
  }
  for (const k of ['rdapBootstrapUrl', 'ctBaseUrl'] as const) {
    const e = urlError(d[k]);
    if (e) errors[k] = e;
    else if (d[k].trim() !== saved[k]) patch[k] = d[k].trim();
  }
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of ['notifyOnChange', 'pageOnTrustFailure', 'autoDiscover', 'autoDiscoverDomains', 'rdapEnabled', 'ctEnabled'] as const) if (d[k] !== saved[k]) patch[k] = d[k];
  if (d.defaultServiceId !== saved.defaultServiceId) patch.defaultServiceId = d.defaultServiceId;
  if (d.minGrade !== saved.minGrade) patch.minGrade = d.minGrade;
  if (!same([...d.noticeChannelIds].sort(), [...saved.noticeChannelIds].sort())) patch.noticeChannelIds = d.noticeChannelIds;
  if (d.extraCaPem.trim() !== saved.extraCaPem.trim()) patch.extraCaPem = d.extraCaPem.trim();
  return { patch, errors };
}

export default function CertSettingsPage() {
  useDocumentTitle('Certificate settings');
  const q = useCertSettings();
  return <QueryState query={q}>{(saved) => <SettingsForm saved={saved} />}</QueryState>;
}

function Changed({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {children}
      {on && <span className="size-1.5 rounded-full bg-amber-400" title="Changed" />}
    </span>
  );
}

function SettingsForm({ saved }: { saved: CertSettings }) {
  const admin = useCan('admin');
  const [draft, setDraft] = useState<Draft>(() => toDraft(saved));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const { patch, errors } = useMemo(() => diff(draft, saved), [draft, saved]);
  const dirty = Object.keys(patch).length > 0;
  const valid = Object.keys(errors).length === 0;
  const changed = (k: keyof CertSettings) => k in patch;
  const save = useSaveCertSettings((s) => setDraft(toDraft(s)));
  const services = useServiceOptions('None: only endpoints with a service page');
  const channels = useChannels();
  const channelOptions = (channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.enabled ? c.type : `${c.type}, disabled` }));
  const isDefault = !Object.keys(diff(draft, DEFAULT_CERT_SETTINGS).patch).length;

  return (
    <div>
      <CertsHeader
        tab="settings"
        actions={
          admin && (
            <>
              {dirty && <span className="mr-1 text-xs text-amber-300/90">Unsaved changes</span>}
              <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={isDefault} onClick={() => setDraft(toDraft(DEFAULT_CERT_SETTINGS))}>
                Defaults
              </Button>
              {dirty && (
                <Button size="sm" onClick={() => setDraft(toDraft(saved))}>
                  Discard
                </Button>
              )}
              <Button size="sm" variant="primary" disabled={!dirty || !valid} loading={save.isPending} onClick={() => save.mutate(patch)}>
                Save changes
              </Button>
            </>
          )
        }
      />
      {!admin && (
        <p className="mb-4 flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
          <Info className="size-3.5 shrink-0" />
          Only admins can change these settings.
        </p>
      )}
      <Card className="px-5 py-6">
        <fieldset disabled={!admin} className="min-w-0">
          <FormSection title="Scanning" description="How often Opsvorn connects to each endpoint, and how hard it pushes.">
            <FormGrid cols={3}>
              <Field
                label={<Changed on={changed('scanIntervalMinutes')}>Scan every</Changed>}
                htmlFor="cs-interval"
                error={errors.scanIntervalMinutes}
                hint={draft.scanIntervalMinutes ? formatSeconds(draft.scanIntervalMinutes * 60) : undefined}
              >
                <NumberInput id="cs-interval" value={draft.scanIntervalMinutes} onChange={(v) => set('scanIntervalMinutes', v)} min={5} max={10_080} suffix="min" />
              </Field>
              <Field label={<Changed on={changed('concurrency')}>Parallel scans</Changed>} htmlFor="cs-conc" error={errors.concurrency} hint="Endpoints scanned at once">
                <NumberInput id="cs-conc" value={draft.concurrency} onChange={(v) => set('concurrency', v)} min={1} max={32} />
              </Field>
              <Field label={<Changed on={changed('timeoutMs')}>Timeout</Changed>} htmlFor="cs-timeout" error={errors.timeoutMs} hint="Per connection">
                <NumberInput
                  id="cs-timeout"
                  value={draft.timeoutMs === null ? null : draft.timeoutMs / 1000}
                  onChange={(v) => set('timeoutMs', v === null ? null : Math.round(v * 1000))}
                  min={1}
                  max={60}
                  suffix="s"
                />
              </Field>
              <Field
                label={<Changed on={changed('unreachableAfter')}>Unreachable after</Changed>}
                htmlFor="cs-unreach"
                error={errors.unreachableAfter}
                hint="Failed scans in a row before the endpoint counts as unreachable"
              >
                <NumberInput id="cs-unreach" value={draft.unreachableAfter} onChange={(v) => set('unreachableAfter', v)} min={1} max={50} suffix="scans" />
              </Field>
              <Field label={<Changed on={changed('historyDays')}>Keep scan history</Changed>} htmlFor="cs-history" error={errors.historyDays}>
                <NumberInput id="cs-history" value={draft.historyDays} onChange={(v) => set('historyDays', v)} min={1} max={3650} suffix="days" />
              </Field>
            </FormGrid>
          </FormSection>

          <FormSection
            title="Expiry alerts"
            description="Crossing a threshold raises an alert on the endpoint's service and each later one escalates it. The last threshold, and expiry itself, are critical."
          >
            <FormGrid>
              <Field
                label={<Changed on={changed('thresholds')}>Certificate thresholds</Changed>}
                htmlFor="cs-th"
                error={errors.thresholdsText}
                hint="Days before expiry, comma separated (up to 8)"
              >
                <Input id="cs-th" mono value={draft.thresholdsText} onChange={(e) => set('thresholdsText', e.target.value)} placeholder="30, 14, 7, 1" />
              </Field>
              <Field
                label={<Changed on={changed('domainThresholds')}>Domain registration thresholds</Changed>}
                htmlFor="cs-dth"
                error={errors.domainThresholdsText}
                hint="Days before the registration lapses"
              >
                <Input id="cs-dth" mono value={draft.domainThresholdsText} onChange={(e) => set('domainThresholdsText', e.target.value)} placeholder="60, 30, 14, 7" />
              </Field>
              <Field label={<Changed on={changed('defaultServiceId')}>Default service</Changed>} htmlFor="cs-svc" hint="Paged for endpoints and domains that have no service">
                <Select id="cs-svc" value={draft.defaultServiceId ?? ''} onChange={(e) => set('defaultServiceId', e.target.value || null)} options={services} />
              </Field>
              <Field
                label={<Changed on={changed('renewalWindowDays')}>Renewal window</Changed>}
                htmlFor="cs-renew"
                error={errors.renewalWindowDays}
                hint="A new certificate this close to the old one's expiry is a planned renewal; earlier swaps are flagged"
              >
                <NumberInput id="cs-renew" value={draft.renewalWindowDays} onChange={(v) => set('renewalWindowDays', v)} min={1} max={365} suffix="days" />
              </Field>
            </FormGrid>
          </FormSection>

          <FormSection title="Trust and grading" description="Policies that page the owning service, on top of expiry.">
            <Toggle
              checked={draft.pageOnTrustFailure}
              onChange={(v) => set('pageOnTrustFailure', v)}
              label={<Changed on={changed('pageOnTrustFailure')}>Page when a certificate stops validating</Changed>}
              description="Untrusted or incomplete chain, hostname mismatch, revocation. Clients are already failing when this fires."
            />
            <Field
              label={<Changed on={changed('minGrade')}>Alert when the grade falls below</Changed>}
              htmlFor="cs-grade"
              hint="Weak protocols, ciphers or keys that push an endpoint under this grade raise a warning alert"
              className="max-w-xs"
            >
              <Select
                id="cs-grade"
                value={draft.minGrade ?? ''}
                onChange={(e) => set('minGrade', (e.target.value || null) as CertGrade | null)}
                options={[{ value: '', label: 'Never' }, ...CERT_GRADES.filter((g) => g !== 'F').map((g) => ({ value: g, label: `Grade ${g}` }))]}
              />
            </Field>
            <Field
              label={<Changed on={changed('extraCaPem')}>Internal certificate authorities</Changed>}
              htmlFor="cs-ca"
              hint={`PEM root certificates trusted in addition to the public store, for internal PKI${caCount(draft.extraCaPem)}. Saving a change rescans every enabled endpoint.`}
            >
              <Textarea
                id="cs-ca"
                mono
                rows={draft.extraCaPem ? 8 : 4}
                value={draft.extraCaPem}
                onChange={(e) => set('extraCaPem', e.target.value)}
                placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'}
                className="text-[11px]"
              />
            </Field>
          </FormSection>

          <FormSection title="Notices" description="Informational messages that do not page: unexpected certificate changes and certificate transparency findings.">
            <Toggle
              checked={draft.notifyOnChange}
              onChange={(v) => set('notifyOnChange', v)}
              label={<Changed on={changed('notifyOnChange')}>Send notices</Changed>}
              description="Replacements outside the renewal window, issuer and key changes, broken trust, grade drops and new CT entries to review."
            />
            <Field
              label={<Changed on={changed('noticeChannelIds')}>Notice channels</Changed>}
              aside={
                <Link to="/channels" className="text-[11px] text-accent-300 hover:text-accent-200">
                  Manage channels
                </Link>
              }
              hint={channelOptions.length ? undefined : 'No notification channels yet.'}
            >
              <MultiSelect
                options={channelOptions}
                value={draft.noticeChannelIds}
                onChange={(v) => set('noticeChannelIds', v)}
                placeholder="Choose channels…"
                emptyText="No channels"
                disabled={!admin || !draft.notifyOnChange}
              />
            </Field>
          </FormSection>

          <FormSection title="Discovery" description="Keep the inventory in sync with what you already monitor.">
            <Toggle
              checked={draft.autoDiscover}
              onChange={(v) => set('autoDiscover', v)}
              label={<Changed on={changed('autoDiscover')}>Discover endpoints from monitors</Changed>}
              description="HTTPS, TLS and TLS-enabled TCP monitors, API tests and browser tests add their hosts to the inventory, owned by the monitor's service."
            />
            <Toggle
              checked={draft.autoDiscoverDomains}
              onChange={(v) => set('autoDiscoverDomains', v)}
              label={<Changed on={changed('autoDiscoverDomains')}>Track the registrable domain of every endpoint</Changed>}
              description="shop.acme.com adds acme.com to Domains for registration and CT monitoring."
            />
          </FormSection>

          <FormSection title="Domain registration" description="Expiry, registrar, registry status and nameservers from RDAP, the successor to WHOIS.">
            <Toggle checked={draft.rdapEnabled} onChange={(v) => set('rdapEnabled', v)} label={<Changed on={changed('rdapEnabled')}>Look up domain registrations</Changed>} />
            <div className={clsx('flex flex-col gap-4', !draft.rdapEnabled && 'opacity-50')}>
              <FormGrid>
                <Field label={<Changed on={changed('rdapIntervalHours')}>Check every</Changed>} htmlFor="cs-rdap-int" error={errors.rdapIntervalHours}>
                  <NumberInput id="cs-rdap-int" value={draft.rdapIntervalHours} onChange={(v) => set('rdapIntervalHours', v)} min={1} max={168} suffix="hours" />
                </Field>
                <Field
                  label={<Changed on={changed('rdapBootstrapUrl')}>Bootstrap registry</Changed>}
                  htmlFor="cs-rdap-url"
                  error={errors.rdapBootstrapUrl}
                  hint="IANA's map of top-level domains to RDAP servers"
                >
                  <Input id="cs-rdap-url" mono value={draft.rdapBootstrapUrl} onChange={(e) => set('rdapBootstrapUrl', e.target.value)} />
                </Field>
              </FormGrid>
            </div>
          </FormSection>

          <FormSection title="Certificate transparency" description="Public logs of every certificate issued. Opsvorn polls them for domains with the CT watch on.">
            <Toggle checked={draft.ctEnabled} onChange={(v) => set('ctEnabled', v)} label={<Changed on={changed('ctEnabled')}>Poll certificate transparency logs</Changed>} />
            <div className={clsx(!draft.ctEnabled && 'opacity-50')}>
              <FormGrid>
                <Field label={<Changed on={changed('ctIntervalHours')}>Poll every</Changed>} htmlFor="cs-ct-int" error={errors.ctIntervalHours}>
                  <NumberInput id="cs-ct-int" value={draft.ctIntervalHours} onChange={(v) => set('ctIntervalHours', v)} min={1} max={168} suffix="hours" />
                </Field>
                <Field label={<Changed on={changed('ctBaseUrl')}>Search service</Changed>} htmlFor="cs-ct-url" error={errors.ctBaseUrl} hint="A crt.sh-compatible search endpoint">
                  <Input id="cs-ct-url" mono value={draft.ctBaseUrl} onChange={(e) => set('ctBaseUrl', e.target.value)} />
                </Field>
              </FormGrid>
            </div>
          </FormSection>
        </fieldset>
      </Card>
    </div>
  );
}
