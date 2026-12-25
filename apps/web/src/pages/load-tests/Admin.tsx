import { clsx } from 'clsx';
import { CircleCheck, Clock, FileCode2, Globe, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR, CopyField } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select, Toggle } from '../../components/form';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { AllowlistEntry, LoadTestSettings, TargetMethod } from '@shared/loadtest';
import { loadApi, useAllowlist, useLoadSettings } from './api';
import { fmtCount, fmtSec } from './util';

const METHOD_LABELS: Record<TargetMethod, string> = { dns: 'DNS TXT record', file: 'Verification file', manual: 'Approved by an admin' };

// ---------------------------------------------------------------- allowlist

export function AllowlistTab() {
  const isAdmin = useCan('admin');
  const query = useAllowlist();
  const [host, setHost] = useState('');
  const [method, setMethod] = useState<TargetMethod>('dns');
  const [note, setNote] = useState('');
  const add = useAction(() => loadApi.addTarget({ host: host.trim(), method, note: note.trim() }), {
    invalidate: ['load-test-allowlist'],
    success: (t) => (t.verified ? `${t.host} can be load tested` : `${t.host} added: publish the proof, then verify`),
    onSuccess: () => {
      setHost('');
      setNote('');
    },
  });
  const verify = useAction((id: string) => loadApi.verifyTarget(id), {
    invalidate: ['load-test-allowlist'],
    success: (t) => (t.verified ? `${t.host} verified` : undefined),
    onSuccess: (t) => {
      if (!t.verified) toastError(t);
    },
  });
  const remove = useAction((id: string) => loadApi.removeTarget(id), { invalidate: ['load-test-allowlist'], success: 'Removed from the allowlist' });

  if (query.isLoading) return <LoadingState />;
  if (query.error && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const { targets, filePath, dnsPrefix } = query.data!;

  return (
    <div className="flex flex-col gap-5">
      <Card className="flex gap-3 p-4 text-[13px] leading-relaxed text-zinc-400">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-400" />
        <div>
          Load tests only send traffic to hosts on this list, so nobody can point Opsvorn at a site they don't run. Every run is checked before it starts and the engine checks
          every request and redirect again. Prove you control a host with a <span className="text-zinc-200">DNS TXT record</span> or a{' '}
          <span className="text-zinc-200">verification file</span>, or have an admin approve internal and staging hosts directly. A host also covers its subdomains; add{' '}
          <code className="text-zinc-300">host:port</code> to allow a single port.
        </div>
      </Card>

      {isAdmin && (
        <SectionCard title="Add a host" icon={<Globe />} description="Paste a hostname or URL. Verification proves you control it; manual approval is for hosts you know are yours.">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (host.trim()) add.mutate();
            }}
          >
            <FormGrid cols={3}>
              <Field label="Host" required>
                <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="shop.example.com or staging.internal:8443" mono />
              </Field>
              <Field label="Proof">
                <Select
                  value={method}
                  onChange={(e) => setMethod(e.target.value as TargetMethod)}
                  options={(['dns', 'file', 'manual'] as const).map((m) => ({ value: m, label: METHOD_LABELS[m] }))}
                />
              </Field>
              <Field label="Note">
                <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Staging checkout, owned by payments" />
              </Field>
            </FormGrid>
            <div>
              <Button type="submit" variant="primary" loading={add.isPending} disabled={!host.trim()}>
                {method === 'manual' ? 'Approve host' : 'Add host'}
              </Button>
            </div>
          </form>
        </SectionCard>
      )}

      <Card>
        {!targets.length ? (
          <EmptyState
            compact
            icon={<ShieldCheck />}
            title="No hosts yet"
            description={isAdmin ? 'Add the hosts your load tests may target.' : 'Ask an admin to add the hosts your load tests target.'}
          />
        ) : (
          <Table>
            <THead>
              <TH>Host</TH>
              <TH>Status</TH>
              <TH className="hidden md:table-cell">Proof</TH>
              <TH className="hidden lg:table-cell">Added</TH>
              <TH className="w-24" />
            </THead>
            <tbody>
              {targets.map((t) => (
                <TargetRow
                  key={t.id}
                  target={t}
                  filePath={filePath}
                  dnsPrefix={dnsPrefix}
                  canEdit={isAdmin}
                  verifying={verify.isPending && verify.variables === t.id}
                  onVerify={() => verify.mutate(t.id)}
                  onRemove={async () => {
                    const ok = await confirmDialog({
                      title: `Remove ${t.host}?`,
                      message: 'Load tests that target it will be refused until it is added again. Runs in progress are not affected.',
                      confirmLabel: 'Remove',
                      danger: true,
                    });
                    if (ok) remove.mutate(t.id);
                  }}
                />
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function toastError(t: AllowlistEntry) {
  toast.error(t.lastError ?? `${t.host} is not verified yet`);
}

function TargetRow({
  target: t,
  filePath,
  dnsPrefix,
  canEdit,
  verifying,
  onVerify,
  onRemove,
}: {
  target: AllowlistEntry;
  filePath: string;
  dnsPrefix: string;
  canEdit: boolean;
  verifying: boolean;
  onVerify: () => void;
  onRemove: () => void;
}) {
  const bare = t.host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return (
    <>
      <TR>
        <TD>
          <div className="font-mono text-[13px] text-zinc-100">{t.host}</div>
          {t.note && <div className="mt-0.5 text-xs text-zinc-500">{t.note}</div>}
        </TD>
        <TD>
          {t.verified ? (
            <Badge tone="emerald" icon={<CircleCheck />}>
              Verified
            </Badge>
          ) : (
            <Badge tone="amber" icon={<Clock />} title={t.lastError ?? undefined}>
              Pending proof
            </Badge>
          )}
          {t.verifiedAt && t.method !== 'manual' && (
            <div className="mt-1 text-xs text-zinc-500">
              <RelativeTime value={t.verifiedAt} />
            </div>
          )}
        </TD>
        <TD className="hidden text-xs text-zinc-400 md:table-cell">{METHOD_LABELS[t.method]}</TD>
        <TD className="hidden text-xs text-zinc-500 lg:table-cell">
          {t.createdByName ?? 'System'} · <RelativeTime value={t.createdAt} />
        </TD>
        <TD className="text-right">
          {canEdit && (
            <div className="flex items-center justify-end gap-1">
              {t.method !== 'manual' && (
                <Button size="xs" variant={t.verified ? 'ghost' : 'secondary'} icon={<RefreshCw />} loading={verifying} onClick={onVerify}>
                  {t.verified ? 'Recheck' : 'Verify'}
                </Button>
              )}
              <IconButton label="Remove" size="sm" onClick={onRemove}>
                <Trash2 />
              </IconButton>
            </div>
          )}
        </TD>
      </TR>
      {!t.verified && (
        <tr className="border-b border-zinc-800/60 bg-zinc-950/40">
          <td colSpan={5} className="px-4 py-3">
            <div className="flex flex-col gap-2 text-xs text-zinc-400">
              {t.method === 'dns' ? (
                <>
                  <span>
                    Add a TXT record on <code className="text-zinc-300">{`${dnsPrefix}.${bare}`}</code> (or on <code className="text-zinc-300">{bare}</code>) with this value, then
                    verify:
                  </span>
                  <CopyField value={`opsvorn-loadtest=${t.token}`} className="max-w-md" />
                </>
              ) : (
                <>
                  <span>
                    Serve this token at <code className="text-zinc-300">{`https://${t.host}${filePath}`}</code> (plain text), then verify:
                  </span>
                  <CopyField value={t.token} className="max-w-md" />
                </>
              )}
              {t.lastError && <span className={clsx('text-amber-300/90')}>Last check: {t.lastError}</span>}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

// ---------------------------------------------------------------- limits

export function SettingsTab() {
  const hosted = useHosted();
  const isOwner = useCan('owner');
  const query = useLoadSettings();
  const [draft, setDraft] = useState<LoadTestSettings | null>(null);
  useEffect(() => {
    if (query.data && !draft) setDraft(query.data.settings);
  }, [query.data, draft]);
  const save = useAction((body: LoadTestSettings) => loadApi.saveSettings(body), {
    invalidate: ['load-test-settings'],
    success: 'Limits saved',
    onSuccess: (r) => setDraft(r.settings),
  });
  const scripts = useAction((on: boolean) => loadApi.saveSettings({ allowScriptsOnServer: on }), {
    invalidate: ['load-test-settings'],
    success: (_r, on) => (on ? 'k6 scripts can run on this server' : 'k6 scripts run only on private locations'),
    onSuccess: (r) => setDraft((cur) => (cur ? { ...cur, allowScriptsOnServer: r.settings.allowScriptsOnServer } : r.settings)),
  });
  const toggleScripts = async (on: boolean) => {
    const ok =
      !on ||
      (await confirmDialog({
        title: 'Run k6 scripts on this server?',
        message:
          'Each virtual user runs in its own isolate with no file, network or process access beyond the k6 API, and with memory and time limits. Isolates are not a security boundary, though: a script that escapes one runs as the Opsvorn server’s user. Allow it only if everyone who can edit load tests is trusted with the server.',
        confirmLabel: 'Allow scripts on this server',
        danger: true,
      }));
    if (ok) scripts.mutate(on);
  };
  if (query.isLoading || (!draft && query.data)) return <LoadingState />;
  if (query.error && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const { ceiling, activeRuns, settings } = query.data!;
  const d = draft!;
  const set = (patch: Partial<LoadTestSettings>) => setDraft({ ...d, ...patch });
  const dirty = JSON.stringify(d) !== JSON.stringify(settings);
  const invalid = !d.maxVus || !d.maxRps || !d.maxDurationSec || d.maxDurationSec < 10 || !d.maxConcurrentRuns;

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <SectionCard
        title="Limits for every run"
        icon={<ShieldCheck />}
        description={
          isOwner
            ? 'Runs that would exceed a limit are refused before they start, and the engine enforces the request rate while they run.'
            : 'Set by the organization owner. Runs that would exceed a limit are refused before they start.'
        }
      >
        <div className="flex flex-col gap-4">
          <FormGrid cols={2}>
            <Field label="Virtual users" hint={`Across all scenarios and locations. Server ceiling: ${fmtCount(ceiling.maxVus)}.`}>
              <NumberInput value={d.maxVus} onChange={(v) => set({ maxVus: v ?? 0 })} min={1} max={ceiling.maxVus} suffix="VUs" disabled={!isOwner} />
            </Field>
            <Field label="Requests per second" hint={`The engine paces requests above it. Ceiling: ${fmtCount(ceiling.maxRps)}/s.`}>
              <NumberInput value={d.maxRps} onChange={(v) => set({ maxRps: v ?? 0 })} min={1} max={ceiling.maxRps} suffix="/s" disabled={!isOwner} />
            </Field>
            <Field label="Duration" hint={`Seconds of load (${fmtSec(d.maxDurationSec)}). Ceiling: ${fmtSec(ceiling.maxDurationSec)}.`}>
              <NumberInput value={d.maxDurationSec} onChange={(v) => set({ maxDurationSec: v ?? 0 })} min={10} max={ceiling.maxDurationSec} suffix="s" disabled={!isOwner} />
            </Field>
            <Field label="Concurrent runs" hint={`${activeRuns} running now. Ceiling: ${ceiling.maxConcurrentRuns}.`}>
              <NumberInput value={d.maxConcurrentRuns} onChange={(v) => set({ maxConcurrentRuns: v ?? 0 })} min={1} max={ceiling.maxConcurrentRuns} disabled={!isOwner} />
            </Field>
          </FormGrid>
          <Toggle
            checked={d.defaultMaxErrorRate !== null}
            onChange={(on) => set({ defaultMaxErrorRate: on ? 50 : null })}
            disabled={!isOwner}
            label="Abort runs that are mostly failing"
            description="Tests that don't set their own limit stop when the error rate over the last 10 seconds passes this percentage, so a broken target isn't hammered for the whole run."
          />
          {d.defaultMaxErrorRate !== null && (
            <Field label="Error rate" className="max-w-48">
              <NumberInput value={d.defaultMaxErrorRate} onChange={(v) => set({ defaultMaxErrorRate: v })} min={1} max={100} suffix="%" disabled={!isOwner} />
            </Field>
          )}
          {isOwner && (
            <div className="flex items-center gap-2">
              <Button variant="primary" disabled={!dirty || invalid} loading={save.isPending} onClick={() => save.mutate(d)}>
                Save limits
              </Button>
              {dirty && (
                <Button variant="ghost" onClick={() => setDraft(settings)}>
                  Reset
                </Button>
              )}
            </div>
          )}
        </div>
      </SectionCard>
      {!hosted && (
        <SectionCard
          title="k6 scripts"
          icon={<FileCode2 />}
          description="Script tests run the JavaScript their authors wrote. Private locations always run them, on your own agents; this server runs them only if you allow it."
        >
          <div className="flex flex-col gap-3">
            <Toggle
              checked={settings.allowScriptsOnServer}
              disabled={!isOwner || scripts.isPending}
              onChange={(on) => void toggleScripts(on)}
              label="Allow k6 scripts on this server"
              description={
                settings.allowScriptsOnServer
                  ? 'Script tests can use this server as a location. Runs still need allowlisted targets and stay within the limits above.'
                  : 'Off: script tests must pick a private location. Flow tests are unaffected.'
              }
            />
            {!isOwner && <p className="text-xs text-zinc-500">Only the organization owner can change this.</p>}
          </div>
        </SectionCard>
      )}
    </div>
  );
}
