import { clsx } from 'clsx';
import { ArrowRight, Search, Telescope } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ENTITY_TYPE_LABELS, ENTITY_TYPES, type SiemEntityType } from '@shared/siem';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Card } from '../../components/ui';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useEntities } from './api';
import { ENTITY_ICONS, entityPath, SecurityHeader, SeverityBadge, useParam } from './common';

type TypeFilter = 'all' | SiemEntityType;

const PRESETS = ['1d', '7d', '30d', '90d'];

/** Guesses the entity type of a pasted value, for the "investigate" shortcut. */
function guessType(v: string): SiemEntityType {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v) || /^[0-9a-f:]+:[0-9a-f:]*$/i.test(v)) return 'ip';
  if (v.includes('@')) return 'user';
  if (v.startsWith('arn:') || v.includes('/')) return 'resource';
  return 'host';
}

export default function EntitiesPage() {
  useDocumentTitle('Security investigator');
  const navigate = useNavigate();
  const range = useTimeRange('7d');
  const [q, setQ] = useParam('q');
  const [typeParam, setType] = useParam('type', 'all');
  const type = (['all', ...ENTITY_TYPES] as string[]).includes(typeParam) ? (typeParam as TypeFilter) : 'all';
  const [search, setSearch] = useState(q);
  const debounced = useDebounced(search, 300);
  useEffect(() => setSearch(q), [q]);
  useEffect(() => {
    if (debounced !== q) setQ(debounced.trim() || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const entities = useEntities({ from: range.from, to: range.to, type: type === 'all' ? null : type, q, limit: 200 });
  const list = entities.data ?? [];
  const needle = search.trim();
  const exact = needle && list.some((e) => e.value.toLowerCase() === needle.toLowerCase());

  return (
    <div>
      <SecurityHeader tab="entities" actions={<TimeRangePicker value={range} presets={PRESETS} liveControl={false} />} />
      <p className="-mt-1 mb-4 max-w-3xl text-[13px] text-zinc-400">
        Users, IP addresses, hosts, services and cloud resources that appear in security signals, riskiest first. Open one to see everything it did: its signals, its logs and the
        entities it touched.
      </p>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder="Search or paste a user, IP address, host…"
          className="min-w-[16rem] flex-1"
        />
        <SegmentedControl<TypeFilter>
          size="sm"
          value={type}
          onChange={(v) => setType(v)}
          options={[
            { value: 'all', label: 'All' },
            ...ENTITY_TYPES.map((t) => {
              const Icon = ENTITY_ICONS[t];
              return { value: t as TypeFilter, label: ENTITY_TYPE_LABELS[t], icon: <Icon className="size-3.5" /> };
            }),
          ]}
        />
      </div>

      {needle && !exact && (
        <Card className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <Telescope className="size-4 text-accent-300" />
          <span className="text-[13px] text-zinc-300">
            Investigate <span className="font-mono text-zinc-100">{needle}</span> as
          </span>
          {[guessType(needle), ...ENTITY_TYPES.filter((t) => t !== guessType(needle))].map((t, i) => {
            const Icon = ENTITY_ICONS[t];
            return (
              <Link
                key={t}
                to={entityPath(t, needle)}
                className={clsx(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors',
                  i === 0 ? 'border-accent-500/40 bg-accent-500/10 text-accent-100 hover:bg-accent-500/20' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {ENTITY_TYPE_LABELS[t]}
                {i === 0 && <ArrowRight className="size-3" />}
              </Link>
            );
          })}
          <span className="text-[11px] text-zinc-500">Shows its logs even without signals.</span>
        </Card>
      )}

      {entities.error && !entities.data ? (
        <ErrorState error={entities.error} onRetry={() => void entities.refetch()} />
      ) : !entities.data ? (
        <LoadingState />
      ) : list.length === 0 ? (
        <Card>
          <EmptyState
            icon={needle ? <Search /> : <Telescope />}
            title={needle ? 'No entity matches' : 'No entities in signals yet'}
            description={
              needle
                ? 'No signal in this range involves a matching entity. Investigate the value directly to search its logs.'
                : 'Entities show up here once detection rules open signals. Enable rules on the Detection rules tab.'
            }
          />
        </Card>
      ) : (
        <Card className={clsx('overflow-hidden p-0 transition-opacity', entities.isPlaceholderData && 'opacity-60')}>
          <Table>
            <THead>
              <TH>Entity</TH>
              <TH priority={3} className="w-32">Type</TH>
              <TH className="w-28">Max severity</TH>
              <TH className="w-24 text-right">Signals</TH>
              <TH className="w-24 text-right">Open</TH>
              <TH className="w-36">Last signal</TH>
            </THead>
            <tbody>
              {list.map((e) => {
                const Icon = ENTITY_ICONS[e.type];
                return (
                  <TR key={`${e.type}:${e.value}`} onClick={() => navigate(entityPath(e.type, e.value))} className="cursor-pointer">
                    <TD>
                      <Link to={entityPath(e.type, e.value)} className="flex min-w-0 items-center gap-2 text-[13px] text-zinc-100 hover:text-zinc-50" onClick={(ev) => ev.stopPropagation()}>
                        <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-400">
                          <Icon className="size-3.5" />
                        </span>
                        <span className="truncate font-mono text-[12.5px]">{e.value}</span>
                      </Link>
                    </TD>
                    <TD priority={3} className="text-xs text-zinc-400">{ENTITY_TYPE_LABELS[e.type]}</TD>
                    <TD>
                      <SeverityBadge severity={e.maxSeverity} />
                    </TD>
                    <TD className="text-right tabular text-zinc-200">{formatNumber(e.signals)}</TD>
                    <TD className={clsx('text-right tabular', e.open ? 'text-amber-200' : 'text-zinc-500')}>{formatNumber(e.open)}</TD>
                    <TD className="text-xs text-zinc-400" title={formatDateTime(e.lastSeen)}>
                      <RelativeTime value={e.lastSeen} />
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
          {list.length >= 200 && <div className="border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">Showing the 200 riskiest entities. Search to narrow the list.</div>}
        </Card>
      )}
    </div>
  );
}
