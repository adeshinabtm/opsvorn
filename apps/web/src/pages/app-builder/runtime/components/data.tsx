// Data components: text, stat, list, key-value, JSON and status badge.
import { renderTemplate } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { useMemo } from 'react';
import { Badge } from '../../../../components/ui';
import { Markdown } from '../../../dashboards/markdown';
import { asList, asNumber, asText, badgeTone, formatValue, TEXT_TONES, toneOf, type Tone } from '../props';
import type { RenderProps } from '../types';

const ALIGN: Record<string, string> = { left: 'text-left', center: 'text-center', right: 'text-right' };

export function TextView({ props }: RenderProps) {
  const text = asText(props.content);
  const tone = TEXT_TONES[(props.tone as Tone) ?? 'default'] ?? TEXT_TONES.default;
  return (
    <div className={clsx('h-full overflow-auto', ALIGN[String(props.align)] ?? '', tone)}>
      {props.markdown === false ? <p className="text-[13px] leading-relaxed whitespace-pre-wrap">{text}</p> : <Markdown text={text} className={clsx(tone, '[&_h1]:text-zinc-50 [&_h2]:text-zinc-50')} />}
    </div>
  );
}

export function StatView({ comp, props, rt }: RenderProps) {
  const n = asNumber(props.value);
  const warn = asNumber(props.warnAbove);
  const crit = asNumber(props.critAbove);
  const level = n !== null && crit !== null && n > crit ? 'crit' : n !== null && warn !== null && n > warn ? 'warn' : 'ok';
  const clickable = comp.events?.some((e) => e.event === 'click');
  const decimals = asNumber(props.decimals) ?? undefined;
  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={() => void rt.fire(comp.id, 'click', { value: props.value })}
      className={clsx(
        'flex h-full w-full flex-col justify-between overflow-hidden rounded-lg border bg-zinc-900/60 px-3 py-2.5 text-left transition-colors disabled:cursor-default',
        level === 'crit' ? 'border-rose-500/40' : level === 'warn' ? 'border-amber-500/40' : 'border-zinc-800',
        clickable && 'cursor-pointer hover:border-zinc-600',
      )}
    >
      <span className="truncate text-xs font-medium text-zinc-400">{asText(props.label)}</span>
      <span className={clsx('tabular truncate text-2xl font-semibold', level === 'crit' ? 'text-rose-300' : level === 'warn' ? 'text-amber-300' : 'text-zinc-50')}>
        {formatValue(props.value, String(props.format ?? 'number'), decimals, asText(props.unit) || undefined)}
      </span>
      {asText(props.caption) && <span className="truncate text-[11px] text-zinc-500">{asText(props.caption)}</span>}
    </button>
  );
}

export function ListView({ comp, props, rt, scope }: RenderProps) {
  const items = asList(props.data).slice(0, 1000);
  const selected = rt.ui[comp.id]?.selectedIndex;
  const item = (src: unknown, locals: Record<string, unknown>) => {
    if (typeof src !== 'string' || !src) return '';
    try {
      return asText(renderTemplate(src, { ...scope, ...locals }));
    } catch {
      return '';
    }
  };
  if (!items.length) return <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500">{asText(props.emptyText) || 'Nothing here'}</div>;
  return (
    <ul className="h-full divide-y divide-zinc-800/70 overflow-auto rounded-lg border border-zinc-800 bg-zinc-900/40">
      {items.map((it, index) => {
        const locals = { item: it, index };
        const badge = item(props.badge, locals);
        return (
          <li key={index}>
            <button
              type="button"
              onClick={() => {
                rt.setUi(comp.id, { selectedItem: it, selectedIndex: index });
                void rt.fire(comp.id, 'itemClick', { item: it, index });
              }}
              className={clsx('flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left hover:bg-zinc-800/50', selected === index && 'bg-accent-500/10')}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] text-zinc-100">{item(props.title, locals)}</span>
                {props.subtitle ? <span className="block truncate text-xs text-zinc-500">{item(props.subtitle, locals)}</span> : null}
              </span>
              {badge && <Badge tone={badgeTone(toneOf(badge))}>{badge}</Badge>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function KeyValueView({ props }: RenderProps) {
  const rows = useMemo(() => {
    const d = props.data;
    if (Array.isArray(d)) return d.slice(0, 500).map((r) => (r && typeof r === 'object' ? [asText((r as Record<string, unknown>).label ?? (r as Record<string, unknown>).key), (r as Record<string, unknown>).value] : [asText(r), ''])) as Array<[string, unknown]>;
    if (d && typeof d === 'object') return Object.entries(d as Record<string, unknown>).slice(0, 500);
    return [];
  }, [props.data]);
  const cols = Math.max(1, Math.min(4, asNumber(props.columns) ?? 1));
  if (!rows.length) return <div className="flex h-full items-center justify-center text-xs text-zinc-500">No values</div>;
  return (
    <dl className="grid h-full content-start gap-x-6 gap-y-2 overflow-auto" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {rows.map(([k, v], i) => (
        <div key={i} className="min-w-0">
          <dt className="truncate text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{k}</dt>
          <dd className="truncate text-[13px] text-zinc-100" title={asText(v)}>
            {v === null || v === undefined || v === '' ? '—' : typeof v === 'object' ? <code className="text-xs text-zinc-400">{asText(v)}</code> : asText(v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function JsonView({ props }: RenderProps) {
  const text = useMemo(() => {
    try {
      const s = JSON.stringify(props.data ?? null, null, 2) ?? 'null';
      return s.length > 200_000 ? `${s.slice(0, 200_000)}\n…` : s;
    } catch {
      return asText(props.data);
    }
  }, [props.data]);
  return <pre className="h-full overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">{text}</pre>;
}

export function StatusBadgeView({ comp, props, rt }: RenderProps) {
  const value = asText(props.value);
  const text = asText(props.label) || value || '—';
  const clickable = comp.events?.some((e) => e.event === 'click');
  const badge = <Badge tone={badgeTone(toneOf(value, props.mapping))} className="h-6 px-2 text-xs">{text}</Badge>;
  return (
    <div className="flex h-full items-center">
      {clickable ? (
        <button type="button" className="cursor-pointer" onClick={() => void rt.fire(comp.id, 'click', { value: props.value })}>
          {badge}
        </button>
      ) : (
        badge
      )}
    </div>
  );
}
