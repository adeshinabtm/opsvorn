// The editor's top bar: save state, undo and redo, problems, preview controls and app-level dialogs.
import type { AppLintIssue } from '@shared/appbuilder';
import { clsx } from 'clsx';
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  CloudOff,
  ExternalLink,
  Eye,
  History,
  Loader2,
  Monitor,
  PencilRuler,
  Redo2,
  Rocket,
  Settings2,
  Shield,
  Smartphone,
  TriangleAlert,
  Undo2,
  UserRoundSearch,
} from 'lucide-react';
import { Link } from 'react-router';
import { SegmentedControl } from '../../../components/form';
import { Popover } from '../../../components/overlay';
import { Button, IconButton } from '../../../components/ui';
import { appHref, AppTile, PublishBadge } from '../common';
import type { EditorState } from './useEditor';

export type EditorDialog = 'publish' | 'versions' | 'access' | 'settings' | 'context';
export type Mode = 'edit' | 'preview';
export type Device = 'desktop' | 'mobile';

function SaveState({ ed }: { ed: EditorState }) {
  switch (ed.status) {
    case 'saving':
      return (
        <span className="flex items-center gap-1 text-[11px] text-zinc-400">
          <Loader2 className="size-3 animate-spin" /> Saving…
        </span>
      );
    case 'dirty':
      return <span className="text-[11px] text-zinc-500">Unsaved changes</span>;
    case 'error':
      return (
        <span className="flex items-center gap-1.5 text-[11px] text-rose-300" title={ed.error ?? undefined}>
          <CloudOff className="size-3" /> Not saved
          <button type="button" className="cursor-pointer underline" onClick={() => void ed.flush()}>
            Retry
          </button>
        </span>
      );
    case 'conflict':
      return (
        <span className="flex items-center gap-1.5 text-[11px] text-amber-300" title={ed.error ?? undefined}>
          <TriangleAlert className="size-3" /> Someone else saved this app
          <button type="button" className="cursor-pointer underline" onClick={() => window.location.reload()}>
            Load theirs
          </button>
          <button type="button" className="cursor-pointer underline" onClick={() => void ed.overwrite()}>
            Keep mine
          </button>
        </span>
      );
    default:
      return (
        <span className="flex items-center gap-1 text-[11px] text-zinc-500">
          <CircleCheck className="size-3" /> Saved
        </span>
      );
  }
}

function Problems({ issues, onIssue }: { issues: AppLintIssue[]; onIssue: (i: AppLintIssue) => void }) {
  const errors = issues.filter((i) => i.level === 'error').length;
  const warnings = issues.length - errors;
  return (
    <Popover
      align="right"
      width="w-96"
      trigger={({ toggle }) => (
        <button
          type="button"
          onClick={toggle}
          title="Problems"
          className={clsx(
            'flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs ring-1',
            errors ? 'bg-rose-500/10 text-rose-200 ring-rose-500/30' : warnings ? 'bg-amber-500/10 text-amber-200 ring-amber-500/30' : 'text-zinc-400 ring-zinc-800',
          )}
        >
          {errors ? <CircleAlert className="size-3.5" /> : warnings ? <TriangleAlert className="size-3.5" /> : <CircleCheck className="size-3.5" />}
          {errors || warnings ? `${errors ? `${errors} error${errors > 1 ? 's' : ''}` : ''}${errors && warnings ? ', ' : ''}${warnings ? `${warnings} warning${warnings > 1 ? 's' : ''}` : ''}` : 'No problems'}
        </button>
      )}
    >
      {(close) =>
        issues.length ? (
          <div className="-m-1 flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
            {issues.map((i, k) => (
              <button
                key={k}
                type="button"
                onClick={() => (onIssue(i), close())}
                className="flex cursor-pointer gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-zinc-800/70"
              >
                {i.level === 'error' ? <CircleAlert className="mt-px size-3.5 shrink-0 text-rose-400" /> : <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-400" />}
                <span className="min-w-0">
                  <span className="block text-zinc-200">{i.message}</span>
                  <span className="block truncate font-mono text-[10px] text-zinc-500">{i.path}</span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="text-xs text-zinc-400">The app has no problems. Publish when you are ready.</p>
        )
      }
    </Popover>
  );
}

export function TopBar(props: {
  ed: EditorState;
  issues: AppLintIssue[];
  onIssue: (i: AppLintIssue) => void;
  mode: Mode;
  onMode: (m: Mode) => void;
  device: Device;
  onDevice: (d: Device) => void;
  testing: boolean;
  onDialog: (d: EditorDialog) => void;
}) {
  const { ed, issues, onIssue, mode, onMode, device, onDevice, testing, onDialog } = props;
  const app = ed.app;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/80 px-3 py-2">
      <Link to="/app-builder" className="flex size-7 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100" aria-label="All apps" title="All apps">
        <ArrowLeft className="size-4" />
      </Link>
      <h1 className="min-w-0">
        <button type="button" className="flex max-w-full cursor-pointer items-center gap-2" onClick={() => onDialog('settings')} title="App settings">
          <AppTile name={app.icon} size="sm" />
          <span className="max-w-[16rem] truncate text-sm font-semibold text-zinc-100">{app.name}</span>
        </button>
      </h1>
      <PublishBadge app={app} />
      <SaveState ed={ed} />
      <div className="ml-1 flex items-center">
        <IconButton size="sm" label="Undo (Ctrl+Z)" disabled={!ed.canUndo} onClick={ed.undo}>
          <Undo2 />
        </IconButton>
        <IconButton size="sm" label="Redo (Ctrl+Shift+Z)" disabled={!ed.canRedo} onClick={ed.redo}>
          <Redo2 />
        </IconButton>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <Problems issues={issues} onIssue={onIssue} />
        <SegmentedControl
          size="sm"
          value={mode}
          onChange={onMode}
          options={[
            { value: 'edit', label: 'Edit', icon: <PencilRuler className="size-3.5" /> },
            { value: 'preview', label: 'Preview', icon: <Eye className="size-3.5" /> },
          ]}
        />
        {mode === 'preview' && (
          <SegmentedControl
            size="sm"
            value={device}
            onChange={onDevice}
            options={[
              { value: 'desktop', label: <Monitor className="size-3.5" aria-label="Desktop" /> },
              { value: 'mobile', label: <Smartphone className="size-3.5" aria-label="Phone" /> },
            ]}
          />
        )}
        <IconButton size="sm" label="Test context: role, alert, incident, params" variant={testing ? 'secondary' : 'ghost'} onClick={() => onDialog('context')}>
          <UserRoundSearch />
        </IconButton>
        <IconButton size="sm" label="Versions" onClick={() => onDialog('versions')}>
          <History />
        </IconButton>
        <IconButton size="sm" label="Access" onClick={() => onDialog('access')}>
          <Shield />
        </IconButton>
        <IconButton size="sm" label="Settings" onClick={() => onDialog('settings')}>
          <Settings2 />
        </IconButton>
        {app.publishedVersion !== null && (
          <Link to={appHref(app.id)} target="_blank" className="flex size-7 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100" title="Open the published app" aria-label="Open the published app">
            <ExternalLink className="size-3.5" />
          </Link>
        )}
        <Button size="sm" icon={<Rocket />} onClick={() => onDialog('publish')}>
          Publish
        </Button>
      </div>
    </div>
  );
}
