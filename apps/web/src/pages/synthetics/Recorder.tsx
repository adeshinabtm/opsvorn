// Live browser recorder: a headless Chromium on the server streams its screen here, and what you do
// in it (clicks, typing, navigation, assertions picked on the page) is recorded as test steps.
import { describeBrowserStep, describeLocator, DEVICES, DEVICE_IDS, type BrowserStep, type DeviceId } from '@shared/synthetics';
import { clsx } from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  CircleCheck,
  CircleX,
  Crosshair,
  Eye,
  FileSearch,
  Heading,
  Link2,
  LoaderCircle,
  MousePointerClick,
  Plus,
  Pointer,
  RotateCw,
  Terminal,
  Timer,
  TriangleAlert,
  Type,
  Variable,
  Video,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Field, Input } from '../../components/form';
import { Menu, Popover } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { ActionIcon } from './actions';
import { syntheticsApi, type ElementInfo, type InputReply, type RecorderEvent, type RecorderFrame, type RecorderInput, type RecorderState } from './api';
import { DeviceIcon } from './common';

export interface RecorderStart {
  /** Where a new recording starts (defaults to the first "Go to URL" step). */
  url?: string;
  device?: DeviceId;
  /** The test being edited: its emulation settings and variables apply to the recording. */
  config?: Record<string, unknown>;
  /** Replay the steps before this index, then record from there; the rest is kept after the recording. */
  fromStep?: number;
  testId?: string | null;
  /** Shown on the start screen, e.g. that the recording replaces the current steps. */
  note?: string;
}

export interface RecorderResult {
  /** Recorded steps, including the replayed ones before `fromStep`. */
  steps: BrowserStep[];
  /** Steps that were after `fromStep`: they go after the recorded ones. */
  tail: BrowserStep[];
  device: DeviceId;
  viewport: { width: number; height: number };
}

type PickKind = 'text' | 'visible' | 'hover' | 'extract';
type SelectPopup = NonNullable<InputReply['select']>;

const SPECIAL_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
]);

const PICK_HINT: Record<PickKind, string> = {
  text: 'Click the element whose text to check',
  visible: 'Click the element that must be visible',
  hover: 'Click the element to hover',
  extract: 'Click the element to read into the variable',
};

/** The live recorder, full screen. Open it by passing `start`; `onDone` receives the steps. */
export function RecorderDialog({ start, onClose, onDone }: { start: RecorderStart | null; onClose: () => void; onDone: (r: RecorderResult) => void }) {
  if (!start) return null;
  return createPortal(<RecorderSession start={start} onClose={onClose} onDone={onDone} />, document.body);
}

