import { clsx } from 'clsx';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Table, TD, THead, TR } from '../../../components/data';
import { DurationBar, ServiceChip, SortTH, formatDur, formatOffset, serviceColor, servicePath, sortRows, type SortState } from '../util';
import type { TraceModel } from './model';

interface Group {
  key: string;
  service: string;
  resource: string;
  spans: number[];
  totalMs: number;
  maxMs: number;
  selfMs: number;
  errors: number;
}

type Key = 'service' | 'resource' | 'count' | 'avg' | 'max' | 'exec' | 'errors';

/** Spans of a trace grouped by service and resource, expandable to the individual spans. */
export function SpanList({ model, selected, onSelect, className }: { model: TraceModel; selected: number | null; onSelect: (i: number) => void; className?: string }) {
  const [sort, setSort] = useState<SortState<Key>>({ key: 'exec', dir: 'desc' });
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const { groups, totalSelf } = useMemo(() => {
    const map = new Map<string, Group>();
    let totalSelf = 0;
    model.spans.forEach((s, i) => {
      const key = `${s.service}\u0000${s.resource}`;
      let g = map.get(key);
      if (!g) {
        g = { key, service: s.service, resource: s.resource, spans: [], totalMs: 0, maxMs: 0, selfMs: 0, errors: 0 };
        map.set(key, g);
      }
      g.spans.push(i);
      g.totalMs += s.durationMs;
      g.maxMs = Math.max(g.maxMs, s.durationMs);
      g.selfMs += s.selfMs;
      if (s.status === 'error') g.errors++;
      totalSelf += s.selfMs;
    });
    return { groups: [...map.values()], totalSelf };
  }, [model]);
  const sorted = sortRows(groups, sort, (g, k) =>
    k === 'service' ? g.service : k === 'resource' ? g.resource : k === 'count' ? g.spans.length : k === 'avg' ? g.totalMs / g.spans.length : k === 'max' ? g.maxMs : k === 'exec' ? g.selfMs : g.errors,
  );
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className={clsx('min-h-0 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/30', className)}>
      <Table className="[&_td]:px-2 [&_th]:px-2">
        <THead>
            <SortTH k="service" sort={sort} onSort={setSort} defaultDir="asc">
              Service
            </SortTH>
            <SortTH k="resource" sort={sort} onSort={setSort} defaultDir="asc">
              Resource
            </SortTH>
            <SortTH k="count" sort={sort} onSort={setSort} className="text-right">
              Spans
            </SortTH>
            <SortTH k="avg" sort={sort} onSort={setSort} className="text-right">
              Avg
            </SortTH>
            <SortTH k="max" sort={sort} onSort={setSort} className="text-right">
              Max
            </SortTH>
            <SortTH k="exec" sort={sort} onSort={setSort}>
              % exec time
            </SortTH>
            <SortTH k="errors" sort={sort} onSort={setSort} className="text-right">
              Errors
            </SortTH>
        </THead>
        <tbody>
          {sorted.map((g) => {
            const isOpen = open.has(g.key);
            const share = totalSelf > 0 ? (g.selfMs / totalSelf) * 100 : 0;
            return (
              <Fragment key={g.key}>
                <TR onClick={() => (g.spans.length === 1 ? onSelect(g.spans[0]!) : toggle(g.key))} selected={g.spans.length === 1 && g.spans[0] === selected}>
                  <TD className="max-w-48">
                    <span className="flex items-center gap-1">
                      <ChevronRight className={clsx('size-3 shrink-0 text-zinc-500 transition-transform', isOpen && 'rotate-90', g.spans.length === 1 && 'invisible')} />
                      <ServiceChip service={g.service} to={servicePath(g.service)} className="text-xs" />
                    </span>
                  </TD>
                  <TD className="max-w-[22rem] truncate text-xs text-zinc-200" title={g.resource}>
                    {g.resource}
                  </TD>
                  <TD className="tabular text-right text-xs">{g.spans.length}</TD>
                  <TD className="tabular text-right text-xs">{formatDur(g.totalMs / g.spans.length)}</TD>
                  <TD className="tabular text-right text-xs">{formatDur(g.maxMs)}</TD>
                  <TD className="w-36" title={`${formatDur(g.selfMs)} of self time`}>
                    <DurationBar value={share} max={100} color={serviceColor(g.service)} label={`${share.toFixed(share < 10 ? 1 : 0)}%`} className="[&>span]:w-11" />
                  </TD>
                  <TD className={clsx('tabular text-right text-xs', g.errors ? 'text-rose-300' : 'text-zinc-600')}>{g.errors || '—'}</TD>
                </TR>
                {isOpen &&
                  g.spans.slice(0, 200).map((i) => {
                    const s = model.spans[i]!;
                    return (
                      <TR key={i} onClick={() => onSelect(i)} selected={i === selected} className="bg-zinc-950/40">
                        <TD />
                        <TD className="text-xs text-zinc-400">
                          <span className="font-mono text-[11px]">{s.spanId}</span>
                          {s.status === 'error' && <AlertTriangle className="ml-1.5 inline size-3 text-rose-400" />}
                        </TD>
                        <TD className="tabular text-right text-xs text-zinc-500">{formatOffset(s.offsetMs)}</TD>
                        <TD className="tabular text-right text-xs">{formatDur(s.durationMs)}</TD>
                        <TD />
                        <TD className="tabular text-xs text-zinc-500">self {formatDur(s.selfMs)}</TD>
                        <TD />
                      </TR>
                    );
                  })}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}
