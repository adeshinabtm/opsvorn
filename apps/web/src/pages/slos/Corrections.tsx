import { CalendarClock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { CORRECTION_CATEGORIES } from '@shared/slo';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDateTime, formatDuration, fromZonedInput, titleCase, toZonedInput } from '../../lib/format';
import { useAction, useMaintenance } from '../../lib/hooks';
import { EmptyState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { sloApi } from './api';
import { TimezoneSelect } from './parts';
import type { CorrectionBody, SloCorrectionItem, SloDetailData } from './types';

type Kind = CorrectionBody['kind'];

const KIND_OPTIONS: Array<{ value: Kind; label: string }> = [
  { value: 'once', label: 'One-time' },
  { value: 'recurring', label: 'Recurring' },
  { value: 'maintenance', label: 'Maintenance window' },
];

const CRON_PRESETS = [
  { label: 'Nightly 02:00–03:00', cron: '0 2 * * *', minutes: 60 },
  { label: 'Weekends', cron: '0 0 * * 6', minutes: 2880 },
  { label: 'Weekday nights 19:00–07:00', cron: '0 19 * * 1-5', minutes: 720 },
];

function schedule(c: SloCorrectionItem, maintenance: Map<string, string>): string {
  if (c.kind === 'once') return `${formatDateTime(c.startsAt)} → ${formatDateTime(c.endsAt)}`;
  if (c.kind === 'recurring') {
    const bounds = [c.startsAt && `from ${formatDateTime(c.startsAt, { year: 'numeric' })}`, c.endsAt && `until ${formatDateTime(c.endsAt, { year: 'numeric' })}`].filter(Boolean).join(' ');
    return `${c.cron} for ${formatDuration((c.durationMinutes ?? 0) * 60)} (${c.timezone})${bounds ? `, ${bounds}` : ''}`;
  }
  const title = c.maintenanceWindowId ? maintenance.get(c.maintenanceWindowId) : null;
  return `Every occurrence of ${title ? `“${title}”` : 'a deleted maintenance window'}`;
}

/** Planned work excluded from the SLI and the error budget. */
export function Corrections({ slo }: { slo: SloDetailData }) {
  const canEdit = useCan('responder');
  const maintenance = useMaintenance();
  const [editing, setEditing] = useState<SloCorrectionItem | 'new' | null>(null);
  const titles = new Map((maintenance.data ?? []).map((m) => [m.id, m.title]));
  const remove = useAction((cid: string) => sloApi.deleteCorrection(slo.id, cid), { invalidate: [['slo', slo.id], 'slos'], success: 'Correction removed' });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-[13px] text-zinc-400">
          Corrections exclude planned work from the SLI and the error budget: a one-time window, a recurring schedule, or every occurrence of a maintenance window. The
          SLO&apos;s history is recomputed when a correction changes.
        </p>
        {canEdit && (
          <Button icon={<Plus />} onClick={() => setEditing('new')}>
            Add correction
          </Button>
        )}
      </div>
      <Card>
        {slo.corrections.length === 0 ? (
          <EmptyState compact icon={<CalendarClock />} title="No corrections" description="Bad minutes during planned maintenance count against the budget until you exclude them." />
        ) : (
          <Table>
            <THead>
              <TH>Description</TH>
              <TH>Kind</TH>
              <TH>When</TH>
              <TH>Added</TH>
              {canEdit && <TH className="w-20" />}
            </THead>
            <tbody>
              {slo.corrections.map((c) => (
                <TR key={c.id}>
                  <TD>
                    <div className="font-medium text-zinc-200">{c.description || titleCase(c.category)}</div>
                    <div className="text-xs text-zinc-500">{titleCase(c.category)}</div>
                  </TD>
                  <TD>
                    <Badge tone={c.kind === 'once' ? 'neutral' : c.kind === 'recurring' ? 'violet' : 'sky'}>{KIND_OPTIONS.find((k) => k.value === c.kind)?.label ?? c.kind}</Badge>
                  </TD>
                  <TD className="text-zinc-300">{schedule(c, titles)}</TD>
                  <TD className="whitespace-nowrap text-zinc-500">{formatDateTime(c.createdAt)}</TD>
                  {canEdit && (
                    <TD>
                      <div className="flex justify-end gap-1">
                        <IconButton size="sm" label="Edit correction" onClick={() => setEditing(c)}>
                          <Pencil />
                        </IconButton>
                        <IconButton
                          size="sm"
                          label="Remove correction"
                          onClick={async () => {
                            if (await confirmDialog({ title: 'Remove this correction?', message: 'The excluded time counts against the error budget again.', confirmLabel: 'Remove', danger: true }))
                              remove.mutate(c.id);
                          }}
                        >
                          <Trash2 />
                        </IconButton>
                      </div>
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {editing && <CorrectionModal sloId={slo.id} timezone={slo.timezone} correction={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

interface Form {
  description: string;
  category: string;
  kind: Kind;
  start: string;
  end: string;
  cron: string;
  duration: number | null;
  timezone: string;
  maintenanceWindowId: string;
}

function initialForm(c: SloCorrectionItem | null, sloTimezone: string): Form {
  const timezone = c?.timezone ?? (sloTimezone && sloTimezone !== 'UTC' ? sloTimezone : browserTimezone());
  if (c)
    return {
      description: c.description,
      category: c.category,
      kind: c.kind,
      start: toZonedInput(c.startsAt, timezone),
      end: toZonedInput(c.endsAt, timezone),
      cron: c.cron ?? '',
      duration: c.durationMinutes,
      timezone,
      maintenanceWindowId: c.maintenanceWindowId ?? '',
    };
  const start = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000);
  return {
    description: '',
    category: 'scheduled_maintenance',
    kind: 'once',
    start: toZonedInput(start.toISOString(), timezone),
    end: toZonedInput(new Date(start.getTime() + 2 * 3_600_000).toISOString(), timezone),
    cron: '',
    duration: 60,
    timezone,
    maintenanceWindowId: '',
  };
}

function formProblems(f: Form): string[] {
  const out: string[] = [];
  if (f.kind === 'once') {
    if (!f.start || !f.end) out.push('A one-time correction needs a start and an end.');
    else if ((fromZonedInput(f.end, f.timezone) ?? '') <= (fromZonedInput(f.start, f.timezone) ?? '')) out.push('The correction must end after it starts.');
  }
  if (f.kind === 'recurring') {
    if (f.cron.trim().split(/\s+/).length < 5) out.push('Give a cron schedule with five fields (minute hour day month weekday).');
    if (!f.duration) out.push('Give how long each occurrence lasts.');
  }
  if (f.kind === 'maintenance' && !f.maintenanceWindowId) out.push('Pick a maintenance window.');
  return out;
}

function CorrectionModal({ sloId, timezone, correction, onClose }: { sloId: string; timezone: string; correction: SloCorrectionItem | null; onClose: () => void }) {
  const maintenance = useMaintenance();
  const [f, setF] = useState<Form>(() => initialForm(correction, timezone));
  const [tried, setTried] = useState(false);
  const patch = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));
  const problems = formProblems(f);

  const body = (): CorrectionBody => ({
    description: f.description.trim(),
    category: f.category,
    kind: f.kind,
    timezone: f.timezone,
    startsAt: f.kind === 'maintenance' ? null : fromZonedInput(f.start, f.timezone),
    endsAt: f.kind === 'maintenance' ? null : fromZonedInput(f.end, f.timezone),
    cron: f.kind === 'recurring' ? f.cron.trim() : null,
    durationMinutes: f.kind === 'recurring' ? f.duration : null,
    maintenanceWindowId: f.kind === 'maintenance' ? f.maintenanceWindowId : null,
  });

  const save = useAction(() => (correction ? sloApi.updateCorrection(sloId, correction.id, body()) : sloApi.createCorrection(sloId, body())), {
    invalidate: [['slo', sloId], 'slos'],
    success: correction ? 'Correction updated; history is being recomputed' : 'Correction added; history is being recomputed',
    onSuccess: onClose,
  });

  const submit = () => {
    setTried(true);
    if (!problems.length) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<CalendarClock />}
      title={correction ? 'Edit correction' : 'Add a correction'}
      description="Time inside a correction is left out of the SLI, the error budget and burn rates."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {correction ? 'Save' : 'Add correction'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl options={KIND_OPTIONS} value={f.kind} onChange={(kind) => patch({ kind })} />
        <FormGrid cols={2}>
          <Field label="Description">
            <Input value={f.description} onChange={(e) => patch({ description: e.target.value })} placeholder="Database failover drill" />
          </Field>
          <Field label="Category">
            <Select value={f.category} onChange={(e) => patch({ category: e.target.value })} options={CORRECTION_CATEGORIES.map((c) => ({ value: c, label: titleCase(c) }))} />
          </Field>
        </FormGrid>
        {f.kind === 'maintenance' ? (
          <Field label="Maintenance window" hint="Every past and future occurrence of the window is excluded." required>
            <Select
              value={f.maintenanceWindowId}
              onChange={(e) => patch({ maintenanceWindowId: e.target.value })}
              placeholder={maintenance.isLoading ? 'Loading…' : (maintenance.data ?? []).length ? 'Pick a maintenance window' : 'No maintenance windows yet'}
              options={(maintenance.data ?? []).map((m) => ({ value: m.id, label: m.title }))}
            />
          </Field>
        ) : (
          <>
            {f.kind === 'recurring' && (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {CRON_PRESETS.map((p) => (
                    <Button key={p.cron} size="xs" variant={f.cron === p.cron && f.duration === p.minutes ? 'primary' : 'secondary'} onClick={() => patch({ cron: p.cron, duration: p.minutes })}>
                      {p.label}
                    </Button>
                  ))}
                </div>
                <FormGrid cols={2}>
                  <Field label="Starts on (cron)" hint="minute hour day-of-month month weekday" required>
                    <Input mono value={f.cron} onChange={(e) => patch({ cron: e.target.value })} placeholder="0 2 * * *" />
                  </Field>
                  <Field label="Each occurrence lasts" required>
                    <NumberInput value={f.duration} onChange={(n) => patch({ duration: n })} min={1} max={10_080} suffix="min" />
                  </Field>
                </FormGrid>
              </>
            )}
            <FormGrid cols={3}>
              <Field label={f.kind === 'once' ? 'Starts' : 'Effective from'} required={f.kind === 'once'}>
                <Input type="datetime-local" value={f.start} onChange={(e) => patch({ start: e.target.value })} />
              </Field>
              <Field label={f.kind === 'once' ? 'Ends' : 'Effective until'} required={f.kind === 'once'}>
                <Input type="datetime-local" value={f.end} onChange={(e) => patch({ end: e.target.value })} />
              </Field>
              <Field label="Timezone">
                <TimezoneSelect value={f.timezone} onChange={(timezone) => patch({ timezone })} />
              </Field>
            </FormGrid>
          </>
        )}
        {tried && problems.length > 0 && <p className="text-xs text-rose-300">{problems.join(' ')}</p>}
      </div>
    </Modal>
  );
}
