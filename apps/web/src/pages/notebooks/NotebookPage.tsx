// A notebook: text and live data cells in one document that saves as you type, with comments,
// history, sharing, snapshots, and the presence of whoever else has it open.
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  BellRing,
  Boxes,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  Clock,
  CloudCheck,
  CloudOff,
  Copy,
  Ellipsis,
  Eye,
  FileDown,
  FileJson,
  History,
  LayoutTemplate,
  Link2,
  Megaphone,
  MessageSquare,
  NotebookPen,
  Pause,
  Pilcrow,
  Pin,
  Play,
  Radio,
  RefreshCw,
  Share2,
  Snowflake,
  Star,
  Tag,
  Trash2,
  TriangleAlert,
  ZoomOut,
} from 'lucide-react';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { CORE_WIDGET_TYPES, type TemplateVariable } from '@shared/dashboards';
import {
  cellToWidget,
  cellWindow,
  isStaticCellType,
  isWidgetCell,
  newCell,
  newCellId,
  NOTEBOOK_LIMITS,
  notebookOutline,
  resolveNotebookTime,
  widgetToCell,
  type Cell,
  type CellType,
  type Notebook,
  type NotebookTime,
  type OutlineEntry,
  type PresenceUser,
} from '@shared/notebooks';
import { copyText, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { TagInput } from '../../components/form';
import { Menu, Popover, type MenuItem } from '../../components/overlay';
import { Avatar, Badge, Button, ButtonLink, Card, IconButton, Spinner } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useVariableSelection, variableParam } from '../dashboards/lib';
import { VariableBar, VariableEditor } from '../dashboards/variables';
import { WidgetEditor } from '../dashboards/WidgetEditor';
import { incidentHref } from '../incidents/common';
import { exportUrl, nbKeys, NotebookConflict, notebooksApi, useNotebook, useNotebookTags } from './api';
import type { CellRenderCtx } from './cells';
import { useNotebookDoc, type SaveStatus } from './doc';
import { CellEditor, isOwnEditorCell, TimePanel } from './editors';
import { AddCellBar, CELL_DRAG_TYPE, CellFrame, CellInserter, type CellAction, type CellFrameProps } from './frame';
import { cellLabel, cellVariableUsage, imageToDataUri, renameCellVariableRefs, sameJson, timeLabel } from './lib';
import { SESSION_ID, useNotebookLive, usePresence } from './live';
import { Outline, outlineTarget, SCROLL_OFFSET, scrollToElement } from './outline';
import { CommentsDrawer, LinksModal, ReportModal, SaveTemplateModal, ShareModal, VersionsDrawer, type CommentScope } from './panels';

const DESCRIPTION_MAX = 2000;
/** How long a linked (?cell=) or revealed cell stays highlighted. */
const HIGHLIGHT_MS = 5000;

const CellFrameMemo = memo(CellFrame);

export function NotebookPage() {
  const { id = '' } = useParams();
  const q = useNotebook(id);
  useDocumentTitle(q.data ? null : 'Notebook');
  const gone = q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400);
  if (q.data && !gone) return <NotebookEditor key={id} initial={q.data} />;
  if (q.isPending) return <LoadingState label="Loading notebook…" />;
  if (gone)
    return (
      <Card>
        <EmptyState
          icon={<NotebookPen />}
          title="Notebook not found"
          description="It may have been deleted, or the link is incomplete."
          action={
            <ButtonLink to="/notebooks" icon={<ChevronLeft />}>
              All notebooks
            </ButtonLink>
          }
        />
      </Card>
    );
  return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
}

interface ModalState {
  cell: Cell;
  isNew: boolean;
  index: number;
  /** Inserted from a text cell's slash menu: the new cell goes between the two halves of that text. */
  split?: { id: string; before: string; after: string };
}

type CellHandlers = Pick<CellFrameProps, 'onAction' | 'onText' | 'onTextDone' | 'onSlash' | 'onDragStart' | 'onDragEnd'>;

interface CellOps {
  action(cellId: string, a: CellAction): void;
  text(cellId: string, text: string): void;
  done(cellId: string): void;
  slash(cellId: string, type: CellType, before: string, after: string): void;
  dragStart(cellId: string): void;
  dragEnd(): void;
}

const joinText = (before: string, after: string) => (before && after ? `${before}\n${after}` : before || after);

function withoutSnapshot(c: Cell): Cell {
  if (!c.snapshot) return c;
  const next = { ...c };
  delete next.snapshot;
  return next;
}

function withTime(c: Cell, time: NotebookTime | undefined): Cell {
  if (time) return { ...c, time };
  const next = { ...c };
  delete next.time;
  return next;
}

/** An edited cell keeps its snapshot only while it would still show the same data. */
function keepSnapshot(next: Cell, old: Cell): Cell {
  if (!old.snapshot) return next;
  if (next.type === old.type && sameJson(next.options, old.options) && sameJson(next.time, old.time)) return { ...next, snapshot: old.snapshot };
  toast.info('Snapshot removed', { description: 'The cell now queries different data, so it shows live results again. Snapshot it to freeze them.' });
  return withoutSnapshot(next);
}

/** Puts `middle` where a slash command was typed: between the halves of the text cell `id`. */
function splitAround(cells: Cell[], id: string, before: string, after: string, middle: Cell): Cell[] | null {
  const i = cells.findIndex((c) => c.id === id);
  const orig = cells[i];
  if (!orig || orig.type !== 'markdown') return null;
  const parts: Cell[] = [];
  if (before.trim()) parts.push({ ...orig, options: { ...orig.options, text: before } });
  parts.push(middle);
  if (after.trim()) parts.push(before.trim() ? newCell('markdown', { options: { text: after } }) : { ...orig, options: { ...orig.options, text: after } });
  return [...cells.slice(0, i), ...parts, ...cells.slice(i + 1)];
}

function insertCell(cells: Cell[], at: number, cell: Cell): Cell[] {
  const i = Math.max(0, Math.min(at, cells.length));
  return [...cells.slice(0, i), cell, ...cells.slice(i)];
}

