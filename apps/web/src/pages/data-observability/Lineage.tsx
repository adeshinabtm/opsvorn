import { clsx } from 'clsx';
import { Crosshair, GitFork, Minus, Network, Plus, Radar, Scan, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { ColumnLineageEdge, LineageGraph, LineageNode } from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState } from '../../components/data';
import { SearchInput, Select, Toggle } from '../../components/form';
import { Badge, Button, ButtonLink, Card, IconButton, Spinner } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useDataJobs, useImpact, useLineage } from './api';
import { edgeKey, edgePath, fieldY, HEAD_H, layoutGraph, NODE_W, reach, type Layout, type NodeFields, type Placed } from './lineageLayout';
import { BASE, DataNav, datasetPath, HealthBadge, integrationLabel, IntegrationIcon, jobPath, noun, platformLabel, PlatformIcon, RUN_STATE_META, RunStateBadge, useParam } from './util';

const FIELD_MAX = 14;
const DEPTHS = [1, 2, 3, 4, 5, 6, 8, 10];

export default function Lineage() {
  useDocumentTitle('Lineage');
  const [focus, setFocus] = useParam('focus');
  const [depth, setDepth] = useParam('depth', '3');
  const [qParam, setQParam] = useParam('q');
  const [integration, setIntegration] = useParam('integration');
  const [collapse, setCollapse] = useParam('collapse');
  const [sel, setSel] = useParam('sel');
  const [field, setField] = useParam('field');
  const [qInput, setQInput] = useState(qParam);
  const q = useDebounced(qInput, 350);
  useEffect(() => {
    if (q !== qParam) setQParam(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const graph = useLineage({
    focus: focus || undefined,
    depth: focus ? Number(depth) || 3 : undefined,
    q: q || undefined,
    integration: integration || undefined,
    collapse: collapse ? true : undefined,
    limit: 300,
  });
  const integrations = useDataJobs({ limit: 1, topLevel: true }).data?.integrations ?? [];
  const select = useCallback(
    (id: string | null) => {
      setSel(id);
      setField(null);
    },
    [setSel, setField],
  );
  return (
    <>
      <PageHeader
        icon={<GitFork />}
        title="Lineage"
        description="How data flows between jobs and datasets, down to individual columns. Select a node to trace it and see what breaks downstream if it fails."
      />
      <DataNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={qInput} onChange={setQInput} placeholder="Find jobs or datasets (globs work)…" className="sm:w-72" />
        <Select
          inputSize="sm"
          value={integration}
          onChange={(e) => setIntegration(e.target.value)}
          placeholder="All integrations"
          options={integrations.map((i) => ({ value: i, label: integrationLabel(i) }))}
          className="w-40"
        />
        {focus && (
          <Select
            inputSize="sm"
            value={depth}
            onChange={(e) => setDepth(e.target.value)}
            options={DEPTHS.map((d) => ({ value: String(d), label: `${d} ${noun(d, 'hop')} each way` }))}
            className="w-40"
          />
        )}
        <Toggle size="sm" checked={Boolean(collapse)} onChange={(v) => setCollapse(v ? '1' : '')} label="Group tasks into pipelines" className="ml-1" />
        {focus && <FocusChip focus={focus} graph={graph.data} onClear={() => setFocus(null)} />}
        <div className="ml-auto flex items-center gap-2 text-xs text-zinc-500">
          {graph.isFetching && <Spinner className="size-3.5" />}
          {graph.data && (
            <span>
              {formatNumber(graph.data.nodes.filter((n) => n.kind === 'job').length)} jobs · {formatNumber(graph.data.nodes.filter((n) => n.kind === 'dataset').length)} datasets
            </span>
          )}
          {graph.data?.truncated && (
            <Badge tone="amber" title="The graph was cut at 300 nodes. Focus on a node or filter to see the rest.">
              truncated
            </Badge>
          )}
        </div>
      </div>
      <QueryState query={graph}>
        {(data) =>
          data.nodes.length ? (
            <GraphView graph={data} sel={sel || null} field={field || null} onSelect={select} onField={(f) => setField(f)} onFocus={(id) => setFocus(id)} />
          ) : (
            <Card>
              {q || integration ? (
                <EmptyState icon={<GitFork />} title="Nothing matches" description="No job or dataset in the graph matches these filters." />
              ) : (
                <EmptyState
                  icon={<GitFork />}
                  title="No lineage yet"
                  description="Lineage is built from the inputs and outputs in OpenLineage events and from dbt manifests. Connect a pipeline to see it here."
                  action={
                    <ButtonLink to={`${BASE}/setup`} variant="primary">
                      Connect a pipeline
                    </ButtonLink>
                  }
                />
              )}
            </Card>
          )
        }
      </QueryState>
    </>
  );
}

function FocusChip({ focus, graph, onClear }: { focus: string; graph: LineageGraph | undefined; onClear: () => void }) {
  const node = graph?.nodes.find((n) => n.id === focus);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-accent-500/30 bg-accent-500/10 py-1 pr-1 pl-2 text-xs text-accent-200">
      <Crosshair className="size-3.5" />
      <span className="max-w-[220px] truncate">Around {node ? node.label : focus.startsWith('job:') ? 'job' : 'dataset'}</span>
      <button type="button" onClick={onClear} className="cursor-pointer rounded p-0.5 text-accent-300 hover:bg-accent-500/20" aria-label="Show the whole estate">
        <X className="size-3.5" />
      </button>
    </span>
  );
}

interface View {
  x: number;
  y: number;
  k: number;
}

const fieldKey = (node: string, f: string) => `${node}|${f}`;

function GraphView({
  graph,
  sel,
  field,
  onSelect,
  onField,
  onFocus,
}: {
  graph: LineageGraph;
  sel: string | null;
  field: string | null;
  onSelect: (id: string | null) => void;
  onField: (f: string | null) => void;
  onFocus: (id: string) => void;
}) {
  const navigate = useNavigate();
  // A pipeline in focus has no edges of its own (its tasks do); drop it when it would float alone.
  const nodes = useMemo(() => {
    const linked = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
    return graph.nodes.length > 1 ? graph.nodes.filter((n) => linked.has(n.id) || n.id !== graph.focus) : graph.nodes;
  }, [graph]);
  const selected = sel && nodes.some((n) => n.id === sel) ? sel : null;

  // Column lineage shown for the selected dataset and the datasets its columns connect to.
  const columnEdges = useMemo<ColumnLineageEdge[]>(() => {
    if (!selected?.startsWith('dataset:')) return [];
    const near = graph.columns.filter((c) => c.fromDataset === selected || c.toDataset === selected);
    const expanded = new Set([selected, ...near.flatMap((c) => [c.fromDataset, c.toDataset])]);
    return graph.columns.filter((c) => expanded.has(c.fromDataset) && expanded.has(c.toDataset));
  }, [graph.columns, selected]);
  const fieldsByNode = useMemo(() => {
    const m = new Map<string, NodeFields>();
    if (!selected?.startsWith('dataset:')) return m;
    const used = new Map<string, Set<string>>();
    const mark = (n: string, f: string) => (used.get(n) ?? used.set(n, new Set()).get(n)!).add(f);
    for (const c of columnEdges) {
      mark(c.fromDataset, c.fromField);
      mark(c.toDataset, c.toField);
    }
    const ids = new Set([selected, ...used.keys()]);
    for (const n of nodes) {
      if (!ids.has(n.id)) continue;
      const linked = used.get(n.id) ?? new Set<string>();
      const ordered = [...n.fields.filter((f) => linked.has(f)), ...[...linked].filter((f) => !n.fields.includes(f)), ...n.fields.filter((f) => !linked.has(f))];
      const cap = n.id === selected ? FIELD_MAX : Math.min(FIELD_MAX, Math.max(linked.size, 4));
      m.set(n.id, { fields: ordered.slice(0, cap), more: Math.max(0, ordered.length - cap) });
    }
    return m;
  }, [columnEdges, nodes, selected]);

  const layout = useMemo<Layout>(() => layoutGraph(nodes, graph.edges, (n) => fieldsByNode.get(n.id) ?? null), [nodes, graph.edges, fieldsByNode]);

  // Highlight: everything upstream and downstream of the selection.
  const lit = useMemo(() => {
    if (!selected) return null;
    const up = reach(selected, graph.edges, 'up');
    const down = reach(selected, graph.edges, 'down');
    return { up, down, all: new Set([selected, ...up, ...down]) };
  }, [graph.edges, selected]);
  const edgeLit = (from: string, to: string) =>
    !lit ? null : (lit.up.has(from) && (to === selected || lit.up.has(to))) || ((from === selected || lit.down.has(from)) && lit.down.has(to)) ? 'on' : 'off';

  // Column path through the selected field, both directions.
  const fieldLit = useMemo(() => {
    if (!field) return null;
    const keys = new Set([field]);
    const fwd = new Map<string, string[]>();
    const bwd = new Map<string, string[]>();
    for (const c of graph.columns) {
      const a = fieldKey(c.fromDataset, c.fromField);
      const b = fieldKey(c.toDataset, c.toField);
      (fwd.get(a) ?? fwd.set(a, []).get(a)!).push(b);
      (bwd.get(b) ?? bwd.set(b, []).get(b)!).push(a);
    }
    for (const adj of [fwd, bwd]) {
      const queue = [field];
      while (queue.length) {
        for (const n of adj.get(queue.pop()!) ?? []) {
          if (!keys.has(n)) {
            keys.add(n);
            queue.push(n);
          }
        }
      }
    }
    return keys;
  }, [graph.columns, field]);

  // Pan and zoom.
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const moved = useRef(false);
  // The automatic view keeps nodes readable, starting from the focus (or the sources on the left);
  // "Fit to screen" shows the whole graph however small that makes it.
  const fit = useCallback(
    (all: boolean) => {
      const el = box.current;
      if (!el) return;
      const { width, height } = el.getBoundingClientRect();
      const k = Math.min(1.1, Math.max(all ? 0.15 : 0.8, Math.min(width / layout.width, height / layout.height)));
      const anchor = all || !graph.focus ? undefined : layout.placed.get(graph.focus);
      const place = (size: number, room: number, center: number | undefined) =>
        size <= room ? (room - size) / 2 : center === undefined ? 24 : Math.min(24, Math.max(room - size - 24, room / 2 - center * k));
      setView({
        k,
        x: place(layout.width * k, width, anchor && anchor.x + NODE_W / 2),
        y: place(layout.height * k, height, anchor && anchor.y + HEAD_H / 2),
      });
    },
    [layout, graph.focus],
  );
  const shape = useMemo(() => nodes.map((n) => n.id).join(','), [nodes]);
  useEffect(() => {
    fit(false);
    // Refit only when the set of nodes changes, not when a selection expands a node.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      setView((v) => {
        const k = Math.min(2.5, Math.max(0.1, v.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));
        return { k, x: mx - ((mx - v.x) * k) / v.k, y: my - ((my - v.y) * k) / v.k };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  const zoomBy = (f: number) => {
    const el = box.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setView((v) => {
      const k = Math.min(2.5, Math.max(0.1, v.k * f));
      return { k, x: width / 2 - ((width / 2 - v.x) * k) / v.k, y: height / 2 - ((height / 2 - v.y) * k) / v.k };
    });
  };
  // Bring a newly selected node into view if it is off screen.
  useEffect(() => {
    const p = selected ? layout.placed.get(selected) : undefined;
    const el = box.current;
    if (!p || !el) return;
    const { width, height } = el.getBoundingClientRect();
    setView((v) => {
      const left = v.x + p.x * v.k;
      const top = v.y + p.y * v.k;
      const inside = left > 0 && top > 0 && left + NODE_W * v.k < width - 320 && top + HEAD_H * v.k < height;
      return inside ? v : { ...v, x: (width - 320) / 2 - (p.x + NODE_W / 2) * v.k, y: height / 2 - (p.y + HEAD_H / 2) * v.k };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) onSelect(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onSelect]);

  const placed = [...layout.placed.values()];
  return (
    <Card className="relative flex h-[calc(100vh-230px)] min-h-[520px] overflow-hidden">
      <div
        ref={box}
        className="relative min-w-0 flex-1 cursor-grab touch-none overflow-hidden bg-[radial-gradient(circle,rgba(63,63,70,0.35)_1px,transparent_1px)] [background-size:22px_22px] select-none active:cursor-grabbing"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
          moved.current = false;
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const dx = e.clientX - d.x;
          const dy = e.clientY - d.y;
          if (!d.moved && Math.hypot(dx, dy) < 4) return;
          if (!d.moved) {
            d.moved = true;
            e.currentTarget.setPointerCapture(e.pointerId);
          }
          moved.current = true;
          setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onClick={() => {
          if (!moved.current) onSelect(null);
        }}
      >
        <div className="absolute top-0 left-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, width: layout.width, height: layout.height }}>
          <svg width={layout.width} height={layout.height} className="absolute inset-0 overflow-visible">
            <defs>
              {(['base', 'on', 'off'] as const).map((m) => (
                <marker key={m} id={`lin-arrow-${m}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                  <path d="M0,0.5 L7.5,4 L0,7.5 z" className={m === 'on' ? 'fill-accent-400' : m === 'off' ? 'fill-zinc-800' : 'fill-zinc-500'} />
                </marker>
              ))}
            </defs>
            {graph.edges.map((e) => {
              const a = layout.placed.get(e.from);
              const b = layout.placed.get(e.to);
              if (!a || !b) return null;
              const state = edgeLit(e.from, e.to) ?? 'base';
              return (
                <path
                  key={edgeKey(e)}
                  d={edgePath(a.x + NODE_W, a.y + HEAD_H / 2, b.x, b.y + HEAD_H / 2)}
                  fill="none"
                  markerEnd={`url(#lin-arrow-${state})`}
                  strokeWidth={state === 'on' ? 2 : 1.25}
                  className={clsx(state === 'on' ? 'stroke-accent-400' : state === 'off' ? 'stroke-zinc-800' : 'stroke-zinc-600', layout.back.has(edgeKey(e)) && 'opacity-70')}
                  strokeDasharray={layout.back.has(edgeKey(e)) ? '5 4' : undefined}
                />
              );
            })}
          </svg>
          {placed.map((p) => (
            <GraphNode
              key={p.node.id}
              p={p}
              focus={p.node.id === graph.focus}
              selected={p.node.id === selected}
              dim={Boolean(lit && !lit.all.has(p.node.id))}
              field={field}
              fieldLit={fieldLit}
              onClick={() => {
                if (!moved.current) onSelect(p.node.id === selected ? null : p.node.id);
              }}
              onOpen={() => navigate(p.node.kind === 'job' ? jobPath(p.node.entityId) : datasetPath(p.node.entityId))}
              onField={(f) => {
                if (moved.current) return;
                const k = fieldKey(p.node.id, f);
                onField(field === k ? null : k);
              }}
            />
          ))}
          {columnEdges.length > 0 && (
            <svg width={layout.width} height={layout.height} className="pointer-events-none absolute inset-0 overflow-visible">
              {columnEdges.map((c, i) => {
                const a = layout.placed.get(c.fromDataset);
                const b = layout.placed.get(c.toDataset);
                const ai = a?.fields?.fields.indexOf(c.fromField) ?? -1;
                const bi = b?.fields?.fields.indexOf(c.toField) ?? -1;
                if (!a || !b || ai < 0 || bi < 0) return null;
                const on = fieldLit ? fieldLit.has(fieldKey(c.fromDataset, c.fromField)) && fieldLit.has(fieldKey(c.toDataset, c.toField)) : null;
                return (
                  <path
                    key={i}
                    d={edgePath(a.x + NODE_W, a.y + fieldY(ai), b.x, b.y + fieldY(bi))}
                    fill="none"
                    strokeWidth={on ? 2 : 1.25}
                    className={clsx(on ? 'stroke-violet-300' : on === false ? 'stroke-violet-400/15' : 'stroke-violet-400/60')}
                  />
                );
              })}
            </svg>
          )}
        </div>
        <div className="absolute top-3 left-3 flex flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-950/90 p-1 shadow-lg" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <IconButton label="Zoom in" size="sm" onClick={() => zoomBy(1.25)}>
            <Plus className="size-4" />
          </IconButton>
          <IconButton label="Zoom out" size="sm" onClick={() => zoomBy(0.8)}>
            <Minus className="size-4" />
          </IconButton>
          <IconButton label="Fit to screen" size="sm" onClick={() => fit(true)}>
            <Scan className="size-4" />
          </IconButton>
        </div>
        <Legend />
      </div>
      {selected && (
        <SidePanel
          node={nodes.find((n) => n.id === selected)!}
          graph={graph}
          lit={lit}
          field={field}
          onClose={() => onSelect(null)}
          onFocus={() => onFocus(selected)}
          onField={(f) => onField(field === f ? null : f)}
          isFocus={selected === graph.focus}
        />
      )}
    </Card>
  );
}

function nodeTone(n: LineageNode): string {
  if (n.kind === 'job') {
    if (n.state === 'failed' || n.health === 'failing') return 'border-rose-500/60';
    if (n.state === 'running') return 'border-sky-500/50';
    return 'border-zinc-700';
  }
  if (n.health === 'failing') return 'border-rose-500/60';
  if (n.health === 'stale') return 'border-amber-500/50';
  return 'border-zinc-700';
}

const HEALTH_DOT: Record<LineageNode['health'], string> = { ok: 'bg-emerald-400', stale: 'bg-amber-400', failing: 'bg-rose-400', unknown: 'bg-zinc-600' };

function GraphNode({
  p,
  focus,
  selected,
  dim,
  field,
  fieldLit,
  onClick,
  onOpen,
  onField,
}: {
  p: Placed;
  focus: boolean;
  selected: boolean;
  dim: boolean;
  field: string | null;
  fieldLit: Set<string> | null;
  onClick: () => void;
  onOpen: () => void;
  onField: (f: string) => void;
}) {
  const n = p.node;
  const job = n.kind === 'job';
  const dot = job ? (n.state ? RUN_STATE_META[n.state].dot : 'bg-zinc-600') : HEALTH_DOT[n.health];
  return (
    <div
      className={clsx(
        'absolute overflow-hidden border shadow-md shadow-black/30 transition-[opacity,box-shadow]',
        job ? 'rounded-xl bg-zinc-900' : 'rounded-md bg-zinc-950',
        nodeTone(n),
        selected && 'ring-2 ring-accent-400',
        focus && !selected && 'ring-2 ring-accent-500/40',
        dim && 'opacity-35',
      )}
      style={{ left: p.x, top: p.y, width: NODE_W, height: p.h }}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      title={`${n.namespace}\n${n.name}\n\nClick to trace, double-click to open`}
    >
      <div className="flex cursor-pointer items-center gap-2 px-2.5" style={{ height: HEAD_H }}>
        {job ? <IntegrationIcon integration={n.type} /> : <PlatformIcon platform={n.type} />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] leading-tight font-medium text-zinc-100">{n.label}</div>
          <div className="truncate text-[10.5px] leading-tight text-zinc-500">{job ? `${integrationLabel(n.type)} job` : n.namespace}</div>
        </div>
        <span className={clsx('size-2 shrink-0 rounded-full', dot)} />
      </div>
      {p.fields && (
        <div className="border-t border-zinc-800 py-1">
          {p.fields.fields.map((f) => {
            const k = fieldKey(n.id, f);
            const on = fieldLit?.has(k);
            return (
              <button
                key={f}
                type="button"
                className={clsx(
                  'flex w-full cursor-pointer items-center px-2.5 text-left font-mono text-[11px]',
                  field === k ? 'bg-violet-500/20 text-violet-100' : on ? 'text-violet-200' : fieldLit ? 'text-zinc-600' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100',
                )}
                style={{ height: 20 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onField(f);
                }}
              >
                <span className="truncate">{f}</span>
              </button>
            );
          })}
          {p.fields.more > 0 && (
            <div className="flex items-center px-2.5 text-[11px] text-zinc-600" style={{ height: 20 }}>
              +{p.fields.more} more
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Legend() {
  return (
    <div
      className="absolute bottom-3 left-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-950/90 px-3 py-1.5 text-[11px] text-zinc-500"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="inline-flex items-center gap-1.5">
        <span className="h-3 w-4 rounded-[5px] border border-zinc-600 bg-zinc-900" />
        Job
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-3 w-4 rounded-[2px] border border-zinc-600 bg-zinc-950" />
        Dataset
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-3 w-4 rounded-[2px] border border-rose-500/70" />
        Failing
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-3 w-4 rounded-[2px] border border-amber-500/70" />
        Stale
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-4 bg-violet-400/70" />
        Column lineage
      </span>
      <span className="hidden text-zinc-600 md:inline">Scroll to zoom · drag to pan · double-click to open</span>
    </div>
  );
}

function SidePanel({
  node,
  graph,
  lit,
  field,
  isFocus,
  onClose,
  onFocus,
  onField,
}: {
  node: LineageNode;
  graph: LineageGraph;
  lit: { up: Set<string>; down: Set<string> } | null;
  field: string | null;
  isFocus: boolean;
  onClose: () => void;
  onFocus: () => void;
  onField: (f: string) => void;
}) {
  const impact = useImpact(node.id);
  const job = node.kind === 'job';
  const open = job ? jobPath(node.entityId) : datasetPath(node.entityId);
  const count = (set: Set<string> | undefined, kind: 'job' | 'dataset') => graph.nodes.filter((n) => n.kind === kind && set?.has(n.id)).length;
  const columnsIn = graph.columns.filter((c) => c.toDataset === node.id).length;
  return (
    <aside className="flex w-80 shrink-0 flex-col border-l border-zinc-800 bg-zinc-950/60">
      <div className="flex items-start gap-2.5 border-b border-zinc-800 p-4">
        <span className="mt-0.5">{job ? <IntegrationIcon integration={node.type} /> : <PlatformIcon platform={node.type} />}</span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold break-words text-zinc-100">{node.label}</div>
          <div className="mt-0.5 font-mono text-[10.5px] break-all text-zinc-500">
            {node.namespace}/{node.name}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Badge tone="slate">{job ? `${integrationLabel(node.type)} job` : platformLabel(node.type)}</Badge>
            {job ? <RunStateBadge state={node.state} /> : <HealthBadge health={node.health} />}
          </div>
        </div>
        <IconButton label="Close" size="sm" onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
        <div className="flex flex-wrap gap-2">
          <ButtonLink to={open} size="xs" variant="primary">
            Open {job ? 'job' : 'dataset'}
          </ButtonLink>
          {!isFocus && (
            <Button size="xs" icon={<Crosshair />} onClick={onFocus}>
              Focus here
            </Button>
          )}
          <ButtonLink to={`${BASE}/monitors?new=${job ? 'job-failed' : 'freshness'}&entity=${node.entityId}`} size="xs" icon={<Radar />}>
            Monitor
          </ButtonLink>
        </div>
        {node.owner && (
          <div>
            <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Owner</div>
            <div className="mt-1 text-zinc-200">{node.owner}</div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5">
            <div className="text-[11px] text-zinc-500">Upstream here</div>
            <div className="mt-0.5 text-zinc-200">
              {count(lit?.up, 'dataset')} {noun(count(lit?.up, 'dataset'), 'dataset')}
            </div>
            <div className="text-zinc-400">
              {count(lit?.up, 'job')} {noun(count(lit?.up, 'job'), 'job')}
            </div>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5">
            <div className="text-[11px] text-zinc-500">Downstream here</div>
            <div className="mt-0.5 text-zinc-200">
              {count(lit?.down, 'dataset')} {noun(count(lit?.down, 'dataset'), 'dataset')}
            </div>
            <div className="text-zinc-400">
              {count(lit?.down, 'job')} {noun(count(lit?.down, 'job'), 'job')}
            </div>
          </div>
        </div>
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            <Network className="size-3.5" />
            If this breaks
          </div>
          {impact.isLoading ? (
            <Spinner />
          ) : impact.data ? (
            impact.data.datasets.length + impact.data.jobs.length === 0 ? (
              <div className="text-zinc-500">Nothing downstream depends on it.</div>
            ) : (
              <div className="space-y-2">
                <div className="text-amber-200/90">
                  {impact.data.datasets.length}
                  {impact.data.truncated ? '+' : ''} downstream {noun(impact.data.datasets.length, 'dataset')} and {impact.data.jobs.length}{' '}
                  {noun(impact.data.jobs.length, 'job')} across the whole estate.
                </div>
                {impact.data.owners.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {impact.data.owners.map((o) => (
                      <Badge key={o} tone="amber">
                        {o}
                      </Badge>
                    ))}
                  </div>
                )}
                <ul className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
                  {[...impact.data.datasets, ...impact.data.jobs]
                    .sort((a, b) => a.depth - b.depth || a.label.localeCompare(b.label))
                    .slice(0, 40)
                    .map((x) => (
                      <li key={x.id}>
                        <Link
                          to={x.kind === 'job' ? jobPath(x.entityId) : datasetPath(x.entityId)}
                          className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-zinc-800/40"
                          title={`${x.namespace}/${x.name}`}
                        >
                          {x.kind === 'job' ? <IntegrationIcon integration={x.type} /> : <PlatformIcon platform={x.type} />}
                          <span className="min-w-0 flex-1 truncate text-zinc-300">{x.label}</span>
                          <span className="shrink-0 text-[10.5px] text-zinc-600">{x.depth === 1 ? 'direct' : `${x.depth} hops`}</span>
                        </Link>
                      </li>
                    ))}
                </ul>
              </div>
            )
          ) : (
            <div className="text-zinc-500">Impact is unavailable.</div>
          )}
        </div>
        {!job && node.fields.length > 0 && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
              Columns ({node.fields.length}){columnsIn > 0 && <span className="ml-1 font-normal tracking-normal normal-case">· {columnsIn} with lineage</span>}
            </div>
            <div className="flex flex-wrap gap-1">
              {node.fields.map((f) => {
                const k = fieldKey(node.id, f);
                return (
                  <button
                    key={f}
                    type="button"
                    onClick={() => onField(k)}
                    className={clsx(
                      'cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px]',
                      field === k ? 'bg-violet-500/25 text-violet-100' : 'bg-zinc-800/70 text-zinc-300 hover:bg-zinc-700/70',
                    )}
                  >
                    {f}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
