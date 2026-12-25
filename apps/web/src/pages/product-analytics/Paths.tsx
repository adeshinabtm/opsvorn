import { clsx } from 'clsx';
import { ArrowRight, Route as RouteIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { CHART_COLORS } from '../../components/charts';
import { NumberInput, SegmentedControl, Select } from '../../components/form';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useAnalysis, type EventMatcher, type PathNode, type PathsResult, type PropFilter, type RangeKey } from './api';
import {
  BuilderCard,
  CsvButton,
  EventSelect,
  FilterChips,
  Inline,
  PaHeader,
  RangeSelect,
  SaveAnalysisButton,
  SavedBadge,
  SegmentSelect,
  Took,
  eventLabel,
  pct,
  useAnalysisState,
} from './common';

type Include = 'all' | 'pageviews' | 'events';

export interface PathsState {
  start: EventMatcher | null;
  end: EventMatcher | null;
  depth: number;
  include: Include;
  nodesPerStep: number;
  range: RangeKey;
  filters: PropFilter[];
  segmentId: string | null;
}

const DEFAULTS: PathsState = { start: null, end: null, depth: 5, include: 'all', nodesPerStep: 6, range: '7d', filters: [], segmentId: null };

type Anchor = 'none' | 'start' | 'end';

export default function Paths() {
  useDocumentTitle('Paths · Product analytics');
  const { state, setState, saved, setSavedId } = useAnalysisState<PathsState>('paths', DEFAULTS);
  const anchor: Anchor = state.start ? 'start' : state.end ? 'end' : 'none';
  const anchored = state.start ?? state.end;
  const ready = anchor === 'none' || Boolean(anchored?.event);
  const result = useAnalysis('paths', analyticsApi.paths, state, ready);

  const setAnchor = (a: Anchor) => {
    const m = anchored ?? { event: '' };
    setState({ start: a === 'start' ? m : null, end: a === 'end' ? m : null });
  };
  const setAnchored = (m: EventMatcher) => setState(anchor === 'start' ? { start: m } : { end: m });

  return (
    <div>
      <PaHeader
        tab="paths"
        actions={
          <>
            <SavedBadge saved={saved} />
            <SaveAnalysisButton kind="paths" query={state} saved={saved} onSaved={(s) => setSavedId(s.id)} />
          </>
        }
      />
      <div className="flex flex-col gap-4">
        <BuilderCard>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<Anchor>
              size="sm"
              value={anchor}
              onChange={setAnchor}
              options={[
                { value: 'none', label: 'From their first event' },
                { value: 'start', label: 'Starting at' },
                { value: 'end', label: 'Ending at' },
              ]}
            />
            {anchor !== 'none' && (
              <>
                <EventSelect value={anchored?.event ?? ''} placeholder="Choose an event…" onChange={(event) => setAnchored({ ...(anchored ?? {}), event })} />
                <FilterChips value={anchored?.filters} onChange={(filters) => setAnchored({ event: anchored?.event ?? '', ...anchored, filters })} event={anchored?.event} label="Where" />
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
            <Inline label="Show">
              <SegmentedControl<Include>
                size="sm"
                value={state.include}
                onChange={(include) => setState({ include })}
                options={[
                  { value: 'all', label: 'Pages and events' },
                  { value: 'pageviews', label: 'Pages' },
                  { value: 'events', label: 'Events' },
                ]}
              />
            </Inline>
            <Inline label="Steps">
              <Select
                aria-label="Steps"
                inputSize="sm"
                className="w-20"
                value={String(state.depth)}
                onChange={(e) => setState({ depth: Number(e.target.value) })}
                options={[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ value: String(n), label: String(n) }))}
              />
            </Inline>
            <Inline label="Nodes per step">
              <NumberInput inputSize="sm" className="w-20" min={2} max={20} value={state.nodesPerStep} onChange={(n) => setState({ nodesPerStep: Math.min(20, Math.max(2, n ?? 6)) })} />
            </Inline>
            <Inline label="Where">
              <FilterChips value={state.filters} onChange={(filters) => setState({ filters })} />
            </Inline>
            <Inline label="Users in">
              <SegmentSelect value={state.segmentId} onChange={(segmentId) => setState({ segmentId })} />
            </Inline>
          </div>
        </BuilderCard>

        {!ready ? (
          <EmptyState icon={<RouteIcon className="size-6" />} title="Choose an event" description="Pick where paths start or end." />
        ) : result.error ? (
          <ErrorState error={result.error} onRetry={() => void result.refetch()} />
        ) : !result.data ? (
          <LoadingState />
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', result.isFetching && 'opacity-60')}>
            <SectionCard
              title="User paths"
              description={
                <span>
                  {pluralize(result.data.people, 'person', 'people')} <Took ms={result.data.tookMs} />
                </span>
              }
              actions={<RangeSelect value={state.range} onChange={(range) => setState({ range })} />}
              bodyClassName="p-0"
            >
              {result.data.nodes.length ? <Sankey r={result.data} depth={state.depth} alignEnd={anchor === 'end'} /> : <EmptyState compact title="No paths in this range" />}
            </SectionCard>
            {result.data.topPaths.length > 0 && (
              <SectionCard
                title="Most common paths"
                bodyClassName="p-0"
                actions={
                  <CsvButton filename="paths" rows={() => [['path', 'people'], ...result.data!.topPaths.map((p) => [p.path.join(' → '), p.count])]} />
                }
              >
                <Table>
                  <THead>
                    <TH className="w-10">#</TH>
                    <TH>Path</TH>
                    <TH className="text-right">People</TH>
                    <TH className="text-right">Share</TH>
                  </THead>
                  <tbody>
                    {result.data.topPaths.map((p, i) => (
                      <TR key={i}>
                        <TD className="text-zinc-500">{i + 1}</TD>
                        <TD>
                          <div className="flex flex-wrap items-center gap-1">
                            {p.path.map((n, j) => (
                              <span key={j} className="flex items-center gap-1">
                                {j > 0 && <ArrowRight className="size-3 text-zinc-600" />}
                                <span className="rounded border border-zinc-800 bg-zinc-950/50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">{nodeLabel(n)}</span>
                              </span>
                            ))}
                          </div>
                        </TD>
                        <TD className="tabular text-right text-zinc-200">{formatNumber(p.count)}</TD>
                        <TD className="tabular text-right text-zinc-400">{pct(result.data!.people ? p.count / result.data!.people : 0)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </SectionCard>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const nodeLabel = (name: string) => (name.startsWith('/') || name === 'Other' ? name : eventLabel(name));

function colorOf(name: string) {
  if (name === 'Other') return '#52525b';
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return CHART_COLORS[Math.abs(h) % CHART_COLORS.length]!;
}

const NODE_W = 10;
const COL_W = 210;
const HEIGHT = 440;
const GAP = 10;
const TOP = 16;

interface Placed extends PathNode {
  x: number;
  y: number;
  h: number;
}

/** Hand-built Sankey: one column per step, node height ∝ people, curved links between steps. */
function Sankey({ r, depth, alignEnd }: { r: PathsResult; depth: number; alignEnd: boolean }) {
  const [hover, setHover] = useState<string | null>(null);
  const layout = useMemo(() => {
    const steps = Math.max(depth, ...r.nodes.map((n) => n.step + 1));
    const cols: PathNode[][] = Array.from({ length: steps }, () => []);
    for (const n of r.nodes) cols[n.step]?.push(n);
    for (const c of cols) c.sort((a, b) => Number(a.name === 'Other') - Number(b.name === 'Other') || b.count - a.count);
    const used = cols.map((c, i) => ({ c, i })).filter((x) => x.c.length);
    const firstStep = used[0]?.i ?? 0;
    const maxTotal = Math.max(1, ...cols.map((c) => c.reduce((a, n) => a + n.count, 0)));
    const maxNodes = Math.max(1, ...cols.map((c) => c.length));
    const scale = (HEIGHT - TOP * 2 - GAP * (maxNodes - 1)) / maxTotal;
    const placed = new Map<string, Placed>();
    for (const [i, c] of cols.entries()) {
      let y = TOP;
      for (const n of c) {
        const h = Math.max(2, n.count * scale);
        placed.set(n.id, { ...n, x: 12 + (i - firstStep) * COL_W, y, h });
        y += h + GAP;
      }
    }
    // Stack links within their source (outgoing) and target (incoming) nodes, ordered by the other end's position.
    const outOffset = new Map<string, number>();
    const inOffset = new Map<string, number>();
    const links = [...r.links]
      .filter((l) => placed.has(l.source) && placed.has(l.target))
      .sort((a, b) => placed.get(a.source)!.y - placed.get(b.source)!.y || placed.get(a.target)!.y - placed.get(b.target)!.y)
      .map((l) => {
        const s = placed.get(l.source)!;
        const t = placed.get(l.target)!;
        const w = Math.max(1, l.count * scale);
        const so = outOffset.get(s.id) ?? 0;
        const to = inOffset.get(t.id) ?? 0;
        outOffset.set(s.id, so + w);
        inOffset.set(t.id, to + w);
        const x0 = s.x + NODE_W;
        const x1 = t.x;
        const y0 = s.y + so + w / 2;
        const y1 = t.y + to + w / 2;
        const mx = (x0 + x1) / 2;
        return { ...l, w, d: `M${x0},${y0} C${mx},${y0} ${mx},${y1} ${x1},${y1}`, color: colorOf(s.name) };
      });
    const width = 12 + (used.length ? used[used.length - 1]!.i - firstStep : 0) * COL_W + NODE_W + 190;
    return { nodes: [...placed.values()], links, width, firstStep };
  }, [r, depth]);

  const related = (l: { source: string; target: string }) => !hover || l.source === hover || l.target === hover;
  return (
    <div className="overflow-x-auto p-4">
      <svg width={layout.width} height={HEIGHT} role="img" aria-label="User paths diagram" className="block">
        <g>
          {layout.links.map((l) => (
            <path
              key={`${l.source}>${l.target}`}
              d={l.d}
              fill="none"
              stroke={l.color}
              strokeWidth={l.w}
              strokeOpacity={related(l) ? (hover ? 0.5 : 0.22) : 0.06}
              className="transition-[stroke-opacity]"
            >
              <title>{`${nodeLabel(l.source.slice(l.source.indexOf(':') + 1))} → ${nodeLabel(l.target.slice(l.target.indexOf(':') + 1))}: ${formatNumber(l.count)}`}</title>
            </path>
          ))}
        </g>
        <g>
          {layout.nodes.map((n) => {
            const label = nodeLabel(n.name);
            const short = label.length > 26 ? `${label.slice(0, 25)}…` : label;
            const dropH = n.count ? (n.dropOff / n.count) * n.h : 0;
            return (
              <g key={n.id} onMouseEnter={() => setHover(n.id)} onMouseLeave={() => setHover(null)} className="cursor-default">
                <rect x={n.x} y={n.y} width={NODE_W} height={n.h} rx={2} fill={colorOf(n.name)} fillOpacity={!hover || hover === n.id ? 0.95 : 0.5} />
                {dropH >= 1 && <rect x={n.x} y={n.y + n.h - dropH} width={NODE_W} height={dropH} rx={2} fill="#f43f5e" fillOpacity={0.75} />}
                <text x={n.x + NODE_W + 6} y={n.y + Math.min(n.h / 2, 12) + 4} fontSize={11} fill="var(--color-zinc-300)">
                  {short}
                  <tspan fill="var(--color-zinc-500)"> {formatNumber(n.count)}</tspan>
                </text>
                <title>{`${label}\nStep ${n.step + 1 - layout.firstStep}: ${pluralize(n.count, 'person', 'people')}${n.dropOff ? `\n${formatNumber(n.dropOff)} ended here` : ''}`}</title>
              </g>
            );
          })}
        </g>
      </svg>
      <div className="mt-2 flex items-center gap-4 text-[11px] text-zinc-500">
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-1.5 rounded-sm bg-rose-500/75" /> People whose path ended at this step
        </span>
        {alignEnd && <span>Paths are aligned on the last step.</span>}
      </div>
    </div>
  );
}
