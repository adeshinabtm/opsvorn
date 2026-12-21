// Modal listing the fields discovered in recent logs, used to add facets and list columns.
import type { LogField } from '@shared/logs';
import { clsx } from 'clsx';
import { CornerDownLeft, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ErrorState } from '../../components/data';
import { Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Spinner } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useLogFields } from './api';
import { isQueryableField } from './query';

const KIND_STYLE: Record<LogField['kind'], string> = {
  reserved: 'bg-zinc-800 text-zinc-300',
  tag: 'bg-sky-500/10 text-sky-300',
  attribute: 'bg-violet-500/10 text-violet-300',
};

export function FieldPickerModal({
  open,
  onClose,
  title,
  description,
  from,
  to,
  exclude = [],
  onPick,
  allowReserved = true,
  numeric = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  from: number;
  to: number;
  /** Fields not offered (already added). */
  exclude?: string[];
  onPick: (field: string) => void;
  allowReserved?: boolean;
  /** Only offer fields seen with numeric values. */
  numeric?: boolean;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title} description={description} size="md">
      {open && (
        <FieldPickerBody
          from={from}
          to={to}
          exclude={exclude}
          allowReserved={allowReserved}
          numeric={numeric}
          onPick={(f) => {
            onPick(f);
            onClose();
          }}
        />
      )}
    </Modal>
  );
}

function FieldPickerBody({
  from,
  to,
  exclude,
  allowReserved,
  numeric,
  onPick,
}: {
  from: number;
  to: number;
  exclude: string[];
  allowReserved: boolean;
  numeric: boolean;
  onPick: (field: string) => void;
}) {
  const fields = useLogFields(from, to);
  const [search, setSearch] = useState('');
  const term = search.trim();
  const list = useMemo(() => {
    const needle = term.toLowerCase().replace(/^@/, '');
    return (fields.data?.fields ?? [])
      .filter((f) => !exclude.includes(f.field) && (allowReserved || f.kind !== 'reserved') && (!numeric || f.types.includes('number')))
      .filter((f) => !needle || f.field.toLowerCase().includes(needle))
      .slice(0, 200);
  }, [fields.data, exclude, allowReserved, numeric, term]);
  const custom = term && isQueryableField(term) && !exclude.includes(term) && !list.some((f) => f.field === term) ? term : null;

  return (
    <div className="space-y-3">
      <Input
        autoFocus
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search fields, or type @attribute.path / tag name"
        leading={<Search />}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (custom) onPick(custom);
          else if (list[0]) onPick(list[0].field);
        }}
      />
      <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-zinc-800">
        {custom && (
          <button
            type="button"
            onClick={() => onPick(custom)}
            className="flex w-full cursor-pointer items-center gap-2 border-b border-zinc-800 px-3 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-800/60"
          >
            <CornerDownLeft className="size-3.5 text-zinc-500" />
            Use <span className="font-mono text-zinc-100">{custom}</span>
            <span className="ml-auto text-[11px] text-zinc-500">{custom.startsWith('@') ? 'attribute' : 'tag'}</span>
          </button>
        )}
        {fields.error ? (
          <ErrorState error={fields.error} onRetry={() => void fields.refetch()} />
        ) : !fields.data ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500">
            <Spinner /> Discovering fields…
          </div>
        ) : list.length === 0 && !custom ? (
          <div className="px-3 py-8 text-center text-xs text-zinc-500">
            {term ? 'No matching field in recent logs.' : numeric ? 'No numeric fields found in recent logs.' : 'No fields found in recent logs.'}
          </div>
        ) : (
          list.map((f) => (
            <button
              key={f.field}
              type="button"
              onClick={() => onPick(f.field)}
              className="flex w-full cursor-pointer flex-col gap-0.5 border-b border-zinc-800/60 px-3 py-1.5 text-left last:border-b-0 hover:bg-zinc-800/60"
            >
              <span className="flex w-full items-center gap-2">
                <span className={clsx('rounded px-1 py-px text-[10px] font-medium', KIND_STYLE[f.kind])}>{f.kind === 'attribute' ? 'attr' : f.kind}</span>
                <span className="truncate font-mono text-xs text-zinc-100">{f.field}</span>
                <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
                  {f.types.join(', ')} · {Math.max(1, Math.round(f.frequency * 100))}%
                </span>
              </span>
              {f.examples.length > 0 && <span className="truncate font-mono text-[11px] text-zinc-500">{f.examples.slice(0, 4).join('  ·  ')}</span>}
            </button>
          ))
        )}
      </div>
      {fields.data && <p className="text-[11px] text-zinc-500">Discovered from the {formatNumber(fields.data.sampleSize)} most recent logs in the time range.</p>}
    </div>
  );
}
