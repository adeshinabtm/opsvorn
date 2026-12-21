import type { UseQueryResult } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, BellOff, ChevronLeft, ChevronRight, SearchX } from 'lucide-react';
import type { ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { Link, useNavigate } from 'react-router';
import type { HostListResponse, HostRow, HostSort } from '@shared/infrastructure';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, THead, TR } from '../../components/data';
import { Button, Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { PAGE_SIZE } from './api';
import { formatRate, hostHref, HostStatusDot, memoryCaveat, MiniBar, orderedTags, OsCell, shortSourceLabel, sourceLabel, TagChip, tagText } from './parts';

const MAX_TAGS = 12;
const MAX_SOURCES = 2;

/** Table cells with tighter padding than the shared TD/TH: the host list has many columns. */
function TH({ className, children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th className={clsx('px-2 py-2 font-medium whitespace-nowrap first:pl-4 last:pr-4', className)} {...rest}>
      {children}
    </th>
  );
}

function TD({ className, children, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td className={clsx('px-2 py-2 align-middle first:pl-4 last:pr-4', className)} {...rest}>
      {children}
    </td>
  );
}

/** Text-like columns sort ascending first, measurements and times descending (same as the API). */
export const defaultOrder = (sort: HostSort): 'asc' | 'desc' => (sort === 'name' || sort === 'os' || sort === 'status' ? 'asc' : 'desc');

function SortTH({
  sort,
  current,
  order,
  onSort,
  className,
  align = 'left',
  title,
  children,
}: {
  sort: HostSort;
  current: HostSort;
  order: 'asc' | 'desc';
  onSort: (sort: HostSort, order: 'asc' | 'desc') => void;
  className?: string;
  align?: 'left' | 'right';
  title?: string;
  children: ReactNode;
}) {
  const active = current === sort;
  const Arrow = order === 'asc' ? ArrowUp : ArrowDown;
  return (
    <TH className={clsx(align === 'right' && 'text-right', className)} aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        title={title}
        onClick={() => onSort(sort, active ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(sort))}
        className={clsx(
          'group inline-flex cursor-pointer items-center gap-1 tracking-wide uppercase transition-colors hover:text-zinc-200',
          active && 'text-zinc-200',
          align === 'right' && 'flex-row-reverse',
        )}
      >
        {children}
        <Arrow className={clsx('size-3', active ? 'opacity-90' : 'opacity-0 group-hover:opacity-40')} aria-hidden />
      </button>
    </TH>
  );
}

function Tags({ tags, onTag }: { tags: Record<string, string>; onTag: (key: string, value: string) => void }) {
  const all = orderedTags(tags);
  if (!all.length) return <span className="text-zinc-600">—</span>;
  return (
    <div className="relative h-5 min-w-28" title={all.map(([k, v]) => tagText(k, v)).join('\n')}>
      <div className="absolute inset-0 flex items-center gap-1 overflow-hidden [mask-image:linear-gradient(to_left,transparent,black_20px)]">
        {all.slice(0, MAX_TAGS).map(([k, v]) => (
          <TagChip
            key={k}
            tagKey={k}
            value={v}
            onClick={(e) => {
              e.stopPropagation();
              onTag(k, v);
            }}
          />
        ))}
      </div>
    </div>
  );
}

function Sources({ sources }: { sources: string[] }) {
  if (!sources.length) return <span className="text-zinc-600">—</span>;
  const rest = sources.length - MAX_SOURCES;
  return (
    <span className="flex items-center gap-1" title={sources.map(sourceLabel).join('\n')}>
      {sources.slice(0, MAX_SOURCES).map((src) => (
        <span key={src} className="rounded bg-zinc-800/80 px-1.5 py-px text-[10px] font-medium whitespace-nowrap text-zinc-400">
          {shortSourceLabel(src)}
        </span>
      ))}
      {rest > 0 && <span className="text-[10px] text-zinc-500">+{rest}</span>}
    </span>
  );
}

function HostRowView({ host, onTag }: { host: HostRow; onTag: (key: string, value: string) => void }) {
  const navigate = useNavigate();
  const m = host.metrics;
  return (
    <TR onClick={() => navigate(hostHref(host.name))} className={clsx(host.status === 'down' && 'opacity-75')}>
      <TD className="w-8 pr-0">
        <HostStatusDot status={host.status} />
      </TD>
      <TD className="max-w-48">
        <div className="flex min-w-0 items-center gap-1.5">
          <Link
            to={hostHref(host.name)}
            onClick={(e) => e.stopPropagation()}
            className="truncate font-medium text-zinc-100 hover:text-accent-200 hover:underline"
            title={host.name}
          >
            {host.name}
          </Link>
          {host.muted && (
            <span title={host.mutedReason ? `Muted: ${host.mutedReason}` : 'Muted'} className="shrink-0 text-zinc-500">
              <BellOff className="size-3.5" aria-label="Muted" />
            </span>
          )}
        </div>
      </TD>
      <TD>
        <MiniBar value={m.cpu} fill="cpu" />
      </TD>
      <TD title={memoryCaveat(host) ?? undefined}>
        <MiniBar value={m.mem} fill="mem" />
      </TD>
      <TD title={m.load !== null ? `Load ${m.load.toFixed(2)}${host.meta.cpuCores ? ` on ${host.meta.cpuCores} cores` : ''}` : undefined}>
        <MiniBar value={m.loadNorm} fill="load" />
      </TD>
      <TD>
        <MiniBar value={m.disk} fill="disk" />
      </TD>
      <TD className="tabular hidden text-right text-xs whitespace-nowrap text-zinc-300 lg:table-cell">{m.netIn === null ? <span className="text-zinc-600">—</span> : formatRate(m.netIn)}</TD>
      <TD className="tabular hidden text-right text-xs whitespace-nowrap text-zinc-300 lg:table-cell">{m.netOut === null ? <span className="text-zinc-600">—</span> : formatRate(m.netOut)}</TD>
      <TD className="hidden w-full min-w-36 xl:table-cell">
        <Tags tags={host.tags} onTag={onTag} />
      </TD>
      <TD className="hidden max-w-32 md:table-cell">
        <OsCell meta={host.meta} />
      </TD>
      <TD className="hidden 2xl:table-cell">
        <Sources sources={host.sources} />
      </TD>
      <TD className="hidden text-xs whitespace-nowrap text-zinc-400 sm:table-cell">
        <RelativeTime value={host.lastSeenAt} />
      </TD>
    </TR>
  );
}

export function HostList({
  query,
  sort,
  order,
  page,
  filtered,
  onSort,
  onPage,
  onTag,
  onClear,
}: {
  query: UseQueryResult<HostListResponse>;
  sort: HostSort;
  order: 'asc' | 'desc';
  page: number;
  filtered: boolean;
  onSort: (sort: HostSort, order: 'asc' | 'desc') => void;
  onPage: (page: number) => void;
  onTag: (key: string, value: string) => void;
  onClear: () => void;
}) {
  const data = query.data;
  if (!data) {
    return <Card>{query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <LoadingState label="Loading hosts…" />}</Card>;
  }
  if (!data.hosts.length && data.total === 0) {
    return (
      <Card>
        <EmptyState
          icon={<SearchX />}
          title="No hosts match"
          description={filtered ? 'Try a different search or status filter.' : 'No hosts have reported yet.'}
          action={
            filtered ? (
              <Button size="sm" onClick={onClear}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
      </Card>
    );
  }
  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const first = (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(data.total, page * PAGE_SIZE);
  const th = { current: sort, order, onSort };
  return (
    <Card className={clsx('overflow-hidden transition-opacity', query.isPlaceholderData && 'opacity-60')}>
      <Table>
        <THead>
          <SortTH sort="status" {...th} className="w-8 pr-0" title="Sort by status">
            <span className="sr-only">Status</span>
          </SortTH>
          <SortTH sort="name" {...th}>
            Host
          </SortTH>
          <SortTH sort="cpu" {...th} title="CPU in use">
            CPU
          </SortTH>
          <SortTH sort="mem" {...th} title="Memory in use">
            Memory
          </SortTH>
          <SortTH sort="load" {...th} title="1-minute load average per CPU core">
            Load/core
          </SortTH>
          <SortTH sort="disk" {...th} title="Fullest mounted filesystem">
            Disk
          </SortTH>
          <SortTH sort="net_in" {...th} align="right" className="hidden lg:table-cell" title="Network received, all interfaces">
            Net in
          </SortTH>
          <SortTH sort="net_out" {...th} align="right" className="hidden lg:table-cell" title="Network sent, all interfaces">
            Net out
          </SortTH>
          <TH className="hidden xl:table-cell">Tags</TH>
          <SortTH sort="os" {...th} className="hidden md:table-cell">
            OS
          </SortTH>
          <TH className="hidden 2xl:table-cell" title="Where Opsvorn learned about the host">
            Sources
          </TH>
          <SortTH sort="last_seen" {...th} className="hidden sm:table-cell">
            Last seen
          </SortTH>
        </THead>
        <tbody>
          {data.hosts.map((h) => (
            <HostRowView key={h.name} host={h} onTag={onTag} />
          ))}
        </tbody>
      </Table>
      <div className="flex items-center justify-between gap-3 border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
        <span className="tabular">
          {data.total > PAGE_SIZE ? `${formatNumber(first)}–${formatNumber(last)} of ${formatNumber(data.total)} hosts` : `${formatNumber(data.total)} host${data.total === 1 ? '' : 's'}`}
        </span>
        {pages > 1 && (
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={page <= 1} onClick={() => onPage(page - 1)}>
              Previous
            </Button>
            <span className="tabular px-1">
              {page} / {pages}
            </span>
            <Button size="xs" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
              Next
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
