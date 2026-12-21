import { clsx } from 'clsx';
import { ROLE_RANK } from '@shared/types';
import { ROLE_DESCRIPTIONS, ROLES } from '../lib/auth';
import { titleCase } from '../lib/format';
import type { Role } from '../lib/types';

/** Radio-card role selector; roles above `maxRole` are disabled (nobody can grant more than they have). */
export function RolePicker({ value, onChange, maxRole }: { value: Role; onChange: (r: Role) => void; maxRole: Role }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {[...ROLES].reverse().map((r) => {
        const allowed = ROLE_RANK[r] <= ROLE_RANK[maxRole];
        return (
          <button
            key={r}
            type="button"
            disabled={!allowed}
            onClick={() => onChange(r)}
            className={clsx(
              'focus-ring rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40',
              value === r ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700',
            )}
          >
            <div className="flex items-center justify-between">
              <span className={clsx('text-[13px] font-medium', value === r ? 'text-accent-100' : 'text-zinc-200')}>{titleCase(r)}</span>
              <span className={clsx('size-3 rounded-full border', value === r ? 'border-accent-400 bg-accent-400 ring-2 ring-accent-500/30' : 'border-zinc-600')} />
            </div>
            <div className="mt-0.5 text-[11px] leading-snug text-zinc-500">{ROLE_DESCRIPTIONS[r]}</div>
          </button>
        );
      })}
    </div>
  );
}
