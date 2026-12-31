// Identity provider marks shared by the sign-in page and the SSO settings.
import { clsx } from 'clsx';
import type { SsoPreset } from '@shared/platform';

const PRESET_STYLES: Record<SsoPreset, { mark: string; tile: string }> = {
  okta: { mark: 'Ok', tile: 'bg-sky-500/15 text-sky-300 ring-sky-500/30' },
  entra: { mark: 'En', tile: 'bg-blue-500/15 text-blue-300 ring-blue-500/30' },
  google: { mark: 'G', tile: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30' },
  auth0: { mark: 'A0', tile: 'bg-orange-500/15 text-orange-300 ring-orange-500/30' },
  keycloak: { mark: 'Kc', tile: 'bg-slate-500/20 text-slate-200 ring-slate-500/30' },
  generic: { mark: 'ID', tile: 'bg-violet-500/15 text-violet-300 ring-violet-500/30' },
};

export function PresetMark({ preset, size = 'md' }: { preset: SsoPreset | string; size?: 'xs' | 'sm' | 'md' }) {
  const s = PRESET_STYLES[preset as SsoPreset] ?? PRESET_STYLES.generic;
  return (
    <span
      aria-hidden="true"
      className={clsx(
        'flex shrink-0 items-center justify-center font-semibold ring-1 ring-inset',
        size === 'xs' ? 'size-5 rounded text-[9px]' : size === 'sm' ? 'size-7 rounded-lg text-[11px]' : 'size-9 rounded-lg text-[13px]',
        s.tile,
      )}
    >
      {s.mark}
    </span>
  );
}