function RecorderSession({ start, onClose, onDone }: { start: RecorderStart; onClose: () => void; onDone: (r: RecorderResult) => void }) {
  const [session, setSession] = useState<RecorderState | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [url, setUrl] = useState(start.url ?? '');
  const [device, setDevice] = useState<DeviceId>(start.device ?? 'desktop');
  const active = useRef<string | null>(null);
  const finished = useRef(false);
  const replaying = start.fromStep !== undefined;

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // Close the server session when the recorder goes away without Done or Cancel (navigation, unmount).
  useEffect(
    () => () => {
      if (active.current && !finished.current) void syntheticsApi.stopRecorder(active.current).catch(() => undefined);
    },
    [],
  );

  const begin = useCallback(async () => {
    setStarting(true);
    setStartError(null);
    try {
      const state = await syntheticsApi.startRecorder({
        ...(replaying ? {} : { url: url.trim(), device }),
        ...(start.config ? { config: start.config } : {}),
        ...(replaying ? { fromStep: start.fromStep, ...(start.device ? { device: start.device } : {}) } : {}),
        ...(start.testId ? { testId: start.testId } : {}),
      });
      active.current = state.id;
      setSession(state);
    } catch (err) {
      setStartError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  }, [device, replaying, start.config, start.device, start.fromStep, start.testId, url]);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (replaying && !autoStarted.current) {
      autoStarted.current = true;
      void begin();
    }
  }, [begin, replaying]);

  if (!session) {
    return (
      <Shell>
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-xl rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl shadow-black/60">
            <div className="flex items-center gap-3">
              <div className="flex size-9 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300">
                <Video className="size-4.5" />
              </div>
              <div>
                <h2 className="text-[15px] font-semibold text-zinc-50">{replaying ? 'Record from a step' : 'Record a browser test'}</h2>
                <p className="text-xs text-zinc-400">
                  {replaying
                    ? `Opsvorn replays the first ${start.fromStep} step${start.fromStep === 1 ? '' : 's'} in a browser on the server, then records what you do from there.`
                    : 'Opsvorn opens the page in a browser on the server. Click, type and navigate as a user would; each action becomes a step.'}
                </p>
              </div>
            </div>
            {!replaying && (
              <div className="mt-5 flex flex-col gap-4">
                <Field label="Start URL" required>
                  <Input
                    value={url}
                    autoFocus
                    mono
                    placeholder="https://shop.example.com/"
                    onChange={(e) => setUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && url.trim()) void begin();
                    }}
                  />
                </Field>
                <Field label="Device">
                  <div className="grid grid-cols-3 gap-1.5">
                    {DEVICE_IDS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setDevice(d)}
                        className={clsx(
                          'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                          device === d ? 'border-accent-500/60 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-950/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                        )}
                      >
                        <DeviceIcon device={d} className="size-4 shrink-0" />
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium">{DEVICES[d].label.replace(/\s*\(.*\)$/, '')}</span>
                          <span className="tabular block text-[10px] text-zinc-500">
                            {DEVICES[d].viewport.width}×{DEVICES[d].viewport.height}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </Field>
              </div>
            )}
            {start.note && !starting && !startError && (
              <div className="mt-5 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-100/90">
                <TriangleAlert className="mt-px size-4 shrink-0 text-amber-300" />
                <span>{start.note}</span>
              </div>
            )}
            {starting && (
              <div className="mt-5 flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2.5 text-xs text-zinc-300">
                <LoaderCircle className="size-4 animate-spin text-accent-400" />
                {replaying ? 'Starting Chromium and replaying the steps…' : 'Starting Chromium…'}
              </div>
            )}
            {startError && (
              <div className="mt-5 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2.5 text-xs text-rose-200">
                <CircleX className="mt-px size-4 shrink-0 text-rose-400" />
                <span className="break-words">{startError}</span>
              </div>
            )}
            <div className="mt-6 flex items-center justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              {(!replaying || startError) && (
                <Button variant="primary" icon={<Video />} loading={starting} disabled={!replaying && !/^https?:\/\/\S+/i.test(url.trim())} onClick={() => void begin()}>
                  {startError && replaying ? 'Try again' : 'Start recording'}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Shell>
    );
  }

  return (
    <LiveRecorder
      session={session}
      onCancel={async () => {
        finished.current = true;
        await syntheticsApi.stopRecorder(session.id).catch(() => undefined);
        onClose();
      }}
      onDone={async (local) => {
        finished.current = true;
        try {
          onDone(await syntheticsApi.stopRecorder(session.id));
        } catch {
          // The session already ended on the server: keep what this page saw.
          onDone(local);
        }
      }}
    />
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex animate-fade-in flex-col bg-zinc-950/97 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Browser recorder">
      {children}
    </div>
  );
}

