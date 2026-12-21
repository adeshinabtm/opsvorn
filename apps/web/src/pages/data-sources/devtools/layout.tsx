import type { DevtoolsProviderInfo } from '@shared/devtools';
import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useDevtoolsProviders } from '../../delivery/api';
import { ProviderIcon } from './meta';

export function useProviderInfo(id: string | undefined) {
  const q = useDevtoolsProviders();
  return { ...q, info: q.data?.find((p) => p.id === id) };
}

export function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="inline-flex w-fit items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300">
      <ArrowLeft className="size-3.5" />
      {children}
    </Link>
  );
}

export function ProviderHeader({ info, title, badges, actions }: { info: DevtoolsProviderInfo; title?: ReactNode; badges?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <ProviderIcon provider={info.id} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold break-words text-zinc-100">{title ?? info.label}</h2>
            {badges}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">{info.tagline}</p>
        </div>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
