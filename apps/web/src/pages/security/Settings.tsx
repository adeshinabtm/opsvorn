import { BellRing, FileText, Pencil, Play, Plus, Radio, Settings2, ShieldOff, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { SiemSettings, SiemSeverity, SiemSuppressionEntry } from '@shared/siem';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import {
  useCreateSuppression,
  useDeleteSuppression,
  useRunForwarder,
  useSaveSiemSettings,
  useSiemRules,
  useSiemSettings,
  useSuppressions,
  useUpdateSuppression,
  type SettingsResponse,
  type SuppressionInput,
} from './api';
import { logsUrl, rulePath, SecurityHeader, SEVERITIES_DESC, SEVERITY_STYLE } from './common';

const severityOptions = SEVERITIES_DESC.map((s) => ({ value: s, label: `${SEVERITY_STYLE[s].label} and above` }));

export default function SecuritySettingsPage() {
  useDocumentTitle('Security settings');
  const settings = useSiemSettings();
  return (
    <div>
      <SecurityHeader tab="settings" />
      {settings.error && !settings.data ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : !settings.data ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
            <RoutingCard data={settings.data} />
            <ForwarderCard data={settings.data} />
          </div>
          <SuppressionsCard />
        </div>
      )}
    </div>
  );
}

const fingerprint = (s: SiemSettings) => JSON.stringify({ ...s, channelIds: [...s.channelIds].sort() });

