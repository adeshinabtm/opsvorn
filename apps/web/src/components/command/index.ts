// Public API of global search and the command palette, for pages and other teams:
// - `registerCommand` / `useRegisterCommands`: add palette commands (globally or while a page is mounted);
// - `registerShortcut` / `useShortcut`: keyboard shortcuts, listed in the `?` sheet;
// - `registerSearchIcon`: icons for a server-side search provider's results;
// - `<StarButton />` and `<SavedViewsMenu />`: favorites and saved views in page headers.
export { registerSearchIcon, typeIconName } from './icons';
export {
  closePalette,
  openPalette,
  registerCommand,
  unregisterCommand,
  useRegisterCommands,
  type Command,
  type CommandPage,
  type CommandRunContext,
  type CommandScope,
} from './registry';
export { SavedViewsMenu, SaveViewModal } from './SavedViewsMenu';
export { openShortcutsSheet } from './ShortcutsSheet';
export { registerShortcut, useShortcut, type Shortcut } from './shortcuts';
export { StarButton } from './StarButton';
export { setThemePref, toggleTheme, useThemePref, type ThemePref } from './theme';
