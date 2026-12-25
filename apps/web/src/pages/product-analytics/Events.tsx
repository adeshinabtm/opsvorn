import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { BadgeCheck, ChartLine, EyeOff, Tags } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, SearchInput, SegmentedControl, TagInput, Textarea, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, usePropDefs, type EventDef, type PropDef } from './api';
import { PaHeader, Sparkline, eventLabel, propLabel } from './common';
import { insightHref } from './Insights';

type View = 'events' | 'event-props' | 'user-props';

export default function Events() {
  useDocumentTitle('Events · Product analytics');
  const [view, setView] = useState<View>('events');
  return (
    <div>
      <PaHeader tab="events" />
      <div className="mb-3">
        <SegmentedControl<View>
          value={view}
          onChange={setView}
          options={[
            { value: 'events', label: 'Events' },
            { value: 'event-props', label: 'Event properties' },
            { value: 'user-props', label: 'User properties' },
          ]}
        />
      </div>
      {view === 'events' ? <EventCatalog /> : <PropertyCatalog scope={view === 'event-props' ? 'event' : 'user'} />}
    </div>
  );
}

function EventCatalog() {
  const [q, setQ] = useState('');
  const [hidden, setHidden] = useState(false);
  const [tag, setTag] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const defs = useQuery({ queryKey: ['analytics', 'defs', 'events', hidden], queryFn: () => analyticsApi.eventDefs(hidden ? { hidden: 'true' } : {}) });
  const tags = useMemo(() => [...new Set((defs.data?.events ?? []).flatMap((e) => e.tags))].sort(), [defs.data]);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (defs.data?.events ?? []).filter(
      (e) => (!needle || e.name.toLowerCase().includes(needle) || e.description.toLowerCase().includes(needle)) && (!tag || e.tags.includes(tag)),
    );
  }, [defs.data, q, tag]);
  const current = defs.data?.events.find((e) => e.name === selected) ?? null;

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search events…" className="sm:w-72" />
        {tags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {tags.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTag(tag === t ? null : t)}
                className={clsx(
                  'rounded-full border px-2 py-0.5 text-[11px]',
                  tag === t ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200',
                )}
              >
                {t}
              </button>
            ))}
          </div>
        )}
        <div className="ml-auto">
          <Toggle checked={hidden} onChange={setHidden} label="Show hidden" />
        </div>
      </div>
      {defs.error ? (
        <ErrorState error={defs.error} onRetry={() => void defs.refetch()} />
      ) : !defs.data ? (
        <LoadingState />
      ) : !list.length ? (
        <EmptyState compact icon={<Tags className="size-6" />} title={defs.data.events.length ? 'No events match' : 'No events yet'} description="Events are added to the catalog as they arrive." />
      ) : (
        <Table>
          <THead>
            <TH>Event</TH>
            <TH>Description</TH>
            <TH className="text-right">Last 30 days</TH>
            <TH>Trend</TH>
            <TH>Last seen</TH>
          </THead>
          <tbody>
            {list.map((e) => (
              <TR key={e.name} onClick={() => setSelected(e.name)} className={clsx(e.hidden && 'opacity-50')}>
                <TD>
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-zinc-100">{eventLabel(e.name)}</span>
                    {e.verified && <BadgeCheck className="size-3.5 text-sky-400" aria-label="Verified" />}
                    {e.hidden && <EyeOff className="size-3.5 text-zinc-500" aria-label="Hidden" />}
                  </div>
                  {eventLabel(e.name) !== e.name && <div className="font-mono text-[11px] text-zinc-500">{e.name}</div>}
                  {e.tags.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {e.tags.map((t) => (
                        <Badge key={t} tone="slate">
                          {t}
                        </Badge>
                      ))}
                    </div>
                  )}
                </TD>
                <TD className="max-w-sm">
                  <span className="line-clamp-2 text-xs text-zinc-400">{e.description || <span className="text-zinc-600">—</span>}</span>
                </TD>
                <TD className="tabular text-right text-zinc-200">{formatNumber(e.volume30d)}</TD>
                <TD>
                  <Sparkline values={e.daily} width={110} />
                </TD>
                <TD className="whitespace-nowrap text-zinc-400">{relativeTime(e.lastSeen)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      <EventDrawer def={current} onClose={() => setSelected(null)} />
    </Card>
  );
}

function EventDrawer({ def, onClose }: { def: EventDef | null; onClose: () => void }) {
  const canWrite = useCan('responder');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [verified, setVerified] = useState(false);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (!def) return;
    setDescription(def.description);
    setTags(def.tags);
    setVerified(def.verified);
    setHidden(def.hidden);
  }, [def]);
  const props = usePropDefs('event', def?.name);
  const save = useAction(() => analyticsApi.patchEventDef({ name: def!.name, description, tags, verified, hidden }), {
    invalidate: [['analytics', 'defs']],
    success: 'Event updated',
    onSuccess: onClose,
  });
  const custom = (props.data?.properties ?? []).filter((p) => !p.key.startsWith('$'));
  return (
    <Drawer
      open={def !== null}
      onClose={onClose}
      size="lg"
      title={def ? eventLabel(def.name) : ''}
      description={def ? `${formatNumber(def.volume30d)} in the last 30 days · first seen ${relativeTime(def.firstSeen)}` : undefined}
      footer={
        canWrite && (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(undefined)}>
              Save
            </Button>
          </>
        )
      }
    >
      {def && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <code className="text-xs text-zinc-400">{def.name}</code>
            <ButtonLink to={insightHref(def.name)} size="sm" variant="ghost" icon={<ChartLine />}>
              Analyse
            </ButtonLink>
          </div>
          <Field label="Description">
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} disabled={!canWrite} placeholder="What does this event mean, and when is it sent?" />
          </Field>
          <Field label="Tags">
            <TagInput value={tags} onChange={setTags} placeholder="Add tag…" />
          </Field>
          <div className="flex flex-col gap-2">
            <Toggle checked={verified} onChange={setVerified} label="Verified" description="Marks the event as reviewed and trustworthy." />
            <Toggle checked={hidden} onChange={setHidden} label="Hidden" description="Hides the event from pickers and the catalog. Data is kept." />
          </div>
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Properties</div>
            {props.isLoading ? <LoadingState /> : custom.length ? <PropTable props={custom} /> : <p className="text-xs text-zinc-500">No custom properties seen.</p>}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function PropTable({ props }: { props: PropDef[] }) {
  return (
    <Table>
      <THead>
        <TH>Property</TH>
        <TH>Type</TH>
        <TH>Examples</TH>
      </THead>
      <tbody>
        {props.map((p) => (
          <TR key={`${p.event}:${p.key}`}>
            <TD className="font-mono text-xs text-zinc-200">{p.key}</TD>
            <TD>
              <Badge tone="slate">{p.type}</Badge>
            </TD>
            <TD className="max-w-xs truncate text-xs text-zinc-400">{p.samples.slice(0, 4).join(', ')}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function PropertyCatalog({ scope }: { scope: 'event' | 'user' }) {
  const [q, setQ] = useState('');
  const props = usePropDefs(scope);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (props.data?.properties ?? []).filter((p) => !needle || p.key.toLowerCase().includes(needle));
  }, [props.data, q]);
  return (
    <Card>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput value={q} onChange={setQ} placeholder="Search properties…" className="sm:w-72" />
        <span className="tabular ml-auto text-xs text-zinc-500">{props.data ? pluralize(list.length, 'property', 'properties') : ''}</span>
      </div>
      {props.error ? (
        <ErrorState error={props.error} />
      ) : !props.data ? (
        <LoadingState />
      ) : !list.length ? (
        <EmptyState compact title="No properties" />
      ) : (
        <Table>
          <THead>
            <TH>Property</TH>
            <TH>Type</TH>
            <TH>Examples</TH>
            <TH>Last seen</TH>
          </THead>
          <tbody>
            {list.map((p) => (
              <TR key={`${p.scope}:${p.event}:${p.key}`}>
                <TD>
                  <div className="text-zinc-100">{propLabel(p.key)}</div>
                  {propLabel(p.key) !== p.key && <div className="font-mono text-[11px] text-zinc-500">{p.key}</div>}
                </TD>
                <TD>
                  <Badge tone={p.key.startsWith('$') ? 'sky' : 'slate'}>{p.key.startsWith('$') ? `built-in · ${p.type}` : p.type}</Badge>
                </TD>
                <TD className="max-w-md truncate text-xs text-zinc-400">{p.samples.slice(0, 5).join(', ') || '—'}</TD>
                <TD className="whitespace-nowrap text-zinc-400">{p.lastSeen ? relativeTime(p.lastSeen) : '—'}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
