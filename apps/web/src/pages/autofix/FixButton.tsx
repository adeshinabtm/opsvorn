// "Fix with Opsvorn": start (or open) an autofix session from the page of the signal it fixes.
import { RotateCcw, Wand2 } from 'lucide-react';
import { useNavigate } from 'react-router';
import { AUTOFIX_ACTIVE, AUTOFIX_STATUS_LABELS, type AutofixSource } from '@shared/autofix';
import { Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { AF_KEY, autofixApi, useSessionsFor } from './api';
import { AutofixStatusBadge } from './parts';

/**
 * Drop-in button for signal pages (an error, a failing test, a finding, a slow query, a workload).
 * Shows the latest fix session for the signal, or lets responders start one.
 */
export function FixWithOpsvorn({ source, sourceRef, size = 'sm', label = 'Fix with Opsvorn' }: { source: AutofixSource; sourceRef: string; size?: 'xs' | 'sm' | 'md'; label?: string }) {
  const navigate = useNavigate();
  const canStart = useCan('responder');
  const sessions = useSessionsFor(source, sourceRef);
  const create = useAction(() => autofixApi.create({ source, sourceRef }), {
    invalidate: [AF_KEY],
    onSuccess: (s) => {
      toast.success(s.created ? 'Fix session started' : 'A fix for this is already in progress');
      navigate(`/autofix/sessions/${s.id}`);
    },
  });
  if (!sourceRef || sessions.isLoading) return null;
  const latest = sessions.data?.sessions[0];
  if (latest) {
    const active = AUTOFIX_ACTIVE.includes(latest.status);
    return (
      <span className="inline-flex items-center gap-1.5">
        <ButtonLink to={`/autofix/sessions/${latest.id}`} size={size} icon={<Wand2 />} title={`Autofix: ${AUTOFIX_STATUS_LABELS[latest.status]}`}>
          View fix
          <AutofixStatusBadge status={latest.status} className="ml-0.5" />
        </ButtonLink>
        {!active && canStart && (
          <IconButton label="Start a new fix session" size={size === 'md' ? 'md' : 'sm'} variant="ghost" disabled={create.isPending} onClick={() => create.mutate()}>
            <RotateCcw />
          </IconButton>
        )}
      </span>
    );
  }
  if (!canStart) return null;
  return (
    <Button size={size} icon={<Wand2 />} loading={create.isPending} onClick={() => create.mutate()}>
      {label}
    </Button>
  );
}
