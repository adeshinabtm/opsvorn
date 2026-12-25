import clsx from 'clsx';
import type { ReactNode } from 'react';
import { CORRELATION_FIELDS, type CorrelationRuleInput } from '@shared/correlation';
import { SectionNav, SectionTab } from '../../components/data';
import { Badge } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useCorrelationOverview } from './api';

export function CorrelationNav() {
  const overview = useCorrelationOverview();
  const fresh = overview.data?.suggestions ?? 0;
  return (
    <SectionNav label="Event correlation">
      <SectionTab to="/correlations" end>
        Groups
      </SectionTab>
      <SectionTab to="/correlations/rules">Rules</SectionTab>
      <SectionTab to="/correlations/patterns">
        Patterns
        {fresh > 0 && <span className="ml-1.5 rounded-full bg-accent-500/20 px-1.5 py-px text-[10px] text-accent-200 tabular">{fresh}</span>}
      </SectionTab>
    </SectionNav>
  );
}

export function linkFieldLabel(field: string): string {
  const known = CORRELATION_FIELDS.find((f) => f.value === field)?.label;
  if (known) return known;
  return field.startsWith('tag:') ? `Tag: ${field.slice(4)}` : field;
}

/** The field inside a sentence: "the same cluster". */
const inWords = (field: string) => (field.startsWith('tag:') ? field.slice(4) : field === 'monitor.type' ? 'monitor type' : field.replace(/^meta\./, ''));

function wordList(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** What a rule does, in one sentence. */
export function ruleSentence(r: Pick<CorrelationRuleInput, 'link' | 'fields' | 'members' | 'windowMinutes' | 'paging'>): string {
  const within = `within ${pluralize(r.windowMinutes, 'minute')} of each other`;
  const what =
    r.link === 'fields'
      ? `Alerts with the same ${wordList(r.fields.map(inWords)) || 'value'} that arrive ${within} form one group`
      : r.link === 'dependencies'
        ? `Alerts of services that depend on each other and arrive ${within} form one group`
        : r.link === 'set'
          ? `${r.members.length ? `These ${r.members.length} alerts` : 'The alerts you pick'} form one group when they arrive ${within}`
          : `All alerts that arrive ${within} form one group`;
  const paging =
    r.paging === 'first'
      ? 'the first one pages, the others join it silently'
      : r.paging === 'service'
        ? 'each affected service is paged once'
        : 'every alert still pages as usual';
  return `${what}; ${paging}.`;
}

export function GroupStatus({ status }: { status: 'open' | 'resolved' }) {
  return <Badge tone={status === 'open' ? 'rose' : 'emerald'}>{status === 'open' ? 'Open' : 'Resolved'}</Badge>;
}

export function ServiceChips({ services, max = 4 }: { services: Array<{ id?: string; name: string }>; max?: number }) {
  return (
    <>
      {services.slice(0, max).map((s) => (
        <span key={s.id ?? s.name} className="max-w-44 truncate rounded-md bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 ring-inset">
          {s.name}
        </span>
      ))}
      {services.length > max && (
        <span className="text-[11px] text-zinc-500" title={services.slice(max).map((s) => s.name).join(', ')}>
          +{services.length - max}
        </span>
      )}
    </>
  );
}

/** A radio group of cards, each with a title and one line of explanation. */
export function ChoiceCards<T extends string>({
  label,
  value,
  onChange,
  options,
  className = 'sm:grid-cols-2',
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string; description: ReactNode }>;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={clsx('grid gap-2', className)}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={clsx(
              'focus-ring flex cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
              on ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
            )}
          >
            <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
              <span className={clsx('flex size-3.5 shrink-0 items-center justify-center rounded-full border', on ? 'border-accent-400' : 'border-zinc-600')}>
                {on && <span className="size-1.5 rounded-full bg-accent-400" />}
              </span>
              {o.label}
            </span>
            <span className="text-xs leading-relaxed text-zinc-500">{o.description}</span>
          </button>
        );
      })}
    </div>
  );
}
