// Building blocks shared by the member, team, role and API key screens.
import { clsx } from 'clsx';
import { Bot, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ROLE_RANK } from '@shared/types';
import { rankForPermissions, rolePermissions, type PermissionDef } from '@shared/platform';
import { ROLE_DESCRIPTIONS, ROLES, useUser } from '../../lib/auth';
import { titleCase } from '../../lib/format';
import type { Role } from '../../lib/types';
import { Checkbox } from '../../components/form';
import { RoleBadge } from '../../components/status';
import { Badge } from '../../components/ui';
import { usePermissions } from '../auth/api';
import type { PermissionCatalog, RoleInfo } from './api';

/** Which item's drawer is open, kept in the URL (`?team=`, `?member=`) so it can be linked to. */
export function useOpenParam(name: string): [string | null, (id: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const set = (id: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (id) next.set(name, id);
        else next.delete(name);
        return next;
      },
      { replace: true },
    );
  return [params.get(name), set];
}

/** Tailwind classes per team color (kept static so the compiler sees every class). */
export const TEAM_COLOR_CLASSES: Record<string, { dot: string; chip: string; tile: string; swatch: string }> = {
  sky: { dot: 'bg-sky-400', chip: 'bg-sky-500/12 text-sky-200 ring-sky-500/30', tile: 'bg-sky-500/15 text-sky-300 ring-sky-500/35', swatch: 'bg-sky-500' },
  violet: { dot: 'bg-violet-400', chip: 'bg-violet-500/12 text-violet-200 ring-violet-500/30', tile: 'bg-violet-500/15 text-violet-300 ring-violet-500/35', swatch: 'bg-violet-500' },
  emerald: { dot: 'bg-emerald-400', chip: 'bg-emerald-500/12 text-emerald-200 ring-emerald-500/30', tile: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/35', swatch: 'bg-emerald-500' },
  amber: { dot: 'bg-amber-400', chip: 'bg-amber-500/12 text-amber-200 ring-amber-500/30', tile: 'bg-amber-500/15 text-amber-300 ring-amber-500/35', swatch: 'bg-amber-500' },
  rose: { dot: 'bg-rose-400', chip: 'bg-rose-500/12 text-rose-200 ring-rose-500/30', tile: 'bg-rose-500/15 text-rose-300 ring-rose-500/35', swatch: 'bg-rose-500' },
  teal: { dot: 'bg-teal-400', chip: 'bg-teal-500/12 text-teal-200 ring-teal-500/30', tile: 'bg-teal-500/15 text-teal-300 ring-teal-500/35', swatch: 'bg-teal-500' },
  indigo: { dot: 'bg-indigo-400', chip: 'bg-indigo-500/12 text-indigo-200 ring-indigo-500/30', tile: 'bg-indigo-500/15 text-indigo-300 ring-indigo-500/35', swatch: 'bg-indigo-500' },
  orange: { dot: 'bg-orange-400', chip: 'bg-orange-500/12 text-orange-200 ring-orange-500/30', tile: 'bg-orange-500/15 text-orange-300 ring-orange-500/35', swatch: 'bg-orange-500' },
  lime: { dot: 'bg-lime-400', chip: 'bg-lime-500/12 text-lime-200 ring-lime-500/30', tile: 'bg-lime-500/15 text-lime-300 ring-lime-500/35', swatch: 'bg-lime-500' },
  fuchsia: { dot: 'bg-fuchsia-400', chip: 'bg-fuchsia-500/12 text-fuchsia-200 ring-fuchsia-500/30', tile: 'bg-fuchsia-500/15 text-fuchsia-300 ring-fuchsia-500/35', swatch: 'bg-fuchsia-500' },
  cyan: { dot: 'bg-cyan-400', chip: 'bg-cyan-500/12 text-cyan-200 ring-cyan-500/30', tile: 'bg-cyan-500/15 text-cyan-300 ring-cyan-500/35', swatch: 'bg-cyan-500' },
  slate: { dot: 'bg-slate-400', chip: 'bg-slate-500/15 text-slate-200 ring-slate-500/30', tile: 'bg-slate-500/20 text-slate-300 ring-slate-500/35', swatch: 'bg-slate-500' },
};

export const teamColor = (color: string | null | undefined) => TEAM_COLOR_CLASSES[color ?? ''] ?? TEAM_COLOR_CLASSES.slate!;

export function TeamBadge({ team, className }: { team: { name: string; color: string; role?: string }; className?: string }) {
  const c = teamColor(team.color);
  return (
    <span
      title={team.role === 'admin' ? `${team.name} (team admin)` : team.name}
      className={clsx('inline-flex h-5 max-w-40 items-center gap-1.5 rounded-md px-1.5 text-[11px] font-medium ring-1 ring-inset', c.chip, className)}
    >
      <span className={clsx('size-1.5 shrink-0 rounded-full', c.dot)} />
      <span className="truncate">{team.name}</span>
      {team.role === 'admin' && <ShieldCheck className="size-3 shrink-0 opacity-80" />}
    </span>
  );
}

/** Square monogram for a team. */
export function TeamTile({ team, size = 'md' }: { team: { name: string; color: string }; size?: 'sm' | 'md' | 'lg' }) {
  const c = teamColor(team.color);
  const letters = team.name
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-semibold ring-1 ring-inset',
        c.tile,
        size === 'sm' ? 'size-6 text-[10px]' : size === 'lg' ? 'size-11 text-sm' : 'size-8 text-xs',
      )}
    >
      {letters || '?'}
    </span>
  );
}

