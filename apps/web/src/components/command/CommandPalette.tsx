// The header's search box and everything around the Cmd-K palette: the palette, the built-in commands
// and shortcuts, the shortcuts sheet, the recents tracker and the modals that palette
// commands open (declare an incident, page someone, save a view). Mounted once by layout/AppShell.
import { Search } from 'lucide-react';
import { lazy, Suspense, useEffect } from 'react';
import { BuiltinCommands } from './builtins';
import { Palette } from './Palette';
import { useRecentsTracker } from './recents';
import { openPalette, openPaletteModal, usePaletteState } from './registry';
import { SaveViewModal } from './SavedViewsMenu';
import { SequenceHint, ShortcutsSheet } from './ShortcutsSheet';
import { installShortcutListener, IS_MAC } from './shortcuts';

const DeclareModal = lazy(() => import('../../pages/incidents/DeclareModal').then((m) => ({ default: m.DeclareModal })));
const CreateAlertModal = lazy(() => import('../../pages/alerts/CreateAlertModal').then((m) => ({ default: m.CreateAlertModal })));

/** Lets browsers offer "Add Opsvorn as a search engine" (the server serves /opensearch.xml). */
function addOpenSearchLink() {
  if (typeof document === 'undefined' || document.querySelector('link[rel="search"]')) return;
  const link = document.createElement('link');
  link.rel = 'search';
  link.type = 'application/opensearchdescription+xml';
  link.title = 'Opsvorn';
  link.href = '/opensearch.xml';
  document.head.appendChild(link);
}

export function CommandPalette() {
  const state = usePaletteState();
  useRecentsTracker(true);
  useEffect(() => {
    addOpenSearchLink();
    return installShortcutListener();
  }, []);
  const closeModal = () => openPaletteModal(null);

  return (
    <>
      <button
        type="button"
        onClick={() => openPalette()}
        aria-label="Search or jump to"
        aria-keyshortcuts="Meta+K Control+K /"
        data-testid="search-trigger"
        className="focus-ring flex h-9 min-w-9 cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2 text-[13px] text-zinc-500 transition-colors hover:border-zinc-700 hover:text-zinc-300 sm:w-72 sm:px-2.5 lg:w-80"
      >
        <Search className="size-4 shrink-0" />
        <span className="hidden flex-1 truncate text-left sm:inline">Search or jump to…</span>
        <kbd className="hidden h-5 items-center rounded border border-zinc-700 bg-zinc-800 px-1.5 font-mono text-[10px] text-zinc-400 md:inline-flex">
          {IS_MAC ? '⌘' : 'Ctrl'} K
        </kbd>
      </button>
      <BuiltinCommands />
      {state.open && <Palette key={state.session} initialQuery={state.query} />}
      <ShortcutsSheet />
      <SequenceHint />
      <Suspense fallback={null}>
        {state.modal === 'declare-incident' && <DeclareModal open onClose={closeModal} />}
        {state.modal === 'page-someone' && <CreateAlertModal open onClose={closeModal} />}
      </Suspense>
      <SaveViewModal open={state.modal === 'save-view'} onClose={closeModal} />
    </>
  );
}
