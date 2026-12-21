import { clsx } from 'clsx';
import { Activity, Boxes, Gauge, Globe, History, Network, ScrollText, Server, Waypoints } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { resourceTypeLabel, type PostureDiffEntry, type PostureResourceDetail, type PostureSnapshot, type TelemetryLink } from '@shared/posture';
import { CodeBlock, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card, Muted } from '../../components/ui';
import { formatDateTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useResource } from './api';
import { BASE, ConfigValue, FindingsTable, ProviderBadge, RiskMeter, SeverityCounts } from './parts';

type Tab = 'findings' | 'config' | 'relationships' | 'history';

const LINK_ICONS: Record<TelemetryLink['kind'], ReactNode> = {
  metrics: <Gauge />,
  logs: <ScrollText />,
  apm: <Waypoints />,
  infrastructure: <Server />,
  events: <Activity />,
};

export default function ResourceDetail() {
  const { id } = useParams();
  const resource = useResource(id);
  useDocumentTitle(resource.data ? `${resource.data.name} · Inventory` : 'Resource');
  return <QueryState query={resource}>{(r) => <ResourceView resource={r} />}</QueryState>;
}

function ResourceView({ resource: r }: { resource: PostureResourceDetail }) {
  const [tab, setTab] = useState<Tab>('findings');
  const active = r.findings.filter((f) => f.state === 'open' || f.state === 'muted');
  const counts = active
    .filter((f) => f.state === 'open')
    .reduce<Record<string, number>>((acc, f) => ((acc[f.severity] = (acc[f.severity] ?? 0) + 1), acc), {});
  return (
    <>
      <PageHeader
        back={{ to: `${BASE}/inventory`, label: 'Inventory' }}
        icon={<Boxes />}
        title={r.name}
        meta={
          <>
            <ProviderBadge provider={r.provider} full />
            <span>{resourceTypeLabel(r.type)}</span>
            <span className="text-zinc-600">·</span>
            <span>{r.accountName}</span>
            <span className="text-zinc-600">·</span>
            <span>{r.region ?? 'global'}</span>
            {r.internetExposed && (
              <Badge tone="rose" icon={<Globe />}>
                Internet-exposed
              </Badge>
            )}
            {r.deletedAt && <Badge tone="slate">Deleted {formatDateTime(r.deletedAt)}</Badge>}
          </>
        }
        actions={
          r.links.length > 0 && (
            <>
              {r.links.map((l) => (
                <ButtonLink key={l.url} to={l.url} size="sm" icon={LINK_ICONS[l.kind]}>
                  {l.label}
                </ButtonLink>
              ))}
            </>
          )
        }
      />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-3">
          <Tabs<Tab>
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'findings', label: 'Findings', count: active.length },
              { value: 'config', label: 'Configuration' },
              { value: 'relationships', label: 'Relationships', count: r.relationships.length, icon: <Network /> },
              { value: 'history', label: 'Change history', count: r.history.length, icon: <History /> },
            ]}
          />
          {tab === 'findings' && (
            <Card className="overflow-hidden">
              <FindingsTable
                findings={r.findings}
                hideResource
                empty={<EmptyState compact title="No findings" description="Every enabled rule passes on this resource." />}
              />
            </Card>
          )}
          {tab === 'config' && <CodeBlock code={JSON.stringify(r.config, null, 2)} label="Configuration from the last scan" className="max-h-[640px] overflow-auto" />}
          {tab === 'relationships' && <Relationships resource={r} />}
          {tab === 'history' && <ChangeHistory history={r.history} />}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Risk">
            <div className="flex items-center justify-between gap-3">
              {active.length ? <RiskMeter score={r.riskScore} /> : <span className="text-[13px] text-emerald-400">All checks pass</span>}
              <SeverityCounts counts={counts} empty="No open findings" />
            </div>
          </SectionCard>
          <SectionCard title="Details">
            <DescriptionList
              items={[
                [
                  'Resource ID',
                  <code key="rid" className="font-mono text-[11px] break-all text-zinc-300">
                    {r.resourceId}
                  </code>,
                ],
                ['Owner', r.owner ?? <Muted key="o">Unowned</Muted>],
                ['Service', r.service ?? <Muted key="s">None</Muted>],
                ['Discovered', <RelativeTime key="d" value={r.firstSeenAt} />],
                ['Last scanned', <RelativeTime key="l" value={r.lastSeenAt} />],
                ['Last changed', <RelativeTime key="c" value={r.changedAt} fallback="No changes seen" />],
              ]}
            />
          </SectionCard>
          <SectionCard title="Tags">
            {Object.keys(r.tags).length ? (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(r.tags).map(([k, v]) => (
                  <Badge key={k} tone="neutral" className="font-mono text-[11px]">
                    {k}
                    {v ? `=${v}` : ''}
                  </Badge>
                ))}
              </div>
            ) : (
              <Muted className="text-xs">No tags. Tag resources with service, owner or data classification to route findings and raise risk.</Muted>
            )}
          </SectionCard>
        </div>
      </div>
    </>
  );
}

