// Notebook helpers for the web UI: cell titles and icons, variable references in cells, time range
// labels and image uploads.
import {
  BellRing,
  ChartColumnBig,
  ChartLine,
  Hash,
  Image as ImageIcon,
  Megaphone,
  Milestone,
  Pilcrow,
  ScrollText,
  Siren,
  Table2,
  Target,
  Activity,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { applyTitleVariables, variableRefs, type VariableValues } from '@shared/dashboards';
import {
  autoCellTitle,
  CELL_HEIGHT_PX,
  CELL_META,
  isFixedTime,
  isWidgetCell,
  NOTEBOOK_LIMITS,
  type Cell,
  type CellSize,
  type CellType,
  type Notebook,
  type NotebookTime,
} from '@shared/notebooks';
import { relativeRangeLabel } from '../../components/timerange';
import { formatDateTime } from '../../lib/format';
import type { NotebookDoc } from './api';

export const CELL_ICONS: Record<CellType, LucideIcon> = {
  markdown: Pilcrow,
  timeseries: ChartLine,
  query_value: Hash,
  toplist: ChartColumnBig,
  table: Table2,
  log_stream: ScrollText,
  trace_list: Waypoints,
  event_stream: Milestone,
  monitor_summary: Activity,
  slo: Target,
  alert_list: Siren,
  alert: BellRing,
  incident: Megaphone,
  image: ImageIcon,
};

/** Default chart height per cell type. */
const DEFAULT_SIZE: Partial<Record<CellType, CellSize>> = { query_value: 's', slo: 's' };

export const cellSize = (cell: Cell): CellSize => cell.size ?? DEFAULT_SIZE[cell.type] ?? 'm';
export const cellHeight = (cell: Cell) => CELL_HEIGHT_PX[cellSize(cell)];

/** Charts fill their height; lists, top lists and summaries grow up to it and then scroll. */
export const FIXED_HEIGHT_TYPES: ReadonlySet<CellType> = new Set(['timeseries', 'query_value']);

/** The title a cell shows, with `$variables` substituted. Empty for untitled text and images. */
export function cellTitle(cell: Cell, values: VariableValues): string {
  const t = cell.title.trim() || autoCellTitle(cell);
  return t ? applyTitleVariables(t, values) : '';
}

/** A short name for a cell in menus and comments: its title, its first line of text, or its type. */
export function cellLabel(cell: Cell, values: VariableValues): string {
  const t = cellTitle(cell, values);
  if (t) return t;
  if (cell.type === 'markdown') {
    const line = applyTitleVariables(cell.options.text, values)
      .split('\n')
      .map((l) => l.replace(/^(\s*(#{1,6}|>|[-*+]|\d+\.|\[[ xX]\]|\[![A-Z]+\])\s*)+/, '').replace(/[*_`]/g, '').trim())
      .find(Boolean);
    if (line) return line.length > 64 ? `${line.slice(0, 61)}…` : line;
  }
  if (cell.type === 'image' && cell.options.caption.trim()) return cell.options.caption.trim();
  return CELL_META[cell.type].label;
}

/** Texts of a cell that may reference `$variables`. */
function cellTexts(cell: Cell): string[] {
  const texts = [cell.title];
  if (cell.type === 'markdown') texts.push(cell.options.text);
  else if (cell.type === 'log_stream' || cell.type === 'trace_list' || cell.type === 'event_stream') texts.push(cell.options.query);
  else if (cell.type === 'timeseries' || cell.type === 'query_value' || cell.type === 'toplist' || cell.type === 'table') for (const q of cell.options.queries) texts.push(q.query);
  return texts;
}

/** How many cells reference each variable. */
export function cellVariableUsage(cells: Cell[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of cells) for (const name of new Set(cellTexts(c).flatMap(variableRefs))) out.set(name, (out.get(name) ?? 0) + 1);
  return out;
}

/** Rewrites `$old` to `$new` in cell titles, queries and text. */
export function renameCellVariableRefs(cells: Cell[], renames: Record<string, string>): Cell[] {
  const names = Object.keys(renames).filter((k) => renames[k] && renames[k] !== k);
  if (!names.length) return cells;
  const re = new RegExp(`\\$(${names.join('|')})(?![a-z0-9_])`, 'g');
  const sub = (text: string) => text.replace(re, (_m, name: string) => `$${renames[name]}`);
  return cells.map((c): Cell => {
    const title = sub(c.title);
    if (c.type === 'markdown') return { ...c, title, options: { text: sub(c.options.text) } };
    if (c.type === 'log_stream' || c.type === 'trace_list' || c.type === 'event_stream') return { ...c, title, options: { ...c.options, query: sub(c.options.query) } } as Cell;
    if (isWidgetCell(c) && 'queries' in c.options) return { ...c, title, options: { ...c.options, queries: c.options.queries.map((q) => ({ ...q, query: sub(q.query) })) } } as Cell;
    return { ...c, title };
  });
}

export function timeLabel(t: NotebookTime): string {
  return isFixedTime(t) ? `${formatDateTime(t.from)} – ${formatDateTime(t.to)}` : relativeRangeLabel(t.preset);
}

export const shortTimeLabel = (t: NotebookTime) => (isFixedTime(t) ? `${formatDateTime(t.from)} – ${formatDateTime(t.to)}` : t.preset);

export function docOf(nb: Notebook): NotebookDoc {
  return { title: nb.title, description: nb.description, tags: nb.tags, time: nb.time, variables: nb.variables, cells: nb.cells };
}

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(file);
  });
}

/**
 * An uploaded image as a data URI the notebook can store: scaled down to `maxPx` on its longer
 * side and re-encoded when needed to fit NOTEBOOK_LIMITS.imageBytes. GIFs keep their animation.
 */
export async function imageToDataUri(file: File, maxPx = 1600): Promise<string> {
  if (!IMAGE_TYPES.test(file.type)) throw new Error('Pick a PNG, JPEG, GIF or WebP image');
  const limit = NOTEBOOK_LIMITS.imageBytes;
  if (file.type === 'image/gif') {
    const uri = await readAsDataUrl(file);
    if (uri.length > limit) throw new Error('That GIF is too large (about 1.5 MB at most)');
    return uri;
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('That file is not an image the browser can read'));
      i.src = url;
    });
    const scale = Math.min(1, maxPx / Math.max(img.naturalWidth, img.naturalHeight, 1));
    if (scale === 1) {
      const uri = await readAsDataUrl(file);
      if (uri.length <= limit) return uri;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext('2d');
    if (!g) throw new Error('Could not process the image');
    if (file.type === 'image/png') {
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL('image/png');
      if (png.length <= limit) return png;
    }
    g.fillStyle = '#18181b';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.88, 0.75, 0.6]) {
      const jpeg = canvas.toDataURL('image/jpeg', q);
      if (jpeg.length <= limit) return jpeg;
    }
    throw new Error('That image is too large even after scaling it down');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Approximate stored size of a data URI, for display. */
