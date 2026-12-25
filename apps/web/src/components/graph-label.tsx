import type { ComponentType, SVGProps } from 'react';

/** Below this zoom a node's full card is too small to read, so maps draw only its name, at a readable size. */
export const COMPACT_ZOOM = 0.8;

/** Edges and arrowheads keep at least these on-screen sizes, whatever the zoom. */
export const edgeWidth = (width: number, zoom: number) => Math.max(width, 1.1 / zoom);
export const arrowSize = (zoom: number) => Math.max(9, 6 / zoom);

const LINE_HEIGHT = 1.18;
/** On-screen font sizes to try, largest first. Names that fit at none of them are cut with an ellipsis. */
const SIZES = [10.5, 9.75, 9, 8.5];
const ICON = 13;

let ctx: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** Width of the text relative to its font size. */
function em(text: string): number {
  const known = widths.get(text);
  if (known !== undefined) return known;
  if (ctx === undefined) {
    ctx = document.createElement('canvas').getContext('2d');
    // Measured near the size it is drawn at: system fonts space small text wider than large text.
    if (ctx) ctx.font = `600 10px ${getComputedStyle(document.body).fontFamily}`;
  }
  const width = ctx ? ctx.measureText(text).width / 10 : text.length * 0.58;
  if (widths.size > 4000) widths.clear();
  widths.set(text, width);
  return width;
}

function clip(text: string, max: number): string {
  if (em(text) <= max) return text;
  let end = text.length - 1;
  while (end > 1 && em(`${text.slice(0, end)}…`) > max) end--;
  return `${text.slice(0, end).trimEnd()}…`;
}

/** Splits a name in two at the separator that leaves the lines most even; null when neither line would fit. */
function split(text: string, max: number): [string, string] | null {
  let best: [string, string] | null = null;
  let widest = Infinity;
  for (const m of text.matchAll(/[-_.:/ ]/g)) {
    const first = text.slice(0, m.index + 1).trimEnd();
    const rest = text.slice(m.index + 1);
    const width = Math.max(em(first), em(rest));
    if (rest && width <= max && width < widest) {
      widest = width;
      best = [first, rest];
    }
  }
  return best;
}

function fitName(name: string, width: number, height: number): { size: number; lines: string[] } {
  for (const size of SIZES) {
    if (em(name) * size <= width) return { size, lines: [name] };
    const two = height >= size * LINE_HEIGHT * 2 ? split(name, width / size) : null;
    if (two) return { size, lines: two };
  }
  const size = SIZES.at(-1)!;
  if (height < size * LINE_HEIGHT * 2) return { size, lines: [clip(name, width / size)] };
  let end = name.length - 1;
  while (end > 1 && em(name.slice(0, end)) * size > width) end--;
  return { size, lines: [name.slice(0, end), clip(name.slice(end), width / size)] };
}

/** A map node when zoomed out: its name over one or two lines, with the status as border and tint. */
export function CompactNode({
  name,
  zoom,
  width,
  height,
  grow,
  color,
  selected,
  highlighted,
  dashed,
  bar,
  alert,
  icon: Icon,
}: {
  name: string;
  zoom: number;
  /** Size of the full card, in map units. */
  width: number;
  height: number;
  /** Extra height the layout leaves free around the card. */
  grow: number;
  color: string;
  selected?: boolean;
  highlighted?: boolean;
  dashed?: boolean;
  bar?: string;
  alert?: boolean;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
}) {
  // Everything inside the scaled group is in screen pixels.
  const w = width * zoom;
  const h = (height + grow) * zoom;
  const left = (bar ? 4 : 0) + 5;
  const withIcon = Icon && zoom >= 0.5;
  const textLeft = withIcon ? left + ICON + 5 : left;
  const { size, lines } = fitName(name, w - textLeft - 5, h - 4);
  const x = withIcon ? textLeft : (textLeft + w - 5) / 2;
  const firstLine = h / 2 - ((lines.length - 1) * size * LINE_HEIGHT) / 2 + size * 0.36;
  const strong = selected || highlighted;
  return (
    <g transform={`translate(0,${-grow / 2}) scale(${1 / zoom})`}>
      <rect width={w} height={h} rx={6} fill={selected ? 'var(--color-indigo-950)' : 'var(--color-zinc-900)'} />
      <rect
        width={w}
        height={h}
        rx={6}
        fill={color}
        fillOpacity={selected ? 0 : 0.1}
        stroke={selected ? '#818cf8' : highlighted ? 'var(--color-indigo-300)' : color}
        strokeWidth={strong ? 2.5 : 1.5}
        strokeDasharray={dashed && !strong ? '4 3' : undefined}
      />
      {bar && <rect x={1} y={3} width={3} height={h - 6} rx={1.5} fill={bar} />}
      {withIcon && <Icon x={left} y={h / 2 - ICON / 2} width={ICON} height={ICON} color="var(--color-zinc-300)" strokeWidth={2} />}
      {w >= 40 && (
        <text fontSize={size} fontWeight={600} fill="var(--color-zinc-100)" textAnchor={withIcon ? 'start' : 'middle'}>
          {lines.map((line, i) => (
            <tspan key={i} x={x} y={firstLine + i * size * LINE_HEIGHT}>
              {line}
            </tspan>
          ))}
        </text>
      )}
      {alert && <circle cx={w - 5} cy={5} r={3} fill="#fb7185" />}
    </g>
  );
}
