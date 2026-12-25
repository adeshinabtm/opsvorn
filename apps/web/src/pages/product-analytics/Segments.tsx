import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChartLine, Ellipsis, Pencil, Plus, Trash2, UsersRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, NumberInput, SegmentedControl, Select } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Avatar, Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useSegments, type AnalyticsSegment, type PersonSummary, type SegmentCondition, type SegmentDefinition } from './api';
import { EventSelect, FilterChips, PaHeader, analysisHref, eventLabel, filterText, paHref, pct, personName, userHref } from './common';

type EventCondition = Extract<SegmentCondition, { type: 'event' }>;

const EVENT_OPS: Array<{ value: EventCondition['op']; label: string }> = [
  { value: 'gte', label: 'at least' },
  { value: 'lt', label: 'fewer than' },
  { value: 'eq', label: 'exactly' },
];

export function conditionText(c: SegmentCondition): string {
  if (c.type === 'property') return filterText({ ...c.filter, scope: 'user' }).replace(/^User /, '');
  const op = EVENT_OPS.find((o) => o.value === c.op)?.label ?? c.op;
  const where = c.filters?.length ? ` where ${c.filters.map(filterText).join(' and ')}` : '';
  if (c.op === 'lt' && c.count === 1) return `Did not do ${eventLabel(c.event)}${where} in the last ${pluralize(c.days, 'day')}`;
  return `Did ${eventLabel(c.event)}${where} ${op} ${c.count} time${c.count === 1 ? '' : 's'} in the last ${pluralize(c.days, 'day')}`;
}

export function definitionText(d: SegmentDefinition): string {
  return d.conditions.map(conditionText).join(d.match === 'all' ? ' and ' : ' or ') || 'Everyone';
}

