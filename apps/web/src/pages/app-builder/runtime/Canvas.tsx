// Draws an app: the page grid (collapsing hidden components, stacking on narrow screens), modals,
// query errors and the confirmation dialog.
import type { Scope } from '@shared/appbuilder-expr';
import type { AppComponent } from '@shared/appbuilder';
import { clsx } from 'clsx';
import { CircleAlert, LayoutTemplate, RotateCw } from 'lucide-react';
import { Component, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { childrenOf, compactRows, gridRows, GRID_STYLE, cellStyle, modalsOf, readingOrder, rowsHeight } from './layout';
import { asText, evalProps, isHidden } from './props';
import { rendererFor } from './registry';
import { RunDialog } from './RunDialog';
import type { AppRuntime } from './store';

class Boundary extends Component<{ resetKey: unknown; label: string; children: ReactNode }, { error: Error | null; key: unknown }> {
  state: { error: Error | null; key: unknown } = { error: null, key: this.props.resetKey };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  static getDerivedStateFromProps(props: { resetKey: unknown }, state: { key: unknown }) {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 text-center text-xs text-rose-200">
        <span>
          <span className="font-mono">{this.props.label}</span> failed to draw: {this.state.error.message.slice(0, 200)}
        </span>
        <Button size="xs" variant="ghost" icon={<RotateCw />} onClick={() => this.setState({ error: null })}>
          Retry
        </Button>
      </div>
    );
  }
}

export type GridRenderer = (parent: string, slot: string | null) => ReactNode;

/** One component with its props evaluated; containers draw their children with `grid`. */
export function RenderComponent({ rt, comp, scope, design, grid }: { rt: AppRuntime; comp: AppComponent; scope: Scope; design: boolean; grid: GridRenderer }) {
  const Renderer = rendererFor(comp.type);
  if (!Renderer)
    return (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-zinc-700 px-3 text-center text-xs text-zinc-500">
        Unknown component “{comp.type}”
      </div>
    );
  const { props } = evalProps(comp, scope);
  return (
    <Boundary resetKey={comp} label={comp.id}>
      <Renderer comp={comp} props={props} rt={rt} scope={scope} design={design} children={(slot) => grid(comp.id, slot ?? null)} />
    </Boundary>
  );
}

/** The components on one grid (page, container, form, modal or tab) for app users. */
function ViewGrid({ rt, parent, slot, scope, narrow }: { rt: AppRuntime; parent: string | null; slot: string | null; scope: Scope; narrow: boolean }) {
  const kids = childrenOf(rt.def, parent, slot);
  const visible: AppComponent[] = [];
  const hidden: AppComponent[] = [];
  for (const c of kids) (isHidden(c, scope) || (narrow && c.mobileHidden) ? hidden : visible).push(c);
  const grid: GridRenderer = (p, s) => <ViewGrid rt={rt} parent={p} slot={s} scope={scope} narrow={narrow} />;
  if (narrow)
    return (
      <div className="flex flex-col gap-2.5">
        {readingOrder(visible).map((c) => (
          <div key={c.id} data-app-component={c.id} style={{ height: rowsHeight(c.layout.h) }} className="relative min-w-0">
            <RenderComponent rt={rt} comp={c} scope={scope} design={false} grid={grid} />
          </div>
        ))}
      </div>
    );
  const placed = compactRows(visible, hidden);
  return (
    <div style={{ ...GRID_STYLE, gridTemplateRows: `repeat(${gridRows(placed)}, ${GRID_STYLE.gridAutoRows})` }}>
      {placed.map(({ c, y }) => (
        <div key={c.id} data-app-component={c.id} style={cellStyle(c, y)} className="relative">
          <RenderComponent rt={rt} comp={c} scope={scope} design={false} grid={grid} />
        </div>
      ))}
    </div>
  );
}

const MODAL_SIZES = new Set(['sm', 'md', 'lg', 'xl']);

function ModalHost({ rt, scope, narrow }: { rt: AppRuntime; scope: Scope; narrow: boolean }) {
  return modalsOf(rt.def).map((m) => {
    if (rt.ui[m.id]?.open !== true) return null;
    const { props } = evalProps(m, scope);
    const size = MODAL_SIZES.has(String(props.size)) ? (String(props.size) as 'md') : 'md';
    return (
      <Modal key={m.id} open onClose={() => rt.setModal(m.id, false)} title={asText(props.title) || m.id} size={size}>
        <ViewGrid rt={rt} parent={m.id} slot={null} scope={scope} narrow={narrow} />
      </Modal>
    );
  });
}

/** Failed reads, with a retry; failed actions show a toast instead. */
export function QueryErrors({ rt }: { rt: AppRuntime }) {
  const failed = rt.def.queries.filter((q) => rt.queries[q.id]?.status === 'error' && rt.kindOf(q) === 'query');
  if (!failed.length) return null;
  return (
    <div className="mb-3 flex flex-col gap-1.5">
      {failed.slice(0, 4).map((q) => (
        <div key={q.id} role="alert" className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
          <CircleAlert className="size-3.5 shrink-0" />
          <span className="font-mono text-rose-100">{q.id}</span>
          <span className="min-w-0 flex-1 truncate">{rt.queries[q.id]?.error}</span>
          <Button size="xs" variant="ghost" loading={rt.queries[q.id]?.loading} onClick={() => void rt.runQuery(q.id, { manual: true })}>
            Retry
          </Button>
        </div>
      ))}
      {failed.length > 4 && <span className="text-[11px] text-rose-300/80">and {failed.length - 4} more failed queries</span>}
    </div>
  );
}

/** True while the element is narrower than a phone-sized breakpoint. */
function useNarrow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setNarrow((e?.contentRect.width ?? 1000) < 640));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, narrow] as const;
}

export const WIDTHS: Record<string, string> = { narrow: 'max-w-3xl', wide: 'max-w-7xl', full: '' };

/** A running app as its users see it. */
export function AppView({ rt, className }: { rt: AppRuntime; className?: string }) {
  useSyncExternalStore(rt.subscribe, rt.getVersion);
  const [ref, narrow] = useNarrow<HTMLDivElement>();
  const scope = rt.scope();
  return (
    <div ref={ref} className={clsx('mx-auto w-full', WIDTHS[rt.def.settings?.maxWidth ?? 'wide'], className)}>
      <QueryErrors rt={rt} />
      {childrenOf(rt.def, null).length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-800 py-16 text-sm text-zinc-500">
          <LayoutTemplate className="size-6 text-zinc-600" />
          This app has no components yet
        </div>
      ) : (
        <ViewGrid rt={rt} parent={null} slot={null} scope={scope} narrow={narrow} />
      )}
      <ModalHost rt={rt} scope={scope} narrow={narrow} />
      <RunDialog pending={rt.pendingAsk} onSettle={rt.settleAsk} />
    </div>
  );
}
