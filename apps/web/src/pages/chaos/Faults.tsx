import { clsx } from 'clsx';
import { Plus, Server, Undo2, Zap } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { FaultCategory, FaultParam, FaultSpec } from '@shared/chaos';
import { EmptyState, QueryState } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useFaultCatalog } from './api';
import { KIND_META } from './Builder';
import { RiskBadge } from './common';
import { ChaosHeader } from './Experiments';

function paramValue(p: FaultParam): string {
  const d = p.default;
  const shown = d === undefined || d === '' ? (p.required ? 'required' : 'any') : typeof d === 'boolean' ? (d ? 'on' : 'off') : `${d}${p.unit && typeof d === 'number' ? ` ${p.unit}` : ''}`;
  const range = p.min !== undefined || p.max !== undefined ? ` (${p.min ?? '…'}–${p.max ?? '…'}${p.unit ? ` ${p.unit}` : ''})` : '';
  const opts = p.options?.length ? ` · ${p.options.join(' | ')}` : '';
  return `${shown}${range}${opts}`;
}

export function FaultsPage() {
  useDocumentTitle('Fault library');
  const q = useFaultCatalog();
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [cat, setCat] = useState<'all' | FaultCategory>('all');
  return (
    <div>
      <ChaosHeader title="Chaos engineering" description="Every fault Opsvorn can inject, how it is undone, and what it needs to run." />
      <QueryState query={q}>
        {({ faults, categories }) => (
          <Library
            faults={faults}
            categories={categories}
            search={search}
            setSearch={setSearch}
            cat={cat}
            setCat={setCat}
            onUse={canEdit ? (f) => navigate(`/chaos/experiments/new?fault=${f.type}`) : undefined}
          />
        )}
      </QueryState>
    </div>
  );
}

function Library({
  faults,
  categories,
  search,
  setSearch,
  cat,
  setCat,
  onUse,
}: {
  faults: FaultSpec[];
  categories: Record<FaultCategory, { label: string; description: string }>;
  search: string;
  setSearch: (v: string) => void;
  cat: 'all' | FaultCategory;
  setCat: (v: 'all' | FaultCategory) => void;
  onUse?: (f: FaultSpec) => void;
}) {
  const order = Object.keys(categories) as FaultCategory[];
  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    return faults.filter((f) => (cat === 'all' || f.category === cat) && (!term || `${f.name} ${f.type} ${f.description}`.toLowerCase().includes(term)));
  }, [faults, search, cat]);
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <SegmentedControl
          size="sm"
          value={cat}
          onChange={setCat}
          options={[{ value: 'all' as const, label: 'All', count: faults.length }, ...order.map((c) => ({ value: c, label: categories[c].label, count: faults.filter((f) => f.category === c).length }))]}
        />
        <SearchInput className="sm:w-64" value={search} onChange={setSearch} placeholder="Search faults" />
      </div>
      {shown.length === 0 && <EmptyState compact icon={<Zap />} title="No faults match" />}
      {order
        .filter((c) => shown.some((f) => f.category === c))
        .map((c) => (
          <section key={c} className="mb-8">
            <div className="mb-3">
              <h2 className="text-sm font-semibold text-zinc-100">{categories[c].label}</h2>
              <p className="text-xs text-zinc-500">{categories[c].description}</p>
            </div>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3">
              {shown
                .filter((f) => f.category === c)
                .map((f) => (
                  <FaultCard key={f.type} f={f} onUse={onUse} />
                ))}
            </div>
          </section>
        ))}
    </>
  );
}

function FaultCard({ f, onUse }: { f: FaultSpec; onUse?: (f: FaultSpec) => void }) {
  const kind = KIND_META[f.target];
  const Icon = kind.icon;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start gap-3">
        <span className={clsx('grid size-8 shrink-0 place-items-center rounded-lg', f.risk === 'high' ? 'bg-rose-500/10 text-rose-300' : f.risk === 'medium' ? 'bg-amber-500/10 text-amber-300' : 'bg-accent-500/10 text-accent-300')}>
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-semibold text-zinc-100">{f.name}</span>
            <RiskBadge risk={f.risk} />
            {f.oneShot && <Badge tone="violet">one-shot</Badge>}
            {f.runsOn === 'server' && (
              <Badge tone="slate" icon={<Server />}>
                server
              </Badge>
            )}
          </div>
          <div className="font-mono text-[11px] text-zinc-500">
            {f.type} · {kind.label}
          </div>
        </div>
        {onUse && (
          <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => onUse(f)}>
            Use
          </Button>
        )}
      </div>
      <p className="text-xs leading-relaxed text-zinc-300">{f.description}</p>
      <div className="flex items-start gap-2 rounded-md bg-zinc-950/50 px-2.5 py-2 text-[11px] text-zinc-400">
        <Undo2 className="mt-px size-3 shrink-0 text-emerald-400" />
        <span>{f.revert}</span>
      </div>
      {f.params.length > 0 && (
        <dl className="grid grid-cols-[minmax(0,40%)_1fr] gap-x-3 gap-y-1 text-[11px]">
          {f.params.map((p) => (
            <div key={p.key} className="contents">
              <dt className="truncate text-zinc-500" title={p.help}>
                {p.label}
              </dt>
              <dd className="tabular truncate text-zinc-300" title={p.help}>
                {paramValue(p)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}