export default function Segments() {
  useDocumentTitle('Segments · Product analytics');
  const segments = useSegments();
  const canWrite = useCan('responder');
  const [editing, setEditing] = useState<AnalyticsSegment | 'new' | null>(null);
  const navigate = useNavigate();
  const remove = useAction((id: string) => analyticsApi.deleteSegment(id), { invalidate: [['analytics', 'segments']], success: 'Segment deleted' });

  return (
    <div>
      <PaHeader
        tab="segments"
        actions={
          canWrite && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New segment
            </Button>
          )
        }
      />
      {segments.error ? (
        <ErrorState error={segments.error} onRetry={() => void segments.refetch()} />
      ) : !segments.data ? (
        <LoadingState />
      ) : !segments.data.segments.length ? (
        <EmptyState
          icon={<UsersRound className="size-6" />}
          title="No segments yet"
          description="Segments are reusable groups of people, such as “pro users in Germany” or “people who checked out twice in 30 days”. Use them to filter any analysis."
          action={
            canWrite && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                New segment
              </Button>
            )
          }
        />
      ) : (
        <Card>
          <Table>
            <THead>
              <TH>Segment</TH>
              <TH>Definition</TH>
              <TH className="text-right">People</TH>
              <TH>Updated</TH>
              <TH />
            </THead>
            <tbody>
              {segments.data.segments.map((s) => (
                <TR key={s.id} onClick={() => navigate(paHref(`segments/${s.id}`))}>
                  <TD>
                    <div className="font-medium text-zinc-100">{s.name}</div>
                    {s.description && <div className="max-w-xs truncate text-xs text-zinc-500">{s.description}</div>}
                  </TD>
                  <TD className="max-w-md">
                    <div className="truncate text-xs text-zinc-400" title={definitionText(s.definition)}>
                      {definitionText(s.definition)}
                    </div>
                  </TD>
                  <TD className="tabular text-right text-zinc-200">{s.size === null ? '—' : formatNumber(s.size)}</TD>
                  <TD className="text-zinc-500">{relativeTime(s.updatedAt)}</TD>
                  <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                    {canWrite && (
                      <Menu
                        align="right"
                        trigger={({ toggle }) => (
                          <IconButton label="Segment actions" size="sm" onClick={toggle}>
                            <Ellipsis />
                          </IconButton>
                        )}
                        items={[
                          { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(s) },
                          'divider',
                          {
                            label: 'Delete',
                            icon: <Trash2 />,
                            danger: true,
                            onClick: async () => {
                              if (await confirmDialog({ title: `Delete “${s.name}”?`, message: 'Saved analyses and monitors that use it stop filtering by it.', confirmLabel: 'Delete', danger: true }))
                                remove.mutate(s.id);
                            },
                          },
                        ]}
                      />
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      <SegmentEditor segment={editing === 'new' ? null : editing} open={editing !== null} onClose={() => setEditing(null)} onSaved={(s) => navigate(paHref(`segments/${s.id}`))} />
    </div>
  );
}

const EMPTY: SegmentDefinition = { match: 'all', conditions: [] };

export function SegmentEditor({
  segment,
  open,
  onClose,
  onSaved,
}: {
  segment: AnalyticsSegment | null;
  open: boolean;
  onClose: () => void;
  onSaved?: (s: AnalyticsSegment) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [def, setDef] = useState<SegmentDefinition>(EMPTY);
  useEffect(() => {
    if (!open) return;
    setName(segment?.name ?? '');
    setDescription(segment?.description ?? '');
    setDef(segment?.definition ?? { match: 'all', conditions: [{ type: 'event', event: '', op: 'gte', count: 1, days: 30 }] });
  }, [open, segment]);

  const props = def.conditions.filter((c): c is Extract<SegmentCondition, { type: 'property' }> => c.type === 'property').map((c) => c.filter);
  const events = def.conditions.filter((c): c is EventCondition => c.type === 'event');
  const setParts = (p: typeof props, e: EventCondition[]) => setDef((d) => ({ ...d, conditions: [...p.map((filter) => ({ type: 'property' as const, filter })), ...e] }));
  const setEvent = (i: number, patch: Partial<EventCondition>) => setParts(props, events.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const valid = def.conditions.length > 0 && events.every((c) => c.event);
  const debounced = useDebounced(def, 400);
  const preview = useQuery({
    queryKey: ['analytics', 'segment-preview', debounced],
    queryFn: () => analyticsApi.previewSegment(debounced),
    enabled: open && debounced.conditions.length > 0 && debounced.conditions.every((c) => c.type === 'property' || c.event),
    retry: false,
  });

  const save = useAction(
    () => {
      const body = { name: name.trim(), description: description.trim(), definition: def };
      return segment ? analyticsApi.updateSegment(segment.id, body) : analyticsApi.createSegment(body);
    },
    {
      invalidate: [['analytics', 'segments'], ['analytics', 'segment']],
      success: segment ? 'Segment updated' : 'Segment created',
      onSuccess: (s) => {
        onClose();
        onSaved?.(s);
      },
    },
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={segment ? 'Edit segment' : 'New segment'}
      icon={<UsersRound />}
      footer={
        <>
          <span className="mr-auto text-xs text-zinc-400">
            {preview.data ? (
              <>
                <span className="tabular font-semibold text-zinc-100">{formatNumber(preview.data.size)}</span> of {pluralize(preview.data.total, 'person', 'people')} (
                {pct(preview.data.total ? preview.data.size / preview.data.total : 0)})
              </>
            ) : preview.isFetching ? (
              'Counting…'
            ) : preview.error ? (
              <span className="text-rose-300">{(preview.error as Error).message}</span>
            ) : null}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim() || !valid} loading={save.isPending} onClick={() => save.mutate(undefined)}>
            {segment ? 'Save' : 'Create segment'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Engaged pro users" autoFocus />
          </Field>
          <Field label="Description">
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" />
          </Field>
        </div>
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          People who match
          <SegmentedControl<'all' | 'any'>
            size="sm"
            value={def.match}
            onChange={(match) => setDef((d) => ({ ...d, match }))}
            options={[
              { value: 'all', label: 'all' },
              { value: 'any', label: 'any' },
            ]}
          />
          of these conditions
        </div>
        <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
          <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">User properties</div>
          <FilterChips value={props} onChange={(p) => setParts(p, events)} scopes={['user']} label="Add property" />
        </div>
        <div className="flex flex-col gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
          <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Behaviour</div>
          {events.map((c, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              Did
              <EventSelect value={c.event} onChange={(event) => setEvent(i, { event })} placeholder="Choose an event…" />
              <FilterChips value={c.filters} onChange={(filters) => setEvent(i, { filters })} event={c.event} scopes={['event']} label="Where" />
              <Select
                aria-label="Comparison"
                inputSize="sm"
                className="w-28"
                value={c.op}
                onChange={(e) => setEvent(i, { op: e.target.value as EventCondition['op'] })}
                options={EVENT_OPS}
              />
              <NumberInput inputSize="sm" className="w-20" min={0} value={c.count} onChange={(count) => setEvent(i, { count: count ?? 0 })} />
              times in the last
              <NumberInput inputSize="sm" className="w-20" min={1} max={400} value={c.days} onChange={(days) => setEvent(i, { days: days ?? 30 })} />
              days
              <IconButton label="Remove condition" size="sm" onClick={() => setParts(props, events.filter((_, j) => j !== i))}>
                <Trash2 />
              </IconButton>
            </div>
          ))}
          <div>
            <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setParts(props, [...events, { type: 'event', event: '', op: 'gte', count: 1, days: 30 }])}>
              Add behaviour
            </Button>
          </div>
        </div>
        {preview.data && preview.data.sample.length > 0 && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Sample</div>
            <div className="flex flex-wrap gap-1.5">
              {preview.data.sample.slice(0, 8).map((p) => (
                <span key={p.personId} className="flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 py-0.5 pr-2 pl-0.5 text-xs text-zinc-300">
                  <Avatar name={personName(p)} size="xs" />
                  {personName(p)}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function SegmentDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const canWrite = useCan('responder');
  const [editing, setEditing] = useState(false);
  const segment = useQuery({ queryKey: ['analytics', 'segment', id], queryFn: () => analyticsApi.segment(id), retry: false });
  useDocumentTitle(segment.data ? `${segment.data.name} · Segments` : 'Segment · Product analytics');
  const remove = useAction(() => analyticsApi.deleteSegment(id), {
    invalidate: [['analytics', 'segments']],
    success: 'Segment deleted',
    onSuccess: () => navigate(paHref('segments')),
  });
  const s = segment.data;
  return (
    <div>
      <PaHeader tab="segments" />
      <div className="mb-3">
        <ButtonLink to={paHref('segments')} size="xs" variant="ghost" icon={<ArrowLeft />}>
          All segments
        </ButtonLink>
      </div>
      {segment.error ? (
        <ErrorState error={segment.error} />
      ) : !s ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-zinc-50">{s.name}</h2>
              {s.description && <p className="mt-0.5 text-[13px] text-zinc-400">{s.description}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {s.definition.conditions.map((c, i) => (
                  <span key={i} className="flex items-center gap-1.5">
                    {i > 0 && <span className="text-[11px] text-zinc-500 uppercase">{s.definition.match === 'all' ? 'and' : 'or'}</span>}
                    <Badge wrap tone={c.type === 'event' ? 'sky' : 'violet'}>{conditionText(c)}</Badge>
                  </span>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <ButtonLink
                size="sm"
                variant="ghost"
                icon={<ChartLine />}
                to={analysisHref('insights', { series: [{ event: '$any', math: 'uniques' }], range: '30d', segmentId: s.id })}
              >
                Analyse
              </ButtonLink>
              {canWrite && (
                <>
                  <Button size="sm" variant="secondary" icon={<Pencil />} onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                  <IconButton
                    label="Delete segment"
                    variant="danger"
                    onClick={async () => {
                      if (await confirmDialog({ title: `Delete “${s.name}”?`, message: 'Analyses and monitors that use it stop filtering by it.', confirmLabel: 'Delete', danger: true }))
                        remove.mutate(undefined);
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                </>
              )}
            </div>
          </div>
          <div className="grid gap-4 lg:grid-cols-3">
            <Stat label="People" value={s.size === null ? '—' : formatNumber(s.size)} sub={s.sizeAt ? `counted ${relativeTime(s.sizeAt)}` : undefined} icon={<UsersRound />} />
            <SectionCard title="Size over time" description="Daily snapshot" className="lg:col-span-2" bodyClassName="p-3">
              <TimeseriesChart
                type="area"
                height={120}
                legend="none"
                series={[{ key: 'size', label: 'People', points: s.history.map((h) => [Date.parse(`${h.day}T00:00:00Z`), h.size]) }]}
                emptyLabel="Sizes are snapshotted daily"
              />
            </SectionCard>
          </div>
          <SectionCard
            title="Members"
            description="Most recently seen"
            bodyClassName="p-0"
            actions={
              <ButtonLink size="sm" variant="ghost" to={`${paHref('users')}?segment=${encodeURIComponent(s.id)}`}>
                Browse all
              </ButtonLink>
            }
          >
            <Members members={s.members} />
          </SectionCard>
        </div>
      )}
      {s && <SegmentEditor segment={s} open={editing} onClose={() => setEditing(false)} />}
    </div>
  );
}

function Members({ members }: { members: PersonSummary[] }) {
  if (!members.length) return <EmptyState compact title="Nobody matches yet" />;
  return (
    <Table>
      <THead>
        <TH>Person</TH>
        <TH>Plan</TH>
        <TH className="text-right">Events</TH>
        <TH>Last seen</TH>
      </THead>
      <tbody>
        {members.map((m) => (
          <TR key={m.personId}>
            <TD>
              <Link to={userHref(m)} className="flex items-center gap-2 text-zinc-100 hover:text-accent-200">
                <Avatar name={personName(m)} size="sm" />
                {personName(m)}
              </Link>
            </TD>
            <TD>{m.plan ? <Badge tone={m.plan === 'free' ? 'neutral' : 'violet'}>{m.plan}</Badge> : <span className="text-zinc-600">—</span>}</TD>
            <TD className="tabular text-right text-zinc-300">{formatNumber(m.eventCount)}</TD>
            <TD className="text-zinc-400">{relativeTime(m.lastSeen)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
