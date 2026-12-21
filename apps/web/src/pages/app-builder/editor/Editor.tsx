// The app editor: components and outline on the left, the live canvas in the middle, the inspector
// on the right, queries and state below. Edits autosave to the draft; publishing makes a version.
import { APP_LIMITS, componentSpec, lintApp, type AppDetail, type AppLintIssue, type ProviderInfo } from '@shared/appbuilder';
import { addComponent, duplicateComponents, removeComponents, setLayout, type DropTarget } from '@shared/appbuilder-edit';
import type { Scope } from '@shared/appbuilder-expr';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Lock } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, Tabs } from '../../../components/data';
import { ButtonLink } from '../../../components/ui';
import { useDocumentTitle } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { appsApi, useApp, useProviders } from '../api';
import { appHref, runContextOf } from '../common';
import { AppView } from '../runtime/Canvas';
import { customComponentTypes } from '../runtime/registry';
import type { AppRuntime } from '../runtime/store';
import { useAppRuntime } from '../runtime/useAppRuntime';
import { AccessDialog } from './AccessDialog';
import { ContextDialog, emptyTestContext, isTesting, type TestContext } from './ContextDialog';
import { DesignCanvas } from './DesignCanvas';
import { Inspector } from './Inspector';
import { lintTarget } from './ops';
import { Outline, revealComponent } from './Outline';
import { Palette } from './Palette';
import { BottomPanel, type BottomTab } from './QueriesPanel';
import { SettingsDialog } from './SettingsDialog';
import { useShortcuts } from './shortcuts';
import { TopBar, type Device, type EditorDialog, type Mode } from './TopBar';
import { useEditor } from './useEditor';
import { PublishDialog, VersionsDialog } from './VersionDialogs';

export default function Editor() {
  const { id } = useParams();
  const app = useApp(id);
  const providers = useProviders();
  const [loadKey, setLoadKey] = useState(0);
  useDocumentTitle(app.data ? `Edit ${app.data.name}` : 'App editor');

  if (app.error) return <ErrorState error={app.error} onRetry={() => void app.refetch()} />;
  if (providers.error) return <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />;
  if (!app.data || !providers.data) return <LoadingState label="Opening the editor" />;
  if (!app.data.canEdit)
    return (
      <div className="flex flex-col items-center gap-4 py-10">
        <EmptyState icon={<Lock />} title="You can't edit this app" description="Ask its owner, or someone who can edit it, to share edit access with you." />
        <ButtonLink to={appHref(app.data.id)} variant="secondary">
          Open the app
        </ButtonLink>
      </div>
    );
  const reload = async () => {
    await app.refetch();
    setLoadKey((k) => k + 1);
  };
  return <EditorBody key={`${app.data.id}:${loadKey}`} initial={app.data} providers={providers.data} onReload={() => void reload()} />;
}

/** Re-renders its children with the runtime's scope whenever the running app changes. */
function Live({ rt, children }: { rt: AppRuntime; children: (scope: Scope) => ReactNode }) {
  useSyncExternalStore(rt.subscribe, rt.getVersion);
  return children(rt.scope());
}

