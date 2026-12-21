import { clsx } from 'clsx';
import { Monitor, Moon, Sun } from 'lucide-react';
import { setThemePref, useThemePref } from './command/theme';

const modes = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
] as const;

export function ThemeSwitcher({ compact = false }: { compact?: boolean }) {
  const pref = useThemePref();
  return (
    <div role="group" aria-label="Appearance" className="inline-flex shrink-0 rounded-xl border border-zinc-800 bg-zinc-900 p-0.5 shadow-xs">
      {modes.map(({ value, label, icon: Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={pref === value}
          aria-label={`${label} theme`}
          title={value === 'system' ? 'Match device appearance' : `${label} theme`}
          onClick={() => setThemePref(value)}
          className={clsx(
            'focus-ring inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium focus-visible:z-10',
            compact ? 'w-7 sm:w-8' : 'px-3',
            pref === value ? 'bg-accent-400/15 text-accent-200 ring-1 ring-accent-400/40 ring-inset' : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100',
          )}
        >
          <Icon className="size-4" aria-hidden />
          {!compact && label}
        </button>
      ))}
    </div>
  );
}
