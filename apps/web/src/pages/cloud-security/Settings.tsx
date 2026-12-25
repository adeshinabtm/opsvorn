import { clsx } from 'clsx';
import { BellRing, Cloud, History, Plus, RefreshCw, Settings2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { POSTURE_SEVERITIES, type PostureAccount, type PostureScan, type PostureSettings, type PostureSeverity } from '@shared/posture';
import { EmptyState, LoadingState, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, NumberInput, Select, Toggle } from '../../components/form';
import { Badge, Button, ButtonLink, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { postureApi, useAccounts, usePostureSettings, useScans, type AccountPatch, type ScanResponse } from './api';
import { AccountStatusBadge, BASE, CspmHeader, formatScore, ProviderBadge, scoreText, SEVERITY_META } from './parts';

export default function Settings() {
  useDocumentTitle('Settings · Cloud security');
  const canAdmin = useCan('admin');
  return (
    <>
      <CspmHeader
        section="settings"
        actions={
          canAdmin && (
            <ButtonLink to="/data-sources/cloud" variant="secondary" icon={<Plus />}>
              Connect an account
            </ButtonLink>
          )
        }
      />
      <div className="flex flex-col gap-4">
        <AccountsCard />
        <div className="grid gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <PolicyCard />
          <ScansCard />
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------------ accounts

function AccountsCard() {
  const accounts = useAccounts();
  const services = useServices();
  const canAdmin = useCan('admin');
  const canScan = useCan('responder');
  const patch = useAction((v: { id: string; body: AccountPatch }) => postureApi.patchAccount(v.id, v.body), {
    invalidate: ['posture'],
    success: (a: PostureAccount, v) =>
      v.body.enabled === false ? `Stopped scanning ${a.name}; its findings are resolved` : v.body.enabled ? `Scanning ${a.name}; the first scan starts within a minute` : `Updated ${a.name}`,
  });
  const scan = useAction((a: PostureAccount) => postureApi.scanAccount(a.id), {
    invalidate: ['posture'],
    success: (r: ScanResponse, a) =>
      'running' in r
        ? `Scanning ${a.name}; results appear when it finishes`
        : `Scanned ${a.name}: ${pluralize(r.resources, 'resource')}, ${r.newFindings} new and ${r.resolvedFindings} resolved findings`,
  });
  const serviceOptions = useMemo(() => (services.data ?? []).map((s) => ({ value: s.id, label: s.name })), [services.data]);
  return (
    <SectionCard
      title="Accounts"
      icon={<Cloud />}
      description="Cloud accounts and Kubernetes clusters connected under Data sources. Pages for an account's findings go to its service unless a resource's service tag names another."
      bodyClassName=""
    >
      <QueryState query={accounts}>
        {(list) =>
          list.length ? (
            <Table className="[&>table]:table-fixed [&>table]:min-w-[69rem]">
              <THead>
                <TH>Account</TH>
                <TH className="w-28">Status</TH>
                <TH className="w-24 text-right">Resources</TH>
                <TH className="w-16 text-right">Open</TH>
                <TH className="w-16 text-right">Score</TH>
                <TH priority={3} className="w-32">Last scan</TH>
                <TH className="w-44">Pages go to</TH>
                <TH className="w-36">Owner</TH>
                <TH className="w-[168px]">Scanning</TH>
              </THead>
              <tbody>
                {list.map((a) => (
                  <TR key={a.id}>
                    <TD>
                      <div className="flex min-w-0 items-center gap-2">
                        <ProviderBadge provider={a.provider} className="shrink-0" />
                        <Link to={`${BASE}/findings?account=${a.id}`} className="truncate text-[13px] font-medium text-zinc-100 hover:underline" title={a.name}>
                          {a.name}
                        </Link>
                      </div>
                      <div className="truncate font-mono text-[11px] text-zinc-500" title={a.externalId ?? undefined}>
                        {a.kind === 'kubernetes' ? 'Kubernetes cluster' : (a.externalId ?? '—')}
                      </div>
                    </TD>
                    <TD>
                      <AccountStatusBadge account={a} />
                    </TD>
                    <TD className="tabular text-right text-xs">
                      <Link to={`${BASE}/inventory?account=${a.id}`} className="text-zinc-300 hover:underline">
                        {formatNumber(a.resourceCount)}
                      </Link>
                    </TD>
                    <TD className="tabular text-right text-xs">
                      <Link to={`${BASE}/findings?account=${a.id}`} className={a.openFindings ? 'text-rose-300 hover:underline' : 'text-zinc-500 hover:underline'}>
                        {formatNumber(a.openFindings)}
                      </Link>
                    </TD>
                    <TD className={clsx('tabular text-right text-xs font-medium', scoreText(a.score))}>{formatScore(a.score)}</TD>
                    <TD priority={3} className="text-xs text-zinc-400">
                      <div title={a.lastDurationMs !== null ? `The last scan took ${formatDuration(a.lastDurationMs)}` : undefined}>
                        <RelativeTime value={a.lastScanAt} fallback="Never" />
                      </div>
                      {a.enabled && a.nextScanAt && (
                        <div className="truncate text-[11px] text-zinc-600">
                          next <RelativeTime value={a.nextScanAt} />
                        </div>
                      )}
                    </TD>
                    <TD>
                      <Select
                        inputSize="sm"
                        value={a.serviceId ?? ''}
                        disabled={!canAdmin || patch.isPending}
                        placeholder="Default service"
                        options={serviceOptions}
                        onChange={(e) => patch.mutate({ id: a.id, body: { serviceId: e.target.value || null } })}
                        aria-label={`Service for ${a.name}`}
                      />
                    </TD>
                    <TD>
                      <OwnerInput account={a} disabled={!canAdmin} onSave={(owner) => patch.mutate({ id: a.id, body: { owner } })} />
                    </TD>
                    <TD>
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex" title={a.enabled ? 'Scanned on the schedule' : 'Scanning is off'}>
                          <Toggle size="sm" checked={a.enabled} disabled={!canAdmin || patch.isPending} onChange={(enabled) => patch.mutate({ id: a.id, body: { enabled } })} />
                        </span>
                        {canScan && (
                          <Button
                            size="xs"
                            variant="secondary"
                            icon={<RefreshCw className={clsx(a.status === 'scanning' && 'animate-spin')} />}
                            disabled={!a.enabled || a.status === 'scanning'}
                            loading={scan.isPending && scan.variables?.id === a.id}
                            onClick={() => scan.mutate(a)}
                            title={a.enabled ? undefined : 'Enable scanning first'}
                          >
                            Scan now
                          </Button>
                        )}
                      </div>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState
              icon={<Cloud />}
              title="No accounts connected"
              description="Connect an AWS, Google Cloud or Azure account, or a Kubernetes cluster, under Data sources. Its resources are collected and checked on every scan."
              action={
                <ButtonLink to="/data-sources/cloud" variant="primary" icon={<Plus />}>
                  Connect an account
                </ButtonLink>
              }
            />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

/** Saves when the field loses focus or on Enter. */
function OwnerInput({ account, disabled, onSave }: { account: PostureAccount; disabled: boolean; onSave: (owner: string | null) => void }) {
  const [value, setValue] = useState(account.owner ?? '');
  useEffect(() => setValue(account.owner ?? ''), [account.owner]);
  const commit = () => {
    const next = value.trim() || null;
    if (next !== account.owner) onSave(next);
  };
  return (
    <Input
      inputSize="sm"
      value={value}
      disabled={disabled}
      placeholder="team or person"
      maxLength={200}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      aria-label={`Owner of ${account.name}`}
    />
  );
}

const formatDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

// -------------------------------------------------------------------------------------- policy

const INTERVALS = [
  [15, 'Every 15 minutes'],
  [30, 'Every 30 minutes'],
  [60, 'Every hour'],
  [180, 'Every 3 hours'],
  [360, 'Every 6 hours'],
  [720, 'Every 12 hours'],
  [1440, 'Daily'],
  [10_080, 'Weekly'],
] as const;

const thresholdOptions = (off: string) => [
  { value: 'off', label: off },
  ...POSTURE_SEVERITIES.filter((s) => s !== 'info').map((s) => ({ value: s, label: s === 'critical' ? 'Critical only' : `${SEVERITY_META[s].label} and above` })),
];

const HOURS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00 UTC` }));

function PolicyCard() {
  const settings = usePostureSettings();
  return (
    <SectionCard title="Alerting and scanning" icon={<BellRing />} description="Applies to every account.">
      {settings.isLoading ? <LoadingState /> : <QueryState query={settings}>{(s) => <PolicyForm key={JSON.stringify(s)} initial={s} />}</QueryState>}
    </SectionCard>
  );
}

function PolicyForm({ initial }: { initial: PostureSettings }) {
  const canAdmin = useCan('admin');
  const services = useServices();
  const channels = useChannels();
  const [d, setD] = useState<PostureSettings>(initial);
  const set = <K extends keyof PostureSettings>(key: K, value: PostureSettings[K]) => setD((prev) => ({ ...prev, [key]: value }));
  const changed = (Object.keys(d) as Array<keyof PostureSettings>).filter((k) => JSON.stringify(d[k]) !== JSON.stringify(initial[k]));
  const save = useAction(() => postureApi.saveSettings(Object.fromEntries(changed.map((k) => [k, d[k]]))), {
    invalidate: ['posture'],
    success: 'Cloud security settings saved',
  });
  const intervalOptions = INTERVALS.some(([m]) => m === d.scanIntervalMinutes)
    ? INTERVALS.map(([m, label]) => ({ value: String(m), label }))
    : [...INTERVALS.map(([m, label]) => ({ value: String(m), label })), { value: String(d.scanIntervalMinutes), label: `Every ${pluralize(d.scanIntervalMinutes, 'minute')}` }];
  const noChannels = !d.channelIds.length;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <fieldset disabled={!canAdmin} className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Page on-call for" hint="New findings at this severity open an alert and page.">
            <Select value={d.pageMinSeverity} onChange={(e) => set('pageMinSeverity', e.target.value as PostureSeverity | 'off')} options={thresholdOptions('Never page')} />
          </Field>
          <Field label="Notify channels for" hint={noChannels ? 'Pick channels below to send notices.' : 'Findings below the paging threshold.'}>
            <Select value={d.notifyMinSeverity} onChange={(e) => set('notifyMinSeverity', e.target.value as PostureSeverity | 'off')} options={thresholdOptions('Never notify')} />
          </Field>
        </div>
        <Field label="Default service" hint="Pages go to the service named by a resource's service tag, then the account's service, then this one.">
          <Select
            value={d.defaultServiceId ?? ''}
            onChange={(e) => set('defaultServiceId', e.target.value || null)}
            placeholder="None: only tagged or assigned accounts page"
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
        <Field label="Notification channels" hint="Receive finding notices and the daily digest.">
          <MultiSelect
            value={d.channelIds}
            onChange={(v) => set('channelIds', v)}
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            placeholder="Add channels…"
            emptyText="No channels yet: add one under Integrations"
            disabled={!canAdmin}
          />
        </Field>
        <div className="grid items-end gap-3 sm:grid-cols-2">
          <Toggle checked={d.digestEnabled} onChange={(v) => set('digestEnabled', v)} label="Daily digest" description="Score, new and resolved findings, posted once a day." disabled={!canAdmin} />
          <Select value={String(d.digestHour)} onChange={(e) => set('digestHour', Number(e.target.value))} options={HOURS} disabled={!canAdmin || !d.digestEnabled} aria-label="Digest hour" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Scan accounts">
            <Select value={String(d.scanIntervalMinutes)} onChange={(e) => set('scanIntervalMinutes', Number(e.target.value))} options={intervalOptions} />
          </Field>
          <Field label="Keep configuration history" hint="7 to 730 days.">
            <NumberInput value={d.snapshotRetentionDays} min={7} max={730} suffix="days" onChange={(v) => v !== null && set('snapshotRetentionDays', v)} disabled={!canAdmin} />
          </Field>
        </div>
        <Toggle
          checked={d.configChangeEvents}
          onChange={(v) => set('configChangeEvents', v)}
          label="Post configuration changes as events"
          description="Changed resources appear in the event stream with their diff and the findings they opened or resolved."
          disabled={!canAdmin}
        />
      </fieldset>
      {canAdmin ? (
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-3">
          {changed.length > 0 && (
            <Button variant="ghost" onClick={() => setD(initial)}>
              Discard
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!changed.length || d.snapshotRetentionDays < 7 || d.snapshotRetentionDays > 730} loading={save.isPending}>
            Save settings
          </Button>
        </div>
      ) : (
        <p className="text-xs text-zinc-500">Only admins can change these settings.</p>
      )}
    </form>
  );
}

// --------------------------------------------------------------------------------------- scans

const SCAN_STATUS: Record<PostureScan['status'], { label: string; tone: BadgeTone }> = {
  running: { label: 'Running', tone: 'sky' },
  ok: { label: 'Complete', tone: 'emerald' },
  partial: { label: 'Partial', tone: 'amber' },
  error: { label: 'Failed', tone: 'rose' },
};

function ScansCard() {
  const scans = useScans();
  const [open, setOpen] = useState<string | null>(null);
  return (
    <SectionCard title="Recent scans" icon={<History />} description="Scheduled, manual and demo scans across accounts." bodyClassName="">
      <QueryState query={scans}>
        {(list) =>
          list.length ? (
            <Table>
              <THead>
                <TH>Account</TH>
                <TH className="w-24">Result</TH>
                <TH className="w-24 text-right">Resources</TH>
                <TH className="w-28 text-right">New · resolved</TH>
                <TH className="w-20 text-right">Changes</TH>
                <TH className="w-32">Started</TH>
              </THead>
              <tbody>
                {list.slice(0, 20).map((s) => (
                  <ScanRow key={s.id} scan={s} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} />
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<Settings2 />} title="No scans yet" description="Accounts are scanned on the schedule, or now with Scan now." />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function ScanRow({ scan: s, open, onToggle }: { scan: PostureScan; open: boolean; onToggle: () => void }) {
  const meta = SCAN_STATUS[s.status];
  return (
    <>
      <TR onClick={s.errors.length ? onToggle : undefined}>
        <TD className="max-w-[14rem]">
          <div className="truncate text-[13px] text-zinc-200">{s.accountName}</div>
          <div className="text-[11px] text-zinc-500">
            {s.trigger}
            {s.durationMs !== null && ` · ${formatDuration(s.durationMs)}`}
          </div>
        </TD>
        <TD>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          {s.errors.length > 0 && <div className="mt-0.5 text-[10px] text-amber-300/80">{pluralize(s.errors.length, 'error')}</div>}
        </TD>
        <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(s.resources)}</TD>
        <TD className="tabular text-right text-xs">
          <span className={s.newFindings ? 'text-rose-300' : 'text-zinc-500'}>+{s.newFindings}</span>
          <span className="text-zinc-600"> · </span>
          <span className={s.resolvedFindings ? 'text-emerald-300' : 'text-zinc-500'}>−{s.resolvedFindings}</span>
        </TD>
        <TD className="tabular text-right text-xs text-zinc-400">{formatNumber(s.changes)}</TD>
        <TD className="text-xs text-zinc-400">
          <RelativeTime value={s.startedAt} />
        </TD>
      </TR>
      {open && (
        <tr>
          <td colSpan={6} className="border-b border-zinc-800/60 bg-zinc-950/40 px-4 py-2">
            <ul className="flex flex-col gap-1">
              {s.errors.map((e, i) => (
                <li key={i} className="text-xs">
                  <span className="font-mono text-zinc-500">{e.scope}</span> <span className="text-zinc-300">{e.message}</span>
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}
