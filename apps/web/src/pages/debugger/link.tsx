import { Bug } from 'lucide-react';
import { useCallback } from 'react';
import { Link } from 'react-router';
import { useCan } from '../../lib/auth';
import { useKnownServices } from './api';
import { newPointHref } from './common';

export type PointLinkFor = (file: string | null | undefined, line: number | null | undefined) => string | null;

/** Links that add a log point at a line of `service`; none when its processes don't run the debugger. */
export function usePointLinks(service: string | null | undefined, env?: string | null): PointLinkFor {
  const allowed = useCan('responder') && Boolean(service);
  const services = useKnownServices(allowed);
  const known = allowed && Boolean(services.data?.some((s) => s.service === service));
  return useCallback((file, line) => (known && file && line ? newPointHref({ service: service!, env, file, line }) : null), [known, service, env]);
}

export function PointLink({ to, className }: { to: string; className?: string }) {
  return (
    <Link to={to} title="Add a log point here" onClick={(e) => e.stopPropagation()} className={className ?? 'shrink-0 text-zinc-500 hover:text-accent-300'}>
      <Bug className="size-3.5" />
      <span className="sr-only">Add a log point here</span>
    </Link>
  );
}
