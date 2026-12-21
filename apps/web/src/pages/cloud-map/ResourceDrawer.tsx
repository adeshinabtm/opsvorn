import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { clsx } from 'clsx';
import { Activity, BellRing, ChartLine, ExternalLink, History, MapIcon, Network, ShieldAlert, Tag, TriangleAlert, Users, X } from 'lucide-react';
import { providerLabel, resourceTypeInfo, type EdgeKind, type RelatedResource, type ResourceDetailResponse } from '@shared/cloudmap';
import { formatCost } from '@shared/cost';
import { useImpact, useResourceDetail } from './api';
import { ActionBadge, CATEGORY_COLORS, countOf, diffValue, HealthBadge, SeverityBadge, TypeIcon, typeLabel } from './parts';
import { Badge, Button, IconButton } from '../../components/ui';
import { CopyButton, DescriptionList, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Drawer } from '../../components/overlay';

const OUT_LABELS: Record<EdgeKind, string> = {
  contains: 'Contains',
  runs_on: 'Runs on',
  calls: 'Calls',
  routes: 'Routes to',
  uses: 'Uses',
  attached: 'Attached to',
  replicates: 'Replicates to',
};
const IN_LABELS: Record<EdgeKind, string> = {
  contains: 'Inside',
  runs_on: 'Hosts',
  calls: 'Called by',
  routes: 'Receives traffic from',
  uses: 'Used by',
  attached: 'Has attached',
  replicates: 'Replica of',
};

const OWNER_SOURCES = { tag: 'from its tags', catalog: 'from the service catalog', source: 'reported by the source' } as const;

function Section({ title, icon, aside, children }: { title: string; icon?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-zinc-800/80 px-4 py-3.5">
      <h3 className="mb-2.5 flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase [&_svg]:size-3.5">
        {icon}
        <span className="flex-1">{title}</span>
        {aside}
      </h3>
      {children}
    </section>
  );
}

const metricHref = (query: string) => `/metrics?${new URLSearchParams({ q: query }).toString()}`;

