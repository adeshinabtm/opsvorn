// The query editor's Safety tab: confirmation, role gate, approval and timeout.
import { APP_LIMITS, type AppQuery, type AppQueryApproval, type AppQueryConfirm, type ProviderKind } from '@shared/appbuilder';
import type { Scope } from '@shared/appbuilder-expr';
import type { ReactNode } from 'react';
import { Field, Input, MultiSelect, NumberInput, Select, Toggle } from '../../../components/form';
import { ROLES } from '../../../lib/auth';
import { titleCase } from '../../../lib/format';
import { useChannels, useUsers } from '../../../lib/hooks';
import type { Role } from '../../../lib/types';
import { TemplateInput } from './PropEditors';

const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: titleCase(r) }));

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 p-3">
      <h4 className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{title}</h4>
      {children}
    </section>
  );
}

export function QuerySafety({ q, kind, patch, scope }: { q: AppQuery; kind: ProviderKind | null; patch: (x: Partial<AppQuery>, key?: string) => void; scope: Scope }) {
  const users = useUsers();
  const channels = useChannels();
  const confirm: AppQueryConfirm = q.confirm ?? { required: false };
  const approval: AppQueryApproval = q.approval ?? { required: false };
  const setConfirm = (x: Partial<AppQueryConfirm>, key?: string) => {
    const next = { ...confirm, ...x };
    patch({ confirm: next.required || next.title || next.message || next.typeToConfirm ? next : undefined }, key && `confirm:${q.id}:${key}`);
  };
  const setApproval = (x: Partial<AppQueryApproval>, key?: string) => {
    const next = { ...approval, ...x };
    patch({ approval: next.required ? next : undefined }, key && `approval:${q.id}:${key}`);
  };
  return (
    <div className="grid gap-3 @xl:grid-cols-2">
      <div className="flex flex-col gap-3">
        <Section title="Confirmation">
          <Toggle size="sm" checked={confirm.required} onChange={(required) => setConfirm({ required })} label="Ask before running" description="The server refuses the run until the person confirms." />
          {confirm.required && (
            <>
              <Field label="Title">
                <Input inputSize="sm" value={confirm.title ?? ''} placeholder={`Run ${q.id}?`} onChange={(e) => setConfirm({ title: e.target.value || undefined }, 'title')} />
              </Field>
              <Field label="Message">
                <TemplateInput value={confirm.message ?? ''} rows={2} scope={scope} placeholder="Restart {{ table1.selectedRow.name }}?" onChange={(message) => setConfirm({ message: message || undefined }, 'message')} />
              </Field>
              <Field label="Type to confirm" hint="The person must type this rendered value, for example the node name.">
                <TemplateInput value={confirm.typeToConfirm ?? ''} scope={scope} placeholder="{{ table1.selectedRow.name }}" onChange={(t) => setConfirm({ typeToConfirm: t || undefined }, 'type')} />
              </Field>
            </>
          )}
        </Section>
        <Section title="Access and limits">
          <Field label="Only for" hint="Extra role gate on top of the resource's own permission.">
            <Select inputSize="sm" value={q.requiresRole ?? ''} onChange={(e) => patch({ requiresRole: (e.target.value || undefined) as Role | undefined })} placeholder="Everyone who can use the app" options={ROLE_OPTIONS.map((o) => ({ ...o, label: `${o.label} and above` }))} />
          </Field>
          <Field label="Timeout (ms)" hint={`Default ${APP_LIMITS.defaultTimeoutMs.toLocaleString()} ms, at most ${APP_LIMITS.maxTimeoutMs.toLocaleString()}.`}>
            <NumberInput inputSize="sm" value={q.timeoutMs ?? null} min={500} max={APP_LIMITS.maxTimeoutMs} step={500} placeholder={String(APP_LIMITS.defaultTimeoutMs)} onChange={(v) => patch({ timeoutMs: v ?? undefined }, `timeout:${q.id}`)} />
          </Field>
        </Section>
      </div>
      <Section title="Approval">
        {kind !== 'action' ? (
          <p className="text-xs leading-relaxed text-zinc-500">Approval applies to actions: resources that change something. Reads run straight away.</p>
        ) : (
          <>
            <Toggle size="sm" checked={approval.required} onChange={(required) => setApproval({ required })} label="Require approval" description="Runs wait for a second person; the approved inputs are sealed and run exactly as requested." />
            {approval.required && (
              <>
                <Field label="Approvers" hint="Empty: anyone with the role below (admins always can). Requesters cannot approve their own runs.">
                  <MultiSelect options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))} value={approval.approverIds ?? []} onChange={(approverIds) => setApproval({ approverIds: approverIds.length ? approverIds : undefined })} placeholder="Any qualified person" />
                </Field>
                <Field label="Approver role">
                  <Select inputSize="sm" value={approval.minRole ?? 'responder'} onChange={(e) => setApproval({ minRole: e.target.value as Role })} options={ROLE_OPTIONS} />
                </Field>
                <Field label="Notify channels">
                  <MultiSelect options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))} value={approval.channelIds ?? []} onChange={(channelIds) => setApproval({ channelIds: channelIds.length ? channelIds : undefined })} placeholder="No channels" />
                </Field>
                <Field label="Expires after (minutes)" hint="Default 24 hours; at least 5 minutes, at most 7 days.">
                  <NumberInput inputSize="sm" value={approval.expiresMinutes ?? null} min={5} max={APP_LIMITS.approvalMinutes} placeholder="1440" onChange={(v) => setApproval({ expiresMinutes: v ?? undefined }, 'expires')} />
                </Field>
                <Field label="Message for approvers">
                  <TemplateInput value={approval.message ?? ''} rows={2} scope={scope} placeholder="Silence {{ alertsTable.selectedRow.title }} for 2 hours" onChange={(message) => setApproval({ message: message || undefined }, 'message')} />
                </Field>
              </>
            )}
          </>
        )}
      </Section>
    </div>
  );
}