export function TeamList({ teams, max = 3 }: { teams: Array<{ id: string; name: string; color: string; role?: string }>; max?: number }) {
  if (!teams.length) return <span className="text-xs text-zinc-600">—</span>;
  const shown = teams.slice(0, max);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((t) => (
        <TeamBadge key={t.id} team={t} />
      ))}
      {teams.length > max && (
        <span className="text-[11px] text-zinc-500" title={teams.slice(max).map((t) => t.name).join(', ')}>
          +{teams.length - max}
        </span>
      )}
    </div>
  );
}

export function ServiceBadge() {
  return (
    <Badge tone="slate" icon={<Bot />}>
      Service
    </Badge>
  );
}

export function SourceBadge({ source }: { source: string | null | undefined }) {
  if (source === 'scim')
    return (
      <Badge tone="sky" title="Provisioned by the identity provider over SCIM">
        SCIM
      </Badge>
    );
  if (source === 'sso')
    return (
      <Badge tone="violet" title="Created on first single sign-on">
        SSO
      </Badge>
    );
  return null;
}

/** Built-in role, or the custom role a member has. */
export function AccessBadge({ role, customRoleName }: { role: Role; customRoleName?: string | null }) {
  if (customRoleName)
    return (
      <Badge tone="orange" icon={<ShieldCheck />} title={`Custom role (acts as ${titleCase(role)} where roles still apply)`}>
        {customRoleName}
      </Badge>
    );
  return (
    <span title={ROLE_DESCRIPTIONS[role]}>
      <RoleBadge role={role} />
    </span>
  );
}

export function SensitiveMark({ className }: { className?: string }) {
  return (
    <span title="Sensitive: grants access to secrets, security configuration or personal data" className={clsx('inline-flex text-amber-400', className)}>
      <ShieldAlert className="size-3.5" />
    </span>
  );
}

/** Permission ids grouped in catalog order. */
export function groupPermissions(catalog: PermissionCatalog): Array<{ group: string; items: PermissionDef[] }> {
  return catalog.groups.map((group) => ({ group, items: catalog.permissions.filter((p) => p.group === group) }));
}

/**
 * Grouped permission checklist. Without `onChange` it renders read-only. Permissions outside
 * `allowed` are disabled with `disabledHint` (e.g. more than the editor may grant).
 */