function attrText(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v || '""';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/** The resource's details: health, cost, security, owner, relations, changes and what breaks without it. */
export function ResourceDetail({ id, onSelect, onClose, mapLink = true }: { id: string; onSelect(id: string): void; onClose?(): void; mapLink?: boolean }) {
  const q = useResourceDetail(id);
  if (q.isPending || q.isError)
    return (
      <div className="relative">
        {onClose && (
          <IconButton label="Close details" size="sm" onClick={onClose} className="absolute top-3 right-3">
            <X />
          </IconButton>
        )}
        {q.isPending ? <LoadingState label="Loading the resource" /> : <ErrorState error={q.error} onRetry={() => void q.refetch()} />}
      </div>
    );
  return <DetailBody key={id} d={q.data} onSelect={onSelect} onClose={onClose} mapLink={mapLink} />;
}

function DetailBody({ d, onSelect, onClose, mapLink }: { d: ResourceDetailResponse; onSelect(id: string): void; onClose?(): void; mapLink: boolean }) {
  const r = d.resource;
  const info = resourceTypeInfo(r.type);
  const color = CATEGORY_COLORS[info.category];
  const [impactOpen, setImpactOpen] = useState(false);
  const tags = Object.entries(r.tags);
  const attrs = Object.entries(r.attrs);
  const placement: Array<[string, string | null]> = [
    ['Account', r.account],
    ['Region', r.region],
    ['Zone', r.zone],
    ['Network', r.vpc],
    ['Subnet', r.subnet],
    ['Cluster', r.cluster],
    ['Namespace', r.namespace],
    ['Service', r.service],
  ];
  const outs = d.related.filter((x) => x.direction === 'out');
  const ins = d.related.filter((x) => x.direction === 'in');

  return (
    <div className="text-[13px]">
      <div className="px-4 pt-4 pb-3.5">
        <div className="flex items-start gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg" style={{ background: `${color}1f` }}>
            <TypeIcon type={r.type} size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold text-zinc-50" title={r.name}>
              {r.name}
            </h2>
            <p className="mt-0.5 truncate text-xs text-zinc-400">
              {typeLabel(r.type)} · {providerLabel(r.provider)}
              {r.region ? ` · ${r.region}` : ''}
            </p>
          </div>
          {onClose && (
            <IconButton label="Close details" size="sm" onClick={onClose}>
              <X />
            </IconButton>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {r.deletedAt && <Badge tone="rose">Deleted</Badge>}
          {d.health && <HealthBadge status={d.health.status} />}
          {d.security && <SeverityBadge severity={d.security.severity} />}
          {d.cost && (
            <Badge tone="neutral" title={`Last 30 days, ${d.cost.source}`}>
              {formatCost(d.cost.monthly, d.cost.currency)}/mo
            </Badge>
          )}
          {r.owner && (
            <Badge tone="sky" icon={<Users className="size-3" />}>
              {r.owner}
            </Badge>
          )}
        </div>
        <div className="mt-2.5 flex min-w-0 items-center gap-1 text-[11px] text-zinc-500">
          <code className="min-w-0 truncate font-mono" title={r.id}>
            {r.id}
          </code>
          <CopyButton text={r.id} size="xs" />
        </div>
        {(mapLink || d.links.length > 0) && (
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {mapLink && !r.deletedAt && (
              <Link to={`/cloud-map?resource=${encodeURIComponent(r.id)}`} className="inline-flex items-center gap-1 text-accent-300 hover:text-accent-200">
                <MapIcon className="size-3.5" /> Show on map
              </Link>
            )}
            {d.links.map((l) => (
              <Link key={l.href} to={l.href} className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-100">
                {l.label}
              </Link>
            ))}
          </div>
        )}
      </div>

      {d.health && d.health.reasons.length > 0 && (
        <Section title="Health" icon={<Activity />}>
          <ul className="space-y-1.5">
            {d.health.reasons.map((reason, i) => (
              <li key={i} className="flex gap-2 text-zinc-300">
                <span className={clsx('mt-1.5 size-1.5 shrink-0 rounded-full', d.health!.status === 'critical' ? 'bg-rose-500' : d.health!.status === 'warn' ? 'bg-amber-400' : 'bg-zinc-500')} />
                {reason}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {d.security && d.security.findings.length > 0 && (
        <Section title="Security findings" icon={<ShieldAlert />} aside={<span className="normal-case tracking-normal">{d.security.findings.length}</span>}>
          <ul className="space-y-2">
            {d.security.findings.slice(0, 8).map((f) => (
              <li key={f.id} className="flex items-start gap-2">
                <SeverityBadge severity={f.severity} />
                <div className="min-w-0 flex-1">
                  {f.href ? (
                    <Link to={f.href} className="text-zinc-200 hover:text-zinc-50 hover:underline">
                      {f.title}
                    </Link>
                  ) : (
                    <span className="text-zinc-200">{f.title}</span>
                  )}
                  <div className="text-[11px] text-zinc-500">{f.source}</div>
                </div>
              </li>
            ))}
          </ul>
          {d.security.findings.length > 8 && <p className="mt-2 text-xs text-zinc-500">and {d.security.findings.length - 8} more</p>}
        </Section>
      )}

      <Section title="What breaks if it fails" icon={<TriangleAlert />}>
        {impactOpen ? (
          <Impact id={r.id} onSelect={onSelect} />
        ) : (
          <div className="flex items-center gap-3">
            <p className="flex-1 text-xs text-zinc-400">Follow the dependencies to the resources, services and on-call teams that would be affected.</p>
            <Button size="xs" onClick={() => setImpactOpen(true)}>
              Analyze
            </Button>
          </div>
        )}
      </Section>

      <Section title="Ownership" icon={<Users />}>
        <DescriptionList
          className="!gap-y-1.5 text-xs"
          items={[
            ['Team', d.owner.team ? <span>{d.owner.team} <span className="text-zinc-500">({OWNER_SOURCES[d.owner.source ?? 'source']})</span></span> : <span className="text-amber-300">No owner</span>],
            ['On-call', d.owner.oncallServiceId ? <Link to={`/services/${d.owner.oncallServiceId}`} className="text-accent-300 hover:underline">Paging service</Link> : <span className="text-zinc-500">Not mapped to an on-call service</span>],
            ...placement.filter(([, v]) => v).map(([k, v]): [string, ReactNode] => [k, <Placement value={v!} onSelect={onSelect} />]),
            r.parentId ? ['Parent', <Placement value={r.parentId} onSelect={onSelect} />] : null,
            ['Sources', r.sources.join(', ')],
            ['First seen', <RelativeTime value={r.firstSeenAt} />],
            ['Last changed', <RelativeTime value={r.changedAt} />],
            r.deletedAt ? ['Deleted', <RelativeTime value={r.deletedAt} />] : null,
          ]}
        />
      </Section>

      {(outs.length > 0 || ins.length > 0) && (
        <Section title="Connections" icon={<Network />} aside={<span className="normal-case tracking-normal">{d.related.length}</span>}>
          <RelatedList title="Depends on" items={outs} labels={OUT_LABELS} onSelect={onSelect} />
          <RelatedList title="Depended on by" items={ins} labels={IN_LABELS} onSelect={onSelect} />
        </Section>
      )}

      <Section title="Tags" icon={<Tag />}>
        {tags.length ? (
          <div className="flex flex-wrap gap-1">
            {tags.map(([k, v]) => (
              <span key={k} className="max-w-full truncate rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300" title={`${k}:${v}`}>
                <span className="text-zinc-500">{k}:</span>
                {v}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-amber-300">Untagged</p>
        )}
      </Section>

      {attrs.length > 0 && (
        <Section title="Configuration">
          <DescriptionList className="!grid-cols-[minmax(90px,auto)_1fr] !gap-y-1.5 text-xs" items={attrs.slice(0, 40).map(([k, v]) => [<span className="font-mono">{k}</span>, <span className="font-mono break-all text-zinc-300">{attrText(v)}</span>])} />
        </Section>
      )}

      {d.metrics.length > 0 && (
        <Section title="Metrics" icon={<ChartLine />}>
          <ul className="space-y-1">
            {d.metrics.map((m) => (
              <li key={m.query}>
                <Link to={metricHref(m.query)} className="group flex items-center gap-2 text-xs text-zinc-300 hover:text-zinc-50">
                  <span className="flex-1">{m.label}</span>
                  <code className="max-w-[60%] truncate font-mono text-[10.5px] text-zinc-500 group-hover:text-zinc-400">{m.query}</code>
                  <ExternalLink className="size-3 shrink-0 text-zinc-600" />
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section
        title="Recent changes"
        icon={<History />}
        aside={
          d.changes.length > 0 ? (
            <Link to={`/cloud-map/changes?resource=${encodeURIComponent(r.id)}`} className="normal-case tracking-normal text-accent-300 hover:underline">
              All changes
            </Link>
          ) : undefined
        }
      >
        {d.changes.length ? (
          <ol className="space-y-2.5">
            {d.changes.slice(0, 6).map((c) => (
              <li key={c.id}>
                <div className="flex items-center gap-2 text-xs">
                  <ActionBadge action={c.action} />
                  <RelativeTime value={c.at} className="text-zinc-400" />
                  <span className="truncate text-zinc-500">via {c.source}</span>
                </div>
                {c.diff.length > 0 && <DiffList diff={c.diff} max={4} />}
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-zinc-500">No changes since it was first seen.</p>
        )}
      </Section>
    </div>
  );
}

function Placement({ value, onSelect }: { value: string; onSelect(id: string): void }) {
  // Container fields hold a resource id (or alias): resource ids are clickable.
  const looksLikeId = value.includes(':') || value.includes('/');
  return looksLikeId ? (
    <button type="button" onClick={() => onSelect(value)} className="max-w-full cursor-pointer truncate text-left font-mono text-[11.5px] text-zinc-300 hover:text-zinc-50 hover:underline" title={value}>
      {value}
    </button>
  ) : (
    <span className="font-mono text-[11.5px]">{value}</span>
  );
}

function RelatedList({ title, items, labels, onSelect }: { title: string; items: RelatedResource[]; labels: Record<EdgeKind, string>; onSelect(id: string): void }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, 8);
  return (
    <div className="mb-2 last:mb-0">
      <div className="mb-1 text-[11px] text-zinc-500">{title}</div>
      <ul className="space-y-0.5">
        {shown.map((x) => (
          <li key={`${x.kind}:${x.resource.id}`}>
            <button
              type="button"
              onClick={() => onSelect(x.resource.id)}
              disabled={x.resource.deleted}
              className="flex w-full cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-zinc-800/70 disabled:cursor-default disabled:opacity-50"
            >
              <TypeIcon type={x.resource.type} size={14} />
              <span className="min-w-0 flex-1 truncate text-zinc-200">{x.resource.name}</span>
              <span className="shrink-0 text-[11px] text-zinc-500">{labels[x.kind]}</span>
            </button>
          </li>
        ))}
      </ul>
      {items.length > 8 && (
        <button type="button" onClick={() => setAll(!all)} className="mt-1 cursor-pointer px-1.5 text-[11px] text-accent-300 hover:underline">
          {all ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}

export function DiffList({ diff, max = 50 }: { diff: Array<{ path: string; before: unknown; after: unknown }>; max?: number }) {
  return (
    <ul className="mt-1.5 space-y-1 rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-2 font-mono text-[11px]">
      {diff.slice(0, max).map((e) => (
        <li key={e.path} className="min-w-0 break-all">
          <span className="text-zinc-500">{e.path}</span>{' '}
          {e.before !== undefined && e.before !== null && <span className="text-rose-300/90 line-through decoration-rose-400/40">{diffValue(e.before)}</span>}
          {e.before !== undefined && e.before !== null && e.after !== undefined && e.after !== null && <span className="text-zinc-600"> → </span>}
          {e.after !== undefined && e.after !== null ? <span className="text-emerald-300">{diffValue(e.after)}</span> : <span className="text-zinc-500 italic"> removed</span>}
        </li>
      ))}
      {diff.length > max && <li className="text-zinc-500">and {diff.length - max} more</li>}
    </ul>
  );
}

function Impact({ id, onSelect }: { id: string; onSelect(id: string): void }) {
  const q = useImpact(id, true);
  if (q.isPending) return <LoadingState label="Following the dependencies" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const { affected, services, oncall } = q.data;
  if (!affected.length && !services.length) return <p className="text-xs text-zinc-400">Nothing depends on it: no other resource or service would be affected.</p>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-300">
        {countOf(affected.length, 'resource')} and {countOf(services.length, 'service')} depend on it directly or through other resources.
      </p>
      {oncall.length > 0 && (
        <div className="rounded-md border border-rose-500/30 bg-rose-500/5 px-2.5 py-2 text-xs">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-rose-200">
            <BellRing className="size-3.5" /> Would page
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {oncall.map((s) => (
              <Link key={s.id} to={`/services/${s.id}`} className="text-rose-100/90 hover:underline">
                {s.name}
              </Link>
            ))}
          </div>
        </div>
      )}
      {services.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {services.map((s) => (
            <Badge key={s} tone="violet">
              {s}
            </Badge>
          ))}
        </div>
      )}
      <ul className="max-h-64 space-y-0.5 overflow-y-auto">
        {affected.slice(0, 100).map((a) => (
          <li key={a.id}>
            <button type="button" onClick={() => onSelect(a.id)} className="flex w-full cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-zinc-800/70">
              <TypeIcon type={a.type} size={14} />
              <span className="min-w-0 flex-1 truncate text-zinc-200">{a.name}</span>
              <span className="shrink-0 text-[11px] text-zinc-500">{a.depth === 1 ? IN_LABELS[a.via].toLowerCase() : `${a.depth} hops`}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The resource details in a slide-over (catalog, changes). */
export function ResourceDrawer({ id, onClose, onSelect }: { id: string | null; onClose(): void; onSelect(id: string): void }) {
  return (
    <Drawer open={Boolean(id)} onClose={onClose} title="Resource">
      <div className="-mx-5 -my-4">{id && <ResourceDetail id={id} onSelect={onSelect} />}</div>
    </Drawer>
  );
}