function Relationships({ resource }: { resource: PostureResourceDetail }) {
  if (!resource.relationships.length)
    return (
      <Card>
        <EmptyState compact icon={<Network />} title="No relationships" description="No other resource references this one, and it references none." />
      </Card>
    );
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <TH>Relationship</TH>
          <TH>Resource</TH>
          <TH>Type</TH>
        </THead>
        <tbody>
          {resource.relationships.map((rel, i) => (
            <TR key={`${rel.type}-${rel.target.resourceId}-${i}`}>
              <TD className="text-xs text-zinc-400">{rel.label}</TD>
              <TD className="max-w-[28rem]">
                {rel.target.id ? (
                  <Link to={`${BASE}/inventory/${rel.target.id}`} className="text-[13px] font-medium text-zinc-100 hover:underline">
                    {rel.target.name}
                  </Link>
                ) : (
                  <span className="text-[13px] text-zinc-300">{rel.target.name}</span>
                )}
                <div className="truncate font-mono text-[11px] text-zinc-500" title={rel.target.resourceId}>
                  {rel.target.resourceId}
                </div>
              </TD>
              <TD className="text-xs text-zinc-400">{rel.target.type ? resourceTypeLabel(rel.target.type) : <Muted>Outside the inventory</Muted>}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

const SNAPSHOT_TONES = { created: 'emerald', changed: 'sky', deleted: 'rose' } as const;
const OP_STYLES: Record<PostureDiffEntry['op'], string> = {
  add: 'text-emerald-300',
  remove: 'text-rose-300',
  change: 'text-amber-200',
};

function ChangeHistory({ history }: { history: PostureSnapshot[] }) {
  if (!history.length)
    return (
      <Card>
        <EmptyState compact icon={<History />} title="No changes recorded" description="Configuration changes between scans show up here as field-level diffs." />
      </Card>
    );
  return (
    <div className="flex flex-col gap-3">
      {history.map((s) => (
        <Card key={s.id} className="overflow-hidden">
          <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
            <Badge tone={SNAPSHOT_TONES[s.kind]}>{s.kind === 'created' ? 'Discovered' : s.kind === 'deleted' ? 'Deleted' : 'Changed'}</Badge>
            <span className="text-xs text-zinc-400" title={formatDateTime(s.at)}>
              <RelativeTime value={s.at} />
            </span>
            {s.kind === 'changed' && <span className="ml-auto text-[11px] text-zinc-500">{pluralize(s.diff.length, 'field')}</span>}
          </div>
          {s.diff.length > 0 && (
            <Table>
              <THead>
                <TH>Field</TH>
                <TH>Before</TH>
                <TH>After</TH>
              </THead>
              <tbody>
                {s.diff.map((d) => (
                  <TR key={d.path}>
                    <TD className={clsx('font-mono text-xs', OP_STYLES[d.op])}>{d.path}</TD>
                    <TD>{d.op === 'add' ? <Muted className="text-xs">—</Muted> : <ConfigValue value={d.before} />}</TD>
                    <TD>{d.op === 'remove' ? <Muted className="text-xs">removed</Muted> : <ConfigValue value={d.after} />}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      ))}
    </div>
  );
}
