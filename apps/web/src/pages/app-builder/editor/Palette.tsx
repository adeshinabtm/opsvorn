// The component palette (drag onto the canvas or click to add) and the component icons.
import { APP_COMPONENTS, COMPONENT_CATEGORIES, componentSpec, type ComponentSpec } from '@shared/appbuilder';
import {
  AlignLeft,
  AppWindow,
  BadgeCheck,
  BarChart3,
  Blocks,
  Braces,
  CalendarRange,
  ChevronsUpDown,
  ClipboardList,
  Columns3,
  FileJson,
  Frame,
  Gauge,
  Hash,
  Image,
  LayoutGrid,
  LineChart,
  List,
  ListChecks,
  MousePointerClick,
  PanelsTopLeft,
  PhoneCall,
  PieChart,
  Rows3,
  ScrollText,
  Siren,
  Square,
  Table,
  TextCursorInput,
  ToggleRight,
  Type,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { SearchInput } from '../../../components/form';
import { categoryLabel } from '../../../lib/format';
import { COMPONENT_MIME, paletteDrag } from './dnd';

const ICONS: Record<string, LucideIcon> = {
  AlignLeft,
  AppWindow,
  BadgeCheck,
  BarChart3,
  Braces,
  CalendarRange,
  ChevronsUpDown,
  ClipboardList,
  Columns3,
  FileJson,
  Frame,
  Gauge,
  Hash,
  Image,
  LayoutGrid,
  LineChart,
  List,
  ListChecks,
  MousePointerClick,
  PanelsTopLeft,
  PhoneCall,
  PieChart,
  Rows3,
  ScrollText,
  Siren,
  Square,
  Table,
  TextCursorInput,
  ToggleRight,
  Type,
};

export function ComponentIcon({ type, className }: { type: string; className?: string }) {
  const Icon = ICONS[componentSpec(type)?.icon ?? ''] ?? Blocks;
  return <Icon className={className} aria-hidden />;
}

export const componentLabel = (type: string) => componentSpec(type)?.label ?? (type.startsWith('custom:') ? type.slice(7) : type);

export function Palette({ onAdd }: { onAdd: (type: string) => void }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (s: ComponentSpec) => !needle || `${s.label} ${s.type} ${s.description} ${categoryLabel(s.category)}`.toLowerCase().includes(needle);
    return COMPONENT_CATEGORIES.map((cat) => ({ cat, items: APP_COMPONENTS.filter((s) => s.category === cat && match(s)) })).filter((g) => g.items.length);
  }, [q]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2.5 pb-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search components" className="sm:w-full!" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
        {groups.length === 0 && <p className="px-1 py-6 text-center text-xs text-zinc-500">No components match</p>}
        {groups.map(({ cat, items }) => (
          <section key={cat} className="mb-3">
            <h3 className="mb-1.5 px-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{categoryLabel(cat)}</h3>
            <div className="grid grid-cols-2 gap-1.5">
              {items.map((s) => (
                <button
                  key={s.type}
                  type="button"
                  draggable
                  data-palette-item={s.type}
                  title={`${s.description} Drag onto the canvas, or click to add.`}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(COMPONENT_MIME, s.type);
                    e.dataTransfer.setData('text/plain', s.type);
                    e.dataTransfer.effectAllowed = 'copy';
                    paletteDrag.type = s.type;
                  }}
                  onDragEnd={() => {
                    paletteDrag.type = null;
                  }}
                  onClick={() => onAdd(s.type)}
                  className="group flex cursor-grab flex-col items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/50 px-1.5 py-2.5 text-center transition-colors hover:border-accent-500/50 hover:bg-accent-500/5 active:cursor-grabbing"
                >
                  <ComponentIcon type={s.type} className="size-4 text-zinc-400 group-hover:text-accent-300" />
                  <span className="w-full truncate text-[11px] text-zinc-300">{s.label}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