const acceptsDrop = (e: ReactDragEvent) => e.dataTransfer.types.includes(CELL_DRAG_TYPE) || e.dataTransfer.types.includes('Files');

function dropIndex(e: ReactDragEvent<HTMLElement>, index: number): number {
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientY < r.top + r.height / 2 ? index : index + 1;
}

function NotebookEditor({ initial }: { initial: Notebook }) {
  const id = initial.id;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const user = useUser();
  const canEdit = useCan('responder');
  const query = useNotebook(id);
  const nb = query.data ?? initial;
  const { doc, status, error, conflict, ctl } = useNotebookDoc(initial);
  useDocumentTitle(doc.title.trim() || 'Untitled notebook');

  // Someone else's save (or a snapshot, restore or merge) produced a newer version.
  useEffect(() => {
    if (query.data && !ctl.saving()) ctl.absorb(query.data, true);
  }, [query.data, ctl]);

  const deleting = useRef(false);
  const leave = (message?: { title: string; description: string }) => {
    ctl.discard();
    if (message) toast.info(message.title, { description: message.description });
    navigate('/notebooks', { replace: true });
    window.setTimeout(() => qc.removeQueries({ queryKey: nbKeys.one(id) }), 0);
  };
  const live = useNotebookLive(id, {
    onSaved: (e) => {
      if (e.sessionId === SESSION_ID) return;
      void qc.invalidateQueries({ queryKey: nbKeys.one(id), exact: true });
    },
    onComments: () => {
      void qc.invalidateQueries({ queryKey: nbKeys.comments(id) });
      void qc.invalidateQueries({ queryKey: nbKeys.one(id), exact: true });
    },
    onDeleted: () => {
      if (!deleting.current) leave({ title: 'This notebook was deleted', description: 'Someone deleted it while you had it open.' });
    },
  });

  // ------------------------------------------------------------------ time and variables

  /** A range looked at without changing the notebook (a zoom, or any change by a viewer). */
  const [viewTime, setViewTime] = useState<NotebookTime | null>(null);
  const time = viewTime ?? doc.time;
  const [paused, setPaused] = useState(false);
  const onZoom = useCallback((from: number, to: number) => setViewTime({ from: Math.round(from), to: Math.round(to) }), []);
  const { values, setValues } = useVariableSelection(doc.variables);
  const range = useMemo(() => resolveNotebookTime(time), [time]);
  const ctx = useMemo<CellRenderCtx>(() => ({ time, variables: doc.variables, values, syncId: `nb-${id}`, onZoom, paused }), [time, doc.variables, values, id, onZoom, paused]);
  const [variablesOpen, setVariablesOpen] = useState(false);
  const [params, setParams] = useSearchParams();

  const setTime = (t: NotebookTime) => {
    if (canEdit) {
      ctl.update((d) => (sameJson(d.time, t) ? d : { ...d, time: t }));
      setViewTime(null);
    } else setViewTime(sameJson(t, doc.time) ? null : t);
  };

  const applyVariables = (variables: TemplateVariable[], renames: Record<string, string>) => {
    ctl.update((d) => ({ ...d, variables, cells: renameCellVariableRefs(d.cells, renames) }));
    setVariablesOpen(false);
    // Selected values follow renamed variables; values of removed variables leave the URL.
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        const names = new Set(variables.map((v) => v.name));
        const moved = new Map<string, string>();
        for (const [from, to] of Object.entries(renames)) {
          const value = prev.get(variableParam(from));
          if (from === to || value === null) continue;
          moved.set(to, value);
          next.delete(variableParam(from));
        }
        for (const key of [...next.keys()]) if (key.startsWith('var_') && !names.has(key.slice(4))) next.delete(key);
        for (const [name, value] of moved) if (names.has(name)) next.set(variableParam(name), value);
        return next;
      },
      { replace: true },
    );
  };

  // ------------------------------------------------------------------ editing cells

  const [textEditing, setTextEditingState] = useState<string | null>(null);
  const textEditingRef = useRef<string | null>(null);
  const setTextEditing = (cellId: string | null) => {
    textEditingRef.current = cellId;
    setTextEditingState(cellId);
  };
  /** Text cells just added: left empty, they go away again. */
  const newText = useRef(new Set<string>());
  const [modal, setModal] = useState<ModalState | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [snapshotting, setSnapshotting] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!highlight) return;
    const t = window.setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => window.clearTimeout(t);
  }, [highlight]);

  const setCells = (fn: (cells: Cell[]) => Cell[]) =>
    ctl.update((d) => {
      const cells = fn(d.cells);
      return cells.length === d.cells.length && cells.every((c, i) => c === d.cells[i]) ? d : { ...d, cells };
    });
  const patchCell = (cellId: string, fn: (c: Cell) => Cell) => setCells((cells) => cells.map((c) => (c.id === cellId ? fn(c) : c)));
  const roomFor = (n: number) => {
    if (doc.cells.length + n <= NOTEBOOK_LIMITS.cells) return true;
    toast.error(`A notebook holds at most ${NOTEBOOK_LIMITS.cells} cells`, { description: 'Split it into two notebooks, or remove cells you no longer need.' });
    return false;
  };
  /** Scrolls a new or moved cell into view when it is off screen. */
  const reveal = (cellId: string) =>
    window.setTimeout(() => {
      const el = document.getElementById(`cell-${cellId}`);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.top < SCROLL_OFFSET || r.top > window.innerHeight - 80) scrollToElement(`cell-${cellId}`);
    }, 60);

  const insertAt = (type: CellType, index: number) => {
    if (!canEdit || !roomFor(1)) return;
    if (type === 'markdown') {
      const cell = newCell('markdown', { options: { text: '' } });
      newText.current.add(cell.id);
      setCells((cells) => insertCell(cells, index, cell));
      setTextEditing(cell.id);
      reveal(cell.id);
      return;
    }
    setTextEditing(null);
    setModal({ cell: newCell(type) as Cell, isNew: true, index });
  };

  const setText = (cellId: string, text: string) => patchCell(cellId, (c) => (c.type === 'markdown' && c.options.text !== text ? { ...c, options: { ...c.options, text } } : c));

  const finishText = (cellId: string) => {
    if (textEditingRef.current !== cellId) return;
    setTextEditing(null);
    if (newText.current.delete(cellId)) setCells((cells) => cells.filter((c) => c.id !== cellId || c.type !== 'markdown' || c.options.text.trim() !== ''));
  };

  const slash = (cellId: string, type: CellType, before: string, after: string) => {
    const index = doc.cells.findIndex((c) => c.id === cellId);
    if (index < 0) return;
    const halves = before.trim() && after.trim() ? 2 : 1;
    if (type === 'markdown') {
      if (!before.trim() && !after.trim()) {
        setText(cellId, '');
        return;
      }
      if (!roomFor(halves)) return;
      const middle = newCell('markdown', { options: { text: '' } });
      newText.current.add(middle.id);
      newText.current.delete(cellId);
      setCells((cells) => splitAround(cells, cellId, before, after, middle) ?? cells);
      setTextEditing(middle.id);
      reveal(middle.id);
      return;
    }
    if (!roomFor(halves)) return;
    newText.current.delete(cellId);
    setText(cellId, joinText(before, after));
    setTextEditing(null);
    setModal({ cell: newCell(type) as Cell, isNew: true, index, split: { id: cellId, before, after } });
  };

  const saveModal = (cell: Cell) => {
    const m = modal;
    if (!m) return;
    setModal(null);
    if (m.isNew) {
      setCells((cells) => (m.split && splitAround(cells, m.split.id, m.split.before, m.split.after, cell)) || insertCell(cells, m.index, cell));
      reveal(cell.id);
      setHighlight(cell.id);
    } else patchCell(cell.id, (old) => keepSnapshot(cell, old));
  };

  const closeModal = () => {
    const split = modal?.split;
    setModal(null);
    // The slash command came from an otherwise empty text cell: nothing is left of it.
    if (split) setCells((cells) => cells.filter((c) => c.id !== split.id || c.type !== 'markdown' || c.options.text.trim() !== ''));
  };

  const deleteCell = async (cell: Cell) => {
    const threads = nb.openComments[cell.id] ?? 0;
    if (cell.snapshot || threads > 0) {
      const ok = await confirmDialog({
        title: 'Delete this cell?',
        message: [
          cell.snapshot && 'Its snapshot is deleted with it.',
          threads > 0 && `Its ${pluralize(threads, 'open comment thread')} stay${threads === 1 ? 's' : ''} in the comments panel.`,
          'The notebook history keeps the previous version.',
        ]
          .filter(Boolean)
          .join(' '),
        confirmLabel: 'Delete cell',
        danger: true,
      });
      if (!ok) return;
    }
    newText.current.delete(cell.id);
    if (textEditingRef.current === cell.id) setTextEditing(null);
    setCells((cells) => cells.filter((c) => c.id !== cell.id));
  };

  // ------------------------------------------------------------------ snapshots

  const snapshot = async (cellIds: string[] | null) => {
    const ids = cellIds ?? doc.cells.filter((c) => !isStaticCellType(c.type)).map((c) => c.id);
    if (!ids.length) {
      toast.info('Nothing to snapshot', { description: 'Add a graph, log, trace or event cell first.' });
      return;
    }
    setSnapshotting((s) => new Set([...s, ...ids]));
    try {
      if (!(await ctl.flush())) {
        toast.error('Save the notebook first', { description: 'Snapshots are taken of the saved notebook; it has changes that are not saved yet.' });
        return;
      }
      const r = await notebooksApi.snapshot(id, { cellIds, values, updatedAt: ctl.base().updatedAt, sessionId: SESSION_ID });
      ctl.absorb(r.notebook);
      const taken = r.taken.length === 1 && cellIds?.length === 1 ? 'Snapshot taken' : `Snapshot taken of ${pluralize(r.taken.length, 'cell')}`;
      if (r.skipped.length) toast.info(taken, { description: `${pluralize(r.skipped.length, 'cell')} skipped: ${r.skipped[0]!.reason}` });
      else toast.success(taken, { description: 'Frozen cells keep this data; switch them back to live data any time.' });
    } catch (err) {
      if (err instanceof NotebookConflict) {
        ctl.absorb(err.latest, true);
        toast.info('Someone else just saved this notebook', { description: 'Their changes are loaded now. Take the snapshot again.' });
      } else toast.error(cellIds?.length === 1 ? 'Could not snapshot the cell' : 'Could not take the snapshots', { description: errorMessage(err) });
    } finally {
      setSnapshotting((s) => {
        const next = new Set(s);
        for (const i of ids) next.delete(i);
        return next;
      });
    }
  };

  const allLive = async () => {
    const frozen = doc.cells.filter((c) => c.snapshot).length;
    if (!frozen) return;
    const ok = await confirmDialog({
      title: 'Use live data everywhere?',
      message: `${pluralize(frozen, 'frozen cell')} will query live data again and ${frozen === 1 ? 'its snapshot is' : 'their snapshots are'} deleted. The notebook history keeps them.`,
      confirmLabel: 'Use live data',
    });
    if (ok) setCells((cells) => cells.map(withoutSnapshot));
  };

  // ------------------------------------------------------------------ cell actions

  const openComments = (s: CommentScope) => {
    setScope(s);
    setFocusComment(null);
    setCommentsOpen(true);
  };

  const onAction = (cellId: string, a: CellAction) => {
    const index = doc.cells.findIndex((c) => c.id === cellId);
    const cell = doc.cells[index];
    if (!cell) return;
    switch (a.type) {
      case 'edit':
        if (!canEdit) return;
        if (cell.type === 'markdown') setTextEditing(cell.id);
        else setModal({ cell, isNew: false, index });
        return;
      case 'duplicate': {
        if (!roomFor(1)) return;
        const copy: Cell = { ...structuredClone(cell), id: newCellId() };
        setCells((cells) => {
          const i = cells.findIndex((c) => c.id === cellId);
          return i < 0 ? cells : insertCell(cells, i + 1, copy);
        });
        reveal(copy.id);
        setHighlight(copy.id);
        return;
      }
      case 'move':
        setCells((cells) => {
          const i = cells.findIndex((c) => c.id === cellId);
          const j = i + a.delta;
          if (i < 0 || j < 0 || j >= cells.length) return cells;
          const next = [...cells];
          [next[i], next[j]] = [next[j]!, next[i]!];
          return next;
        });
        reveal(cellId);
        return;
      case 'delete':
        void deleteCell(cell);
        return;
      case 'size':
        patchCell(cellId, (c) => ({ ...c, size: a.size }));
        return;
      case 'time':
        patchCell(cellId, (c) => keepSnapshot(withTime(c, a.time), c));
        return;
      case 'snapshot':
        void snapshot([cellId]);
        return;
      case 'live':
        patchCell(cellId, withoutSnapshot);
        return;
      case 'comment':
        openComments(cellId);
        return;
      case 'copyLink':
        void copyText(`${window.location.origin}/notebooks/${id}?cell=${encodeURIComponent(cellId)}`).then((ok) =>
          ok ? toast.success('Link to the cell copied') : toast.error('Could not copy the link'),
        );
        return;
    }
  };

  // ------------------------------------------------------------------ images and drag and drop

  const addImage = async (file: File, at: number) => {
    if (!canEdit || !roomFor(1)) return;
    let src: string;
    try {
      src = await imageToDataUri(file);
    } catch (err) {
      toast.error('Could not add the image', { description: errorMessage(err) });
      return;
    }
    const name = file.name.replace(/\.[a-z0-9]+$/i, '').trim();
    const cell = newCell('image', { options: { src, alt: /^image$/i.test(name) ? '' : name.slice(0, NOTEBOOK_LIMITS.imageText), caption: '' } });
    setCells((cells) => insertCell(cells, at, cell));
    reveal(cell.id);
    toast.success('Image added', { description: 'Edit the cell to add a caption.' });
  };

  const [dragId, setDragId] = useState<string | null>(null);
  /** Where a dragged cell or file would land (an index into the cells). */
  const [drop, setDrop] = useState<number | null>(null);

  const moveCellTo = (cellId: string, at: number) =>
    setCells((cells) => {
      const from = cells.findIndex((c) => c.id === cellId);
      if (from < 0) return cells;
      const to = at > from ? at - 1 : at;
      if (to === from) return cells;
      const next = [...cells];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      return next;
    });

  const handleDrop = (e: ReactDragEvent, at: number) => {
    setDrop(null);
    setDragId(null);
    const cellId = e.dataTransfer.getData(CELL_DRAG_TYPE);
    if (cellId) {
      moveCellTo(cellId, at);
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    const image = files.find((f) => f.type.startsWith('image/'));
    if (image) void addImage(image, at);
    else if (files.length) toast.error('Only images can be dropped into a notebook', { description: 'PNG, JPEG, GIF or WebP.' });
  };

  // Files dropped next to the notebook must not make the browser open them instead.
  useEffect(() => {
    if (!canEdit) return;
    const guard = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, [canEdit]);

  // Pasting an image adds an image cell: after the text being edited, else at the end.
  const pasteRef = useRef<(e: ClipboardEvent) => void>(() => undefined);
  pasteRef.current = (e) => {
    if (!canEdit || modal) return;
    const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (!file) return;
    const target = e.target instanceof Element ? e.target : null;
    const editing = textEditingRef.current;
    const inEditor = Boolean(editing && target?.closest(`[data-cell="${editing}"]`));
    if (!inEditor && (target?.closest('input, textarea, select, [contenteditable]') || document.querySelector('[role="dialog"]'))) return;
    e.preventDefault();
    const index = editing ? doc.cells.findIndex((c) => c.id === editing) : -1;
    void addImage(file, index >= 0 ? index + 1 : doc.cells.length);
  };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => pasteRef.current(e);
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  // ⌘S saves right away (it saves by itself anyway).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void ctl.flush();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ctl]);

  // Stable per-cell callbacks, so typing in one cell does not re-render every chart.
  const ops = useRef<CellOps>(null!);
  ops.current = {
    action: onAction,
    text: setText,
    done: finishText,
    slash,
    dragStart: (cellId) => setDragId(cellId),
    dragEnd: () => {
      setDragId(null);
      setDrop(null);
    },
  };
  const handlerCache = useRef(new Map<string, CellHandlers>());
  const handlersFor = (cellId: string): CellHandlers => {
    let h = handlerCache.current.get(cellId);
    if (!h) {
      h = {
        onAction: (a) => ops.current.action(cellId, a),
        onText: (text) => ops.current.text(cellId, text),
        onTextDone: () => ops.current.done(cellId),
        onSlash: (type, before, after) => ops.current.slash(cellId, type, before, after),
        onDragStart: () => ops.current.dragStart(cellId),
        onDragEnd: () => ops.current.dragEnd(),
      };
      handlerCache.current.set(cellId, h);
    }
    return h;
  };

  // ------------------------------------------------------------------ links in, comments, presence

  const [commentsOpen, setCommentsOpen] = useState(false);
  const [scope, setScope] = useState<CommentScope>(undefined);
  const [focusComment, setFocusComment] = useState<string | null>(null);
  const cellParam = params.get('cell');
  const commentParam = params.get('comment');
  useEffect(() => {
    if (!cellParam && !commentParam) return;
    if (cellParam) {
      setHighlight(cellParam);
      window.setTimeout(() => scrollToElement(`cell-${cellParam}`), 250);
    }
    if (commentParam) {
      setScope(undefined);
      setFocusComment(commentParam);
      setCommentsOpen(true);
    }
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('cell');
        next.delete('comment');
        return next;
      },
      { replace: true },
    );
  }, [cellParam, commentParam, setParams]);

  const goToCell = (cellId: string) => {
    setHighlight(cellId);
    scrollToElement(`cell-${cellId}`);
  };

  const editingCell = textEditing ?? (modal && !modal.isNew ? modal.cell.id : null);
  const lockConflict = usePresence(id, editingCell, Boolean(editingCell) && canEdit);
  const lockKey = lockConflict ? `${lockConflict.cellId}:${lockConflict.sessionId}` : null;
  useEffect(() => {
    if (!lockConflict || !modal || modal.isNew || modal.cell.id !== lockConflict.cellId) return;
    toast.info(`${lockConflict.name} is editing this cell too`, { description: 'Whoever saves last wins for this cell; the history keeps both.' });
    // Only when the lock first shows up.
  }, [lockKey]);
  const locks = useMemo(() => new Map(live.locks.filter((l) => l.sessionId !== SESSION_ID).map((l) => [l.cellId, l])), [live.locks]);
  const others = useMemo(() => {
    const seen = new Map<string, PresenceUser>();
    for (const u of live.users) if (u.userId !== user.id && !seen.has(u.userId)) seen.set(u.userId, u);
    return [...seen.values()];
  }, [live.users, user.id]);

  // ------------------------------------------------------------------ outline

  const outline = useMemo(() => notebookOutline(doc.cells, { includeCells: true }), [doc.cells]);
  const prevAnchors = useRef(new Map<string, string[]>());
  const anchors = useMemo(() => {
    const next = new Map<string, string[]>();
    for (const e of outline) if (e.index >= 0) next.set(e.cellId, [...(next.get(e.cellId) ?? []), e.id]);
    // Unchanged anchors keep their identity so the memoized cells don't re-render.
    for (const [cellId, list] of next) {
      const old = prevAnchors.current.get(cellId);
      if (old && old.length === list.length && old.every((x, i) => x === list[i])) next.set(cellId, old);
    }
    prevAnchors.current = next;
    return next;
  }, [outline]);

  // ------------------------------------------------------------------ notebook actions

  const fav = useAction((favorite: boolean) => notebooksApi.favorite(id, favorite), {
    onSuccess: (r) => {
      qc.setQueryData<Notebook>(nbKeys.one(id), (old) => (old ? { ...old, favorite: r.favorite } : old));
      void qc.invalidateQueries({ queryKey: ['notebooks', 'list'] });
    },
  });
  const favorite = fav.isPending && fav.variables !== undefined ? fav.variables : nb.favorite;

  const clone = useAction(
    async () => {
      await ctl.flush();
      return notebooksApi.clone(id);
    },
    {
      invalidate: [['notebooks', 'list']],
      onSuccess: (copy) => {
        qc.setQueryData(nbKeys.one(copy.id), copy);
        toast.success('Notebook cloned', { description: copy.title });
        navigate(`/notebooks/${copy.id}`);
      },
    },
  );

  const exportAs = async (format: 'json' | 'markdown') => {
    if (!(await ctl.flush())) toast.info('Exported the last saved version', { description: 'Your latest changes are not saved yet.' });
    const a = document.createElement('a');
    a.href = exportUrl(id, format, values);
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const [templateOpen, setTemplateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete “${doc.title.trim() || 'Untitled notebook'}”?`,
      message: 'The notebook, its history, comments, share links and scheduled report are deleted for everyone. This cannot be undone.',
      confirmLabel: 'Delete notebook',
      danger: true,
    });
    if (!ok) return;
    deleting.current = true;
    try {
      await notebooksApi.remove(id);
    } catch (err) {
      deleting.current = false;
      toast.error('Could not delete the notebook', { description: errorMessage(err) });
      return;
    }
    void qc.invalidateQueries({ queryKey: ['notebooks', 'list'] });
    leave();
    toast.success('Notebook deleted');
  };

  const dataCells = doc.cells.filter((c) => !isStaticCellType(c.type)).length;
  const frozenCells = doc.cells.filter((c) => c.snapshot).length;
  const moreItems: MenuItem[] = [
    { label: 'Export as Markdown', icon: <FileDown />, onClick: () => void exportAs('markdown') },
    { label: 'Export as JSON', icon: <FileJson />, onClick: () => void exportAs('json') },
  ];
  if (canEdit)
    moreItems.push(
      'divider',
      { label: 'Snapshot all data', icon: <Snowflake />, disabled: !dataCells, onClick: () => void snapshot(null) },
      { label: 'Use live data everywhere', icon: <Radio />, disabled: !frozenCells, onClick: () => void allLive() },
      'divider',
      { label: 'Clone', icon: <Copy />, disabled: clone.isPending, onClick: () => clone.mutate() },
      {
        label: 'Save as template…',
        icon: <LayoutTemplate />,
        onClick: () => void ctl.flush().then(() => setTemplateOpen(true)),
      },
      { label: 'Scheduled report…', icon: <CalendarClock />, onClick: () => setReportOpen(true) },
      'divider',
      { label: 'Delete notebook', icon: <Trash2 />, danger: true, onClick: () => void remove() },
    );

  const tags = useNotebookTags();
  const tagSuggestions = useMemo(() => (tags.data ?? []).map((t) => t.tag), [tags.data]);
  const openThreads = Object.values(nb.openComments).reduce((a, b) => a + b, 0);
  const hasLinks = Boolean(nb.links.service || nb.links.incident || nb.links.alert);
  const chip =
    'inline-flex max-w-64 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-1.5 py-0.5 text-[11px] text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100';

  // ------------------------------------------------------------------ render

  const cells = doc.cells;
  const dropLine = <div className="pointer-events-none absolute inset-x-0 top-1/2 z-10 h-0.5 -translate-y-1/2 rounded-full bg-accent-400 shadow-[0_0_8px] shadow-accent-500/60" />;

  return (
    <>
      <div className="mb-4 flex flex-col gap-3">
        <Link to="/notebooks" className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ChevronLeft className="size-3.5" />
          Notebooks
        </Link>
        <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <button
              type="button"
              aria-pressed={favorite}
              aria-label={favorite ? 'Remove from favorites' : 'Add to favorites'}
              title={favorite ? 'Remove from favorites' : 'Add to favorites'}
              onClick={() => fav.mutate(!favorite)}
              className={clsx(
                'focus-ring mt-2 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded transition-colors',
                favorite ? 'text-amber-300 hover:text-amber-200' : 'text-zinc-600 hover:text-zinc-300',
              )}
            >
              <Star className={clsx('size-4', favorite && 'fill-current')} />
            </button>
            <div className="min-w-0 flex-1 xl:max-w-3xl">
              {canEdit ? (
                <>
                  <TitleInput value={doc.title} onChange={(title) => ctl.update((d) => ({ ...d, title }))} />
                  <textarea
                    aria-label="Notebook description"
                    value={doc.description}
                    maxLength={DESCRIPTION_MAX}
                    rows={1}
                    placeholder="Add a description"
                    onChange={(e) => {
                      const description = e.target.value;
                      ctl.update((d) => ({ ...d, description }));
                    }}
                    className={clsx(docField, 'mt-0.5 block max-h-40 min-h-7 resize-none py-1 text-[13px] leading-relaxed text-zinc-400 [field-sizing:content]')}
                  />
                </>
              ) : (
                <div className="px-2">
                  <h1 className="text-2xl font-semibold tracking-tight break-words text-zinc-50">{doc.title}</h1>
                  {doc.description && <p className="mt-1 max-w-3xl text-[13px] leading-relaxed whitespace-pre-line text-zinc-400">{doc.description}</p>}
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-2 text-xs text-zinc-500">
                {(doc.tags.length > 0 || canEdit) && (
                  <span className="flex flex-wrap items-center gap-1">
                    {doc.tags.map((t) => (
                      <Link key={t} to={`/notebooks?tag=${encodeURIComponent(t)}`} title={`Notebooks tagged ${t}`}>
                        <Badge>{t}</Badge>
                      </Link>
                    ))}
                    {canEdit && (
                      <Popover
                        width="w-80"
                        trigger={({ open, toggle }) => (
                          <button
                            type="button"
                            onClick={toggle}
                            aria-expanded={open}
                            className="inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            <Tag className="size-3" />
                            {doc.tags.length ? 'Edit tags' : 'Add tags'}
                          </button>
                        )}
                      >
                        <div className="flex flex-col gap-2">
                          <div className="text-xs font-medium text-zinc-200">Tags</div>
                          <TagInput
                            value={doc.tags}
                            onChange={(next) => ctl.update((d) => ({ ...d, tags: next }))}
                            max={NOTEBOOK_LIMITS.tags}
                            suggestions={tagSuggestions}
                            placeholder="team, service, postmortem…"
                          />
                          <p className="text-[11px] text-zinc-500">Tags group notebooks in the list and filter it.</p>
                        </div>
                      </Popover>
                    )}
                  </span>
                )}
                {(hasLinks || canEdit) && (
                  <span className="flex flex-wrap items-center gap-1">
                    {nb.links.service && (
                      <Link to={`/services/${nb.links.service.id}`} className={chip} title="Linked service">
                        <Boxes className="size-3 shrink-0 text-zinc-500" />
                        <span className="truncate">{nb.links.service.name}</span>
                      </Link>
                    )}
                    {nb.links.incident && (
                      <Link to={incidentHref(nb.links.incident.key)} className={chip} title={nb.links.incident.title}>
                        <Megaphone className="size-3 shrink-0 text-zinc-500" />
                        <span className="truncate">
                          {nb.links.incident.key} · {nb.links.incident.title}
                        </span>
                      </Link>
                    )}
                    {nb.links.alert && (
                      <Link to={`/alerts/${nb.links.alert.id}`} className={chip} title={nb.links.alert.summary}>
                        <BellRing className="size-3 shrink-0 text-zinc-500" />
                        <span className="truncate">{nb.links.alert.summary}</span>
                      </Link>
                    )}
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => setLinksOpen(true)}
                        className="inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <Link2 className="size-3" />
                        {hasLinks ? 'Edit links' : 'Link a service or incident'}
                      </button>
                    )}
                  </span>
                )}
                <span>
                  Updated <RelativeTime value={nb.updatedAt} />
                  {nb.updatedBy && ` by ${nb.updatedBy.id === user.id ? 'you' : nb.updatedBy.name}`}
                </span>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2 xl:pt-1">
            <PresenceAvatars users={others} cells={cells} values={values} />
            {canEdit ? (
              <SaveIndicator status={status} error={error} onRetry={() => void ctl.flush()} />
            ) : (
              <Badge icon={<Eye />} title="Responders and admins can edit notebooks">
                View only
              </Badge>
            )}
            <Button icon={<MessageSquare />} onClick={() => openComments(undefined)}>
              Comments
              {openThreads > 0 && <span className="rounded-full bg-accent-500/20 px-1.5 text-[11px] font-medium text-accent-200 tabular-nums">{openThreads}</span>}
            </Button>
            <IconButton label="History" variant="secondary" onClick={() => setVersionsOpen(true)}>
              <History />
            </IconButton>
            {canEdit && (
              <Button icon={<Share2 />} onClick={() => setShareOpen(true)}>
                Share
              </Button>
            )}
            <Menu
              width="w-60"
              items={moreItems}
              trigger={({ open, toggle }) => (
                <IconButton label="More actions" variant="secondary" onClick={toggle} aria-expanded={open} aria-haspopup="menu">
                  <Ellipsis />
                </IconButton>
              )}
            />
          </div>
        </div>
      </div>

      <div className="sticky top-14 z-20 -mx-4 mb-5 border-y border-zinc-800/80 bg-zinc-950/90 px-4 py-2 backdrop-blur-md sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
        <div className="flex flex-wrap items-center gap-2">
          <Popover
            width="w-80"
            trigger={({ open, toggle }) => (
              <button
                type="button"
                onClick={toggle}
                aria-expanded={open}
                title={viewTime ? 'Zoomed in: the notebook range is unchanged' : canEdit ? 'Notebook time range' : 'Time range (only for you)'}
                className={clsx(
                  'focus-ring inline-flex h-8 cursor-pointer items-center gap-2 rounded-md border px-2.5 text-[13px] transition-colors',
                  viewTime ? 'border-accent-500/50 bg-accent-500/10 text-accent-100' : 'border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-700',
                )}
              >
                <Clock className="size-3.5 text-zinc-500" />
                {timeLabel(time)}
                <ChevronDown className="size-3.5 text-zinc-500" />
              </button>
            )}
          >
            {(close) => <TimePanel value={time} onChange={(t) => t && setTime(t)} onDone={close} />}
          </Popover>
          {viewTime && (
            <>
              <Button size="sm" variant="ghost" icon={<ZoomOut />} onClick={() => setViewTime(null)} title={`Back to ${timeLabel(doc.time)}`}>
                Reset
              </Button>
              {canEdit && (
                <Button size="sm" variant="ghost" icon={<Pin />} onClick={() => setTime(viewTime)} title="Make this the notebook's time range">
                  Keep
                </Button>
              )}
            </>
          )}
          <IconButton label={paused ? 'Resume live updates' : 'Pause live updates'} variant="ghost" onClick={() => setPaused((p) => !p)} aria-pressed={paused}>
            {paused ? <Play /> : <Pause />}
          </IconButton>
          <IconButton label="Refresh data" variant="ghost" onClick={() => void qc.invalidateQueries({ queryKey: ['notebook-render'] })}>
            <RefreshCw />
          </IconButton>
          {(doc.variables.length > 0 || canEdit) && <div className="mx-1 h-5 w-px bg-zinc-800" />}
          <VariableBar variables={doc.variables} values={values} range={range} onChange={setValues} onEdit={canEdit ? () => setVariablesOpen(true) : undefined} />
          {paused && <span className="ml-auto text-[11px] text-amber-300/80">Live updates paused</span>}
        </div>
      </div>

      {conflict && (
        <div role="alert" className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3">
          <TriangleAlert className="size-4 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-amber-100">{conflict.updatedBy?.name ?? 'Someone else'} changed the same cells you are editing</div>
            <div className="mt-0.5 text-xs text-amber-200/70">
              Your latest edits are not saved. Load their version to drop your edits, or keep yours to overwrite theirs. The history keeps both.
            </div>
          </div>
          <Button size="sm" onClick={() => ctl.resolveConflict('theirs')}>
            Load their version
          </Button>
          <Button size="sm" variant="primary" onClick={() => ctl.resolveConflict('mine')}>
            Keep mine
          </Button>
        </div>
      )}

      <div className="flex gap-8">
        <div
          className="min-w-0 flex-1"
          onDragOver={
            canEdit
              ? (e) => {
                  if (acceptsDrop(e)) e.preventDefault();
                }
              : undefined
          }
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
          }}
          onDrop={
            canEdit
              ? (e) => {
                  if (!acceptsDrop(e)) return;
                  e.preventDefault();
                  handleDrop(e, drop ?? cells.length);
                }
              : undefined
          }
        >
          {cells.length === 0 && (
            <Card className="mb-3">
              <EmptyState
                icon={<NotebookPen />}
                title="This notebook is empty"
                description={
                  canEdit
                    ? 'Write text and add live graphs, logs, traces and events next to it. Type / in a text cell to insert anything, and freeze data with snapshots.'
                    : 'Nobody has written anything here yet.'
                }
                action={
                  canEdit && (
                    <Button variant="primary" icon={<Pilcrow />} onClick={() => insertAt('markdown', 0)}>
                      Start writing
                    </Button>
                  )
                }
              />
            </Card>
          )}
          {cells.map((cell, i) => (
            <Fragment key={cell.id}>
              <div className="relative">
                {drop === i && dropLine}
                {canEdit ? <CellInserter onPick={(t) => insertAt(t, i)} /> : <div className="h-5" />}
              </div>
              <div
                id={`cell-${cell.id}`}
                data-cell={cell.id}
                className={clsx('relative scroll-mt-32 transition-opacity', dragId === cell.id && 'opacity-40')}
                onDragOver={
                  canEdit
                    ? (e) => {
                        if (!acceptsDrop(e)) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = e.dataTransfer.types.includes(CELL_DRAG_TYPE) ? 'move' : 'copy';
                        const at = dropIndex(e, i);
                        setDrop((d) => (d === at ? d : at));
                      }
                    : undefined
                }
                onDrop={
                  canEdit
                    ? (e) => {
                        if (!acceptsDrop(e)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        handleDrop(e, dropIndex(e, i));
                      }
                    : undefined
                }
              >
                <CellFrameMemo
                  cell={cell}
                  ctx={ctx}
                  canEdit={canEdit}
                  first={i === 0}
                  last={i === cells.length - 1}
                  editingText={textEditing === cell.id}
                  anchors={anchors.get(cell.id)}
                  openThreads={nb.openComments[cell.id] ?? 0}
                  lock={locks.get(cell.id) ?? null}
                  highlighted={highlight === cell.id}
                  snapshotting={snapshotting.has(cell.id)}
                  {...handlersFor(cell.id)}
                />
              </div>
            </Fragment>
          ))}
          {cells.length > 0 && <div className="relative h-4">{drop === cells.length && dropLine}</div>}
          {canEdit && <AddCellBar onPick={(t) => insertAt(t, cells.length)} />}
        </div>
        {cells.length > 0 && (
          <aside className="hidden w-56 shrink-0 xl:block">
            <div className="sticky top-32 max-h-[calc(100vh-9rem)] overflow-y-auto pt-5 pb-4">
              <Outline entries={outline} values={values} onGo={(e: OutlineEntry) => scrollToElement(outlineTarget(e))} />
            </div>
          </aside>
        )}
      </div>

      <CommentsDrawer
        notebook={nb}
        cells={cells}
        values={values}
        scope={scope}
        onScope={setScope}
        focusComment={focusComment}
        open={commentsOpen}
        onClose={() => setCommentsOpen(false)}
        onGoToCell={goToCell}
      />
      <VersionsDrawer
        notebook={nb}
        values={values}
        open={versionsOpen}
        onClose={() => setVersionsOpen(false)}
        canEdit={canEdit}
        dirty={status !== 'saved'}
        onRestored={(restored) => {
          ctl.reset(restored);
          setTextEditing(null);
          setModal(null);
        }}
      />
      {shareOpen && <ShareModal notebook={nb} values={values} onClose={() => setShareOpen(false)} />}
      {reportOpen && <ReportModal notebook={nb} onClose={() => setReportOpen(false)} />}
      {linksOpen && (
        <LinksModal
          notebook={nb}
          onClose={() => setLinksOpen(false)}
          onSaved={(saved) => qc.setQueryData<Notebook>(nbKeys.one(id), (old) => (old ? { ...old, links: saved.links } : saved))}
        />
      )}
      {templateOpen && <SaveTemplateModal notebook={{ ...nb, title: doc.title, description: doc.description }} onClose={() => setTemplateOpen(false)} />}
      {variablesOpen && <VariableEditor variables={doc.variables} usage={cellVariableUsage(cells)} onClose={() => setVariablesOpen(false)} onApply={applyVariables} />}
      {modal &&
        (isWidgetCell(modal.cell) ? (
          <WidgetEditor
            types={CORE_WIDGET_TYPES}
            widget={cellToWidget(modal.cell)}
            isNew={modal.isNew}
            ctx={{ range: cellWindow(modal.cell, time), values, variables: doc.variables, setVariables: setValues }}
            rangeLabel={timeLabel(modal.cell.time ?? time)}
            onClose={closeModal}
            onSave={(w) => saveModal(widgetToCell(w, { time: modal.cell.time, size: modal.cell.size, marks: modal.cell.marks }))}
          />
        ) : isOwnEditorCell(modal.cell) ? (
          <CellEditor cell={modal.cell} isNew={modal.isNew} ctx={ctx} onClose={closeModal} onSave={saveModal} />
        ) : null)}
    </>
  );
}

const docField =
  'w-full rounded-md border border-transparent bg-transparent px-2 transition-colors placeholder:text-zinc-600 hover:border-zinc-800 focus:border-accent-500/60 focus:bg-zinc-900/40 focus:ring-2 focus:ring-accent-500/15 focus:outline-none';

/** The title edits the notebook as you type; it can't be saved empty, so clearing it waits for new text. */
function TitleInput({ value, onChange }: { value: string; onChange: (title: string) => void }) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);
  return (
    <input
      aria-label="Notebook title"
      value={draft}
      maxLength={NOTEBOOK_LIMITS.title}
      placeholder="Untitled notebook"
      aria-invalid={!draft.trim() || undefined}
      title={!draft.trim() ? 'A notebook needs a title' : undefined}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(e) => {
        setDraft(e.target.value);
        if (e.target.value.trim()) onChange(e.target.value);
      }}
      onBlur={() => {
        focused.current = false;
        if (!draft.trim()) setDraft(value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
      }}
      className={clsx(docField, 'h-10 text-2xl font-semibold tracking-tight text-ellipsis text-zinc-50 aria-invalid:border-rose-500/50')}
    />
  );
}

function SaveIndicator({ status, error, onRetry }: { status: SaveStatus; error: string | null; onRetry: () => void }) {
  const base = 'inline-flex h-8 items-center gap-1.5 px-1 text-xs';
  if (status === 'saved')
    return (
      <span className={clsx(base, 'text-zinc-500')} title="Every change is saved">
        <CloudCheck className="size-3.5" />
        Saved
      </span>
    );
  if (status === 'pending' || status === 'saving')
    return (
      <span className={clsx(base, 'text-zinc-400')} aria-live="polite">
        <Spinner className="size-3.5" />
        Saving…
      </span>
    );
  if (status === 'conflict')
    return (
      <span className={clsx(base, 'text-amber-300')} title="Someone else changed the same cells: choose which version to keep">
        <TriangleAlert className="size-3.5" />
        Not saved
      </span>
    );
  return (
    <span className={clsx(base, 'text-rose-300')} title={error ?? undefined} aria-live="polite">
      <CloudOff className="size-3.5" />
      Not saved
      <button type="button" onClick={onRetry} className="cursor-pointer rounded px-1 font-medium text-rose-200 underline-offset-2 hover:underline">
        Retry
      </button>
    </span>
  );
}

function PresenceAvatars({ users, cells, values }: { users: PresenceUser[]; cells: Cell[]; values: Record<string, string> }) {
  if (!users.length) return null;
  const shown = users.slice(0, 4);
  const where = (u: PresenceUser) => {
    const cell = u.cellId ? cells.find((c) => c.id === u.cellId) : undefined;
    return cell ? `${u.name} · on ${cellLabel(cell, values)}` : `${u.name} · viewing`;
  };
  return (
    <div className="mr-1 flex items-center" role="group" aria-label={`Also here: ${users.map((u) => u.name).join(', ')}`}>
      <div className="flex -space-x-1.5">
        {shown.map((u) => (
          <span key={u.userId} className="relative rounded-full ring-2 ring-zinc-950" title={where(u)}>
            <Avatar name={u.name} size="sm" className="pointer-events-none" />
            <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-emerald-400 ring-2 ring-zinc-950" />
          </span>
        ))}
      </div>
      {users.length > shown.length && <span className="ml-1.5 text-xs text-zinc-500">+{users.length - shown.length}</span>}
    </div>
  );
}