export function PermissionMatrix({
  catalog,
  value,
  onChange,
  allowed,
  disabledHint = 'You do not have this permission yourself',
  compact,
}: {
  catalog: PermissionCatalog;
  value: string[];
  onChange?: (next: string[]) => void;
  allowed?: ReadonlySet<string>;
  disabledHint?: string;
  compact?: boolean;
}) {
  const selected = useMemo(() => new Set(value), [value]);
  const groups = useMemo(() => groupPermissions(catalog), [catalog]);
  const can = (id: string) => !allowed || allowed.has(id);
  const set = (ids: string[], on: boolean) => {
    if (!onChange) return;
    const next = new Set(selected);
    for (const id of ids) if (can(id)) on ? next.add(id) : next.delete(id);
    onChange(catalog.permissions.map((p) => p.id).filter((id) => next.has(id)));
  };

  return (
    <div className={clsx('grid gap-3', !compact && 'lg:grid-cols-2')}>
      {groups.map(({ group, items }) => {
        const on = items.filter((p) => selected.has(p.id)).length;
        const editable = items.filter((p) => can(p.id)).map((p) => p.id);
        return (
          <div key={group} className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30">
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/50 px-3 py-2">
              {onChange ? (
                <Checkbox
                  checked={on === items.length}
                  indeterminate={on > 0 && on < items.length}
                  disabled={!editable.length}
                  onChange={(v) => set(editable, v)}
                  label={<span className="text-xs font-semibold text-zinc-200">{group}</span>}
                />
              ) : (
                <span className="text-xs font-semibold text-zinc-200">{group}</span>
              )}
              <span className="tabular text-[11px] text-zinc-500">
                {on}/{items.length}
              </span>
            </div>
            <ul className="divide-y divide-zinc-800/60">
              {items.map((p) => {
                const disabled = !can(p.id);
                const checked = selected.has(p.id);
                return (
                  <li key={p.id} className={clsx('flex items-start gap-2.5 px-3 py-2', disabled && 'opacity-50')} title={disabled ? disabledHint : undefined}>
                    {onChange ? (
                      <Checkbox checked={checked} disabled={disabled} ariaLabel={p.label} onChange={(v) => set([p.id], v)} className="mt-0.5" />
                    ) : (
                      <span
                        className={clsx(
                          'mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full',
                          checked ? 'bg-emerald-500/20 text-emerald-300' : 'bg-zinc-800 text-zinc-600',
                        )}
                      >
                        <span className={clsx('size-1.5 rounded-full', checked ? 'bg-emerald-400' : 'bg-zinc-600')} />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={clsx('text-[13px]', checked ? 'text-zinc-100' : 'text-zinc-400')}>{p.label}</span>
                        {p.sensitive && <SensitiveMark />}
                        {disabled && <Lock className="size-3 text-zinc-500" />}
                      </div>
                      {!compact && <div className="text-[11px] leading-snug text-zinc-500">{p.description}</div>}
                    </div>
                    <code className="hidden shrink-0 pt-0.5 font-mono text-[10px] text-zinc-600 sm:block">{p.id}</code>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

export interface AccessValue {
  role: Role;
  customRoleId: string | null;
}

/**
 * Picks a built-in role or a custom role. Choices that grant more than the signed-in member has
 * are disabled. `kinds` limits the built-ins (service accounts cannot be owners).
 */
export function AccessPicker({
  value,
  onChange,
  roles,
  builtIns = ROLES,
}: {
  value: AccessValue;
  onChange: (v: AccessValue) => void;
  roles: RoleInfo[] | undefined;
  builtIns?: Role[];
}) {
  const me = useUser();
  const mine = usePermissions();
  const custom = (roles ?? []).filter((r) => !r.builtIn);
  const counts = new Map((roles ?? []).filter((r) => r.builtIn).map((r) => [r.id, r.memberCount]));
  const card = (key: string, active: boolean, disabled: boolean, title: ReactNode, desc: ReactNode, onClick: () => void, hint?: string) => (
    <button
      key={key}
      type="button"
      disabled={disabled}
      title={disabled ? hint : undefined}
      onClick={onClick}
      className={clsx(
        'focus-ring rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        active ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className={clsx('flex min-w-0 items-center gap-1.5 text-[13px] font-medium', active ? 'text-accent-100' : 'text-zinc-200')}>{title}</span>
        <span className={clsx('size-3 shrink-0 rounded-full border', active ? 'border-accent-400 bg-accent-400 ring-2 ring-accent-500/30' : 'border-zinc-600')} />
      </div>
      <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-500">{desc}</div>
    </button>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {[...builtIns].reverse().map((r) =>
          card(
            r,
            !value.customRoleId && value.role === r,
            ROLE_RANK[r] > ROLE_RANK[me.role] || !rolePermissions(r).every((p) => mine.has(p)),
            <>
              {titleCase(r)}
              {counts.has(r) && <span className="tabular text-[11px] font-normal text-zinc-500">{counts.get(r)}</span>}
            </>,
            ROLE_DESCRIPTIONS[r],
            () => onChange({ role: r, customRoleId: null }),
            'You cannot grant a role above your own',
          ),
        )}
      </div>
      {custom.length > 0 && (
        <div>
          <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">Custom roles</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {custom.map((r) =>
              card(
                r.id,
                value.customRoleId === r.id,
                !r.permissions.every((p) => mine.has(p)),
                <>
                  <ShieldCheck className="size-3.5 shrink-0 text-orange-300" />
                  <span className="truncate">{r.name}</span>
                </>,
                r.description || `${r.permissions.length} permissions · acts as ${titleCase(rankForPermissions(r.permissions) ?? 'viewer')}`,
                () => onChange({ role: (rankForPermissions(r.permissions) ?? 'viewer') as Role, customRoleId: r.id }),
                'This role has permissions you do not have',
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Compact select for built-in and custom roles (used in dense forms such as SSO mappings). */
export function roleOptions(roles: RoleInfo[] | undefined, opts: { includeOwner?: boolean } = {}) {
  const builtIn = ROLES.filter((r) => opts.includeOwner || r !== 'owner')
    .slice()
    .reverse()
    .map((r) => ({ value: r, label: titleCase(r) }));
  const custom = (roles ?? []).filter((r) => !r.builtIn).map((r) => ({ value: `custom:${r.id}`, label: `${r.name} (custom)` }));
  return [...builtIn, ...custom];
}

export function KindIcon({ kind }: { kind: string | null | undefined }) {
  return kind === 'service' ? <Bot className="size-3.5 text-zinc-400" /> : null;
}
