import { clsx } from 'clsx';
import { CalendarClock, FileUp, Plus, Snowflake, Target } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { SLI_TYPE_META, SLI_TYPES, windowShortLabel } from '@shared/slo';
import { useCan } from '../../lib/auth';
import { formatPct } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { useSloList } from './api';
import { BudgetBar, burnColor, formatBurn, FrozenBadge, SLO_HEALTH, sloHealth, type SloHealth } from './parts';
import type { SloItem } from './types';

type Filter = 'all' | 'attention' | 'breached' | 'frozen';

const ATTENTION: SloHealth[] = ['at_risk', 'burning', 'breached'];

function matches(s: SloItem, q: string): boolean {
  if (!q) return true;
  const hay = [s.name, s.description, s.serviceName ?? '', s.team ?? '', ...s.tags].join(' ').toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export default function SloList() {
  useDocumentTitle('SLOs');
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const slos = useSloList();
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [service, setService] = useState('');
  const [team, setTeam] = useState('');
  const [tag, setTag] = useState('');

  const all = slos.data ?? [];
  const health = useMemo(() => new Map(all.map((s) => [s.id, sloHealth(s)])), [all]);
  const counts = useMemo(() => {
    const c: Record<SloHealth, number> = { healthy: 0, at_risk: 0, burning: 0, breached: 0, no_data: 0, disabled: 0 };
    for (const h of health.values()) c[h]++;
    return c;
  }, [health]);
  const frozen = all.filter((s) => s.frozen).length;
  const services = useMemo(() => [...new Set(all.map((s) => s.serviceName).filter((x): x is string => !!x))].sort(), [all]);
  const teams = useMemo(() => [...new Set(all.map((s) => s.team).filter((x): x is string => !!x))].sort(), [all]);
  const tags = useMemo(() => [...new Set(all.flatMap((s) => s.tags))].sort(), [all]);

  const list = all.filter((s) => {
    const h = health.get(s.id)!;
    if (filter === 'attention' && !ATTENTION.includes(h)) return false;
    if (filter === 'breached' && h !== 'breached') return false;
    if (filter === 'frozen' && !s.frozen) return false;
    if (type && s.sliType !== type) return false;
    if (service && s.serviceName !== service) return false;
    if (team && s.team !== team) return false;
    if (tag && !s.tags.includes(tag)) return false;
    return matches(s, q);
  });

  const actions = (
    <>
      <ButtonLink to="/slos/reports" icon={<CalendarClock />}>
        Reports
      </ButtonLink>
      <ButtonLink to="/slos/freezes" icon={<Snowflake />}>
        Release freezes
      </ButtonLink>
      {canEdit && (
        <ButtonLink to="/slos/import" icon={<FileUp />}>
          Import / export
        </ButtonLink>
      )}
      {canEdit && (
        <ButtonLink to="/slos/new" variant="primary" icon={<Plus />}>
          New SLO
        </ButtonLink>
      )}
    </>
  );

  return (
    <>
      <PageHeader
        title="Service level objectives"
        description="Targets on checks, requests, traces, logs or RUM, with error budgets, multi-window burn-rate paging and release freezes."
        actions={actions}
      />

      {slos.isLoading ? (
        <LoadingState />
      ) : slos.error ? (
        <ErrorState error={slos.error} onRetry={() => void slos.refetch()} />
      ) : !all.length ? (
        <Card>
          <EmptyState
            icon={<Target />}
            title="No SLOs yet"
            description="Define a target like 99.9% of checkout requests succeeding over 28 days. Opsvorn tracks the error budget, pages on fast burn and can freeze releases when the budget runs out."
            action={
              canEdit && (
                <>
                  <ButtonLink to="/slos/new" variant="primary" icon={<Plus />}>
                    New SLO
                  </ButtonLink>
                  <ButtonLink to="/slos/import" icon={<FileUp />}>
                    Import OpenSLO or Sloth
                  </ButtonLink>
                </>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="SLOs" value={all.length} icon={<Target />} sub={counts.disabled ? `${counts.disabled} disabled` : undefined} />
            <Stat label="Healthy" value={counts.healthy} tone={counts.healthy ? 'emerald' : 'neutral'} />
            <Stat label="At risk / burning" value={counts.at_risk + counts.burning} tone={counts.at_risk + counts.burning ? 'amber' : 'neutral'} />
            <Stat label="Breached" value={counts.breached} tone={counts.breached ? 'rose' : 'neutral'} />
            <Stat label="Release freezes" value={frozen} tone={frozen ? 'sky' : 'neutral'} to="/slos/freezes" />
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SegmentedControl<Filter>
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All', count: all.length },
                { value: 'attention', label: 'Needs attention', count: counts.at_risk + counts.burning + counts.breached },
                { value: 'breached', label: 'Breached', count: counts.breached },
                { value: 'frozen', label: 'Frozen', count: frozen },
              ]}
            />
            <SearchInput value={q} onChange={setQ} placeholder="Search SLOs…" />
            <Select
              aria-label="SLI type"
              className="w-44"
              value={type}
              onChange={(e) => setType(e.target.value)}
              placeholder="All SLI types"
              options={SLI_TYPES.map((t) => ({ value: t, label: SLI_TYPE_META[t].label }))}
            />
            {services.length > 0 && (
              <Select
                aria-label="Service"
                className="w-40"
                value={service}
                onChange={(e) => setService(e.target.value)}
                placeholder="All services"
                options={services.map((s) => ({ value: s, label: s }))}
              />
            )}
            {teams.length > 0 && (
              <Select aria-label="Team" className="w-36" value={team} onChange={(e) => setTeam(e.target.value)} placeholder="All teams" options={teams.map((t) => ({ value: t, label: t }))} />
            )}
            {tags.length > 0 && (
              <Select aria-label="Tag" className="w-40" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="All tags" options={tags.map((t) => ({ value: t, label: t }))} />
            )}
          </div>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Objective</TH>
                <TH className="hidden sm:table-cell">Service</TH>
                <TH className="hidden text-right sm:table-cell">Target</TH>
                <TH className="text-right">Current</TH>
                <TH className="hidden w-48 sm:table-cell">Error budget</TH>
                <TH className="hidden text-right sm:table-cell">Burn · 1h</TH>
                <TH>Status</TH>
              </THead>
              <tbody>
                {list.map((s) => {
                  const h = SLO_HEALTH[health.get(s.id)!];
                  const st = s.status;
                  const b1h = st.burn?.['1h'] ?? st.burnRate1h;
                  return (
                    <TR key={s.id} onClick={() => navigate(`/slos/${s.id}`)}>
                      <TD className="max-sm:w-full max-sm:max-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <Link to={`/slos/${s.id}`} onClick={(e) => e.stopPropagation()} className="truncate font-medium text-zinc-100 hover:text-zinc-50">
                            {s.name}
                          </Link>
                          {s.frozen && <FrozenBadge label="Frozen" />}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                          <span>{SLI_TYPE_META[s.sliType]?.label ?? s.sliType}</span>
                          <span className="text-zinc-700">·</span>
                          <span>{windowShortLabel(s)}</span>
                          {s.groupBy.length > 0 && (
                            <>
                              <span className="text-zinc-700">·</span>
                              <span>by {s.groupBy.join(', ')}</span>
                            </>
                          )}
                          {s.tags.slice(0, 3).map((t) => (
                            <Badge key={t} tone="neutral" className="h-4 text-[10px] max-sm:hidden">
                              {t}
                            </Badge>
                          ))}
                        </div>
                      </TD>
                      <TD className="hidden text-xs text-zinc-400 sm:table-cell">
                        {s.serviceName ?? <span className="text-zinc-600">—</span>}
                        {s.team && <div className="text-[11px] text-zinc-600">{s.team}</div>}
                      </TD>
                      <TD className="tabular hidden text-right text-zinc-300 sm:table-cell">{s.target}%</TD>
                      <TD className={clsx('tabular text-right font-medium', h.text)}>{formatPct(st.sli, 3)}</TD>
                      <TD className="hidden sm:table-cell">
                        <BudgetBar remaining={st.budgetRemaining} />
                      </TD>
                      <TD className={clsx('tabular hidden text-right sm:table-cell', burnColor(b1h, s.pageBurnRate))}>{formatBurn(b1h)}</TD>
                      <TD>
                        <Badge tone={h.tone}>{h.label}</Badge>
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
            {!list.length && <EmptyState compact title="No SLOs match" description="Clear the filters to see every SLO." />}
          </Card>
        </>
      )}
    </>
  );
}