function EditorBody({ initial, providers, onReload }: { initial: AppDetail; providers: ProviderInfo[]; onReload: () => void }) {
  const ed = useEditor(initial);
  const id = initial.id;
  const [mode, setMode] = useState<Mode>('edit');
  const [device, setDevice] = useState<Device>('desktop');
  const [dialog, setDialog] = useState<EditorDialog | null>(null);
  const [test, setTest] = useState<TestContext>(emptyTestContext);
  const [left, setLeft] = useState<'components' | 'outline'>('components');
  const [bottomTab, setBottomTab] = useState<BottomTab>('queries');
  const [bottomOpen, setBottomOpen] = useState(true);
  const [query, setQuery] = useState<string | null>(() => initial.draft.queries[0]?.id ?? null);
  const testKey = JSON.stringify(test.query);
  const opened = useQuery({ queryKey: ['ab-context', id, testKey], queryFn: () => appsApi.context(id, test.query), staleTime: Infinity, retry: 1 });

  // The server runs its stored copy of the draft, so the runtime saves pending edits first.
  const flushRef = useRef(ed.flush);
  useEffect(() => {
    flushRef.current = ed.flush;
  }, [ed.flush]);

  const rt = useAppRuntime(opened.data ? `${id}:edit:${testKey}:${test.role ?? ''}` : null, () =>
    opened.data
      ? {
          def: ed.def,
          providers,
          env: {
            appId: id,
            appName: ed.app.name,
            version: 0,
            shownVersion: 0,
            opened: test.role ? { ...opened.data, currentUser: { ...opened.data.currentUser, role: test.role } } : opened.data,
            runContext: runContextOf(test.query),
            beforeRun: () => flushRef.current(),
          },
        }
      : null,
  );
  useLayoutEffect(() => {
    rt?.setDefinition(ed.def);
  }, [rt, ed.def]);

  // Data queries created along with a component run once (after the draft with them is current).
  const autoRun = useRef<string[]>([]);
  useEffect(() => {
    if (!rt || !autoRun.current.length) return;
    for (const q of autoRun.current.splice(0)) if (ed.def.queries.some((x) => x.id === q)) void rt.runQuery(q);
  }, [rt, ed.def]);

  const providerMap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const issues = useMemo(() => lintApp(ed.def, { providers: providerMap, customTypes: customComponentTypes() }), [ed.def, providerMap]);

  const add = (type: string, target?: DropTarget) => {
    const def = ed.def;
    if (def.components.length >= APP_LIMITS.components) return void toast.error(`Apps have at most ${APP_LIMITS.components} components`);
    let where = target;
    if (!where) {
      const sel = def.components.find((c) => c.id === ed.selected);
      const into = sel && type !== 'modal' && componentSpec(sel.type)?.container;
      const tab = sel?.type === 'tabs' ? String(rt?.ui[sel.id]?.activeTab ?? '') : '';
      where = into ? { parent: sel.id, slot: tab || null } : { parent: null };
    }
    const res = addComponent(def, type, where);
    if (res.def === def) return;
    ed.apply(() => res.def);
    ed.select(res.id);
    if (res.queryId) autoRun.current.push(res.queryId);
    setMode('edit');
    revealComponent(res.id);
  };

  const onIssue = (issue: AppLintIssue) => {
    const t = lintTarget(issue.path);
    if (!t) return void setDialog('settings');
    if (t.kind === 'component') {
      setMode('edit');
      ed.select(t.id);
      revealComponent(t.id);
      return;
    }
    setBottomOpen(true);
    setBottomTab(t.kind === 'query' ? 'queries' : 'state');
    if (t.kind === 'query') setQuery(t.id);
  };

  useShortcuts(ed, mode === 'edit', {
    remove: (ids) => {
      ed.apply((d) => removeComponents(d, ids));
      ed.select(null);
    },
    duplicate: (ids) => {
      const res = duplicateComponents(ed.def, ids);
      ed.apply(() => res.def);
      if (res.ids[0]) ed.select(res.ids[0]);
    },
    nudge: (cid, delta) =>
      ed.apply((d) => {
        const l = d.components.find((x) => x.id === cid)?.layout;
        return l ? setLayout(d, cid, { x: l.x + (delta.x ?? 0), y: l.y + (delta.y ?? 0), w: l.w + (delta.w ?? 0), h: l.h + (delta.h ?? 0) }) : d;
      }, `kbd:${cid}`),
  });

  const canvas = (() => {
    if (opened.error) return <ErrorState error={opened.error} onRetry={() => void opened.refetch()} />;
    if (!rt) return <LoadingState />;
    if (mode === 'edit') return <DesignCanvas rt={rt} ed={ed} onAdd={add} />;
    return (
      <div className={clsx(device === 'mobile' && 'mx-auto w-[390px] max-w-full rounded-[28px] border-8 border-zinc-800 bg-zinc-950 p-3 shadow-2xl')}>
        <AppView rt={rt} />
      </div>
    );
  })();

  return (
    <div className="flex flex-col gap-2 lg:h-[calc(100dvh-104px)] lg:min-h-[600px]">
      <TopBar ed={ed} issues={issues} onIssue={onIssue} mode={mode} onMode={setMode} device={device} onDevice={setDevice} testing={isTesting(test)} onDialog={setDialog} />
      <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
        {mode === 'edit' && (
          <aside className="flex max-h-80 min-h-0 shrink-0 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40 lg:max-h-none lg:w-60">
            <Tabs
              className="px-2"
              value={left}
              onChange={setLeft}
              tabs={[
                { value: 'components', label: 'Components' },
                { value: 'outline', label: 'Outline', count: ed.def.components.length || null },
              ]}
            />
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {left === 'components' ? <Palette onAdd={(type) => add(type)} /> : <Outline def={ed.def} selected={ed.selected} onSelect={(cid) => (ed.select(cid), revealComponent(cid))} />}
            </div>
          </aside>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
          <main className="min-h-[360px] flex-1 overflow-auto rounded-xl border border-zinc-800 bg-zinc-950 p-3" data-editor-canvas>
            {canvas}
          </main>
          {rt && (
            <Live rt={rt}>
              {(scope) => (
                <BottomPanel ed={ed} rt={rt} providers={providers} scope={scope} tab={bottomTab} onTab={setBottomTab} query={query} onQuery={setQuery} open={bottomOpen} onOpen={setBottomOpen} />
              )}
            </Live>
          )}
        </div>
        {mode === 'edit' && rt && (
          <aside className="flex min-h-0 shrink-0 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40 lg:w-80">
            <Live rt={rt}>{(scope) => <Inspector ed={ed} scope={scope} issues={issues} />}</Live>
          </aside>
        )}
      </div>
      <PublishDialog open={dialog === 'publish'} onClose={() => setDialog(null)} ed={ed} issues={issues} />
      <VersionsDialog open={dialog === 'versions'} onClose={() => setDialog(null)} ed={ed} onReload={onReload} />
      <AccessDialog open={dialog === 'access'} onClose={() => setDialog(null)} ed={ed} />
      <SettingsDialog open={dialog === 'settings'} onClose={() => setDialog(null)} ed={ed} />
      <ContextDialog open={dialog === 'context'} onClose={() => setDialog(null)} value={test} onChange={setTest} def={ed.def} />
    </div>
  );
}
