import { MoreHorizontal, Pencil, Phone, PhoneCall, PhoneForwarded, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { HotlineInfo } from '@shared/paging';
import { CopyField, EmptyState, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { pagingApi, useHotlines, usePagingSettings, type HotlineInput } from './api';
import { useServiceNames } from './common';

export default function Hotlines() {
  useDocumentTitle('Hotlines');
  const hotlines = useHotlines();
  const canEdit = useCan('admin');
  const settings = usePagingSettings(canEdit);
  const [editing, setEditing] = useState<HotlineInfo | 'new' | null>(null);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-xs text-zinc-500">
          A hotline is a phone number anyone can call to page a service. The call opens an alert and, when connecting is on, rings whoever is on call right now with a
          verified phone number until someone answers. Twilio is configured in{' '}
          <Link to="/settings" className="text-accent-300 hover:text-accent-200">
            Settings
          </Link>
          .
        </p>
        {canEdit && (
          <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
            New hotline
          </Button>
        )}
      </div>
      {canEdit && settings.data && (
        <Card className="mb-3 flex flex-wrap items-center gap-3 px-4 py-3">
          <span className="text-xs text-zinc-400">
            In Twilio, set each number’s <span className="text-zinc-200">“A call comes in”</span> webhook (HTTP POST) to
          </span>
          <CopyField value={settings.data.urls.twilioHotline} className="min-w-72 flex-1" />
        </Card>
      )}
      <QueryState query={hotlines}>
        {(list) =>
          list.length === 0 ? (
            <Card className="p-8">
              <EmptyState
                icon={<PhoneCall />}
                title="No hotlines yet"
                description="Give the service desk, a partner or a status page a number that reaches the right on-call engineer directly."
                action={
                  canEdit && (
                    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
                      New hotline
                    </Button>
                  )
                }
              />
            </Card>
          ) : (
            <Card>
              <Table>
                <THead>
                  <TH>Hotline</TH>
                  <TH>Pages</TH>
                  <TH>Caller is</TH>
                  <TH>On call now</TH>
                  <TH className="text-right">Calls</TH>
                  <TH>Last call</TH>
                  <TH className="w-12" />
                </THead>
                <tbody>
                  {list.map((h) => (
                    <HotlineRow key={h.id} h={h} canEdit={canEdit} onEdit={() => setEditing(h)} />
                  ))}
                </tbody>
              </Table>
            </Card>
          )
        }
      </QueryState>
      {editing && <HotlineModal hotline={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function HotlineRow({ h, canEdit, onEdit }: { h: HotlineInfo; canEdit: boolean; onEdit: () => void }) {
  const toggle = useAction((enabled: boolean) => pagingApi.updateHotline(h.id, { enabled }), {
    invalidate: [['paging']],
    success: (_d, on) => `${h.name} ${on ? 'enabled' : 'disabled'}`,
  });
  const remove = useAction(() => pagingApi.deleteHotline(h.id), { invalidate: [['paging']], success: 'Hotline deleted' });
  return (
    <TR className={h.enabled ? undefined : 'opacity-60'}>
      <TD>
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300">
            <Phone className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-medium text-zinc-100">
              {h.name}
              {!h.enabled && <Badge tone="neutral">Disabled</Badge>}
            </div>
            <div className="font-mono text-xs text-zinc-400">{h.phone}</div>
          </div>
        </div>
      </TD>
      <TD>
        <Link to={`/services/${h.serviceId}`} className="text-zinc-200 hover:text-accent-200">
          {h.serviceName}
        </Link>
      </TD>
      <TD className="text-xs text-zinc-400">
        {h.connect ? (
          <span className="flex items-center gap-1.5">
            <PhoneForwarded className="size-3.5 text-emerald-300" /> connected to on-call
          </span>
        ) : (
          'told someone was paged'
        )}
      </TD>
      <TD className="text-xs">
        {h.onCall.length ? (
          <span className="text-zinc-200">{h.onCall.join(', ')}</span>
        ) : (
          <span className="text-zinc-500">nobody</span>
        )}
        {h.connect && (
          <div className={h.reachable ? 'text-[11px] text-zinc-500' : 'text-[11px] text-amber-300'}>
            {h.reachable ? `${h.reachable} with a verified phone` : 'no verified phone: the caller only hears a message'}
          </div>
        )}
      </TD>
      <TD className="text-right tabular">{formatNumber(h.calls)}</TD>
      <TD className="text-xs text-zinc-400">
        <RelativeTime value={h.lastCallAt} fallback="never" />
      </TD>
      <TD className="text-right">
        {canEdit && (
          <Menu
            trigger={({ toggle: open }) => (
              <IconButton label="Hotline actions" size="sm" onClick={open}>
                <MoreHorizontal />
              </IconButton>
            )}
            items={[
              { label: 'Edit', icon: <Pencil />, onClick: onEdit },
              { label: h.enabled ? 'Disable' : 'Enable', icon: <Phone />, onClick: () => toggle.mutate(!h.enabled) },
              'divider',
              {
                label: 'Delete',
                icon: <Trash2 />,
                danger: true,
                onClick: async () => {
                  if (await confirmDialog({ title: `Delete ${h.name}?`, message: 'Calls to this number will no longer page anyone.', confirmLabel: 'Delete hotline', danger: true }))
                    remove.mutate();
                },
              },
            ]}
          />
        )}
      </TD>
    </TR>
  );
}

function HotlineModal({ hotline, onClose }: { hotline: HotlineInfo | null; onClose: () => void }) {
  const svc = useServiceNames();
  const [form, setForm] = useState<HotlineInput>({
    name: hotline?.name ?? '',
    phone: hotline?.phone ?? '',
    serviceId: hotline?.serviceId ?? '',
    greeting: hotline?.greeting ?? '',
    connect: hotline?.connect ?? true,
    enabled: hotline?.enabled ?? true,
  });
  const save = useAction(() => (hotline ? pagingApi.updateHotline(hotline.id, form) : pagingApi.createHotline(form)), {
    invalidate: [['paging']],
    success: hotline ? 'Hotline saved' : 'Hotline created',
    onSuccess: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={hotline ? `Edit ${hotline.name}` : 'New hotline'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!form.name.trim() || !form.phone.trim() || !form.serviceId} onClick={() => save.mutate()}>
            {hotline ? 'Save' : 'Create hotline'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" htmlFor="hl-name" required>
            <Input id="hl-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Payments hotline" maxLength={200} />
          </Field>
          <Field label="Twilio number" htmlFor="hl-phone" required hint="A voice-capable number on your Twilio account, e.g. +14155550123.">
            <Input id="hl-phone" mono value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="+14155550123" />
          </Field>
        </FormGrid>
        <Field label="Service to page" htmlFor="hl-svc" required>
          <Select id="hl-svc" options={svc.options} value={form.serviceId} onChange={(e) => setForm({ ...form, serviceId: e.target.value })} placeholder="Pick a service" />
        </Field>
        <Field label="Greeting" htmlFor="hl-greet" hint="Read to the caller first. Default: “You have reached <name>.”">
          <Textarea id="hl-greet" rows={2} value={form.greeting} onChange={(e) => setForm({ ...form, greeting: e.target.value })} maxLength={500} />
        </Field>
        <Toggle
          checked={form.connect ?? true}
          onChange={(connect) => setForm({ ...form, connect })}
          label="Connect the caller to the on-call engineer"
          description="Rings everyone in the first step of the service’s escalation policy who has a verified phone; the first to answer gets the call. Off: the caller hears that someone was paged."
        />
        <Toggle checked={form.enabled ?? true} onChange={(enabled) => setForm({ ...form, enabled })} label="Enabled" />
      </div>
    </Modal>
  );
}
