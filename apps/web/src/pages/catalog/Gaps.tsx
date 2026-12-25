import { clsx } from 'clsx';
import { ArrowRight, BellOff, CircleCheck, GitCompareArrows, GitMerge, Radar, SearchX, Siren, UserX, VolumeX } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { entityPath, parseEntityRef, type CatalogGap, type CatalogGaps } from '@shared/catalog';
import { ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { formatRps } from '../apm/util';
import { useGaps } from './api';
import { CatalogNav, EntityLink } from './parts';

type SectionKey = 'unowned' | 'noOncall' | 'orphanOncall' | 'silent' | 'drift' | 'conflicts';

const SECTIONS: { key: SectionKey; title: string; icon: ReactNode; tone: string; description: string }[] = [
  { key: 'unowned', title: 'Unowned', icon: <UserX />, tone: 'text-rose-300', description: 'Seen in traces, logs or RUM, but nobody owns them. Nobody fixes what nobody owns.' },
  { key: 'noOncall', title: 'No on-call', icon: <BellOff />, tone: 'text-amber-300', description: 'Owned, but no on-call service is linked, so alerts and the Page button have nowhere to go.' },
  { key: 'orphanOncall', title: 'Orphan on-call services', icon: <Siren />, tone: 'text-amber-300', description: 'On-call services that no catalog entity points at.' },
  { key: 'silent', title: 'Silent', icon: <VolumeX />, tone: 'text-sky-300', description: 'Defined services with no traces for 7 days, no logs for a day and no RUM application. Not instrumented, or gone.' },
  { key: 'drift', title: 'Dependency drift', icon: <GitCompareArrows />, tone: 'text-violet-300', description: 'Calls seen in traces that the caller does not declare, and declared dependencies never seen.' },
  { key: 'conflicts', title: 'Git conflicts', icon: <GitMerge />, tone: 'text-amber-300', description: 'Fields changed both in Opsvorn and in git.' },
];

const PAGE = 25;

/** Gaps: what the catalog is missing, found by comparing definitions with live telemetry. */
export default function Gaps() {
  useDocumentTitle('Catalog gaps');
  const canEdit = useCan('responder');
  const gaps = useGaps();
  const data = gaps.data;
  const count = (k: SectionKey) => (data ? data[k].length : 0);
  const total = data ? SECTIONS.reduce((n, s) => n + count(s.key), 0) : 0;
  const jump = (k: SectionKey) => document.getElementById(`gaps-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <>
      <PageHeader
        icon={<Radar />}
        title="Gaps"
        description="What the catalog is missing, found by comparing definitions with live telemetry and on-call. Fix these and every alert reaches an owner who can act on it."
      />
      <CatalogNav />
      {gaps.error ? (
        <Card>
          <ErrorState error={gaps.error} onRetry={() => gaps.refetch()} />
        </Card>
      ) : !data ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            {SECTIONS.map((s) => {
              const n = count(s.key);
              return (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => jump(s.key)}
                  className="flex cursor-pointer flex-col gap-1.5 rounded-xl border border-zinc-800/80 bg-zinc-900/60 px-4 py-3 text-left transition-colors hover:border-zinc-700"
                >
                  <span className="flex items-center gap-1.5 text-xs text-zinc-400 [&_svg]:size-3.5">
                    <span className={n ? s.tone : 'text-zinc-600'}>{s.icon}</span>
                    {s.title}
                  </span>
                  <span className={clsx('tabular text-2xl font-semibold', n ? 'text-zinc-50' : 'text-zinc-600')}>{n}</span>
                </button>
              );
            })}
          </div>
          {total === 0 && (
            <Card className="flex items-center gap-3 border-emerald-500/25 bg-emerald-500/[0.05] px-4 py-3 text-[13px] text-emerald-200">
              <CircleCheck className="size-4" />
              No gaps. Everything with telemetry has an owner, an on-call service and declared dependencies.
            </Card>
          )}
          <GapSection meta={SECTIONS[0]} items={data.unowned} action={(g) => canEdit && <FixLink to={`${entityPath(g.kind, g.name)}?edit=1`}>Set owner</FixLink>} />
          <GapSection
            meta={SECTIONS[1]}
            items={data.noOncall}
            action={(g) => canEdit && <FixLink to={`${entityPath(g.kind, g.name)}?edit=1`}>Link on-call</FixLink>}
          />
          <GapSection
            meta={SECTIONS[2]}
            items={data.orphanOncall}
            entity={(g) => {
              const id = g.ref.startsWith('oncall:') ? g.ref.slice(7) : null;
              return id ? (
                <Link to={`/services/${id}`} className="inline-flex items-center gap-1.5 font-medium text-zinc-100 hover:text-accent-300">
                  <Siren className="size-3.5 text-zinc-500" />
                  {g.name}
                </Link>
              ) : (
                g.name
              );
            }}
            action={(g) =>
              canEdit && g.ref.startsWith('oncall:') && (
                <FixLink to={`/catalog/new?name=${encodeURIComponent(slugName(g.name))}&oncall=${encodeURIComponent(g.ref.slice(7))}`}>Add to catalog</FixLink>
              )
            }
          />
          <GapSection meta={SECTIONS[3]} items={data.silent} action={() => <FixLink to="/data-sources">Instrument</FixLink>} />
          <DriftSection drift={data.drift} canEdit={canEdit} />
          <GapSection meta={SECTIONS[5]} items={data.conflicts} action={(g) => <FixLink to={entityPath(g.kind, g.name)}>Resolve</FixLink>} />
        </div>
      )}
    </>
  );
}

const slugName = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

function FixLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <ButtonLink to={to} size="xs" variant="ghost" icon={<ArrowRight />}>
      {children}
    </ButtonLink>
  );
}

function SectionShell({ meta, count, children }: { meta: (typeof SECTIONS)[number]; count: number; children: ReactNode }) {
  return (
    <div id={`gaps-${meta.key}`} className="scroll-mt-4">
      <SectionCard
        title={
          <span className="inline-flex items-center gap-2">
            <span className={clsx('[&_svg]:size-4', count ? meta.tone : 'text-zinc-600')}>{meta.icon}</span>
            {meta.title}
          </span>
        }
        description={meta.description}
        bodyClassName="p-0"
        actions={count ? <Badge tone="neutral">{count}</Badge> : <Badge tone="emerald">None</Badge>}
      >
        {children}
      </SectionCard>
    </div>
  );
}

function GapSection({
  meta,
  items,
  action,
  entity,
}: {
  meta: (typeof SECTIONS)[number];
  items: CatalogGap[];
  action: (g: CatalogGap) => ReactNode;
  entity?: (g: CatalogGap) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, PAGE);
  return (
    <SectionShell meta={meta} count={items.length}>
      {items.length === 0 ? (
        <p className="flex items-center gap-2 px-4 py-3 text-[13px] text-zinc-500">
          <CircleCheck className="size-4 text-emerald-400/80" /> Nothing here.
        </p>
      ) : (
        <>
          <ul className="divide-y divide-zinc-800/70">
            {shown.map((g) => (
              <li key={g.ref} className="flex items-center gap-3 px-4 py-2 max-sm:flex-wrap max-sm:gap-y-1">
                <div className="min-w-0 text-[13px] max-sm:flex-1 sm:w-64 sm:shrink-0">{entity ? entity(g) : <EntityLink entityRef={g.ref} className="font-medium" />}</div>
                <div className="min-w-0 flex-1 truncate text-xs text-zinc-500 max-sm:order-last max-sm:basis-full" title={g.detail}>
                  {g.detail}
                </div>
                <div className="shrink-0">{action(g)}</div>
              </li>
            ))}
          </ul>
          {items.length > PAGE && (
            <button type="button" onClick={() => setAll((v) => !v)} className="w-full cursor-pointer border-t border-zinc-800/70 px-4 py-2 text-left text-xs text-accent-300 hover:text-accent-200">
              {all ? 'Show fewer' : `Show all ${items.length}`}
            </button>
          )}
        </>
      )}
    </SectionShell>
  );
}

function DriftSection({ drift, canEdit }: { drift: CatalogGaps['drift']; canEdit: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? drift : drift.slice(0, PAGE);
  return (
    <SectionShell meta={SECTIONS[4]} count={drift.length}>
      {drift.length === 0 ? (
        <p className="flex items-center gap-2 px-4 py-3 text-[13px] text-zinc-500">
          <CircleCheck className="size-4 text-emerald-400/80" /> Declared dependencies match the traces.
        </p>
      ) : (
        <>
          <Table>
            <THead>
              <TH>Caller</TH>
              <TH>Dependency</TH>
              <TH>Drift</TH>
              <TH className="text-right">Traffic</TH>
              <TH />
            </THead>
            <tbody>
              {shown.map((d) => {
                const src = parseEntityRef(d.source);
                return (
                  <TR key={`${d.source}>${d.target}`}>
                    <TD>
                      <EntityLink entityRef={d.source} className="font-medium" />
                    </TD>
                    <TD>
                      <EntityLink entityRef={d.target} />
                    </TD>
                    <TD>
                      {d.kind === 'undeclared' ? (
                        <span className="inline-flex items-center gap-1.5 text-xs text-amber-300">
                          <SearchX className="size-3.5" /> Called, not declared
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                          <SearchX className="size-3.5" /> Declared, not seen in 24h
                        </span>
                      )}
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-400">{d.rps !== null ? formatRps(d.rps) : '—'}</TD>
                    <TD className="text-right">
                      {src && (
                        <div className="inline-flex gap-1">
                          <ButtonLink to={entityPath(src.kind, src.name, 'dependencies')} size="xs" variant="ghost">
                            Graph
                          </ButtonLink>
                          {canEdit && <FixLink to={`${entityPath(src.kind, src.name)}?edit=1`}>{d.kind === 'undeclared' ? 'Declare' : 'Review'}</FixLink>}
                        </div>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
          {drift.length > PAGE && (
            <button type="button" onClick={() => setAll((v) => !v)} className="w-full cursor-pointer border-t border-zinc-800/70 px-4 py-2 text-left text-xs text-accent-300 hover:text-accent-200">
              {all ? 'Show fewer' : `Show all ${drift.length}`}
            </button>
          )}
        </>
      )}
    </SectionShell>
  );
}
