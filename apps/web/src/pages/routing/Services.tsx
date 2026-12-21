import { Layers, MoonStar, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DEFAULT_SERVICE_SETTINGS, GROUPING_LABELS, type GroupingMode, type ServicePagingSettings, type UrgencyMode } from '@shared/paging';
import { EmptyState, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, NumberInput, SegmentedControl, TagInput, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { pagingApi, usePagingServices, type PagingServiceRow } from './api';
import { defaultWindow, Eyebrow, WindowEditor, windowLabel } from './common';

const GROUPING_HELP: Record<GroupingMode, string> = {
  off: 'Every alert pages on its own.',
  time: 'Alerts that open while another alert on this service is open (within the window) are folded into it.',
  content: 'Alerts whose chosen fields match an open alert within the window are folded into it.',
  smart: 'Alerts whose summaries are similar to an open alert within the window are folded into it (numbers and ids are ignored).',
};

const URGENCY_HELP: Record<UrgencyMode, string> = {
  high: 'Every alert pages right away, day or night.',
  low: 'Alerts notify quietly (email and chat). With support hours they page during them; without, they never escalate.',
  severity: 'Critical and high alerts page right away; warning and info are low urgency.',
};

const URGENCY_LABEL: Record<UrgencyMode, string> = { high: 'High', low: 'Low', severity: 'By severity' };

export default function Services() {
  useDocumentTitle('Grouping & urgency');
  const list = usePagingServices();
  const canEdit = useCan('admin');
  const [editing, setEditing] = useState<PagingServiceRow | null>(null);
  return (
    <>
      <p className="mb-3 max-w-3xl text-xs text-zinc-500">
        Grouping turns an alert storm into one page with the related alerts attached. Urgency and support hours decide whether an alert wakes someone up now or waits for
        the working day. Routing rules can still set urgency per alert.
      </p>
      <QueryState query={list}>
        {(rows) =>
          rows.length === 0 ? (
            <Card className="p-8">
              <EmptyState icon={<Layers />} title="No services yet" description="Create a service first; grouping and urgency are set per service." />
            </Card>
          ) : (
            <Card>
              <Table>
                <THead>
                  <TH>Service</TH>
                  <TH>Grouping</TH>
                  <TH>Urgency</TH>
                  <TH>Support hours</TH>
                  <TH className="text-right">Rules</TH>
                  <TH className="w-24" />
                </THead>
                <tbody>
                  {rows.map((s) => (
                    <TR key={s.id} onClick={canEdit ? () => setEditing(s) : undefined}>
                      <TD>
                        <Link to={`/services/${s.id}`} onClick={(e) => e.stopPropagation()} className="font-medium text-zinc-100 hover:text-accent-200">
                          {s.name}
                        </Link>
                        <div className="text-[11px] text-zinc-500">{s.policyName ?? 'No escalation policy'}</div>
                      </TD>
                      <TD>
                        {s.settings.groupingMode === 'off' ? (
                          <span className="text-zinc-500">Off</span>
                        ) : (
                          <span className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="accent">{GROUPING_LABELS[s.settings.groupingMode]}</Badge>
                            <span className="text-xs text-zinc-400">{s.settings.groupingWindowMinutes} min</span>
                            {s.settings.groupingMode === 'content' && s.settings.groupingFields.length > 0 && (
                              <span className="font-mono text-[11px] text-zinc-500">{s.settings.groupingFields.join(', ')}</span>
                            )}
                          </span>
                        )}
                      </TD>
                      <TD>
                        <Badge tone={s.settings.urgency === 'high' ? 'rose' : s.settings.urgency === 'low' ? 'sky' : 'violet'}>{URGENCY_LABEL[s.settings.urgency]}</Badge>
                      </TD>
                      <TD className="text-xs text-zinc-400">{s.settings.supportHours ? windowLabel(s.settings.supportHours) : <span className="text-zinc-600">Around the clock</span>}</TD>
                      <TD className="text-right tabular">
                        <Link to={`/routing/rules?scope=${s.id}`} onClick={(e) => e.stopPropagation()} className="text-zinc-300 hover:text-accent-200">
                          {s.rules}
                        </Link>
                      </TD>
                      <TD className="text-right">
                        {canEdit && (
                          <Button
                            size="xs"
                            variant="ghost"
                            icon={<Settings2 />}
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditing(s);
                            }}
                          >
                            Configure
                          </Button>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )
        }
      </QueryState>
      {editing && <SettingsDrawer key={editing.id} service={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

const FIELD_SUGGESTIONS = ['source', 'severity', 'summary', 'details', 'dedupKey', 'meta.labels.cluster', 'meta.host', 'meta.labels.alertname'];

function SettingsDrawer({ service, onClose }: { service: PagingServiceRow; onClose: () => void }) {
  const [s, setS] = useState<ServicePagingSettings>({ ...DEFAULT_SERVICE_SETTINGS, ...service.settings });
  const save = useAction(() => pagingApi.saveServiceSettings(service.id, s), {
    invalidate: [['paging']],
    success: `Paging settings saved for ${service.name}`,
    onSuccess: onClose,
  });
  const fieldsMissing = s.groupingMode === 'content' && s.groupingFields.length === 0;
  return (
    <Drawer
      open
      onClose={onClose}
      title={`${service.name}: grouping & urgency`}
      description="Applies to new alerts on this service."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={fieldsMissing} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-3">
          <Eyebrow className="flex items-center gap-1.5">
            <Layers className="size-3.5" /> Alert grouping
          </Eyebrow>
          <SegmentedControl
            value={s.groupingMode}
            onChange={(groupingMode) => setS({ ...s, groupingMode })}
            options={(Object.keys(GROUPING_LABELS) as GroupingMode[]).map((m) => ({ value: m, label: m === 'off' ? 'Off' : GROUPING_LABELS[m] }))}
          />
          <p className="text-xs text-zinc-500">{GROUPING_HELP[s.groupingMode]}</p>
          {s.groupingMode !== 'off' && (
            <Field label="Window" hint="How long after the first alert related alerts are still folded into it.">
              <NumberInput className="w-40" min={1} max={1440} value={s.groupingWindowMinutes} suffix="min" onChange={(n) => setS({ ...s, groupingWindowMinutes: Math.max(1, Math.min(1440, Math.round(n ?? 1))) })} />
            </Field>
          )}
          {s.groupingMode === 'content' && (
            <Field label="Fields that must match" error={fieldsMissing ? 'Pick at least one field' : undefined} hint="source, severity, summary, details, dedupKey or meta.<path>">
              <TagInput value={s.groupingFields} onChange={(groupingFields) => setS({ ...s, groupingFields })} suggestions={FIELD_SUGGESTIONS} placeholder="meta.labels.cluster" max={10} />
            </Field>
          )}
        </section>

        <section className="flex flex-col gap-3">
          <Eyebrow className="flex items-center gap-1.5">
            <MoonStar className="size-3.5" /> Urgency
          </Eyebrow>
          <SegmentedControl
            value={s.urgency}
            onChange={(urgency) => setS({ ...s, urgency })}
            options={(Object.keys(URGENCY_LABEL) as UrgencyMode[]).map((u) => ({ value: u, label: URGENCY_LABEL[u] }))}
          />
          <p className="text-xs text-zinc-500">{URGENCY_HELP[s.urgency]}</p>
          <Toggle
            checked={Boolean(s.supportHours)}
            onChange={(on) => setS({ ...s, supportHours: on ? (s.supportHours ?? defaultWindow()) : null })}
            label="Support hours"
            description="Low-urgency alerts page during these hours; outside them responders are notified quietly and paging starts when the hours begin."
          />
          {s.supportHours && <WindowEditor value={s.supportHours} onChange={(supportHours) => setS({ ...s, supportHours })} />}
          {s.urgency === 'high' && s.supportHours && (
            <p className="text-[11px] text-zinc-500">With high urgency, support hours only apply to alerts a routing rule marks low urgency.</p>
          )}
        </section>
      </div>
    </Drawer>
  );
}