function RoutingCard({ data }: { data: SettingsResponse }) {
  const isAdmin = useCan('admin');
  const services = useServices();
  const channels = useChannels();
  const save = useSaveSiemSettings();
  const [draft, setDraft] = useState<SiemSettings>(data.settings);
  const dirty = fingerprint(draft) !== fingerprint(data.settings);
  useEffect(() => {
    if (!dirty) setDraft(data.settings);
    // Pick up saved changes (including the forwarder toggle) unless the user is editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.settings]);
  const set = <K extends keyof SiemSettings>(k: K, v: SiemSettings[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const service = services.data?.find((s) => s.id === draft.serviceId);

  return (
    <SectionCard
      title="Paging and notifications"
      icon={<BellRing />}
      description="Where signals go. Rules in automatic mode follow these settings; a rule can also always page, only notify, or stay silent."
      actions={
        isAdmin && (
          <div className="flex items-center gap-2">
            {dirty && (
              <Button size="sm" variant="ghost" onClick={() => setDraft(data.settings)}>
                Discard
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              disabled={!dirty}
              loading={save.isPending}
              onClick={() =>
                save.mutate({
                  serviceId: draft.serviceId,
                  pageMinSeverity: draft.pageMinSeverity,
                  channelIds: draft.channelIds,
                  notifyMinSeverity: draft.notifyMinSeverity,
                  evaluationDelaySeconds: draft.evaluationDelaySeconds,
                  signalRetentionDays: draft.signalRetentionDays,
                })
              }
            >
              Save
            </Button>
          </div>
        )
      }
    >
      <fieldset disabled={!isAdmin} className="flex flex-col gap-5">
        <FormGrid cols={2}>
          <Field
            label="Page this on-call service"
            hint={
              service ? (
                <>
                  Its escalation policy decides who is woken up.{' '}
                  <Link to={`/services/${service.id}`} className="text-accent-300 hover:text-accent-200">
                    Open {service.name}
                  </Link>
                </>
              ) : (
                'Signals never page anyone until a service is chosen.'
              )
            }
          >
            <Select
              value={draft.serviceId ?? ''}
              onChange={(e) => set('serviceId', e.target.value || null)}
              options={[{ value: '', label: 'Nobody' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <Field label="Page for" hint="Severity that pages in automatic mode.">
            <Select value={draft.pageMinSeverity} onChange={(e) => set('pageMinSeverity', e.target.value as SiemSeverity)} options={severityOptions} />
          </Field>
          <Field
            label="Notify these channels"
            hint={
              <>
                Signals below the paging severity post here.{' '}
                <Link to="/channels" className="text-accent-300 hover:text-accent-200">
                  Manage channels
                </Link>
              </>
            }
          >
            <MultiSelect
              value={draft.channelIds}
              onChange={(v) => set('channelIds', v)}
              placeholder={channels.data?.length ? 'Choose channels…' : 'No channels yet'}
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            />
          </Field>
          <Field label="Notify for" hint="Lower severities only appear in the signal list.">
            <Select value={draft.notifyMinSeverity} onChange={(e) => set('notifyMinSeverity', e.target.value as SiemSeverity)} options={severityOptions} />
          </Field>
        </FormGrid>
        <div className="border-t border-zinc-800/70 pt-4">
          <div className="mb-3 flex items-center gap-2 text-[12.5px] font-semibold text-zinc-200">
            <Settings2 className="size-3.5 text-zinc-500" /> Evaluation
          </div>
          <FormGrid cols={2}>
            <Field label="Evaluation delay" hint="Rules look at logs this old, so late-arriving logs are still counted. 0–3600 seconds.">
              <NumberInput value={draft.evaluationDelaySeconds} onChange={(v) => set('evaluationDelaySeconds', v ?? 0)} min={0} max={3600} suffix="sec" />
            </Field>
            <Field label="Keep signals for" hint="Archived and open signals older than this are deleted.">
              <NumberInput value={draft.signalRetentionDays} onChange={(v) => set('signalRetentionDays', v ?? 1)} min={1} max={3650} suffix="days" />
            </Field>
          </FormGrid>
        </div>
        {!isAdmin && <p className="text-xs text-zinc-500">Only admins can change security settings.</p>}
      </fieldset>
    </SectionCard>
  );
}

function ForwarderCard({ data }: { data: SettingsResponse }) {
  const isAdmin = useCan('admin');
  const save = useSaveSiemSettings();
  const run = useRunForwarder();
  const f = data.forwarder;
  const now = Date.now();
  return (
    <SectionCard
      title="Audit log forwarder"
      icon={<Radio />}
      description="Mirrors every Opsvorn audit event into logs as source:vigil-audit, so the Opsvorn pack can catch risky admin activity in Opsvorn itself."
    >
      <div className="flex flex-col gap-4">
        <Toggle
          checked={data.settings.auditForwarder}
          disabled={!isAdmin || save.isPending}
          onChange={(v) => save.mutate({ auditForwarder: v })}
          label="Forward the audit log"
          description={data.settings.auditForwarder ? 'New audit events are forwarded every 15 seconds.' : 'Opsvorn pack rules see no logs while this is off.'}
        />
        <DescriptionList
          items={[
            ['Forwarded', <span key="n" className="tabular">{formatNumber(f.forwarded)} events</span>],
            ['Last run', f.lastRunAt ? <RelativeTime key="t" value={f.lastRunAt} /> : 'Never'],
            f.lastError && [
              'Last error',
              <span key="e" className="text-rose-300">
                {f.lastError}
              </span>,
            ],
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && (
            <Button size="sm" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
              Forward now
            </Button>
          )}
          <Link to={logsUrl('source:vigil-audit', now - 7 * 86_400_000, now)} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
            <FileText className="size-3.5" /> View forwarded logs
          </Link>
        </div>
      </div>
    </SectionCard>
  );
}

function SuppressionsCard() {
  const isAdmin = useCan('admin');
  const list = useSuppressions();
  const update = useUpdateSuppression();
  const del = useDeleteSuppression();
  const [editing, setEditing] = useState<SiemSuppressionEntry | 'new' | null>(null);
  const now = Date.now();

  return (
    <SectionCard
      title="Suppressions"
      icon={<ShieldOff />}
      description="Logs matching a suppression never count toward detections: known scanners, the backup robot, an approved pentest."
      actions={
        isAdmin && (
          <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
            New suppression
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      {list.error && !list.data ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <LoadingState />
      ) : list.data.length === 0 ? (
        <EmptyState compact icon={<ShieldOff />} title="No suppressions" description="Rules can also carry their own suppression query in the rule editor." />
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH className="w-48">Applies to</TH>
            <TH>Query</TH>
            <TH className="w-32">Expires</TH>
            <TH className="w-24">Enabled</TH>
            {isAdmin && <TH className="w-20" />}
          </THead>
          <tbody>
            {list.data.map((s) => {
              const expired = s.expiresAt !== null && Date.parse(s.expiresAt) <= now;
              return (
                <TR key={s.id}>
                  <TD>
                    <div className="text-[13px] text-zinc-100">{s.name}</div>
                    {s.reason && <div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{s.reason}</div>}
                    {s.createdBy && <div className="mt-0.5 text-[11px] text-zinc-600">by {s.createdBy.name}</div>}
                  </TD>
                  <TD className="text-xs">
                    {s.ruleId ? (
                      <Link to={rulePath(s.ruleId)} className="text-zinc-300 hover:text-zinc-50">
                        {s.ruleName ?? 'Deleted rule'}
                      </Link>
                    ) : (
                      <span className="text-zinc-400">All rules</span>
                    )}
                  </TD>
                  <TD>
                    <code className="line-clamp-2 min-w-60 font-mono text-[11.5px] break-all text-zinc-300">{s.query}</code>
                  </TD>
                  <TD className="text-xs" title={s.expiresAt ? formatDateTime(s.expiresAt) : undefined}>
                    {s.expiresAt === null ? <span className="text-zinc-500">Never</span> : expired ? <Badge tone="neutral">Expired</Badge> : <RelativeTime value={s.expiresAt} />}
                  </TD>
                  <TD>
                    <Toggle size="sm" checked={s.enabled} disabled={!isAdmin || update.isPending} onChange={(v) => update.mutate({ id: s.id, input: { enabled: v } })} />
                  </TD>
                  {isAdmin && (
                    <TD>
                      <div className="flex items-center justify-end gap-0.5">
                        <Button size="xs" variant="ghost" icon={<Pencil />} aria-label={`Edit ${s.name}`} onClick={() => setEditing(s)} />
                        <Button
                          size="xs"
                          variant="ghost"
                          icon={<Trash2 />}
                          aria-label={`Delete ${s.name}`}
                          onClick={async () => {
                            const ok = await confirmDialog({ title: `Delete “${s.name}”?`, message: 'Matching logs count toward detections again.', confirmLabel: 'Delete', danger: true });
                            if (ok) del.mutate(s.id);
                          }}
                        />
                      </div>
                    </TD>
                  )}
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
      <SuppressionModal entry={editing} onClose={() => setEditing(null)} />
    </SectionCard>
  );
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function SuppressionModal({ entry, onClose }: { entry: SiemSuppressionEntry | 'new' | null; onClose: () => void }) {
  const open = entry !== null;
  return (
    <Modal open={open} onClose={onClose} title={entry === 'new' ? 'New suppression' : 'Edit suppression'} icon={<ShieldOff />} size="lg">
      {open && <SuppressionForm key={entry === 'new' ? 'new' : entry.id} entry={entry === 'new' ? null : entry} onClose={onClose} />}
    </Modal>
  );
}

function SuppressionForm({ entry, onClose }: { entry: SiemSuppressionEntry | null; onClose: () => void }) {
  const rules = useSiemRules();
  const create = useCreateSuppression(onClose);
  const update = useUpdateSuppression(onClose);
  const [name, setName] = useState(entry?.name ?? '');
  const [ruleId, setRuleId] = useState(entry?.ruleId ?? '');
  const [query, setQuery] = useState(entry?.query ?? '');
  const [reason, setReason] = useState(entry?.reason ?? '');
  const [enabled, setEnabled] = useState(entry?.enabled ?? true);
  const [expires, setExpires] = useState(entry?.expiresAt ? toLocalInput(Date.parse(entry.expiresAt)) : '');
  const ruleOptions = useMemo(
    () => [{ value: '', label: 'All rules' }, ...[...(rules.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({ value: r.id, label: r.name }))],
    [rules.data],
  );
  const expiresAt = expires ? new Date(expires).getTime() : null;
  const badExpiry = expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now());
  const ready = name.trim() && query.trim() && !badExpiry;

  const submit = () => {
    if (!ready) return;
    const input: SuppressionInput = { name: name.trim(), ruleId: ruleId || null, query: query.trim(), reason, enabled, expiresAt };
    if (entry) update.mutate({ id: entry.id, input });
    else create.mutate(input);
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FormGrid cols={2}>
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Qualys scanner" maxLength={200} autoFocus />
        </Field>
        <Field label="Applies to">
          <Select value={ruleId} onChange={(e) => setRuleId(e.target.value)} options={ruleOptions} />
        </Field>
      </FormGrid>
      <Field label="Ignore logs matching" required hint="Log search syntax, for example @network.client.ip:198.51.100.0/24 or @usr.name:svc-backup.">
        <Textarea mono rows={3} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="@network.client.ip:198.51.100.23" spellCheck={false} />
      </Field>
      <Field label="Reason">
        <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Weekly authenticated scan, ticket SEC-142" />
      </Field>
      <Field label="Expires" error={badExpiry ? 'Pick a time in the future.' : undefined} hint={!badExpiry ? 'Leave empty to keep the suppression until it is removed.' : undefined}>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} className="w-56" />
          {[
            ['1 day', 1],
            ['7 days', 7],
            ['30 days', 30],
          ].map(([label, days]) => (
            <Button key={label} size="xs" variant="ghost" onClick={() => setExpires(toLocalInput(Date.now() + (days as number) * 86_400_000))}>
              {label as string}
            </Button>
          ))}
          {expires && (
            <Button size="xs" variant="ghost" onClick={() => setExpires('')}>
              Never
            </Button>
          )}
        </div>
      </Field>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      <div className="flex justify-end gap-2 border-t border-zinc-800/70 pt-4">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={!ready} loading={create.isPending || update.isPending}>
          {entry ? 'Save' : 'Create suppression'}
        </Button>
      </div>
    </form>
  );
}
