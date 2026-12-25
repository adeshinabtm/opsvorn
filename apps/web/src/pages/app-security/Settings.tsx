import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Ban, Bell, Database, Eye, Play, RefreshCw, Send, Settings2, Upload } from 'lucide-react';
import { Badge, Button, Card } from '../../components/ui';
import { CodeBlock, DescriptionList, PageHeader, QueryState, RelativeTime } from '../../components/data';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Toggle, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { appsecApi, useAppsecSettings, useDigestPreview, type AppsecSettings, type AppsecSettingsResponse, type ChannelResult } from './api';
import { AppsecNav, FileDrop, SEVERITIES, SeverityBadge } from './util';

const LICENSE_SUGGESTIONS = ['AGPL-*', 'GPL-*', 'LGPL-*', 'SSPL-1.0', 'BUSL-1.1', 'CC-BY-NC-*', 'EUPL-*', 'OSL-3.0', 'CPAL-1.0', 'Commons-Clause'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SEVERITY_OPTIONS = SEVERITIES.map((s) => ({ value: s, label: `${s[0]!.toUpperCase()}${s.slice(1)} and above` }));

export default function Settings() {
  useDocumentTitle('App security settings');
  const q = useAppsecSettings();
  return (
    <div>
      <PageHeader title="Settings" icon={<Settings2 />} description="Vulnerability data, CVE notices, license policy, attack detection, paging, edge blocking and the weekly digest." />
      <AppsecNav />
      <QueryState query={q}>{(data) => <SettingsForm data={data} />}</QueryState>
    </div>
  );
}

function SettingsForm({ data }: { data: AppsecSettingsResponse }) {
  const typing = useTagDraft();
  const isAdmin = useCan('admin');
  const location = useLocation();
  const [d, setD] = useState<AppsecSettings>(data.settings);
  useEffect(() => setD(data.settings), [data.settings]);
  useEffect(() => {
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [location.hash]);
  const save = useAction((s: AppsecSettings) => appsecApi.saveSettings(s), { invalidate: ['appsec'], success: 'Settings saved' });
  const dirty = JSON.stringify(d) !== JSON.stringify(data.settings);
  const set = <K extends keyof AppsecSettings>(k: K, v: AppsecSettings[K]) => setD((p) => ({ ...p, [k]: v }));
  const det = <K extends keyof AppsecSettings['detection']>(k: K, v: AppsecSettings['detection'][K]) => setD((p) => ({ ...p, detection: { ...p.detection, [k]: v } }));
  const deny = <K extends keyof AppsecSettings['denylist']>(k: K, v: AppsecSettings['denylist'][K]) => setD((p) => ({ ...p, denylist: { ...p.denylist, [k]: v } }));
  const dig = <K extends keyof AppsecSettings['digest']>(k: K, v: AppsecSettings['digest'][K]) => setD((p) => ({ ...p, digest: { ...p.digest, [k]: v } }));
  const ro = !isAdmin;

  return (
    <div className="space-y-4">
      {!isAdmin && <p className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-4 py-2.5 text-[13px] text-zinc-400">Only admins can change these settings.</p>}
      <Card className="p-5">
        <FormSection title="Vulnerability database" description="Packages are matched against OSV advisories. Online mode queries the OSV API and caches results; offline mode uses only advisories you import.">
          <OsvStatus data={data} mode={d.osvMode} />
          <Field label="Source">
            <SegmentedControl
              className="flex-wrap"
              value={d.osvMode}
              onChange={(v) => !ro && set('osvMode', v)}
              options={[
                { value: 'online', label: 'Online (OSV API)' },
                { value: 'offline', label: 'Offline (imported)' },
              ]}
            />
          </Field>
          {d.osvMode === 'online' && (
            <FormGrid>
              <Field label="OSV API URL" hint="Point at a mirror if the server cannot reach api.osv.dev.">
                <Input value={d.osvUrl} onChange={(e) => set('osvUrl', e.target.value)} disabled={ro} mono />
              </Field>
              <Field label="Cache advisories for" hint="Each package is re-queried after this long.">
                <NumberInput value={d.osvCacheHours} onChange={(v) => set('osvCacheHours', v ?? 24)} min={1} max={720} suffix="hours" disabled={ro} />
              </Field>
            </FormGrid>
          )}
          {isAdmin && <OsvActions />}
        </FormSection>

        <span id="cve-notices" className="block scroll-mt-20" />
        <CveNotices
          watch={d.cveNotices}
          channels={data.channels}
          readOnly={ro}
          change={(patch) => set('cveNotices', { ...d.cveNotices, ...patch })}
        />

        <FormSection
          title="License policy"
          description="Packages whose license matches one of these SPDX ids open a license finding. A trailing * matches a family, for example GPL-* matches GPL-2.0-only and GPL-3.0-or-later."
        >
          <Field label="Denied licenses" hint="Saving re-evaluates every service's current inventory.">
            {ro ? (
              <div className="flex flex-wrap gap-1.5">{d.licenseDeny.length ? d.licenseDeny.map((l) => <Badge key={l}>{l}</Badge>) : <span className="text-[13px] text-zinc-500">None</span>}</div>
            ) : (
              <TagInput value={d.licenseDeny} onChange={(v) => set('licenseDeny', v)} suggestions={LICENSE_SUGGESTIONS} placeholder="GPL-* or an SPDX id" max={200} />
            )}
          </Field>
        </FormSection>

        <span id="detection" className="block scroll-mt-20" />
        <FormSection title="Attack detection" description="Every minute Opsvorn inspects new spans (and optionally logs) for injection payloads, scanners and account-takeover patterns.">
          <Toggle checked={d.detection.enabled} onChange={(v) => det('enabled', v)} disabled={ro} label="Detect attacks in traces" description="Inspect HTTP server spans: URL, query, user agent, captured headers and bodies, and response codes." />
          <Toggle
            checked={d.detection.logs}
            onChange={(v) => det('logs', v)}
            disabled={ro || !d.detection.enabled}
            label="Also inspect logs"
            description="Access and application logs that are not attached to a span. Useful for services without tracing."
          />
          <FormGrid cols={4}>
            <Field label="Window" hint="Grouping and behavioral counts.">
              <NumberInput value={d.detection.windowMinutes} onChange={(v) => det('windowMinutes', v ?? 10)} min={1} max={1440} suffix="min" disabled={ro} />
            </Field>
            <Field label="Brute force" hint="Failed logins per IP in the window.">
              <NumberInput value={d.detection.bruteForceThreshold} onChange={(v) => det('bruteForceThreshold', v ?? 20)} min={3} max={100000} suffix="fails" disabled={ro} />
            </Field>
            <Field label="Credential stuffing" hint="Distinct users one IP fails on.">
              <NumberInput value={d.detection.credentialStuffingUsers} onChange={(v) => det('credentialStuffingUsers', v ?? 5)} min={2} max={10000} suffix="users" disabled={ro} />
            </Field>
            <Field label="Auto-resolve after" hint="Quiet time before a signal resolves.">
              <NumberInput value={d.detection.autoResolveHours} onChange={(v) => det('autoResolveHours', v ?? 24)} min={1} max={2160} suffix="hours" disabled={ro} />
            </Field>
          </FormGrid>
          <Field label="Never flag" hint="Addresses or CIDR blocks of your own scanners, health checkers and load balancers.">
            {ro ? (
              <div className="flex flex-wrap gap-1.5">{d.detection.allowlist.length ? d.detection.allowlist.map((v) => <Badge key={v}>{v}</Badge>) : <span className="text-[13px] text-zinc-500">None</span>}</div>
            ) : (
              <TagInput value={d.detection.allowlist} onChange={(v) => det('allowlist', v)} placeholder="10.0.0.0/8" max={500} />
            )}
          </Field>
        </FormSection>

        <span id="paging" className="block scroll-mt-20" />
        <FormSection
          title="Paging"
          description={
            <>
              High-severity signals open an alert on an on-call{' '}
              <Link to="/services" className="text-accent-300 hover:underline">
                service
              </Link>
              , which notifies its escalation policy. One alert per signal; repeats are deduplicated.
            </>
          }
        >
          <FormGrid>
            <Field label="Page" hint={data.services.length ? undefined : 'Create an on-call service first.'}>
              <Select
                value={d.pagingServiceId ?? ''}
                onChange={(e) => set('pagingServiceId', e.target.value || null)}
                disabled={ro}
                options={[{ value: '', label: 'Nobody (signals only)' }, ...data.services.map((s) => ({ value: s.id, label: s.name }))]}
              />
            </Field>
            <Field label="For signals that are">
              <Select value={d.pageSeverity} onChange={(e) => set('pageSeverity', e.target.value as AppsecSettings['pageSeverity'])} disabled={ro || !d.pagingServiceId} options={SEVERITY_OPTIONS} />
            </Field>
          </FormGrid>
        </FormSection>

        <span id="denylist" className="block scroll-mt-20" />
        <FormSection
          title="Edge blocking"
          description={
            <>
              Proxies poll the{' '}
              <Link to="/app-security/denylist" className="text-accent-300 hover:underline">
                denylist
              </Link>{' '}
              feed and deny listed addresses. Opsvorn never blocks traffic itself.
            </>
          }
        >
          <Toggle checked={d.denylist.enabled} onChange={(v) => deny('enabled', v)} disabled={ro} label="Serve the denylist" description="When off, the feed returns an empty list, so proxies stop blocking without a config change." />
          <Toggle
            checked={d.denylist.autoBlock}
            onChange={(v) => deny('autoBlock', v)}
            disabled={ro || !d.denylist.enabled}
            label="Block attackers automatically"
            description="Add the source address of new signals at or above the severity below. Private addresses are never auto-blocked."
          />
          <FormGrid>
            <Field label="Auto-block signals that are">
              <Select
                value={d.denylist.autoBlockSeverity}
                onChange={(e) => deny('autoBlockSeverity', e.target.value as AppsecSettings['pageSeverity'])}
                disabled={ro || !d.denylist.autoBlock}
                options={SEVERITY_OPTIONS}
              />
            </Field>
            <Field label="Block for">
              <NumberInput value={d.denylist.autoBlockMinutes} onChange={(v) => deny('autoBlockMinutes', v ?? 1440)} min={5} max={129600} suffix="min" disabled={ro || !d.denylist.autoBlock} />
            </Field>
          </FormGrid>
        </FormSection>

        <span id="digest" className="block scroll-mt-20" />
        <FormSection title="Weekly digest" description="A summary of new and fixed findings, top risks, attacks and API changes, sent to notification channels.">
          <Toggle checked={d.digest.enabled} onChange={(v) => dig('enabled', v)} disabled={ro} label="Send the weekly digest" />
          <Field
            label="Channels"
            aside={
              <Link to="/channels" className="text-xs text-accent-300 hover:underline">
                Manage channels
              </Link>
            }
            hint={data.channels.length ? undefined : 'No notification channels yet.'}
          >
            <MultiSelect
              value={d.digest.channelIds}
              onChange={(v) => dig('channelIds', v)}
              disabled={ro}
              placeholder="Choose channels"
              emptyText="No channels"
              options={data.channels.map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            />
          </Field>
          <FormGrid>
            <Field label="Day">
              <Select value={String(d.digest.dayOfWeek)} onChange={(e) => dig('dayOfWeek', Number(e.target.value))} disabled={ro} options={DAYS.map((day, i) => ({ value: String(i), label: day }))} />
            </Field>
            <Field label="Time" hint="Server time.">
              <Select
                value={String(d.digest.hour)}
                onChange={(e) => dig('hour', Number(e.target.value))}
                disabled={ro}
                options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00` }))}
              />
            </Field>
          </FormGrid>
          <DigestActions lastSentAt={data.status.digest.lastSentAt} canSend={isAdmin && data.settings.digest.channelIds.length > 0} />
        </FormSection>

        {isAdmin && (
          <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-4">
            {dirty && <span className="mr-auto text-xs text-amber-300">Unsaved changes</span>}
            <Button variant="ghost" disabled={!dirty} onClick={() => setD(data.settings)}>
              Reset
            </Button>
            <Button variant="primary" disabled={!dirty && !typing} loading={save.isPending} onClick={() => save.mutate(d)}>
              Save settings
            </Button>
          </div>
        )}
      </Card>
      <ScannerCard data={data} />
    </div>
  );
}

type Watch = AppsecSettings['cveNotices'];

function CveNotices({ watch, channels, readOnly, change }: {
  watch: Watch;
  channels: AppsecSettingsResponse['channels'];
  readOnly: boolean;
  change: (patch: Partial<Watch>) => void;
}) {
  const preview = useAction(() => appsecApi.previewCves({ minSeverity: watch.minSeverity, keywords: watch.keywords }));
  const available = channels.filter((c) => c.acceptsNotices);
  const inactive = watch.channelIds.filter((id) => !available.some((c) => c.id === id));
  return (
    <FormSection title="CVE notices" description="Follow published security advisories in your workspace’s OSV catalog. A notice does not mean your system is affected.">
      <Toggle label="Notify my team about new CVEs" checked={watch.enabled} disabled={readOnly} onChange={(enabled) => change({ enabled })} />
      <Field label="Minimum severity" htmlFor="cve-severity">
        <Select id="cve-severity" disabled={readOnly || preview.isPending} value={watch.minSeverity}
          options={[...SEVERITY_OPTIONS, { value: 'all', label: 'All, including unscored' }]}
          onChange={(e) => {
            const minSeverity = [...SEVERITIES, 'all' as const].find((s) => s === e.target.value);
            if (minSeverity) change({ minSeverity });
            preview.reset();
          }} />
      </Field>
      <Field label="CVE IDs or title keywords" hint="Press Enter after each term. Match any term, ignoring case. Leave empty for all notices at this severity.">
        {readOnly ? <span className="text-sm text-zinc-300">{watch.keywords.join(', ') || 'All titles'}</span> :
          <TagInput value={watch.keywords} onChange={(keywords) => { change({ keywords }); preview.reset(); }} max={20} placeholder="Add a product or CVE ID…" />}
      </Field>
      <Field label="CVE notification channels" aside={<Link to="/channels" className="text-xs text-accent-300 hover:underline">Manage channels</Link>}
        hint="Choose email, SMS, chat or webhooks. Use only recipients who opted in. Carrier charges may apply."
        error={watch.enabled && !watch.channelIds.length ? 'Select at least one enabled channel.' : undefined}>
        <MultiSelect
          value={watch.channelIds} onChange={(channelIds) => change({ channelIds })} disabled={readOnly}
          placeholder="Choose CVE channels" emptyText="Create or enable a non-paging channel first"
          options={available.map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
        />
      </Field>
      {inactive.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-amber-300">
          {pluralize(inactive.length, 'selected channel')} unavailable.
          {!readOnly && <Button size="xs" onClick={() => change({ channelIds: watch.channelIds.filter((id) => !inactive.includes(id)) })}>Remove unavailable</Button>}
        </div>
      )}
      <p className="text-xs leading-relaxed text-zinc-400">
        Saving with notices enabled includes the last seven days of publications. Opsvorn checks every 15 minutes, groups up to five new IDs per channel per check and skips repeats. No voice calls.
      </p>
      {!readOnly && (
        <div className="space-y-3">
          <Button size="sm" icon={<Eye />} loading={preview.isPending} onClick={() => preview.mutate()}>Preview CVE notices</Button>
          {preview.data && (
            <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-xs" role="status">
              <p className="text-zinc-300">{pluralize(preview.data.total, 'matching CVE')} published in the last 7 days. Preview includes previously sent IDs. Nothing sent.</p>
              {preview.data.items.map((item) => (
                <div key={item.id} className="flex flex-wrap items-center gap-2">
                  <Link className="font-mono text-accent-300 hover:underline" to={`/app-security/vulnerabilities/${item.id}`}>{item.id}</Link>
                  <SeverityBadge severity={item.severity} />
                  <RelativeTime value={item.published} />
                </div>
              ))}
              {preview.data.total > preview.data.items.length && <p>Showing the first {pluralize(preview.data.items.length, 'match', 'matches')}.</p>}
            </div>
          )}
        </div>
      )}
    </FormSection>
  );
}

function OsvStatus({ data, mode }: { data: AppsecSettingsResponse; mode: AppsecSettings['osvMode'] }) {
  const osv = data.status.osv;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5 text-[13px]">
      <span className="flex items-center gap-1.5 text-zinc-300">
        <Database className="size-3.5 text-zinc-500" />
        {formatNumber(osv.vulns)} advisories
      </span>
      {mode === 'online' && <span className="text-zinc-400">{pluralize(osv.cached, 'package')} cached</span>}
      <span className="text-zinc-400">
        Last sync <RelativeTime value={osv.lastSyncAt} fallback="never" />
      </span>
      {osv.lastError && (
        <span className="min-w-0 basis-full truncate text-xs text-rose-300" title={osv.lastError}>
          {osv.lastError}
        </span>
      )}
    </div>
  );
}

function OsvActions() {
  const [file, setFile] = useState<File | null>(null);
  const sync = useAction(() => appsecApi.osvSync(), {
    invalidate: ['appsec'],
    success: (r) => (r.error ? '' : `Checked ${pluralize(r.packages, 'package')} across ${pluralize(r.services, 'service')}: ${r.findings.opened} new, ${r.findings.fixed} fixed`),
    onSuccess: (r) => r.error && toast.error(`OSV sync failed: ${r.error}`),
  });
  const importer = useAction((f: File) => appsecApi.osvImport(f), {
    invalidate: ['appsec'],
    success: (r) => `Imported ${pluralize(r.imported, 'advisory', 'advisories')}${r.skipped ? ` (${r.skipped} skipped)` : ''}; ${pluralize(r.sync.findings.opened, 'new finding')}`,
    onSuccess: () => setFile(null),
  });
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[auto_minmax(0,1fr)] lg:items-start">
      <Button icon={<RefreshCw />} loading={sync.isPending} onClick={() => sync.mutate()}>
        Re-check all services
      </Button>
      <div className="space-y-2">
        <FileDrop
          compact
          file={file}
          onFile={setFile}
          accept=".zip,.json"
          maxBytes={200 * 1024 * 1024}
          hint={
            <>
              Import an OSV export for air-gapped servers, for example{' '}
              <span className="font-mono wrap-anywhere">osv-vulnerabilities.storage.googleapis.com/npm/all.zip</span>, or a single advisory JSON.
            </>
          }
        />
        {file && (
          <div className="flex justify-end">
            <Button size="sm" variant="primary" icon={<Upload />} loading={importer.isPending} onClick={() => importer.mutate(file)}>
              Import {file.name}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function DigestActions({ lastSentAt, canSend }: { lastSentAt: string | null; canSend: boolean }) {
  const [open, setOpen] = useState(false);
  const preview = useDigestPreview(open);
  const [results, setResults] = useState<ChannelResult[] | null>(null);
  const send = useAction(() => appsecApi.sendDigest(), {
    invalidate: ['appsec'],
    success: (r) => {
      const ok = r.results.filter((x) => x.ok).length;
      return ok ? `Digest sent to ${pluralize(ok, 'channel')}` : '';
    },
    onSuccess: (r) => {
      setResults(r.results);
      if (!r.results.some((x) => x.ok)) toast.error('The digest was not delivered to any channel');
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        icon={<Eye />}
        onClick={() => {
          setResults(null);
          setOpen(true);
        }}
      >
        Preview
      </Button>
      <span className="text-xs text-zinc-500">
        Last sent <RelativeTime value={lastSentAt} fallback="never" />
      </span>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        size="lg"
        icon={<Bell />}
        title="Weekly digest preview"
        description="What channels receive right now. Notification channels format it for their platform."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
            {canSend && (
              <Button variant="primary" icon={<Send />} loading={send.isPending} onClick={() => send.mutate()}>
                Send now
              </Button>
            )}
          </>
        }
      >
        <QueryState query={preview}>
          {(p) => (
            <div className="space-y-3">
              <div className="text-sm font-semibold text-zinc-100">{p.title}</div>
              <CodeBlock code={p.text} wrap />
              {p.fields.length > 0 && <DescriptionList items={p.fields.map((f) => [f.name, <span className="whitespace-pre-wrap">{f.value}</span>])} />}
              {results && (
                <ul className="space-y-1 border-t border-zinc-800 pt-3 text-[13px]">
                  {results.map((r) => (
                    <li key={r.channelId} className="flex items-center gap-2">
                      <Badge tone={r.ok ? 'emerald' : r.skipped ? 'neutral' : 'rose'}>{r.ok ? 'Sent' : r.skipped ? 'Skipped' : 'Failed'}</Badge>
                      <span className="text-zinc-200">{r.name}</span>
                      {r.error && <span className="truncate text-xs text-rose-300">{r.error}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </QueryState>
      </Modal>
    </div>
  );
}

function ScannerCard({ data }: { data: AppsecSettingsResponse }) {
  const isAdmin = useCan('admin');
  const s = data.status.scanner;
  const run = useAction(() => appsecApi.runScanner(), {
    invalidate: ['appsec'],
    success: (r) =>
      `Inspected ${pluralize(r.spans, 'span')} and ${pluralize(r.logs, 'log')}: ${pluralize(r.detections, 'detection')}, ${pluralize(r.signalsOpened, 'new signal')}${r.paged ? `, ${r.paged} paged` : ''}${r.blocked ? `, ${r.blocked} blocked` : ''}`,
  });
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[13px] font-semibold text-zinc-100">Background scanner</h3>
          <p className="mt-1 text-xs text-zinc-500">Runs every minute. It also builds the API inventory and records the dependencies services report at runtime.</p>
        </div>
        {isAdmin && (
          <Button icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
            Run now
          </Button>
        )}
      </div>
      <DescriptionList
        className="mt-4"
        items={[
          ['Last run', s.lastRunAt ? <span title={formatDateTime(s.lastRunAt)}><RelativeTime value={s.lastRunAt} /></span> : 'Never'],
          ['Spans read up to', s.spansWatermark ? formatDateTime(s.spansWatermark, { second: '2-digit' }) : '—'],
          ['Logs read up to', s.logsWatermark ? `#${formatNumber(s.logsWatermark)}` : '—'],
          s.lastError ? ['Last error', <span className="text-rose-300">{s.lastError}</span>] : null,
          !data.settings.detection.enabled ? ['Detection', <span className="flex items-center gap-1.5 text-amber-300"><Ban className="size-3.5" />Off: only the API inventory is built</span>] : null,
        ]}
      />
    </Card>
  );
}