function LiveRecorder({ session, onCancel, onDone }: { session: RecorderState; onCancel: () => Promise<void>; onDone: (local: RecorderResult) => Promise<void> }) {
  const id = session.id;
  const viewport = session.viewport;
  const [steps, setSteps] = useState<BrowserStep[]>(session.steps);
  const [page, setPage] = useState({ url: session.url, title: session.title });
  const [urlDraft, setUrlDraft] = useState(session.url);
  const [editingUrl, setEditingUrl] = useState(false);
  const [hasFrame, setHasFrame] = useState(Boolean(session.frame));
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState<'done' | 'cancel' | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ kind: PickKind; variable: string } | null>(null);
  const [highlight, setHighlight] = useState<ElementInfo | null>(null);
  const [select, setSelect] = useState<SelectPopup | null>(null);
  const [focused, setFocused] = useState(false);
  const [scale, setScale] = useState(1);
  const [flash, setFlash] = useState<number | null>(null);

  const img = useRef<HTMLImageElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const seq = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const typed = useRef<{ text: string; timer: ReturnType<typeof setTimeout> | null }>({ text: '', timer: null });
  const wheel = useRef<{ dx: number; dy: number; x: number; y: number; timer: ReturnType<typeof setTimeout> | null }>({ dx: 0, dy: 0, x: 0, y: 0, timer: null });
  const lastMove = useRef(0);
  const inspecting = useRef(false);
  const closed = closedReason !== null;
  const closedRef = useRef(false);
  closedRef.current = closed;
  const pickRef = useRef(pick);
  pickRef.current = pick;

  const showFrame = useCallback((f: RecorderFrame) => {
    if (f.seq <= seq.current) return;
    seq.current = f.seq;
    if (img.current) img.current.src = `data:image/jpeg;base64,${f.data}`;
    setHasFrame(true);
  }, []);

  useEffect(() => {
    if (session.frame) showFrame(session.frame);
  }, [session.frame, showFrame]);

  const onEvent = useCallback(
    (e: RecorderEvent) => {
      switch (e.type) {
        case 'frame':
          showFrame(e);
          break;
        case 'steps':
          setSteps(e.steps);
          break;
        case 'page':
          setPage({ url: e.url, title: e.title });
          break;
        case 'closed':
          setClosedReason(e.reason);
          break;
        default:
          break;
      }
    },
    [showFrame],
  );

  // Frames and steps arrive over server-sent events; if those are blocked, poll for frames instead.
  useEffect(() => {
    let stopped = false;
    let got = false;
    let polling = false;
    let es: EventSource | null = new EventSource(syntheticsApi.recorderStreamUrl(id));
    const poll = async () => {
      if (polling || stopped) return;
      polling = true;
      es?.close();
      es = null;
      while (!stopped && !closedRef.current) {
        try {
          const { frame } = await syntheticsApi.recorderFrame(id, seq.current, 5000);
          if (frame) showFrame(frame);
        } catch (err) {
          if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
            setClosedReason('The recording ended');
            return;
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    };
    es.onmessage = (m) => {
      got = true;
      try {
        onEvent(JSON.parse(m.data) as RecorderEvent);
      } catch {
        // A malformed event is skipped; the next frame replaces it.
      }
    };
    es.onerror = () => {
      if (!got && es?.readyState === EventSource.CLOSED) void poll();
    };
    const fallback = setTimeout(() => {
      if (!got) void poll();
    }, 6000);
    return () => {
      stopped = true;
      clearTimeout(fallback);
      es?.close();
    };
  }, [id, onEvent, showFrame]);

  // Fit the page into the available space, never above its real size.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      setScale(Math.max(0.1, Math.min(1, (r.width - 32) / viewport.width, (r.height - 32) / viewport.height)));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewport.height, viewport.width]);

  useEffect(() => {
    if (!editingUrl) setUrlDraft(page.url);
  }, [editingUrl, page.url]);

  // Scroll the newest step into view.
  useEffect(() => {
    list.current?.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }, [steps.length]);

  const fail = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 404) setClosedReason('The recording ended');
    else setError(errorMessage(err));
  }, []);

  /** Inputs run one after another, in the order they happened. */
  const enqueue = useCallback(
    <T,>(fn: () => Promise<T>, after?: (v: T) => void) => {
      if (closedRef.current) return;
      chain.current = chain.current
        .then(fn)
        .then((v) => {
          setError(null);
          after?.(v as T);
        })
        .catch(fail);
    },
    [fail],
  );

  const send = useCallback(
    (input: RecorderInput) => {
      enqueue(
        () => syntheticsApi.recorderInput(id, input),
        (reply) => {
          setSteps(reply.steps);
          if (reply.select) setSelect(reply.select);
          if (reply.warning) setWarning(reply.warning);
        },
      );
    },
    [enqueue, id],
  );

  const flushTyping = useCallback(() => {
    const t = typed.current;
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    if (!t.text) return;
    const text = t.text;
    t.text = '';
    send({ type: 'type', text });
  }, [send]);

  const point = (e: { clientX: number; clientY: number }) => {
    const r = img.current?.getBoundingClientRect();
    if (!r || !r.width) return { x: 0, y: 0 };
    return {
      x: Math.round(Math.min(Math.max(0, ((e.clientX - r.left) / r.width) * viewport.width), viewport.width - 1)),
      y: Math.round(Math.min(Math.max(0, ((e.clientY - r.top) / r.height) * viewport.height), viewport.height - 1)),
    };
  };

  const modifiers = (e: ReactMouseEvent | ReactKeyboardEvent) =>
    [e.altKey && 'Alt', e.ctrlKey && 'Control', e.metaKey && 'Meta', e.shiftKey && 'Shift'].filter((m): m is string => Boolean(m));

  const assertAt = (kind: PickKind, x: number, y: number, variable: string) => {
    const v = variable.trim().toUpperCase();
    if (kind === 'extract' && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(v)) {
      setError('Name the variable first: A-Z, 0-9 and _, starting with a letter');
      return;
    }
    setBusy(true);
    enqueue(
      () => syntheticsApi.recorderAssert(id, kind === 'extract' ? { kind, x, y, variable: v } : { kind, x, y }),
      (res) => {
        setSteps(res.steps);
        setFlash(res.steps.length - 1);
        setPick(null);
        setHighlight(null);
      },
    );
    chain.current = chain.current.finally(() => setBusy(false));
  };

  const assertPage = (a: { kind: 'url' } | { kind: 'title' } | { kind: 'page_contains'; value: string }) => {
    setBusy(true);
    enqueue(
      () => syntheticsApi.recorderAssert(id, a),
      (res) => {
        setSteps(res.steps);
        setFlash(res.steps.length - 1);
      },
    );
    chain.current = chain.current.finally(() => setBusy(false));
  };

  const replaceSteps = (next: BrowserStep[]) => {
    setSteps(next);
    enqueue(
      () => syntheticsApi.recorderSetSteps(id, next),
      (res) => setSteps(res.steps),
    );
  };

  useEffect(() => {
    if (flash === null) return;
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  // Wheel events must be non-passive to stop the overlay from scrolling.
  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (closedRef.current || pickRef.current) return;
      const w = wheel.current;
      const p = point(e);
      w.dx += e.deltaX;
      w.dy += e.deltaY;
      w.x = p.x;
      w.y = p.y;
      if (w.timer) return;
      w.timer = setTimeout(() => {
        const { dx, dy, x, y } = w;
        w.dx = 0;
        w.dy = 0;
        w.timer = null;
        if (Math.abs(dx) + Math.abs(dy) >= 1) send({ type: 'scroll', x, y, deltaX: dx, deltaY: dy });
      }, 140);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [send, viewport.height, viewport.width]);

  const onMouseMove = (e: ReactMouseEvent) => {
    if (closed || select) return;
    const now = Date.now();
    if (pick) {
      if (inspecting.current || now - lastMove.current < 90) return;
      lastMove.current = now;
      inspecting.current = true;
      const p = point(e);
      syntheticsApi
        .recorderInspect(id, p.x, p.y)
        .then((r) => {
          if (pickRef.current) setHighlight(r.element);
        })
        .catch(() => undefined)
        .finally(() => {
          inspecting.current = false;
        });
      return;
    }
    if (now - lastMove.current < 180) return;
    lastMove.current = now;
    const p = point(e);
    // Hover moves are not queued behind slower inputs: they only matter for menus that open on hover.
    void syntheticsApi.recorderInput(id, { type: 'move', x: p.x, y: p.y }).catch(() => undefined);
  };

  const onClick = (e: ReactMouseEvent) => {
    screen.current?.focus();
    if (closed || e.detail > 1) return;
    setSelect(null);
    const p = point(e);
    if (pick) {
      assertAt(pick.kind, p.x, p.y, pick.variable);
      return;
    }
    flushTyping();
    send({ type: 'click', x: p.x, y: p.y, ...(modifiers(e).length ? { modifiers: modifiers(e) } : {}) });
  };

  const onDoubleClick = (e: ReactMouseEvent) => {
    if (closed || pick) return;
    const p = point(e);
    send({ type: 'click', x: p.x, y: p.y, clickCount: 2 });
  };

  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    if (closed || pick) return;
    flushTyping();
    const p = point(e);
    send({ type: 'click', x: p.x, y: p.y, button: 'right' });
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (closed) return;
    if (pick) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPick(null);
        setHighlight(null);
      }
      return;
    }
    if (select) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelect(null);
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && (e.key === 'v' || e.key === 'V')) return; // handled by onPaste
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
    e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = typed.current;
      t.text += e.key;
      if (t.timer) clearTimeout(t.timer);
      t.timer = setTimeout(flushTyping, 160);
      return;
    }
    if (!SPECIAL_KEYS.has(e.key) && e.key.length !== 1) return;
    flushTyping();
    const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.metaKey && 'Meta', e.shiftKey && e.key.length > 1 && 'Shift'].filter(Boolean);
    send({ type: 'key', key: [...mods, e.key].join('+') });
  };

  const finish = async (how: 'done' | 'cancel') => {
    flushTyping();
    setFinishing(how);
    await chain.current.catch(() => undefined);
    if (how === 'cancel') await onCancel();
    else await onDone({ steps, tail: session.tail, device: session.device, viewport });
  };

  const recordedCount = steps.length;
  const replay = session.replay;
  const replayFailed = replay.find((r) => r.status === 'failed');
  const replayedCount = replay.filter((r) => r.status !== 'failed').length;
  const replayPassed = replay.filter((r) => r.status === 'passed').length;
  const replaySkipped = replay.filter((r) => r.status === 'skipped').length;

  return (
    <Shell>
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-900/80 px-4">
        <span className="flex items-center gap-2 text-[13px] font-semibold text-zinc-100">
          <span className={clsx('size-2.5 rounded-full', closed ? 'bg-zinc-600' : 'animate-pulse bg-rose-500 shadow-[0_0_8px] shadow-rose-500/70')} />
          {closed ? 'Recording ended' : 'Recording'}
        </span>
        <Badge tone="neutral" icon={<DeviceIcon device={session.device} />}>
          {DEVICES[session.device]?.label ?? session.device}
        </Badge>
        <span className="hidden truncate text-xs text-zinc-500 md:inline">{page.title}</span>
        <div className="ml-auto flex items-center gap-2">
          <Menu
            align="right"
            width="w-64"
            trigger={({ toggle }) => (
              <Button size="sm" icon={<Crosshair />} disabled={closed || busy} onClick={toggle}>
                Add assertion
              </Button>
            )}
            items={[
              { label: 'Text of an element', icon: <Type />, onClick: () => setPick({ kind: 'text', variable: '' }) },
              { label: 'Element is visible', icon: <Eye />, onClick: () => setPick({ kind: 'visible', variable: '' }) },
              { label: 'Current URL', icon: <Link2 />, onClick: () => assertPage({ kind: 'url' }) },
              { label: 'Page title', icon: <Heading />, onClick: () => assertPage({ kind: 'title' }) },
              'divider',
              { label: 'Hover an element', icon: <Pointer />, onClick: () => setPick({ kind: 'hover', variable: '' }) },
              { label: 'Extract text into a variable', icon: <Variable />, onClick: () => setPick({ kind: 'extract', variable: '' }) },
            ]}
          />
          <Popover
            align="right"
            width="w-80"
            trigger={({ toggle }) => (
              <Button size="sm" icon={<FileSearch />} disabled={closed || busy} onClick={toggle}>
                Page contains
              </Button>
            )}
          >
            {(close) => <PageContainsForm onAdd={(value) => (assertPage({ kind: 'page_contains', value }), close())} />}
          </Popover>
          <Menu
            align="right"
            width="w-56"
            trigger={({ toggle }) => (
              <IconButton label="Add a step" variant="secondary" disabled={closed} onClick={toggle}>
                <Plus />
              </IconButton>
            )}
            items={[
              { label: 'Wait 1 second', icon: <Timer />, onClick: () => replaceSteps([...steps, { action: 'wait', value: '1000' }]) },
              { label: 'Wait for network idle', icon: <LoaderCircle />, onClick: () => replaceSteps([...steps, { action: 'wait_for_network_idle' }]) },
              { label: 'Take a screenshot', icon: <Camera />, onClick: () => replaceSteps([...steps, { action: 'screenshot' }]) },
              { label: 'Assert no console errors', icon: <Terminal />, onClick: () => replaceSteps([...steps, { action: 'assert_no_console_errors' }]) },
            ]}
          />
          <div className="mx-1 h-5 w-px bg-zinc-800" />
          <Button size="sm" variant="ghost" disabled={finishing !== null} loading={finishing === 'cancel'} onClick={() => void finish('cancel')}>
            Discard
          </Button>
          <Button size="sm" variant="primary" icon={<CircleCheck />} disabled={finishing !== null || !recordedCount} loading={finishing === 'done'} onClick={() => void finish('done')}>
            Done · {recordedCount + session.tail.length} step{recordedCount + session.tail.length === 1 ? '' : 's'}
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800/80 bg-zinc-900/40 px-3 py-1.5">
            <IconButton label="Back" size="sm" disabled={closed} onClick={() => send({ type: 'back' })}>
              <ArrowLeft />
            </IconButton>
            <IconButton label="Forward" size="sm" disabled={closed} onClick={() => send({ type: 'forward' })}>
              <ArrowRight />
            </IconButton>
            <IconButton label="Reload" size="sm" disabled={closed} onClick={() => send({ type: 'reload' })}>
              <RotateCw />
            </IconButton>
            <form
              className="ml-1 min-w-0 flex-1"
              onSubmit={(e) => {
                e.preventDefault();
                const next = urlDraft.trim();
                if (next && next !== page.url) send({ type: 'navigate', url: next });
                setEditingUrl(false);
                (document.activeElement as HTMLElement | null)?.blur();
              }}
            >
              <Input
                inputSize="sm"
                mono
                aria-label="Address"
                value={urlDraft}
                disabled={closed}
                onFocus={() => setEditingUrl(true)}
                onBlur={() => setEditingUrl(false)}
                onChange={(e) => setUrlDraft(e.target.value)}
                leading={<Link2 className="size-3.5 text-zinc-500" />}
              />
            </form>
          </div>

          {pick && (
            <div className="flex shrink-0 items-center gap-3 border-b border-accent-500/30 bg-accent-500/10 px-4 py-2 text-xs text-accent-100">
              <Crosshair className="size-4 text-accent-300" />
              <span>{PICK_HINT[pick.kind]}</span>
              {pick.kind === 'extract' && (
                <Input
                  inputSize="sm"
                  mono
                  autoFocus
                  className="w-48"
                  placeholder="ORDER_ID"
                  value={pick.variable}
                  onChange={(e) => setPick({ ...pick, variable: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })}
                />
              )}
              <span className="text-accent-200/60">Esc to cancel</span>
              <Button
                size="xs"
                variant="ghost"
                className="ml-auto"
                onClick={() => {
                  setPick(null);
                  setHighlight(null);
                }}
              >
                Cancel
              </Button>
            </div>
          )}

          <div ref={area} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[radial-gradient(circle_at_center,rgba(63,63,70,0.25),transparent_70%)]">
            <div
              ref={screen}
              tabIndex={0}
              role="application"
              aria-label="Recorded page. Click to interact; typing goes to the page."
              onFocus={() => setFocused(true)}
              onBlur={() => {
                setFocused(false);
                flushTyping();
              }}
              onKeyDown={onKeyDown}
              onPaste={(e) => {
                const text = e.clipboardData.getData('text');
                if (!text || closed || pick) return;
                e.preventDefault();
                flushTyping();
                send({ type: 'type', text });
              }}
              className={clsx(
                'relative overflow-hidden rounded-md bg-white shadow-2xl shadow-black/70 ring-1 outline-none',
                focused ? 'ring-accent-500/70' : 'ring-zinc-700',
                pick ? 'cursor-crosshair' : 'cursor-default',
              )}
              style={{ width: Math.round(viewport.width * scale), height: Math.round(viewport.height * scale) }}
            >
              <img
                ref={img}
                alt=""
                draggable={false}
                className={clsx('block size-full select-none', !hasFrame && 'invisible')}
                onMouseMove={onMouseMove}
                onMouseLeave={() => setHighlight(null)}
                onClick={onClick}
                onDoubleClick={onDoubleClick}
                onContextMenu={onContextMenu}
              />
              {!hasFrame && (
                <div className="absolute inset-0 flex items-center justify-center bg-zinc-900 text-xs text-zinc-400">
                  <LoaderCircle className="mr-2 size-4 animate-spin" /> Waiting for the first frame…
                </div>
              )}
              {pick && highlight && (
                <div
                  className="pointer-events-none absolute rounded-sm border-2 border-accent-400 bg-accent-400/15 transition-all duration-75"
                  style={{ left: highlight.rect.x * scale, top: highlight.rect.y * scale, width: highlight.rect.width * scale, height: highlight.rect.height * scale }}
                >
                  <span className="absolute -top-5 left-0 max-w-80 truncate rounded bg-accent-600 px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap text-white">
                    {describeLocator(highlight.locator) || highlight.tag}
                  </span>
                </div>
              )}
              {select && (
                <div
                  className="absolute z-10 max-h-64 min-w-44 overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 p-1 shadow-2xl shadow-black/70"
                  style={{ left: Math.min(select.x * scale, viewport.width * scale - 180), top: Math.min(select.y * scale, viewport.height * scale - 120) }}
                  role="listbox"
                >
                  {select.options.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      className="block w-full cursor-pointer truncate rounded px-2 py-1 text-left text-xs text-zinc-200 hover:bg-zinc-800"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelect(null);
                        send({ type: 'select', x: select.x, y: select.y, value: o.value });
                      }}
                    >
                      {o.label || o.value}
                    </button>
                  ))}
                </div>
              )}
              {closed && (
                <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/75 backdrop-blur-[1px]">
                  <div className="max-w-sm rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-center text-sm text-zinc-200 shadow-2xl">
                    <div className="font-medium">{closedReason}</div>
                    <p className="mt-1 text-xs text-zinc-400">The steps recorded so far are kept: choose Done to use them.</p>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex h-8 shrink-0 items-center gap-3 border-t border-zinc-800/80 bg-zinc-900/40 px-4 text-[11px] text-zinc-500">
            <MousePointerClick className="size-3.5" />
            <span>Click, type, scroll and navigate in the page. Typing goes to the page while it has focus.</span>
            <span className="ml-auto tabular">
              {viewport.width}×{viewport.height} · closes after {Math.round(session.idleTimeoutMs / 60_000)} minutes without activity
            </span>
          </div>
        </div>

        <aside className="flex w-[340px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900/60">
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
            <span className="text-xs font-semibold text-zinc-200">Recorded steps</span>
            <span className="tabular text-[11px] text-zinc-500">{recordedCount}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {replay.length > 0 && (
              <div
                className={clsx(
                  'mb-2 rounded-md border px-2.5 py-2 text-[11px]',
                  replayFailed ? 'border-amber-500/30 bg-amber-500/[0.07] text-amber-100' : 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-100',
                )}
              >
                {replayFailed ? (
                  <>
                    Step {replayFailed.index + 1} failed while replaying: <span className="text-amber-200/80">{replayFailed.error}</span>. It and the steps after it are kept
                    after the recording.
                  </>
                ) : (
                  <>
                    Replayed {replayPassed} step{replayPassed === 1 ? '' : 's'}
                    {replaySkipped > 0 && ` and kept ${replaySkipped} that do not change the page`}. Recording continues from here.
                  </>
                )}
              </div>
            )}
            <ol ref={list} className="flex flex-col gap-1">
              {steps.map((s, i) => (
                <li
                  key={i}
                  className={clsx(
                    'group flex items-start gap-2 rounded-md border px-2 py-1.5 transition-colors',
                    flash === i ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800/80 bg-zinc-950/40',
                    i < replayedCount && 'opacity-60',
                  )}
                >
                  <span className="tabular mt-px w-4 shrink-0 text-right text-[10px] text-zinc-500">{i + 1}</span>
                  <ActionIcon action={s.action} className="mt-px size-3.5 shrink-0 text-zinc-400" />
                  <span className="min-w-0 flex-1 text-xs break-words text-zinc-200">{s.name || describeBrowserStep(s)}</span>
                  <button
                    type="button"
                    aria-label={`Remove step ${i + 1}`}
                    className="cursor-pointer rounded p-0.5 text-zinc-600 opacity-0 group-hover:opacity-100 hover:bg-zinc-800 hover:text-rose-300 focus:opacity-100 disabled:hidden"
                    disabled={closed}
                    onClick={() => replaceSteps(steps.filter((_, j) => j !== i))}
                  >
                    <X className="size-3.5" />
                  </button>
                </li>
              ))}
            </ol>
            {session.tail.length > 0 && (
              <div className="mt-3">
                <div className="px-1 pb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">Kept after the recording</div>
                <ol className="flex flex-col gap-1">
                  {session.tail.map((s, i) => (
                    <li key={i} className="flex items-start gap-2 rounded-md border border-dashed border-zinc-800 px-2 py-1.5 opacity-70">
                      <span className="tabular mt-px w-4 shrink-0 text-right text-[10px] text-zinc-600">{recordedCount + i + 1}</span>
                      <ActionIcon action={s.action} className="mt-px size-3.5 shrink-0 text-zinc-500" />
                      <span className="min-w-0 flex-1 text-xs break-words text-zinc-400">{s.name || describeBrowserStep(s)}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
          {(warning || error) && (
            <div className="flex flex-col gap-2 border-t border-zinc-800 p-2">
              {warning && (
                <Notice tone="amber" onDismiss={() => setWarning(null)}>
                  {warning}
                </Notice>
              )}
              {error && (
                <Notice tone="rose" onDismiss={() => setError(null)}>
                  {error}
                </Notice>
              )}
            </div>
          )}
        </aside>
      </div>
    </Shell>
  );
}

function Notice({ tone, children, onDismiss }: { tone: 'amber' | 'rose'; children: React.ReactNode; onDismiss: () => void }) {
  return (
    <div
      className={clsx(
        'flex items-start gap-2 rounded-md border px-2.5 py-2 text-[11px] leading-relaxed',
        tone === 'amber' ? 'border-amber-500/30 bg-amber-500/[0.08] text-amber-100' : 'border-rose-500/30 bg-rose-500/[0.08] text-rose-100',
      )}
    >
      {tone === 'amber' ? <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-300" /> : <CircleX className="mt-px size-3.5 shrink-0 text-rose-300" />}
      <span className="min-w-0 flex-1 break-words">{children}</span>
      <button type="button" aria-label="Dismiss" className="cursor-pointer text-zinc-500 hover:text-zinc-200" onClick={onDismiss}>
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function PageContainsForm({ onAdd }: { onAdd: (value: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) onAdd(value.trim());
      }}
    >
      <Field label="The page must contain">
        <Input autoFocus value={value} placeholder="Thank you for your order" onChange={(e) => setValue(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" variant="primary" disabled={!value.trim()}>
        Add assertion
      </Button>
    </form>
  );
}