export const dataUriBytes = (uri: string) => Math.round((uri.length - uri.indexOf(',') - 1) * 0.75);

/** JSON equality that ignores key order (server responses and local edits order keys differently). */
export function sameJson(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** Takes whichever side changed a value; null when both changed it differently. */
function pick<T>(base: T, mine: T, theirs: T): { value: T } | null {
  if (sameJson(mine, base) || sameJson(mine, theirs)) return { value: theirs };
  if (sameJson(theirs, base)) return { value: mine };
  return null;
}

/**
 * Three-way merge of two edits of the same notebook, cell by cell: edits to different cells and
 * fields combine; both sides changing the same cell (or one editing a cell the other deleted) is a
 * conflict and returns null.
 */
export function mergeDocs(base: NotebookDoc, mine: NotebookDoc, theirs: NotebookDoc): NotebookDoc | null {
  const out = { ...theirs };
  for (const key of ['title', 'description', 'tags', 'time', 'variables'] as const) {
    const r = pick<unknown>(base[key], mine[key], theirs[key]);
    if (!r) return null;
    (out as Record<string, unknown>)[key] = r.value;
  }
  const baseCells = new Map(base.cells.map((c) => [c.id, c]));
  const mineCells = new Map(mine.cells.map((c) => [c.id, c]));
  const theirCells = new Map(theirs.cells.map((c) => [c.id, c]));
  const merged = new Map<string, Cell>();
  for (const [id, t] of theirCells) {
    const m = mineCells.get(id);
    const b = baseCells.get(id);
    if (m) {
      const r = b ? pick(b, m, t) : sameJson(m, t) ? { value: t } : null;
      if (!r) return null;
      merged.set(id, r.value);
    } else if (!b) merged.set(id, t);
    else if (!sameJson(t, b)) return null;
  }
  for (const [id, m] of mineCells) {
    if (theirCells.has(id)) continue;
    const b = baseCells.get(id);
    if (!b) merged.set(id, m);
    else if (!sameJson(m, b)) return null;
  }
  // Their order, unless only I reordered; my new cells go after the cell they followed.
  const common = (cells: Cell[]) => cells.filter((c) => baseCells.has(c.id) && merged.has(c.id)).map((c) => c.id);
  const iReordered = !sameJson(common(mine.cells), common(base.cells));
  const theyReordered = !sameJson(common(theirs.cells), common(base.cells));
  let order = (iReordered && !theyReordered ? mine.cells : theirs.cells).map((c) => c.id).filter((id) => merged.has(id));
  const placed = new Set(order);
  mine.cells.forEach((c, i) => {
    if (placed.has(c.id) || !merged.has(c.id)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = order.indexOf(mine.cells[j]!.id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    order = [...order.slice(0, at), c.id, ...order.slice(at)];
    placed.add(c.id);
  });
  out.cells = order.map((id) => merged.get(id)!);
  return out;
}
